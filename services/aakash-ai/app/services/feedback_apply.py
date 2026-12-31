"""Apply human feedback to a run's candidate detections — the CONSUME side.

This is the stage the loop was missing. :mod:`app.services.feedback_memory`
persists what a human decided; this module is what the NEXT analysis does with
it, and it sits in exactly one place in the pipeline: after detection + fusion +
NMS have produced the validated candidate set, and BEFORE counting / BOQ / the
response are derived from it. That ordering is the requirement — the final JSON
must be the final VALIDATED truth, not the raw candidates.

Three layers, applied in this order:

1. **Canonical identity (rename memory).** A detected name a human renamed is
   reported under the name they chose, so a rename keeps its identity across runs
   instead of the old name reappearing as a separate class.

2. **Negative suppression.** A rejected detection is removed. Two mechanisms:

   * *positional* — the same class at the same place on the SAME document
     (scoped by the document fingerprint). Exact, so it has no guard.
   * *visual* — a candidate whose crop is near-identical to a stored negative
     exemplar, on ANY document. This is what generalises, and because it
     generalises it is guarded: a negative exemplar that would wipe out more than
     ``feedback_negative_max_ratio`` of a class's detections on a single page is
     judged non-discriminative for that drawing and its suppressions there are
     REVERTED. The same adaptive per-drawing discipline the fallback template
     bank already uses (``fallback_max_matches_per_page``).

   Neither mechanism can touch a symbol's status or its stored templates, so
   negative memory can never disable a class or remove it from the BOQ.

3. **Positive reinforcement.** Detections a human approved / learned from are
   labelled ``human_verified``; a class with a stored positive exemplar is
   labelled ``verified``. Labels only — no confidence is invented here, because
   the fused confidence is already derived from real corroborating evidence.

Everything the stage removed is retained in the returned outcome (and written to
debug) so the audit trail keeps the raw → validated → final chain intact.
"""
from __future__ import annotations

import logging
from collections import defaultdict
from dataclasses import dataclass, field

try:
    import numpy as np
except Exception:  # pragma: no cover
    np = None

from app.services.feedback_memory import (
    FeedbackSnapshot,
    detection_id as _detection_id,
    detection_key as _detection_key,
    detection_keys_near as _detection_keys_near,
)

logger = logging.getLogger(__name__)

_PAD = 4                 # crop padding, matched to the review/lifecycle crops
_MAX_NEG_PER_CLASS = 12  # bound the visual comparison work per class
_NORM = 64               # glyph comparison canvas (px)

LEARN_HUMAN = "human_verified"
LEARN_VERIFIED = "verified"
LEARN_NONE = "unverified"


@dataclass
class SuppressedDetection:
    """One candidate the feedback layer removed, with the reason it was removed."""

    detection_id: str
    name: str
    page: int
    bbox: list[float]
    source: str
    confidence: float
    reason: str
    matched_exemplar: str = ""
    similarity: float | None = None


@dataclass
class FeedbackOutcome:
    """The result of applying feedback to one run's candidates."""

    detections: list = field(default_factory=list)      # FINAL detections
    suppressed: list[SuppressedDetection] = field(default_factory=list)
    renamed: dict[str, str] = field(default_factory=dict)     # old -> new
    learning_status: dict[str, str] = field(default_factory=dict)  # det id -> label
    ids: dict[int, str] = field(default_factory=dict)    # id(detection) -> det id
    used_exemplars: list[str] = field(default_factory=list)
    applied: bool = False

    def report(self) -> dict:
        by_reason: dict[str, int] = defaultdict(int)
        for s in self.suppressed:
            by_reason[s.reason] += 1
        return {
            "applied": self.applied,
            "final_detections": len(self.detections),
            "suppressed": len(self.suppressed),
            "suppressed_by_reason": dict(by_reason),
            "renamed_classes": dict(sorted(self.renamed.items())),
            "human_verified_detections": sum(
                1 for v in self.learning_status.values() if v == LEARN_HUMAN),
            "verified_detections": sum(
                1 for v in self.learning_status.values() if v == LEARN_VERIFIED),
            "used_exemplars": sorted(set(self.used_exemplars)),
            "details": [
                {"detection_id": s.detection_id, "symbol": s.name, "page": s.page,
                 "bbox": s.bbox, "source": s.source, "reason": s.reason,
                 "matched_exemplar": s.matched_exemplar, "similarity": s.similarity}
                for s in self.suppressed
            ],
        }


