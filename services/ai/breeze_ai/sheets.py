"""Sheet index: sheet number, title, discipline, sheet type and drawing scale, read from the text layer."""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Optional

import numpy as np

from .pdfdoc import PdfPage, TextLine

SHEET_NO = re.compile(r"^(?:[A-Z0-9]{1,2}-)?([A-Z]{1,2})[-.]?(\d{1,3}(?:\.\d{1,2})?[A-Z]?)$")
DISCIPLINES = {"E": "electrical", "SE": "electrical", "EL": "electrical", "ES": "electrical", "EP": "electrical", "FA": "fire_alarm",
               "T": "technology", "TC": "technology", "A": "architectural", "M": "mechanical", "P": "plumbing",
               "S": "structural", "C": "civil", "L": "landscape", "G": "general", "FP": "fire_protection"}
ELECTRICAL = {"electrical", "fire_alarm", "technology"}

# Checked in order; the first hit decides the type.
TYPE_RULES: list[tuple[str, re.Pattern]] = [
    ("enlarged_plan", re.compile(r"\bENLARGED\b")),
    ("panel_schedule", re.compile(r"\bPANEL\b.*\bSCHEDULES?\b|\bSCHEDULES?\b.*\bPANEL")),
    ("one_line", re.compile(r"\bONE[- ]LINE\b|\bSINGLE[- ]LINE\b|\bRISER\b")),
    ("legend", re.compile(r"\bLEGEND\b|\bSYMBOLS?\b|\bABBREVIATIONS\b")),
    ("lighting_plan", re.compile(r"\bLIGHTING\b.*\bPLAN\b")),
    ("power_plan", re.compile(r"\bPOWER\b.*\bPLAN\b|\bSYSTEMS\b.*\bPLAN\b")),
    ("site", re.compile(r"\bSITE\b")),
    ("details", re.compile(r"\bDETAILS?\b")),
    ("cover", re.compile(r"\bCOVER\b|\bTITLE SHEET\b|\bSHEET INDEX\b|\bDRAWING INDEX\b")),
    ("diagram", re.compile(r"\bDIAGRAMS?\b")),
    ("schedule", re.compile(r"\bSCHEDULES?\b")),
    ("notes", re.compile(r"\bNOTES\b|\bMATERIAL LIST\b|\bSPECIFICATIONS?\b")),
    ("plan", re.compile(r"\bPLAN\b")),
]
TITLE_HINT = re.compile(r"\b(PLAN|SCHEDULES?|LEGEND|SYMBOLS|DIAGRAM|DETAILS?|RISER|ONE[- ]LINE|COVER|INDEX)\b")
COUNTED_TYPES = {"lighting_plan", "power_plan", "plan", "enlarged_plan", "site", "other"}

_QUOTES = str.maketrans({"′": "'", "’": "'", "‘": "'", "″": '"', "“": '"', "”": '"', "´": "'"})
ARCH_FRAC = re.compile(r"(?<![\d/])(?:(\d+)[\s-]+)?(\d+)\s*/\s*(\d+)\s*\"?\s*=\s*1\s*'\s*-?\s*0\s*\"?")
ARCH_WHOLE = re.compile(r"(?<![\d/])(\d+)\s*\"\s*=\s*1\s*'\s*-?\s*0\s*\"?")
ENGINEERING = re.compile(r"(?<![\d/])1\s*\"\s*=\s*(\d+(?:\.\d+)?)\s*'(?!\s*-?\s*\d)")
METRIC = re.compile(r"(?<![\d.])1\s*:\s*(\d{2,4})\b")
NTS = re.compile(r"\bN\.?\s?T\.?\s?S\.?(?![A-Z])|NOT\s+TO\s+SCALE", re.I)


@dataclass
class ScaleRead:
    text: str
    ft_per_pt: Optional[float]
    nts: bool
    line: TextLine


@dataclass
class SheetInfo:
    page: int
    sheet_number: Optional[str] = None
    title: Optional[str] = None
    discipline: Optional[str] = None
    type: str = "other"
    scales: list[ScaleRead] = field(default_factory=list)
    scale: Optional[ScaleRead] = None
    scale_confidence: float = 0.0
    warnings: list[tuple[str, str]] = field(default_factory=list)

    @property
    def counted(self) -> bool:
        if self.discipline and self.discipline not in ELECTRICAL:
            return False
        return self.type in COUNTED_TYPES


