"""Reads lettering on sheets whose text was exported as drawn shapes (no text layer), so titles,
scales, legends and text symbols work there too. Runs RapidOCR (PaddleOCR models on ONNX) locally."""
from __future__ import annotations

import os
from functools import lru_cache
from typing import TYPE_CHECKING

import numpy as np

if TYPE_CHECKING:
    from .pdfdoc import Word

OCR_DPI = 150
TILE = 1600  # px; the detector shrinks bigger images and loses small lettering
OVERLAP = 240
EDGE = 16  # px; a phrase this close to an inner tile edge may be cut off
MIN_CONF = 0.6


@lru_cache(maxsize=1)
def _engine():
    try:
        from rapidocr_onnxruntime import RapidOCR
        import rapidocr_onnxruntime.utils as ort_utils
    except ImportError:
        return None
    threads = int(os.environ.get("OCR_THREADS", "0"))  # 0: onnxruntime's default, one per core
    if threads > 0:
        make = ort_utils.SessionOptions

        def options():
            o = make()
            o.intra_op_num_threads = threads
            return o
        ort_utils.SessionOptions = options
    return RapidOCR()


def available() -> bool:
    return _engine() is not None


def read_words(gray: np.ndarray, dpi: int = OCR_DPI) -> list["Word"]:
    """Words in PDF points (top-left origin) from a page rendered at dpi."""
    from .pdfdoc import Word

    eng = _engine()
    if eng is None:
        return []
    k = dpi / 72.0
    rgb = np.repeat(gray[:, :, None], 3, axis=2)
    h, w = gray.shape
    step = TILE - OVERLAP
    phrases: list[tuple[float, float, float, float, str]] = []
    for ty in range(0, max(1, h - OVERLAP), step):
        for tx in range(0, max(1, w - OVERLAP), step):
            tile = rgb[ty:ty + TILE, tx:tx + TILE]
            if (tile < 200).mean() < 0.002:
                continue  # blank paper
            res, _ = eng(tile)
            for box, text, conf in res or []:
                if float(conf) < MIN_CONF or not text.strip():
                    continue
                xs = [p[0] for p in box]
                ys = [p[1] for p in box]
                x0, y0, x1, y1 = tx + min(xs), ty + min(ys), tx + max(xs), ty + max(ys)
                # A phrase cut by the tile edge is usually read again whole by the neighbouring tile.
                edge = (x0 - tx < EDGE and tx > 0) or (y0 - ty < EDGE and ty > 0) or \
                       (tx + tile.shape[1] - x1 < EDGE and tx + TILE < w) or (ty + tile.shape[0] - y1 < EDGE and ty + TILE < h)
                phrases.append((x0, y0, x1, y1, text.strip(), edge))
    return [wd for ph in _dedupe(phrases) for wd in _split(ph, k, Word)]


def _dedupe(phrases):
    """Whole reads first, then cut-off reads only where nothing whole overlaps them."""
    out: list[tuple[float, float, float, float, str]] = []
    for p in sorted(phrases, key=lambda p: (p[5], -(p[2] - p[0]) * (p[3] - p[1]))):
        if any(_overlap(p, q) > (0.0 if p[5] else 0.5) for q in out):
            continue
        out.append(p[:5])
    return out


def _overlap(a, b) -> float:
    """Shared area as a share of the smaller box."""
    w = min(a[2], b[2]) - max(a[0], b[0])
    h = min(a[3], b[3]) - max(a[1], b[1])
    if w <= 0 or h <= 0:
        return 0.0
    small = min((a[2] - a[0]) * (a[3] - a[1]), (b[2] - b[0]) * (b[3] - b[1]))
    return w * h / max(small, 1e-6)


def _split(p, k: float, Word):
    """One OCR phrase into words, spreading the box width by character count."""
    x0, y0, x1, y1, text = p
    parts = text.split()
    total = sum(len(s) for s in parts) + len(parts) - 1
    per = (x1 - x0) / max(1, total)
    size = (y1 - y0) / k * 0.8
    out, pos = [], 0
    for s in parts:
        a, b = x0 + pos * per, x0 + (pos + len(s)) * per
        out.append(Word(s, a / k, y0 / k, b / k, y1 / k, size))
        pos += len(s) + 1
    return out
