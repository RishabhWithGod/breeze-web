"""Counts light fixtures by the type tags written beside them (L-1, L-7, A2), using the fixture
schedule to learn which tags exist. On most lighting plans the tag, not the drawn shape, says what
fixture goes there."""
from __future__ import annotations

import re
from dataclasses import dataclass

from .pdfdoc import PdfPage, Word

SCHEDULE = re.compile(r"\b(LUMINAIRE|LIGHTING FIXTURE|LIGHT FIXTURE|FIXTURE)S?\s+SCHEDULE\b")
TAG = re.compile(r"^[A-Z]{1,3}-?\d{1,2}[A-Z]{0,3}$")
LETTER = re.compile(r"^[A-Z]$")
NOT_LIGHTS = re.compile(r"\b(PLUMBING|MECHANICAL|HVAC|DOOR|WINDOW|EQUIPMENT|FURNITURE)\s+(FIXTURE|LIGHTING FIXTURE)")
NOT_TAGS = re.compile(r"^(E|A|M|P|S|C|G|ID|FP|FA|T)-?\d{1,3}$")  # sheet numbers


@dataclass
class FixtureType:
    tag: str
    description: str
    page: int
    at: tuple[float, float, float, float] = (0, 0, 0, 0)  # the tag's cell in the schedule, never counted
    manufacturer: str = ""
    model: str = ""


# Lighting makers that schedules name. A maker not on this list still has its catalog number read.
MAKERS = ("ACUITY", "LITHONIA", "GOTHAM", "HOLOPHANE", "PEERLESS", "MARK ARCHITECTURAL", "COOPER", "METALUX", "HALO", "CORELITE",
          "FAIL-SAFE", "PORTFOLIO", "IRIS", "SIGNIFY", "PHILIPS", "LIGHTOLIER", "DAY-BRITE", "COLOR KINETICS", "LEDALITE", "JUNO",
          "INDY", "COLUMBIA", "HUBBELL", "KIM", "PRESCOLITE", "BEACON", "SPAULDING", "LSI", "CREE", "EATON", "WILLIAMS", "FOCAL POINT",
          "PINNACLE", "ELITE", "DUAL-LITE", "SURE-LITE", "LITHONIA LIGHTING", "GE", "CURRENT", "RAB", "KENALL", "NORA", "LUMINIS",
          "BEGA", "LUMENPULSE", "FINELITE", "AXIS", "SELUX", "VISA", "ALW", "DMF", "USAI", "PRUDENTIAL", "VODE", "TCP", "ENERGY FOCUS",
          "MAXLITE", "KEYSTONE", "ATLAS", "LUMARK", "MCGRAW-EDISON", "INVUE", "STRESS", "LITETRONICS", "EVENLITE", "BARRON", "ISOLITE",
          "CHLORIDE", "EXITRONIX", "ALKCO", "AMERLUX", "LIGHTING SCIENCE", "WAC", "TECH LIGHTING", "SATCO", "NICOR", "DIALIGHT", "MAXIM", "AFX")
MFR_RE = re.compile(r"\b(" + "|".join(re.escape(m) for m in sorted(MAKERS, key=len, reverse=True)) + r")\b")
# A maker not on the list is still read when the schedule names it as "<NAME> LIGHTING".
MFR_LIGHTING_RE = re.compile(r"\b([A-Z][A-Z&-]{1,}) LIGHTING\b")
# Ratings, sizes and colour temperatures look like catalog numbers but are not: 120V, 277V, 40W, 3500K, 4000LM, 2X4, 120/277V.
NOT_MODEL = re.compile(r"^(\d+(/\d+)?(V|VAC|W|K|LM|LUM|LUMEN|LUMENS|L|A|VA|MA|HZ|IN|FT|\"|')?|\d+'?X\d+'?|\d+(\.\d+)?%|[A-Z]+)$")
MODEL = re.compile(r"^(?=.*\d)(?=.*[A-Z])[A-Z0-9][A-Z0-9./#-]{4,}[A-Z0-9]$")