def parse_scale(raw: str) -> Optional[tuple[str, Optional[float], bool]]:
    """Returns (normalized text, feet per PDF point, is_nts), or None if the text holds no scale."""
    s = raw.translate(_QUOTES)
    m = ARCH_FRAC.search(s)
    if m:
        whole = int(m.group(1) or 0)
        num, den = int(m.group(2)), int(m.group(3))
        if den:
            inches = whole + num / den  # paper inches per real foot
            if inches > 0:
                return (m.group(0).strip(), 1.0 / inches / 72.0, False)
    m = ARCH_WHOLE.search(s)
    if m and int(m.group(1)) > 0:
        return (m.group(0).strip(), 1.0 / int(m.group(1)) / 72.0, False)
    m = ENGINEERING.search(s)
    if m:
        return (m.group(0).strip(), float(m.group(1)) / 72.0, False)
    m = METRIC.search(s)
    if m:
        return (m.group(0).strip(), int(m.group(1)) / 864.0, False)
    if NTS.search(s):
        return ("NTS", None, True)
    return None


def _in_title_region(line: TextLine, w: float, h: float) -> bool:
    return line.x0 > 0.80 * w or line.top > 0.86 * h


def read_sheet(page: PdfPage) -> SheetInfo:
    info = SheetInfo(page=page.number)
    w, h = page.width, page.height
    lines = page.lines

    # Sheet number: largest matching word, title-block region first.
    best = None
    for ln in lines:
        for wd in ln.words:
            m = SHEET_NO.match(wd.text.upper())
            if not m:
                continue
            score = wd.size * (3 if _in_title_region(ln, w, h) else 1)
            if best is None or score > best[0]:
                best = (score, wd.text.upper(), m.group(1))
    if best and best[0] >= 14:
        info.sheet_number = best[1]
        info.discipline = DISCIPLINES.get(best[2]) or DISCIPLINES.get(best[2][:1])

    # Title: largest title-like line, title-block region first.
    cands = [ln for ln in lines if TITLE_HINT.search(ln.text.upper()) and len(ln.text) < 80]
    region = [ln for ln in cands if _in_title_region(ln, w, h)]
    pool = region or [ln for ln in cands if ln.size >= 10]
    if pool:
        info.title = max(pool, key=lambda l: (l.size, -l.top)).text.strip()

    # A title that names the trade outranks a sheet number that text recognition misread (E-1 as B-1).
    if info.title and info.discipline not in ELECTRICAL and re.search(r"\bELECTRICAL\b|\bLIGHTING\b|\bPOWER\b", info.title.upper()) \
            and not re.search(r"\bMECHANICAL\b|\bPLUMBING\b|\bARCHITECTURAL\b|\bREFLECTED\b", info.title.upper()):
        info.discipline = "electrical"

    # Type: from the title, else from the page's large text.
    basis = (info.title or "").upper()
    if not basis:
        basis = " | ".join(l.text.upper() for l in lines if l.size >= 10)[:2000]
    for t, rx in TYPE_RULES:
        if rx.search(basis):
            info.type = t
            break

    # Scales.
    for ln in lines:
        parsed = parse_scale(ln.text)
        if parsed:
            info.scales.append(ScaleRead(parsed[0], parsed[1], parsed[2], ln))
    _choose_scale(info, w, h)
    return info


class _Skim:
    """Just enough of a page for read_sheet: its number, size and the given words."""
    def __init__(self, page: PdfPage, words: list) -> None:
        from .pdfdoc import group_lines
        self.number, self.width, self.height = page.number, page.width, page.height
        self.words, self.lines = words, group_lines(words)


