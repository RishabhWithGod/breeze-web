"""Sheet index: sheet number, title, discipline, sheet type and drawing scale, read from the text layer."""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Optional

from .pdfdoc import PdfPage, TextLine

SHEET_NO = re.compile(r"^([A-Z]{1,2})[-.]?(\d{1,3}(?:\.\d{1,2})?[A-Z]?)$")
DISCIPLINES = {"E": "electrical", "EL": "electrical", "ES": "electrical", "EP": "electrical", "SE": "electrical", "FA": "fire_alarm",
               "T": "technology", "TC": "technology", "A": "architectural", "M": "mechanical", "P": "plumbing",
               "S": "structural", "C": "civil", "L": "landscape", "G": "general", "FP": "fire_protection",
               "ID": "interiors", "I": "interiors", "D": "demolition", "H": "mechanical", "LS": "life_safety"}
ELECTRICAL = {"electrical", "fire_alarm", "technology"}

# Checked in order; the first hit decides the type.
TYPE_RULES: list[tuple[str, re.Pattern]] = [
    ("enlarged_plan", re.compile(r"\bENLARGED\b")),
    ("panel_schedule", re.compile(r"\bPANEL\b.*\bSCHEDULES?\b|\bSCHEDULES?\b.*\bPANEL")),
    ("one_line", re.compile(r"\bONE[- ]LINE\b|\bSINGLE[- ]LINE\b|\bRISER\b")),
    ("legend", re.compile(r"\bLEGEND\b|\bSYMBOLS?\b|\bABBREVIATIONS\b")),
    ("lighting_plan", re.compile(r"\bLIGHTING\b.*\bPLAN\b|\bPLAN\s*[-–:]\s*LIGHTING\b")),
    ("power_plan", re.compile(r"\bPOWER\b.*\bPLAN\b|\bPLAN\s*[-–:]\s*POWER\b|\bSYSTEMS\b.*\bPLAN\b|\bPLAN\b.*\bSYSTEMS\b")),
    ("site", re.compile(r"\bSITE\b")),
    ("details", re.compile(r"\bDETAILS?\b")),
    ("cover", re.compile(r"\bCOVER\b|\bTITLE SHEET\b|\bSHEET INDEX\b|\bDRAWING INDEX\b")),
    ("panel_schedule", re.compile(r"^\s*SCHEDULES?\s*$")),
    ("plan", re.compile(r"\bPLAN\b")),
]
DEMO_SHEET = re.compile(r"\bDEMO(LITION)?\b.*\bPLAN\b")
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
    demo: bool = False  # a demolition / existing-conditions sheet: its devices are removed, not installed

    @property
    def counted(self) -> bool:
        if self.discipline and self.discipline not in ELECTRICAL:
            return False
        if self.demo:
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
            # A building prefix ("a-E2.10" for building A's E2.10) comes off before matching.
            m = SHEET_NO.match(re.sub(r"^[A-Za-z]{1,2}-(?=[A-Za-z])", "", wd.text).upper())
            if not m:
                continue
            score = wd.size * (3 if _in_title_region(ln, w, h) else 1)
            if m.group(1) in DISCIPLINES or m.group(1)[:1] in DISCIPLINES:
                score *= 3  # E-201, not a firm logo like "F5"
            if best is None or score > best[0]:
                best = (score, wd.text.upper(), m.group(1))
    if best and best[0] >= 14 * min(1.0, max(w, h) / 2592):
        info.sheet_number = best[1]
        info.discipline = DISCIPLINES.get(best[2]) or DISCIPLINES.get(best[2][:1])

    # Title: largest title-like line, title-block region first.
    cands = [ln for ln in lines if TITLE_HINT.search(ln.text.upper()) and len(ln.text) < 80]
    region = [ln for ln in cands if _in_title_region(ln, w, h)]
    pool = region or [ln for ln in cands if ln.size >= 10]
    if pool:
        info.title = max(pool, key=lambda l: (l.size, -l.top)).text.strip()

    info.demo = bool(DEMO_SHEET.search((info.title or "").upper()))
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
