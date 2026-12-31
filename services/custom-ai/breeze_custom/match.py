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


def strip_long_lines(gray: np.ndarray, length: int) -> np.ndarray:
    """The page with long straight horizontal and vertical strokes (walls, grid lines, table rules) turned white.
    A symbol drawn on a wall then looks like the clean legend copy, so it matches as well as a free-standing one."""
    ink = (gray < INK).astype(np.uint8)
    h = cv2.morphologyEx(ink, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_RECT, (length, 1)))
    v = cv2.morphologyEx(ink, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_RECT, (1, length)))
    out = gray.copy()
    out[(h | v).astype(bool)] = 255
    return out


MAX_PEAKS = 2000  # per rotation; real symbols never come close


def find(page: np.ndarray, template: np.ndarray, name: str, threshold: float,
         rotations: tuple[int, ...] = (0, 90, 180, 270)) -> list[Hit]:
    """`page` and `template` should both come from `prepare`."""
    hits: list[Hit] = []
    if template.std() < 8:
        return hits
    seen: set[bytes] = set()
    for rot in rotations:
        tpl = np.ascontiguousarray(np.rot90(template, k=rot // 90))
        sig = tpl.tobytes()
        if sig in seen:  # symmetric symbol, same image as an earlier rotation
            continue
        seen.add(sig)
        th, tw = tpl.shape
        if th < 6 or tw < 6 or th > page.shape[0] or tw > page.shape[1]:
            continue
        res = cv2.matchTemplate(page, tpl, cv2.TM_CCOEFF_NORMED)
        k = cv2.getStructuringElement(cv2.MORPH_RECT, (max(3, tw // 2) | 1, max(3, th // 2) | 1))
        peaks = (res >= threshold) & (res == cv2.dilate(res, k))
        ys, xs = np.nonzero(peaks)
        if len(ys) > MAX_PEAKS:  # a line-like "symbol" matches everywhere; keep the best and move on
            top = np.argsort(res[ys, xs])[-MAX_PEAKS:]
            ys, xs = ys[top], xs[top]
        for y, x in zip(ys, xs):
            hits.append(Hit(float(x), float(y), float(x + tw), float(y + th), float(res[y, x]), rot, name))
    return nms(hits)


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
