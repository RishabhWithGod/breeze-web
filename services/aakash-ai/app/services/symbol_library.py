"""Persistent, hierarchical symbol library (Phase 5).

Every self-learning run records the symbols it learned so future projects start
already knowing them — the vocabulary (and its evidence history) grows over time.
Storage is strictly hierarchical, one directory per canonical symbol; nothing is
flat::

    symbol_library/
        version.json                     # schema + monotonic revision
        index.json                       # canonical -> {id, status, projects, ...}
        symbols/
            panel/
                metadata.json            # Symbol lifecycle record
                aliases.json             # every text variant ever resolved here
                template/  <id>.png      # representative template crop(s)
                vector/                  # (reserved) vector signatures
                crops/     <proj>_<n>.png# raw plan/legend crops seen
                history/   events.jsonl  # append-only appearance log

Lifecycle: a newly discovered symbol is a CANDIDATE and is NEVER auto-promoted
after a single project (promotion rules land in a later phase); prior status is
always carried forward. Only touched when ``self_learning`` is on, so the OFF
path never reads or writes anything here.
"""
from __future__ import annotations

import json
import logging
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np

try:
    import cv2
except Exception:  # pragma: no cover
    cv2 = None

logger = logging.getLogger(__name__)

_SCHEMA = 1
_SLUG_RE = re.compile(r"[^a-z0-9]+")


