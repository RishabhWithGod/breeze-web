"""Reads lettering that a PDF draws as line strokes with no text behind it (AutoCAD SHX fonts exported without
their hidden text notes). Uses RapidOCR, an open-source text reader that runs on this server: no outside service.

Only used where it's needed (a legend whose description lines have no text), because it takes a few seconds per
legend. If the OCR package isn't installed, this quietly does nothing and the legend is reported as unreadable.
"""
from __future__ import annotations

import logging
from functools import lru_cache
from typing import Optional

import numpy as np

from .pdfdoc import PdfPage, Word, split_line

log = logging.getLogger(__name__)
OCR_DPI = 200
MIN_SCORE = 0.6


@lru_cache(maxsize=1)
def _engine():
    try:
        from rapidocr_onnxruntime import RapidOCR
    except Exception:  # not installed
        log.info("rapidocr-onnxruntime not installed; stroked lettering can't be read")
        return None
    return RapidOCR()


def available() -> bool:
    return _engine() is not None


def read_region(page: PdfPage, box: tuple[float, float, float, float]) -> list[Word]:
    """Words read from one area of the page, in page points."""
    eng = _engine()
    if eng is None:
        return []
    x0, y0, x1, y1 = (max(0.0, box[0]), max(0.0, box[1]), min(page.width, box[2]), min(page.height, box[3]))
    if x1 - x0 < 10 or y1 - y0 < 10:
        return []
    k = OCR_DPI / 72.0
    gray = page.render_gray(OCR_DPI)
    crop = gray[int(y0 * k):int(y1 * k), int(x0 * k):int(x1 * k)]
    if crop.size == 0:
        return []
    res, _ = eng(np.ascontiguousarray(np.stack([crop] * 3, axis=-1)))
    out: list[Word] = []
    for quad, text, score in res or []:
        if float(score) < MIN_SCORE or not text.strip():
            continue
        xs = [p[0] for p in quad]
        ys = [p[1] for p in quad]
        bx0, bx1 = x0 + min(xs) / k, x0 + max(xs) / k
        top, bottom = y0 + min(ys) / k, y0 + max(ys) / k
        if bx1 - bx0 < bottom - top:  # vertical text
            continue
        # The OCR box has some padding around the letters; letter height is about 75% of it.
        out += split_line(text, bx0, top, bx1, bottom, 0.75 * (bottom - top))
    return out


def add_words(page: PdfPage, box: tuple[float, float, float, float]) -> int:
    """Reads an area and adds its words to the page's text, skipping spots that already have real text."""
    real = page.words
    new = [w for w in read_region(page, box)
           if not any(r.x0 < w.x1 and r.x1 > w.x0 and r.top < w.bottom and r.bottom > w.top for r in real)]
    if new:
        real.extend(new)
        page.__dict__.pop("lines", None)  # regroup text lines with the new words
    return len(new)


def region_below(page: PdfPage, x0: float, top: float, x1: float, height: Optional[float] = None) -> tuple[float, float, float, float]:
    return (x0, top, x1, top + (height if height is not None else 0.45 * page.height))
