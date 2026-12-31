"""Finds every copy of a symbol image on a page image (normalized cross-correlation, 4 rotations)."""
from __future__ import annotations

from dataclasses import dataclass

import cv2
import numpy as np

INK = 200  # gray level below which a pixel counts as ink


@dataclass
class Hit:
    x0: float
    y0: float
    x1: float
    y1: float
    score: float
    rotation: int
    template: str

    @property
    def area(self) -> float:
        return (self.x1 - self.x0) * (self.y1 - self.y0)


def prepare(img: np.ndarray) -> np.ndarray:
    """Slight blur so anti-aliasing and small rendering differences don't break a match."""
    return cv2.GaussianBlur(img, (3, 3), 0)


def ink_bbox(crop: np.ndarray, min_pixels: int = 12) -> tuple[int, int, int, int] | None:
    """Bounding box of the ink in a crop, ignoring table rules that run across the whole crop."""
    ink = crop < INK
    if ink.size == 0:
        return None
    rows = ink.mean(axis=1) > 0.85
    cols = ink.mean(axis=0) > 0.85
    ink = ink.copy()
    ink[rows, :] = False
    ink[:, cols] = False
    if ink.sum() < min_pixels:
        return None
    ys, xs = np.nonzero(ink)
    return int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1


class PageImage:
    """A prepared page plus a half-size copy for the fast first pass."""

    def __init__(self, gray: np.ndarray):
        self.full = prepare(gray)
        self.half = cv2.resize(self.full, None, fx=0.5, fy=0.5, interpolation=cv2.INTER_AREA)


def _rotations(template: np.ndarray, rotations: tuple[int, ...]) -> list[tuple[int, np.ndarray]]:
    """Rotated copies, skipping ones that look the same as one already kept (symmetric symbols)."""
    kept: list[tuple[int, np.ndarray]] = []
    for rot in rotations:
        tpl = np.ascontiguousarray(np.rot90(template, k=rot // 90))
        same = False
        for _, other in kept:
            if other.shape == tpl.shape and cv2.matchTemplate(tpl, other, cv2.TM_CCOEFF_NORMED)[0, 0] > 0.97:
                same = True
                break
        if not same:
            kept.append((rot, tpl))
    return kept


def find(page: PageImage, template: np.ndarray, name: str, threshold: float,
         rotations: tuple[int, ...] = (0, 90, 180, 270)) -> list[Hit]:
    """`template` should come from `prepare`. Searches the half-size page first, then confirms
    each candidate at full size, which is several times faster than a full-size search."""
    hits: list[Hit] = []
    if template.std() < 8:
        return hits
    H, W = page.full.shape
    for rot, tpl in _rotations(template, rotations):
        th, tw = tpl.shape
        if th < 6 or tw < 6 or th > H or tw > W:
            continue
        small = cv2.resize(tpl, None, fx=0.5, fy=0.5, interpolation=cv2.INTER_AREA)
        if min(small.shape) >= 6 and small.std() >= 8:
            res = cv2.matchTemplate(page.half, small, cv2.TM_CCOEFF_NORMED)
            sh, sw = small.shape
            cands = _peaks(res, threshold - 0.2, sw, sh)
            for y, x in cands:
                fx, fy = int(x * 2), int(y * 2)
                x0, y0 = max(0, fx - 4), max(0, fy - 4)
                x1, y1 = min(W, fx + tw + 4), min(H, fy + th + 4)
                roi = page.full[y0:y1, x0:x1]
                if roi.shape[0] < th or roi.shape[1] < tw:
                    continue
                r = cv2.matchTemplate(roi, tpl, cv2.TM_CCOEFF_NORMED)
                _, best, _, (bx, by) = cv2.minMaxLoc(r)
                if best >= threshold:
                    hits.append(Hit(float(x0 + bx), float(y0 + by), float(x0 + bx + tw), float(y0 + by + th), float(best), rot, name))
        else:
            res = cv2.matchTemplate(page.full, tpl, cv2.TM_CCOEFF_NORMED)
            for y, x in _peaks(res, threshold, tw, th):
                hits.append(Hit(float(x), float(y), float(x + tw), float(y + th), float(res[y, x]), rot, name))
    return nms(hits)


def _peaks(res: np.ndarray, threshold: float, tw: int, th: int) -> list[tuple[int, int]]:
    k = cv2.getStructuringElement(cv2.MORPH_RECT, (max(3, tw // 2) | 1, max(3, th // 2) | 1))
    peaks = (res >= threshold) & (res == cv2.dilate(res, k))
    ys, xs = np.nonzero(peaks)
    return list(zip(ys.tolist(), xs.tolist()))


def _overlap(a: Hit, b: Hit) -> tuple[float, float]:
    ix = max(0.0, min(a.x1, b.x1) - max(a.x0, b.x0))
    iy = max(0.0, min(a.y1, b.y1) - max(a.y0, b.y0))
    inter = ix * iy
    if inter == 0:
        return 0.0, 0.0
    return inter / (a.area + b.area - inter), inter / min(a.area, b.area)


def nms(hits: list[Hit], iou: float = 0.3) -> list[Hit]:
    kept: list[Hit] = []
    for h in sorted(hits, key=lambda h: -h.score):
        if all(_overlap(h, k)[0] < iou for k in kept):
            kept.append(h)
    return kept


def resolve(hits: list[Hit], contain: float = 0.6, margin: float = 0.06) -> list[Hit]:
    """Merges hits from different symbols at one spot. A larger symbol that contains a smaller one
    (a GFCI drawn as a duplex plus "GFI") wins when its score is close, so the spot counts once."""
    kept: list[Hit] = []
    for h in sorted(hits, key=lambda h: -h.score):
        clash = None
        for i, k in enumerate(kept):
            iou, small = _overlap(h, k)
            if iou >= 0.3 or small >= contain:
                clash = i
                break
        if clash is None:
            kept.append(h)
        elif h.area > 1.3 * kept[clash].area and h.score >= kept[clash].score - margin:
            kept[clash] = h
    return kept
