"""Write PDF-specific components, placements, cables, boards, circuits, and BOQ."""

from __future__ import annotations

import logging
from decimal import Decimal

from sqlalchemy import select
from sqlalchemy.orm import Session

logger = logging.getLogger(__name__)

from app.models.extraction import (
    ElectricalCableRoute,
    ElectricalComponentPlacement,
    ElectricalExtractionBoard,
    ElectricalExtractionBoqItem,
    ElectricalExtractionCircuit,
    ElectricalExtractionJob,
    ElectricalSymbolConcept,
    ExtractedElectricalComponent,
)
from app.schemas.extraction import CableRun, Component, ExtractionResponse
from app.services.legend_classifier import is_electrical_legend_entry
from app.services.symbol_catalog import (
    catalog_label,
    get_or_create_component_type,
    is_catalogable_device_name,
)
from app.services.symbol_identity import canonical_label

_LENGTH_METHODS = {
    "extracted": "specified",
    "specified": "specified",
    "calculated": "calculated_from_dimensions",
    "calculated_from_dimensions": "calculated_from_dimensions",
    "calculated_from_scale": "calculated_from_scale",
    "estimated": "estimated",
    "unknown": "unknown",
}


def _decimal(value: float | None) -> Decimal | None:
    if value is None:
        return None
    return Decimal(str(value))


def _length_method(method: str | None, detail: str | None) -> str:
    if detail and "scale" in detail.casefold() and method in {"calculated", "calculated_from_dimensions"}:
        return "calculated_from_scale"
    return _LENGTH_METHODS.get(method or "unknown", "unknown")


def persist_extraction_details(db: Session, job: ElectricalExtractionJob, response: ExtractionResponse) -> None:
    concepts = {
        row.normalized_name: row
        for row in db.scalars(select(ElectricalSymbolConcept).where(ElectricalSymbolConcept.is_active.is_(True)))
    }
    for component in response.components:
        try:
            with db.begin_nested():
                _persist_component(db, job, component, concepts)
                db.flush()
        except Exception as exc:
            # One oversized/invalid row must not discard the whole extraction result.
            logger.warning(
                "Component persistence skipped for %r (%s): %s",
                component.name,
                type(exc).__name__,
                exc,
            )
    for cable in response.cables_and_wires:
        try:
            with db.begin_nested():
                _persist_cable(db, job, cable)
                db.flush()
        except Exception as exc:
            logger.warning(
                "Cable persistence skipped for %r (%s): %s",
                cable.name,
                type(exc).__name__,
                exc,
            )
    try:
        with db.begin_nested():
            board_ids = _persist_boards(db, job, response)
            _persist_circuits(db, job, response, board_ids)
            _persist_boq(db, job, response)
            db.flush()
    except Exception as exc:
        # Keep the job successful if the new tables are not migrated yet.
        logger.warning(
            "Board/circuit/BOQ persistence skipped (%s): %s",
            type(exc).__name__,
            exc,
        )


def _persist_component(
    db: Session,
    job: ElectricalExtractionJob,
    component: Component,
    concepts: dict[str, ElectricalSymbolConcept],
) -> None:
    label = component.symbol or component.name
    concept = concepts.get(canonical_label(label)) or concepts.get(canonical_label(component.name))
    component_type_id = None
    type_name = component.type or component.name
    if is_electrical_legend_entry(component.name, component.category) and is_catalogable_device_name(type_name):
        component_type = get_or_create_component_type(
            db,
            type_name,
            component.category,
            default_unit=component.quantity.unit,
        )
        component_type_id = component_type.id
    row = ExtractedElectricalComponent(
        job_id=job.id,
        component_type_id=component_type_id,
        symbol_concept_id=concept.id if concept is not None else None,
        symbol_variant_id=None,
        component_name=catalog_label(component.name, limit=240),
        component_category=catalog_label(component.category, limit=120) if component.category else None,
        component_type=catalog_label(component.type, limit=160) if component.type else None,
        original_drawing_label=catalog_label(component.symbol, limit=240) if component.symbol else None,
        technical_specifications=component.specifications,
        quantity=_decimal(component.quantity.value),
        unit=component.quantity.unit,
        quantity_method=component.quantity.method,
        confidence=_decimal(component.confidence),
        source_page_number=component.source.page,
        source_sheet_number=component.source.sheet_number,
        source_reference=component.source.reference,
    )
    db.add(row)
    db.flush()
    for placement in component.placement:
        coordinates = placement.coordinates
        db.add(
            ElectricalComponentPlacement(
                extracted_component_id=row.id,
                job_id=job.id,
                page_number=placement.page,
                sheet_number=placement.sheet_number,
                floor_name=placement.floor,
                room_name=placement.room,
                x_coordinate=_decimal(coordinates.x) if coordinates is not None else None,
                y_coordinate=_decimal(coordinates.y) if coordinates is not None else None,
                coordinate_system=coordinates.coordinate_system if coordinates is not None else None,
                bounding_box=placement.bounding_box.model_dump() if placement.bounding_box is not None else None,
                drawing_scale=placement.scale,
                position_confidence=_decimal(placement.position_confidence),
            )
        )


