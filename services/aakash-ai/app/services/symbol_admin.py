"""Admin CRUD for reusable electrical symbol variants used by RAG and extraction."""

from __future__ import annotations

import logging
from decimal import Decimal
from uuid import UUID

from fastapi import UploadFile
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from app.models.extraction import (
    ElectricalKnowledgeFeedback,
    ElectricalSymbolConcept,
    ElectricalSymbolVariant,
    REVIEW_STATUSES,
)
from app.schemas.extraction import SymbolCreate, SymbolRecord, SymbolUpdate
from app.services.embeddings import SqlEmbeddingCache, build_embedder
from app.services.legend_classifier import is_electrical_legend_entry
from app.services.rag import embed_texts
from app.services.symbol_catalog import get_or_create_component_type, get_or_create_concept
from app.services.symbol_identity import canonical_label, fingerprint_image
from app.services.symbol_images import absolute_image_path, save_symbol_upload

logger = logging.getLogger(__name__)

TRUSTED = frozenset({"confirmed", "legend_extracted"})


def list_symbols(
    db: Session,
    *,
    status: str | None = None,
    category: str | None = None,
    q: str | None = None,
    has_image: bool | None = None,
    limit: int = 50,
    offset: int = 0,
) -> tuple[list[SymbolRecord], int]:
    filters = [ElectricalSymbolConcept.is_active.is_(True)]
    if status:
        if status not in REVIEW_STATUSES:
            raise ValueError("Unsupported verification status.")
        filters.append(ElectricalSymbolVariant.verification_status == status)
    if category:
        filters.append(ElectricalSymbolConcept.category.ilike(category.strip()))
    if q:
        needle = f"%{q.strip()}%"
        filters.append(
            or_(
                ElectricalSymbolVariant.legend_label.ilike(needle),
                ElectricalSymbolVariant.symbol_description.ilike(needle),
                ElectricalSymbolVariant.symbol_code.ilike(needle),
                ElectricalSymbolConcept.canonical_name.ilike(needle),
            )
        )
    if has_image is True:
        filters.append(ElectricalSymbolVariant.symbol_image_path.is_not(None))
    elif has_image is False:
        filters.append(ElectricalSymbolVariant.symbol_image_path.is_(None))

    join = ElectricalSymbolConcept, ElectricalSymbolVariant.symbol_concept_id == ElectricalSymbolConcept.id
    total = db.scalar(
        select(func.count())
        .select_from(ElectricalSymbolVariant)
        .join(*join)
        .where(*filters)
    ) or 0
    rows = db.execute(
        select(ElectricalSymbolVariant, ElectricalSymbolConcept)
        .join(*join)
        .where(*filters)
        .order_by(
            (ElectricalSymbolVariant.verification_status == "confirmed").desc(),
            ElectricalSymbolVariant.updated_at.desc(),
        )
        .offset(max(0, offset))
        .limit(max(1, min(limit, 200)))
    ).all()
    return [_to_record(variant, concept) for variant, concept in rows], int(total)


def get_symbol(db: Session, symbol_id: UUID) -> SymbolRecord:
    variant, concept = _load(db, symbol_id)
    return _to_record(variant, concept)


