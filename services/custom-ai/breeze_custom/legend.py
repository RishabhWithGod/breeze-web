"""Reads symbol legends without any language model.

A legend is a heading ("SYMBOL LEGEND", "ELECTRICAL SYMBOLS"...) over a two-column table: a drawn symbol on the
left, its description on the right. We find the heading, collect the description lines below it (they share a
left edge), and crop the ink to the left of each description as that row's symbol.
"""
from __future__ import annotations

import re
from collections import Counter
from dataclasses import dataclass
from typing import Optional

import numpy as np

from . import kinds
from .match import INK
from . import ocr
from .pdfdoc import PdfPage, TextLine

HEADING = re.compile(r"\b(SYMBOLS?\s+LEGEND|ELECTRICAL\s+(SYMBOLS|LEGEND)|LEGEND|SYMBOLS?\s+LIST|SYMBOL\s+SCHEDULE)\b")
COLUMN_HEADER = re.compile(r"^(SYMBOLS?|DESCRIPTION|DESCRIPTIONS|REMARKS|MOUNTING|TYPE|TAG|SPEC|SECTION|SPEC SECTION)(\s+(SYMBOLS?|DESCRIPTION|REMARKS))?:?$")
NOT_LEGEND = re.compile(r"\b(NOTES?|ABBREVIATIONS|SCHEDULE OF|KEYNOTES?|MATERIALS?|FINISH(ES)?|LIFE SAFETY|FURNITURE)\b")


@dataclass
class LegendRow:
    page: int
    text: str
    symbol_bbox_pt: tuple[float, float, float, float]  # tight around the symbol's ink
    row_bbox_pt: tuple[float, float, float, float]
    kind: str
    category: str
    mapped: bool


@dataclass
class LegendBlock:
    page: int
    bbox_pt: tuple[float, float, float, float]
    rows: list[LegendRow]


def _abbreviation(page: PdfPage, sym: tuple[float, float, float, float], gray: np.ndarray, dpi: int) -> bool:
    x0, y0, x1, y1 = sym
    words = [w for w in page.words if x0 - 1 <= (w.x0 + w.x1) / 2 <= x1 + 1 and y0 - 1 <= (w.top + w.bottom) / 2 <= y1 + 1]
    letters = re.sub(r"[^A-Z0-9]", "", "".join(w.text.upper() for w in words))
    if len(letters) < 2:
        return False
    covered = sum((w.x1 - w.x0) * (w.bottom - w.top) for w in words)
    if covered < 0.5 * max(1e-6, (x1 - x0) * (y1 - y0)):
        return False
    # Letters inside a drawn box or circle ("TC" time clock, "PC" photocell) are a symbol: the drawn part is ink
    # around the edge of the spot, outside the letters' own boxes.
    k = dpi / 72.0
    ink = gray[int(y0 * k):int(y1 * k) + 1, int(x0 * k):int(x1 * k) + 1] < INK
    total = int(ink.sum())
    if total == 0:
        return True
    ink = ink.copy()
    for w in words:
        ink[max(0, int((w.top - y0) * k) + 1):max(0, int((w.bottom - y0) * k) - 1),
            max(0, int((w.x0 - x0) * k) + 1):max(0, int((w.x1 - x0) * k) - 1)] = False
    return ink.sum() < 0.3 * total


def find_headings(page: PdfPage) -> list[TextLine]:
    out = []
    for ln in page.lines:
        t = ln.text.upper().strip()
        if len(t) > 48 or ln.size < max(4.0, 0.0028 * max(page.width, page.height)):
            continue
        if ln.x0 > 0.85 * page.width or ln.top > 0.9 * page.height:  # title block
            continue
        if HEADING.search(t) and not NOT_LEGEND.search(t):
            out.append(ln)
    # Tables with no legend heading ("MATERIAL LIST" with ITEM | SYMBOL | DESCRIPTION columns): the SYMBOL column
    # header starts the legend, unless a legend heading already sits just above it.
    for ln in page.lines:
        if not re.fullmatch(r"SYMBOLS?", ln.text.upper().strip()) or ln.x0 > 0.85 * page.width:
            continue
        if any(o.top <= ln.top and ln.top - o.bottom < 80 and o.x0 - 200 < ln.x0 < o.x1 + 200 for o in out):
            continue
        if any(abs(o.top - ln.top) < ln.size and 0 < o.x0 - ln.x1 < 400 and o.text.upper().strip().startswith("DESCRIPTION")
               for o in page.lines):
            out.append(ln)
    return out