ELECTRICAL_TITLE = re.compile(r"\bELECTRICAL\b|\bLIGHTING\b|\bPOWER\b|\bFIRE ALARM\b|\bTECHNOLOGY\b")
# Words in a sheet's title that mean electrical work may be drawn on it, whatever its sheet number says:
# combined MEP sheets, ceiling plans with lights, site lighting, low voltage, kitchen equipment with power.
ELECTRICAL_WORK = re.compile(r"\bELEC|\bLIGHT|\bLUMINAIRE|\bPOWER\b|\bFIRE ALARM|\bLOW[- ]VOLTAGE|\bTECHNOLOGY\b|\bDATA\b|"
                             r"\bTELECOM|\bSECURITY\b|\bM\.?E\.?P\b|\bMEP\b|\bREFLECTED\b|\bR\.?C\.?P\b|\bCEILING\b|"
                             r"\bPHOTOMETRIC|\bEQUIPMENT\b|\bKITCHEN\b|\bPANEL|\bGENERATOR|\bSOLAR\b|\bPHOTOVOLTAIC|\bEV\b|"
                             r"\bCHARG|\bSIGNAGE\b|\bRISER\b|\bONE[- ]LINE\b|\bSYMBOLS?\b|\bLEGEND\b")


def skim_sheet(page: PdfPage, words: list) -> SheetInfo:
    """The sheet index from a quick read of the text (the title block), without parsing the drawing."""
    return read_sheet(_Skim(page, words))  # type: ignore[arg-type]


def maybe_electrical(info: SheetInfo) -> bool:
    """Whether a skimmed sheet could be electrical: its sheet number says so, or it has none and its title
    names the trade. (read_sheet already lets a title that names the trade outrank a sheet number.)"""
    return info.discipline in ELECTRICAL or (info.discipline is None and bool(ELECTRICAL_TITLE.search((info.title or "").upper())))


def mentions_electrical(page: PdfPage, info: SheetInfo, words: list) -> bool:
    """Whether a sheet's title, or the large lettering in its title block, names anything electrical."""
    w, h = page.width, page.height
    big = " ".join(x.text for x in words if (x.x0 > 0.78 * w or x.top > 0.84 * h) and x.size >= 9)
    return bool(ELECTRICAL_WORK.search((info.title or "").upper()) or ELECTRICAL_WORK.search(big.upper()))


def _choose_scale(info: SheetInfo, w: float, h: float) -> None:
    if not info.scales:
        if info.counted:
            info.warnings.append(("SCALE_NOT_FOUND", "No drawing scale found. Calibrate this sheet with two points and a known distance before measuring."))
        return
    real = [s for s in info.scales if s.ft_per_pt]
    labeled = [s for s in real if "SCALE" in s.line.text.upper() or _in_title_region(s.line, w, h)]
    distinct = {round(s.ft_per_pt, 6) for s in real}
    if real:
        pick = (labeled or real)[0]
        if len(distinct) == 1:
            info.scale, info.scale_confidence = pick, 0.9
        else:
            info.scale, info.scale_confidence = pick, 0.6
            info.warnings.append(("MULTIPLE_SCALES", f"This sheet shows {len(distinct)} different scales. Using {pick.text}; check views drawn at another scale."))
        if w < 1300 and h < 1300:
            info.warnings.append(("SMALL_SHEET_CHECK_SCALE", "Page is 11x17 or smaller. If this is a half-size print, lengths will be off by 2x. Check against a known dimension."))
    else:
        info.scale, info.scale_confidence = info.scales[0], 0.9
        if info.counted:
            info.warnings.append(("SCALE_NTS", "Sheet is marked not to scale. Lengths need a manual calibration."))


@dataclass
class View:
    title: Optional[str]
    bbox: tuple[float, float, float, float]
    kind: str  # "plan", "demo" or "enlarged"
    scale: Optional[ScaleRead]


VIEW_TITLE = re.compile(r"\b(PLAN|LAYOUT)\b")
DEMO = re.compile(r"\bDEMO(LITION)?\b|\bEXISTING\b")


