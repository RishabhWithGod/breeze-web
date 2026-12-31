"""Record a human correction without replacing the original drawing evidence."""

from __future__ import annotations

from uuid import UUID

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.extraction import (
    ElectricalKnowledgeFeedback,
    ElectricalSymbolVariant,
    LegendObservation,
)
from app.schemas.extraction import KnowledgeFeedbackRequest, KnowledgeReviewItem
from app.services.legend_classifier import is_electrical_legend_entry
from app.services.symbol_catalog import get_or_create_component_type


def submit_knowledge_feedback(db: Session, payload: KnowledgeFeedbackRequest) -> ElectricalKnowledgeFeedback:
    if payload.symbol_variant_id is None and payload.legend_observation_id is None:
        raise ValueError("A symbol variant or legend observation is required.")
    observation = _observation(db, payload.legend_observation_id)
    variant = _variant(db, payload.symbol_variant_id)
    if variant is None and observation is not None and observation.symbol_variant_id is not None:
        variant = db.get(ElectricalSymbolVariant, observation.symbol_variant_id)
    if variant is None and observation is None:
        raise LookupError("The symbol or legend observation was not found.")

    original = _original(variant, observation)
    verified = {
        "symbol": _clean(payload.verified_symbol),
        "description": _clean(payload.verified_description),
        "category": _clean(payload.verified_category),
        "component_type": _clean(payload.verified_component_type),
    }
    verified = {key: value for key, value in verified.items() if value}
    if payload.review_status == "confirmed" and not verified:
        verified = {key: value for key, value in original.items() if value}

    corrected_id = None
    component_type = verified.get("component_type")
    if component_type and is_electrical_legend_entry(component_type, verified.get("category")):
        corrected = get_or_create_component_type(
            db,
            component_type,
            verified.get("category") or "electrical",
            description=verified.get("description"),
        )
        corrected_id = corrected.id

    if variant is not None and payload.review_status in {"rejected", "needs_review"}:
        previous = db.scalars(
            select(ElectricalKnowledgeFeedback).where(
                ElectricalKnowledgeFeedback.symbol_variant_id == variant.id,
                ElectricalKnowledgeFeedback.review_status == "confirmed",
            )
        ).all()
        for earlier in previous:
            earlier.review_status = payload.review_status

    feedback = ElectricalKnowledgeFeedback(
        symbol_variant_id=variant.id if variant is not None else None,
        source_document_id=observation.document_id if observation is not None else None,
        original_ai_interpretation=original,
        verified_interpretation=verified or None,
        corrected_component_type_id=corrected_id,
        review_status=payload.review_status,
        review_notes=_clean(payload.review_notes),
    )
    db.add(feedback)
    if variant is not None:
        variant.verification_status = payload.review_status
        linked = db.scalars(select(LegendObservation).where(LegendObservation.symbol_variant_id == variant.id)).all()
        for item in linked:
            item.verification_status = payload.review_status
    elif observation is not None:
        observation.verification_status = payload.review_status
    db.flush()
    return feedback


def list_review_items(db: Session, status: str, limit: int) -> list[KnowledgeReviewItem]:
    rows = db.scalars(
        select(LegendObservation)
        .where(LegendObservation.verification_status == status)
        .order_by(LegendObservation.created_at.desc())
        .limit(limit)
    ).all()
    return [
        KnowledgeReviewItem(
            observation_id=str(row.id),
            document_id=str(row.document_id),
            symbol_variant_id=str(row.symbol_variant_id) if row.symbol_variant_id else None,
            page_number=row.page_number,
            original_label=row.original_label,
            detected_description=row.detected_description,
            detected_category=row.detected_category,
            is_electrical=row.is_electrical,
            verification_status=row.verification_status,
        )
        for row in rows
    ]


def _observation(db: Session, observation_id: UUID | None) -> LegendObservation | None:
    if observation_id is None:
        return None
    row = db.get(LegendObservation, observation_id)
    if row is None:
        raise LookupError("The legend observation was not found.")
    return row


def _variant(db: Session, variant_id: UUID | None) -> ElectricalSymbolVariant | None:
    if variant_id is None:
        return None
    row = db.get(ElectricalSymbolVariant, variant_id)
    if row is None:
        raise LookupError("The symbol variant was not found.")
    return row


def _original(variant: ElectricalSymbolVariant | None, observation: LegendObservation | None) -> dict[str, str]:
    symbol = None
    description = None
    category = None
    if variant is not None:
        symbol = variant.symbol_code
        description = variant.symbol_description or variant.legend_label
    if observation is not None:
        symbol = symbol or observation.original_symbol_code
        description = description or observation.detected_description or observation.original_label
        category = observation.detected_category
    return {key: value for key, value in {"symbol": symbol, "description": description, "category": category}.items() if value}


def _clean(value: str | None) -> str | None:
    text = (value or "").strip()
    return text or None