def _crop(page_img, bbox) -> "np.ndarray | None":
    """The detection's pixels, cut from the already-rendered page raster the
    pipeline is holding — no re-render, no extra I/O."""
    if page_img is None or np is None:
        return None
    try:
        h, w = page_img.shape[:2]
        x0 = max(0, int(bbox.x) - _PAD)
        y0 = max(0, int(bbox.y) - _PAD)
        x1 = min(w, int(bbox.x + bbox.w) + _PAD)
        y1 = min(h, int(bbox.y + bbox.h) + _PAD)
        if x1 - x0 < 2 or y1 - y0 < 2:
            return None
        crop = page_img[y0:y1, x0:x1]
        if crop.ndim == 3:
            import cv2
            crop = cv2.cvtColor(crop, cv2.COLOR_RGB2GRAY)
        return crop
    except Exception:
        return None


def _tight(img: "np.ndarray | None") -> "np.ndarray | None":
    """Trim a crop to its ink, so a comparison measures the GLYPH and not how much
    white space each side happened to include."""
    if img is None or np is None or not getattr(img, "size", 0):
        return None
    mask = (img < 200)
    ys, xs = np.nonzero(mask)
    if not len(xs):
        return None
    return img[ys.min():ys.max() + 1, xs.min():xs.max() + 1]


def visual_similarity(a: "np.ndarray | None", b: "np.ndarray | None") -> dict:
    """How alike two glyph crops are, on 0..1, plus the components.

    Deliberately NOT ``template_optimizer.similarity``: that function's Hu-moment
    term is computed on raw log-transformed moments, and for the SYMMETRIC glyphs
    electrical drawings are full of (circles, squares, triangles) the higher-order
    Hu moments are near zero, so ``log10`` amplifies floating-point noise into
    enormous distances. Measured on a plain square compared against itself at a
    different padding it scored 0.36 — i.e. it would have missed every real match.
    It is right for its own job (spotting duplicate library templates of the same
    size) and wrong for this one.

    This measure is scale- and translation-invariant by construction: both crops
    are trimmed to their ink and rescaled onto the same canvas, then compared by
    normalised cross-correlation (the same primitive the matcher itself uses), by
    ink-mask IoU (dilated by one pixel, so a rasterisation offset is forgiven), and
    by aspect agreement. Same glyph ≈ 0.88–1.00; different glyph ≤ 0.25.
    """
    ta, tb = _tight(a), _tight(b)
    if ta is None or tb is None:
        return {"ncc": 0.0, "mask_iou": 0.0, "aspect": 0.0, "combined": 0.0}
    import cv2 as _cv2

    ga = _cv2.resize(ta, (_NORM, _NORM), interpolation=_cv2.INTER_AREA)
    gb = _cv2.resize(tb, (_NORM, _NORM), interpolation=_cv2.INTER_AREA)
    try:
        ncc = float(_cv2.matchTemplate(ga, gb, _cv2.TM_CCOEFF_NORMED).max())
    except Exception:
        ncc = 0.0
    k = np.ones((3, 3), np.uint8)
    ma = _cv2.dilate((ga < 200).astype(np.uint8), k)
    mb = _cv2.dilate((gb < 200).astype(np.uint8), k)
    union = int((ma | mb).sum())
    iou = float((ma & mb).sum()) / union if union else 0.0
    ha, wa = ta.shape[:2]
    hb, wb = tb.shape[:2]
    aa, ab = wa / max(1, ha), wb / max(1, hb)
    aspect = min(aa, ab) / max(1e-6, max(aa, ab))
    combined = 0.45 * max(0.0, ncc) + 0.40 * iou + 0.15 * aspect
    return {"ncc": round(ncc, 4), "mask_iou": round(iou, 4),
            "aspect": round(aspect, 4), "combined": round(combined, 4)}