def _dir_slug(canonical: str) -> str:
    """Filesystem-safe directory name for a canonical symbol."""
    s = _SLUG_RE.sub("_", canonical.lower()).strip("_")
    return s or "unnamed"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class SymbolLibrary:
    """Read/write access to the on-disk hierarchical symbol library."""

    def __init__(self, root: Path | str) -> None:
        self.root = Path(root)
        self.symbols_dir = self.root / "symbols"
        self.index_path = self.root / "index.json"
        self.version_path = self.root / "version.json"

    # --- read ---------------------------------------------------------------
    def load(self) -> dict[str, Any]:
        """Return ``{"symbols": {canonical: metadata}, "alias_index":
        {alias_key: canonical}}`` — empty when the library does not exist yet."""
        out: dict[str, Any] = {"symbols": {}, "alias_index": {}}
        if not self.index_path.exists():
            return out
        try:
            index = json.loads(self.index_path.read_text())
        except Exception:
            return out
        for canonical in index.get("symbols", {}):
            meta = self._read_json(self._sym_dir(canonical) / "metadata.json") or {}
            aliases = (self._read_json(self._sym_dir(canonical) / "aliases.json")
                       or {}).get("aliases", [])
            out["symbols"][canonical] = {**meta, "aliases": aliases}
            for a in aliases:
                out["alias_index"][_alias_key(a)] = canonical
        return out

    # --- write --------------------------------------------------------------
    def record(
        self, learned: dict[str, dict], templates: dict[str, "np.ndarray"] | None,
        project: str,
    ) -> dict[str, str]:
        """Upsert every learned symbol into the library and return
        ``{canonical: status}``. ``learned`` maps canonical -> symbol metadata
        dict (from the Alias Resolver); ``templates`` supplies representative
        crops. Status is carried forward; new symbols enter as their given status
        (candidate for unknowns) and are never auto-promoted here."""
        if not learned:
            return {}
        self.symbols_dir.mkdir(parents=True, exist_ok=True)
        index = self._read_json(self.index_path) or {"symbols": {}}
        result: dict[str, str] = {}
        for canonical, meta in learned.items():
            sdir = self._sym_dir(canonical)
            (sdir / "template").mkdir(parents=True, exist_ok=True)
            (sdir / "vector").mkdir(parents=True, exist_ok=True)
            (sdir / "crops").mkdir(parents=True, exist_ok=True)
            (sdir / "history").mkdir(parents=True, exist_ok=True)

            prior = self._read_json(sdir / "metadata.json") or {}
            # carry status forward; never downgrade or auto-promote
            status = prior.get("status", meta.get("status", "candidate"))
            first_seen = prior.get("first_seen", _now())
            projects = sorted(set(prior.get("projects", []) + [project]))
            record = {
                "id": meta.get("id", prior.get("id", "")),
                "canonical": canonical,
                "status": status,
                "source": meta.get("source", prior.get("source", "legend")),
                "created_from": prior.get("created_from", meta.get("created_from", "")),
                "confidence": meta.get("confidence", prior.get("confidence", 0.0)),
                "first_seen": first_seen,
                "last_seen": _now(),
                "projects": projects,
                "project_count": len(projects),
            }
            self._write_json(sdir / "metadata.json", record)

            # aliases (union of prior + this run's)
            prior_aliases = (self._read_json(sdir / "aliases.json") or {}).get("aliases", [])
            aliases = sorted(set(prior_aliases) | set(meta.get("aliases", [])))
            self._write_json(sdir / "aliases.json", {"aliases": aliases})

            # representative template crop
            if templates is not None and cv2 is not None:
                crop = templates.get(canonical)
                if crop is not None and getattr(crop, "size", 0):
                    sid = record["id"] or _dir_slug(canonical)
                    cv2.imwrite(str(sdir / "template" / f"{sid}.png"), crop)
                    cv2.imwrite(str(sdir / "crops" / f"{_dir_slug(project)}.png"), crop)

            # append-only history event
            self._append_history(sdir / "history" / "events.jsonl", {
                "ts": record["last_seen"], "project": project,
                "status": status, "confidence": record["confidence"],
            })

            index["symbols"][canonical] = {
                "id": record["id"], "status": status,
                "projects": projects, "last_seen": record["last_seen"],
            }
            result[canonical] = status

        self._write_json(self.index_path, index)
        rev = (self._read_json(self.version_path) or {}).get("revision", 0) + 1
        self._write_json(self.version_path, {
            "schema": _SCHEMA, "revision": rev, "updated": _now(),
            "symbol_count": len(index["symbols"]),
        })
        logger.info("symbol library | recorded %d symbol(s) for project %r "
                    "(revision %d, total known %d) at %s",
                    len(result), project, rev, len(index["symbols"]), self.root)
        return result

    # --- human review (Phase 5.5) ------------------------------------------
    # Manual lifecycle transitions on candidate symbols. Each writes the new
    # status, records an audit event, and bumps the library revision. Nothing
    # here runs during a pipeline analysis — it is an operator action on the
    # store — so the analysis OFF path is entirely unaffected.
    def review_queue(self) -> list[dict]:
        """Every candidate awaiting review (oldest first)."""
        lib = self.load()
        out = [m for m in lib["symbols"].values()
               if m.get("status") == "candidate"]
        out.sort(key=lambda m: m.get("first_seen", ""))
        return out

    def approve(self, canonical: str, actor: str = "human") -> bool:
        """Candidate → verified."""
        return self._set_status(canonical, "verified", "approve", actor)

    def reject(self, canonical: str, actor: str = "human") -> bool:
        """Candidate → rejected (excluded from counts/BOQ; kept for audit)."""
        return self._set_status(canonical, "rejected", "reject", actor)

    def rename(self, old: str, new: str, actor: str = "human") -> bool:
        """Rename a symbol's canonical; the old name is kept as an alias."""
        src = self._sym_dir(old)
        if not (src / "metadata.json").exists() or not new.strip():
            return False
        dst = self._sym_dir(new)
        if dst.exists() and dst != src:
            # target already exists → treat as a merge into it instead
            return self.merge(old, new, actor)
        meta = self._read_json(src / "metadata.json") or {}
        aliases = set((self._read_json(src / "aliases.json") or {}).get("aliases", []))
        aliases.add(old.lower())
        from app.services.symbol_registry import _symbol_id
        src.rename(dst)                       # moves templates + features intact
        meta["canonical"] = new
        meta["name"] = new
        meta["id"] = _symbol_id(new)
        meta["last_seen"] = _now()
        meta["updated_at"] = _now()
        self._write_json(dst / "metadata.json", meta)
        self._write_json(dst / "aliases.json", {"aliases": sorted(aliases)})
        self._append_history(dst / "history" / "events.jsonl", {
            "ts": _now(), "action": "rename", "actor": actor,
            "from": old, "to": new,
        })
        self._reindex()
        return True

    def merge(self, src_name: str, dst_name: str, actor: str = "human") -> bool:
        """Fold ``src_name`` into ``dst_name``: aliases, templates and metadata
        (projects union, Phase-1 counters summed, earliest-created / latest-
        updated) are merged into the destination, then the source directory is
        removed. The destination keeps its own lifecycle status."""
        src, dst = self._sym_dir(src_name), self._sym_dir(dst_name)
        if not (src / "metadata.json").exists() or not (dst / "metadata.json").exists():
            return False
        if src == dst:
            return False
        # aliases — union (plus the source's own name)
        src_aliases = set((self._read_json(src / "aliases.json") or {}).get("aliases", []))
        dst_aliases = set((self._read_json(dst / "aliases.json") or {}).get("aliases", []))
        merged = sorted(dst_aliases | src_aliases | {src_name.lower()})
        self._write_json(dst / "aliases.json", {"aliases": merged})
        # templates — copy the source crops into the destination (continuing its
        # numbering) BEFORE the source directory is removed, so none are lost.
        src_crops = self.templates_for(src_name)
        if src_crops:
            self._write_templates(dst, src_crops, append=True)
        # metadata — projects union, counters summed, timestamps reconciled.
        dmeta = self._read_json(dst / "metadata.json") or {}
        smeta = self._read_json(src / "metadata.json") or {}
        dmeta["projects"] = sorted(set(dmeta.get("projects", []) + smeta.get("projects", [])))
        dmeta["project_count"] = len(dmeta["projects"])
        for c in self._PHASE1_COUNTERS:
            dmeta[c] = int(dmeta.get(c, 0)) + int(smeta.get(c, 0))
        created = [v for v in (
            dmeta.get("created_at") or dmeta.get("first_seen"),
            smeta.get("created_at") or smeta.get("first_seen"),
        ) if v]
        if created:
            dmeta["created_at"] = min(created)
        dmeta["updated_at"] = _now()
        dmeta["last_seen"] = _now()
        self._write_json(dst / "metadata.json", dmeta)
        self._append_history(dst / "history" / "events.jsonl", {
            "ts": _now(), "action": "merge", "actor": actor, "merged_from": src_name,
        })
        import shutil
        shutil.rmtree(src)
        self._reindex()
        return True

    # --- Phase 1 functional API (persistent storage layer) -----------------
    # A thin, purely-additive facade over the SAME on-disk store used above.
    # It exposes the Phase-1 verbs (load/save/update/delete/get/list) and the
    # Phase-1 metadata fields (name, aliases, created_at, updated_at, approved,
    # rejected, usage_count) WITHOUT altering any existing method, the on-disk
    # layout, or the shape ``load()`` returns — so pipeline.py / symbol_review.py
    # and every regression baseline behave exactly as before. ``approved`` /
    # ``rejected`` / ``usage_count`` are additive integer counters that live
    # alongside the existing lifecycle ``status`` string (never replacing it);
    # ``aliases.json`` remains the single source of truth for aliases.
    _PHASE1_COUNTERS = ("approved", "rejected", "usage_count")

    def load_library(self) -> dict[str, Any]:
        """Load the entire library into memory: ``{"root", "symbol_count",
        "symbols": {name: record}}``. Robust to a missing/empty store (returns
        zero symbols) and independent of ``index.json`` — it reads the per-symbol
        directories directly, so it never diverges from what is on disk."""
        symbols: dict[str, Any] = {}
        if self.symbols_dir.exists():
            for sdir in sorted(self.symbols_dir.iterdir()):
                meta = self._read_json(sdir / "metadata.json")
                if not meta:
                    continue
                name = meta.get("name") or meta.get("canonical") or sdir.name
                symbols[name] = self._assemble_record(sdir, meta)
        return {"root": str(self.root), "symbol_count": len(symbols),
                "symbols": symbols}

    def list_symbols(self) -> list[str]:
        """Every stored symbol's name, sorted. Empty when the store is empty."""
        if not self.symbols_dir.exists():
            return []
        names: list[str] = []
        for sdir in self.symbols_dir.iterdir():
            meta = self._read_json(sdir / "metadata.json")
            if meta:
                names.append(meta.get("name") or meta.get("canonical") or sdir.name)
        return sorted(names)

    def get_symbol(self, name: str) -> dict[str, Any] | None:
        """Full record for ``name`` (metadata + aliases + features + template
        filenames), or ``None`` when it is not stored."""
        sdir = self._sym_dir(name)
        meta = self._read_json(sdir / "metadata.json")
        if not meta:
            return None
        return self._assemble_record(sdir, meta)

    def templates_for(self, name: str) -> list["np.ndarray"]:
        """Every stored template crop for ``name`` as a grayscale array — the
        Phase-1 ``template_<n>.png`` files plus any legacy ``template/<id>.png``
        crops written by :meth:`record`. Read-only; returns ``[]`` when the
        symbol has none or OpenCV is unavailable (so callers stay CV-less-safe)."""
        if cv2 is None:
            return []
        sdir = self._sym_dir(name)
        if not sdir.exists():
            return []
        paths = sorted(sdir.glob("template_*.png")) + sorted(
            (sdir / "template").glob("*.png")
        )
        out: list[np.ndarray] = []
        for p in paths:
            try:
                img = cv2.imread(str(p), cv2.IMREAD_GRAYSCALE)
            except Exception:
                img = None
            if img is not None and getattr(img, "size", 0):
                out.append(img)
        return out

    def template_paths(self, name: str) -> list["Path"]:
        """Filesystem paths of the stored template crops (root ``template_<n>.png``
        plus legacy ``template/<id>.png``) for serving/inspection. Read-only."""
        sdir = self._sym_dir(name)
        if not sdir.exists():
            return []
        return sorted(sdir.glob("template_*.png")) + sorted(
            (sdir / "template").glob("*.png")
        )

    def history(self, name: str) -> list[dict]:
        """The append-only audit events for a symbol (oldest first). Empty when
        the symbol or its log does not exist. Read-only."""
        path = self._sym_dir(name) / "history" / "events.jsonl"
        if not path.exists():
            return []
        out: list[dict] = []
        try:
            for line in path.read_text().splitlines():
                line = line.strip()
                if not line:
                    continue
                try:
                    out.append(json.loads(line))
                except Exception:
                    continue
        except Exception:
            return []
        return out

    def save_symbol(
        self,
        name: str,
        *,
        aliases: list[str] | None = None,
        templates: list["np.ndarray"] | None = None,
        features: dict | None = None,
        status: str | None = None,
        source: str = "legend",
    ) -> dict[str, Any]:
        """Create or overwrite a symbol. Existing lifecycle fields (``status``,
        ``first_seen`` …) are carried forward so this never downgrades a symbol;
        Phase-1 counters default to 0 on first creation and are preserved on
        re-save. Templates are written as ``template_1.png`` … in the symbol
        directory; ``features`` is stored in ``features.json``. Returns the
        assembled record."""
        sdir = self._sym_dir(name)
        sdir.mkdir(parents=True, exist_ok=True)
        prior = self._read_json(sdir / "metadata.json") or {}
        now = _now()

        from app.services.symbol_registry import _symbol_id
        meta = dict(prior)
        meta["name"] = name
        meta["canonical"] = name
        meta.setdefault("id", prior.get("id") or _symbol_id(name))
        meta["status"] = status or prior.get("status", "candidate")
        meta["source"] = source or prior.get("source", "legend")
        meta["created_at"] = prior.get("created_at") or prior.get("first_seen") or now
        meta["updated_at"] = now
        for c in self._PHASE1_COUNTERS:
            meta[c] = int(prior.get(c, 0))
        # keep the existing lifecycle timestamps in sync (additive, non-breaking)
        meta.setdefault("first_seen", meta["created_at"])
        meta["last_seen"] = now
        self._write_json(sdir / "metadata.json", meta)

        merged_aliases = sorted(
            set((self._read_json(sdir / "aliases.json") or {}).get("aliases", []))
            | {a.lower() for a in (aliases or [])}
        )
        self._write_json(sdir / "aliases.json", {"aliases": merged_aliases})
        if features is not None:
            self._write_json(sdir / "features.json", features)
        if templates:
            self._write_templates(sdir, templates, append=False)

        self._reindex()
        return self._assemble_record(sdir, meta)

    def update_symbol(
        self,
        name: str,
        *,
        aliases: list[str] | None = None,
        templates: list["np.ndarray"] | None = None,
        features: dict | None = None,
        status: str | None = None,
        approved_delta: int = 0,
        rejected_delta: int = 0,
        usage_delta: int = 0,
    ) -> dict[str, Any] | None:
        """Mutate an existing symbol in place; returns ``None`` if it is not
        stored. Counters move by their ``*_delta`` (never below 0); aliases and
        templates are merged/appended; ``features`` replaces ``features.json``
        when given. ``updated_at`` is refreshed on every call."""
        sdir = self._sym_dir(name)
        meta = self._read_json(sdir / "metadata.json")
        if not meta:
            return None
        now = _now()
        meta["approved"] = max(0, int(meta.get("approved", 0)) + int(approved_delta))
        meta["rejected"] = max(0, int(meta.get("rejected", 0)) + int(rejected_delta))
        meta["usage_count"] = max(0, int(meta.get("usage_count", 0)) + int(usage_delta))
        if status is not None:
            meta["status"] = status
        meta["updated_at"] = now
        meta["last_seen"] = now
        self._write_json(sdir / "metadata.json", meta)

        if aliases:
            existing = set((self._read_json(sdir / "aliases.json") or {}).get("aliases", []))
            existing |= {a.lower() for a in aliases}
            self._write_json(sdir / "aliases.json", {"aliases": sorted(existing)})
        if features is not None:
            self._write_json(sdir / "features.json", features)
        if templates:
            self._write_templates(sdir, templates, append=True)

        self._reindex()
        return self._assemble_record(sdir, meta)

    def delete_symbol(self, name: str) -> bool:
        """Remove a symbol's directory entirely; ``False`` if it did not exist."""
        sdir = self._sym_dir(name)
        if not sdir.exists():
            return False
        import shutil
        shutil.rmtree(sdir)
        self._reindex()
        return True

    # --- Phase 1 helpers ----------------------------------------------------
    def _assemble_record(self, sdir: Path, meta: dict) -> dict[str, Any]:
        """Merge on-disk metadata with aliases, features and template names into
        one record, filling Phase-1 defaults so callers see a stable schema."""
        aliases = (self._read_json(sdir / "aliases.json") or {}).get("aliases", [])
        features = self._read_json(sdir / "features.json") or {}
        record = dict(meta)
        record.setdefault("name", meta.get("canonical", sdir.name))
        record.setdefault("created_at", meta.get("first_seen", ""))
        record.setdefault("updated_at", meta.get("last_seen", ""))
        for c in self._PHASE1_COUNTERS:
            record[c] = int(meta.get(c, 0))
        record["aliases"] = aliases
        record["features"] = features
        # Report EVERY stored crop: the Phase-1 ``template_<n>.png`` files at the
        # symbol root plus any legacy ``template/<id>.png`` written by record().
        sub = (sorted(f"template/{p.name}" for p in (sdir / "template").glob("*.png"))
               if (sdir / "template").exists() else [])
        record["templates"] = self._list_templates(sdir) + sub
        return record

    @staticmethod
    def _list_templates(sdir: Path) -> list[str]:
        if not sdir.exists():
            return []
        return sorted(p.name for p in sdir.glob("template_*.png"))

    def _write_templates(
        self, sdir: Path, templates: list["np.ndarray"], *, append: bool,
    ) -> list[str]:
        """Persist template crops as ``template_<n>.png`` in the symbol dir.
        Silently no-ops when OpenCV is unavailable (keeps the storage layer
        importable in CV-less environments). ``append`` continues the existing
        numbering; otherwise numbering restarts at 1."""
        if cv2 is None or not templates:
            return []
        start = len(self._list_templates(sdir)) if append else 0
        written: list[str] = []
        n = start
        for img in templates:
            if img is None or not getattr(img, "size", 0):
                continue
            n += 1
            name = f"template_{n}.png"
            cv2.imwrite(str(sdir / name), img)
            written.append(name)
        return written

    def _set_status(self, canonical: str, status: str, action: str,
                    actor: str) -> bool:
        sdir = self._sym_dir(canonical)
        meta = self._read_json(sdir / "metadata.json")
        if meta is None:
            return False
        meta["status"] = status
        meta["last_seen"] = _now()
        self._write_json(sdir / "metadata.json", meta)
        self._append_history(sdir / "history" / "events.jsonl", {
            "ts": _now(), "action": action, "actor": actor, "status": status,
        })
        self._reindex()
        return True

    def _reindex(self) -> None:
        """Rebuild index.json from the per-symbol metadata and bump the version."""
        symbols: dict[str, Any] = {}
        if self.symbols_dir.exists():
            for sdir in self.symbols_dir.iterdir():
                meta = self._read_json(sdir / "metadata.json")
                if meta:
                    symbols[meta["canonical"]] = {
                        "id": meta.get("id", ""), "status": meta.get("status"),
                        "projects": meta.get("projects", []),
                        "last_seen": meta.get("last_seen", ""),
                    }
        self._write_json(self.index_path, {"symbols": symbols})
        rev = (self._read_json(self.version_path) or {}).get("revision", 0) + 1
        self._write_json(self.version_path, {
            "schema": _SCHEMA, "revision": rev, "updated": _now(),
            "symbol_count": len(symbols),
        })

    # --- helpers ------------------------------------------------------------
    def _sym_dir(self, canonical: str) -> Path:
        return self.symbols_dir / _dir_slug(canonical)

    @staticmethod
    def _read_json(path: Path) -> Any:
        try:
            return json.loads(path.read_text())
        except Exception:
            return None

    @staticmethod
    def _write_json(path: Path, data: Any) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(data, indent=2, sort_keys=True))

    @staticmethod
    def _append_history(path: Path, event: dict) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a") as fh:
            fh.write(json.dumps(event, sort_keys=True) + "\n")


