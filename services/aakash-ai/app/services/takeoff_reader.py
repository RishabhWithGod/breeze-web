"""Read quantities the drawing states or that can be measured from it.

This pass does not call a model. It counts printed symbol labels, reads panel
schedules and wire callouts, chains labeled conduit routes when a scale is
printed, and applies unit rates only when the sheet prints them.
"""

from __future__ import annotations

import re
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import fitz

from app.core.config import settings
from app.schemas.extraction import (
    BillOfQuantityItem,
    Board,
    BoundingBox,
    CableRun,
    Circuit,
    Component,
    Coordinates,
    EstimateSummary,
    Placement,
    Quantity,
    RoutePoint,
    SourceRef,
)
from app.services.legend_classifier import is_electrical_legend_entry
from app.services.legend_extractor import clean_legend_description
from app.services.normalize import _is_physical_component_candidate
from app.services.page_geometry import display_rect_to_normalized
from app.services.page_ocr import extract_page_text_and_words
from app.services.placement_locator import printed_tag_words
from app.services.symbol_images import absolute_image_path
from app.services.visual_symbol_counter import count_symbol_on_page

_TRUSTED_POSITION = 0.55
_NEAR_DIAGONAL_FRACTION = 0.08
_SHEET = re.compile(r"\b((?:E|EL|FA)-?\d{2,4})\b", re.IGNORECASE)
_BOARD = re.compile(
    r"\b(PANELBOARD|SWITCHBOARD|DISTRIBUTION BOARD|PANEL)\s+([A-Z][A-Z0-9-]{0,15})\b",
    re.IGNORECASE,
)
_CIRCUIT_LINE = re.compile(
    r"\b(?:CKT|CCT|CIR(?:CUIT)?)\.?\s*(?:NO\.?\s*)?#?\s*([0-9]{1,3}[A-Z]?)\b\s*(.*)$",
    re.IGNORECASE,
)
_BREAKER = re.compile(r"\b(\d{1,3})\s*A\b", re.IGNORECASE)
_CIRCUIT_WIRE = re.compile(r"(#?\s*\d{1,3}\s*AWG)\b", re.IGNORECASE)
_AWG = re.compile(r"(#\s*\d{1,3}\s*AWG|\d{2,4}\s*kcmil|\d(?:\.\d)?\s*mm2)", re.IGNORECASE)
_CONDUIT = re.compile(
    r"(\d+\s*/\s*\d+|\d+(?:\.\d+)?)\s*(?:in(?:ch)?\.?|\"|mm)?\s*(EMT|PVC|RMC|IMC|ENT)\b",
    re.IGNORECASE,
)
_LENGTH = re.compile(
    r"(?<!#)\b(\d+(?:\.\d+)?)\s*(ft|feet|foot|lf|lin\.?\s*ft|m|meter|meters|metre|metres)\b",
    re.IGNORECASE,
)
# Amp ratings / breaker sizes must not be read as lengths (e.g. "20A" near "FT").
_FALSE_LENGTH_CONTEXT = re.compile(
    r"\b(\d+(?:\.\d+)?)\s*A\b|\bcircuit\s+\d+\b|\bckt\s*\d+\b|\bpole\b|\bbreaker\b",
    re.IGNORECASE,
)
_ARCH_SCALE = re.compile(
    r"(?:SCALE\s*[:=]?\s*)?(\d+)\s*/\s*(\d+)\s*(?:\"|in(?:ch)?)\s*=\s*(\d+)\s*'\s*-?\s*(\d+)?",
    re.IGNORECASE,
)
_RATIO_SCALE = re.compile(r"\b1\s*:\s*(\d{1,4})\b")
# Fixture types often use hyphens (LA-1, L-02). Keep codes short to avoid prose tokens.
_SYMBOL_CODE = re.compile(r"^[A-Z]{1,4}-?\d{0,3}[A-Z]?$", re.IGNORECASE)
_LEGEND_ROW = re.compile(
    r"^([A-Z]{1,4}-?\d{0,3}[A-Z]?)\s+([A-Za-z][A-Za-z0-9 ./#-]{2,80})\s*$",
    re.IGNORECASE,
)
# Capitalized words that start sheet titles and notes, not symbol codes.
_NOT_SYMBOL_CODES = frozenset(
    {
        "ALL", "AND", "ARE", "ATTIC", "DRY", "EACH", "FOR", "FROM", "NEW", "NOT", "NOTE", "ONLY",
        "ROOF", "ROOM", "SEE", "THE", "TYP", "TYPE", "WALL", "WITH", "AREA", "DOOR", "FLOOR",
        # Common English fragments that appear in notes and daylighting callouts.
        "OF", "TO", "NO", "PE", "OR", "ON", "IN", "AT", "BY", "BE", "AS", "IF", "IS", "IT",
        "AN", "AM", "THRU", "THUS", "PER", "VIA",
    }
)
_TITLE_LIKE_DESCRIPTION = re.compile(
    r"\b(plans?|schedules?|notes?|diagrams?|details?|reference|sheet|elevations?|sections?|storage)\b",
    re.IGNORECASE,
)
_UNIT_RATE = re.compile(
    r"(?P<label>[A-Za-z0-9#./\- ]{3,60}?)\s+"
    r"(?:(?P<qty>\d+(?:\.\d+)?)\s*(?P<qty_unit>pcs|ea|each|nos|nr|ft|lf|m|meter|meters)?\s+)?"
    r"(?:@|rate|rs\.?|usd|\$|inr)?\s*(?P<rate>\d+(?:\.\d+)?)\s*"
    r"(?:/\s*(?P<rate_unit>pcs|ea|each|nos|nr|ft|lf|m|meter|meters)|per\s+(?P<rate_unit2>pcs|ea|each|nos|nr|ft|lf|m))?",
    re.IGNORECASE,
)
_LENGTH_UNITS = {
    "ft": "ft",
    "feet": "ft",
    "foot": "ft",
    "lf": "ft",
    "lin. ft": "ft",
    "lin.ft": "ft",
    "m": "m",
    "meter": "m",
    "meters": "m",
    "metre": "m",
    "metres": "m",
}
_COUNT_UNITS = {"pcs", "ea", "each", "nos", "nr"}
_ENDPOINT_JOIN = 4.0
_ROUTE_SEED_DISTANCE = 32.0
_ROUTE_REGION_RADIUS = 220.0
_ROUTE_MAX_SEGMENTS = 30
_ROUTE_MIN_SEGMENT = 18.0


@dataclass
class UnitRate:
    label: str
    rate: float
    rate_unit: str | None = None
    page: int | None = None
    sheet_number: str | None = None