def find_views(page: PdfPage, info: SheetInfo) -> list[View]:
    """Splits a sheet into its drawings using the view titles under each one
    ("ENTRY LEVEL DEMO PLAN" with "SCALE: 1/4\" = 1'-0\"" beneath it)."""
    w, h = page.width, page.height
    # A title block down the right edge leaves the bottom strip to the drawings: a view drawn low on the
    # sheet has its title there (Aldi E-301, the cooler and freezer plan).
    right_block = bool(info.sheet_number) and any(
        ln.x0 > 0.80 * w and info.sheet_number in ln.text.upper() for ln in page.lines)
    titles: list[tuple[TextLine, Optional[ScaleRead]]] = []
    low: set[int] = set()  # titles in the bottom strip: kept only when a drawing sits over them
    for ln in page.lines:
        up = ln.text.upper()
        in_block = ln.x0 > 0.80 * w if right_block else _in_title_region(ln, w, h)
        if not VIEW_TITLE.search(up) or in_block or len(ln.text) > 70 or ln.size < 6:
            continue
        sc = None
        for s in info.scales:
            sl = s.line
            if ln.bottom - 2 <= sl.top <= ln.bottom + 4 * ln.size and sl.x1 >= ln.x0 - 60 and sl.x0 <= ln.x1 + 60:
                sc = s
                break
        if sc is not None:
            if _in_title_region(ln, w, h):
                low.add(len(titles))
            titles.append((ln, sc))
    if len(titles) >= 2:
        views = _views_from_ink(page, info, titles, low)
        if views:
            return views
        # the sheet's main drawing is titled in the bottom strip, so a lone title elsewhere is an inset
        titles = [] if low else titles
    t = titles[0] if len(titles) == 1 else None
    title = t[0].text.strip() if t else None
    return [View(title, (0, 0, w, h), _view_kind(title, info), t[1] if t else info.scale)]


def _views_from_ink(page: PdfPage, info: SheetInfo, titles: list[tuple[TextLine, Optional[ScaleRead]]],
                    low: frozenset[int] | set[int] = frozenset()) -> list[View]:
    """Each drawing is a blob of ink with its title beneath it. Blobs go to the nearest title
    below that overlaps them sideways; each view is the box around its blobs and its title."""
    import cv2

    w, h = page.width, page.height
    dpi = 18
    k = dpi / 72.0
    ink = (page.render_gray(dpi) < 200).astype(np.uint8)
    m = int(0.04 * min(ink.shape))  # sheet border and edge strips
    ink[:m, :] = 0
    ink[-m:, :] = 0
    ink[:, :m] = 0
    ink[:, -m:] = 0
    ink = cv2.dilate(ink, np.ones((5, 5), np.uint8))
    n, _, stats, _ = cv2.connectedComponentsWithStats(ink, connectivity=8)
    boxes: dict[int, list[float]] = {}
    for c in range(1, n):
        x, y, bw, bh, area = stats[c]
        if bw * bh < 0.01 * ink.size:
            continue
        b = (float(x) / k, float(y) / k, float(x + bw) / k, float(y + bh) / k)
        if (b[2] - b[0]) > 0.8 * w and (b[3] - b[1]) > 0.8 * h:
            continue  # merged with the frame; tells nothing
        best = None
        for i, (ln, _) in enumerate(titles):
            if ln.top < (b[1] + b[3]) / 2 or ln.x1 < b[0] or ln.x0 > b[2]:
                continue  # titles sit under their drawing, or in its lower half
            gap = abs(ln.top - b[3])
            if best is None or gap < best[0]:
                best = (gap, i)
        if best is None:
            continue
        i = best[1]
        cur = boxes.get(i)
        boxes[i] = list(b) if cur is None else [min(cur[0], b[0]), min(cur[1], b[1]), max(cur[2], b[2]), max(cur[3], b[3])]
    keep = [i for i in range(len(titles)) if i in boxes or i not in low]
    if len(keep) < 2:
        return []  # a bottom-strip title with no drawing over it: read the sheet as one view
    views = []
    for i in keep:
        ln, sc = titles[i]
        b = boxes.get(i) or [ln.x0, max(0.0, ln.top - 300), ln.x1, ln.top]
        bbox = (min(b[0], ln.x0), b[1], max(b[2], ln.x1), max(b[3], ln.bottom + 2 * ln.size))
        views.append(View(ln.text.strip(), tuple(round(float(v), 1) for v in bbox), _view_kind(ln.text, info), sc))
    # smaller views first, so an inset drawn inside a bigger one claims its own items
    views.sort(key=lambda v: (v.bbox[2] - v.bbox[0]) * (v.bbox[3] - v.bbox[1]))
    return views


def _view_kind(title: Optional[str], info: SheetInfo) -> str:
    up = (title or "").upper()
    if DEMO.search(up) or (not VIEW_TITLE.search(up) and DEMO.search((info.title or "").upper())):
        return "demo"
    if "ENLARGED" in up or info.type == "enlarged_plan":
        return "enlarged"
    return "plan"
