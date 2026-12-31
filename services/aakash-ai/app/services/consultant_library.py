"""Consultant-Specific Symbol Library (Phase 5).

An ADDITIONAL learning layer that sits beside the global ``symbol_library`` and
never modifies it. Each consultant (drawing company / electrical engineer /
architect identified from the title block) gets its own accumulated set of
symbols, so a firm's house style teaches the next drawing from that same firm.

Layout (one directory per consultant)::

    consultant_library/
        consultants/
            <consultant_id>/
                metadata.json     # consultant + per-symbol records (see below)
                aliases.json       # {alias_key: canonical_name}
                features.json      # {canonical_name: {reusable CV features}}
                templates/
                    template_001.png
                    template_002.png

``metadata.json`` holds the consultant identity plus a ``symbols`` map; every
symbol record carries the Phase-5 metadata: ``consultant_id``,
``consultant_name``, ``created_at``, ``updated_at``, ``usage_count``,
``approved_count``, ``rejected_count`` (+ ``status``, ``templates``, ``aliases``
and an append-only ``history``).

Only touched when ``self_learning`` is on, so the OFF path never reads or writes
here and the global library is entirely unaffected.
"""
from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any

import numpy as np

try:
    import cv2
except Exception:  # pragma: no cover
    cv2 = None

# Reuse the global library's slug / alias-key / timestamp helpers so ids and
# alias keys line up across the two layers (no behaviour of the global lib is
# invoked — these are pure functions).
from app.services.symbol_library import _alias_key, _dir_slug, _now

logger = logging.getLogger(__name__)