@dataclass
class DrawingTakeoff:
    components: list[Component] = field(default_factory=list)
    cables: list[CableRun] = field(default_factory=list)
    boards: list[Board] = field(default_factory=list)
    circuits: list[Circuit] = field(default_factory=list)
    unit_rates: list[UnitRate] = field(default_factory=list)
    notes: list[str] = field(default_factory=list)
    pages_read: list[int] = field(default_factory=list)


def read_drawing_takeoff(
    pdf_path: Path,
    *,
    page_numbers: set[int],
    legend_symbols: list[Any],
    legend_pages: set[int],
    reference_pages: set[int] | None = None,
) -> DrawingTakeoff:
    """``reference_pages`` (schedules, notes) are read for data but never counted as installed symbols."""
    takeoff = DrawingTakeoff()
    no_count_pages = set(legend_pages) | set(reference_pages or ())
    if not page_numbers:
        return takeoff
    codes = _legend_codes(legend_symbols)
    try:
        document = fitz.open(pdf_path)
    except Exception as exc:
        takeoff.notes.append(f"Local drawing reading was skipped because the PDF could not be opened ({exc}).")
        return takeoff
    with document:
        # Prefer exact printed legend rows. Layout crops can merge adjacent rows into one label.
        text_codes: list[dict[str, Any]] = []
        for index in range(document.page_count):
            page_number = index + 1
            if page_number not in page_numbers and page_number not in legend_pages:
                continue
            if page_number not in legend_pages:
                continue
            text = document[index].get_text("text") or ""
            text_codes = _legend_codes_from_text(text)
            if text_codes:
                break
        if text_codes:
            codes = _merge_legend_codes(text_codes, codes)
            takeoff.notes.append(
                f"Counted plan symbols using {len(codes)} legend code(s) from printed legend text."
            )
        for index in range(document.page_count):
            page_number = index + 1
            if page_number not in page_numbers:
                continue
            try:
                page = document[index]
                takeoff.pages_read.append(page_number)
                text, words, used_ocr = extract_page_text_and_words(
                    page,
                    enabled=settings.ocr_enabled,
                    min_chars=settings.ocr_min_chars,
                    dpi=settings.ocr_dpi,
                )
                if used_ocr:
                    takeoff.notes.append(
                        f"Page {page_number} had little embedded text, so OCR was used for local takeoff."
                    )
                sheet = _sheet_number(text)
                _read_schedules(takeoff, text, page_number, sheet)
                _read_stated_wires(takeoff, text, page_number, sheet)
                _read_scaled_segments(takeoff, page, words, text, page_number, sheet)
                _read_unit_rates(takeoff, text, page_number, sheet)
                if page_number not in no_count_pages:
                    counted = _count_symbols(takeoff, page, words, codes, page_number, sheet)
                    _count_symbols_visual(
                        takeoff,
                        page,
                        legend_symbols,
                        codes,
                        page_number,
                        sheet,
                        already_counted=counted,
                    )
            except Exception as exc:
                # Keep other pages usable for a live demo even if one page is corrupt.
                takeoff.notes.append(
                    f"Local reading skipped page {page_number} ({type(exc).__name__})."
                )
    takeoff.components = _collapse_components(takeoff.components)
    takeoff.cables = _collapse_cables(takeoff.cables)
    _add_wires_from_circuits(takeoff)
    if takeoff.pages_read and not (
        takeoff.components or takeoff.cables or takeoff.boards or takeoff.circuits or takeoff.unit_rates
    ):
        takeoff.notes.append(
            "Printed labels, schedules, and scaled conduit segments were checked. "
            "No extra symbol counts, wire lengths, boards, or circuits were found beyond the model result."
        )
    return takeoff


def safe_read_drawing_takeoff(
    pdf_path: Path,
    *,
    page_numbers: set[int],
    legend_symbols: list[Any],
    legend_pages: set[int],
    reference_pages: set[int] | None = None,
) -> DrawingTakeoff:
    """Same as read_drawing_takeoff, but never raises into the extraction job."""
    try:
        return read_drawing_takeoff(
            pdf_path,
            page_numbers=page_numbers,
            legend_symbols=legend_symbols,
            legend_pages=legend_pages,
            reference_pages=reference_pages,
        )
    except Exception as exc:
        takeoff = DrawingTakeoff()
        takeoff.notes.append(
            f"Local drawing reading was skipped because of an unexpected error ({type(exc).__name__})."
        )
        return takeoff


def apply_takeoff(
    components: list[Component],
    cables: list[CableRun],
    takeoff: DrawingTakeoff,
) -> tuple[list[Component], list[CableRun], list[str]]:
    notes = list(takeoff.notes)
    merged_components = list(components)
    for found in takeoff.components:
        match = _match_component(merged_components, found)
        if match is None:
            merged_components.append(found)
            notes.append(
                f"{found.name} was counted {int(found.quantity.value or 0)} time(s) from printed labels."
            )
            continue
        # Local printed/glyph counts always win over vision estimates for the same mark.
        if found.quantity.method == "extracted" and found.quantity.value is not None:
            quantity = found.quantity
            if match.quantity.value != found.quantity.value:
                notes.append(
                    f"{found.symbol or found.name} was counted {int(found.quantity.value or 0)} time(s) "
                    "from printed labels on the plan; the counted value replaced the earlier quantity."
                )
            elif match.quantity.method == "unknown" or match.quantity.value is None:
                notes.append(
                    f"{found.symbol or found.name} was counted {int(found.quantity.value or 0)} time(s) "
                    "from printed labels on the plan."
                )
        else:
            quantity = match.quantity
        placements = list(match.placement)
        seen = {
            (item.page, item.coordinates.x if item.coordinates else None, item.coordinates.y if item.coordinates else None)
            for item in placements
        }
        for placement in found.placement:
            key = (
                placement.page,
                placement.coordinates.x if placement.coordinates else None,
                placement.coordinates.y if placement.coordinates else None,
            )
            if key not in seen:
                placements.append(placement)
                seen.add(key)
        # When local takeoff has trusted geometry on a page, drop far LLM-only guesses.
        placements = _prefer_trusted_placements(placements)
        index = merged_components.index(match)
        merged_components[index] = match.model_copy(update={"quantity": quantity, "placement": placements})

    merged_cables = list(cables)
    for found in takeoff.cables:
        match = _match_cable(merged_cables, found)
        if match is None:
            merged_cables.append(found)
            if found.length.value is not None:
                notes.append(
                    f"{found.name} length {found.length.value:g} {found.length.unit or ''} was taken from the drawing."
                )
            continue
        if _length_rank(found.length) > _length_rank(match.length):
            index = merged_cables.index(match)
            merged_cables[index] = match.model_copy(
                update={
                    "length": found.length,
                    "type": match.type or found.type,
                    "route": found.route or match.route,
                    "specifications": {**found.specifications, **match.specifications},
                }
            )
            notes.append(f"Length for {match.name} was taken from the drawing ({found.length.method}).")
        elif (
            match.length.value is not None
            and found.length.value is not None
            and match.length.value != found.length.value
            and found.length.method == "extracted"
            and match.length.method == "extracted"
        ):
            notes.append(
                f"A printed length for {match.name} differed from the value already kept. The printed length was not added again."
            )
    merged_components, board_notes = drop_redundant_board_components(merged_components, takeoff.boards)
    notes.extend(board_notes)
    components, cables = _reidentify(merged_components, merged_cables)
    return components, cables, notes