def read_legends(page: PdfPage, gray: np.ndarray, dpi: int) -> list[LegendBlock]:
    """`gray` is the page rendered at `dpi`; it is used to find where symbol ink sits."""
    blocks: list[LegendBlock] = []
    used: set[int] = set()
    heads = find_headings(page)
    for head in heads:
        # Legends often sit side by side ("LIGHTING LEGEND | ELECTRICAL LEGEND"): stop at the next one to the right.
        right = min([h.x0 - 2 for h in heads if h is not head and h.x0 > head.x0 + 10 and abs(h.top - head.top) < 2 * head.size],
                    default=float("inf"))
        block = _read_columns(page, gray, dpi, head, used, right)
        if not (block and block.rows):
            block = _read_block(page, gray, dpi, head, used, right)
        if not (block and block.rows) and ocr.available():
            # The heading is real text but the rows may be drawn as strokes (CAD fonts with no text behind them):
            # read the area under the heading with OCR, then try again.
            u = min(2.0, max(0.3, head.size / 12.0))
            hw = head.x1 - head.x0
            box = ocr.region_below(page, head.x0 - hw, head.bottom, min(right, head.x1 + 1.5 * hw), 900 * u)
            if ocr.add_words(page, box):
                block = _read_block(page, gray, dpi, head, used, right)
        if block and block.rows:
            blocks.append(block)
    return blocks


SYMBOL_HEADER = re.compile(r"^SYMBOLS?:?$")
DESC_HEADER = re.compile(r"^DESCRIPTIONS?:?$")


def _read_columns(page: PdfPage, gray: np.ndarray, dpi: int, head: TextLine, used: set[int],
                  right: float = float("inf")) -> Optional[LegendBlock]:
    """A table with labelled columns where the SYMBOL column sits to the right of DESCRIPTION
    (TAG | SPEC SECTION | DESCRIPTION | SYMBOL). Each description paragraph is a row; the symbol is the ink in the
    SYMBOL column beside it."""
    hs = [l for l in page.lines if head.bottom - 1 < l.top < head.bottom + 4 * head.size
          and head.x0 - 300 < l.x0 < min(right, head.x1 + 600)]
    desc = next((l for l in hs if DESC_HEADER.match(l.text.upper().strip())), None)
    sym = next((l for l in hs if SYMBOL_HEADER.match(l.text.upper().strip())), None)
    if desc is None or sym is None or sym.x0 <= desc.x1:
        return None
    hb = max(l.bottom for l in hs if abs(l.top - desc.top) < 2 * desc.size)
    sym_x0 = (desc.x1 + sym.x0) / 2 if sym.x0 - desc.x1 < 60 else sym.x0 - 20
    # The description column: lines starting near the header's left edge, until a long gap ends the table.
    lines = sorted((l for l in page.lines if l.top > hb and abs(l.x0 - desc.x0) <= max(8.0, 0.9 * l.size)
                    and l.x0 < sym_x0 and id(l) not in used), key=lambda l: l.top)
    run: list[TextLine] = []
    for l in lines:
        if run and l.top - run[-1].bottom > 4 * l.size:
            break
        run.append(l)
    if len(run) < 2:
        return None
    paras: list[list[TextLine]] = [[run[0]]]
    for l in run[1:]:
        if l.top - paras[-1][-1].bottom < 0.5 * l.size:
            paras[-1].append(l)
        else:
            paras.append([l])
    # The table's right edge: the symbol header's width on both sides, at most.
    sym_x1 = sym.x1 + max(40.0, sym.x1 - sym.x0)
    k = dpi / 72.0
    out: list[LegendRow] = []
    for i, pa in enumerate(paras):
        top = pa[0].top - (0.5 * (pa[0].top - paras[i - 1][-1].bottom) if i else 0.6 * pa[0].size)
        bot = paras[i + 1][0].top - 0.5 * (paras[i + 1][0].top - pa[-1].bottom) if i + 1 < len(paras) else pa[-1].bottom + 0.6 * pa[-1].size
        x0, x1 = int(sym_x0 * k), int(sym_x1 * k)
        y0, y1 = int(top * k), int(bot * k) + 1
        col = gray[y0:y1, x0:x1] < INK
        if col.size == 0:
            continue
        col = col.copy()
        col[col.mean(axis=1) > 0.6, :] = False  # row rules
        col[:, col.mean(axis=0) > 0.6] = False  # column rules
        ys, xs = np.nonzero(col)
        if xs.size < 8:
            continue
        sb = (sym_x0 + xs.min() / k, top + ys.min() / k, sym_x0 + (xs.max() + 1) / k, top + (ys.max() + 1) / k)
        text = re.sub(r",\s*$", "", " ".join(l.text.strip() for l in pa))
        mapped = kinds.kind_for(text)
        kind, cat = mapped or ("other", "Other")
        sw, sh = sb[2] - sb[0], sb[3] - sb[1]
        if max(sw, sh) > 6 * max(min(sw, sh), 0.5):
            continue  # a line style
        out.append(LegendRow(page.number, text, sb, (desc.x0, top, sb[2], bot), kind, cat, mapped is not None))
        for l in pa:
            used.add(id(l))
    if not out:
        return None
    return LegendBlock(page.number, (min(desc.x0, head.x0) - 300, head.top, sym_x1, out[-1].row_bbox_pt[3]), out)


