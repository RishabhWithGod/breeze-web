"""Geometry-first **shadow** template builder — evaluation only.

This module builds symbol templates from the legend page's *geometry* (vector
primitives / ink shapes) **independently** of the production text-first builder,
stores them separately as "geometry templates", and emits comparison metrics
against the current templates. It is a SHADOW implementation:

    * It does NOT modify — and is NOT imported by — the pipeline, the template
      matcher, the current template builder, the vector matcher, or any schema.
    * It never merges its templates into production and never affects a run.
    * It only *reads*: it reuses proven geometry helpers from ``vector_matcher``
      and rotation/crop helpers from ``template_matcher`` by import (read-only),
      and it *invokes* the current builder once to obtain a baseline to diff
      against — it changes none of them.

Localization is geometry-first (``GEOMETRY → TEXT``): symbol shapes are found
from vector geometry first, then a canonical label is *optionally* attached from
nearby embedded word boxes (the pluggable text provider). When a legend has no
text layer (raster/vector-only sheets), shapes are still localized but remain
unlabeled — which is exactly what the metrics below quantify.

Entry points:
    * :func:`build_geometry_templates` — the shadow builder (geometry only).
    * :func:`shadow_compare`           — geometry vs current, returns metrics.
    * :func:`run_shadow`               — ingest a PDF read-only, then compare.
    * ``python -m app.services.geometry_shadow_builder <file.pdf> [out_dir]``
"""
from __future__ import annotations

import json
import logging
import time
from dataclasses import dataclass, field
from typing import Any

import numpy as np

# Read-only reuse. Importing does not modify these modules; the shadow builder
# never calls a mutator on them — it only reads geometry and invokes the current
# builder once for the baseline diff.
from app.services import template_matcher as tm
from app.services import vector_matcher as vm
from app.services.legend_detector import LegendResult, classify_label, classify_text
from app.services.pdf_ingestion import Document, Page, ingest_pdf

try:
    import cv2
except Exception:  # pragma: no cover - import guard
    cv2 = None

logger = logging.getLogger(__name__)

_IOU_SIZE = 64          # crops are resized to this square before shape IoU
_DUP_IOU = 0.85         # two crops with shape-IoU above this are near-duplicates
_LABEL_ROW_FRAC = 0.7   # a word is "in the glyph row" within this × glyph height
_LABEL_MAX_GAP_FRAC = 8.0  # a label may sit up to this × glyph width to the right


# --------------------------------------------------------------------------- #
# Geometry template model (stored SEPARATELY from production templates).       #
# --------------------------------------------------------------------------- #
@dataclass
class GeometryTemplate:
    class_name: str | None          # canonical class, or None when unlabelled
    bbox_px: tuple[int, int, int, int]
    crop: np.ndarray                 # grayscale symbol crop
    n_components: int                # connected components in the crop (cleanliness)
    label_source: str = "none"       # "word_box" | "none"


@dataclass
class GeometryResult:
    templates: list[GeometryTemplate] = field(default_factory=list)  # raw (pre-dedup)
    by_class: dict[str, GeometryTemplate] = field(default_factory=dict)  # cleanest/class
    rotation: int = 0
    runtime_ms: float = 0.0


# --------------------------------------------------------------------------- #
# Geometry-first builder.                                                      #
# --------------------------------------------------------------------------- #
def _n_components(crop: np.ndarray) -> int:
    if cv2 is None or crop.size == 0:
        return 0
    b = (crop < 128).astype(np.uint8)
    try:
        n, _ = cv2.connectedComponents(b, connectivity=8)
        return max(0, n - 1)
    except Exception:
        return 0


def _label_from_words(
    bbox_px: tuple[int, int, int, int], words: list
) -> tuple[str | None, str]:
    """Attach a canonical label from the nearest embedded word to the RIGHT of a
    glyph, on the same row (the ``GEOMETRY → TEXT`` association).

    Returns ``(class_or_None, source)``. ``source`` is ``"word_box"`` when text
    was available and matched, else ``"none"``.
    """
    if not words:
        return None, "none"
    gx0, gy0, gx1, gy1 = bbox_px
    gh = max(1.0, gy1 - gy0)
    gw = max(1.0, gx1 - gx0)
    gcy = (gy0 + gy1) / 2.0
    best_txt, best_dx = None, float("inf")
    row_words: list[tuple[float, str]] = []
    for wx0, wy0, wx1, wy1, t in words:
        wcy = (wy0 + wy1) / 2.0
        if abs(wcy - gcy) > _LABEL_ROW_FRAC * gh:
            continue
        if wx0 < gx0:  # only labels to the right of the glyph
            continue
        dx = wx0 - gx1
        if dx > _LABEL_MAX_GAP_FRAC * gw:
            continue
        row_words.append((wx0, str(t)))
        if dx < best_dx:
            best_dx, best_txt = dx, str(t)
    if best_txt is None:
        return None, "none"
    # Prefer classifying the whole row text (description), fall back to the tag.
    row_words.sort()
    row_text = " ".join(t for _x, t in row_words)
    cls = classify_text(row_text) or classify_label(best_txt)
    return cls, "word_box"


