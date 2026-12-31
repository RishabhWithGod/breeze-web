"""Reuse canonical electrical symbols and keep one observation per source drawing."""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal
from pathlib import Path
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.models.extraction import (
    ElectricalComponentType,
    ElectricalKnowledgeFeedback,
    ElectricalSymbolConcept,
    ElectricalSymbolVariant,
    LegendObservation,
)
from app.services.legend_classifier import is_electrical_legend_entry
from app.services.symbol_identity import (
    canonical_label,
    fingerprint_image,
    hashes_look_similar,
    labels_match,
    normalize_label,
)
from app.services.symbol_images import absolute_image_path, storage_key_for


@dataclass
class LegendRecord:
    observation: LegendObservation
    created_concept: bool
    created_variant: bool


def _decimal(value: float | None) -> Decimal | None:
    if value is None:
        return None
    return Decimal(str(round(value, 4)))


def _savepoint_add(db: Session, row: object) -> bool:
    """Insert a row. Return False when a unique constraint says it already exists."""
    try:
        with db.begin_nested():
            db.add(row)
            db.flush()
        return True
    except IntegrityError:
        return False


_COMPONENT_TYPE_NAME_MAX = 200
_CONCEPT_NAME_MAX = 200
_VARIANT_LABEL_MAX = 240
_OBSERVATION_LABEL_MAX = 240


def catalog_label(name: str, *, limit: int = _COMPONENT_TYPE_NAME_MAX) -> str:
    """Fit labels into varchar catalog columns without failing the job."""
    text = " ".join((name or "").split()).strip()
    if len(text) <= limit:
        return text
    return text[: max(1, limit - 1)].rstrip() + "…"


def is_catalogable_device_name(name: str | None) -> bool:
    """Reject keynote/prose blobs that are not reusable device type names."""
    text = " ".join((name or "").split()).strip()
    if not text or len(text) > 120:
        return False
    if text.count(" ") > 14:
        return False
    lowered = text.casefold()
    if lowered.startswith(("from ", "existing ", "note:", "notes:", "provide ", "contractor ")):
        return False
    return True


def get_or_create_component_type(
    db: Session,
    name: str,
    category: str,
    *,
    default_unit: str | None = None,
    description: str | None = None,
) -> ElectricalComponentType:
    display = catalog_label(name, limit=_COMPONENT_TYPE_NAME_MAX)
    normalized = catalog_label(canonical_label(display) or normalize_label(display), limit=_COMPONENT_TYPE_NAME_MAX)
    existing = db.scalar(
        select(ElectricalComponentType).where(ElectricalComponentType.normalized_name == normalized)
    )
    if existing is not None:
        return existing
    row = ElectricalComponentType(
        name=display,
        normalized_name=normalized,
        category=catalog_label(category, limit=120) or "electrical",
        description=description,
        default_unit=default_unit,
    )
    if _savepoint_add(db, row):
        return row
    return db.scalar(
        select(ElectricalComponentType).where(ElectricalComponentType.normalized_name == normalized)
    )


def get_or_create_concept(
    db: Session,
    name: str,
    category: str,
    *,
    component_type: ElectricalComponentType | None,
    description: str | None = None,
    default_unit: str | None = None,
) -> tuple[ElectricalSymbolConcept, bool]:
    display = catalog_label(name, limit=_CONCEPT_NAME_MAX)
    normalized = catalog_label(canonical_label(display) or normalize_label(display), limit=_CONCEPT_NAME_MAX)
    existing = db.scalar(
        select(ElectricalSymbolConcept).where(ElectricalSymbolConcept.normalized_name == normalized)
    )
    if existing is not None:
        return existing, False
    row = ElectricalSymbolConcept(
        component_type_id=component_type.id if component_type is not None else None,
        canonical_name=display,
        normalized_name=normalized,
        description=description,
        category=catalog_label(category, limit=120) or "electrical",
        default_unit=default_unit,
    )
    if _savepoint_add(db, row):
        return row, True
    found = db.scalar(
        select(ElectricalSymbolConcept).where(ElectricalSymbolConcept.normalized_name == normalized)
    )
    return found, False


def _variant_by_hash(db: Session, image_hash: str | None) -> ElectricalSymbolVariant | None:
    if not image_hash:
        return None
    return db.scalar(
        select(ElectricalSymbolVariant).where(ElectricalSymbolVariant.symbol_image_hash == image_hash)
    )