def split_row(text: str) -> tuple[str, str, str]:
    """A schedule row's text after the tag, split into (description, manufacturer, catalog number).
    "2X4 LED TROFFER LITHONIA 2BLT4-40L-ADP 120-277V" -> ("2X4 LED TROFFER", "LITHONIA", "2BLT4-40L-ADP").
    Anything not found is left empty: the app says it is not on the drawings rather than guessing."""
    t = " ".join(text.split())
    up = t.upper()
    mfr = ""
    m = MFR_RE.search(up) or MFR_LIGHTING_RE.search(up)
    if m:
        mfr = t[m.start(1):m.end(1)]
    words = t.split(" ")
    model = ""
    start = len(words)
    for i, w in enumerate(words):
        clean = w.strip(",;:()").upper()
        # the catalog number is the first long mixed code; a dash or several digits tell it from a word
        if MODEL.match(clean) and not NOT_MODEL.match(clean) and ("-" in clean or sum(c.isdigit() for c in clean) >= 2) \
                and not re.match(r"^\d+(-\d+)?V$", clean):
            model = w.strip(",;:()")
            start = i
            break
    head = words[:start]
    if m:
        # the description is what comes before the maker (or before the number when the maker comes after it)
        mi = next((i for i in range(len(words)) if " ".join(words[i:]).upper().startswith(m.group(1))), len(words))
        head = words[:min(mi, start)]
    desc = " ".join(head).strip(" ,;:-") or t
    return desc, mfr, model


def schedule_types(pages: list[PdfPage]) -> list[FixtureType]:
    """Reads fixture types from the first column of every fixture schedule in the set."""
    out: dict[str, FixtureType] = {}
    columns: list[tuple[PdfPage, list]] = []
    for page in pages:
        for head in page.lines:
            if not SCHEDULE.search(head.text.upper()) or NOT_LIGHTS.search(head.text.upper()):
                continue
            region = [l for l in page.lines if head.bottom <= l.top <= head.bottom + 1500
                      and head.x0 - 500 <= l.x0 <= head.x1 + 50]
            # the tag column: the left edge holding the most tag-like first words
            # (left-aligned or centred: A and HB-1 in one centred column)
            cols: dict[tuple[float, float], list] = {}
            for l in region:
                first = l.words[0].text.strip().upper()
                if TAG.match(first) or LETTER.match(first):  # inside a schedule, A4 is a fixture type, not sheet A4
                    w0 = l.words[0]
                    cx = (w0.x0 + w0.x1) / 2
                    key = next((k for k in cols if abs(k[0] - w0.x0) <= 6 or abs(k[1] - cx) <= 16), (w0.x0, cx))
                    cols.setdefault(key, []).append(l)
            if not cols:
                continue
            best = max(cols.values(), key=len)
            # single letters count as types only when the column runs A, B, C... like a type list does
            letters = {l.words[0].text.strip().upper() for l in best if LETTER.match(l.words[0].text.strip().upper())}
            if not _letter_run(letters):
                best = [l for l in best if not LETTER.match(l.words[0].text.strip().upper())]
            if len(best) >= 2:
                columns.append((page, best))
    # a tag listed in two tables (a keynote list and the schedule) takes its row from the bigger table
    for page, best in sorted(columns, key=lambda c: -len(c[1])):
        for l in best:
            first = l.words[0].text.strip().upper()
            w0 = l.words[0]
            cell = (w0.x0 - 1, w0.top - 1, w0.x1 + 1, w0.bottom + 1)
            if first not in out:
                rest = " ".join(w.text for w in l.words[1:]) or _row_text(page, w0)
                desc, mfr, model = split_row(rest)
                out[first] = FixtureType(first, desc, page.number, cell, mfr, model)
    return list(out.values())


def _letter_run(letters: set[str]) -> bool:
    """True for A, B, C... : fixture types lettered from A (a few letters may be skipped)."""
    return len(letters) >= 3 and {"A", "B"} <= letters and max(letters) <= chr(ord("A") + len(letters) + 2)


def _row_text(page: PdfPage, w: Word) -> str:
    cy = (w.top + w.bottom) / 2
    row = sorted((l for l in page.lines if l.x0 > w.x1 and abs((l.top + l.bottom) / 2 - cy) < 1.5 * w.size), key=lambda l: l.x0)
    return " ".join(l.text for l in row[:5])


RING_DPI = 144


def _encircled(page: PdfPage, w: Word) -> bool:
    """True when the word sits inside a small drawn oval or box (a control zone, keynote or
    circuit tag), which a fixture type label is not."""
    k = RING_DPI / 72.0
    g = page.render_gray(RING_DPI)
    h = max(w.bottom - w.top, 1.0)
    cx, cy = int((w.x0 + w.x1) / 2 * k), int((w.top + w.bottom) / 2 * k)
    reach = int(1.2 * h * k)

    def dark(xs: slice, ys: slice) -> bool:
        a = g[ys, xs]
        return a.size > 0 and bool((a < 160).any())

    gap = int(0.25 * h * k)
    x0, x1 = int(w.x0 * k) - gap, int(w.x1 * k) + gap
    y0, y1 = int(w.top * k) - gap, int(w.bottom * k) + gap
    return (dark(slice(max(0, x0 - reach), max(0, x0)), slice(cy, cy + 1))
            and dark(slice(x1, x1 + reach), slice(cy, cy + 1))
            and dark(slice(cx, cx + 1), slice(max(0, y0 - reach), max(0, y0)))
            and dark(slice(cx, cx + 1), slice(y1, y1 + reach)))