class ConsultantLibrary:
    """Read/write access to the on-disk per-consultant symbol store."""

    def __init__(self, root: Path | str) -> None:
        self.root = Path(root)
        self.consultants_dir = self.root / "consultants"

    # --- paths --------------------------------------------------------------
    def _cdir(self, consultant_id: str) -> Path:
        return self.consultants_dir / _dir_slug(consultant_id)

    def _meta_path(self, consultant_id: str) -> Path:
        return self._cdir(consultant_id) / "metadata.json"

    # --- read (API surface) -------------------------------------------------
    def list_consultants(self) -> list[dict]:
        """Every known consultant with a symbol count (for the read-only API)."""
        out: list[dict] = []
        if not self.consultants_dir.exists():
            return out
        for d in sorted(self.consultants_dir.iterdir()):
            m = self._read_json(d / "metadata.json")
            if not m:
                continue
            out.append({
                "consultant_id": m.get("consultant_id", d.name),
                "consultant_name": m.get("consultant_name", ""),
                "created_at": m.get("created_at", ""),
                "updated_at": m.get("updated_at", ""),
                "symbol_count": len(m.get("symbols", {})),
            })
        return out

    def get_consultant(self, consultant_id: str) -> dict | None:
        """Full consultant metadata (identity + per-symbol records), or None."""
        return self._read_json(self._meta_path(consultant_id))

    def symbols(self, consultant_id: str) -> dict[str, Any]:
        """The consultant's symbol map ``{canonical: record}`` (empty if none)."""
        return (self._read_json(self._meta_path(consultant_id)) or {}).get("symbols", {})

    def get_symbol(self, consultant_id: str, name: str) -> dict | None:
        return self.symbols(consultant_id).get(name)

    def consultants_with_symbol(self, name: str) -> list[tuple[str, str]]:
        """``(consultant_id, consultant_name)`` for every consultant whose store
        already contains ``name`` — used to mirror an approval/rejection back to
        exactly the consultants that have seen the symbol, with no UI change."""
        out: list[tuple[str, str]] = []
        if not self.consultants_dir.exists():
            return out
        for d in sorted(self.consultants_dir.iterdir()):
            m = self._read_json(d / "metadata.json")
            if m and name in m.get("symbols", {}):
                out.append((m.get("consultant_id", d.name), m.get("consultant_name", "")))
        return out

    def templates_for(self, consultant_id: str, name: str) -> list[np.ndarray]:
        """Grayscale template crops stored for a consultant's symbol (for the
        matcher supply). Read-only; ``[]`` when none or OpenCV is unavailable."""
        if cv2 is None:
            return []
        sym = self.get_symbol(consultant_id, name) or {}
        tdir = self._cdir(consultant_id) / "templates"
        out: list[np.ndarray] = []
        for fn in sym.get("templates", []):
            p = tdir / fn
            if not p.exists():
                continue
            try:
                img = cv2.imread(str(p), cv2.IMREAD_GRAYSCALE)
            except Exception:
                img = None
            if img is not None and getattr(img, "size", 0):
                out.append(img)
        return out

    # --- write --------------------------------------------------------------
    def save_symbol(
        self,
        consultant_id: str,
        consultant_name: str,
        name: str,
        *,
        aliases: list[str] | None = None,
        features: dict | None = None,
        templates: list[np.ndarray] | None = None,
        status: str | None = None,
        approved_delta: int = 0,
        rejected_delta: int = 0,
        usage_delta: int = 0,
        actor: str = "system",
        action: str | None = None,
    ) -> dict:
        """Upsert a consultant symbol. Counters move by their deltas (floored at
        0); templates are appended as ``template_<nnn>.png``; aliases/features are
        merged. Carries the full Phase-5 metadata schema. Returns the record."""
        cdir = self._cdir(consultant_id)
        (cdir / "templates").mkdir(parents=True, exist_ok=True)
        meta = self._read_json(self._meta_path(consultant_id)) or {
            "consultant_id": consultant_id, "consultant_name": consultant_name,
            "created_at": _now(), "symbols": {},
        }
        meta["consultant_id"] = meta.get("consultant_id") or consultant_id
        if consultant_name:
            meta["consultant_name"] = consultant_name
        syms = meta.setdefault("symbols", {})
        sym = syms.get(name) or {
            "consultant_id": consultant_id, "consultant_name": consultant_name,
            "created_at": _now(), "usage_count": 0, "approved_count": 0,
            "rejected_count": 0, "status": "candidate", "templates": [],
            "aliases": [], "history": [],
        }

        if templates and cv2 is not None:
            idx = self._next_template_index(consultant_id)
            for img in templates:
                if img is None or not getattr(img, "size", 0):
                    continue
                fn = f"template_{idx:03d}.png"
                cv2.imwrite(str(cdir / "templates" / fn), img)
                sym.setdefault("templates", []).append(fn)
                idx += 1

        if aliases:
            sym["aliases"] = sorted(set(sym.get("aliases", [])) | {a.lower() for a in aliases})
            aidx = self._read_json(cdir / "aliases.json") or {}
            for a in sym["aliases"]:
                aidx[_alias_key(a)] = name
            self._write_json(cdir / "aliases.json", aidx)

        if features is not None:
            feats = self._read_json(cdir / "features.json") or {}
            feats[name] = features
            self._write_json(cdir / "features.json", feats)

        sym["usage_count"] = max(0, int(sym.get("usage_count", 0)) + int(usage_delta))
        sym["approved_count"] = max(0, int(sym.get("approved_count", 0)) + int(approved_delta))
        sym["rejected_count"] = max(0, int(sym.get("rejected_count", 0)) + int(rejected_delta))
        if status:
            sym["status"] = status
        sym["consultant_id"] = consultant_id
        if consultant_name:
            sym["consultant_name"] = consultant_name
        sym["updated_at"] = _now()
        if action:
            sym.setdefault("history", []).append(
                {"ts": _now(), "action": action, "actor": actor})
        syms[name] = sym
        meta["updated_at"] = _now()
        self._write_json(self._meta_path(consultant_id), meta)
        return sym

    def observe(
        self, consultant_id: str, consultant_name: str,
        symbols: dict[str, dict], templates_by_name: dict[str, list[np.ndarray]],
    ) -> int:
        """Analysis-time association: record every symbol seen on this drawing as
        a candidate under the consultant and bump its usage. A representative
        template is stored only on FIRST sighting (so repeated runs never bloat
        the store). Returns the number of symbols touched."""
        n = 0
        for name, info in symbols.items():
            existing = self.get_symbol(consultant_id, name)
            crops = None
            if not (existing and existing.get("templates")):
                crops = templates_by_name.get(name)
            self.save_symbol(
                consultant_id, consultant_name, name,
                aliases=info.get("aliases"), templates=crops,
                usage_delta=1, action="seen",
            )
            n += 1
        return n

    def approve(self, consultant_id: str, consultant_name: str, name: str, *,
                aliases: list[str] | None = None, features: dict | None = None,
                templates: list[np.ndarray] | None = None,
                actor: str = "human") -> dict:
        """Human approval mirrored into the consultant layer: status → verified,
        approved_count += 1, plus any aliases/features/templates."""
        return self.save_symbol(
            consultant_id, consultant_name, name, aliases=aliases, features=features,
            templates=templates, status="verified", approved_delta=1,
            actor=actor, action="approve",
        )

    def reject(self, consultant_id: str, consultant_name: str, name: str,
               actor: str = "human") -> dict:
        """Human rejection mirrored into the consultant layer: status → rejected,
        rejected_count += 1 (never auto-approved again)."""
        return self.save_symbol(
            consultant_id, consultant_name, name, status="rejected",
            rejected_delta=1, actor=actor, action="reject",
        )

    # --- helpers ------------------------------------------------------------
    def _next_template_index(self, consultant_id: str) -> int:
        tdir = self._cdir(consultant_id) / "templates"
        mx = 0
        if tdir.exists():
            for p in tdir.glob("template_*.png"):
                try:
                    mx = max(mx, int(p.stem.split("_")[1]))
                except (IndexError, ValueError):
                    continue
        return mx + 1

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
