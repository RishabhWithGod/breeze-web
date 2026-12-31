"""Automatic accuracy learning from successful extractions.

After each job, promote high-confidence local takeoff + legend agreements into
reusable knowledge so the next PDF benefits via RAG. Does not short-circuit
extraction by file name/hash; every upload still re-extracts.
"""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.extraction import (
    ElectricalKnowledgeFeedback,
    ElectricalSymbolVariant,
    LegendObservation,
)
from app.schemas.extraction import Component, ExtractionResponse
from app.services.symbol_catalog import is_catalogable_device_name

logger = logging.getLogger(__name__)

_SYMBOL_CODE = re.compile(r"^[A-Z]{1,4}\d{0,3}[A-Z]?$")
_AUTO_NOTE = "auto_learned_from_local_takeoff"


@dataclass(frozen=True)
class LearnReport:
    promoted: int = 0
    skipped: int = 0
    notes: tuple[str, ...] = ()


def learn_from_extraction(db: Session, response: ExtractionResponse) -> LearnReport:
    """Promote trusted symbols from this drawing into confirmed knowledge."""
    if not settings.accuracy_learning_enabled:
        return LearnReport(notes=("Accuracy learning disabled.",))
    try:
        job_id = UUID(response.job_id)
    except (TypeError, ValueError):
        return LearnReport(notes=("Accuracy learning skipped: invalid job id.",))

    counted = _extracted_symbol_counts(response.components)
    if not counted:
        return LearnReport(notes=("Accuracy learning found no local extracted symbol counts.",))

    observations = list(
        db.scalars(
            select(LegendObservation).where(
                LegendObservation.document_id == job_id,
                LegendObservation.is_electrical.is_(True),
                LegendObservation.symbol_variant_id.is_not(None),
                LegendObservation.verification_status.in_(("legend_extracted", "pending", "needs_review")),
            )
        )
    )
    promoted = 0
    skipped = 0
    notes: list[str] = []
    for observation in observations:
        code = (observation.original_symbol_code or "").strip().upper()
        if not code or not _SYMBOL_CODE.match(code) or code not in counted:
            skipped += 1
            continue
        label = observation.detected_description or observation.original_label or code
        if not is_catalogable_device_name(label) and len(label) > 80:
            skipped += 1
            continue
        if not _promote_observation(db, observation, code=code, quantity=counted[code]):
            skipped += 1
            continue
        promoted += 1
        notes.append(f"Learned symbol '{code}' ({label[:60]}) from local count {counted[code]:g}.")

    if promoted:
        logger.info("accuracy learner promoted=%s skipped=%s job=%s", promoted, skipped, response.job_id)
    return LearnReport(promoted=promoted, skipped=skipped, notes=tuple(notes))


def _extracted_symbol_counts(components: list[Component]) -> dict[str, float]:
    counts: dict[str, float] = {}
    for component in components:
        code = (component.symbol or "").strip().upper()
        if not code or not _SYMBOL_CODE.match(code):
            continue
        if component.quantity.method != "extracted" or component.quantity.value is None:
            continue
        if component.quantity.value <= 0:
            continue
        detail = (component.quantity.detail or "").casefold()
        local_style = any(token in detail for token in ("printed", "glyph", "label", "legend"))
        previous = counts.get(code)
        if previous is None or local_style or component.quantity.value > previous:
            counts[code] = float(component.quantity.value)
    return counts


def _promote_observation(
    db: Session,
    observation: LegendObservation,
    *,
    code: str,
    quantity: float,
) -> bool:
    variant = db.get(ElectricalSymbolVariant, observation.symbol_variant_id)
    if variant is None:
        return False
    if variant.verification_status in {"confirmed", "rejected"}:
        return variant.verification_status == "confirmed"

    original = {
        "symbol": observation.original_symbol_code or variant.symbol_code,
        "description": observation.detected_description or observation.original_label,
        "category": observation.detected_category,
    }
    verified = {key: value for key, value in original.items() if value}
    verified["symbol"] = code
    verified["observed_quantity"] = quantity

    existing = db.scalar(
        select(ElectricalKnowledgeFeedback).where(
            ElectricalKnowledgeFeedback.symbol_variant_id == variant.id,
            ElectricalKnowledgeFeedback.review_status == "confirmed",
            ElectricalKnowledgeFeedback.review_notes == _AUTO_NOTE,
        )
    )
    if existing is None:
        db.add(
            ElectricalKnowledgeFeedback(
                symbol_variant_id=variant.id,
                source_document_id=observation.document_id,
                original_ai_interpretation=original,
                verified_interpretation=verified,
                review_status="confirmed",
                review_notes=_AUTO_NOTE,
            )
        )
    variant.verification_status = "confirmed"
    if variant.symbol_code is None:
        variant.symbol_code = code
    linked = db.scalars(
        select(LegendObservation).where(LegendObservation.symbol_variant_id == variant.id)
    ).all()
    for item in linked:
        if item.verification_status != "rejected":
            item.verification_status = "confirmed"
    return True
