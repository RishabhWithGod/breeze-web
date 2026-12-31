"""Interactive crop / re-crop support for Human Review + Decision Trace (Phase A).

A purely-ADDITIVE operator layer. It renders the source PDF page a detection came
from, lets a human correct that detection's bounding box, and writes the
corrected crop back into the SAME place the pipeline already writes review crops
(``debug/<run_id>/review/<image_id>``) — which is exactly where
``app.routes.review._load_run_crop`` reads from. That is the whole trick: a
corrected crop flows into the existing approve path with no change to the review
API contract, no second learning system, and no detection code involved.

Nothing here runs during an analysis. It only reads the run's debug artefacts and
writes inside ``debug/<run_id>/review/``:

    review/<image_id>            the (possibly corrected) crop the UI renders
    review/.originals/<image_id> one-time backup of the pipeline's own crop
    review/corrections.json      {image_id: {page, bbox, actor, ts, source}}
    pages/page_<n>.png           render cache for the crop editor background

Coordinates are PAGE-RASTER PIXELS at ``settings.render_dpi`` — the same space
the pipeline stores detection bboxes in — so a trace/review bbox can seed the
editor and a corrected box maps straight back onto the page.
"""
from __future__ import annotations

import json
import logging
import re
from pathlib import Path
from typing import Any

from app.config import get_settings

logger = logging.getLogger(__name__)

CORRECTIONS_FILE = "corrections.json"
DECISIONS_FILE = "decisions.json"
_ORIGINALS_DIR = ".originals"
_SAFE_ID = re.compile(r"^[A-Za-z0-9._-]+$")
_SAFE_RUN = re.compile(r"^[A-Za-z0-9_-]+$")
_MIN_SIDE = 2          # a crop thinner than this is not an image
_MAX_PAGE_CACHE = 24   # cached full-page renders per run


# =========================================================================== #
# Paths
# =========================================================================== #
def run_dir(run_id: str) -> Path:
    """The run's debug directory. ``run_id`` is validated here (not at each call
    site) so no review endpoint can be walked out of ``debug/`` with a crafted
    id."""
    if not run_id or not _SAFE_RUN.match(str(run_id)):
        raise ValueError(f"Invalid run id: {run_id!r}")
    return get_settings().debug_dir / str(run_id)


def review_dir(run_id: str) -> Path:
    return run_dir(run_id) / "review"


def safe_image_id(image_id: str | None) -> str | None:
    """Validate an ``image_id`` used as a filename. Rejects path traversal and
    anything that is not a plain ``name.png``; returns the normalised id."""
    if not image_id:
        return None
    name = str(image_id).strip()
    if not name or not _SAFE_ID.match(name) or name.startswith("."):
        return None
    if "/" in name or "\\" in name or ".." in name:
        return None
    if not name.lower().endswith(".png"):
        name = f"{name}.png"
    return name


# =========================================================================== #
# Source PDF resolution
# =========================================================================== #
def write_source_manifest(run_id: str, pdf_path: str, *, copy_pdf: bool) -> None:
    """Record where a run's source PDF lives (and optionally keep a copy beside
    the run's debug artefacts) so the crop editor can re-render its pages later.

    Called once per analysis from the pipeline's debug block. Best-effort: any
    failure is logged and swallowed — an analysis must never fail because the
    review layer could not stash a manifest.
    """
    try:
        d = run_dir(run_id)
        d.mkdir(parents=True, exist_ok=True)
        src = Path(pdf_path)
        stored = None
        if copy_pdf and src.exists():
            import shutil
            stored = d / "source.pdf"
            shutil.copyfile(src, stored)
        (d / "source.json").write_text(json.dumps({
            "pdf_path": str(src.resolve()) if src.exists() else str(src),
            "stored": stored.name if stored else None,
            "render_dpi": get_settings().render_dpi,
        }, indent=2), encoding="utf-8")
    except Exception as exc:  # pragma: no cover - never break an analysis
        logger.warning("review crop | source manifest skipped for %s: %s", run_id, exc)