def create_symbol(
    db: Session,
    payload: SymbolCreate,
    image: UploadFile | None = None,
) -> SymbolRecord:
    label = (payload.description or payload.symbol_code or "").strip()
    if not label:
        raise ValueError("A symbol description or code is required.")
    if not is_electrical_legend_entry(label, payload.category):
        raise ValueError("Only electrical symbols can be added to the reusable knowledge base.")

    image_path = None
    image_hash = None
    perceptual_hash = None
    if image is not None and image.filename:
        image_path, image_hash, perceptual_hash = save_symbol_upload(image)
        if image_hash:
            existing = db.scalar(
                select(ElectricalSymbolVariant).where(ElectricalSymbolVariant.symbol_image_hash == image_hash)
            )
            if existing is not None:
                raise ValueError("An identical symbol image already exists in the knowledge base.")

    component_type = get_or_create_component_type(
        db,
        payload.component_type or label,
        payload.category,
        default_unit=payload.default_unit,
        description=payload.description,
    )
    concept, _ = get_or_create_concept(
        db,
        payload.component_type or label,
        payload.category,
        component_type=component_type,
        description=payload.description,
        default_unit=payload.default_unit,
    )
    status = payload.verification_status
    variant = ElectricalSymbolVariant(
        symbol_concept_id=concept.id,
        symbol_code=payload.symbol_code,
        legend_label=label,
        symbol_description=payload.description or label,
        symbol_image_path=image_path,
        symbol_image_hash=image_hash,
        perceptual_hash=perceptual_hash,
        source_page_number=None,
        recognition_confidence=Decimal("1.0000") if status == "confirmed" else None,
        verification_status=status,
        normalized_symbol_data={
            "source": "admin",
            "notes": payload.notes,
        },
    )
    db.add(variant)
    db.flush()
    if status == "confirmed":
        db.add(
            ElectricalKnowledgeFeedback(
                symbol_variant_id=variant.id,
                original_ai_interpretation={"source": "admin_create"},
                verified_interpretation={
                    "symbol": payload.symbol_code,
                    "description": payload.description or label,
                    "category": payload.category,
                    "component_type": concept.canonical_name,
                },
                corrected_component_type_id=component_type.id,
                review_status="confirmed",
                review_notes=payload.notes or "Created from admin panel",
            )
        )
        db.flush()
    _warm_embedding(db, variant, concept)
    return _to_record(variant, concept)


def update_symbol(
    db: Session,
    symbol_id: UUID,
    payload: SymbolUpdate,
    image: UploadFile | None = None,
) -> SymbolRecord:
    variant, concept = _load(db, symbol_id)
    if payload.symbol_code is not None:
        variant.symbol_code = payload.symbol_code.strip() or None
    if payload.description is not None:
        text = payload.description.strip()
        if not text:
            raise ValueError("Description cannot be empty.")
        variant.symbol_description = text
        variant.legend_label = text
    if payload.category is not None:
        category = payload.category.strip()
        if not category:
            raise ValueError("Category cannot be empty.")
        concept.category = category
    if payload.component_type is not None:
        name = payload.component_type.strip()
        if not name:
            raise ValueError("Component type cannot be empty.")
        component_type = get_or_create_component_type(
            db,
            name,
            payload.category or concept.category,
            description=payload.description or variant.symbol_description,
        )
        concept.component_type_id = component_type.id
        concept.canonical_name = name
        concept.normalized_name = canonical_label(name) or concept.normalized_name
    if payload.default_unit is not None:
        concept.default_unit = payload.default_unit.strip() or None
    if payload.notes is not None:
        data = dict(variant.normalized_symbol_data or {})
        data["notes"] = payload.notes
        variant.normalized_symbol_data = data
    if payload.verification_status is not None:
        if payload.verification_status not in REVIEW_STATUSES:
            raise ValueError("Unsupported verification status.")
        variant.verification_status = payload.verification_status
        if payload.verification_status == "confirmed":
            _ensure_confirmed_feedback(db, variant, concept, payload.notes)
        elif payload.verification_status in {"rejected", "needs_review"}:
            _withdraw_confirmed_feedback(db, variant.id, payload.verification_status)

    if image is not None and image.filename:
        image_path, image_hash, perceptual_hash = save_symbol_upload(image, prefix="symbols/admin")
        if image_hash:
            clash = db.scalar(
                select(ElectricalSymbolVariant).where(
                    ElectricalSymbolVariant.symbol_image_hash == image_hash,
                    ElectricalSymbolVariant.id != variant.id,
                )
            )
            if clash is not None:
                raise ValueError("An identical symbol image already exists on another record.")
        variant.symbol_image_path = image_path
        variant.symbol_image_hash = image_hash
        variant.perceptual_hash = perceptual_hash
    elif payload.clear_image:
        variant.symbol_image_path = None
        variant.symbol_image_hash = None
        variant.perceptual_hash = None

    db.flush()
    _warm_embedding(db, variant, concept)
    return _to_record(variant, concept)


def symbol_image_file(db: Session, symbol_id: UUID):
    variant, _concept = _load(db, symbol_id)
    media = variant.normalized_symbol_data or {}
    for key in (variant.symbol_image_path, media.get("svg_path"), media.get("raster_path")):
        path = absolute_image_path(key if isinstance(key, str) else None)
        if path is not None:
            return path
    raise LookupError("This symbol has no stored image.")