def _read_block(page: PdfPage, gray: np.ndarray, dpi: int, head: TextLine, used: set[int],
                right: float = float("inf")) -> Optional[LegendBlock]:
    k = dpi / 72.0
    u = min(2.0, max(0.3, head.size / 12.0))  # distances below scale with the drawing's lettering size
    # Candidate lines: below the heading, starting near or right of it, smaller text. A heading centred over the
    # table starts right of the descriptions, so allow reaching back by part of the heading's own width.
    reach = max(30 * u, 0.6 * (head.x1 - head.x0))
    below = [ln for ln in page.lines
             if ln.top > head.bottom - 1 and ln.top < head.bottom + 900 * u
             and head.x0 - reach <= ln.x0 <= min(head.x0 + 260 * u, right) and ln.size <= head.size and id(ln) not in used]
    below.sort(key=lambda l: l.top)
    if not below:
        return None
    # The description column is the most common left edge (within 3 pt) among those lines, excluding the
    # column header row.
    body = [l for l in below if not COLUMN_HEADER.match(l.text.upper().strip())
            and (l.x0 < 0.85 * page.width or head.x0 >= 0.85 * page.width)]  # not the title block beside it
    if not body:
        return None
    # Description text is the legend's main lettering; subscripts and tags inside symbols are smaller.
    sizes = sorted(l.size for l in body)
    main = sizes[len(sizes) // 2]
    body = [l for l in body if l.size >= 0.75 * main]
    edges = Counter(round(l.x0 / 3) for l in body)
    top_hits = max(edges.values())
    if top_hits < 2:
        return None
    # The description column is the leftmost well-used left edge: the first text column after the symbols.
    col = min(e for e, n in edges.items() if n >= max(2, 0.4 * top_hits))
    desc_x = col * 3
    # Labelled columns (SYMBOL | TAG | SPEC SECTION | DESCRIPTION) say where each one is.
    hdrs = [l for l in below if l.top < head.bottom + 4 * head.size and COLUMN_HEADER.match(l.text.upper().strip())]
    h_desc = next((l for l in hdrs if l.text.upper().strip().rstrip(":") in ("DESCRIPTION", "DESCRIPTIONS")), None)
    h_sym = next((l for l in hdrs if l.text.upper().strip().rstrip(":") in ("SYMBOL", "SYMBOLS")), None)
    if h_desc is not None and (h_sym is None or h_sym.x0 < h_desc.x0):
        desc_x = h_desc.x0
        body = [l for l in body if l.x0 >= (h_sym.x0 if h_sym is not None else head.x0 - reach) - 4]
    sym_end = None
    if h_sym is not None and h_desc is not None and h_sym.x0 < h_desc.x0:
        nxt = [l.x0 for l in hdrs if l.x0 > h_sym.x1 + 2]
        sym_end = min(nxt) - 3 if nxt else None
    # A tag inside a symbol ("GFI", "3R 30/3") can sit on the same row as its description and get joined to it.
    desc = []
    for l in body:
        # Hand-placed description text wanders a few points right of the column edge.
        if -4 <= l.x0 - desc_x <= max(8.0, 0.9 * main):
            desc.append(l)
        elif l.x0 < desc_x - 4:
            tail = [w for w in l.words if w.x0 >= desc_x - 4]
            if tail and abs(tail[0].x0 - desc_x) <= 4:
                desc.append(TextLine(" ".join(w.text for w in tail), tail[0].x0, min(w.top for w in tail),
                                     max(w.x1 for w in tail), max(w.bottom for w in tail), l.size, tail))
    # Stop at the first big vertical gap: the table has ended.
    run: list[TextLine] = [desc[0]]
    for l in desc[1:]:
        if l.top - run[-1].bottom > 60 * u:
            break
        run.append(l)
    # The table's left edge: the heading usually sits flush with it. Never reach further than a symbol column's
    # width, or plan content beside the legend gets pulled in.
    left = head.x0 - 6 * u if 4 * u <= desc_x - head.x0 <= 150 * u else desc_x - 90 * u
    if sym_end is not None:
        left = h_sym.x0 - 40
    left = max(0.0, left)
    # Never reach into a neighbouring legend's descriptions on the left.
    span0, span1 = run[0].top - 24 * u, run[-1].bottom + 24 * u
    beside = [l.x1 for l in page.lines if left < l.x1 <= desc_x - 2 and l.x1 <= head.x0 + 2 and l.size >= 0.75 * main
              and span0 <= l.top <= span1 and l.x1 - l.x0 > 3 * l.size
              and not COLUMN_HEADER.match(l.text.upper().strip())]
    if beside:
        left = max(beside) + 1
    sym_x1 = sym_end if sym_end is not None else desc_x - 3
    headers = [l for l in below if COLUMN_HEADER.match(l.text.upper().strip()) and l.bottom <= run[0].top + 2]
    top_pt = max([run[0].top - 24 * u] + [h.bottom + 1 for h in headers] + [head.bottom + 1])
    bot_pt = run[-1].bottom + 24 * u

    # Each symbol is a band of ink in the symbol column, separated from the next by blank rows.
    k = dpi / 72.0
    x0, x1 = int(left * k), int(sym_x1 * k)
    y0, y1 = int(top_pt * k), int(bot_pt * k) + 1
    col = gray[y0:y1, x0:x1] < INK
    if col.size == 0:
        return None
    col = col.copy()
    # Horizontal table rules. A rule below the last description closes the table (notes under it aren't symbols);
    # one above the first description closes off the column headers.
    hrules = np.nonzero(col.mean(axis=1) > 0.85)[0]
    first_y, last_y = int((run[0].top - top_pt) * k), int((run[-1].bottom - top_pt) * k)
    below_r = hrules[hrules > last_y]
    above_r = hrules[hrules < first_y]
    if below_r.size:
        col[below_r.min():, :] = False
    if above_r.size:
        col[:above_r.max() + 1, :] = False
    col[hrules, :] = False
    # Vertical table rules: the symbol column's own borders. Anything beyond them belongs to a neighbouring box
    # (another legend's text, general notes), so cut it off, then drop the rules themselves.
    rules = np.nonzero(col.mean(axis=0) > 0.5)[0]
    w = col.shape[1]
    lr = rules[rules < 0.6 * w]
    rr = rules[rules >= 0.6 * w]
    if lr.size:
        col[:, :lr.max() + 1] = False
    if rr.size:
        col[:, rr.min():] = False
    col[:, rules] = False
    rows_ink = col.sum(axis=1) > 0
    bands: list[tuple[int, int]] = []
    i = 0
    n = len(rows_ink)
    while i < n:
        if rows_ink[i]:
            j = i
            while j < n and rows_ink[j]:
                j += 1
            if bands and i - bands[-1][1] <= max(1, int(0.3 * u * k)):  # tiny gap inside one symbol
                bands[-1] = (bands[-1][0], j)
            else:
                bands.append((i, j))
            i = j
        else:
            i += 1
    bands = [b for b in bands if col[b[0]:b[1]].sum() >= 10 and (b[1] - b[0]) > 2]
    if not bands:
        return None

    # Descriptions set apart by extra space form paragraphs, and a symbol belongs to the paragraph it sits beside
    # (some legends centre the symbol on a wrapped description, others line it up with the first line). When the
    # lines are evenly spaced there are no paragraphs to go by, so a symbol starts a row at the line it lines up
    # with, and the lines after it, up to the next symbol, continue that description.
    centers = [((b[0] + b[1]) / 2) / k + top_pt for b in bands]
    paras: list[list[int]] = [[0]]
    for i in range(1, len(run)):
        if run[i].top - run[i - 1].bottom < 0.4 * run[i].size:
            paras[-1].append(i)
        else:
            paras.append([i])
    starts: dict[int, list[int]] = {}
    groups: dict[int, list[TextLine]] = {}
    if len(paras) < len(run) and len(paras) >= 0.6 * len(bands):
        for bi, c in enumerate(centers):
            def dist(pa: list[int]) -> float:
                t, b = run[pa[0]].top, run[pa[-1]].bottom
                return 0.0 if t <= c <= b else min(abs(c - t), abs(c - b))
            pa = min(paras, key=dist)
            if dist(pa) < max(30 * u, 2.5 * run[pa[0]].size):
                starts.setdefault(pa[0], []).append(bi)
        for pa in paras:
            if pa[0] in starts:
                groups[pa[0]] = [run[i] for i in pa]
    else:
        for bi, c in enumerate(centers):
            li = min(range(len(run)), key=lambda i: abs((run[i].top + run[i].bottom) / 2 - c))
            l = run[li]
            if abs((l.top + l.bottom) / 2 - c) < max(30 * u, 2.5 * l.size):
                starts.setdefault(li, []).append(bi)
        cur = None
        for i, l in enumerate(run):
            if i in starts:
                cur = i
                groups[cur] = [l]
            elif cur is not None and l.top - groups[cur][-1].bottom < 1.2 * l.size:
                groups[cur].append(l)
            else:
                cur = None
    merged: dict[int, tuple[int, int]] = {}
    for li, bis in starts.items():
        merged[li] = (min(bands[b][0] for b in bis), max(bands[b][1] for b in bis))

    out: list[LegendRow] = []
    for li, lines in sorted(groups.items()):
        b0, b1 = merged[li]
        sub = col[b0:b1]
        xs = np.nonzero(sub.any(axis=0))[0]
        if xs.size == 0:
            continue
        sym = (left + xs.min() / k, top_pt + b0 / k, left + (xs.max() + 1) / k, top_pt + b1 / k)
        lines.sort(key=lambda l: l.top)
        text = " ".join(l.text.strip() for l in lines)
        text = re.sub(r",\s*$", "", text)
        mapped = kinds.kind_for(text)
        kind, cat = mapped or ("other", "Other")
        sym_words = [w for w in page.words if sym[0] - 1 <= (w.x0 + w.x1) / 2 <= sym[2] + 1 and sym[1] - 1 <= (w.top + w.bottom) / 2 <= sym[3] + 1]
        long_text = len(re.sub(r"[^A-Z]", "", "".join(w.text.upper() for w in sym_words))) >= 6
        if (not mapped or long_text) and _abbreviation(page, sym, gray, dpi):
            continue  # "A.F.F.  ABOVE FINISHED FLOOR" or "DEVICE COLOR": words, not a symbol
        sw, sh = sym[2] - sym[0], sym[3] - sym[1]
        if max(sw, sh) > 6 * max(min(sw, sh), 0.5):
            continue  # a line style (new work, existing, home run): describes runs, not something to count
        row_top = min(sym[1], lines[0].top) - 2
        row_bot = max(sym[3], lines[-1].bottom) + 2
        out.append(LegendRow(page.number, text, sym, (left, row_top, max(l.x1 for l in lines), row_bot), kind, cat, mapped is not None))
        for l in lines:
            used.add(id(l))
    if not out:
        return None
    bbox = (left, head.top, max(r.row_bbox_pt[2] for r in out), out[-1].row_bbox_pt[3])
    return LegendBlock(page.number, bbox, out)