def _persist_cable(db: Session, job: ElectricalExtractionJob, cable: CableRun) -> None:
    specs = cable.specifications or {}
    cores = specs.get("cores")
    try:
        core_count = int(cores) if cores is not None else None
    except (TypeError, ValueError):
        core_count = None
    component_type_id = None
    if is_electrical_legend_entry(cable.name, cable.category):
        component_type = get_or_create_component_type(
            db,
            cable.type or cable.name,
            cable.category or "wiring",
            default_unit=cable.length.unit,
        )
        component_type_id = component_type.id
    db.add(
        ElectricalCableRoute(
            job_id=job.id,
            component_type_id=component_type_id,
            route_name=cable.name,
            route_type=cable.type,
            cable_type=cable.type,
            cable_size=str(specs["size"]) if specs.get("size") is not None else None,
            number_of_cores=core_count,
            route_points=[point.model_dump() for point in cable.route],
            length=_decimal(cable.length.value),
            length_unit=cable.length.unit,
            length_method=_length_method(cable.length.method, cable.length.detail),
            source_page_number=cable.source.page,
            source_sheet_number=cable.source.sheet_number,
            confidence=_decimal(cable.confidence),
        )
    )


def _persist_boards(db: Session, job: ElectricalExtractionJob, response: ExtractionResponse) -> dict[str, object]:
    board_ids: dict[str, object] = {}
    for board in response.boards:
        row = ElectricalExtractionBoard(
            job_id=job.id,
            board_key=board.board_id,
            name=board.name,
            kind=board.kind,
            page_number=board.page,
            sheet_number=board.sheet_number,
            circuit_numbers=list(board.circuit_numbers),
        )
        db.add(row)
        db.flush()
        board_ids[board.name.casefold()] = row.id
    return board_ids


def _persist_circuits(
    db: Session,
    job: ElectricalExtractionJob,
    response: ExtractionResponse,
    board_ids: dict[str, object],
) -> None:
    for circuit in response.circuits:
        board_id = board_ids.get((circuit.board_name or "").casefold())
        db.add(
            ElectricalExtractionCircuit(
                job_id=job.id,
                board_id=board_id,
                circuit_key=circuit.circuit_id,
                circuit_number=circuit.circuit_number,
                board_name=circuit.board_name,
                description=circuit.description,
                breaker=circuit.breaker,
                wire=circuit.wire,
                page_number=circuit.page,
                sheet_number=circuit.sheet_number,
            )
        )


def _persist_boq(db: Session, job: ElectricalExtractionJob, response: ExtractionResponse) -> None:
    for item in response.bill_of_quantities:
        db.add(
            ElectricalExtractionBoqItem(
                job_id=job.id,
                item_key=item.item_id,
                description=item.description,
                category=item.category,
                quantity=_decimal(item.quantity.value),
                unit=item.quantity.unit,
                quantity_method=item.quantity.method,
                unit_rate=_decimal(item.unit_rate),
                rate_unit=item.rate_unit,
                source_page_number=item.source.page,
                source_sheet_number=item.source.sheet_number,
            )
        )
