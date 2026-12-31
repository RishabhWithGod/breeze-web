"""Finds symbol legends on a page and cuts out each symbol with its description."""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Optional

import numpy as np

from .match import INK
from .pdfdoc import PdfPage, TextLine

HEADER = re.compile(r"\b(LEGEND|SYMBOLS?|MATERIAL LIST)\b")
# a fixture schedule whose first column is a drawing of each fixture works as a legend
FIXTURE_SCHEDULE = re.compile(r"\b(LUMINAIRE|LIGHTING FIXTURE|LIGHT FIXTURE|FIXTURE)S?\s+SCHEDULE\b")
COLUMN_HEADS = {"SYMBOL", "SYMBOLS", "DESCRIPTION", "DESC.", "DESC", "TYPE", "MARK", "TAG", "REMARKS", "NOTES"}
SYMBOL_COL_PT = 90.0  # widest symbol column we look in, 1.25 in
COL_TOL = 6.0
MAX_DEPTH_PT = 1300.0


@dataclass
class LegendRow:
    page: int
    text: str
    bbox_pt: tuple[float, float, float, float]  # the symbol only
    template: np.ndarray  # grayscale crop at the match DPI
    words_inside: set[str] = field(default_factory=set)  # text drawn as part of the symbol, e.g. "GFI"
    text_only: bool = False  # the symbol is just characters, e.g. "S" for a switch
    text_line_index: int = -1
    schedule: bool = False  # cut from a fixture schedule's symbol column, not a legend


@dataclass
class LegendBlock:
    page: int
    bbox_pt: tuple[float, float, float, float]  # whole legend, excluded from counting
    rows: list[LegendRow]