def _variant_with_name_and_hash(
    db: Session,
    concept_id: UUID,
    image_hash: str | None,
) -> ElectricalSymbolVariant | None:
    """Exact duplicate: same canonical concept and same image bytes."""
    if not image_hash:
        return None
    return db.scalar(
        select(ElectricalSymbolVariant).where(
            ElectricalSymbolVariant.symbol_concept_id == concept_id,
            ElectricalSymbolVariant.symbol_image_hash == image_hash,
        )
    )


def _similar_variant(
    db: Session,
    perceptual_hash: str | None,
    label: str,
) -> ElectricalSymbolVariant | None:
    if not perceptual_hash:
        return None
    rows = db.scalars(
        select(ElectricalSymbolVariant)
        .where(ElectricalSymbolVariant.perceptual_hash.is_not(None))
        .order_by(ElectricalSymbolVariant.created_at.desc())
        .limit(200)
    ).all()
    for row in rows:
        if not hashes_look_similar(perceptual_hash, row.perceptual_hash):
            continue
        if labels_match(label, row.legend_label) or labels_match(label, row.symbol_description):
            return row
    return None


def _existing_observation(
    db: Session,
    document_id: UUID,
    page_number: int,
    normalized: str,
    image_hash: str | None,
) -> LegendObservation | None:
    query = select(LegendObservation).where(
        LegendObservation.document_id == document_id,
        LegendObservation.page_number == page_number,
        LegendObservation.normalized_label == normalized,
    )
    if image_hash is None:
        query = query.where(LegendObservation.symbol_image_hash.is_(None))
    else:
        query = query.where(LegendObservation.symbol_image_hash == image_hash)
    return db.scalar(query)


def record_legend_entry(
    db: Session,
    *,
    job_id: str,
    label: str,
    category: str | None,
    description: str | None = None,
    symbol_code: str | None = None,
    page_number: int,
    sheet_number: str | None = None,
    legend_title: str | None = None,
    image_path: str | None = None,
    svg_path: str | None = None,
    confidence: float | None = None,
    default_unit: str | None = None,
) -> LegendRecord:
    """Store what this drawing showed, and reuse canonical knowledge when the meaning agrees."""
    document_id = UUID(job_id)
    original = (label or description or "").strip()
    normalized = normalize_label(original)
    raster_absolute = _resolve_image(image_path)
    svg_absolute = _resolve_image(svg_path)
    # Prefer PNG/JPEG for hashing; fall back to SVG rasterized by MuPDF.
    hash_source = raster_absolute or svg_absolute
    stored_raster = storage_key_for(raster_absolute) if raster_absolute is not None else image_path
    stored_svg = storage_key_for(svg_absolute) if svg_absolute is not None else svg_path
    # Prefer raster for symbol_image_path — OpenAI vision cannot consume SVG bytes as PNG.
    stored_image = stored_raster or stored_svg
    fingerprints = fingerprint_image(hash_source) if hash_source is not None else None
    image_hash = fingerprints[0] if fingerprints else None
    perceptual_hash = fingerprints[1] if fingerprints else None
    media = {
        "format": "png" if stored_raster else ("svg" if stored_svg else None),
        "svg_path": stored_svg,
        "raster_path": stored_raster,
    }
    existing = _existing_observation(db, document_id, page_number, normalized, image_hash)
    if existing is not None:
        return LegendRecord(existing, created_concept=False, created_variant=False)

    electrical = is_electrical_legend_entry(original, category)
    concept: ElectricalSymbolConcept | None = None
    variant: ElectricalSymbolVariant | None = None
    created_concept = False
    created_variant = False
    status = "pending"
    detected_category = category

    if electrical:
        meaning = description or original
        exact_variant = _variant_by_hash(db, image_hash)
        # Exact same image + same name already exists: reuse it, do not create another variant.
        if exact_variant is not None and labels_match(meaning, exact_variant.legend_label):
            concept = db.get(ElectricalSymbolConcept, exact_variant.symbol_concept_id)
            variant = exact_variant
            status = "legend_extracted"
        elif exact_variant is not None and not labels_match(meaning, exact_variant.legend_label):
            concept_id = exact_variant.symbol_concept_id
            concept = db.get(ElectricalSymbolConcept, concept_id)
            variant = exact_variant
            status = "needs_review"
        else:
            concept, created_concept = get_or_create_concept(
                db,
                original,
                category or "electrical",
                component_type=get_or_create_component_type(
                    db,
                    original,
                    category or "electrical",
                    default_unit=default_unit,
                    description=description,
                ),
                description=description,
                default_unit=default_unit,
            )
            duplicate_name_image = _variant_with_name_and_hash(db, concept.id, image_hash)
            if duplicate_name_image is not None:
                variant = duplicate_name_image
                status = "legend_extracted"
            else:
                similar = _similar_variant(db, perceptual_hash, original)
                if similar is not None and similar.symbol_concept_id != concept.id:
                    variant = None
                    status = "needs_review"
                else:
                    variant, created_variant = _add_variant(
                        db,
                        concept=concept,
                        label=original,
                        description=description,
                        symbol_code=symbol_code,
                        image_path=stored_image,
                        image_hash=image_hash,
                        perceptual_hash=perceptual_hash,
                        document_id=document_id,
                        page_number=page_number,
                        sheet_number=sheet_number,
                        confidence=confidence,
                        media=media,
                    )
                    status = "legend_extracted"
    observation = LegendObservation(
        document_id=document_id,
        page_number=page_number,
        sheet_number=sheet_number,
        legend_title=catalog_label(legend_title or "", limit=_OBSERVATION_LABEL_MAX) or None,
        symbol_concept_id=concept.id if concept is not None else None,
        symbol_variant_id=variant.id if variant is not None else None,
        original_label=catalog_label(original, limit=_OBSERVATION_LABEL_MAX) or "unknown",
        normalized_label=catalog_label(normalized, limit=_OBSERVATION_LABEL_MAX) or "unknown",
        original_symbol_code=catalog_label(symbol_code or "", limit=80) or None,
        detected_category=catalog_label(detected_category or "", limit=120) or None,
        detected_description=description,
        is_electrical=electrical,
        symbol_image_path=stored_image,
        symbol_image_hash=image_hash,
        perceptual_hash=perceptual_hash,
        extraction_confidence=_decimal(confidence),
        verification_status=status,
    )
    if not _savepoint_add(db, observation):
        observation = _existing_observation(db, document_id, page_number, normalized, image_hash)
    return LegendRecord(observation, created_concept=created_concept, created_variant=created_variant)


