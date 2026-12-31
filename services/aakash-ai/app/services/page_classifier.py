"""Classify drawing pages before they are sent for electrical analysis."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Literal

Relevance = Literal["electrical", "non_electrical", "uncertain"]

ELECTRICAL_TERMS = (
    "electrical",
    "lighting",
    "luminaire",
    "light fixture",
    "receptacle",
    "socket outlet",
    "power plan",
    "power layout",
    "panel schedule",
    "panelboard",
    "distribution board",
    "switchboard",
    "single line",
    "single-line",
    "one-line",
    "one line diagram",
    "fire alarm",
    "grounding",
    "bonding",
    "earthing",
    "conduit",
    "cable tray",
    "trunking",
    "raceway",
    "wiring diagram",
    "riser diagram",
    "circuit breaker",
    "load schedule",
    "lighting layout",
    "lighting plan",
)

NON_ELECTRICAL_TERMS = (
    "structural",
    "foundation",
    "footing",
    "beam schedule",
    "column schedule",
    "architectural",
    "furniture layout",
    "plumbing",
    "sanitary",
    "hvac",
    "mechanical plan",
    "ductwork",
    "landscape",
    "civil",
    "site plan",
    "stormwater",
    "door schedule",
    "window schedule",
    "interior elevation",
)

# Prefer strong legend titles. Bare "legend" alone fires on notes/matrix sheets.
LEGEND_TERMS = (
    "electrical legend",
    "lighting legend",
    "power legend",
    "fire alarm legend",
    "symbol legend",
    "symbol schedule",
    "symbol list",
    "electrical symbols",
    "lighting symbols",
    "power symbols",
    "device legend",
)
_FALSE_LEGEND_PAGES = (
    "responsibility matrix",
    "sheet index",
    "drawing index",
    "list of drawings",
)
SHEET_PATTERN = re.compile(r"\b(?:E|EL|FA)-?\d{2,4}\b", re.IGNORECASE)


PAGE_TYPES = (
    "lighting_plan",
    "power_plan",
    "equipment_plan",
    "electrical_plan",
    "riser_diagram",
    "legend",
    "fixture_schedule",
    "panel_schedule",
    "switchboard_schedule",
    "circuit_schedule",
    "notes",
    "drawing_index",
    "architectural",
    "non_electrical",
    "unknown",
)
# Installed devices are counted and placed only on these sheets.
PLACEMENT_PAGE_TYPES = frozenset(
    {"lighting_plan", "power_plan", "equipment_plan", "electrical_plan", "riser_diagram"}
)
# Symbols here describe devices; they are never installed instances.
REFERENCE_PAGE_TYPES = frozenset(
    {
        "legend",
        "fixture_schedule",
        "panel_schedule",
        "switchboard_schedule",
        "circuit_schedule",
        "notes",
        "drawing_index",
    }
)

_LIGHTING_PLAN_TERMS = ("lighting plan", "lighting layout", "reflected ceiling plan")
_POWER_PLAN_TERMS = ("power plan", "power layout", "receptacle plan", "power and signal plan")
_EQUIPMENT_PLAN_TERMS = (
    "fire alarm plan",
    "systems plan",
    "equipment plan",
    "special systems plan",
    "security plan",
    "low voltage plan",
    "communications plan",
    "data plan",
)
_GENERIC_PLAN_TERMS = ("electrical plan", "floor plan", "electrical layout", "enlarged plan", "roof plan")
_RISER_TERMS = ("riser diagram", "single line", "single-line", "one-line", "one line diagram", "power riser")
_FIXTURE_SCHEDULE_TERMS = ("fixture schedule", "luminaire schedule", "lighting fixture schedule", "light fixture schedule")
_PANEL_SCHEDULE_TERMS = ("panel schedule", "panelboard schedule")
_SWITCHBOARD_SCHEDULE_TERMS = ("switchboard schedule", "distribution board schedule", "switchgear schedule")
_CIRCUIT_SCHEDULE_TERMS = ("load schedule", "circuit schedule", "branch circuit schedule", "feeder schedule")
_NOTES_TERMS = ("general notes", "specifications", "electrical details", "electrical notes", "abbreviations")
_ARCHITECTURAL_TERMS = ("architectural", "furniture layout", "interior elevation", "door schedule", "window schedule")
# Column headers that make up a schedule table rather than a passing mention.
_SCHEDULE_COLUMN_TOKENS = re.compile(
    r"\b(?:ckt|cct|poles?|trip|amps?|va|kva|phase|breaker|load|lamps?|lumens|watts|mounting|catalog|manufacturer|voltage)\b"
)
_SCHEDULE_COLUMN_MIN = 6


@dataclass(frozen=True)
class PageClassification:
    page_number: int
    relevance: Relevance
    confidence: float
    reasons: tuple[str, ...]
    legend_hint: bool = False
    page_type: str = "unknown"


def is_placement_page_type(page_type: str | None) -> bool:
    return page_type in PLACEMENT_PAGE_TYPES


def is_reference_page_type(page_type: str | None) -> bool:
    return page_type in REFERENCE_PAGE_TYPES


def normalize_page_type(value: object) -> str | None:
    text = re.sub(r"[\s\-]+", "_", str(value or "").strip().casefold())
    return text if text in PAGE_TYPES else None


def classify_page(page_number: int, text: str) -> PageClassification:
    result = _classify_relevance(page_number, text)
    page_type = classify_page_type(text, relevance=result.relevance, legend_hint=result.legend_hint)
    return PageClassification(
        result.page_number,
        result.relevance,
        result.confidence,
        result.reasons,
        legend_hint=result.legend_hint,
        page_type=page_type,
    )


def classify_page_type(text: str, *, relevance: Relevance, legend_hint: bool) -> str:
    """Pick one sheet type from text. ``unknown`` when text cannot decide (e.g. scans).

    A plan title wins over schedule/legend wording because combined sheets
    (plan with a small legend or schedule box) still carry installed devices.
    """
    normalized = " ".join((text or "").lower().split())
    if len(normalized) < 20:
        return "unknown"
    if relevance == "non_electrical":
        if any(term in normalized for term in ("sheet index", "drawing index", "list of drawings")):
            return "drawing_index"
        if any(term in normalized for term in _ARCHITECTURAL_TERMS):
            return "architectural"
        return "non_electrical"

    def has(terms: tuple[str, ...]) -> bool:
        return any(_has_term(normalized, term) for term in terms)

    # Sheet and view titles are short lines. The same words inside a note sentence
    # ("coordinate with the reflected ceiling plans") do not name this sheet.
    titles = _title_lines(text)

    def titled(terms: tuple[str, ...]) -> bool:
        return any(_has_term(line, term) for line in titles for term in terms)

    if titled(_LIGHTING_PLAN_TERMS):
        return "lighting_plan"
    if titled(_POWER_PLAN_TERMS):
        return "power_plan"
    if titled(_EQUIPMENT_PLAN_TERMS):
        return "equipment_plan"
    if titled(_GENERIC_PLAN_TERMS) and relevance == "electrical" and not legend_hint:
        return "electrical_plan"

    schedule_table = len(_SCHEDULE_COLUMN_TOKENS.findall(normalized)) >= _SCHEDULE_COLUMN_MIN
    if has(_FIXTURE_SCHEDULE_TERMS) and schedule_table:
        return "fixture_schedule"
    if has(_SWITCHBOARD_SCHEDULE_TERMS) and schedule_table:
        return "switchboard_schedule"
    if has(_PANEL_SCHEDULE_TERMS) and schedule_table:
        return "panel_schedule"
    if has(_CIRCUIT_SCHEDULE_TERMS) and schedule_table:
        return "circuit_schedule"
    if legend_hint:
        return "legend"
    if has(_RISER_TERMS):
        return "riser_diagram"
    if any(term in normalized for term in ("sheet index", "drawing index", "list of drawings")):
        return "drawing_index"
    prose = _mostly_prose(text)
    if prose and (has(_NOTES_TERMS) or not titled(_GENERIC_PLAN_TERMS)):
        return "notes"
    if titled(_GENERIC_PLAN_TERMS) or relevance == "electrical":
        return "electrical_plan"
    return "unknown"


TEXT_DECIDED_PLAN_TYPES = frozenset({"lighting_plan", "power_plan", "equipment_plan"})
_TITLE_LINE_MAX_WORDS = 6


def _title_lines(text: str) -> list[str]:
    lines = (" ".join(line.lower().split()) for line in (text or "").splitlines())
    return [line for line in lines if line and len(line.split()) <= _TITLE_LINE_MAX_WORDS]


def _mostly_prose(text: str) -> bool:
    """Notes/spec sheets are sentence lines; plans are mostly short tags and labels."""
    lines = [line for line in (text or "").splitlines() if line.strip()]
    if len(lines) < 12:
        return False
    prose_lines = sum(1 for line in lines if len(line.split()) >= 6)
    return prose_lines >= 12 and prose_lines / len(lines) >= 0.4


def reconcile_page_type(text_type: str, vision_type: str | None) -> str:
    """Let the vision model settle sheets the text could not decide.

    A plan title in the text is kept; fallback and unknown types defer to what
    the model saw on the rendered sheet.
    """
    if not vision_type or vision_type == text_type:
        return text_type
    if text_type in TEXT_DECIDED_PLAN_TYPES or text_type in {"fixture_schedule", "panel_schedule", "switchboard_schedule", "circuit_schedule"}:
        return text_type
    return vision_type


def _has_term(normalized: str, term: str) -> bool:
    if len(term) <= 4:
        return re.search(rf"\b{re.escape(term)}\b", normalized) is not None
    return term in normalized


def _classify_relevance(page_number: int, text: str) -> PageClassification:
    normalized = " ".join((text or "").lower().split())
    legend_hint = any(term in normalized for term in LEGEND_TERMS)
    if legend_hint and any(term in normalized for term in _FALSE_LEGEND_PAGES):
        # Notes/matrix sheets often mention a generic "symbol legend" for abbreviations.
        # Keep the hint only for clearly electrical legend titles.
        if not any(
            term in normalized
            for term in (
                "electrical legend",
                "electrical symbols",
                "lighting legend",
                "power legend",
                "fire alarm legend",
                "device legend",
            )
        ):
            legend_hint = False
    if len(normalized) < 20:
        return PageClassification(
            page_number,
            "uncertain",
            0.4,
            ("little_or_no_embedded_text",),
            legend_hint=legend_hint,
        )

    electrical_hits = [term for term in ELECTRICAL_TERMS if term in normalized]
    non_electrical_hits = [term for term in NON_ELECTRICAL_TERMS if term in normalized]
    if SHEET_PATTERN.search(text or ""):
        electrical_hits.append("electrical_sheet_number")

    drawing_index = "sheet index" in normalized or "drawing index" in normalized or "list of drawings" in normalized
    if drawing_index and non_electrical_hits:
        return PageClassification(
            page_number,
            "non_electrical",
            0.8,
            ("drawing_index", *non_electrical_hits),
            legend_hint=False,
        )

    if electrical_hits and len(electrical_hits) >= len(non_electrical_hits):
        confidence = min(0.95, 0.55 + 0.08 * len(electrical_hits))
        return PageClassification(
            page_number, "electrical", confidence, tuple(electrical_hits), legend_hint=legend_hint
        )
    if non_electrical_hits and not electrical_hits:
        confidence = min(0.9, 0.55 + 0.08 * len(non_electrical_hits))
        return PageClassification(
            page_number, "non_electrical", confidence, tuple(non_electrical_hits), legend_hint=False
        )
    if electrical_hits and non_electrical_hits:
        return PageClassification(
            page_number,
            "uncertain",
            0.45,
            tuple(electrical_hits + non_electrical_hits),
            legend_hint=legend_hint,
        )
    return PageClassification(page_number, "uncertain", 0.35, ("no_distinctive_keywords",), legend_hint=legend_hint)
