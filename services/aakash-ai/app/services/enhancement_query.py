"""Interpret natural-language enhancement queries for extraction guidance.

Categories are soft targeting hints for existing-PDF enhancement, not a closed
command list. Any non-empty user query is preserved verbatim and treated as an
explicit recheck request (AI-capable guidance).
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

# Soft focus categories used when targeting an existing extraction.
CATEGORY_WIRES = "wires"
CATEGORY_RECEPTACLES = "receptacles"
CATEGORY_LIGHTING = "lighting"
CATEGORY_PANELS = "panels"
CATEGORY_PLACEMENTS = "placements"
CATEGORY_QUANTITIES = "quantities"
CATEGORY_CONDUIT = "conduit"
CATEGORY_GENERAL = "general"
CATEGORY_MISSING = "missing"

ALL_CATEGORIES = (
    CATEGORY_WIRES,
    CATEGORY_RECEPTACLES,
    CATEGORY_LIGHTING,
    CATEGORY_PANELS,
    CATEGORY_PLACEMENTS,
    CATEGORY_QUANTITIES,
    CATEGORY_CONDUIT,
    CATEGORY_GENERAL,
    CATEGORY_MISSING,
)

_RULES: list[tuple[str, tuple[str, ...]]] = [
    (
        CATEGORY_WIRES,
        (
            r"\bwire\b",
            r"\bwires\b",
            r"\bcable\b",
            r"\bcables\b",
            r"\bawg\b",
            r"\bfeeder\b",
            r"\bhomerun\b",
            r"\bhome[\s-]?run\b",
            r"\bwiring\b",
            r"\bwire\s+length\b",
            r"\bwire\s+type\b",
            r"\bwire\s+size\b",
            r"\brouting\b",
            r"\bcalculation\b",
            r"\bcalculations\b",
        ),
    ),
    (
        CATEGORY_CONDUIT,
        (
            r"\bconduit\b",
            r"\bemt\b",
            r"\bpvc\b",
            r"\brmc\b",
            r"\bimc\b",
            r"\braceway\b",
        ),
    ),
    (
        CATEGORY_RECEPTACLES,
        (
            r"\breceptacle\b",
            r"\breceptacles\b",
            r"\bduplex\b",
            r"\bgfci\b",
            r"\bgfi\b",
            r"\bfloor\s+outlet\b",
            r"\bconvenience\s+outlet\b",
            r"\boutlet\b",
        ),
    ),
    (
        CATEGORY_LIGHTING,
        (
            r"\blighting\b",
            r"\blight\b",
            r"\bfixture\b",
            r"\bfixtures\b",
            r"\bluminaire\b",
            r"\bluminaires\b",
            r"\bexit\s+light\b",
            r"\bemergency\s+light\b",
            r"\bbattery\b",
            r"\bem\s+fixture\b",
            r"\b2-head\b",
            r"\btwo[\s-]?head\b",
        ),
    ),
    (
        CATEGORY_PANELS,
        (
            r"\bpanel\b",
            r"\bpanels\b",
            r"\bpanelboard\b",
            r"\bswitchboard\b",
            r"\bdistribution\s+board\b",
            r"\bbreaker\b",
            r"\bcircuit\s+schedule\b",
            r"\bpanel\s+schedule\b",
            r"\btimeclock\b",
            r"\btime\s+clock\b",
        ),
    ),
    (
        CATEGORY_PLACEMENTS,
        (
            r"\blocation\b",
            r"\blocations\b",
            r"\bplacement\b",
            r"\bplacements\b",
            r"\bcoordinate\b",
            r"\bcoordinates\b",
            r"\bposition\b",
            r"\bmarker\b",
        ),
    ),
    (
        CATEGORY_QUANTITIES,
        (
            r"\bquantity\b",
            r"\bquantities\b",
            r"\bcount\b",
            r"\bcounts\b",
            r"\brecount\b",
            r"\bcheck\s+quantit",
            r"\binaccurate\s+count\b",
            r"\bwrong\s+count\b",
        ),
    ),
    (
        CATEGORY_MISSING,
        (
            r"\bmissing\b",
            r"\bmissed\b",
            r"\bomitted\b",
            r"\bnot\s+found\b",
            r"\bidentify\s+missing\b",
            r"\bhave\s+been\s+missed\b",
        ),
    ),
]

_EXPLICIT_RECHECK = re.compile(
    r"\b("
    r"not\s+proper|not\s+accurate|inaccurate|wrong|incorrect|missing|incomplete|"
    r"recheck|recount|re-?evaluate|reanalyze|re-analyse|reprocess|verify|improve|"
    r"fix|check|look\s+again|more\s+carefully|pay\s+special\s+attention|"
    r"calculation|calculate|attention"
    r")\b",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class EnhancementPlan:
    query: str
    categories: tuple[str, ...]
    wants_ai: bool
    force_recheck: bool
    focus_notes: tuple[str, ...] = field(default_factory=tuple)
    focus_terms: tuple[str, ...] = field(default_factory=tuple)

    def as_dict(self) -> dict[str, Any]:
        return {
            "query": self.query,
            "categories": list(self.categories),
            "wants_ai": self.wants_ai,
            "force_recheck": self.force_recheck,
            "focus_notes": list(self.focus_notes),
            "focus_terms": list(self.focus_terms),
        }


def normalize_enhancement_query(raw: str | None) -> str | None:
    """Return a cleaned query or None when absent/blank."""
    if raw is None:
        return None
    text = " ".join(str(raw).split()).strip()
    return text or None


def interpret_enhancement_query(query: str) -> EnhancementPlan:
    """Map a natural-language request onto soft focus categories + recheck intent.

    Unknown phrasing still keeps the full original query and defaults to a general
    focus so targeted enhancement / prompt guidance can use the user's words.
    """
    text = normalize_enhancement_query(query) or ""
    lowered = text.casefold()
    matched: list[str] = []
    notes: list[str] = []
    for category, patterns in _RULES:
        if any(re.search(pattern, lowered) for pattern in patterns):
            matched.append(category)
    if not matched and re.search(r"\b(length|lengths|type|types|size|sizes)\b", lowered):
        matched.extend([CATEGORY_WIRES, CATEGORY_CONDUIT])
        notes.append("Interpreted length/type language as wire/conduit focus.")
    if not matched and re.search(r"\b(kitchen|equipment|symbol|symbols|detail|details|accurately)\b", lowered):
        matched.append(CATEGORY_GENERAL)
        notes.append("Area/detail language; using general focus with the original query text.")
    if not matched:
        matched.append(CATEGORY_GENERAL)
        notes.append("Open-ended query; preserving full user text as extraction guidance.")
    if CATEGORY_CONDUIT in matched and CATEGORY_WIRES not in matched:
        matched.append(CATEGORY_WIRES)
    if CATEGORY_MISSING in matched and CATEGORY_GENERAL not in matched:
        matched.append(CATEGORY_GENERAL)

    # Any explicit user query is guidance that may require AI; never soft-skip.
    force_recheck = True
    wants_ai = True
    if _EXPLICIT_RECHECK.search(lowered):
        notes.append("Explicit recheck/improvement language; independent re-evaluation required.")

    ordered: list[str] = []
    for category in matched:
        if category not in ordered:
            ordered.append(category)

    focus_terms = _extract_focus_terms(text)
    return EnhancementPlan(
        query=text,
        categories=tuple(ordered),
        wants_ai=wants_ai,
        force_recheck=force_recheck,
        focus_notes=tuple(notes),
        focus_terms=focus_terms,
    )


def guidance_block(query: str | None, *, mode: str = "initial") -> dict[str, Any] | None:
    """Structured prompt guidance that keeps the query separate from drawing evidence."""
    text = normalize_enhancement_query(query)
    if not text:
        return None
    plan = interpret_enhancement_query(text)
    if mode == "enhancement":
        task = (
            "The caller requested an independent re-evaluation of the area described below. "
            "Do not blindly trust prior extracted values. Re-check the drawing evidence for "
            "that focus. Keep unrelated categories unchanged unless evidence requires a change."
        )
    else:
        task = (
            "The caller provided extra guidance identifying an area that needs special attention. "
            "Still extract the full electrical takeoff for all supported categories. "
            "Give additional care to the requested focus; conclusions must be evidence-backed."
        )
    return {
        "user_enhancement_query": text,
        "query_is_guidance_not_evidence": True,
        "must_not_invent_from_query_alone": True,
        "must_keep_full_extraction_coverage": mode == "initial",
        "soft_focus_categories": list(plan.categories),
        "focus_terms": list(plan.focus_terms),
        "instruction": task,
    }


def _extract_focus_terms(text: str) -> tuple[str, ...]:
    """Pull short proper-ish phrases (e.g. component names) without hardcoding catalogs."""
    terms: list[str] = []
    # Quoted phrases
    for match in re.finditer(r"[\"']([^\"']{2,80})[\"']", text):
        terms.append(match.group(1).strip())
    # Capitalized multi-word runs (Battery 2-Head EM Fixture style)
    for match in re.finditer(r"\b([A-Z][A-Za-z0-9\-/]*(?:\s+[A-Z0-9][A-Za-z0-9\-/]*){1,6})\b", text):
        phrase = match.group(1).strip()
        if phrase.casefold() not in {t.casefold() for t in terms}:
            terms.append(phrase)
    return tuple(terms[:8])