def source_pdf(run_id: str) -> Path | None:
    """The PDF a run was produced from: the copy kept beside the run first, then
    the original upload path recorded in ``source.json``. ``None`` when neither
    survives (e.g. an old run, or a direct API upload whose temp file was
    deleted) — callers degrade to crop-only editing."""
    try:
        d = run_dir(run_id)
    except ValueError:
        return None
    stored = d / "source.pdf"
    if stored.is_file():
        return stored
    try:
        meta = json.loads((d / "source.json").read_text())
    except Exception:
        return None
    p = meta.get("pdf_path")
    if p and Path(p).is_file():
        return Path(p)
    return None


# =========================================================================== #
# Page rendering (identical parameters to app.services.pdf_ingestion)
# =========================================================================== #
def _render(pdf: Path, page: int):
    """Render a 1-based page to an RGB ndarray at ``render_dpi``. Reproduces the
    pipeline's rasterisation EXACTLY (``fitz.Matrix(zoom, zoom)``, ``alpha=False``,
    no rotation) so detection bboxes line up pixel-for-pixel."""
    import fitz  # PyMuPDF
    import numpy as np

    doc = fitz.open(str(pdf))
    try:
        idx = page - 1
        if idx < 0 or idx >= doc.page_count:
            return None
        zoom = get_settings().render_dpi / 72.0
        pix = doc[idx].get_pixmap(matrix=fitz.Matrix(zoom, zoom), alpha=False)
        img = np.frombuffer(pix.samples, dtype=np.uint8).reshape(
            pix.height, pix.width, pix.n)
        if pix.n == 4:
            img = img[:, :, :3]
        return np.ascontiguousarray(img)
    finally:
        doc.close()


def page_png(run_id: str, page: int) -> Path | None:
    """Path to a cached full-page PNG for the crop editor background, rendering
    it on first use. ``None`` when the run's source PDF is unavailable."""
    cache = run_dir(run_id) / "pages" / f"page_{int(page):03d}.png"
    if cache.is_file():
        return cache
    pdf = source_pdf(run_id)
    if pdf is None:
        return None
    img = _render(pdf, int(page))
    if img is None:
        return None
    from PIL import Image
    cache.parent.mkdir(parents=True, exist_ok=True)
    # Keep the cache bounded — this is a debug artefact, not a store.
    existing = sorted(cache.parent.glob("page_*.png"), key=lambda p: p.stat().st_mtime)
    for old in existing[:max(0, len(existing) - _MAX_PAGE_CACHE + 1)]:
        try:
            old.unlink()
        except OSError:
            pass
    Image.fromarray(img).save(cache)
    return cache


def page_info(run_id: str) -> dict[str, Any]:
    """What the crop editor needs to know before opening: whether the page source
    is available, how many pages there are and each page's raster size."""
    pdf = source_pdf(run_id)
    info: dict[str, Any] = {
        "run_id": run_id,
        "available": pdf is not None,
        "render_dpi": get_settings().render_dpi,
        "pages": 0,
        "sizes": {},
    }
    if pdf is None:
        info["reason"] = ("Source PDF for this run is no longer available — "
                          "re-crop is limited to the saved crop.")
        return info
    try:
        import fitz
        doc = fitz.open(str(pdf))
        try:
            zoom = info["render_dpi"] / 72.0
            info["pages"] = doc.page_count
            for i in range(doc.page_count):
                r = doc[i].rect
                info["sizes"][str(i + 1)] = {
                    "w": int(round(r.width * zoom)), "h": int(round(r.height * zoom))}
        finally:
            doc.close()
    except Exception as exc:
        info["available"] = False
        info["reason"] = f"Page source unreadable: {exc}"
    return info