def _length_rank(length: Quantity) -> tuple[int, int]:
    """Higher is better: printed length, then scale-measured length, then estimates."""
    method_score = {"extracted": 3, "calculated": 2, "estimated": 1, "unknown": 0}.get(length.method, 0)
    has_value = 1 if length.value is not None and length.method != "unknown" else 0
    return (method_score, has_value)


def _prefer_trusted_placements(placements: list[Placement]) -> list[Placement]:
    """Keep local/high-confidence points; drop far LLM-only guesses on the same page."""
    trusted = [item for item in placements if (item.position_confidence or 0.0) >= _TRUSTED_POSITION]
    if not trusted:
        return placements
    trusted_by_page: dict[int, list[Placement]] = {}
    for item in trusted:
        trusted_by_page.setdefault(item.page, []).append(item)

    kept: list[Placement] = []
    for item in placements:
        if (item.position_confidence or 0.0) >= _TRUSTED_POSITION:
            kept.append(item)
            continue
        peers = trusted_by_page.get(item.page) or []
        if not peers:
            kept.append(item)
            continue
        if _placement_near_peers(item, peers):
            kept.append(item)
        # Else: discard untrusted model point when a trusted local hit exists nearby page-wise.
    return kept


def _placement_center_xy(placement: Placement) -> tuple[float, float] | None:
    box = placement.bounding_box
    if box is not None and box.width > 0 and box.height > 0:
        return (float(box.x) + float(box.width) / 2.0, float(box.y) + float(box.height) / 2.0)
    coordinates = placement.coordinates
    if coordinates is None or coordinates.x is None or coordinates.y is None:
        return None
    return (float(coordinates.x), float(coordinates.y))


def _placement_near_peers(placement: Placement, peers: list[Placement]) -> bool:
    center = _placement_center_xy(placement)
    if center is None:
        return False
    limit = _NEAR_DIAGONAL_FRACTION * (2**0.5)
    mx, my = center
    for peer in peers:
        other = _placement_center_xy(peer)
        if other is None:
            continue
        if ((other[0] - mx) ** 2 + (other[1] - my) ** 2) ** 0.5 <= limit:
            return True
    return False


def drop_redundant_board_components(
    components: list[Component],
    boards: list[Board],
) -> tuple[list[Component], list[str]]:
    """Drop model 'Panelboard X' device rows when board X is already listed separately."""
    if not boards:
        return components, []
    board_names = {board.name.casefold() for board in boards}
    kept: list[Component] = []
    notes: list[str] = []
    for component in components:
        folded = component.name.casefold()
        kind_hit = any(token in folded for token in ("panelboard", "switchboard", "distribution board"))
        if not kind_hit:
            kept.append(component)
            continue
        matched_board = next((name for name in board_names if name and name in folded), None)
        quantity = component.quantity.value
        if matched_board and (quantity is None or quantity == 1):
            notes.append(
                f"{component.name} was kept as a board entry only, so it was not repeated as a device count."
            )
            continue
        kept.append(component)
    return kept, notes


_BREAKER_DEVICE = re.compile(r"\b(circuit\s+breakers?|breakers?|mcbs?)\b", re.IGNORECASE)


def reconcile_vision_with_local(
    components: list[Component],
    cables: list[CableRun],
    boards: list[Board],
    circuits: list[Circuit],
) -> tuple[list[Component], list[CableRun], list[str]]:
    """Prefer structured local takeoff over overlapping vision guesses.

    Keeps model-only devices that are not already explained by boards/circuits
    or by a stronger local count/length.
    """
    notes: list[str] = []
    components, board_notes = drop_redundant_board_components(components, boards)
    notes.extend(board_notes)

    if any(circuit.breaker for circuit in circuits):
        kept_components: list[Component] = []
        for component in components:
            if _BREAKER_DEVICE.search(component.name or ""):
                quantity = component.quantity.value
                if quantity is None or quantity <= len(circuits):
                    notes.append(
                        f"{component.name} was covered by the circuit schedule, so it was not kept as a separate device count."
                    )
                    continue
            kept_components.append(component)
        components = kept_components

    # Drop weak vision cable rows when a stronger local length already exists for the same type/size.
    strong_keys: set[tuple[str, str]] = set()
    for cable in cables:
        if cable.length.method in {"extracted", "calculated"} and cable.length.value is not None:
            strong_keys.add(_cable_key(cable))
    if strong_keys:
        kept_cables: list[CableRun] = []
        for cable in cables:
            key = _cable_key(cable)
            if (
                key in strong_keys
                and cable.length.method in {"estimated", "unknown"}
            ):
                notes.append(
                    f"{cable.name} from vision was skipped because a stronger measured or printed length was already kept."
                )
                continue
            kept_cables.append(cable)
        cables = kept_cables

    components, cables = _reidentify(components, cables)
    return components, cables, notes


def _cable_key(cable: CableRun) -> tuple[str, str]:
    size = str((cable.specifications or {}).get("size") or "").casefold()
    identity = (cable.type or cable.name or "").casefold()
    return (identity, size)


def _quantity_for_boq(quantity: Quantity) -> Quantity:
    """Never invent totals: unknown and zero lengths stay null in the BOQ."""
    if quantity.method == "unknown" or quantity.value is None:
        return Quantity(
            value=None,
            unit=quantity.unit,
            method="unknown",
            detail=quantity.detail,
            note=quantity.note,
        )
    if float(quantity.value) == 0.0:
        note = quantity.note or ""
        cleared = "Zero quantity cleared; length/count remains unknown."
        return Quantity(
            value=None,
            unit=quantity.unit,
            method="unknown",
            detail=quantity.detail,
            note=f"{note + ' | ' if note else ''}{cleared}",
        )
    return quantity


