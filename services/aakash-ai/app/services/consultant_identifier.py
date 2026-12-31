"""Consultant identification from the title block (Phase 5, STEP 1).

Reads the text the pipeline has ALREADY extracted (``page.text`` / ``page.words``
/ ``page.title_text`` — embedded text for vector PDFs, existing-OCR text for
raster ones) and heuristically resolves the drawing's consultant: the electrical
consultant / engineer, drawing company, architect or firm named in the title
block. It runs NO new OCR and introduces NO AI — pure regex/scoring over text
that already exists, so it adds no detection work and cannot alter any output.

Returns the best :class:`ConsultantInfo` (id, name, confidence, source) or None
when nothing crosses the confidence floor, in which case the consultant layer
stays completely inert for that drawing.
"""
from __future__ import annotations

import logging
import re
from dataclasses import dataclass

from app.services.symbol_library import _dir_slug

logger = logging.getLogger(__name__)

# Role labels that mark a title-block party, most-specific first. Weight is the
# base confidence when the label is present; an electrical consultant/engineer is
# the most relevant party for an electrical takeoff, so it ranks highest.
_ROLE_PATTERNS: list[tuple[float, re.Pattern]] = [
    (0.92, re.compile(r"electrical\s+(consultant|engineer|engineering)", re.I)),
    (0.80, re.compile(r"\bm\.?\s?e\.?\s?p\.?\b", re.I)),
    (0.72, re.compile(r"\b(consulting\s+engineers?|consultants?)\b", re.I)),
    (0.60, re.compile(r"\b(engineers?|engineering)\b", re.I)),
    (0.50, re.compile(r"\b(architects?|architecture)\b", re.I)),
    (0.42, re.compile(r"\b(prepared|designed|drawn|checked)\s+by\b", re.I)),
]

# A company/firm name — a proper-noun phrase ending in a firm suffix.
_COMPANY = re.compile(
    r"([A-Z][A-Za-z&.,'\-]*(?:\s+[A-Z0-9][A-Za-z&.,'\-]*){0,5}\s+"
    r"(?:engineers?|engineering|consultants?|consulting|associates|architects?|"
    r"designs?|design\s+group|group|partners(?:hip)?|LLC|L\.L\.C|Inc|Ltd|PLLC|"
    r"Corp|Company|Co)\.?)", re.I,
)

_CONF_FLOOR = 0.40      # below this we report "no consultant" (layer stays inert)
_MAX_LINES_PER_PAGE = 200

# Generic words that a firm suffix / role label is built from. A real firm name
# must contain at least one token OUTSIDE this set (the proper noun, e.g. ACME),
# so a bare role label like "ELECTRICAL CONSULTANT" is never mistaken for a firm.
_GENERIC = {
    "electrical", "mechanical", "plumbing", "fire", "alarm", "structural", "civil",
    "consultant", "consultants", "consulting", "engineer", "engineers", "engineering",
    "architect", "architects", "architecture", "design", "designs", "group",
    "associates", "partners", "partnership", "mep", "llc", "inc", "ltd", "pllc",
    "corp", "company", "co", "and", "the", "of", "by", "prepared", "drawn",
    "designed", "checked", "project", "drawing", "sheet", "plan", "power",
    "lighting", "for",
}


def _is_real_firm(name: str) -> bool:
    """True when ``name`` carries a distinctive proper-noun token (not merely a
    role phrase / suffix), i.e. it looks like an actual firm name."""
    toks = re.findall(r"[A-Za-z]+", name.lower())
    return any(t not in _GENERIC and len(t) > 1 for t in toks)


def _firm_name(text: str) -> str:
    """The first firm-suffix phrase in ``text`` that is a real firm name."""
    for m in _COMPANY.finditer(text):
        name = _clean(m.group(1))
        if _is_real_firm(name):
            return name
    return ""


@dataclass
class ConsultantInfo:
    consultant_id: str
    consultant_name: str
    confidence: float
    source: str = "title_block"

    def to_dict(self) -> dict:
        return {
            "consultant_id": self.consultant_id,
            "consultant_name": self.consultant_name,
            "confidence": round(float(self.confidence), 3),
            "source": self.source,
        }


def _clean(line: str) -> str:
    return " ".join(line.split()).strip(" .:-|")


def _candidate_lines(document) -> list[str]:
    """Text lines from every unique page (title band first), de-duplicated and
    bounded so identification is cheap regardless of document size."""
    lines: list[str] = []
    seen: set[str] = set()

    def add(raw: str) -> None:
        c = _clean(raw)
        low = c.lower()
        if 2 < len(c) <= 120 and low not in seen:
            seen.add(low)
            lines.append(c)

    for p in getattr(document, "unique_pages", getattr(document, "pages", [])):
        if getattr(p, "title_text", ""):
            add(p.title_text)
        text = getattr(p, "text", "") or ""
        for ln in text.splitlines()[:_MAX_LINES_PER_PAGE]:
            add(ln)
    return lines


def identify_consultant(document) -> ConsultantInfo | None:
    """Best-effort consultant identification. Never raises for expected input;
    returns None when no party clears the confidence floor."""
    try:
        lines = _candidate_lines(document)
    except Exception:
        return None

    best_score = 0.0
    best_name = ""
    for i, line in enumerate(lines):
        role = max((w for w, pat in _ROLE_PATTERNS if pat.search(line)), default=0.0)
        # A real firm name on THIS line, else the immediately following line (a
        # common title-block layout: role label on one line, firm on the next).
        company = _firm_name(line)
        if not company and role and i + 1 < len(lines):
            company = _firm_name(lines[i + 1])
        if not company:
            continue
        # A role label adjacent to a real firm is the strongest signal; a bare
        # firm name with no role label is a weaker (but still usable) signal.
        score = role + 0.15 if role else 0.42
        if score > best_score:
            best_score, best_name = score, company

    if best_score < _CONF_FLOOR or not best_name:
        return None
    conf = min(0.99, round(best_score, 3))
    info = ConsultantInfo(
        consultant_id=_dir_slug(best_name),
        consultant_name=best_name,
        confidence=conf,
    )
    logger.info("Consultant identified: %r (id=%s, confidence=%.2f)",
                info.consultant_name, info.consultant_id, info.confidence)
    return info