# =========================================================================== #
# Corrections manifest
# =========================================================================== #
def corrections(run_id: str) -> dict[str, dict]:
    """Every human crop correction recorded for a run (``{image_id: record}``)."""
    try:
        data = json.loads((review_dir(run_id) / CORRECTIONS_FILE).read_text())
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def correction_for(run_id: str | None, image_id: str | None) -> dict | None:
    """The correction record for one crop, or ``None``. This is what makes a crop
    ``human_verified``: an approval consults it rather than trusting a flag from
    the client."""
    iid = safe_image_id(image_id)
    if not run_id or not iid:
        return None
    return corrections(run_id).get(iid)


def _write_corrections(run_id: str, data: dict) -> None:
    d = review_dir(run_id)
    d.mkdir(parents=True, exist_ok=True)
    (d / CORRECTIONS_FILE).write_text(json.dumps(data, indent=2, sort_keys=True),
                                      encoding="utf-8")


# =========================================================================== #
# Per-sample decisions (Decision Trace state)
# =========================================================================== #
def decisions(run_id: str) -> dict[str, dict]:
    """Every operator decision recorded against an individual crop of a run,
    keyed by its ``crop_id`` (Decision Trace) or ``image_id`` (Human Review).

    This is the run's own audit surface — it is what lets a Decision Trace card
    still read APPROVED / REJECTED / USED FOR LEARNING after a reload. It never
    replaces the Symbol Library: the library remains the single store of what a
    SYMBOL is, while this records what a human said about one DETECTION of it.
    """
    try:
        data = json.loads((review_dir(run_id) / DECISIONS_FILE).read_text())
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def decision_for(run_id: str | None, key: str | None) -> dict | None:
    if not run_id or not key:
        return None
    return decisions(run_id).get(str(key))


def record_decision(run_id: str, key: str, **fields) -> dict:
    """Merge ``fields`` into one crop's decision record and persist it. Merging
    (rather than replacing) is what lets a crop accumulate its history — approved
    first, then marked for learning — without either action erasing the other."""
    from app.services.symbol_library import _now
    data = decisions(run_id)
    rec = dict(data.get(str(key)) or {})
    rec.update({k: v for k, v in fields.items() if v is not None})
    rec["key"] = str(key)
    rec["ts"] = _now()
    data[str(key)] = rec
    d = review_dir(run_id)
    d.mkdir(parents=True, exist_ok=True)
    (d / DECISIONS_FILE).write_text(json.dumps(data, indent=2, sort_keys=True),
                                    encoding="utf-8")
    return rec


def clear_decision(run_id: str, key: str) -> bool:
    """Drop a crop's decision (used when an action is undone)."""
    data = decisions(run_id)
    if str(key) not in data:
        return False
    data.pop(str(key))
    (review_dir(run_id) / DECISIONS_FILE).write_text(
        json.dumps(data, indent=2, sort_keys=True), encoding="utf-8")
    return True


# =========================================================================== #
# Crop save / restore
# =========================================================================== #
def _next_image_id(run_id: str) -> str:
    d = review_dir(run_id)
    n = len(list(d.glob("*.png"))) if d.exists() else 0
    while True:
        n += 1
        cand = f"corrected_{n:03d}.png"
        if not (d / cand).exists():
            return cand