def build_bill_of_quantities(
    components: list[Component],
    cables: list[CableRun],
    unit_rates: list[UnitRate] | None = None,
) -> tuple[list[BillOfQuantityItem], EstimateSummary]:
    rates = unit_rates or []
    items: list[BillOfQuantityItem] = []
    for index, component in enumerate(components, start=1):
        rate = _match_unit_rate(rates, component.name, component.symbol, preferred_units=_COUNT_UNITS)
        items.append(
            BillOfQuantityItem(
                item_id=f"boq_{index:03d}",
                description=component.name,
                category=component.category,
                quantity=_quantity_for_boq(component.quantity),
                source=component.source,
                unit_rate=rate.rate if rate else None,
                rate_unit=rate.rate_unit if rate else None,
            )
        )
    offset = len(items)
    for index, cable in enumerate(cables, start=1):
        rate = _match_unit_rate(
            rates,
            cable.name,
            cable.type,
            preferred_units={cable.length.unit} if cable.length.unit else None,
        )
        items.append(
            BillOfQuantityItem(
                item_id=f"boq_{offset + index:03d}",
                description=cable.name,
                category=cable.category,
                quantity=_quantity_for_boq(cable.length),
                source=cable.source,
                unit_rate=rate.rate if rate else None,
                rate_unit=rate.rate_unit if rate else None,
            )
        )
    priced = [item for item in items if item.unit_rate is not None and item.quantity.value is not None]
    total = round(sum((item.unit_rate or 0) * (item.quantity.value or 0) for item in priced), 2) if priced else None
    currency = None
    note = (
        "Unit rates printed on the drawing were extended."
        if priced
        else "No unit rates were printed on the drawing, so no price total was calculated."
    )
    return items, EstimateSummary(currency=currency, total=total, note=note)


def _legend_codes(symbols: list[Any]) -> list[dict[str, Any]]:
    codes: list[dict[str, Any]] = []
    seen: set[str] = set()
    for symbol in symbols:
        code = str(getattr(symbol, "symbol", None) or "").strip()
        if not code or not _SYMBOL_CODE.match(code) or code in seen:
            continue
        description = str(getattr(symbol, "description", None) or code)
        category = getattr(symbol, "category", None) or "electrical"
        # Day 18 gap: layout legend codes skipped the note/keynote gate used by vision coerce.
        if not _is_physical_component_candidate(description, code, category):
            continue
        seen.add(code)
        codes.append(
            {
                "symbol": code,
                "description": description,
                "category": category,
                "component_type": getattr(symbol, "component_type", None),
            }
        )
    return codes


def _legend_codes_from_text(text: str) -> list[dict[str, Any]]:
    codes: list[dict[str, Any]] = []
    seen: set[str] = set()
    for line in (text or "").splitlines():
        match = _LEGEND_ROW.match(line.strip())
        if match is None:
            continue
        code = match.group(1)
        description = match.group(2).strip()
        if code in seen or description.casefold() in {"legend", "symbol", "description"}:
            continue
        if not _plausible_legend_row(code, description):
            continue
        seen.add(code)
        category = "switches" if "switch" in description.casefold() else "power" if "receptacle" in description.casefold() else "electrical"
        codes.append(
            {
                "symbol": code,
                "description": description,
                "category": category,
                "component_type": description,
            }
        )
    return codes


def _plausible_legend_row(code: str, description: str) -> bool:
    """A printed legend row names an electrical device; titles and prose lines do not."""
    if code in _NOT_SYMBOL_CODES:
        return False
    if _TITLE_LIKE_DESCRIPTION.search(description):
        return False
    return is_electrical_legend_entry(description)


def _merge_legend_codes(preferred: list[dict[str, Any]], extra: list[dict[str, Any]]) -> list[dict[str, Any]]:
    merged: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in preferred + extra:
        code = str(item.get("symbol") or "")
        if not code or code in seen:
            continue
        seen.add(code)
        merged.append(item)
    return merged


def _sheet_number(text: str) -> str | None:
    match = _SHEET.search(text or "")
    return match.group(1).upper() if match else None


def _read_schedules(takeoff: DrawingTakeoff, text: str, page_number: int, sheet: str | None) -> None:
    board_name = None
    board_kind = "panelboard"
    for match in _BOARD.finditer(text or ""):
        kind_word = match.group(1).upper()
        candidate = match.group(2).upper()
        if candidate in {"SCHEDULE", "SCHEDULES", "BOARD", "NAME", "NO"}:
            continue
        board_name = candidate
        if "SWITCH" in kind_word:
            board_kind = "switchboard"
        elif "DISTRIBUTION" in kind_word:
            board_kind = "distribution_board"
        else:
            board_kind = "panelboard"
        break
    circuits: list[Circuit] = []
    for line in (text or "").splitlines():
        match = _CIRCUIT_LINE.search(line)
        if match is None:
            continue
        number = match.group(1).upper()
        rest = match.group(2) or ""
        breaker_match = _BREAKER.search(rest)
        wire_match = _CIRCUIT_WIRE.search(rest)
        breaker = f"{breaker_match.group(1)}A" if breaker_match else None
        wire = re.sub(r"\s+", " ", wire_match.group(1)).upper() if wire_match else None
        description = rest
        if breaker_match:
            description = description.replace(breaker_match.group(0), " ")
        if wire_match:
            description = description.replace(wire_match.group(0), " ")
        description = re.sub(r"\s+", " ", description).strip(" -") or None
        if description and description.lower() in {"no", "number"}:
            description = None
        circuits.append(
            Circuit(
                circuit_id="",
                circuit_number=number,
                board_name=board_name,
                description=description,
                breaker=breaker,
                wire=wire,
                page=page_number,
                sheet_number=sheet,
            )
        )
    if board_name or circuits:
        if board_name is None and circuits:
            board_name = "UNNAMED"
            board_kind = "panelboard"
        takeoff.boards.append(
            Board(
                board_id="",
                name=board_name or "UNNAMED",
                kind=board_kind,
                page=page_number,
                sheet_number=sheet,
                circuit_numbers=[item.circuit_number for item in circuits],
            )
        )
        takeoff.circuits.extend(circuits)