def find_tags(page: PdfPage, tag: str, exclude_pt: list[tuple[float, float, float, float]] = ()) -> list[Word]:
    """Places where the tag is written on its own (not inside a note sentence or a drawn oval)."""
    # a row of tags ("A A A A") reads as one text line, but it is not a sentence
    in_sentence = {id(w) for ln in page.lines if len(ln.words) > 3 and sum(len(x.text) >= 3 for x in ln.words) >= 2
                   for w in ln.words}
    out = []
    for w in page.words:
        # "F1/4/NL": type F1, circuit 4, night light
        if w.text.strip(",.;:()").upper().split("/")[0] != tag or id(w) in in_sentence:
            continue
        if _encircled(page, w):
            continue
        cx, cy = (w.x0 + w.x1) / 2, (w.top + w.bottom) / 2
        if any(r[0] <= cx <= r[2] and r[1] <= cy <= r[3] for r in exclude_pt):
            continue
        if any(abs(o.x0 - w.x0) < 4 and abs(o.top - w.top) < 4 for o in out):
            continue  # the same tag drawn twice on top of itself
        out.append(w)
    return out


PLAN_TAG = re.compile(r"^(L|LT|LF|F)-?\d{1,2}[A-Z]?$")


def plan_types(pages: list[PdfPage], all_pages: list[PdfPage], min_count: int = 2) -> list[FixtureType]:
    """Fallback when no schedule can be read (for example, its text was drawn as shapes): lighting
    tags such as L-1 or F2 written on their own on the plans, at least min_count times. Tokens on
    most sheets of the set are title-block text (a firm called F5), not tags."""
    on_pages: dict[str, int] = {}
    for page in all_pages:
        for t in {w.text.strip(",.;:()").upper() for w in page.words}:
            on_pages[t] = on_pages.get(t, 0) + 1
    common = {t for t, n in on_pages.items() if len(all_pages) >= 3 and n > len(all_pages) / 2}
    seen: dict[str, int] = {}
    for page in pages:
        for w in page.words:
            t = w.text.strip(",.;:()").upper().split("/")[0]
            if PLAN_TAG.match(t) and t not in common:
                seen[t] = seen.get(t, 0) + 1
    return [FixtureType(t, "", 0) for t, n in sorted(seen.items()) if n >= min_count]


def seed_template(page: PdfPage, w: Word, dpi: int):
    """The drawn light nearest a tag, cut out as a picture (text blanked), or None."""
    import cv2
    import numpy as np

    from .match import INK

    k = dpi / 72.0
    gray = page.render_gray(dpi)
    r = 4 * max(w.bottom - w.top, 4)
    x0, y0 = max(0, int((w.x0 - r) * k)), max(0, int((w.top - r) * k))
    x1, y1 = int((w.x1 + r) * k), int((w.bottom + r) * k)
    ink = (gray[y0:y1, x0:x1] < INK).astype(np.uint8)
    for o in page.words:
        a, b = int(o.x0 * k) - x0 - 1, int(o.top * k) - y0 - 1
        c, e = int(o.x1 * k) - x0 + 2, int(o.bottom * k) - y0 + 2
        if c > 0 and e > 0 and a < ink.shape[1] and b < ink.shape[0]:
            ink[max(0, b):e, max(0, a):c] = 0
    n, _, st, _ = cv2.connectedComponentsWithStats(cv2.dilate(ink, np.ones((3, 3), np.uint8)), 8)
    tcx, tcy = (w.x0 + w.x1) / 2 * k - x0, (w.top + w.bottom) / 2 * k - y0
    best = None
    for i in range(1, n):
        bx, by, bw, bh, area = st[i]
        if max(bw, bh) < 5 * k or max(bw, bh) > 80 * k or area < 15:
            continue
        if bx == 0 or by == 0 or bx + bw >= ink.shape[1] or by + bh >= ink.shape[0]:
            continue  # runs out of the window: a wall or a long line, not a light
        dist = float(np.hypot(bx + bw / 2 - tcx, by + bh / 2 - tcy))
        if best is None or dist < best[0]:
            best = (dist, bx, by, bw, bh)
    if best is None:
        return None
    _, bx, by, bw, bh = best
    gx0, gy0 = max(0, x0 + bx - 3), max(0, y0 + by - 3)
    return gray[gy0:gy0 + bh + 6, gx0:gx0 + bw + 6].copy()
