"""Read-only Detection Lifecycle / Decision Trace API (Phase 6.5).

Serves the per-run decision trace that ``app.services.debug_lifecycle`` wrote
into ``debug/<run_id>/``. Purely read-only — it never runs analysis, never
modifies anything, and only reads the debug artifacts. Mounted on the app and
the AI Lab portal.
"""
from __future__ import annotations

import json

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse

from app.config import get_settings

router = APIRouter()


@router.get("/debug/lifecycle/{run_id}")
def lifecycle(run_id: str) -> dict:
    """The full decision trace for a run (statistics + per-crop lifecycle)."""
    p = get_settings().debug_dir / run_id / "lifecycle.json"
    if not p.exists():
        raise HTTPException(
            404, "No decision trace for this run (analysed before the feature, "
                 "or debug output disabled — re-run the analysis).")
    try:
        return json.loads(p.read_text())
    except Exception:
        raise HTTPException(500, "Decision trace is unreadable.")


@router.get("/debug/detections/{run_id}")
def detections(run_id: str, symbol: str | None = None) -> dict:
    """Every FINAL detection of a run, grouped by symbol class — the payload the
    "View N on PDF" viewer overlays on the re-rendered page.

    Read straight out of the run's own ``final.json``, so the boxes are the
    pipeline's actual output and the ids are the same ``detection_id`` values the
    Decision Trace cards carry. Suppressed detections come from ``feedback.json``
    and are returned separately with ``status: rejected``, so the viewer can draw
    them red without them ever being counted."""
    base = get_settings().debug_dir / run_id
    p = base / "final.json"
    if not p.exists():
        raise HTTPException(404, "No analysis result for this run.")
    try:
        final = json.loads(p.read_text())
    except Exception:
        raise HTTPException(500, "Analysis result is unreadable.")

    rejected: dict[str, list[dict]] = {}
    try:
        fb = json.loads((base / "feedback.json").read_text())
        for row in fb.get("details", []) or []:
            box = row.get("bbox") or [0, 0, 0, 0]
            rejected.setdefault(str(row.get("symbol", "")).lower(), []).append({
                "id": row.get("detection_id"),
                "page": row.get("page"),
                "bbox": {"x": box[0], "y": box[1], "w": box[2], "h": box[3]},
                "confidence": row.get("confidence"),
                "status": "rejected",
                "source": [row.get("source")] if row.get("source") else [],
                "learning_status": "rejected",
                "reason": row.get("reason", ""),
            })
    except Exception:
        rejected = {}

    want = (symbol or "").strip().lower()
    classes = []
    for s in final.get("symbols", []) or []:
        name = s.get("name", "")
        if want and name.lower() != want:
            continue
        classes.append({
            "name": name,
            "count": s.get("count", 0),
            "view_on_pdf": bool(s.get("view_on_pdf")),
            "detections": s.get("detections", []) or [],
            "rejected": rejected.get(name.lower(), []),
        })
    if want and not classes:
        raise HTTPException(404, f"No symbol class {symbol!r} in this run.")
    return {
        "run_id": run_id,
        "document_fingerprint": final.get("document_fingerprint", ""),
        "render_dpi": get_settings().render_dpi,
        "pages": final.get("pages", 0),
        "review": final.get("review", {}),
        "symbols": classes,
    }


@router.get("/debug/lifecycle/{run_id}/image/{image_path:path}")
def lifecycle_image(run_id: str, image_path: str) -> FileResponse:
    """Serve a crop image referenced by a trace record (path-traversal guarded)."""
    base = (get_settings().debug_dir / run_id).resolve()
    fp = (base / image_path).resolve()
    if not str(fp).startswith(str(base)) or not fp.is_file():
        raise HTTPException(404, "Crop image not found.")
    return FileResponse(str(fp), media_type="image/png")