def _read_stated_wires(takeoff: DrawingTakeoff, text: str, page_number: int, sheet: str | None) -> None:
    for line in (text or "").splitlines():
        length_match = _LENGTH.search(line)
        # Skip amp/circuit contexts that are not length callouts.
        if length_match is not None and _FALSE_LENGTH_CONTEXT.search(line):
            # Allow "40 FT #12 AWG" but reject "20A ..." without an FT token near a wire callout.
            if not re.search(r"\b(ft|feet|lf|m)\b", line, re.IGNORECASE):
                length_match = None
            elif re.search(r"\b\d+(?:\.\d+)?\s*A\b", line, re.IGNORECASE) and not re.search(
                r"\b\d+(?:\.\d+)?\s*(ft|feet|lf)\b", line, re.IGNORECASE
            ):
                length_match = None
        awg = _AWG.search(line)
        conduit = _CONDUIT.search(line)
        if length_match is None and awg is None and conduit is None:
            continue
        if length_match is None and conduit is None and awg is None:
            continue
        unit = None
        value = None
        if length_match is not None:
            value = float(length_match.group(1))
            unit = _LENGTH_UNITS.get(re.sub(r"\s+", " ", length_match.group(2).lower()), "ft")
            # Gauge numbers are not lengths (e.g. "#12" misread).
            if value is not None and value <= 0:
                value = None
                unit = None
        if awg is not None:
            size = re.sub(r"\s+", " ", awg.group(1).upper())
            name = f"{size} wire"
            wire_type = "wire"
        elif conduit is not None:
            size = re.sub(r"\s+", "", conduit.group(1))
            material = conduit.group(2).upper()
            name = f"{size} {material}"
            wire_type = material
            size = f"{size} in"
        else:
            continue
        if value is None and awg is None and conduit is None:
            continue
        length = (
            Quantity(value=value, unit=unit, method="extracted", detail="Length is printed on the sheet.")
            if value is not None
            else Quantity(value=None, unit=unit, method="unknown", note="Wire or conduit is named, but no length is printed.")
        )
        specs: dict[str, Any] = {}
        if awg is not None:
            specs["size"] = re.sub(r"\s+", " ", awg.group(1).upper())
        elif conduit is not None:
            specs["size"] = size
        takeoff.cables.append(
            CableRun(
                cable_id="",
                name=name,
                category="wiring" if awg is not None else "conduit",
                type=wire_type,
                specifications=specs,
                length=length,
                source=SourceRef(page=page_number, sheet_number=sheet, reference="Printed wire or conduit callout"),
                confidence=0.8 if value is not None else 0.55,
            )
        )


def _read_scaled_segments(
    takeoff: DrawingTakeoff,
    page: fitz.Page,
    words: list[tuple],
    text: str,
    page_number: int,
    sheet: str | None,
) -> None:
    scale = _parse_scale(text)
    if scale is None:
        return
    unit, units_per_point = scale
    labels = []
    for word in words:
        token = str(word[4])
        if token.upper() in {
            "EMT",
            "PVC",
            "RMC",
            "IMC",
            "ENT",
            "THHN",
            "THWN",
            "XHHW",
            "CABLE",
            "CONDUIT",
            "HOMERUN",
            "FEEDER",
        }:
            labels.append(word)
    if not labels:
        return
    lines = _page_lines(page)
    used: set[tuple[float, float, float, float]] = set()
    width = page.rect.width or 1
    height = page.rect.height or 1
    for label in labels:
        label_x = (float(label[0]) + float(label[2])) / 2
        label_y = (float(label[1]) + float(label[3])) / 2
        seed = None
        best_distance = _ROUTE_SEED_DISTANCE
        for line in lines:
            if line[0] in used:
                continue
            distance = _distance_to_segment(label_x, label_y, line[1], line[2], line[3], line[4])
            if distance <= best_distance:
                seed = line
                best_distance = distance
        if seed is None:
            continue
        chain = _chain_connected_lines(
            seed,
            lines,
            used,
            origin=(label_x, label_y),
            max_radius=_ROUTE_REGION_RADIUS,
            max_segments=_ROUTE_MAX_SEGMENTS,
        )
        if not chain:
            continue
        total_points = sum(item[5] for item in chain)
        measured = round(total_points * units_per_point, 2)
        material = str(label[4]).upper()
        route = _route_from_chain(chain, page_number, width, height, rotation_matrix=page.rotation_matrix)
        takeoff.cables.append(
            CableRun(
                cable_id="",
                name=f"{material} run",
                category="conduit" if material in {"EMT", "PVC", "RMC", "IMC", "ENT"} else "wiring",
                type=material,
                specifications={"segments": len(chain)},
                length=Quantity(
                    value=measured,
                    unit=unit,
                    method="calculated",
                    detail=(
                        f"Measured from {len(chain)} connected segment(s) using the printed scale "
                        f"({_scale_label(text)})."
                    ),
                ),
                route=route,
                source=SourceRef(page=page_number, sheet_number=sheet, reference="Scaled conduit route"),
                confidence=0.74 if len(chain) > 2 else (0.72 if len(chain) > 1 else 0.7),
            )
        )


def _read_unit_rates(takeoff: DrawingTakeoff, text: str, page_number: int, sheet: str | None) -> None:
    for line in (text or "").splitlines():
        cleaned = re.sub(r"\s+", " ", line).strip()
        if not cleaned or "@" not in cleaned and "rate" not in cleaned.casefold() and "/" not in cleaned:
            # Still allow "Item 12.50 /pcs" without @ via the regex.
            if not re.search(r"\d+(?:\.\d+)?\s*/\s*(pcs|ea|ft|lf|m)\b", cleaned, re.IGNORECASE):
                continue
        match = _UNIT_RATE.search(cleaned)
        if match is None:
            continue
        label = re.sub(r"\s+", " ", match.group("label")).strip(" :-")
        if len(label) < 2:
            continue
        if label.casefold() in {"ckt", "circuit", "panel", "sheet", "scale", "page"}:
            continue
        rate_unit = match.group("rate_unit") or match.group("rate_unit2") or match.group("qty_unit")
        if rate_unit:
            rate_unit = rate_unit.lower()
            if rate_unit in _COUNT_UNITS:
                rate_unit = "pcs"
            else:
                rate_unit = _LENGTH_UNITS.get(rate_unit, rate_unit)
        takeoff.unit_rates.append(
            UnitRate(
                label=label,
                rate=float(match.group("rate")),
                rate_unit=rate_unit,
                page=page_number,
                sheet_number=sheet,
            )
        )