def build_geometry_templates(
    legend_page: Page, legend: LegendResult
) -> GeometryResult:
    """Build templates from legend-page geometry alone (shadow; no production).

    Pipeline (all read-only reuse of proven helpers):
      1. candidate glyphs from vector primitives (``vector_matcher._candidate``);
      2. size filter + hatch/stipple suppression (same config thresholds);
      3. union-find clustering into whole glyphs;
      4. rotation-correct each glyph bbox to raster pixels and crop it;
      5. optionally label each crop from nearby embedded word boxes.
    """
    result = GeometryResult()
    if cv2 is None or legend_page.image is None:
        return result
    started = time.perf_counter()

    from app.config import get_settings
    s = get_settings()

    # 1-3: geometry candidates → filter → cluster (reuse vector_matcher).
    cands: list = []
    for d in legend_page.drawings or []:
        c = vm._candidate(d)
        if c is None:
            continue
        if not vm._passes_size(c, s):
            continue
        if c.aspect > s.vector_aspect_max:
            continue
        cands.append(c)
    cands, _dropped = vm._drop_hatch(cands, s)
    clusters = vm._cluster(cands, s.vector_cluster_pt)

    # 4: rotation-correct to raster pixels, crop.
    gray = tm._to_gray(legend_page.image)
    H, W = gray.shape[:2]
    rot = tm._pick_rotation(legend_page, gray)
    result.rotation = rot
    scale = legend_page.scale or 1.0
    words = tm._words_px(legend_page, gray)  # empty on raster legends → unlabelled

    for g in clusters:
        bx0, by0, bx1, by1 = tm._rotate_box(rot, g.x0, g.y0, g.x1, g.y1, scale, W, H)
        ix0, iy0 = int(max(0, bx0)), int(max(0, by0))
        ix1, iy1 = int(min(W, bx1)), int(min(H, by1))
        if ix1 - ix0 < 3 or iy1 - iy0 < 3:
            continue
        crop = gray[iy0:iy1, ix0:ix1]
        if crop.size == 0:
            continue
        cls, src = _label_from_words((ix0, iy0, ix1, iy1), words)
        result.templates.append(
            GeometryTemplate(
                class_name=cls,
                bbox_px=(ix0, iy0, ix1, iy1),
                crop=crop,
                n_components=_n_components(crop),
                label_source=src,
            )
        )

    # 5: one representative per class (cleanest = fewest components, then larger).
    for t in result.templates:
        if not t.class_name:
            continue
        cur = result.by_class.get(t.class_name)
        if cur is None or (t.n_components, -t.crop.size) < (cur.n_components, -cur.crop.size):
            result.by_class[t.class_name] = t

    result.runtime_ms = round((time.perf_counter() - started) * 1000, 1)
    return result


# --------------------------------------------------------------------------- #
# Metric helpers.                                                              #
# --------------------------------------------------------------------------- #
def _shape_iou(a: np.ndarray, b: np.ndarray, size: int = _IOU_SIZE) -> float:
    """IoU of the binarised ink masks of two crops, resized to a common square.

    Measures how similar the *symbol shape* captured by each method is — a
    location-free agreement signal (the current builder returns crops, not
    positions, so region IoU is not available without changing it)."""
    if cv2 is None or a is None or b is None or a.size == 0 or b.size == 0:
        return 0.0

    def mask(c: np.ndarray) -> np.ndarray:
        g = c if c.ndim == 2 else cv2.cvtColor(c, cv2.COLOR_RGB2GRAY)
        g = cv2.resize(g, (size, size), interpolation=cv2.INTER_AREA)
        return (g < 128).astype(np.uint8)

    ma, mb = mask(a), mask(b)
    inter = int((ma & mb).sum())
    union = int((ma | mb).sum())
    return round(inter / union, 3) if union else 0.0


def _crop_quality(crop: np.ndarray) -> float:
    """Heuristic crop quality in ``[0, 1]``: line-art ink density in a sensible
    band, a small number of connected components, and adequate size."""
    if crop is None or crop.size == 0:
        return 0.0
    g = crop if crop.ndim == 2 else cv2.cvtColor(crop, cv2.COLOR_RGB2GRAY)
    ink = float((g < 128).mean())
    if 0.08 <= ink <= 0.50:
        ink_score = 1.0
    else:
        ink_score = max(0.0, 1.0 - abs(ink - 0.29) / 0.40)
    ncomp = _n_components(g)
    comp_score = 1.0 / (1.0 + max(0, ncomp - 1) * 0.15)
    h, w = g.shape[:2]
    size_score = 1.0 if min(h, w) >= 8 else min(h, w) / 8.0
    return round(0.5 * ink_score + 0.3 * comp_score + 0.2 * size_score, 3)


