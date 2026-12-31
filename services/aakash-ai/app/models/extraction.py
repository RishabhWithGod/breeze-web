"""Reusable electrical knowledge and PDF-specific extraction records.

Canonical component types, symbol concepts, and symbol variants outlive any
single drawing. Jobs, legend observations, extracted components, placements,
and cable routes belong to the PDF that produced them.
"""

import uuid
from datetime import datetime
from decimal import Decimal
from typing import Any

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    Numeric,
    String,
    Text,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.db.session import Base

QUANTITY_METHODS = ("extracted", "calculated", "estimated", "unknown")
LENGTH_METHODS = (
    "specified",
    "calculated_from_dimensions",
    "calculated_from_scale",
    "estimated",
    "unknown",
)
REVIEW_STATUSES = ("pending", "confirmed", "rejected", "needs_review", "legend_extracted")
JOB_STATUSES = ("queued", "processing", "completed", "failed")


class ElectricalComponentType(Base):
    __tablename__ = "electrical_component_types"
    __table_args__ = (
        Index("uq_component_types_normalized_name", "normalized_name", unique=True),
        Index("ix_component_types_category_active", "category", "is_active"),
    )

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(String(200), nullable=False)
    normalized_name: Mapped[str] = mapped_column(String(200), nullable=False)
    category: Mapped[str] = mapped_column(String(120), nullable=False)
    subcategory: Mapped[str | None] = mapped_column(String(120))
    description: Mapped[str | None] = mapped_column(Text)
    default_unit: Mapped[str | None] = mapped_column(String(40))
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("true"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now()
    )


class ElectricalSymbolConcept(Base):
    __tablename__ = "electrical_symbol_concepts"
    __table_args__ = (
        Index("uq_symbol_concepts_normalized_name", "normalized_name", unique=True),
        Index("ix_symbol_concepts_component_type", "component_type_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    component_type_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("electrical_component_types.id", ondelete="SET NULL")
    )
    canonical_name: Mapped[str] = mapped_column(String(200), nullable=False)
    normalized_name: Mapped[str] = mapped_column(String(200), nullable=False)
    description: Mapped[str | None] = mapped_column(Text)
    category: Mapped[str] = mapped_column(String(120), nullable=False)
    subcategory: Mapped[str | None] = mapped_column(String(120))
    default_unit: Mapped[str | None] = mapped_column(String(40))
    recognition_notes: Mapped[str | None] = mapped_column(Text)
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("true"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now()
    )


class ElectricalSymbolVariant(Base):
    __tablename__ = "electrical_symbol_variants"
    __table_args__ = (
        CheckConstraint(
            "recognition_confidence IS NULL OR (recognition_confidence >= 0 AND recognition_confidence <= 1)",
            name="ck_symbol_variants_confidence",
        ),
        CheckConstraint(
            f"verification_status IN {REVIEW_STATUSES}",
            name="ck_symbol_variants_verification_status",
        ),
        Index("ix_symbol_variants_concept", "symbol_concept_id"),
        Index("ix_symbol_variants_perceptual_hash", "perceptual_hash"),
        Index(
            "uq_symbol_variants_image_hash",
            "symbol_image_hash",
            unique=True,
            postgresql_where=text("symbol_image_hash IS NOT NULL"),
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    symbol_concept_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("electrical_symbol_concepts.id", ondelete="RESTRICT"), nullable=False
    )
    symbol_code: Mapped[str | None] = mapped_column(String(80))
    legend_label: Mapped[str] = mapped_column(String(240), nullable=False)
    symbol_description: Mapped[str | None] = mapped_column(Text)
    symbol_image_path: Mapped[str | None] = mapped_column(String(1024))
    symbol_image_hash: Mapped[str | None] = mapped_column(String(64))
    perceptual_hash: Mapped[str | None] = mapped_column(String(64))
    normalized_symbol_data: Mapped[dict[str, Any]] = mapped_column(
        JSONB, nullable=False, server_default=text("'{}'::jsonb")
    )
    source_document_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("electrical_extraction_jobs.id", ondelete="SET NULL")
    )
    source_page_number: Mapped[int | None] = mapped_column(Integer)
    source_sheet_number: Mapped[str | None] = mapped_column(String(80))
    recognition_confidence: Mapped[Decimal | None] = mapped_column(Numeric(5, 4))
    verification_status: Mapped[str] = mapped_column(String(32), nullable=False, server_default="pending")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now()
    )