def _count_symbols(
    takeoff: DrawingTakeoff,
    page: fitz.Page,
    words: list[tuple],
    codes: list[dict[str, Any]],
    page_number: int,
    sheet: str | None,
) -> set[str]:
    """Count printed labels. Returns symbol codes that already have placements."""
    counted: set[str] = set()
    if not codes:
        return counted
    width = page.rect.width or 1
    height = page.rect.height or 1
    grouped: dict[str, list[Placement]] = {item["symbol"]: [] for item in codes}
    for x0, y0, x1, y1, token in printed_tag_words(page, words):
        if token not in grouped:
            continue
        grouped[token].append(
            Placement(
                page=page_number,
                sheet_number=sheet,
                coordinates=Coordinates(x=round((x0 + x1) / 2 / width, 4), y=round((y0 + y1) / 2 / height, 4)),
                bounding_box=display_rect_to_normalized(page, fitz.Rect(x0, y0, x1, y1)),
                position_confidence=0.9,
                evidence="printed_label",
            )
        )
    for code in codes:
        placements = grouped[code["symbol"]]
        if not placements:
            continue
        raw_name = str(code["description"])
        clean_name, legend_note = clean_legend_description(raw_name)
        name = clean_name or raw_name
        category = str(code["category"])
        symbol = str(code["symbol"])
        # Defense in depth: never promote note/instruction text to installed devices.
        if not _is_physical_component_candidate(name, symbol, category):
            continue
        counted.add(symbol)
        specs = {"legend_notes": legend_note} if legend_note else {}
        takeoff.components.append(
            Component(
                component_id="",
                name=name,
                category=category,
                type=code["component_type"],
                symbol=symbol,
                specifications=specs,
                quantity=Quantity(
                    value=float(len(placements)),
                    unit="pcs",
                    method="extracted",
                    detail="Counted from printed symbol labels on the plan.",
                ),
                placement=placements,
                source=SourceRef(page=page_number, sheet_number=sheet, reference="Symbol count"),
                confidence=0.86,
            )
        )
    return counted


def _count_symbols_visual(
    takeoff: DrawingTakeoff,
    page: fitz.Page,
    legend_symbols: list[Any],
    codes: list[dict[str, Any]],
    page_number: int,
    sheet: str | None,
    *,
    already_counted: set[str],
) -> None:
    """Count glyph crops for legend symbols that have no printed/OCR label on this page."""
    if not settings.visual_symbol_count_enabled:
        return
    code_by_symbol = {str(item["symbol"]): item for item in codes}
    width = page.rect.width or 1
    height = page.rect.height or 1
    seen_images: set[str] = set()
    started = time.perf_counter()
    budget = max(5.0, float(settings.visual_symbol_max_seconds_per_page))
    max_templates = max(1, int(settings.visual_symbol_max_templates))
    templates_used = 0
    for symbol in legend_symbols:
        if templates_used >= max_templates:
            takeoff.notes.append(
                f"Page {page_number}: visual glyph matching stopped after {max_templates} legend crop(s)."
            )
            break
        if time.perf_counter() - started >= budget:
            takeoff.notes.append(
                f"Page {page_number}: visual glyph matching stopped after {budget:.0f}s budget."
            )
            break
        code = str(getattr(symbol, "symbol", None) or "").strip()
        description = str(getattr(symbol, "description", None) or code)
        if not code or code in already_counted:
            continue
        if not _visual_symbol_candidate(code, description):
            continue
        image_key = getattr(symbol, "image_path", None) or getattr(symbol, "svg_path", None)
        if not image_key:
            continue
        path = absolute_image_path(str(image_key))
        if path is None or str(path) in seen_images:
            continue
        seen_images.add(str(path))
        templates_used += 1
        try:
            hits = count_symbol_on_page(
                page,
                path,
                dpi=settings.visual_symbol_count_dpi,
                max_distance=settings.visual_symbol_max_distance,
            )
        except Exception:
            continue
        if not hits:
            continue
        meta = code_by_symbol.get(code) or {
            "symbol": code,
            "description": description,
            "category": getattr(symbol, "category", None) or "electrical",
            "component_type": getattr(symbol, "component_type", None),
        }
        placements = [
            Placement(
                page=page_number,
                sheet_number=sheet,
                coordinates=Coordinates(x=round(hit.x / width, 4), y=round(hit.y / height, 4)),
                bounding_box=_hit_box(page, hit),
                position_confidence=max(0.55, 0.9 - (hit.distance * 0.03)),
                evidence="legend_glyph_match",
            )
            for hit in hits
        ]
        raw_name = str(meta["description"])
        clean_name, legend_note = clean_legend_description(raw_name)
        name = clean_name or raw_name
        category = str(meta["category"])
        if not _is_physical_component_candidate(name, code, category):
            continue
        specs = {"legend_notes": legend_note} if legend_note else {}
        takeoff.components.append(
            Component(
                component_id="",
                name=name,
                category=category,
                type=meta.get("component_type"),
                symbol=code,
                specifications=specs,
                quantity=Quantity(
                    value=float(len(placements)),
                    unit="pcs",
                    method="extracted",
                    detail="Counted from legend glyph matches on the plan (no printed label).",
                ),
                placement=placements,
                source=SourceRef(page=page_number, sheet_number=sheet, reference="Visual symbol count"),
                confidence=0.78,
            )
        )
        already_counted.add(code)
        takeoff.notes.append(
            f"Page {page_number}: counted {len(placements)} '{code}' mark(s) by legend glyph match."
        )


def _hit_box(page: fitz.Page, hit: Any) -> BoundingBox | None:
    width = float(getattr(hit, "width", 0.0) or 0.0)
    height = float(getattr(hit, "height", 0.0) or 0.0)
    if width <= 0 or height <= 0:
        return None
    return display_rect_to_normalized(
        page,
        fitz.Rect(hit.x - width / 2, hit.y - height / 2, hit.x + width / 2, hit.y + height / 2),
    )


def _visual_symbol_candidate(code: str, description: str) -> bool:
    """Accept real legend marks (S, R, WS1). Reject prose tokens from notes pages."""
    token = (code or "").strip().upper()
    if not token or not _SYMBOL_CODE.match(token):
        return False
    if token in _NOT_SYMBOL_CODES:
        return False
    text = f"{token} {description}".casefold()
    # Always keep receptacle / duplex / floor receptacle glyphs for visual matching.
    if any(
        hint in text
        for hint in (
            "receptacle",
            "duplex",
            "gfci",
            "gfi",
            "floor receptacle",
            "floor outlet",
            "convenience outlet",
        )
    ):
        return True
    # Codes with digits (L1, S3, DS1) are usually real marks.
    if any(ch.isdigit() for ch in token):
        return True
    # Short alpha codes (S, R, GF, DS) need an electrical device description —
    # never treat bare English fragments as glyphs to slide across the plan.
    return is_electrical_legend_entry(description, None)


def _parse_scale(text: str) -> tuple[str, float] | None:
    """Return (unit, real units per PDF point)."""
    architectural = _ARCH_SCALE.search(text or "")
    if architectural:
        numerator = int(architectural.group(1))
        denominator = int(architectural.group(2))
        feet = int(architectural.group(3))
        inches = int(architectural.group(4) or 0)
        if denominator <= 0 or numerator <= 0:
            return None
        paper_inches_per_foot = numerator / denominator
        real_feet = feet + inches / 12
        if paper_inches_per_foot <= 0 or real_feet <= 0:
            return None
        # 72 points = 1 paper inch. feet per point = (real feet / paper inches) / 72.
        return "ft", (real_feet / paper_inches_per_foot) / 72
    ratio = _RATIO_SCALE.search(text or "")
    if ratio:
        factor = int(ratio.group(1))
        if factor <= 0:
            return None
        # 1 point = 1/72 inch = 25.4/72 mm. Real metres = paper mm * factor / 1000.
        metres_per_point = ((25.4 / 72) * factor) / 1000
        return "m", metres_per_point
    return None


