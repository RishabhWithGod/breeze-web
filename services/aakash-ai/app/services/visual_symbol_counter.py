"""Count legend glyph marks on plan pages when labels have no OCR/text.

Uses perceptual hashes of legend crops and a sliding window over a gray
page render. No OpenCV dependency. Soft-fails on bad crops or huge pages.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import fitz

from app.services.symbol_identity import (
    NORMALIZED_IMAGE_SIZE,
    SIMILAR_HASH_DISTANCE,
    _average_hash,
    _crop_near_white,
    _resize_gray,
    hamming_distance,
)

# Cap work on large construction sheets so local takeoff stays demo-safe.
_MAX_PAGE_PIXELS = 2_500_000
_MAX_TEMPLATE_EDGE = 96
_MIN_TEMPLATE_EDGE = 8


@dataclass(frozen=True)
class VisualHit:
    """Match center and size in display-space points (the space ``get_pixmap`` renders)."""

    x: float
    y: float
    distance: int
    width: float = 0.0
    height: float = 0.0


@dataclass(frozen=True)
class _Template:
    hash: str
    width: int
    height: int


def count_symbol_on_page(
    page: fitz.Page,
    template_path: Path | str,
    *,
    dpi: int = 100,
    max_distance: int = SIMILAR_HASH_DISTANCE,
    step_ratio: float = 0.35,
    max_hits: int = 250,
) -> list[VisualHit]:
    """Return page-coordinate centers for glyph matches of ``template_path``."""
    source = Path(template_path)
    if not source.is_file():
        return []
    scale = max(0.5, min(2.5, float(dpi) / 72.0))
    try:
        template = _load_template(source, scale=scale)
        if template is None:
            return []
        pixmap = page.get_pixmap(matrix=fitz.Matrix(scale, scale), colorspace=fitz.csGRAY, alpha=False)
        if pixmap.width * pixmap.height > _MAX_PAGE_PIXELS:
            shrink = (_MAX_PAGE_PIXELS / float(pixmap.width * pixmap.height)) ** 0.5
            scale *= shrink
            template = _load_template(source, scale=scale)
            if template is None:
                return []
            pixmap = page.get_pixmap(matrix=fitz.Matrix(scale, scale), colorspace=fitz.csGRAY, alpha=False)
    except Exception:
        return []
    return _slide_match(
        pixmap.samples,
        pixmap.width,
        pixmap.height,
        template,
        scale=scale,
        max_distance=max_distance,
        step_ratio=step_ratio,
        max_hits=max_hits,
    )


def _load_template(path: Path, *, scale: float) -> _Template | None:
    document = fitz.open(path)
    try:
        if document.page_count < 1:
            return None
        pixmap = document[0].get_pixmap(
            matrix=fitz.Matrix(scale, scale),
            colorspace=fitz.csGRAY,
            alpha=False,
        )
        cropped, width, height = _crop_near_white(pixmap.samples, pixmap.width, pixmap.height)
    except Exception:
        return None
    finally:
        document.close()

    edge = max(width, height)
    if edge < _MIN_TEMPLATE_EDGE:
        return None
    if edge > _MAX_TEMPLATE_EDGE:
        factor = _MAX_TEMPLATE_EDGE / float(edge)
        new_w = max(_MIN_TEMPLATE_EDGE, int(round(width * factor)))
        new_h = max(_MIN_TEMPLATE_EDGE, int(round(height * factor)))
        shrunk = bytearray(new_w * new_h)
        for y in range(new_h):
            src_y = min(height - 1, y * height // new_h)
            for x in range(new_w):
                src_x = min(width - 1, x * width // new_w)
                shrunk[y * new_w + x] = cropped[src_y * width + src_x]
        cropped, width, height = bytes(shrunk), new_w, new_h

    normalized = _resize_gray(cropped, width, height, NORMALIZED_IMAGE_SIZE)
    return _Template(hash=_average_hash(normalized), width=width, height=height)


def _slide_match(
    samples: bytes,
    page_width: int,
    page_height: int,
    template: _Template,
    *,
    scale: float,
    max_distance: int,
    step_ratio: float,
    max_hits: int,
) -> list[VisualHit]:
    tw, th = template.width, template.height
    if tw > page_width or th > page_height:
        return []
    step = max(2, int(min(tw, th) * max(0.2, min(0.8, step_ratio))))
    ink_floor = max(4, int(tw * th * 0.05))
    raw: list[tuple[float, float, int]] = []
    for y in range(0, page_height - th + 1, step):
        for x in range(0, page_width - tw + 1, step):
            window = bytearray(tw * th)
            for row in range(th):
                start = (y + row) * page_width + x
                window[row * tw : (row + 1) * tw] = samples[start : start + tw]
            if sum(1 for pixel in window if pixel < 245) < ink_floor:
                continue
            cropped, cw, ch = _crop_near_white(bytes(window), tw, th)
            if max(cw, ch) < _MIN_TEMPLATE_EDGE:
                continue
            candidate = _average_hash(_resize_gray(cropped, cw, ch, NORMALIZED_IMAGE_SIZE))
            distance = hamming_distance(template.hash, candidate)
            if distance <= max_distance:
                # Center of the window in page points.
                raw.append(((x + tw / 2) / scale, (y + th / 2) / scale, distance))
                if len(raw) >= max_hits * 4:
                    break
        if len(raw) >= max_hits * 4:
            break
    # Overlapping windows on one glyph often hash-match; keep roughly one hit per mark.
    return _nms(
        raw,
        separation=max(tw, th) * 0.85 / scale,
        max_hits=max_hits,
        width=tw / scale,
        height=th / scale,
    )


def _nms(
    hits: list[tuple[float, float, int]],
    *,
    separation: float,
    max_hits: int,
    width: float = 0.0,
    height: float = 0.0,
) -> list[VisualHit]:
    ordered = sorted(hits, key=lambda item: (item[2], item[0], item[1]))
    kept: list[VisualHit] = []
    min_sep_sq = separation * separation
    for x, y, distance in ordered:
        if any((x - hit.x) ** 2 + (y - hit.y) ** 2 < min_sep_sq for hit in kept):
            continue
        kept.append(VisualHit(x=x, y=y, distance=distance, width=width, height=height))
        if len(kept) >= max_hits:
            break
    return kept