class ElectricalExtractionJob(Base):
    __tablename__ = "electrical_extraction_jobs"
    __table_args__ = (
        CheckConstraint(
            f"processing_status IN {JOB_STATUSES}",
            name="ck_extraction_jobs_processing_status",
        ),
        CheckConstraint("file_size >= 0", name="ck_extraction_jobs_file_size"),
        Index("ix_elec_jobs_status_created", "processing_status", "created_at"),
        Index("ix_elec_jobs_file_hash", "file_hash"),
    )

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    original_filename: Mapped[str] = mapped_column(String(512), nullable=False)
    file_path: Mapped[str] = mapped_column(String(1024), nullable=False)
    file_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    file_size: Mapped[int] = mapped_column(BigInteger, nullable=False)
    total_pages: Mapped[int | None] = mapped_column(Integer)
    processing_status: Mapped[str] = mapped_column(String(20), nullable=False, server_default="queued")
    model_name: Mapped[str | None] = mapped_column(String(160))
    error_code: Mapped[str | None] = mapped_column(String(100))
    error_message: Mapped[str | None] = mapped_column(Text)
    developer_error_message: Mapped[str | None] = mapped_column(Text)
    result_json: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    # OpenAI token/cost summary for this job. Served only via the token-usage API, never in result JSON.
    token_usage: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    # Smart enhancement lineage: new job points at the prior extraction it improved.
    parent_job_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("electrical_extraction_jobs.id", ondelete="SET NULL")
    )
    enhancement_query: Mapped[str | None] = mapped_column(Text)
    enhancement_status: Mapped[str | None] = mapped_column(String(40))
    enhancement_metadata: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    legend_found: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("false"))
    historical_knowledge_used: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("false"))
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now()
    )


class OpenAITokenLimit(Base):
    """Soft per-stage OpenAI token budgets for operators (does not abort extraction)."""

    __tablename__ = "openai_token_limits"
    __table_args__ = (CheckConstraint("max_tokens >= 0", name="ck_openai_token_limits_max_tokens"),)

    category: Mapped[str] = mapped_column(String(64), primary_key=True)
    max_tokens: Mapped[int] = mapped_column(BigInteger, nullable=False)
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("true"))
    description: Mapped[str | None] = mapped_column(Text)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now()
    )