def _scale_label(text: str) -> str:
    architectural = _ARCH_SCALE.search(text or "")
    if architectural:
        return f"{architectural.group(1)}/{architectural.group(2)} in = {architectural.group(3)} ft"
    ratio = _RATIO_SCALE.search(text or "")
    if ratio:
        return f"1:{ratio.group(1)}"
    return "printed scale"


def _page_lines(page: fitz.Page) -> list[tuple[tuple[float, float, float, float], float, float, float, float, float]]:
    """Collect drawable run candidates: straight lines and curve chords."""
    lines = []
    max_length = page.rect.width * 0.85
    for drawing in page.get_drawings():
        for item in drawing.get("items") or []:
            if not item:
                continue
            segments: list[tuple[Any, Any]] = []
            if item[0] == "l" and len(item) >= 3:
                segments.append((item[1], item[2]))
            elif item[0] == "c" and len(item) >= 4:
                # Approximate a cubic as a chord from the first control/start to the end point.
                segments.append((item[1], item[3]))
            for start, end in segments:
                try:
                    x0, y0 = float(start.x), float(start.y)
                    x1, y1 = float(end.x), float(end.y)
                except Exception:
                    continue
                length_points = ((x1 - x0) ** 2 + (y1 - y0) ** 2) ** 0.5
                if length_points < _ROUTE_MIN_SEGMENT or length_points > max_length:
                    continue
                key = (round(x0, 1), round(y0, 1), round(x1, 1), round(y1, 1))
                lines.append((key, x0, y0, x1, y1, length_points))
    return lines


def _chain_connected_lines(
    seed: tuple[tuple[float, float, float, float], float, float, float, float, float],
    lines: list[tuple[tuple[float, float, float, float], float, float, float, float, float]],
    used: set[tuple[float, float, float, float]],
    *,
    origin: tuple[float, float],
    max_radius: float = _ROUTE_REGION_RADIUS,
    max_segments: int = _ROUTE_MAX_SEGMENTS,
) -> list[tuple[tuple[float, float, float, float], float, float, float, float, float]]:
    """Grow a local connected route graph (L-shapes, T-branches) around the label."""
    chain = [seed]
    used.add(seed[0])
    endpoints = {(seed[1], seed[2]), (seed[3], seed[4])}
    changed = True
    while changed and len(chain) < max_segments:
        changed = False
        for line in lines:
            if line[0] in used:
                continue
            mid_x = (line[1] + line[3]) / 2
            mid_y = (line[2] + line[4]) / 2
            if ((mid_x - origin[0]) ** 2 + (mid_y - origin[1]) ** 2) ** 0.5 > max_radius:
                continue
            points = ((line[1], line[2]), (line[3], line[4]))
            if any(_points_near(point, endpoint) for point in points for endpoint in endpoints):
                chain.append(line)
                used.add(line[0])
                endpoints.update(points)
                changed = True
    return chain