def _alias_key(text: str) -> str:
    """Match the resolver's normalised alias key so seeded aliases line up."""
    s = _SLUG_RE.sub(" ", text.lower()).strip()
    if len(s) > 3 and s.endswith("s") and not s.endswith("ss"):
        s = s[:-1]
    return s


# --- Module-level Phase 1 API ---------------------------------------------
# Convenience wrappers that operate on the configured library root
# (``Settings.symbol_library_dir``; override with SYMBOL_LIBRARY_DIR). They are
# a thin delegation layer over :class:`SymbolLibrary` so callers that just want
# "the library" need not construct one. A fresh instance is built per call so a
# test that repoints SYMBOL_LIBRARY_DIR is always honoured (no cached root).

def _default_library(root: Path | str | None = None) -> SymbolLibrary:
    if root is None:
        from app.config import get_settings
        root = get_settings().symbol_library_dir
    return SymbolLibrary(root)


def load_library(root: Path | str | None = None) -> dict[str, Any]:
    """Load the whole persistent library into memory (see
    :meth:`SymbolLibrary.load_library`)."""
    return _default_library(root).load_library()


def list_symbols(root: Path | str | None = None) -> list[str]:
    return _default_library(root).list_symbols()


def get_symbol(name: str, root: Path | str | None = None) -> dict[str, Any] | None:
    return _default_library(root).get_symbol(name)


def save_symbol(name: str, *, root: Path | str | None = None, **kwargs: Any) -> dict[str, Any]:
    return _default_library(root).save_symbol(name, **kwargs)


def update_symbol(name: str, *, root: Path | str | None = None, **kwargs: Any) -> dict[str, Any] | None:
    return _default_library(root).update_symbol(name, **kwargs)


def delete_symbol(name: str, root: Path | str | None = None) -> bool:
    return _default_library(root).delete_symbol(name)