class LegendObservation(Base):
    __tablename__ = "legend_observations"
    __table_args__ = (
        CheckConstraint(
            "extraction_confidence IS NULL OR (extraction_confidence >= 0 AND extraction_confidence <= 1)",
            name="ck_legend_observations_confidence",
        ),
        CheckConstraint(
            f"verification_status IN {REVIEW_STATUSES}",
            name="ck_legend_observations_verification_status",
        ),
        Index("ix_legend_observations_document", "document_id", "page_number"),
        Index(
            "uq_legend_observations_exact_image",
            "document_id",
            "page_number",
            "normalized_label",
            "symbol_image_hash",
            unique=True,
            postgresql_where=text("symbol_image_hash IS NOT NULL"),
        ),
        Index(
            "uq_legend_observations_exact_label",
            "document_id",
            "page_number",
            "normalized_label",
            unique=True,
            postgresql_where=text("symbol_image_hash IS NULL"),
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    document_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("electrical_extraction_jobs.id", ondelete="CASCADE"), nullable=False
    )
    page_number: Mapped[int] = mapped_column(Integer, nullable=False)
    sheet_number: Mapped[str | None] = mapped_column(String(80))
    legend_title: Mapped[str | None] = mapped_column(String(240))
    symbol_concept_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("electrical_symbol_concepts.id", ondelete="SET NULL")
    )
    symbol_variant_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("electrical_symbol_variants.id", ondelete="SET NULL")
    )
    original_label: Mapped[str] = mapped_column(String(240), nullable=False)
    normalized_label: Mapped[str] = mapped_column(String(240), nullable=False)
    original_symbol_code: Mapped[str | None] = mapped_column(String(80))
    detected_category: Mapped[str | None] = mapped_column(String(120))
    detected_description: Mapped[str | None] = mapped_column(Text)
    is_electrical: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=text("false"))
    symbol_image_path: Mapped[str | None] = mapped_column(String(1024))
    symbol_image_hash: Mapped[str | None] = mapped_column(String(64))
    perceptual_hash: Mapped[str | None] = mapped_column(String(64))
    extraction_confidence: Mapped[Decimal | None] = mapped_column(Numeric(5, 4))
    verification_status: Mapped[str] = mapped_column(String(32), nullable=False, server_default="pending")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, server_default=func.now())


class ExtractedElectricalComponent(Base):
    __tablename__ = "extracted_electrical_components"
    __table_args__ = (
        CheckConstraint("quantity IS NULL OR quantity >= 0", name="ck_extracted_components_quantity"),
        CheckConstraint(
            f"quantity_method IN {QUANTITY_METHODS}",
            name="ck_extracted_components_quantity_method",
        ),
        CheckConstraint(
            "confidence IS NULL OR (confidence >= 0 AND confidence <= 1)",
            name="ck_extracted_components_confidence",
        ),
        Index("ix_extracted_components_job", "job_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    job_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("electrical_extraction_jobs.id", ondelete="CASCADE"), nullable=False
    )
    component_type_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("electrical_component_types.id", ondelete="SET NULL")
    )
    symbol_concept_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("electrical_symbol_concepts.id", ondelete="SET NULL")
    )
    symbol_variant_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("electrical_symbol_variants.id", ondelete="SET NULL")
    )
    component_name: Mapped[str] = mapped_column(String(240), nullable=False)
    component_category: Mapped[str | None] = mapped_column(String(120))
    component_type: Mapped[str | None] = mapped_column(String(160))
    original_drawing_label: Mapped[str | None] = mapped_column(String(240))
    technical_specifications: Mapped[dict[str, Any]] = mapped_column(
        JSONB, nullable=False, server_default=text("'{}'::jsonb")
    )
    quantity: Mapped[Decimal | None] = mapped_column(Numeric(18, 4))
    unit: Mapped[str | None] = mapped_column(String(40))
    quantity_method: Mapped[str] = mapped_column(String(24), nullable=False, server_default="unknown")
    confidence: Mapped[Decimal | None] = mapped_column(Numeric(5, 4))
    source_page_number: Mapped[int | None] = mapped_column(Integer)
    source_sheet_number: Mapped[str | None] = mapped_column(String(80))
    source_reference: Mapped[str | None] = mapped_column(String(240))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now()
    )