def apply_feedback(
    detections: list, snapshot: FeedbackSnapshot, *, doc_fingerprint: str,
    page_images: dict[int, object] | None = None,
    library_status: dict[str, str] | None = None,
    similarity_threshold: float = 0.88,
    max_suppress_ratio: float = 0.5,
) -> FeedbackOutcome:
    """Turn validated candidates into FINAL detections using stored feedback.

    ``detections`` is mutated in place only insofar as a renamed detection's
    ``name`` is rewritten (that IS the canonical identity the run must report);
    nothing is added, and everything removed is reported in the outcome."""
    out = FeedbackOutcome()
    page_images = page_images or {}
    library_status = library_status or {}

    if snapshot.is_empty:
        # Still assign the stable ids + labels: the JSON, the Decision Trace and
        # the PDF viewer must reference the same detection identity whether or not
        # any human has reviewed anything yet.
        for d in detections:
            did = _detection_id(d.name, d.page, d.bbox)
            out.ids[id(d)] = did
            out.learning_status[did] = _library_label(library_status, d.name)
        out.detections = list(detections)
        return out

    out.applied = True

    # --- 1. canonical identity ------------------------------------------- #
    # The name a detection was reported under BEFORE the rename is remembered per
    # detection, because the detection key is derived from the class name: a
    # decision recorded against "sensor 48" must still be found once the run starts
    # reporting "occupancy sensor". Both names are therefore searched below.
    previous: dict[int, str] = {}
    for d in detections:
        canon = snapshot.canonical(d.name)
        if canon and canon.lower() != d.name.lower():
            out.renamed[d.name] = canon
            previous[id(d)] = d.name
            d.name = canon
    if out.renamed:
        logger.info("feedback | rename memory applied: %s",
                    dict(sorted(out.renamed.items())))

    def _keys_for(d) -> list[str]:
        keys = _detection_keys_near(d.name, d.page, d.bbox)
        old = previous.get(id(d))
        if old:
            keys += _detection_keys_near(old, d.page, d.bbox)
        return keys

    # --- 2a. positional suppression (same document, exact) --------------- #
    rejected = snapshot.rejected_keys(doc_fingerprint)
    approved = snapshot.approved_keys(doc_fingerprint)
    kept: list = []
    for d in detections:
        key = _detection_key(d.name, d.page, d.bbox)
        did = f"det_{key}"
        out.ids[id(d)] = did
        # The stored decision is looked up over the grid NEIGHBOURHOOD (and under
        # the pre-rename name), so neither a box that shifted a pixel or two nor a
        # rename between runs loses a human decision.
        hit = next((k for k in _keys_for(d) if k in rejected), None)
        if hit:
            rec = snapshot.decision_for(doc_fingerprint, hit) or {}
            out.suppressed.append(SuppressedDetection(
                detection_id=did, name=d.name, page=d.page,
                bbox=[round(d.bbox.x, 1), round(d.bbox.y, 1),
                      round(d.bbox.w, 1), round(d.bbox.h, 1)],
                source=d.source, confidence=round(float(d.confidence), 3),
                reason="human_rejected_detection",
                matched_exemplar=str(rec.get("exemplar_id") or "")))
            continue
        kept.append(d)
    if rejected:
        logger.info(
            "feedback | positional negative memory: %d stored rejection(s) for "
            "this document, %d candidate(s) suppressed",
            len(rejected), len(out.suppressed))

    # --- 2b. visual suppression (any document, guarded) ------------------ #
    kept = _suppress_visually(
        kept, snapshot, out, page_images, similarity_threshold, max_suppress_ratio)

    # --- 3. positive reinforcement (labels only) ------------------------- #
    positive_classes = {c.lower() for c in snapshot.positive_classes()}
    for d in kept:
        did = out.ids[id(d)]
        if any(k in approved for k in _keys_for(d)):
            out.learning_status[did] = LEARN_HUMAN
        elif d.name.lower() in positive_classes:
            out.learning_status[did] = LEARN_HUMAN
            out.used_exemplars.extend(
                r["id"] for r in snapshot.positives_for(d.name) if r.get("id"))
        else:
            out.learning_status[did] = _library_label(library_status, d.name)
    for s in out.suppressed:
        out.learning_status[s.detection_id] = "rejected"

    out.detections = kept
    logger.info(
        "feedback | candidates=%d -> final=%d (suppressed %d: %s) | "
        "human-verified detections=%d | renamed classes=%d",
        len(detections), len(kept), len(out.suppressed),
        dict(sorted((r, sum(1 for s in out.suppressed if s.reason == r))
                    for r in {s.reason for s in out.suppressed})),
        sum(1 for v in out.learning_status.values() if v == LEARN_HUMAN),
        len(out.renamed))
    return out