def _points_near(a: tuple[float, float], b: tuple[float, float], limit: float = _ENDPOINT_JOIN) -> bool:
    return ((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2) ** 0.5 <= limit


def _route_from_chain(
    chain: list[tuple[tuple[float, float, float, float], float, float, float, float, float]],
    page_number: int,
    width: float,
    height: float,
    *,
    rotation_matrix: fitz.Matrix | None = None,
) -> list[RoutePoint]:
    """``width``/``height`` are display size; segment points are PDF space until rotated."""
    points: list[RoutePoint] = []
    seen: set[tuple[float, float]] = set()
    for line in chain:
        for x, y in ((line[1], line[2]), (line[3], line[4])):
            if rotation_matrix is not None:
                shown = fitz.Point(x, y) * rotation_matrix
                x, y = shown.x, shown.y
            key = (round(x / width, 4), round(y / height, 4))
            if key in seen:
                continue
            seen.add(key)
            points.append(
                RoutePoint(
                    page=page_number,
                    x=key[0],
                    y=key[1],
                    coordinate_system="normalized_page",
                )
            )
    return points


def _collapse_components(components: list[Component]) -> list[Component]:
    grouped: dict[str, Component] = {}
    order: list[str] = []
    for component in components:
        key = (component.symbol or component.name).casefold()
        if key not in grouped:
            grouped[key] = component
            order.append(key)
            continue
        current = grouped[key]
        quantity = float(current.quantity.value or 0) + float(component.quantity.value or 0)
        placements = list(current.placement) + list(component.placement)
        grouped[key] = current.model_copy(
            update={
                "quantity": Quantity(
                    value=quantity,
                    unit=current.quantity.unit or "pcs",
                    method="extracted",
                    detail="Counted from printed symbol labels on the plan.",
                ),
                "placement": placements,
            }
        )
    return [grouped[key] for key in order]


def _collapse_cables(cables: list[CableRun]) -> list[CableRun]:
    grouped: dict[tuple[str, str, str], CableRun] = {}
    order: list[tuple[str, str, str]] = []
    for cable in cables:
        size = str((cable.specifications or {}).get("size") or "")
        key = (cable.name.casefold(), (cable.type or "").casefold(), size.casefold())
        if key not in grouped:
            grouped[key] = cable
            order.append(key)
            continue
        current = grouped[key]
        if current.length.method == "unknown" and cable.length.method != "unknown":
            grouped[key] = cable
            continue
        if (
            cable.length.method == "calculated"
            and current.length.method == "calculated"
            and cable.length.value is not None
            and current.length.value is not None
        ):
            grouped[key] = current.model_copy(
                update={
                    "length": Quantity(
                        value=round(current.length.value + cable.length.value, 2),
                        unit=current.length.unit or cable.length.unit,
                        method="calculated",
                        detail="Connected route lengths on the same sheet were added.",
                    ),
                    "route": list(current.route) + list(cable.route),
                    "specifications": {
                        **current.specifications,
                        "segments": int(current.specifications.get("segments") or 1)
                        + int(cable.specifications.get("segments") or 1),
                    },
                }
            )
    return [grouped[key] for key in order]


def _add_wires_from_circuits(takeoff: DrawingTakeoff) -> None:
    for circuit in takeoff.circuits:
        if not circuit.wire:
            continue
        size = re.sub(r"\s+", " ", circuit.wire).upper()
        existing = any(
            str((cable.specifications or {}).get("size") or "").casefold() == size.casefold()
            for cable in takeoff.cables
        )
        if existing:
            continue
        takeoff.cables.append(
            CableRun(
                cable_id="",
                name=f"{size} wire",
                category="wiring",
                type="wire",
                specifications={"size": size},
                length=Quantity(
                    value=None,
                    unit="ft",
                    method="unknown",
                    note="Wire size is listed on the panel schedule, but no length is printed.",
                ),
                associated_circuit=circuit.circuit_number,
                associated_panel=circuit.board_name,
                source=SourceRef(
                    page=circuit.page,
                    sheet_number=circuit.sheet_number,
                    reference="Panel schedule wire size",
                ),
                confidence=0.6,
            )
        )


def _match_unit_rate(
    rates: list[UnitRate],
    *labels: str | None,
    preferred_units: set[str] | None = None,
) -> UnitRate | None:
    candidates = [str(label).strip() for label in labels if label and str(label).strip()]
    if not candidates or not rates:
        return None
    best: UnitRate | None = None
    best_score = 0
    for rate in rates:
        rate_label = rate.label.casefold()
        rate_tokens = set(re.findall(r"[a-z0-9#]+", rate_label))
        for label in candidates:
            folded = label.casefold()
            label_tokens = {token for token in re.findall(r"[a-z0-9#]+", folded) if len(token) > 1}
            score = 0
            if folded == rate_label:
                score = 4
            elif len(folded) >= 3 and (folded in rate_label or rate_label in folded):
                score = 3
            elif label_tokens and rate_tokens and label_tokens & rate_tokens:
                # Require a shared whole token, not a single letter inside another word.
                score = 2
            if score == 0:
                continue
            if preferred_units and rate.rate_unit:
                if rate.rate_unit in preferred_units or (
                    preferred_units & _COUNT_UNITS and rate.rate_unit in _COUNT_UNITS
                ):
                    score += 1
                elif preferred_units and rate.rate_unit not in preferred_units:
                    # Refuse clear unit mismatches such as /ft on a piece count.
                    continue
            if score > best_score:
                best = rate
                best_score = score
    return best


def _distance_to_segment(px: float, py: float, x1: float, y1: float, x2: float, y2: float) -> float:
    dx = x2 - x1
    dy = y2 - y1
    length_sq = dx * dx + dy * dy
    if length_sq == 0:
        return ((px - x1) ** 2 + (py - y1) ** 2) ** 0.5
    ratio = max(0.0, min(1.0, ((px - x1) * dx + (py - y1) * dy) / length_sq))
    nearest_x = x1 + ratio * dx
    nearest_y = y1 + ratio * dy
    return ((px - nearest_x) ** 2 + (py - nearest_y) ** 2) ** 0.5


def _match_component(components: list[Component], found: Component) -> Component | None:
    from app.services.normalize import components_same_identity

    symbol = (found.symbol or "").casefold()
    for component in components:
        if symbol and (component.symbol or "").casefold() == symbol:
            return component
        if component.name.casefold() == found.name.casefold():
            return component
        if components_same_identity(component, found):
            return component
    return None


def _match_cable(cables: list[CableRun], found: CableRun) -> CableRun | None:
    found_size = str((found.specifications or {}).get("size") or "").casefold()
    for cable in cables:
        size = str((cable.specifications or {}).get("size") or "").casefold()
        same_name = cable.name.casefold() == found.name.casefold() or (cable.type or "").casefold() == (found.type or "").casefold()
        if same_name and (not found_size or not size or found_size == size):
            return cable
    return None


def _reidentify(
    components: list[Component],
    cables: list[CableRun],
) -> tuple[list[Component], list[CableRun]]:
    components = [
        component.model_copy(update={"component_id": f"comp_{index:03d}"})
        for index, component in enumerate(components, start=1)
    ]
    cables = [
        cable.model_copy(update={"cable_id": f"cable_{index:03d}"})
        for index, cable in enumerate(cables, start=1)
    ]
    return components, cables


def schedules_from_model(raw: dict[str, Any]) -> tuple[list[Board], list[Circuit]]:
    """Keep boards and circuits the vision model listed on pages it actually saw."""
    boards: list[Board] = []
    circuits: list[Circuit] = []
    for item in raw.get("boards") or []:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        if not name:
            continue
        numbers = [str(number).strip() for number in item.get("circuit_numbers") or [] if str(number).strip()]
        page = item.get("page")
        try:
            page_number = int(page) if page is not None else None
        except (TypeError, ValueError):
            page_number = None
        boards.append(
            Board(
                board_id="",
                name=name.upper(),
                kind=str(item.get("kind") or "panelboard"),
                page=page_number,
                sheet_number=str(item.get("sheet_number")).strip() if item.get("sheet_number") else None,
                circuit_numbers=numbers,
            )
        )
    for item in raw.get("circuits") or []:
        if not isinstance(item, dict):
            continue
        number = str(item.get("circuit_number") or item.get("number") or "").strip()
        if not number:
            continue
        page = item.get("page")
        try:
            page_number = int(page) if page is not None else None
        except (TypeError, ValueError):
            page_number = None
        circuits.append(
            Circuit(
                circuit_id="",
                circuit_number=number.upper(),
                board_name=str(item.get("board_name")).strip().upper() if item.get("board_name") else None,
                description=str(item.get("description")).strip() if item.get("description") else None,
                breaker=str(item.get("breaker")).strip() if item.get("breaker") else None,
                wire=str(item.get("wire")).strip().upper() if item.get("wire") else None,
                page=page_number,
                sheet_number=str(item.get("sheet_number")).strip() if item.get("sheet_number") else None,
            )
        )
    return boards, circuits


def assign_board_and_circuit_ids(boards: list[Board], circuits: list[Circuit]) -> tuple[list[Board], list[Circuit]]:
    unique_boards: list[Board] = []
    seen: set[tuple[str, int | None]] = set()
    for board in boards:
        key = (board.name.casefold(), board.page)
        if key in seen:
            continue
        seen.add(key)
        unique_boards.append(board.model_copy(update={"board_id": f"board_{len(unique_boards) + 1:03d}"}))
    unique_circuits: list[Circuit] = []
    seen_circuits: set[tuple[str, str, int | None]] = set()
    for circuit in circuits:
        key = (circuit.circuit_number.casefold(), (circuit.board_name or "").casefold(), circuit.page)
        if key in seen_circuits:
            continue
        seen_circuits.add(key)
        unique_circuits.append(circuit.model_copy(update={"circuit_id": f"circuit_{len(unique_circuits) + 1:03d}"}))
    return unique_boards, unique_circuits
