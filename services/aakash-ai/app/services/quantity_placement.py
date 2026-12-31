"""Validate declared quantities against unique physical placement records.

Does not silently force quantity = placement count when placements may be wrong.
Flags mismatches for review and only adopts placement counts when evidence is strong.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from app.schemas.extraction import Component, ExtractionResponse, Placement, Quantity
from app.services.legend_classifier import is_electrical_legend_entry
from app.services.normalize import _is_physical_component_candidate, _looks_like_keynote
from app.services.page_classifier import PLACEMENT_PAGE_TYPES, is_reference_page_type

# Evidence strong enough that a placement count can replace an unknown / weaker quantity.
_STRONG_EVIDENCE = frozenset(
    {
        "printed_label",
        "legend_glyph_match",
        "vision_near_printed_label",
        "vision_tile_detection",
        "vision_ink_verified",
    }
)
# Short English tokens that OCR matches across notes — never reliable quantity keys.
_PROSE_SYMBOL_CODES = frozenset(
    {
        "OF",
        "TO",
        "NO",
        "PE",
        "OR",
        "ON",
        "IN",
        "AT",
        "BY",
        "BE",
        "AS",
        "IF",
        "IS",
        "IT",
        "AN",
        "AM",
        "THRU",
        "THUS",
        "PER",
        "VIA",
        "SEE",
        "AND",
        "FOR",
        "THE",
        "ALL",
        "NOT",
        "NOTE",
    }
)
# Relative gap below this is ignored (rounding / partial pages).
_RELATIVE_TOLERANCE = 0.05
_ABSOLUTE_TOLERANCE = 0


@dataclass
class QuantityPlacementIssue:
    component_id: str
    name: str
    quantity: float | None
    placement_count: int
    status: str
    message: str


@dataclass
class QuantityPlacementStats:
    checked: int = 0
    matched: int = 0
    mismatched: int = 0
    resolved_from_placements: int = 0
    flagged: int = 0
    issues: list[QuantityPlacementIssue] = field(default_factory=list)

    def notes(self) -> list[str]:
        notes: list[str] = []
        for issue in self.issues:
            notes.append(
                f"{issue.name}: Quantity {issue.quantity if issue.quantity is not None else 'unknown'} / "
                f"Placement count {issue.placement_count} — {issue.message}"
            )
        if self.resolved_from_placements:
            notes.append(
                f"Adopted placement counts for {self.resolved_from_placements} component(s) "
                "where quantity was missing and placements had reliable evidence."
            )
        return notes


def physical_placement_count(
    component: Component,
    page_types: dict[int, str] | None = None,
) -> int:
    """Count unique plan-page placements that have coordinates (not legend/schedule)."""
    types = page_types or {}
    seen: set[tuple[int, float, float]] = set()
    count = 0
    for placement in component.placement or []:
        if not _is_physical_placement(placement, types):
            continue
        key = _placement_key(placement)
        if key in seen:
            continue
        seen.add(key)
        count += 1
    return count


def reconcile_quantity_placements(
    components: list[Component],
    *,
    page_types: dict[int, str] | None = None,
) -> tuple[list[Component], QuantityPlacementStats]:
    """Compare quantities to unique physical placements; flag or locally resolve."""
    stats = QuantityPlacementStats()
    types = page_types or {}
    updated: list[Component] = []
    for component in components:
        placement_count = physical_placement_count(component, types)
        qty = component.quantity.value
        method = (component.quantity.method or "unknown").casefold()
        # Skip categories without meaningful plan placements (panels often schedule-only).
        if placement_count == 0 and (qty is None or method == "unknown"):
            updated.append(component)
            continue
        if placement_count == 0:
            updated.append(component)
            continue

        stats.checked += 1
        if qty is None or method == "unknown":
            if _majority_strong(component, types):
                new_qty = Quantity(
                    value=float(placement_count),
                    unit=component.quantity.unit or "EA",
                    method="extracted",
                    detail="quantity_from_validated_placements",
                    note=(
                        f"Quantity was unknown; set from {placement_count} unique validated "
                        "plan placement(s)."
                    ),
                )
                specs = dict(component.specifications or {})
                specs["quantity_validation"] = "resolved_from_placements"
                specs["placement_count"] = placement_count
                updated.append(
                    component.model_copy(
                        update={
                            "quantity": new_qty,
                            "specifications": specs,
                        }
                    )
                )
                stats.resolved_from_placements += 1
                stats.issues.append(
                    QuantityPlacementIssue(
                        component_id=component.component_id,
                        name=component.symbol or component.name,
                        quantity=float(placement_count),
                        placement_count=placement_count,
                        status="resolved_from_placements",
                        message="Quantity was unknown; adopted unique validated placement count.",
                    )
                )
            else:
                updated.append(component)
            continue

        if _counts_agree(float(qty), placement_count):
            stats.matched += 1
            specs = dict(component.specifications or {})
            specs["quantity_validation"] = "matched"
            specs["placement_count"] = placement_count
            updated.append(component.model_copy(update={"specifications": specs}))
            continue

        # Disagreement: do not silently overwrite quantity.
        # needs_review only when placements look *more complete* than the declared
        # quantity (client case: qty 5 vs 16 marks). Missing coordinates with a
        # higher schedule/vision count are common and must not block annotated PDFs.
        stats.mismatched += 1
        message = (
            f"Quantity/placement mismatch — needs verification "
            f"(quantity {int(qty) if float(qty).is_integer() else qty}, "
            f"placements {placement_count})."
        )
        specs = dict(component.specifications or {})
        specs["placement_count"] = placement_count
        note = component.quantity.note
        warning = (
            f"Quantity: {int(qty) if float(qty).is_integer() else qty}; "
            f"Placement count: {placement_count}; Status: {message}"
        )

        # Note-fragment / prose-code OCR matches must not inflate reliable totals.
        if _unreliable_label_match(component):
            specs["quantity_validation"] = "rejected_unreliable_match"
            rejected_note = (
                f"{note + ' | ' if note else ''}{warning} | "
                "Unreliable symbol-text match excluded from quantity totals."
            )
            updates = {
                "quantity": Quantity(
                    value=None,
                    unit=component.quantity.unit or "pcs",
                    method="unknown",
                    detail=component.quantity.detail,
                    note=rejected_note,
                ),
                "specifications": specs,
                "review_status": "needs_review",
                "confidence": min(float(component.confidence or 0.5), 0.55),
            }
            stats.flagged += 1
            updated.append(component.model_copy(update=updates))
            stats.issues.append(
                QuantityPlacementIssue(
                    component_id=component.component_id,
                    name=component.symbol or component.name,
                    quantity=float(qty),
                    placement_count=placement_count,
                    status="rejected_unreliable_match",
                    message=rejected_note,
                )
            )
            continue

        specs["quantity_validation"] = "mismatch"
        new_qty = component.quantity.model_copy(
            update={"note": f"{note + ' | ' if note else ''}{warning}"}
        )
        updates = {
            "quantity": new_qty,
            "specifications": specs,
        }
        if placement_count > float(qty) and _majority_strong(component, types):
            updates["review_status"] = "needs_review"
            stats.flagged += 1
        updated.append(component.model_copy(update=updates))
        stats.issues.append(
            QuantityPlacementIssue(
                component_id=component.component_id,
                name=component.symbol or component.name,
                quantity=float(qty),
                placement_count=placement_count,
                status="mismatch",
                message=message,
            )
        )
    return updated, stats


def _unreliable_label_match(component: Component) -> bool:
    """True when a printed/glyph label count looks like note-text matching, not devices."""
    detail = (component.quantity.detail or "").casefold()
    if "printed symbol labels" not in detail and "legend glyph" not in detail:
        return False
    symbol = (component.symbol or "").strip().upper()
    name = component.name or ""
    if symbol in _PROSE_SYMBOL_CODES:
        return True
    if _looks_like_keynote(name):
        return True
    if not _is_physical_component_candidate(name, component.symbol, component.category):
        return True
    if not is_electrical_legend_entry(name, component.category):
        return True
    return False


def reconcile_response_quantities(response: ExtractionResponse) -> tuple[ExtractionResponse, QuantityPlacementStats]:
    page_types = {
        int(item.page): str(item.page_type or "unknown")
        for item in response.processing_metadata.page_classifications or []
    }
    components, stats = reconcile_quantity_placements(response.components, page_types=page_types)
    assumptions = list(response.assumptions_and_limitations or [])
    for note in stats.notes():
        if note not in assumptions:
            assumptions.append(note)
    return response.model_copy(update={"components": components, "assumptions_and_limitations": assumptions}), stats


def _is_physical_placement(placement: Placement, page_types: dict[int, str]) -> bool:
    page = int(placement.page)
    page_type = (page_types.get(page) or "unknown").casefold()
    if is_reference_page_type(page_type):
        return False
    if page_type not in PLACEMENT_PAGE_TYPES and page_type != "unknown" and "plan" not in page_type:
        # Non-plan sheets without coordinates are ignored; with coordinates on diagrams keep them.
        if placement.coordinates is None and placement.bounding_box is None:
            return False
    if placement.coordinates is None and placement.bounding_box is None:
        return False
    return True


def _placement_key(placement: Placement) -> tuple[int, float, float]:
    if placement.coordinates is not None and placement.coordinates.x is not None and placement.coordinates.y is not None:
        return (
            int(placement.page),
            round(float(placement.coordinates.x), 3),
            round(float(placement.coordinates.y), 3),
        )
    box = placement.bounding_box
    if box is not None:
        return (int(placement.page), round(float(box.x + box.width / 2), 3), round(float(box.y + box.height / 2), 3))
    return (int(placement.page), 0.0, 0.0)


def _majority_strong(component: Component, page_types: dict[int, str]) -> bool:
    physical = [p for p in component.placement or [] if _is_physical_placement(p, page_types)]
    if not physical:
        return False
    strong = sum(1 for p in physical if (p.evidence or "") in _STRONG_EVIDENCE)
    return strong >= max(1, (len(physical) + 1) // 2)


def _counts_agree(quantity: float, placement_count: int) -> bool:
    if abs(quantity - placement_count) <= _ABSOLUTE_TOLERANCE:
        return True
    if quantity <= 0:
        return placement_count == 0
    return abs(quantity - placement_count) / max(quantity, float(placement_count)) <= _RELATIVE_TOLERANCE