def save_crop(run_id: str, page: int, bbox: dict, *, image_id: str | None = None,
              actor: str = "human", symbol: str = "", source: str = "review",
              human_verified: bool = True) -> dict:
    """Crop ``bbox`` out of ``page`` of the run's source PDF and store it as the
    run's review crop, so approve/reject act on the CORRECTED image.

    ``bbox`` is ``{x, y, w, h}`` in page-raster pixels at ``render_dpi``. The
    pipeline's own crop is backed up once before the first overwrite, so the
    correction can be undone. Returns the manifest record (with the clamped
    bbox actually used). Raises ``ValueError`` with an operator-readable message
    when the page source is missing or the box is unusable.

    ``human_verified`` records whether a person actually committed this box in
    the crop editor. A caller that merely materialises a crop from a box the
    DETECTOR produced (the Decision-Trace quick-approve) passes False, so
    "human-corrected" keeps meaning what it says.
    """
    pdf = source_pdf(run_id)
    if pdf is None:
        raise ValueError(
            "Source PDF for this run is no longer available, so a new crop "
            "cannot be rendered. Re-run the analysis to enable re-cropping.")
    img = _render(pdf, int(page))
    if img is None:
        raise ValueError(f"Page {page} does not exist in this run's PDF.")

    h_img, w_img = img.shape[:2]
    try:
        x = int(round(float(bbox.get("x", 0))))
        y = int(round(float(bbox.get("y", 0))))
        w = int(round(float(bbox.get("w", 0))))
        h = int(round(float(bbox.get("h", 0))))
    except (TypeError, ValueError):
        raise ValueError("bbox must be numeric {x, y, w, h}.")
    # Normalise a box drawn right-to-left / bottom-to-top, then clamp to the page.
    if w < 0:
        x, w = x + w, -w
    if h < 0:
        y, h = y + h, -h
    x0, y0 = max(0, x), max(0, y)
    x1, y1 = min(w_img, x + w), min(h_img, y + h)
    if x1 - x0 < _MIN_SIDE or y1 - y0 < _MIN_SIDE:
        raise ValueError(
            "The corrected box is empty or outside the page — draw a larger box.")

    iid = safe_image_id(image_id) or _next_image_id(run_id)
    d = review_dir(run_id)
    d.mkdir(parents=True, exist_ok=True)
    target = d / iid

    # Back up the pipeline's original crop exactly once (first correction only).
    if target.exists():
        backup = d / _ORIGINALS_DIR / iid
        if not backup.exists():
            backup.parent.mkdir(parents=True, exist_ok=True)
            try:
                backup.write_bytes(target.read_bytes())
            except OSError as exc:  # pragma: no cover
                logger.warning("review crop | backup skipped for %s: %s", iid, exc)

    from PIL import Image
    Image.fromarray(img[y0:y1, x0:x1]).save(target)

    from app.services.symbol_library import _now
    rec = {
        "image_id": iid,
        "page": int(page),
        "bbox": {"x": x0, "y": y0, "w": x1 - x0, "h": y1 - y0},
        "actor": actor,
        "symbol": symbol,
        "source": source,
        "human_verified": bool(human_verified),
        "ts": _now(),
    }
    data = corrections(run_id)
    data[iid] = rec
    _write_corrections(run_id, data)
    logger.info("review crop | %s saved corrected crop %s p%s %s",
                actor, iid, page, rec["bbox"])
    return rec


def crop_pixels(run_id: str, page: int, bbox: dict, *, pad: int = 0):
    """The pixels of ``bbox`` on ``page`` of the run's source PDF, as a grayscale
    array — WITHOUT writing anything.

    :func:`save_crop` is the operator's crop store: it overwrites the run's review
    crop and records a correction, which is right when a person drew the box and
    wrong when we merely need the image behind a decision. The feedback memory
    needs the latter (a rejected detection must become a negative exemplar even
    though the operator never opened the crop editor), so this is a read-only cut
    at the DETECTOR's own box. Returns ``None`` when the page source is gone or the
    box is unusable — the decision is then still recorded, just without pixels.
    """
    try:
        pdf = source_pdf(run_id)
        if pdf is None:
            # Logged, not silent: a decision recorded without pixels still works
            # positionally but learns nothing visually, and that is worth seeing.
            logger.info("review crop | no page source for %s — decision will be "
                        "recorded without an image", run_id)
            return None
        img = _render(pdf, int(page))
        if img is None:
            logger.info("review crop | page %s does not exist in run %s", page, run_id)
            return None
        h_img, w_img = img.shape[:2]
        x = int(round(float(bbox.get("x", 0))))
        y = int(round(float(bbox.get("y", 0))))
        w = int(round(float(bbox.get("w", 0))))
        h = int(round(float(bbox.get("h", 0))))
        x0, y0 = max(0, x - pad), max(0, y - pad)
        x1, y1 = min(w_img, x + w + pad), min(h_img, y + h + pad)
        if x1 - x0 < _MIN_SIDE or y1 - y0 < _MIN_SIDE:
            return None
        crop = img[y0:y1, x0:x1]
        import cv2
        return cv2.cvtColor(crop, cv2.COLOR_RGB2GRAY) if crop.ndim == 3 else crop
    except Exception as exc:
        logger.warning("review crop | pixel cut skipped for %s p%s: %s",
                       run_id, page, exc)
        return None