def find_legends(page: PdfPage, gray: np.ndarray, dpi: int) -> list[LegendBlock]:
    k = dpi / 72.0
    lines = page.lines
    blocks: list[LegendBlock] = []
    for head in lines:
        up = head.text.upper()
        if up.strip().rstrip(":") in COLUMN_HEADS or len(head.text) > 45:
            continue
        sym_head = None
        if not HEADER.search(up):
            sym_head = FIXTURE_SCHEDULE.search(up) and _symbol_column_head(head, lines)
            if not sym_head:
                continue
        below = [l for l in lines if head.bottom - 1 <= l.top <= head.bottom + MAX_DEPTH_PT
                 and head.x0 - 250 <= l.x0 <= head.x1 + 600 and l is not head]
        cols = _columns(below)
        if sym_head:
            # a schedule: only the description column right of the SYMBOL heading, and the
            # symbol cell is as wide on the left of the heading's centre as on its right
            right = sorted((c for c in cols if c[0] > sym_head.x1), key=lambda c: c[0])
            if right:
                # a schedule's description cells start a few points apart: one column
                x0 = right[0][0]
                merged = sorted((l for x, ls in right if x - x0 <= 8 for l in ls), key=lambda l: l.top)
                cols = [(x0, merged)]
            else:
                cols = []
        for col_x, col in cols:
            sym_x0 = 2 * (sym_head.x0 + sym_head.x1) / 2 - col_x if sym_head else None
            rows = _rows_for_column(page, gray, k, head, col_x, col, lines, sym_x0)
            if sym_x0 is None and rows and sum(_wordy(r) for r in rows) >= 0.6 * len(rows):
                # the cells left of the descriptions hold words (a tag or spec-section column):
                # the drawings are further left in the same rows
                left = _symbols_left_of_text(page, gray, k, head, col, lines, col_x)
                if len(left) >= max(2, len(rows) // 2):
                    rows = left
            if len(rows) >= 2:
                xs = [r.bbox_pt for r in rows]
                y_end = max(l.bottom for l in col)
                x_end = max(l.x1 for l in col)
                bbox = (min(min(b[0] for b in xs), head.x0), head.top, max(x_end, head.x1), y_end)
                blocks.append(LegendBlock(page.number, bbox, rows))
    return _dedupe_blocks(blocks)


LEFT_SCAN_PT = 320.0  # how far left of a description column its drawings may sit, past tag and spec columns


def _wordy(row: LegendRow) -> bool:
    """The 'symbol' cell is words (REC-DUP, 26 27 26), not a glyph drawn as text ($, S3, J)."""
    return row.text_only and any(len(w) >= 4 or (len(w) >= 2 and w.isdigit()) for w in row.words_inside)


def _symbols_left_of_text(page: PdfPage, gray: np.ndarray, k: float, head: TextLine, col: list[TextLine],
                          all_lines: list[TextLine], col_x: float) -> list[LegendRow]:
    """For legends laid out as symbol | tag | spec section | description: every word left of the
    description column is whitened, table rules are dropped, and the drawing left in each row's band
    is that row's symbol."""
    import cv2

    heads = [l for l in all_lines if l.text.strip().upper().rstrip(":") in COLUMN_HEADS and head.top < l.top < col[0].top]
    top = max([head.bottom] + [l.bottom for l in heads]) + 1
    bottom = col[-1].bottom + (col[-1].bottom - col[-1].top) * 2
    x0, x1 = max(0.0, col_x - LEFT_SCAN_PT), col_x - 2.0
    px0, py0 = int(x0 * k), int(max(0, top * k))
    px1, py1 = int(min(gray.shape[1], x1 * k)), int(min(gray.shape[0], bottom * k))
    clean = gray[py0:py1, px0:px1].copy()
    if clean.size == 0:
        return []
    pad = 1.0
    for w in page.words:
        if w.x1 > x0 and w.x0 < x1 and w.bottom > top and w.top < bottom:
            clean[max(0, int((w.top - pad) * k) - py0):max(0, int((w.bottom + pad) * k) - py0 + 1),
                  max(0, int((w.x0 - pad) * k) - px0):max(0, int((w.x1 + pad) * k) - px0 + 1)] = 255
    ink = (clean < INK).astype(np.uint8)
    rule_cols = ink.mean(axis=0) > 0.4
    rule_rows = ink.mean(axis=1) > 0.4
    ink[rule_rows, :] = 0
    ink[:, rule_cols] = 0
    clean[rule_rows, :] = 255
    clean[:, rule_cols] = 255
    n, _, stats, _ = cv2.connectedComponentsWithStats(cv2.dilate(ink, cv2.getStructuringElement(cv2.MORPH_RECT, (5, 3))), connectivity=8)
    centers = [(l.top + l.bottom) / 2 for l in col]
    spacing = float(np.median(np.diff(centers))) if len(centers) > 1 else 2 * col[0].size
    boxes: dict[int, list[int]] = {}
    for i in range(1, n):
        bx, by, bw, bh, area = stats[i]
        if area < 12 or bh < 2.5 * k <= bw / 3:  # specks, and the underline of a tag
            continue
        if bw > 60 * k or bh > 60 * k:
            continue  # a frame or a note, not a symbol
        cy = (py0 + by + bh / 2) / k
        j = int(np.argmin([abs(cy - c) for c in centers]))
        if abs(cy - centers[j]) > max(spacing / 2, 6):
            continue
        b = [bx, by, bx + bw, by + bh]
        o = boxes.get(j)
        boxes[j] = b if o is None else [min(o[0], b[0]), min(o[1], b[1]), max(o[2], b[2]), max(o[3], b[3])]
    rows: list[LegendRow] = []
    for j, line in enumerate(col):
        b = boxes.get(j)
        if b is None or b[2] - b[0] > 60 * k:
            continue
        cell = clean[max(0, b[1] - 3):b[3] + 4, max(0, b[0] - 4):b[2] + 5]
        bbox_pt = ((px0 + max(0, b[0] - 4)) / k, (py0 + max(0, b[1] - 3)) / k, (px0 + b[2] + 5) / k, (py0 + b[3] + 4) / k)
        row = LegendRow(page.number, line.text.strip(), bbox_pt, cell.copy(), set())
        row.text_line_index = j
        if _usable(row, k):
            rows.append(row)
    return rows


def _symbol_column_head(head: TextLine, lines: list[TextLine]) -> Optional[TextLine]:
    return next((l for l in lines if l.text.strip().upper() in ("SYMBOL", "SYMBOLS") and head.bottom - 1 <= l.top <= head.bottom + 40
                 and head.x0 - 60 <= l.x0 <= head.x1), None)


def _columns(lines: list[TextLine]) -> list[tuple[float, list[TextLine]]]:
    """Groups lines that share a left edge: candidate description columns, top to bottom."""
    groups: list[tuple[float, list[TextLine]]] = []
    for l in sorted(lines, key=lambda l: l.x0):
        for i, (x, g) in enumerate(groups):
            if abs(l.x0 - x) <= COL_TOL:
                g.append(l)
                break
        else:
            groups.append((l.x0, [l]))
    out = []
    for x, g in groups:
        g.sort(key=lambda l: l.top)
        g = [l for l in g if l.text.strip().upper().rstrip(":") not in COLUMN_HEADS]
        # stop at the first big vertical gap: the legend has ended
        run: list[TextLine] = []
        for l in g:
            if run and l.top - run[-1].bottom > max(60.0, 4 * l.size):
                break
            run.append(l)
        # a column of short marks ($, $3, J) is the symbols themselves, drawn as text
        if len(run) >= 2 and sorted(len(l.text.strip()) for l in run)[len(run) // 2] > 4:
            out.append((x, run))
    return out


def _rows_for_column(page: PdfPage, gray: np.ndarray, k: float, head: TextLine, col_x: float,
                     col: list[TextLine], all_lines: list[TextLine], sym_x0: Optional[float] = None) -> list[LegendRow]:
    """Cuts the symbol column into separate drawings (connected ink), then gives each drawing to the
    description line beside it. Lines with no drawing beside them continue the description above."""
    import cv2

    heads = [l for l in all_lines if l.text.strip().upper().rstrip(":") in COLUMN_HEADS and head.top < l.top < col[0].top]
    top = max([head.bottom] + [l.bottom for l in heads]) + 1
    bottom = col[-1].bottom + (col[-1].bottom - col[-1].top) * 2
    x0, x1 = (col_x - SYMBOL_COL_PT if sym_x0 is None else sym_x0), col_x - 2.0
    px0, py0 = int(max(0, x0 * k)), int(max(0, top * k))
    px1, py1 = int(min(gray.shape[1], x1 * k)), int(min(gray.shape[0], bottom * k))
    crop = gray[py0:py1, px0:px1]
    if crop.size == 0:
        return []
    ink = (crop < INK).astype(np.uint8)
    # text running out past the column's right edge is a note or description that starts a little
    # left of the others, not part of a symbol
    for w in page.words:
        if w.x1 > x1 + 2 and w.x0 < x1 and w.bottom > top and w.top < bottom:
            ink[max(0, int(w.top * k) - py0):max(0, int(w.bottom * k) - py0 + 1), max(0, int(w.x0 * k) - px0):] = 0
    # drop table rules and the legend's frame: rows across the column, or near its top or bottom
    # edge across most of it, and columns down half its height. Templates are cut from the
    # cleaned copy so a frame corner never becomes part of a symbol.
    cmean = ink.mean(axis=0)
    rule_cols = cmean > 0.5
    # a frame line to the left of the symbols is the legend's edge: anything past it belongs
    # to a neighbouring note or table, not to a symbol
    # (in a schedule the crop ends just past the symbol cell, so its right rule sits near the edge)
    # A rule just left of the descriptions is the symbol cell's right edge, not a frame left of the
    # symbols: on E001 of a 26-page set the cell's right rule sat 12 pt from the text and erased
    # every receptacle and switch in the legend
    right_edge = len(cmean) - 16 * k
    left_rules = [c for c in np.nonzero(rule_cols)[0]
                  if c < (0.5 if sym_x0 is not None else 0.9) * len(cmean) and (sym_x0 is not None or c < right_edge)]
    cut = 0
    if left_rules:
        cut = max(left_rules) + 1
        rule_cols[:cut] = True
    # row rules are measured inside the frame only, so a legend that starts right of the crop's
    # left edge still has its rules found
    rmean = ink[:, cut:].mean(axis=1) if cut < ink.shape[1] else ink.mean(axis=1)
    edge = np.zeros(len(rmean), bool)
    m = max(3, int(4 * k))  # 4 pt
    edge[:m] = edge[-m:] = True
    rule_rows = (rmean > 0.85) | (edge & (rmean > 0.6))
    ink[rule_rows, :] = 0
    ink[:, rule_cols] = 0
    clean = gray.copy()
    clean[py0:py1, px0:px1][rule_rows, :] = 255
    clean[py0:py1, px0:px1][:, rule_cols] = 255
    grown = cv2.dilate(ink, cv2.getStructuringElement(cv2.MORPH_RECT, (5, 3)))
    n, _, stats, _ = cv2.connectedComponentsWithStats(grown, connectivity=8)
    centers = [((l.top + l.bottom) / 2) for l in col]
    spacing = float(np.median(np.diff(centers))) if len(centers) > 1 else 2 * col[0].size
    boxes: dict[int, list[int]] = {}
    for i in range(1, n):
        bx, by, bw, bh, area = stats[i]
        if area < 12:
            continue
        cy = (py0 + by + bh / 2) / k
        if sym_x0 is not None:
            # in a schedule a drawing can hold separate marks (a dot inside a pendant's circle):
            # they belong to the row of the drawing around them
            outer = [o for o in range(1, n) if o != i and stats[o][0] <= bx and stats[o][1] <= by
                     and stats[o][0] + stats[o][2] >= bx + bw and stats[o][1] + stats[o][3] >= by + bh]
            if outer:
                o = stats[max(outer, key=lambda o: stats[o][2] * stats[o][3])]
                cy = (py0 + o[1] + o[3] / 2) / k
        j = int(np.argmin([abs(cy - c) for c in centers]))
        if abs(cy - centers[j]) > max(spacing, 12):
            continue
        b = [bx, by, bx + bw, by + bh]
        if j in boxes:
            o = boxes[j]
            boxes[j] = [min(o[0], b[0]), min(o[1], b[1]), max(o[2], b[2]), max(o[3], b[3])]
        else:
            boxes[j] = b
    if sym_x0 is None:
        # a drawing that reaches up to the line above it, where that line has no drawing of its own,
        # belongs to that line: its description starts there and wraps onto the next line
        for j in sorted(boxes):
            if j > 0 and j - 1 not in boxes and (py0 + boxes[j][1]) / k <= col[j - 1].bottom:
                boxes[j - 1] = boxes.pop(j)
    rows: list[LegendRow] = []
    for j, line in enumerate(col):
        if j not in boxes:
            if sym_x0 is None and rows and rows[-1].text_line_index == j - 1:  # wrapped description
                rows[-1].text = f"{rows[-1].text} {line.text}".strip()
                rows[-1].text_line_index = j
            continue
        bx0, by0, bx1, by1 = boxes[j]
        gx0, gy0 = max(0, px0 + bx0 - 2), max(0, py0 + by0 - 2)
        gx1, gy1 = min(gray.shape[1], px0 + bx1 + 2), min(gray.shape[0], py0 + by1 + 2)
        if sym_x0 is not None:
            _drop_tag_marks(clean[gy0:gy1, gx0:gx1])
        ys, xs = np.nonzero(clean[gy0:gy1, gx0:gx1] < INK)  # tighten after frame removal
        if len(xs) == 0:
            continue
        gx0, gy0, gx1, gy1 = max(0, gx0 + xs.min() - 4), max(0, gy0 + ys.min() - 3), min(gray.shape[1], gx0 + xs.max() + 5), min(gray.shape[0], gy0 + ys.max() + 4)
        bbox_pt = (gx0 / k, gy0 / k, gx1 / k, gy1 / k)
        words = [w for w in page.words if _inside(w.bbox, bbox_pt)]
        row = LegendRow(page.number, line.text.strip(), bbox_pt, clean[gy0:gy1, gx0:gx1].copy(), {w.text.upper() for w in words})
        row.text_line_index = j
        row.text_only = _mostly_text(row, words)
        if sym_x0 is not None:
            # a schedule's description wraps over lines spread across the drawing's height
            row.schedule = True
            size = float(np.median([l.size for l in col]))
            if max(bbox_pt[2] - bbox_pt[0], bbox_pt[3] - bbox_pt[1]) - 5 < 1.6 * size:
                continue  # only a type letter was left: the drawing was a plain line
            if rows and rows[-1].schedule and _same_spot(rows[-1].bbox_pt, bbox_pt):
                if _area(bbox_pt) > _area(rows[-1].bbox_pt):
                    rows[-1] = row  # one drawing beside two lines of its description
                continue
        rows.append(row)
    rows = [r for r in rows if _usable(r, k)]
    if sym_x0 is not None and rows:
        # a schedule's description wraps over lines spread across the drawing's height: each line
        # goes to the drawing beside it
        texts: dict[int, list[str]] = {}
        for l in col:
            cy = (l.top + l.bottom) / 2
            gaps = [max(r.bbox_pt[1] - cy, cy - r.bbox_pt[3], 0.0) for r in rows]
            i = int(np.argmin(gaps))
            if gaps[i] <= 8:
                texts.setdefault(i, []).append(l.text.strip())
        for i, r in enumerate(rows):
            r.text = " ".join(texts.get(i, [r.text]))
    return rows


def _area(b: tuple[float, float, float, float]) -> float:
    return (b[2] - b[0]) * (b[3] - b[1])


def _same_spot(a: tuple[float, float, float, float], b: tuple[float, float, float, float]) -> bool:
    w = min(a[2], b[2]) - max(a[0], b[0])
    h = min(a[3], b[3]) - max(a[1], b[1])
    return w > 0 and h > 0 and w * h > 0.5 * min(_area(a), _area(b))


def _drop_tag_marks(cell: np.ndarray) -> None:
    """Whitens marks beside a schedule drawing (its type letter, like the H of an H fixture), which
    sit on a different side of the fixture on the plans. Keeps the largest drawing and anything
    overlapping it."""
    import cv2

    ink = (cell < INK).astype(np.uint8)
    n, lab, st, _ = cv2.connectedComponentsWithStats(cv2.dilate(ink, np.ones((3, 3), np.uint8)), connectivity=8)
    if n <= 2:
        return
    big = max(range(1, n), key=lambda i: st[i][2] * st[i][3])
    bx0, by0, bx1, by1 = st[big][0], st[big][1], st[big][0] + st[big][2], st[big][1] + st[big][3]
    for i in range(1, n):
        x0, y0, x1, y1 = st[i][0], st[i][1], st[i][0] + st[i][2], st[i][1] + st[i][3]
        if i != big and (x1 <= bx0 or x0 >= bx1 or y1 <= by0 or y0 >= by1):
            cell[lab == i] = 255


def _mostly_text(row: LegendRow, words: list) -> bool:
    """True when the 'symbol' is just characters (like S, S3, a), so it is counted as text, not as a shape."""
    if not words:
        return False
    x0, y0, x1, y1 = row.bbox_pt
    area = (x1 - x0) * (y1 - y0)
    covered = sum((min(w.x1, x1) - max(w.x0, x0)) * (min(w.bottom, y1) - max(w.top, y0)) for w in words)
    if covered / max(area, 1) > 0.45:
        return True
    # a switch drawn as the letter S with a stroke through it ($): the stroke is a line on the plans
    main = max(words, key=lambda w: w.size)
    return (main.text.upper() in ("S", "$") and (main.x1 - main.x0) > 0.4 * (x1 - x0)
            and (main.bottom - main.top) > 0.5 * (y1 - y0))


def _usable(row: LegendRow, k: float) -> bool:
    """Rejects line-weight samples, leader lines and fragments: they would match everywhere."""
    x0, y0, x1, y1 = row.bbox_pt
    w, h = x1 - x0, y1 - y0
    if row.text_only:
        return len(row.words_inside) > 0
    if min(w, h) * k < 10 or w * h * k * k < 167:  # 6 pt and 60 sq pt at 120 DPI
        return False
    if max(w, h) / max(1e-6, min(w, h)) > 3.5:
        return False
    ink = (row.template < INK).mean()
    return ink > 0.04 and not _open_frame(row.template)


def _open_frame(t: np.ndarray, dark: int = 128) -> bool:
    """True when the cut-out drawing is only straight strokes that do not close into a box (the top and
    sides of a lettered box whose letters and bottom edge were lost): it matches any corner of linework.
    On Westerville "EXTERNAL ENERGY METER" counted 70 such corners."""
    m = t < dark
    if m.sum() < 10:
        return False
    h, w = m.shape
    rows = m.sum(1) >= 0.6 * w
    cols = m.sum(0) >= 0.6 * h
    on = np.zeros_like(m)
    on[rows, :] = True
    on[:, cols] = True
    if (m & on).sum() < 0.9 * m.sum():
        return False  # letters, curves or diagonals inside: a real symbol
    ys, xs = np.nonzero(rows)[0], np.nonzero(cols)[0]
    closed = (len(ys) and ys.min() < 0.35 * h and ys.max() > 0.65 * h) and (len(xs) and xs.min() < 0.35 * w and xs.max() > 0.65 * w)
    return not closed


def _inside(a: tuple[float, float, float, float], b: tuple[float, float, float, float]) -> bool:
    cx, cy = (a[0] + a[2]) / 2, (a[1] + a[3]) / 2
    return b[0] <= cx <= b[2] and b[1] <= cy <= b[3]


def _dedupe_blocks(blocks: list[LegendBlock]) -> list[LegendBlock]:
    out: list[LegendBlock] = []
    for b in blocks:
        if not any(b.rows[0].bbox_pt == o.rows[0].bbox_pt for o in out):
            out.append(b)
    # one drawing read twice (beside its tag column and beside its description column) keeps the
    # longer text, which is the description
    for b in out:
        b.rows = [r for r in b.rows if not any(o is not b and any(_same_spot(r.bbox_pt, q.bbox_pt) and len(q.text) > len(r.text)
                                                                   for q in o.rows) for o in out)]
    return [b for b in out if b.rows]