def _resolve_image(image_path: str | None) -> Path | None:
    if not image_path:
        return None
    absolute = absolute_image_path(image_path)
    if absolute is not None:
        return absolute
    candidate = Path(image_path)
    return candidate if candidate.is_file() else None


def _add_variant(
    db: Session,
    *,
    concept: ElectricalSymbolConcept,
    label: str,
    description: str | None,
    symbol_code: str | None,
    image_path: str | None,
    image_hash: str | None,
    perceptual_hash: str | None,
    document_id: UUID,
    page_number: int,
    sheet_number: str | None,
    confidence: float | None,
    media: dict | None = None,
) -> tuple[ElectricalSymbolVariant, bool]:
    if image_hash:
        existing = _variant_by_hash(db, image_hash)
        if existing is not None:
            return existing, False
    row = ElectricalSymbolVariant(
        symbol_concept_id=concept.id,
        symbol_code=catalog_label(symbol_code or "", limit=80) or None,
        legend_label=catalog_label(label, limit=_VARIANT_LABEL_MAX) or "unknown",
        symbol_description=description,
        symbol_image_path=image_path,
        symbol_image_hash=image_hash,
        perceptual_hash=perceptual_hash,
        normalized_symbol_data=media or {},
        source_document_id=document_id,
        source_page_number=page_number,
        source_sheet_number=sheet_number,
        recognition_confidence=_decimal(confidence),
        verification_status="legend_extracted",
    )
    if _savepoint_add(db, row):
        return row, True
    found = _variant_by_hash(db, image_hash)
    return (found if found is not None else row), False


def confirmed_feedback(db: Session, limit: int = 20) -> list[ElectricalKnowledgeFeedback]:
    return list(
        db.scalars(
            select(ElectricalKnowledgeFeedback)
            .where(ElectricalKnowledgeFeedback.review_status == "confirmed")
            .order_by(ElectricalKnowledgeFeedback.created_at.desc())
            .limit(limit)
        ).all()
    )


def trusted_variants(db: Session, limit: int = 20) -> list[ElectricalSymbolVariant]:
    return list(
        db.scalars(
            select(ElectricalSymbolVariant)
            .where(ElectricalSymbolVariant.verification_status.in_(("legend_extracted", "confirmed")))
            .order_by(ElectricalSymbolVariant.created_at.desc())
            .limit(limit)
        ).all()
    )
