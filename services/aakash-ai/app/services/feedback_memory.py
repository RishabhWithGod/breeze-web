"""Human-in-the-loop feedback memory — the CROSS-RUN half of the learning loop.

Why this exists
---------------
Before this module the loop was open. A human decision taken in Human Review or
the Decision Trace was persisted in exactly two places:

* ``symbol_library/symbols/<slug>/…`` — what a SYMBOL CLASS is (status, aliases,
  templates, ``template_stats.json`` quality counters), and
* ``debug/<run_id>/review/decisions.json`` — what a human said about one
  DETECTION, keyed by that run's positional ``crop_0001`` id.

The second store is the problem: it is scoped to one ``run_id`` and keyed by an
index into that run's crop list, and **no code path ever read it again**. So an
"approve"/"reject"/"use for learning" on an individual detection could not
possibly influence the next analysis — the next run gets a fresh ``run_id``, a
fresh (empty) ``decisions.json``, and re-derives every ``crop_NNNN`` from
scratch. Class-level status was the ONLY thing that survived, which is why
rejecting one bad box either did nothing or (at class scope) deleted a whole
valid BOQ line.

This module closes that gap without introducing a second learning system: it is
persisted INSIDE the existing symbol-library root (``<symbol_library_dir>/
feedback/``), it stores positive exemplars as crops that the existing
:mod:`app.services.template_matcher` supply path consumes and the existing
:mod:`app.services.template_optimizer` scores, and it leaves the per-run
``decisions.json`` untouched as the auditable per-run record.

What it adds is the three kinds of memory the loop needs and the library cannot
represent:

positive memory
    A human-approved / corrected / learned crop, addressed by its SHA-256 so the
    same exemplar is never stored twice, with real provenance (run, page, bbox,
    document) and reusable counters (``usage_count`` / ``positive_count`` /
    ``success_count`` / ``human_verified`` / ``quality``).

negative memory
    A human-rejected DETECTION. Recorded against the crop and the location — never
    against the class. It suppresses (a) that exact detection when the same
    document is analysed again, and (b) visually near-identical candidates on any
    document. It can never set a symbol's status to ``rejected``, so it can never
    remove a class from the counts or the BOQ.

rename memory
    An explicit ``old -> new`` canonical redirect created by a human rename, so
    the renamed identity is what the NEXT run reports. Only renames made through
    the review API land here; the library's incidental alias index is not mined,
    so historical alias noise can never silently re-map a class.

Layout (all under ``<symbol_library_dir>/feedback/``)::

    index.json          {schema, revision, updated, counts}
    renames.json        {alias_key(old): {canonical, from, actor, ts}}
    exemplars.json      {sha256: record}          # positive AND negative records
    positive/<sha>.png  the approved / corrected crop
    negative/<sha>.png  the rejected crop
    decisions.json      {doc_fingerprint: {detection_key: record}}

Everything is best-effort and side-effect-free with respect to detection: the
pipeline only ever READS a snapshot, and an unreadable/missing store loads as
empty (so the pipeline behaves exactly as it did before any human review).
"""
from __future__ import annotations

import hashlib
import json
import logging
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

try:
    import cv2
    import numpy as np
except Exception:  # pragma: no cover - keep importable in CV-less environments
    cv2 = None
    np = None

from app.services.symbol_library import _alias_key, _now

logger = logging.getLogger(__name__)

SCHEMA = 1
FEEDBACK_DIRNAME = "feedback"
_INDEX_FILE = "index.json"
_RENAMES_FILE = "renames.json"
_EXEMPLARS_FILE = "exemplars.json"
_DECISIONS_FILE = "decisions.json"
_POSITIVE_DIR = "positive"
_NEGATIVE_DIR = "negative"

# Detection-identity quantisation, in page-raster pixels. A detection is
# identified by its CLASS + PAGE + quantised CENTRE, not by its exact box: two
# runs of the same drawing produce byte-identical boxes today, but a threshold or
# template change can shift a box by a pixel or two and that must not lose a
# human decision. The centre is used (not a corner) because it is stable when the
# matched template's size changes slightly.
_ID_GRID = 8.0

POSITIVE = "positive"
NEGATIVE = "negative"


