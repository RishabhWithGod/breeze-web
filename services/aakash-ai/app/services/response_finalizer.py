"""Final consistency stage for an extraction response.

Runs after every merge (pipeline end, same-PDF refinement) so the returned JSON
has one meaning regardless of which steps touched it:

* installed components are only items evidenced on plan/diagram pages; rows that
  exist only on legend/schedule/notes pages become ``schedule_records`` and are
  used to enrich matching installed components instead of being counted;
* source and placement sheet numbers follow the page they point at;
* the component confidence floor is applied once, to the final list;
* component IDs are unique and sequential;
* summary and bill of quantities are rebuilt from the final installed list.
"""

from __future__ import annotations

from collections import Counter, defaultdict
from dataclasses import dataclass, field
from typing import Any, Iterable

from app.schemas.extraction import Component, ExtractionResponse, Placement, SourceRef
from app.services.normalize import dedupe_components, summarize
from app.services.page_classifier import is_reference_page_type
from app.services.takeoff_reader import UnitRate, build_bill_of_quantities


@dataclass
class FinalizeStats:
    schedule_records: int = 0
    duplicates_merged: int = 0
    enriched: int = 0
    sources_corrected: int = 0
    confidence_calibrated: int = 0
    dropped_low_confidence: int = 0
    flagged_low_confidence: int = 0
    duplicate_ids_fixed: int = 0
    notes: list[str] = field(default_factory=list)


# Placement evidence that corroborates a real plan mark (not a free vision guess).
_STRONG_PLACEMENT_EVIDENCE = frozenset(
    {
        "printed_label",
        "legend_glyph_match",
        "snapped_to_printed_label",
        "vision_near_printed_label",
        "vision_tile_detection",
        "vision_ink_verified",
    }
)
_WEAK_PLACEMENT_EVIDENCE = frozenset({"vision_unverified"})


def evidence_confidence(component: Component) -> float:
    """Derive an evidence-based confidence in ``[0.45, 0.95]`` from fields already on the component.

    Uses symbol/name presence, quantity method, quantity/placement validation, and
    placement evidence — not PDF-specific heuristics.
    """
    score = 0.55
    name = (component.name or "").strip()
    if len(name) >= 4:
        score += 0.03
    if (component.symbol or "").strip():
        score += 0.05

    method = (component.quantity.method if component.quantity else None) or "unknown"
    if method == "extracted":
        score += 0.08
    elif method == "calculated":
        score += 0.05
    elif method == "unknown":
        score -= 0.05

    validation = str((component.specifications or {}).get("quantity_validation") or "").casefold()
    if validation == "matched":
        score += 0.08
    elif validation == "resolved_from_placements":
        score += 0.05
    elif validation == "mismatch":
        score -= 0.12
    elif validation == "rejected_unreliable_match":
        score -= 0.25

    positioned = [
        placement
        for placement in component.placement or []
        if placement.coordinates is not None or placement.bounding_box is not None
    ]
    if positioned:
        strong = sum(1 for placement in positioned if (placement.evidence or "") in _STRONG_PLACEMENT_EVIDENCE)
        # Missing evidence is neutral; only explicit unverified marks count as weak.
        weak = sum(1 for placement in positioned if (placement.evidence or "") in _WEAK_PLACEMENT_EVIDENCE)
        score += 0.12 * (strong / len(positioned))
        score -= 0.08 * (weak / len(positioned))
        position_scores = [
            float(placement.position_confidence)
            for placement in positioned
            if placement.position_confidence is not None
        ]
        if position_scores:
            score += 0.08 * (sum(position_scores) / len(position_scores) - 0.5)
        else:
            score += 0.04  # coordinates present but unscored — better than no location
    else:
        # Installed rows without coordinates are weaker than plan-located devices.
        score -= 0.10

    return max(0.45, min(0.95, round(score, 3)))