def _load(db: Session, symbol_id: UUID) -> tuple[ElectricalSymbolVariant, ElectricalSymbolConcept]:
    row = db.execute(
        select(ElectricalSymbolVariant, ElectricalSymbolConcept)
        .join(ElectricalSymbolConcept, ElectricalSymbolVariant.symbol_concept_id == ElectricalSymbolConcept.id)
        .where(ElectricalSymbolVariant.id == symbol_id)
    ).first()
    if row is None:
        raise LookupError("Symbol not found.")
    return row[0], row[1]


def _to_record(variant: ElectricalSymbolVariant, concept: ElectricalSymbolConcept) -> SymbolRecord:
    has_image = absolute_image_path(variant.symbol_image_path) is not None or bool(variant.symbol_image_path)
    return SymbolRecord(
        id=str(variant.id),
        concept_id=str(concept.id),
        symbol_code=variant.symbol_code,
        description=variant.symbol_description or variant.legend_label,
        legend_label=variant.legend_label,
        category=concept.category,
        component_type=concept.canonical_name,
        default_unit=concept.default_unit,
        verification_status=variant.verification_status,
        trusted=variant.verification_status in TRUSTED,
        has_image=bool(variant.symbol_image_path),
        image_url=f"/api/v1/electrical/symbols/{variant.id}/image" if variant.symbol_image_path else None,
        image_available=has_image and absolute_image_path(variant.symbol_image_path) is not None,
        source_document_id=str(variant.source_document_id) if variant.source_document_id else None,
        source_page_number=variant.source_page_number,
        source_sheet_number=variant.source_sheet_number,
        recognition_confidence=float(variant.recognition_confidence)
        if variant.recognition_confidence is not None
        else None,
        notes=(variant.normalized_symbol_data or {}).get("notes"),
        created_at=variant.created_at,
        updated_at=variant.updated_at,
    )


def _ensure_confirmed_feedback(
    db: Session,
    variant: ElectricalSymbolVariant,
    concept: ElectricalSymbolConcept,
    notes: str | None,
) -> None:
    existing = db.scalar(
        select(ElectricalKnowledgeFeedback).where(
            ElectricalKnowledgeFeedback.symbol_variant_id == variant.id,
            ElectricalKnowledgeFeedback.review_status == "confirmed",
        )
    )
    payload = {
        "symbol": variant.symbol_code,
        "description": variant.symbol_description or variant.legend_label,
        "category": concept.category,
        "component_type": concept.canonical_name,
    }
    if existing is not None:
        existing.verified_interpretation = payload
        if notes:
            existing.review_notes = notes
        return
    db.add(
        ElectricalKnowledgeFeedback(
            symbol_variant_id=variant.id,
            source_document_id=variant.source_document_id,
            original_ai_interpretation={"legend_label": variant.legend_label},
            verified_interpretation=payload,
            corrected_component_type_id=concept.component_type_id,
            review_status="confirmed",
            review_notes=notes or "Confirmed from admin panel",
        )
    )


def _withdraw_confirmed_feedback(db: Session, variant_id: UUID, status: str) -> None:
    rows = db.scalars(
        select(ElectricalKnowledgeFeedback).where(
            ElectricalKnowledgeFeedback.symbol_variant_id == variant_id,
            ElectricalKnowledgeFeedback.review_status == "confirmed",
        )
    ).all()
    for row in rows:
        row.review_status = status


def _warm_embedding(db: Session, variant: ElectricalSymbolVariant, concept: ElectricalSymbolConcept) -> None:
    embedder = build_embedder()
    if embedder is None:
        return
    text = " ".join(
        part
        for part in (
            variant.symbol_code,
            variant.symbol_description or variant.legend_label,
            concept.canonical_name,
            concept.category,
        )
        if part
    )
    if not text.strip():
        return
    try:
        embed_texts([text], embedder, SqlEmbeddingCache(db))
    except Exception:
        logger.warning("symbol embedding warm failed for %s", variant.id)


def refresh_image_hashes(db: Session, variant: ElectricalSymbolVariant) -> None:
    path = absolute_image_path(variant.symbol_image_path)
    if path is None:
        return
    fingerprints = fingerprint_image(path)
    if fingerprints is None:
        return
    variant.symbol_image_hash, variant.perceptual_hash = fingerprints