def _library_label(library_status: dict[str, str], name: str) -> str:
    return (LEARN_VERIFIED
            if library_status.get(name.lower(), "") in ("verified", "production")
            else LEARN_NONE)


def _suppress_visually(
    candidates: list, snapshot: FeedbackSnapshot, out: FeedbackOutcome,
    page_images: dict, threshold: float, max_ratio: float,
) -> list:
    """Drop candidates that look like a stored negative exemplar.

    The guard is what makes this safe to generalise across drawings: suppression
    is grouped per (class, page) and reverted wherever it would take out more than
    ``max_ratio`` of that group. A crop a human rejected once on one sheet must not
    be allowed to delete a whole legitimate class somewhere else — the exemplar is
    simply not discriminative enough for that drawing, and we say so in the log."""
    neg_classes = snapshot.negative_classes()
    if not neg_classes or np is None:
        return candidates
    from app.services.symbol_library import _alias_key

    # Load each relevant class's negative crops once, dropping any whose pixels a
    # human has ALSO approved for that class — the approval settles what the symbol
    # looks like, so those instances can only be wrong positionally.
    negatives: dict[str, list[tuple[dict, object]]] = {}
    for d in candidates:
        key = _alias_key(d.name)
        if key not in neg_classes or key in negatives:
            continue
        approved_shas = snapshot.approved_shas(d.name)
        rows = []
        for rec in snapshot.negatives_for(d.name)[:_MAX_NEG_PER_CLASS]:
            if rec.get("sha256") and rec["sha256"] in approved_shas:
                logger.info(
                    "feedback | negative exemplar %s for %r ignored for visual "
                    "suppression: a human approved the identical glyph, so this "
                    "rejection is positional only", rec.get("id"), d.name)
                continue
            img = snapshot.crop(rec)
            if img is not None:
                rows.append((rec, img))
        negatives[key] = rows
    if not any(negatives.values()):
        return candidates

    hits: list[tuple[object, SuppressedDetection]] = []
    for d in candidates:
        rows = negatives.get(_alias_key(d.name)) or []
        if not rows:
            continue
        crop = _crop(page_images.get(d.page), d.bbox)
        if crop is None:
            continue
        best_rec, best_sim = None, 0.0
        for rec, img in rows:
            sim = visual_similarity(crop, img)["combined"]
            if sim > best_sim:
                best_rec, best_sim = rec, sim
        if best_rec is not None and best_sim >= threshold:
            hits.append((d, SuppressedDetection(
                detection_id=out.ids[id(d)], name=d.name, page=d.page,
                bbox=[round(d.bbox.x, 1), round(d.bbox.y, 1),
                      round(d.bbox.w, 1), round(d.bbox.h, 1)],
                source=d.source, confidence=round(float(d.confidence), 3),
                reason="visually_similar_to_rejected",
                matched_exemplar=str(best_rec.get("id") or ""),
                similarity=round(best_sim, 4))))
    if not hits:
        return candidates

    # --- discriminativeness guard ---------------------------------------- #
    per_group: dict[tuple[str, int], int] = defaultdict(int)
    for d in candidates:
        per_group[(d.name.lower(), d.page)] += 1
    hit_group: dict[tuple[str, int], int] = defaultdict(int)
    for d, _s in hits:
        hit_group[(d.name.lower(), d.page)] += 1
    over = {g for g, n in hit_group.items()
            if per_group[g] and n / per_group[g] > max_ratio}
    if over:
        logger.warning(
            "feedback | visual negative memory judged NON-DISCRIMINATIVE for "
            "%s (would suppress >%.0f%% of the group) — suppression reverted "
            "there; the class keeps its quantity",
            sorted(over), max_ratio * 100)
    drop = {id(d) for d, _s in hits if (d.name.lower(), d.page) not in over}
    for d, s in hits:
        if id(d) in drop:
            out.suppressed.append(s)
            logger.info(
                "feedback | suppressed %s p%d %s — %.3f similar to negative "
                "exemplar %s", s.name, s.page, s.bbox, s.similarity or 0.0,
                s.matched_exemplar)
    return [d for d in candidates if id(d) not in drop]