def _duplicate_rate(crops: list[np.ndarray]) -> float:
    """Fraction of crops that are a near-duplicate (shape-IoU ≥ ``_DUP_IOU``) of
    an earlier crop in the list."""
    n = len(crops)
    if n < 2:
        return 0.0
    dup = 0
    for i in range(n):
        for j in range(i):
            if _shape_iou(crops[i], crops[j]) >= _DUP_IOU:
                dup += 1
                break
    return round(dup / n, 3)


# --------------------------------------------------------------------------- #
# Shadow comparison.                                                           #
# --------------------------------------------------------------------------- #
def shadow_compare(document: Document, legend: LegendResult) -> dict[str, Any]:
    """Build geometry templates and diff them against the current templates.

    Returns a metrics dict only — nothing is merged or persisted here.
    """
    if legend.page_index is None:
        return {"error": "no legend page"}
    legend_page = document.pages[legend.page_index]

    # --- geometry (shadow) ---
    geo = build_geometry_templates(legend_page, legend)

    # --- current (production) builder, invoked read-only for the baseline ---
    t0 = time.perf_counter()
    text_templates: dict[str, np.ndarray] = tm._build_templates(legend_page, legend)
    text_ms = round((time.perf_counter() - t0) * 1000, 1)

    geo_classes = set(geo.by_class)
    text_classes = set(text_templates)
    shared = geo_classes & text_classes
    union = geo_classes | text_classes

    iou_per_class = {
        c: _shape_iou(geo.by_class[c].crop, text_templates[c]) for c in sorted(shared)
    }
    mean_iou = round(sum(iou_per_class.values()) / len(iou_per_class), 3) if iou_per_class else 0.0

    geo_q = [_crop_quality(t.crop) for t in geo.by_class.values()]
    text_q = [_crop_quality(c) for c in text_templates.values()]

    labelled = sum(1 for t in geo.templates if t.class_name)
    return {
        "legend_page": legend_page.number,
        "rotation": geo.rotation,
        "runtime_ms": {
            "geometry": geo.runtime_ms,
            "current": text_ms,
            "ratio": round(geo.runtime_ms / text_ms, 2) if text_ms else None,
        },
        "counts": {
            "geometry_raw_crops": len(geo.templates),
            "geometry_labelled_crops": labelled,
            "geometry_classes": len(geo_classes),
            "text_classes": len(text_classes),
        },
        "overlap": sorted(shared),
        "overlap_count": len(shared),
        "unique_geometry": sorted(geo_classes - text_classes),
        "unique_text": sorted(text_classes - geo_classes),
        "class_agreement_jaccard": round(len(shared) / len(union), 3) if union else 0.0,
        "iou_per_shared_class": iou_per_class,
        "mean_iou": mean_iou,
        "crop_quality": {
            "geometry_mean": round(sum(geo_q) / len(geo_q), 3) if geo_q else 0.0,
            "text_mean": round(sum(text_q) / len(text_q), 3) if text_q else 0.0,
        },
        "duplicate_rate": {
            "geometry": _duplicate_rate([t.crop for t in geo.templates]),
            "text": _duplicate_rate(list(text_templates.values())),
        },
    }


def run_shadow(pdf_path: str, original_name: str = "drawing.pdf") -> dict[str, Any]:
    """Ingest ``pdf_path`` read-only, detect the legend, and run the comparison.

    Standalone: uses the existing ingestion + legend detection without touching
    the pipeline. Nothing is written and no production stage runs.
    """
    from app.services.legend_detector import detect_legend

    document = ingest_pdf(pdf_path, fallback_name=original_name)
    legend = detect_legend(document)
    metrics = shadow_compare(document, legend)
    metrics["pdf"] = original_name
    return metrics


# --------------------------------------------------------------------------- #
# CLI — ``python -m app.services.geometry_shadow_builder <file.pdf> [out_dir]``#
# --------------------------------------------------------------------------- #
if __name__ == "__main__":  # pragma: no cover
    import sys
    from pathlib import Path

    logging.basicConfig(level=logging.INFO)
    if len(sys.argv) < 2:
        print("usage: python -m app.services.geometry_shadow_builder <file.pdf> [out_dir]")
        raise SystemExit(2)

    metrics = run_shadow(sys.argv[1], original_name=Path(sys.argv[1]).name)
    print(json.dumps(metrics, indent=2, default=str))

    # Optionally persist the geometry crops SEPARATELY (never into production).
    if len(sys.argv) >= 3:
        from PIL import Image

        out = Path(sys.argv[2])
        out.mkdir(parents=True, exist_ok=True)
        doc = ingest_pdf(sys.argv[1])
        from app.services.legend_detector import detect_legend

        leg = detect_legend(doc)
        geo = build_geometry_templates(doc.pages[leg.page_index], leg)
        for i, t in enumerate(geo.templates):
            name = (t.class_name or "unlabelled").replace(" ", "_")
            try:
                Image.fromarray(t.crop).save(out / f"geo_{i:03d}_{name}.png")
            except Exception:
                pass
        (out / "metrics.json").write_text(json.dumps(metrics, indent=2, default=str))
        print(f"geometry templates + metrics written to {out}")