def _actively_weak_evidence(component: Component) -> bool:
    """True when available fields show the stated score is not well supported.

    Quantity/placement mismatch alone is not enough — incomplete localization is
    common and already tracked in specifications. Demote only for explicit weak
    vision evidence or an existing ``needs_review`` flag.
    """
    if component.review_status == "needs_review":
        return True
    positioned = [
        placement
        for placement in component.placement or []
        if placement.coordinates is not None or placement.bounding_box is not None
    ]
    if not positioned:
        return False
    weak = sum(1 for placement in positioned if (placement.evidence or "") in _WEAK_PLACEMENT_EVIDENCE)
    return weak >= max(1, (len(positioned) + 1) // 2)


def calibrate_component_confidence(component: Component, *, min_confidence: float = 0.8) -> Component:
    """Align stated confidence with evidence so strong detections are not under-scored.

    Idempotent: running twice yields the same confidence. Rules:

    - Missing confidence is filled only when evidence clears the floor (weak unrated
      rows stay ``None`` / kept, matching historical floor behavior).
    - Low stated scores adopt the higher evidence score (rescues visual glyph counts).
    - High stated scores adopt the evidence score only when evidence is actively weak.
    - Otherwise the stated score is left alone so solid detections without coordinates
      are not rejected.
    """
    derived = evidence_confidence(component)
    stated = component.confidence
    if stated is None:
        if derived >= min_confidence:
            return component.model_copy(update={"confidence": derived})
        return component

    stated_f = float(stated)
    if derived >= stated_f + 0.02:
        calibrated = derived
    elif _actively_weak_evidence(component) and stated_f >= derived + 0.02:
        calibrated = derived
    else:
        return component
    calibrated = round(max(0.0, min(1.0, calibrated)), 3)
    if calibrated == stated_f:
        return component
    return component.model_copy(update={"confidence": calibrated})


def apply_confidence_floor(
    components: list[Component],
    min_confidence: float,
    action: str,
    *,
    calibrate: bool = True,
) -> tuple[list[Component], int, int, int]:
    """Calibrate then drop (or flag ``needs_review``) components below the floor.

    Unrated components (``confidence is None`` after calibration) were never judged
    weak, so they are kept; they are still never stamped on the annotated PDF.
    """
    kept: list[Component] = []
    dropped = 0
    flagged = 0
    calibrated = 0
    for component in components:
        before = component.confidence
        if calibrate:
            component = calibrate_component_confidence(component, min_confidence=min_confidence)
            if component.confidence != before:
                calibrated += 1
        confidence = component.confidence
        if confidence is None or float(confidence) >= min_confidence:
            kept.append(component)
            continue
        if action == "flag":
            kept.append(component.model_copy(update={"review_status": "needs_review"}))
            flagged += 1
            continue
        dropped += 1
    return kept, dropped, flagged, calibrated


def page_types_from_response(response: ExtractionResponse) -> dict[int, str]:
    return {
        item.page: item.page_type
        for item in response.processing_metadata.page_classifications
        if item.page_type
    }


def page_sheet_map(response: ExtractionResponse) -> dict[int, str]:
    """Majority sheet number seen for each page across everything that cites the page."""
    votes: dict[int, Counter[str]] = defaultdict(Counter)

    def vote(page: int | None, sheet: str | None) -> None:
        text = (sheet or "").strip().upper()
        if page is not None and text:
            votes[int(page)][text] += 1

    for component in list(response.components) + list(response.schedule_records):
        for placement in component.placement:
            vote(placement.page, placement.sheet_number)
        for ref in [component.source, *component.sources]:
            vote(ref.page, ref.sheet_number)
    for board in response.boards:
        vote(board.page, board.sheet_number)
    for circuit in response.circuits:
        vote(circuit.page, circuit.sheet_number)
    for symbol in response.legend_symbols:
        vote(symbol.page, symbol.sheet_number)
    for cable in response.cables_and_wires:
        vote(cable.source.page, cable.source.sheet_number)

    sheets: dict[int, str] = {}
    claimed: dict[str, int] = {}
    # Strongest pages claim their sheet first; one sheet number belongs to one page.
    ranked = sorted(
        ((page, counter.most_common()) for page, counter in votes.items()),
        key=lambda item: -item[1][0][1],
    )
    for page, ordered in ranked:
        for sheet, _ in ordered:
            if sheet not in claimed:
                claimed[sheet] = page
                sheets[page] = sheet
                break
    return sheets


def component_pages(component: Component) -> set[int]:
    pages = {placement.page for placement in component.placement}
    pages.update(ref.page for ref in [component.source, *component.sources] if ref.page is not None)
    return pages


def is_installed_component(component: Component, page_types: dict[int, str]) -> bool:
    """True when the component is evidenced on at least one non-reference page.

    With no page information (or no page types) the component is kept as installed;
    only a positive reference-page-only signal moves it to schedule records.
    """
    pages = component_pages(component)
    if not pages or not page_types:
        return True
    return any(not is_reference_page_type(page_types.get(page)) for page in pages)


def finalize_response(
    response: ExtractionResponse,
    *,
    min_confidence: float,
    low_confidence_action: str,
    unit_rates: Iterable[UnitRate] | None = None,
) -> tuple[ExtractionResponse, FinalizeStats]:
    stats = FinalizeStats()
    stats.duplicate_ids_fixed = _duplicate_count(
        item.component_id for item in list(response.components) + list(response.schedule_records)
    )
    page_types = page_types_from_response(response)
    sheets = page_sheet_map(response)

    installed: list[Component] = []
    records: list[Component] = list(response.schedule_records)
    for component in response.components:
        if is_installed_component(component, page_types):
            installed.append(component)
        else:
            records.append(component)
            stats.schedule_records += 1

    before_dedupe = len(installed)
    installed, _ = dedupe_components(_borrow_symbols(installed))
    stats.duplicates_merged = before_dedupe - len(installed)
    installed, stats.enriched = _enrich_from_records(installed, records)
    installed, stats.sources_corrected = _align_sources(installed, page_types, sheets)
    records, _ = _align_sources(records, {}, sheets)

    # Calibrate installed rows from placement/qty evidence; leave schedule records
    # on stated scores (they often have no plan placements by design).
    installed, dropped, flagged, calibrated = apply_confidence_floor(
        installed, min_confidence, low_confidence_action, calibrate=True
    )
    records, _, _, _ = apply_confidence_floor(
        records, min_confidence, low_confidence_action, calibrate=False
    )
    stats.confidence_calibrated = calibrated
    stats.dropped_low_confidence = dropped
    stats.flagged_low_confidence = flagged

    installed = [
        item.model_copy(update={"component_id": f"comp_{index:03d}"})
        for index, item in enumerate(installed, start=1)
    ]
    records = [
        item.model_copy(update={"component_id": f"sched_{index:03d}"})
        for index, item in enumerate(records, start=1)
    ]

    rates = list(unit_rates or []) + _rates_from_bill(response)
    try:
        bill, estimate = build_bill_of_quantities(installed, response.cables_and_wires, rates)
    except Exception:
        bill, estimate = response.bill_of_quantities, response.estimate
    summary, summary_notes = summarize(installed, response.cables_and_wires, response.boards, response.circuits, bill)

    stats.notes = _notes(stats, min_confidence) + summary_notes
    assumptions = _unique(list(response.assumptions_and_limitations) + stats.notes)
    finalized = response.model_copy(
        update={
            "components": installed,
            "schedule_records": records,
            "bill_of_quantities": bill,
            "estimate": estimate,
            "electrical_summary": summary,
            "assumptions_and_limitations": assumptions,
        }
    )
    return finalized, stats


def _borrow_symbols(components: list[Component]) -> list[Component]:
    """Give an unsymbolled entry the symbol of an equivalent-name entry so dedupe sees one device."""
    from app.services.normalize import category_family, component_identity_token

    symbols: dict[tuple[str, str], str] = {}
    for component in components:
        if component.symbol:
            key = (
                component_identity_token(None, component.name) or component.name.strip().casefold(),
                category_family(component.category),
            )
            symbols.setdefault(key, component.symbol)
    updated: list[Component] = []
    for component in components:
        if component.symbol:
            updated.append(component)
            continue
        key = (
            component_identity_token(None, component.name) or component.name.strip().casefold(),
            category_family(component.category),
        )
        borrowed = symbols.get(key)
        updated.append(component.model_copy(update={"symbol": borrowed}) if borrowed else component)
    return updated


def _match_key(component: Component) -> list[str]:
    keys = []
    if component.symbol:
        keys.append(f"symbol:{component.symbol.strip().casefold()}")
    if component.type:
        keys.append(f"type:{component.type.strip().casefold()}")
    keys.append(f"name:{component.name.strip().casefold()}")
    return keys


def _enrich_from_records(installed: list[Component], records: list[Component]) -> tuple[list[Component], int]:
    """Copy schedule specifications onto matching installed components without overwriting them."""
    by_key: dict[str, Component] = {}
    for record in records:
        for key in _match_key(record):
            by_key.setdefault(key, record)
    enriched = 0
    result: list[Component] = []
    for component in installed:
        record = next((by_key[key] for key in _match_key(component) if key in by_key), None)
        if record is None:
            result.append(component)
            continue
        specs = dict(component.specifications)
        added = {key: value for key, value in record.specifications.items() if key not in specs and value not in (None, "")}
        update: dict[str, Any] = {}
        if added:
            specs.update(added)
            update["specifications"] = specs
        if not component.manufacturer and record.manufacturer:
            update["manufacturer"] = record.manufacturer
        if not component.model and record.model:
            update["model"] = record.model
        if update:
            enriched += 1
            sources = list(component.sources)
            if record.source.page is not None and record.source not in sources:
                sources.append(record.source)
            update["sources"] = sources
            component = component.model_copy(update=update)
        result.append(component)
    return result, enriched


def _align_sources(
    components: list[Component],
    page_types: dict[int, str],
    sheets: dict[int, str],
) -> tuple[list[Component], int]:
    corrected = 0
    result: list[Component] = []
    for component in components:
        source = component.source
        plan_pages = [
            placement.page
            for placement in component.placement
            if not is_reference_page_type(page_types.get(placement.page))
        ]
        if plan_pages and (source.page is None or is_reference_page_type(page_types.get(source.page))):
            source = SourceRef(page=plan_pages[0], sheet_number=None, reference=source.reference)
            corrected += 1
        if source.page is not None and sheets.get(source.page) and source.sheet_number != sheets[source.page]:
            source = source.model_copy(update={"sheet_number": sheets[source.page]})
        placements = [_placement_sheet(placement, sheets) for placement in component.placement]
        sources = [
            ref.model_copy(update={"sheet_number": sheets[ref.page]})
            if ref.page is not None and sheets.get(ref.page)
            else ref
            for ref in component.sources
        ]
        if sources and source not in sources:
            sources = [source, *sources]
        result.append(component.model_copy(update={"source": source, "placement": placements, "sources": sources}))
    return result, corrected


def _placement_sheet(placement: Placement, sheets: dict[int, str]) -> Placement:
    sheet = sheets.get(placement.page)
    if sheet and placement.sheet_number != sheet:
        return placement.model_copy(update={"sheet_number": sheet})
    return placement


def _rates_from_bill(response: ExtractionResponse) -> list[UnitRate]:
    return [
        UnitRate(label=item.description, rate=item.unit_rate, rate_unit=item.rate_unit)
        for item in response.bill_of_quantities
        if item.unit_rate is not None
    ]


def _duplicate_count(ids: Iterable[str]) -> int:
    counts = Counter(ids)
    return sum(count - 1 for count in counts.values() if count > 1)


def _notes(stats: FinalizeStats, min_confidence: float) -> list[str]:
    notes: list[str] = []
    if stats.schedule_records:
        notes.append(
            f"{stats.schedule_records} item(s) appear only on legend, schedule or notes pages. They are listed in "
            "schedule_records and are not counted as installed components."
        )
    if stats.duplicates_merged:
        notes.append(f"Merged {stats.duplicates_merged} duplicate entr(ies) for the same installed component.")
    if stats.enriched:
        notes.append(f"Added schedule specifications to {stats.enriched} installed component(s).")
    if stats.sources_corrected:
        notes.append(
            f"Corrected the source page of {stats.sources_corrected} component(s) to the plan page where they are placed."
        )
    if stats.confidence_calibrated:
        notes.append(
            f"Adjusted confidence on {stats.confidence_calibrated} installed component(s) "
            "using placement, quantity, and symbol evidence."
        )
    if stats.flagged_low_confidence:
        notes.append(
            f"{stats.flagged_low_confidence} component(s) were below {min_confidence:.0%} confidence; "
            "they are kept with review_status needs_review and are not marked on the annotated PDF."
        )
    if stats.dropped_low_confidence:
        notes.append(
            f"Dropped {stats.dropped_low_confidence} component(s) below {min_confidence:.0%} confidence "
            "so JSON and annotations only keep high-confidence devices."
        )
    return notes


def _unique(values: list[str]) -> list[str]:
    seen: set[str] = set()
    ordered: list[str] = []
    for value in values:
        text = (value or "").strip()
        if text and text not in seen:
            seen.add(text)
            ordered.append(text)
    return ordered