class ElectricalComponentPlacement(Base):
    __tablename__ = "electrical_component_placements"
    __table_args__ = (
        CheckConstraint(
            "(x_coordinate IS NULL OR (x_coordinate >= 0 AND x_coordinate <= 1))"
            " AND (y_coordinate IS NULL OR (y_coordinate >= 0 AND y_coordinate <= 1))",
            name="ck_placements_normalized_coordinates",
        ),
        CheckConstraint(
            "position_confidence IS NULL OR (position_confidence >= 0 AND position_confidence <= 1)",
            name="ck_placements_confidence",
        ),
        Index("ix_placements_component", "extracted_component_id"),
        Index("ix_placements_job_page", "job_id", "page_number"),
    )

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    extracted_component_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("extracted_electrical_components.id", ondelete="CASCADE"), nullable=False
    )
    job_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("electrical_extraction_jobs.id", ondelete="CASCADE"), nullable=False
    )
    page_number: Mapped[int] = mapped_column(Integer, nullable=False)
    sheet_number: Mapped[str | None] = mapped_column(String(80))
    floor_name: Mapped[str | None] = mapped_column(String(120))
    room_name: Mapped[str | None] = mapped_column(String(160))
    room_number: Mapped[str | None] = mapped_column(String(80))
    x_coordinate: Mapped[Decimal | None] = mapped_column(Numeric(10, 6))
    y_coordinate: Mapped[Decimal | None] = mapped_column(Numeric(10, 6))
    coordinate_system: Mapped[str | None] = mapped_column(String(40))
    bounding_box: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    drawing_scale: Mapped[str | None] = mapped_column(String(40))
    world_x: Mapped[Decimal | None] = mapped_column(Numeric(18, 4))
    world_y: Mapped[Decimal | None] = mapped_column(Numeric(18, 4))
    position_confidence: Mapped[Decimal | None] = mapped_column(Numeric(5, 4))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, server_default=func.now())


class ElectricalCableRoute(Base):
    __tablename__ = "electrical_cable_routes"
    __table_args__ = (
        CheckConstraint("length IS NULL OR length >= 0", name="ck_cable_routes_length"),
        CheckConstraint(
            f"length_method IN {LENGTH_METHODS}",
            name="ck_cable_routes_length_method",
        ),
        CheckConstraint(
            "confidence IS NULL OR (confidence >= 0 AND confidence <= 1)",
            name="ck_cable_routes_confidence",
        ),
        Index("ix_cable_routes_job", "job_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    job_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("electrical_extraction_jobs.id", ondelete="CASCADE"), nullable=False
    )
    component_type_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("electrical_component_types.id", ondelete="SET NULL")
    )
    route_name: Mapped[str] = mapped_column(String(240), nullable=False)
    route_type: Mapped[str | None] = mapped_column(String(80))
    cable_type: Mapped[str | None] = mapped_column(String(120))
    cable_size: Mapped[str | None] = mapped_column(String(80))
    number_of_cores: Mapped[int | None] = mapped_column(Integer)
    from_component_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("extracted_electrical_components.id", ondelete="SET NULL")
    )
    to_component_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("extracted_electrical_components.id", ondelete="SET NULL")
    )
    route_points: Mapped[list[Any]] = mapped_column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))
    length: Mapped[Decimal | None] = mapped_column(Numeric(18, 4))
    length_unit: Mapped[str | None] = mapped_column(String(40))
    length_method: Mapped[str] = mapped_column(String(40), nullable=False, server_default="unknown")
    source_page_number: Mapped[int | None] = mapped_column(Integer)
    source_sheet_number: Mapped[str | None] = mapped_column(String(80))
    confidence: Mapped[Decimal | None] = mapped_column(Numeric(5, 4))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now()
    )