def adopt_crop(run_id: str, image_path: str, *, image_id: str | None = None,
               actor: str = "human", symbol: str = "",
               source: str = "trace") -> dict:
    """Promote a crop the RUN already wrote (``lifecycle/crop_0001.png``) into the
    review crop store, so it can be approved or learned from.

    Approving a detection needs *a crop*, not the source PDF — and Decision Trace
    records already carry one, written by ``debug_lifecycle`` at analysis time.
    Without this, every run analysed before the source manifest existed (or with
    ``RETAIN_SOURCE_PDF=0``) could not be actioned at all, because the only way
    into ``review/`` was re-rendering the page.

    The adopted crop is recorded with ``human_verified=False``: it is the
    DETECTOR's own box. Only the crop editor — or an explicit "use for learning"
    — promotes a crop to human ground truth.
    """
    d = run_dir(run_id)
    src = (d / str(image_path)).resolve()
    if not str(src).startswith(str(d.resolve())) or not src.is_file():
        raise ValueError("That crop does not belong to this run.")
    if src.suffix.lower() != ".png":
        raise ValueError("Only PNG run artefacts can be adopted as a review crop.")

    rdir = review_dir(run_id)
    rdir.mkdir(parents=True, exist_ok=True)
    iid = safe_image_id(image_id) or _next_image_id(run_id)
    target = rdir / iid
    if target.resolve() == src:                      # already a review crop
        return {"image_id": iid, "adopted_from": str(image_path), "copied": False}
    target.write_bytes(src.read_bytes())

    from app.services.symbol_library import _now
    rec = {
        "image_id": iid, "page": None, "bbox": None, "actor": actor,
        "symbol": symbol, "source": source, "human_verified": False,
        "adopted_from": str(image_path), "ts": _now(),
    }
    data = corrections(run_id)
    data[iid] = rec
    _write_corrections(run_id, data)
    logger.info("review crop | adopted run artefact %s as review crop %s",
                image_path, iid)
    return {"image_id": iid, "adopted_from": str(image_path), "copied": True,
            "crop": rec}


def restore_crop(run_id: str, image_id: str) -> dict:
    """Undo a crop correction: put the pipeline's original crop back and drop the
    correction record (so the crop stops counting as human-verified). Raises
    ``ValueError`` when there is nothing to restore."""
    iid = safe_image_id(image_id)
    if not iid:
        raise ValueError("Invalid image id.")
    d = review_dir(run_id)
    data = corrections(run_id)
    if iid not in data:
        raise ValueError("This crop has no saved correction to undo.")
    backup = d / _ORIGINALS_DIR / iid
    restored = False
    if backup.is_file():
        (d / iid).write_bytes(backup.read_bytes())
        try:
            backup.unlink()
        except OSError:  # pragma: no cover
            pass
        restored = True
    else:
        # A crop created BY the correction (no pipeline original) simply goes away.
        try:
            (d / iid).unlink()
        except OSError:
            pass
    data.pop(iid, None)
    _write_corrections(run_id, data)
    logger.info("review crop | correction undone for %s (original restored=%s)",
                iid, restored)
    return {"image_id": iid, "restored_original": restored}
