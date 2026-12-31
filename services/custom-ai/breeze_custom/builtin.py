"""Standard symbols for sets that have no device legend.

Some drawing sets show receptacles on the power plan but never explain the symbol, because the standard one
(a small circle with two bars through it) is assumed. When the legend has no receptacle row, the engine looks
for that standard symbol instead, at the sizes drawings commonly use, and keeps the size that fits the sheet.
GFCI receptacles are the same symbol with "GFCI" or "GFI" written beside it.
"""
from __future__ import annotations

import cv2
import numpy as np

from .detect import Mark, Template, find_marks
from .match import INK, prepare
from .pdfdoc import PdfPage

RADII_PT = (3.0, 3.5, 4.0, 5.0, 6.0, 7.0)  # circle radius on the sheet
NAMES = {
    "duplex": ("Duplex receptacle (standard symbol, no legend)", "receptacle", ""),
    "gfci": ("GFCI receptacle (standard symbol, no legend)", "gfci", "GFCI"),
    "quad": ("Quad receptacle (standard symbol, no legend)", "receptacle", ""),
}


def _draw(shape: str, r_px: float, lw: int) -> np.ndarray:
    ext = r_px * 11 / 7  # the bars run a little past the circle
    off = r_px * 3 / 7
    size = int(2 * ext + 2 * r_px) + 8
    img = np.full((size, size), 255, np.uint8)
    c = size // 2
    cv2.circle(img, (c, c), int(round(r_px)), 0, lw, cv2.LINE_AA)
    if shape in ("wall", "wall_quad"):
        # The other common style: two close bars through the circle, running out to the wall on one side.
        off = r_px * 0.3
        for d in (-off, off):
            cv2.line(img, (int(round(c + d)), int(round(c - r_px))), (int(round(c + d)), int(round(c + 2.5 * r_px))), 0, lw,
                     cv2.LINE_AA)
        if shape == "wall_quad":  # a double duplex: a line straight across the circle
            cv2.line(img, (int(round(c - r_px)), c), (int(round(c + r_px)), c), 0, lw, cv2.LINE_AA)
    else:
        for d in (-off, off):
            cv2.line(img, (int(round(c + d)), int(round(c - ext))), (int(round(c + d)), int(round(c + ext))), 0, lw, cv2.LINE_AA)
            if shape == "quad":
                cv2.line(img, (int(round(c - ext)), int(round(c + d))), (int(round(c + ext)), int(round(c + d))), 0, lw, cv2.LINE_AA)
    ys, xs = np.nonzero(img < INK)
    return img[max(0, ys.min() - 2):ys.max() + 3, max(0, xs.min() - 2):xs.max() + 3]


STYLES = (("duplex", "duplex", 0.45), ("gfci", "duplex", 0.45), ("quad", "quad", 0.45),
          ("duplex", "wall", 0.8), ("gfci", "wall", 0.8), ("quad", "wall_quad", 0.8))


def templates(dpi: int, r_pt: float, page_no: int) -> list[Template]:
    k = dpi / 72.0
    out = []
    for key, shape, lw_pt in STYLES:
        name, kind, tag = NAMES[key]
        img = _draw(shape, r_pt * k, max(1, int(round(lw_pt * k))))
        t = Template(f"std_{key}" + ("_w" if shape.startswith("wall") else ""), name, kind, "Devices", prepare(img), img < INK, "",
                     page_no, (0.0, 0.0, 0.0, 0.0), tag=tag)
        out.append(t)
    return out


DPI = 150  # these symbols are small; match them with enough detail whatever the legend's symbols needed


def find_standard(page: PdfPage, threshold: float, exclude_pt: list, min_coverage: float) -> list[Mark]:
    """Standard receptacle symbols on one sheet, at the one size (and its neighbours) that this sheet uses."""
    dpi = DPI
    gray = page.render_gray(dpi)
    by_size: list[list[Mark]] = []
    for r in RADII_PT:
        by_size.append(find_marks(page, gray, dpi, templates(dpi, r, page.number), threshold, exclude_pt, min_coverage,
                                  loose_text=True))
    counts = [sum(1 for x in m if x.score >= 0.8) for m in by_size]  # clear matches decide the size
    if not any(counts):
        return []
    best = int(np.argmax(counts))
    keep = [m for i in range(max(0, best - 1), min(len(by_size), best + 2)) for m in by_size[i]]
    # One mark per spot across sizes: the best match wins.
    keep.sort(key=lambda m: -m.score)
    out: list[Mark] = []
    for m in keep:
        x0, y0, x1, y1 = m.bbox_pt
        if any(min(x1, o.bbox_pt[2]) - max(x0, o.bbox_pt[0]) > 0 and min(y1, o.bbox_pt[3]) - max(y0, o.bbox_pt[1]) > 0 for o in out):
            continue
        out.append(m)
    canon: dict[str, Template] = {}
    for m in out:
        m.confidence = round(m.confidence * 0.8, 3)  # no legend to confirm the symbol
        key = m.template.id.removesuffix("_w")  # both drawing styles count as the same item
        if m.template.id != key:
            m.template = canon.setdefault(key, Template(key, m.template.name, m.template.kind, m.template.category,
                                                        m.template.gray, m.template.ink, "", m.template.page,
                                                        m.template.bbox_pt, tag=m.template.tag))
    return out