class ElectricalExtractionBoard(Base):
    """Panelboard / switchboard detected for one extraction job."""

    __tablename__ = "electrical_extraction_boards"
    __table_args__ = (
        Index("ix_extraction_boards_job", "job_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    job_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("electrical_extraction_jobs.id", ondelete="CASCADE"), nullable=False
    )
    board_key: Mapped[str] = mapped_column(String(40), nullable=False)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    kind: Mapped[str] = mapped_column(String(40), nullable=False, server_default="panelboard")
    page_number: Mapped[int | None] = mapped_column(Integer)
    sheet_number: Mapped[str | None] = mapped_column(String(80))
    circuit_numbers: Mapped[list[Any]] = mapped_column(JSONB, nullable=False, server_default=text("'[]'::jsonb"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, server_default=func.now())


class ElectricalExtractionCircuit(Base):
    """Circuit row detected for one extraction job."""

    __tablename__ = "electrical_extraction_circuits"
    __table_args__ = (
        Index("ix_extraction_circuits_job", "job_id"),
        Index("ix_extraction_circuits_board", "board_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    job_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("electrical_extraction_jobs.id", ondelete="CASCADE"), nullable=False
    )
    board_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("electrical_extraction_boards.id", ondelete="SET NULL")
    )
    circuit_key: Mapped[str] = mapped_column(String(40), nullable=False)
    circuit_number: Mapped[str] = mapped_column(String(40), nullable=False)
    board_name: Mapped[str | None] = mapped_column(String(120))
    description: Mapped[str | None] = mapped_column(String(240))
    breaker: Mapped[str | None] = mapped_column(String(40))
    wire: Mapped[str | None] = mapped_column(String(80))
    page_number: Mapped[int | None] = mapped_column(Integer)
    sheet_number: Mapped[str | None] = mapped_column(String(80))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, server_default=func.now())


class ElectricalExtractionBoqItem(Base):
    """Bill-of-quantity line stored for one extraction job."""

    __tablename__ = "electrical_extraction_boq_items"
    __table_args__ = (
        Index("ix_extraction_boq_job", "job_id"),
        CheckConstraint(
            f"quantity_method IN {QUANTITY_METHODS}",
            name="ck_extraction_boq_quantity_method",
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    job_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("electrical_extraction_jobs.id", ondelete="CASCADE"), nullable=False
    )
    item_key: Mapped[str] = mapped_column(String(40), nullable=False)
    description: Mapped[str] = mapped_column(String(240), nullable=False)
    category: Mapped[str] = mapped_column(String(120), nullable=False)
    quantity: Mapped[Decimal | None] = mapped_column(Numeric(18, 4))
    unit: Mapped[str | None] = mapped_column(String(40))
    quantity_method: Mapped[str] = mapped_column(String(24), nullable=False, server_default="unknown")
    unit_rate: Mapped[Decimal | None] = mapped_column(Numeric(18, 4))
    rate_unit: Mapped[str | None] = mapped_column(String(40))
    source_page_number: Mapped[int | None] = mapped_column(Integer)
    source_sheet_number: Mapped[str | None] = mapped_column(String(80))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, server_default=func.now())


class ElectricalKnowledgeFeedback(Base):
    __tablename__ = "electrical_knowledge_feedback"
    __table_args__ = (
        CheckConstraint(
            f"review_status IN {REVIEW_STATUSES}",
            name="ck_knowledge_feedback_review_status",
        ),
        Index("ix_knowledge_feedback_status", "review_status", "created_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    symbol_variant_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("electrical_symbol_variants.id", ondelete="RESTRICT")
    )
    source_document_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("electrical_extraction_jobs.id", ondelete="SET NULL")
    )
    original_ai_interpretation: Mapped[dict[str, Any]] = mapped_column(
        JSONB, nullable=False, server_default=text("'{}'::jsonb")
    )
    verified_interpretation: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    corrected_component_type_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("electrical_component_types.id", ondelete="SET NULL")
    )
    review_status: Mapped[str] = mapped_column(String(32), nullable=False, server_default="pending")
    review_notes: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now(), onupdate=func.now()
    )


class ElectricalKnowledgeEmbedding(Base):
    """Reusable vector for one normalized knowledge text and embedding model."""

    __tablename__ = "electrical_knowledge_embeddings"
    __table_args__ = (
        UniqueConstraint("content_hash", "embedding_model", name="uq_knowledge_embeddings_hash_model"),
        Index("ix_knowledge_embeddings_model_hash", "embedding_model", "content_hash"),
    )

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    content_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    embedding_model: Mapped[str] = mapped_column(String(80), nullable=False)
    dimensions: Mapped[int] = mapped_column(Integer, nullable=False)
    embedding: Mapped[list[Any]] = mapped_column(JSONB, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, server_default=func.now())
