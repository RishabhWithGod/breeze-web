"""Reads a light fixture schedule and counts each fixture type by its tag on the plans.

Many sets show light fixtures only in a schedule (TYPE / MARK / DESIGNATION column with A, B, EX1...) and tag
every fixture on the lighting plan with that letter, instead of putting them in the symbol legend. Counting the
tags gives the fixture counts by type. No outside service: this reads the PDF's text.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Optional

from .pdfdoc import PdfPage, TextLine, Word

HEADING = re.compile(r"\b(LIGHT(ING)?\s+FIXTURE|LUMINAIRE|FIXTURE)\s+SCHEDULE\b")
NOT_LIGHTING = re.compile(r"\b(PLUMBING|MECHANICAL|HVAC|DOOR|WINDOW|EQUIPMENT)\b")  # other trades' "fixture schedules"
TAG_HEADER = re.compile(r"^(TYPE|FIXTURE TYPE|MARK|TAG|KEY|DESIGNATION|LABEL|ID|FIXTURE|ITEM|"
                        r"(FIXT\.?|FIXTURE|FIX\.?)\s*(NO\.?|#|TYPE|MARK|TAG)|FIXT\.?|NO\.?)$")
DESC_HEADER = re.compile(r"\b(DESCRIPTION|REMARKS|NOTES|TYPE OF FIXTURE)\b")
# A1, F13A, A8DE, HB-1, EX-B1; letters alone only up to three (INV, AWA), so words like STRIP aren't tags.
TAG = re.compile(r"^(?=.*\d|[A-Z]{1,3}$)[A-Z]{1,3}-?[A-Z]?\d{0,2}[A-Z]{0,2}$")
DASH = re.compile(r"^[-—–]+$")


@dataclass
class FixtureType:
    tag: str
    description: str
    page: int
    bbox_pt: tuple[float, float, float, float]  # the row in the schedule


@dataclass
class Schedule:
    page: int
    bbox_pt: tuple[float, float, float, float]
    types: list[FixtureType]


def read_schedules(page: PdfPage) -> list[Schedule]:
    out = []
    for head in page.lines:
        if HEADING.search(head.text.upper()) and not NOT_LIGHTING.search(head.text.upper()) and head.x0 < 0.9 * page.width:
            s = _read(page, head)
            if s and s.types:
                out.append(s)
    return out


def _header_row(page: PdfPage, head: TextLine) -> list[TextLine]:
    """The column headers under the heading. Usually the first row; some schedules put a key of codes
    (DISTRIBUTION, LENS...) between the heading and the table, so a row with both a tag header and a
    description header further down wins."""
    near = [l for l in page.lines if head.x0 - 500 < l.x0 < head.x1 + 500]

    def row_at(top: float, reach: float = 0.6) -> list[TextLine]:
        return [l for l in near if abs(l.top - top) < reach * max(l.size, 1)]

    def table_of(row: list[TextLine], tag: TextLine) -> list[TextLine]:
        # Two schedules side by side share a header row: keep the one this tag header starts.
        row = sorted((h for h in row if h.x0 >= tag.x0 - 2), key=lambda h: h.x0)
        seen_desc = False
        out = []
        for h in row:
            if seen_desc and h is not tag and TAG_HEADER.match(h.text.upper().strip()):
                break
            seen_desc = seen_desc or bool(DESC_HEADER.search(h.text.upper()))
            out.append(h)
        return out

    deep = sorted((l for l in near if head.bottom - 1 < l.top < head.bottom + 40 * head.size), key=lambda l: l.top)
    for l in deep:
        if TAG_HEADER.match(l.text.upper().strip()):
            # Header cells can wrap ("FIXT." over "NO."), so their tops differ by a line or so.
            for reach in (0.6, 1.6):
                row = row_at(l.top, reach)
                if any(DESC_HEADER.search(h.text.upper()) for h in row):
                    return table_of(row, l)
    below = [l for l in deep if l.top < head.bottom + 8 * head.size]
    return row_at(min(l.top for l in below)) if below else []


def _read(page: PdfPage, head: TextLine) -> Optional[Schedule]:
    headers = _header_row(page, head)
    if not headers:
        return None
    tag_col = next((h for h in sorted(headers, key=lambda h: h.x0) if TAG_HEADER.match(h.text.upper().strip())), None)
    if tag_col is None:
        return None
    hb = max(h.bottom for h in headers)
    x_lo = min(h.x0 for h in headers) - 20
    others = sorted(h.x0 for h in headers if h.x0 > tag_col.x0 + 2)
    tag_x1 = others[0] - 2 if others else tag_col.x1 + 40
    desc_col = next((h for h in headers if DESC_HEADER.search(h.text.upper())), None)
    # Tags: short codes lined up with the tag column's header, one per row. A fixture row also has text under the
    # other headers; the first row without it is past the end of the table.
    x_hi = max(h.x1 for h in headers) + 250
    col_x = [h.x0 for h in headers if h is not tag_col]
    tags: list[Word] = []
    last = hb
    sz = tag_col.size
    for w in sorted((w for w in page.words if abs(w.x0 - tag_col.x0) <= 1.5 * sz and w.top > hb), key=lambda w: w.top):
        t = w.text.upper().strip()
        if not TAG.match(t) or not 0.75 * sz <= w.size <= 1.5 * sz or any(abs(o.top - w.top) < 0.5 * w.size for o in tags):
            continue
        if w.top - last > 12 * sz:
            break
        filled = [l for l in page.lines if min(tag_x1 - 2, w.x1 + 1) <= l.x0 < x_hi and abs(l.top - w.top) < 4 * sz]
        if col_x and not filled:
            break
        tags.append(w)
        last = w.bottom
    if not tags:
        return None
    # Headers are often centred over their column, so the tag column ends where its tags end.
    tag_x1 = min(tag_x1, max(t.x1 for t in tags) + 2)
    # Each cell's text forms a paragraph; a paragraph belongs to the tag nearest its middle. (Some tables put the
    # tag at the top of its row, others centre it on wrapped text.)
    lo, hi = hb, tags[-1].bottom + 5 * sz
    cells = [l for l in page.lines if lo < l.top < hi and tag_x1 - 2 <= l.x0 <= x_hi and l.size <= 1.5 * sz]
    hx = sorted(h.x0 for h in headers)

    def column(l: TextLine) -> float:
        return max([x for x in hx if x <= l.x0 + 20], default=hx[0])

    paras: list[list[TextLine]] = []
    for l in sorted(cells, key=lambda l: (column(l), l.top)):
        last = paras[-1][-1] if paras else None
        if last is not None and column(last) == column(l) and l.top - last.bottom < 0.5 * l.size:
            paras[-1].append(l)
        else:
            paras.append([l])
    rows: list[list[TextLine]] = [[] for _ in tags]
    for pa in paras:
        mid = (pa[0].top + pa[-1].bottom) / 2
        i = min(range(len(tags)), key=lambda i: abs((tags[i].top + tags[i].bottom) / 2 - mid))
        rows[i] += pa
    if desc_col is not None:
        nx = next((x for x in hx if x > desc_col.x0 + 2), x_hi + 1)
        dx0 = max([x for x in hx if x < desc_col.x0 - 2], default=desc_col.x0 - 40)
        after_tag = dx0 <= tag_col.x0 + 2  # the description is the column right after the tags
    types: list[FixtureType] = []
    for w, row in zip(tags, rows):
        text_rows = row
        if desc_col is not None:
            # The description column: from the column before it ends (centred headers) to the next header.
            pick = [l for l in row if column(l) == column(desc_col) or (dx0 < l.x0 < nx and l.x0 > desc_col.x0 - 30)
                    or (after_tag and tag_x1 - 2 <= l.x0 < nx)]
            text_rows = pick or row
        text_rows = sorted(text_rows, key=lambda l: (l.top, l.x0))
        desc = re.sub(r"\s+", " ", " ".join(l.text.strip() for l in text_rows)).strip()
        top = min([w.top] + [l.top for l in row]) - 2
        bot = max([w.bottom] + [l.bottom for l in row]) + 2
        types.append(FixtureType(w.text.upper().strip(), desc, page.number, (x_lo, top, x_hi, bot)))
    bbox = (x_lo, head.top, x_hi, max(t.bbox_pt[3] for t in types))
    return Schedule(page.number, bbox, types)


def find_tags(page: PdfPage, tag: str, exclude_pt: list[tuple[float, float, float, float]]) -> list[Word]:
    """Each place a fixture type's tag is written on a plan sheet. Skips circuit numbers ("A-3", "A — 3"), words in
    sentences, and anything inside the excluded areas (schedules, legends, title block)."""
    hits = []
    rings = _rings(page)
    for l in page.lines:
        ws = l.words
        for i, w in enumerate(ws):
            t = w.text.upper().strip()
            # Labels can carry more after a slash: "F3/4/NL" is type F3 on circuit 4, a night light.
            if t != tag and not t.startswith(tag + "/"):
                continue
            cx, cy = (w.x0 + w.x1) / 2, (w.top + w.bottom) / 2
            if any(e[0] <= cx <= e[2] and e[1] <= cy <= e[3] for e in exclude_pt):
                continue
            nb = [ws[j].text for j in (i - 1, i + 1) if 0 <= j < len(ws)]
            if any(DASH.match(t) or t.startswith(("-", "—", "–")) for t in nb):
                continue  # a circuit number
            if any(re.fullmatch(r"[A-Z]{3,}", v.text.upper()) and not TAG.match(v.text.upper()) for v in ws if v is not w):
                continue  # part of a note or room name
            if any(re.fullmatch(r"[A-Z]{4,}", v.text.upper()) for v in ws if v is not w):
                continue
            if _ringed(w, rings):
                continue  # a tag in an oval names a lighting control zone, not a fixture
            hits.append(w)
    return hits


def _rings(page: PdfPage) -> list[tuple[float, float, float, float]]:
    """Bounding boxes of the closed curves (ovals, circles) on the page that are small enough to ring a label."""
    out = []
    for c in page._plumber.curves:
        w, h = c["x1"] - c["x0"], c["bottom"] - c["top"]
        pts = c.get("pts") or []
        closed = len(pts) > 2 and abs(pts[0][0] - pts[-1][0]) < 1 and abs(pts[0][1] - pts[-1][1]) < 1
        if 4 < h < 60 and 4 < w < 120 and (closed or c.get("fill")):
            out.append((c["x0"], c["top"], c["x1"], c["bottom"]))
    return out


def _ringed(w: Word, rings: list[tuple[float, float, float, float]]) -> bool:
    """A word sitting inside a snug oval: the oval holds the word with little room to spare."""
    ww, wh = w.x1 - w.x0, w.bottom - w.top
    for x0, y0, x1, y1 in rings:
        if x0 <= w.x0 and w.x1 <= x1 and y0 <= w.top and w.bottom <= y1 \
                and (x1 - x0) < ww + 4 * wh and (y1 - y0) < 3 * wh:
            return True
    return False


LIGHTING_VIEW = re.compile(r"\bLIGHTING\b.*\bPLAN\b|\bPLAN\s*[-–:]\s*LIGHTING\b")


def is_lighting_sheet(page: PdfPage, info) -> bool:
    """A lighting plan: by sheet type, or a big "LIGHTING PLAN" view title on the sheet."""
    if getattr(info, "type", "") == "lighting_plan":
        return True
    sizes = sorted(l.size for l in page.lines)
    if not sizes:
        return False
    med = sizes[len(sizes) // 2]
    return any(l.size >= 1.3 * med and LIGHTING_VIEW.search(l.text.upper()) for l in page.lines)