# =========================================================================== #
# Identity helpers (shared by the pipeline, the trace and the review API)
# =========================================================================== #
def detection_key(canonical: str, page: int | None, bbox: Any) -> str:
    """Stable, run-independent identity for ONE detection of a class.

    ``bbox`` may be a :class:`app.models.schemas.BoundingBox`, a mapping with
    ``x/y/w/h``, or a 4-sequence. Returns a 16-hex-char digest; detections with
    no usable box get a class+page-only key (they can still be renamed and
    counted, they just cannot be positionally suppressed)."""
    x, y, w, h = _bbox_tuple(bbox)
    name = " ".join(str(canonical or "").split()).lower()
    if w <= 0 or h <= 0:
        raw = f"{name}|p{page}|nobox"
    else:
        cx, cy = x + w / 2.0, y + h / 2.0
        raw = (f"{name}|p{page}|{int(cx // _ID_GRID)}|{int(cy // _ID_GRID)}")
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()[:16]


def detection_id(canonical: str, page: int | None, bbox: Any) -> str:
    """The public detection id carried by the analysis JSON, the Decision Trace
    and the PDF viewer. One value, three surfaces — see
    :func:`detection_key`."""
    return f"det_{detection_key(canonical, page, bbox)}"


def detection_keys_near(canonical: str, page: int | None, bbox: Any) -> list[str]:
    """The detection's own key plus its eight grid neighbours.

    Quantisation gives a stable id, but any grid has boundaries: a box that moves
    two pixels can land in the next cell and get a different key. Storage always
    uses the exact key (so an id is reproducible), and LOOKUP uses this
    neighbourhood, so a decision is still found when a later run's box shifts
    slightly. The exact key is first, so an exact hit always wins."""
    x, y, w, h = _bbox_tuple(bbox)
    name = " ".join(str(canonical or "").split()).lower()
    if w <= 0 or h <= 0:
        return [detection_key(canonical, page, bbox)]
    cx, cy = x + w / 2.0, y + h / 2.0
    gx, gy = int(cx // _ID_GRID), int(cy // _ID_GRID)
    order = [(0, 0), (-1, 0), (1, 0), (0, -1), (0, 1),
             (-1, -1), (-1, 1), (1, -1), (1, 1)]
    return [
        hashlib.sha1(f"{name}|p{page}|{gx + dx}|{gy + dy}".encode("utf-8"))
        .hexdigest()[:16]
        for dx, dy in order
    ]


def _bbox_tuple(bbox: Any) -> tuple[float, float, float, float]:
    if bbox is None:
        return 0.0, 0.0, 0.0, 0.0
    try:
        if hasattr(bbox, "x") and not isinstance(bbox, dict):
            return float(bbox.x), float(bbox.y), float(bbox.w), float(bbox.h)
        if isinstance(bbox, dict):
            return (float(bbox.get("x") or 0), float(bbox.get("y") or 0),
                    float(bbox.get("w") or 0), float(bbox.get("h") or 0))
        if isinstance(bbox, (list, tuple)) and len(bbox) >= 4:
            return tuple(float(v) for v in bbox[:4])  # type: ignore[return-value]
    except (TypeError, ValueError):
        pass
    return 0.0, 0.0, 0.0, 0.0


def bbox_list(bbox: Any) -> list[float]:
    """``[x, y, w, h]`` rounded to one decimal — the shape stored in records and
    returned in the JSON."""
    return [round(v, 1) for v in _bbox_tuple(bbox)]


def document_fingerprint(pdf_path: str | Path | None) -> str:
    """Content digest of the analysed PDF.

    Positional memory ("this exact box on this exact sheet was rejected") is only
    valid for the SAME drawing, so every positional record is scoped by this. It
    is derived from the file's bytes — nothing about any particular drawing is
    hard-coded, and an unreadable path degrades to ``""`` (positional memory then
    simply does not apply, while visual + rename memory still do)."""
    if not pdf_path:
        return ""
    try:
        h = hashlib.sha256()
        with Path(pdf_path).open("rb") as fh:
            for chunk in iter(lambda: fh.read(1 << 20), b""):
                h.update(chunk)
        return h.hexdigest()
    except Exception:
        return ""


def crop_sha256(img: "np.ndarray | None") -> str:
    """Digest of a crop's pixels — the exemplar's identity, so re-approving the
    same image never creates a second exemplar (requirement: duplicate
    protection)."""
    if img is None or np is None or not getattr(img, "size", 0):
        return ""
    arr = np.ascontiguousarray(img)
    h = hashlib.sha256()
    h.update(str(arr.shape).encode("ascii"))
    h.update(arr.tobytes())
    return h.hexdigest()


# =========================================================================== #
# Snapshot — the read-only view the pipeline consumes
# =========================================================================== #
@dataclass
class FeedbackSnapshot:
    """One immutable read of the feedback store.

    Loaded ONCE per analysis (like the symbol-library snapshot) and passed down,
    so a run never re-reads the store per page or per detection."""

    root: Path
    renames: dict[str, str] = field(default_factory=dict)
    exemplars: dict[str, dict] = field(default_factory=dict)
    decisions: dict[str, dict[str, dict]] = field(default_factory=dict)
    revision: int = 0

    # --- rename memory ---------------------------------------------------- #
    def canonical(self, name: str) -> str:
        """Resolve a detected name through the human rename chain.

        ``a -> b -> c`` resolves to ``c``; a cycle stops at the first repeat
        rather than looping. A name nobody renamed is returned unchanged."""
        cur = " ".join(str(name or "").split())
        seen: set[str] = set()
        for _ in range(8):
            key = _alias_key(cur)
            if key in seen:
                break
            seen.add(key)
            nxt = self.renames.get(key)
            if not nxt or _alias_key(nxt) == key:
                break
            cur = nxt
        return cur

    @property
    def has_renames(self) -> bool:
        return bool(self.renames)

    # --- positional memory ------------------------------------------------ #
    def decision_for(self, doc_fp: str, key: str) -> dict | None:
        if not doc_fp:
            return None
        return (self.decisions.get(doc_fp) or {}).get(key)

    def rejected_keys(self, doc_fp: str) -> set[str]:
        """Detection keys a human rejected on THIS document."""
        return {k for k, r in (self.decisions.get(doc_fp) or {}).items()
                if r.get("status") == "rejected"}

    def approved_keys(self, doc_fp: str) -> set[str]:
        return {k for k, r in (self.decisions.get(doc_fp) or {}).items()
                if r.get("status") == "approved"}

    # --- exemplars -------------------------------------------------------- #
    def _by_kind(self, kind: str, canonical: str) -> list[dict]:
        want = _alias_key(canonical)
        out = [r for r in self.exemplars.values()
               if r.get("type") == kind and _alias_key(r.get("canonical", "")) == want]
        out.sort(key=lambda r: (float(r.get("quality") or 0.0),
                                r.get("created_at") or ""), reverse=True)
        return out

    def positives_for(self, canonical: str) -> list[dict]:
        return self._by_kind(POSITIVE, canonical)

    def negatives_for(self, canonical: str) -> list[dict]:
        return self._by_kind(NEGATIVE, canonical)

    def negative_classes(self) -> set[str]:
        return {_alias_key(r.get("canonical", "")) for r in self.exemplars.values()
                if r.get("type") == NEGATIVE}

    def approved_shas(self, canonical: str) -> set[str]:
        """Pixel digests a human APPROVED for this class.

        A glyph a person confirmed is the symbol must never be visually suppressed,
        however many individual instances of it they also rejected — those
        rejections are about WHERE the box is, which is positional memory's job.
        Without this, one approval plus two rejections of the (pixel-identical)
        same glyph would have the negative exemplar fighting the positive one."""
        want = _alias_key(canonical)
        return {r["sha256"] for r in self.exemplars.values()
                if r.get("type") == POSITIVE and r.get("sha256")
                and r.get("human_verified")
                and _alias_key(r.get("canonical", "")) == want}

    def positive_classes(self) -> set[str]:
        return {r.get("canonical", "") for r in self.exemplars.values()
                if r.get("type") == POSITIVE and r.get("canonical")}

    def crop(self, record: dict) -> "np.ndarray | None":
        """Load an exemplar's crop as grayscale (``None`` when unavailable)."""
        rel = record.get("crop_path")
        if not rel or cv2 is None:
            return None
        p = self.root / str(rel)
        if not p.is_file():
            return None
        try:
            img = cv2.imread(str(p), cv2.IMREAD_GRAYSCALE)
        except Exception:
            return None
        return img if img is not None and getattr(img, "size", 0) else None

    @property
    def is_empty(self) -> bool:
        return not (self.renames or self.exemplars or self.decisions)

    def counts(self) -> dict[str, int]:
        pos = sum(1 for r in self.exemplars.values() if r.get("type") == POSITIVE)
        neg = sum(1 for r in self.exemplars.values() if r.get("type") == NEGATIVE)
        dec = sum(len(v) for v in self.decisions.values())
        return {"positive_exemplars": pos, "negative_exemplars": neg,
                "renames": len(self.renames), "documents": len(self.decisions),
                "decisions": dec, "revision": self.revision}


# =========================================================================== #
# Store
# =========================================================================== #
class FeedbackMemory:
    """Read/write access to the on-disk feedback store.

    ``root`` is the SYMBOL LIBRARY root — the store lives in a ``feedback/``
    subdirectory of it, so learned knowledge stays in one place and a test that
    repoints ``SYMBOL_LIBRARY_DIR`` automatically isolates this too."""

    def __init__(self, library_root: Path | str) -> None:
        self.library_root = Path(library_root)
        self.root = self.library_root / FEEDBACK_DIRNAME

    # --- read -------------------------------------------------------------- #
    def load(self) -> FeedbackSnapshot:
        """Snapshot the whole store. Never raises: a missing or corrupt file is
        read as empty, so a broken store degrades to 'no feedback yet' instead of
        failing an analysis."""
        renames_raw = self._read(self.root / _RENAMES_FILE) or {}
        renames: dict[str, str] = {}
        for key, rec in renames_raw.items():
            target = rec.get("canonical") if isinstance(rec, dict) else rec
            if target:
                renames[str(key)] = str(target)
        exemplars = self._read(self.root / _EXEMPLARS_FILE) or {}
        decisions = self._read(self.root / _DECISIONS_FILE) or {}
        index = self._read(self.root / _INDEX_FILE) or {}
        return FeedbackSnapshot(
            root=self.root,
            renames=renames,
            exemplars=exemplars if isinstance(exemplars, dict) else {},
            decisions=decisions if isinstance(decisions, dict) else {},
            revision=int(index.get("revision", 0) or 0),
        )

    def stats(self) -> dict[str, Any]:
        snap = self.load()
        out = snap.counts()
        out["root"] = str(self.root)
        by_symbol: dict[str, dict[str, int]] = {}
        for rec in snap.exemplars.values():
            name = rec.get("canonical") or "?"
            slot = by_symbol.setdefault(name, {"positive": 0, "negative": 0})
            slot[rec.get("type", POSITIVE)] = slot.get(rec.get("type", POSITIVE), 0) + 1
        out["by_symbol"] = dict(sorted(by_symbol.items()))
        return out

    def symbol_stats(self, canonical: str) -> dict[str, Any]:
        """Everything remembered about ONE class — what the "Learning Updated"
        panel reports after a ``use for learning`` click."""
        snap = self.load()
        pos = snap.positives_for(canonical)
        neg = snap.negatives_for(canonical)
        return {
            "canonical": snap.canonical(canonical),
            "positive_examples": len(pos),
            "negative_examples": len(neg),
            "human_verified_examples": sum(1 for r in pos if r.get("human_verified")),
            "best_quality": max([float(r.get("quality") or 0.0) for r in pos] or [0.0]),
            "usage_count": sum(int(r.get("usage_count") or 0) for r in pos),
            "positive": pos,
            "negative": neg,
        }

    # --- write: exemplars -------------------------------------------------- #
    def record_positive(
        self, canonical: str, crop: "np.ndarray | None", *,
        run_id: str = "", page: int | None = None, bbox: Any = None,
        doc_fingerprint: str = "", detection_id: str = "", actor: str = "human",
        source: str = "human_review", human_verified: bool = True,
        quality: float | None = None, library_templates: list[str] | None = None,
        original_name: str = "",
    ) -> dict:
        """Store (or refresh) a POSITIVE exemplar.

        Duplicate protection: the record is addressed by the crop's SHA-256, so
        approving the same image twice updates one record's counters instead of
        creating a second exemplar. When no crop is available the exemplar is
        still recorded (metadata-only) so the decision is not lost — it simply
        cannot participate in visual matching."""
        return self._record_exemplar(
            POSITIVE, canonical, crop, run_id=run_id, page=page, bbox=bbox,
            doc_fingerprint=doc_fingerprint, detection_id=detection_id,
            actor=actor, source=source, human_verified=human_verified,
            quality=quality, library_templates=library_templates,
            original_name=original_name, reason="")

    def record_negative(
        self, canonical: str, crop: "np.ndarray | None", *,
        run_id: str = "", page: int | None = None, bbox: Any = None,
        doc_fingerprint: str = "", detection_id: str = "", actor: str = "human",
        source: str = "human_review", reason: str = "",
        original_name: str = "",
    ) -> dict:
        """Store (or refresh) a NEGATIVE exemplar — one wrong DETECTION.

        Deliberately has no way to express "the class is wrong": nothing here
        writes a symbol status, touches a stored template, or removes a class.
        That is the whole point of requirement 2."""
        return self._record_exemplar(
            NEGATIVE, canonical, crop, run_id=run_id, page=page, bbox=bbox,
            doc_fingerprint=doc_fingerprint, detection_id=detection_id,
            actor=actor, source=source, human_verified=False, quality=None,
            library_templates=None, original_name=original_name, reason=reason)

    def _record_exemplar(
        self, kind: str, canonical: str, crop, *, run_id, page, bbox,
        doc_fingerprint, detection_id, actor, source, human_verified, quality,
        library_templates, original_name, reason,
    ) -> dict:
        canonical = " ".join(str(canonical or "").split())
        if not canonical:
            raise ValueError("a feedback exemplar needs a canonical symbol name")
        sha = crop_sha256(crop)
        # The identity is (KIND, CLASS, pixels), not pixels alone. Deduplication
        # still works — re-approving the same crop of the same class updates one
        # record — but a crop can be a positive exemplar of one class and a
        # negative of another, and, more importantly, approving a glyph that is
        # pixel-identical to a previously rejected one must not silently FLIP the
        # negative record into a positive. (It did: on a real drawing, approving
        # one light fixture rewrote the two rejected ones' exemplar, because every
        # instance of a symbol on a drawing is pixel-identical by construction.)
        # The two now coexist, and the contradiction is resolved where it belongs —
        # in the suppression layer, which refuses to act on a glyph a human has
        # also approved.
        key = (f"{kind}:{_alias_key(canonical)}:{sha[:32]}" if sha
               else f"meta:{kind}:{_alias_key(canonical)}:{detection_id or _now()}")
        data = dict(self._read(self.root / _EXEMPLARS_FILE) or {})
        prior = dict(data.get(key) or {})
        rel = prior.get("crop_path") or ""
        if sha and crop is not None and cv2 is not None:
            sub = _POSITIVE_DIR if kind == POSITIVE else _NEGATIVE_DIR
            path = self.root / sub / f"{sha[:32]}.png"
            if not path.is_file():
                path.parent.mkdir(parents=True, exist_ok=True)
                cv2.imwrite(str(path), crop)
            rel = f"{sub}/{path.name}"

        now = _now()
        rec = {
            "id": key,
            "sha256": sha,
            "type": kind,
            "symbol": original_name or prior.get("symbol") or canonical,
            "canonical": canonical,
            "source": source,
            "actor": actor,
            "crop_path": rel or None,
            "bbox": bbox_list(bbox) if bbox is not None else prior.get("bbox"),
            "page": page if page is not None else prior.get("page"),
            "run_id": run_id or prior.get("run_id", ""),
            "doc_fingerprint": doc_fingerprint or prior.get("doc_fingerprint", ""),
            "detection_id": detection_id or prior.get("detection_id", ""),
            "human_verified": bool(human_verified or prior.get("human_verified")),
            "reason": reason or prior.get("reason", ""),
            "created_at": prior.get("created_at") or now,
            "updated_at": now,
            # Reusable counters (requirement 19). Never invented: they only move
            # when something actually happens to this exemplar.
            "usage_count": int(prior.get("usage_count", 0)),
            "positive_count": int(prior.get("positive_count", 0)) + (kind == POSITIVE),
            "negative_count": int(prior.get("negative_count", 0)) + (kind == NEGATIVE),
            "success_count": int(prior.get("success_count", 0)),
            "rejection_count": int(prior.get("rejection_count", 0)) + (kind == NEGATIVE),
            "library_templates": sorted(
                set(prior.get("library_templates") or []) | set(library_templates or [])),
        }
        rec["quality"] = round(float(quality), 4) if quality is not None else \
            _derived_quality(rec)
        data[key] = rec
        self._write(self.root / _EXEMPLARS_FILE, data)
        self._bump_revision()
        logger.info(
            "feedback memory | %s exemplar for %r (%s) | crop=%s page=%s "
            "positive=%d negative=%d",
            kind, canonical, "new" if not prior else "updated",
            rel or "none", page, rec["positive_count"], rec["negative_count"])
        return rec

    def forget_exemplar(self, key: str) -> bool:
        data = dict(self._read(self.root / _EXEMPLARS_FILE) or {})
        if key not in data:
            return False
        data.pop(key)
        self._write(self.root / _EXEMPLARS_FILE, data)
        self._bump_revision()
        return True

    def bump_usage(self, keys: list[str], *, success: bool = True) -> int:
        """Record that stored exemplars were USED by an analysis (requirement 19
        — the matcher's ranking reads real counters, never invented numbers)."""
        if not keys:
            return 0
        data = dict(self._read(self.root / _EXEMPLARS_FILE) or {})
        n = 0
        for k in keys:
            rec = data.get(k)
            if not rec:
                continue
            rec["usage_count"] = int(rec.get("usage_count", 0)) + 1
            if success:
                rec["success_count"] = int(rec.get("success_count", 0)) + 1
            rec["updated_at"] = _now()
            rec["quality"] = _derived_quality(rec)
            data[k] = rec
            n += 1
        if n:
            self._write(self.root / _EXEMPLARS_FILE, data)
        return n

    # --- write: positional decisions -------------------------------------- #
    def record_decision(
        self, doc_fingerprint: str, key: str, *, status: str, canonical: str,
        run_id: str = "", page: int | None = None, bbox: Any = None,
        actor: str = "human", reason: str = "", learning: bool = False,
        human_verified: bool = False, exemplar_id: str = "",
    ) -> dict | None:
        """Remember what a human decided about ONE detection of ONE document.

        This is the record the NEXT run of the same drawing reads to suppress a
        rejected box or confirm an approved one. ``doc_fingerprint`` scopes it, so
        a decision about drawing A can never move a count on drawing B."""
        if not doc_fingerprint or not key:
            return None
        data = dict(self._read(self.root / _DECISIONS_FILE) or {})
        per_doc = dict(data.get(doc_fingerprint) or {})
        rec = dict(per_doc.get(key) or {})
        rec.update({
            "key": key,
            "status": status or rec.get("status", ""),
            "canonical": " ".join(str(canonical or "").split()) or rec.get("canonical", ""),
            "run_id": run_id or rec.get("run_id", ""),
            "page": page if page is not None else rec.get("page"),
            "bbox": bbox_list(bbox) if bbox is not None else rec.get("bbox"),
            "actor": actor,
            "reason": reason or rec.get("reason", ""),
            "learning": bool(learning or rec.get("learning")),
            "human_verified": bool(human_verified or rec.get("human_verified")),
            "exemplar_id": exemplar_id or rec.get("exemplar_id", ""),
            "ts": _now(),
        })
        per_doc[key] = rec
        data[doc_fingerprint] = per_doc
        self._write(self.root / _DECISIONS_FILE, data)
        self._bump_revision()
        logger.info("feedback memory | decision %s for %r on doc %s… (key=%s)",
                    rec["status"], rec["canonical"], doc_fingerprint[:12], key)
        return rec

    def clear_decision(self, doc_fingerprint: str, key: str) -> bool:
        """Undo: forget one positional decision (the exemplar, if any, is dropped
        with it so an undone reject stops suppressing anything)."""
        if not doc_fingerprint or not key:
            return False
        data = dict(self._read(self.root / _DECISIONS_FILE) or {})
        per_doc = dict(data.get(doc_fingerprint) or {})
        rec = per_doc.pop(key, None)
        if rec is None:
            return False
        if per_doc:
            data[doc_fingerprint] = per_doc
        else:
            data.pop(doc_fingerprint, None)
        self._write(self.root / _DECISIONS_FILE, data)
        if rec.get("exemplar_id"):
            self.forget_exemplar(str(rec["exemplar_id"]))
        self._bump_revision()
        return True

    def find_decisions(self, canonical: str) -> list[dict]:
        """Every positional decision recorded for a class, newest first (audit)."""
        want = _alias_key(canonical)
        out: list[dict] = []
        for doc, per_doc in (self._read(self.root / _DECISIONS_FILE) or {}).items():
            for rec in (per_doc or {}).values():
                if _alias_key(rec.get("canonical", "")) == want:
                    out.append({**rec, "doc_fingerprint": doc})
        out.sort(key=lambda r: r.get("ts", ""), reverse=True)
        return out

    # --- write: renames ---------------------------------------------------- #
    def record_rename(self, old: str, new: str, *, actor: str = "human") -> dict | None:
        """Remember a human rename so the NEXT run reports the new canonical.

        Only the review API calls this. The symbol library's own alias index is
        deliberately NOT mined for redirects: it accumulates incidental aliases
        from legend parsing, and treating those as renames would silently merge
        unrelated classes."""
        old = " ".join(str(old or "").split())
        new = " ".join(str(new or "").split())
        if not old or not new:
            return None
        old_key, new_key = _alias_key(old), _alias_key(new)
        if old_key == new_key:
            # The two names normalise to the SAME alias key (a case-only or
            # punctuation-only change, e.g. "panel" -> "Panel"), so this redirect
            # cannot be represented — and writing it would immediately be undone by
            # the cycle guard below. Reported rather than silently swallowed: the
            # library canonical really did change, so the caller must be able to
            # tell the operator that detection NAMING is unaffected.
            logger.info("feedback memory | rename %r -> %r not stored: both names "
                        "normalise to the alias key %r", old, new, old_key)
            return {"canonical": new, "from": old, "actor": actor, "ts": _now(),
                    "applied": False, "reason": "same_alias_key"}
        data = dict(self._read(self.root / _RENAMES_FILE) or {})
        # Collapse the chain rather than lengthening it: everything that pointed
        # AT ``old`` is re-pointed at ``new`` in one pass, so resolution stays a
        # single hop and can never cycle back through a stale redirect.
        for key, other in list(data.items()):
            if _alias_key(other.get("canonical", "")) == old_key:
                data[key] = {**other, "canonical": new, "ts": _now()}
        rec = {"canonical": new, "from": old, "actor": actor, "ts": _now(),
               "applied": True}
        data[old_key] = rec
        # Break a genuine CYCLE only: drop an entry at ``new_key`` if — and only if
        # — it points back at ``old``. Popping ``new_key`` unconditionally destroyed
        # unrelated renames, because alias keys are case/punctuation-insensitive:
        # renaming "switch" -> "Panel" has new_key "panel" and silently deleted an
        # existing "panel" -> something redirect. Found in real UI usage.
        back = data.get(new_key)
        if back and _alias_key(back.get("canonical", "")) == old_key:
            logger.info("feedback memory | dropping the reverse redirect %r -> %r "
                        "to keep the rename map acyclic", new_key, old)
            data.pop(new_key, None)
        self._write(self.root / _RENAMES_FILE, data)
        self._migrate_decisions(old, new)
        self._migrate_exemplars(old, new)
        self._bump_revision()
        logger.info("feedback memory | rename %r -> %r (actor=%s)", old, new, actor)
        return rec

    def _migrate_decisions(self, old: str, new: str) -> int:
        """Re-key every positional decision recorded under the OLD name.

        A detection key is derived from ``(class, page, quantised centre)``, so a
        rename changes the key of every decision about that class. Left alone, a
        rejection recorded before a rename would silently stop matching — which is
        exactly the kind of quiet loss this whole module exists to prevent. Each
        record already carries the page and bbox it was made about, so the new key
        is recomputed from the stored geometry rather than guessed."""
        data = dict(self._read(self.root / _DECISIONS_FILE) or {})
        moved = 0
        for doc, per_doc in list(data.items()):
            fresh: dict[str, dict] = {}
            for key, rec in (per_doc or {}).items():
                if (_alias_key(rec.get("canonical", "")) != _alias_key(old)
                        or rec.get("page") is None or not rec.get("bbox")):
                    fresh[key] = rec
                    continue
                new_key = detection_key(new, rec["page"], rec["bbox"])
                fresh[new_key] = {**rec, "canonical": new, "key": new_key,
                                  "renamed_from": rec.get("canonical", old)}
                moved += 1
            data[doc] = fresh
        if moved:
            self._write(self.root / _DECISIONS_FILE, data)
            logger.info("feedback memory | re-keyed %d decision(s) after the "
                        "rename %r -> %r", moved, old, new)
        return moved

    def _migrate_exemplars(self, old: str, new: str) -> int:
        """Point every exemplar of the old class at the new canonical, so learned
        crops (positive AND negative) follow the rename instead of being orphaned
        under a name nothing reports any more."""
        data = dict(self._read(self.root / _EXEMPLARS_FILE) or {})
        moved = 0
        for key, rec in list(data.items()):
            if _alias_key(rec.get("canonical", "")) == _alias_key(old):
                data[key] = {**rec, "canonical": new, "updated_at": _now()}
                moved += 1
        if moved:
            self._write(self.root / _EXEMPLARS_FILE, data)
            logger.info("feedback memory | moved %d exemplar(s) to %r", moved, new)
        return moved

    def clear_rename(self, old: str) -> bool:
        data = dict(self._read(self.root / _RENAMES_FILE) or {})
        if _alias_key(old) not in data:
            return False
        data.pop(_alias_key(old))
        self._write(self.root / _RENAMES_FILE, data)
        self._bump_revision()
        return True

    # --- helpers ----------------------------------------------------------- #
    def _bump_revision(self) -> None:
        idx = self._read(self.root / _INDEX_FILE) or {}
        idx["schema"] = SCHEMA
        idx["revision"] = int(idx.get("revision", 0) or 0) + 1
        idx["updated"] = _now()
        self._write(self.root / _INDEX_FILE, idx)

    @staticmethod
    def _read(path: Path) -> Any:
        try:
            return json.loads(path.read_text())
        except Exception:
            return None

    @staticmethod
    def _write(path: Path, data: Any) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(path.suffix + ".tmp")
        tmp.write_text(json.dumps(data, indent=2, sort_keys=True))
        tmp.replace(path)


def _derived_quality(rec: dict) -> float:
    """Quality of an exemplar, derived from its OWN counters — never a made-up
    number (requirement 19). A human-verified crop starts high because a person
    drew it; repeated successful use raises it; repeated rejection lowers it."""
    pos = int(rec.get("positive_count", 0))
    neg = int(rec.get("negative_count", 0)) + int(rec.get("rejection_count", 0))
    ok = int(rec.get("success_count", 0))
    rate = (pos + ok + 1) / (pos + ok + neg + 2)          # Laplace-smoothed
    q = 0.20 + 0.55 * rate
    if rec.get("human_verified") and rec.get("type") == POSITIVE:
        q += 0.25
    return round(max(0.0, min(1.0, q)), 4)


# --- module-level convenience ---------------------------------------------- #
def default_memory(library_root: Path | str | None = None) -> FeedbackMemory:
    """A handle on the configured store (fresh per call, so a test that repoints
    ``SYMBOL_LIBRARY_DIR`` is always honoured)."""
    if library_root is None:
        from app.config import get_settings
        library_root = get_settings().symbol_library_dir
    return FeedbackMemory(library_root)
