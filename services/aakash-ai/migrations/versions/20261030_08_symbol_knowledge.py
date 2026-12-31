"""Split reusable electrical knowledge from PDF-specific extraction results.

No catalogue data is inserted. Existing extraction jobs, when present, are
copied onto electrical_extraction_jobs before the previous four tables are
dropped. Canonical symbols are not invented from those old rows.

Revision ID: 20261030_08_symbol_knowledge
Revises: 20261030_07_electrical
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "20261030_08_symbol_knowledge"
down_revision: Union[str, Sequence[str], None] = "20261030_07_electrical"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

NEW_TABLES = (
    "electrical_knowledge_feedback",
    "electrical_cable_routes",
    "electrical_component_placements",
    "extracted_electrical_components",
    "legend_observations",
    "electrical_symbol_variants",
    "electrical_extraction_jobs",
    "electrical_symbol_concepts",
    "electrical_component_types",
)


def _uuid() -> sa.Column:
    return sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False)


def _timestamps() -> list[sa.Column]:
    return [
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
    ]


def upgrade() -> None:
    op.create_table(
        "electrical_component_types",
        _uuid(),
        sa.Column("name", sa.String(200), nullable=False),
        sa.Column("normalized_name", sa.String(200), nullable=False),
        sa.Column("category", sa.String(120), nullable=False),
        sa.Column("subcategory", sa.String(120), nullable=True),
        sa.Column("description", sa.Text(), nullable=True),
        sa.Column("default_unit", sa.String(40), nullable=True),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        *_timestamps(),
    )
    op.create_index("uq_component_types_normalized_name", "electrical_component_types", ["normalized_name"], unique=True)
    op.create_index("ix_component_types_category_active", "electrical_component_types", ["category", "is_active"])

    op.create_table(
        "electrical_symbol_concepts",
        _uuid(),
        sa.Column("component_type_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("canonical_name", sa.String(200), nullable=False),
        sa.Column("normalized_name", sa.String(200), nullable=False),
        sa.Column("description", sa.Text(), nullable=True),
        sa.Column("category", sa.String(120), nullable=False),
        sa.Column("subcategory", sa.String(120), nullable=True),
        sa.Column("default_unit", sa.String(40), nullable=True),
        sa.Column("recognition_notes", sa.Text(), nullable=True),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        *_timestamps(),
        sa.ForeignKeyConstraint(["component_type_id"], ["electrical_component_types.id"], ondelete="SET NULL"),
    )
    op.create_index("uq_symbol_concepts_normalized_name", "electrical_symbol_concepts", ["normalized_name"], unique=True)
    op.create_index("ix_symbol_concepts_component_type", "electrical_symbol_concepts", ["component_type_id"])

    op.create_table(
        "electrical_extraction_jobs",
        _uuid(),
        sa.Column("original_filename", sa.String(512), nullable=False),
        sa.Column("file_path", sa.String(1024), nullable=False),
        sa.Column("file_hash", sa.String(64), nullable=False),
        sa.Column("file_size", sa.BigInteger(), nullable=False),
        sa.Column("total_pages", sa.Integer(), nullable=True),
        sa.Column("processing_status", sa.String(20), nullable=False, server_default="queued"),
        sa.Column("model_name", sa.String(160), nullable=True),
        sa.Column("error_code", sa.String(100), nullable=True),
        sa.Column("error_message", sa.Text(), nullable=True),
        sa.Column("result_json", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column("legend_found", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column("historical_knowledge_used", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("completed_at", sa.DateTime(timezone=True), nullable=True),
        *_timestamps(),
        sa.CheckConstraint(
            "processing_status IN ('queued', 'processing', 'completed', 'failed')",
            name="ck_extraction_jobs_processing_status",
        ),
        sa.CheckConstraint("file_size >= 0", name="ck_extraction_jobs_file_size"),
    )
    op.create_index("ix_elec_jobs_status_created", "electrical_extraction_jobs", ["processing_status", "created_at"])
    op.create_index("ix_elec_jobs_file_hash", "electrical_extraction_jobs", ["file_hash"])

    op.create_table(
        "electrical_symbol_variants",
        _uuid(),
        sa.Column("symbol_concept_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("symbol_code", sa.String(80), nullable=True),
        sa.Column("legend_label", sa.String(240), nullable=False),
        sa.Column("symbol_description", sa.Text(), nullable=True),
        sa.Column("symbol_image_path", sa.String(1024), nullable=True),
        sa.Column("symbol_image_hash", sa.String(64), nullable=True),
        sa.Column("perceptual_hash", sa.String(64), nullable=True),
        sa.Column("normalized_symbol_data", postgresql.JSONB(astext_type=sa.Text()), nullable=False, server_default=sa.text("'{}'::jsonb")),
        sa.Column("source_document_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("source_page_number", sa.Integer(), nullable=True),
        sa.Column("source_sheet_number", sa.String(80), nullable=True),
        sa.Column("recognition_confidence", sa.Numeric(5, 4), nullable=True),
        sa.Column("verification_status", sa.String(32), nullable=False, server_default="pending"),
        *_timestamps(),
        sa.CheckConstraint(
            "recognition_confidence IS NULL OR (recognition_confidence >= 0 AND recognition_confidence <= 1)",
            name="ck_symbol_variants_confidence",
        ),
        sa.CheckConstraint(
            "verification_status IN ('pending', 'confirmed', 'rejected', 'needs_review', 'legend_extracted')",
            name="ck_symbol_variants_verification_status",
        ),
        sa.ForeignKeyConstraint(["symbol_concept_id"], ["electrical_symbol_concepts.id"], ondelete="RESTRICT"),
        sa.ForeignKeyConstraint(["source_document_id"], ["electrical_extraction_jobs.id"], ondelete="SET NULL"),
    )
    op.create_index("ix_symbol_variants_concept", "electrical_symbol_variants", ["symbol_concept_id"])
    op.create_index("ix_symbol_variants_perceptual_hash", "electrical_symbol_variants", ["perceptual_hash"])
    op.create_index(
        "uq_symbol_variants_image_hash",
        "electrical_symbol_variants",
        ["symbol_image_hash"],
        unique=True,
        postgresql_where=sa.text("symbol_image_hash IS NOT NULL"),
    )

    op.create_table(
        "legend_observations",
        _uuid(),
        sa.Column("document_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("page_number", sa.Integer(), nullable=False),
        sa.Column("sheet_number", sa.String(80), nullable=True),
        sa.Column("legend_title", sa.String(240), nullable=True),
        sa.Column("symbol_concept_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("symbol_variant_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("original_label", sa.String(240), nullable=False),
        sa.Column("normalized_label", sa.String(240), nullable=False),
        sa.Column("original_symbol_code", sa.String(80), nullable=True),
        sa.Column("detected_category", sa.String(120), nullable=True),
        sa.Column("detected_description", sa.Text(), nullable=True),
        sa.Column("is_electrical", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column("symbol_image_path", sa.String(1024), nullable=True),
        sa.Column("symbol_image_hash", sa.String(64), nullable=True),
        sa.Column("perceptual_hash", sa.String(64), nullable=True),
        sa.Column("extraction_confidence", sa.Numeric(5, 4), nullable=True),
        sa.Column("verification_status", sa.String(32), nullable=False, server_default="pending"),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.CheckConstraint(
            "extraction_confidence IS NULL OR (extraction_confidence >= 0 AND extraction_confidence <= 1)",
            name="ck_legend_observations_confidence",
        ),
        sa.CheckConstraint(
            "verification_status IN ('pending', 'confirmed', 'rejected', 'needs_review', 'legend_extracted')",
            name="ck_legend_observations_verification_status",
        ),
        sa.ForeignKeyConstraint(["document_id"], ["electrical_extraction_jobs.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["symbol_concept_id"], ["electrical_symbol_concepts.id"], ondelete="SET NULL"),
        sa.ForeignKeyConstraint(["symbol_variant_id"], ["electrical_symbol_variants.id"], ondelete="SET NULL"),
    )
    op.create_index("ix_legend_observations_document", "legend_observations", ["document_id", "page_number"])
    op.create_index(
        "uq_legend_observations_exact_image",
        "legend_observations",
        ["document_id", "page_number", "normalized_label", "symbol_image_hash"],
        unique=True,
        postgresql_where=sa.text("symbol_image_hash IS NOT NULL"),
    )
    op.create_index(
        "uq_legend_observations_exact_label",
        "legend_observations",
        ["document_id", "page_number", "normalized_label"],
        unique=True,
        postgresql_where=sa.text("symbol_image_hash IS NULL"),
    )

    op.create_table(
        "extracted_electrical_components",
        _uuid(),
        sa.Column("job_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("component_type_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("symbol_concept_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("symbol_variant_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("component_name", sa.String(240), nullable=False),
        sa.Column("component_category", sa.String(120), nullable=True),
        sa.Column("component_type", sa.String(160), nullable=True),
        sa.Column("original_drawing_label", sa.String(240), nullable=True),
        sa.Column("technical_specifications", postgresql.JSONB(astext_type=sa.Text()), nullable=False, server_default=sa.text("'{}'::jsonb")),
        sa.Column("quantity", sa.Numeric(18, 4), nullable=True),
        sa.Column("unit", sa.String(40), nullable=True),
        sa.Column("quantity_method", sa.String(24), nullable=False, server_default="unknown"),
        sa.Column("confidence", sa.Numeric(5, 4), nullable=True),
        sa.Column("source_page_number", sa.Integer(), nullable=True),
        sa.Column("source_sheet_number", sa.String(80), nullable=True),
        sa.Column("source_reference", sa.String(240), nullable=True),
        *_timestamps(),
        sa.CheckConstraint("quantity IS NULL OR quantity >= 0", name="ck_extracted_components_quantity"),
        sa.CheckConstraint(
            "quantity_method IN ('extracted', 'calculated', 'estimated', 'unknown')",
            name="ck_extracted_components_quantity_method",
        ),
        sa.CheckConstraint(
            "confidence IS NULL OR (confidence >= 0 AND confidence <= 1)",
            name="ck_extracted_components_confidence",
        ),
        sa.ForeignKeyConstraint(["job_id"], ["electrical_extraction_jobs.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["component_type_id"], ["electrical_component_types.id"], ondelete="SET NULL"),
        sa.ForeignKeyConstraint(["symbol_concept_id"], ["electrical_symbol_concepts.id"], ondelete="SET NULL"),
        sa.ForeignKeyConstraint(["symbol_variant_id"], ["electrical_symbol_variants.id"], ondelete="SET NULL"),
    )
    op.create_index("ix_extracted_components_job", "extracted_electrical_components", ["job_id"])

    op.create_table(
        "electrical_component_placements",
        _uuid(),
        sa.Column("extracted_component_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("job_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("page_number", sa.Integer(), nullable=False),
        sa.Column("sheet_number", sa.String(80), nullable=True),
        sa.Column("floor_name", sa.String(120), nullable=True),
        sa.Column("room_name", sa.String(160), nullable=True),
        sa.Column("room_number", sa.String(80), nullable=True),
        sa.Column("x_coordinate", sa.Numeric(10, 6), nullable=True),
        sa.Column("y_coordinate", sa.Numeric(10, 6), nullable=True),
        sa.Column("coordinate_system", sa.String(40), nullable=True),
        sa.Column("bounding_box", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column("drawing_scale", sa.String(40), nullable=True),
        sa.Column("world_x", sa.Numeric(18, 4), nullable=True),
        sa.Column("world_y", sa.Numeric(18, 4), nullable=True),
        sa.Column("position_confidence", sa.Numeric(5, 4), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.CheckConstraint(
            "(x_coordinate IS NULL OR (x_coordinate >= 0 AND x_coordinate <= 1))"
            " AND (y_coordinate IS NULL OR (y_coordinate >= 0 AND y_coordinate <= 1))",
            name="ck_placements_normalized_coordinates",
        ),
        sa.CheckConstraint(
            "position_confidence IS NULL OR (position_confidence >= 0 AND position_confidence <= 1)",
            name="ck_placements_confidence",
        ),
        sa.ForeignKeyConstraint(["extracted_component_id"], ["extracted_electrical_components.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["job_id"], ["electrical_extraction_jobs.id"], ondelete="CASCADE"),
    )
    op.create_index("ix_placements_component", "electrical_component_placements", ["extracted_component_id"])
    op.create_index("ix_placements_job_page", "electrical_component_placements", ["job_id", "page_number"])

    op.create_table(
        "electrical_cable_routes",
        _uuid(),
        sa.Column("job_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("component_type_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("route_name", sa.String(240), nullable=False),
        sa.Column("route_type", sa.String(80), nullable=True),
        sa.Column("cable_type", sa.String(120), nullable=True),
        sa.Column("cable_size", sa.String(80), nullable=True),
        sa.Column("number_of_cores", sa.Integer(), nullable=True),
        sa.Column("from_component_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("to_component_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("route_points", postgresql.JSONB(astext_type=sa.Text()), nullable=False, server_default=sa.text("'[]'::jsonb")),
        sa.Column("length", sa.Numeric(18, 4), nullable=True),
        sa.Column("length_unit", sa.String(40), nullable=True),
        sa.Column("length_method", sa.String(40), nullable=False, server_default="unknown"),
        sa.Column("source_page_number", sa.Integer(), nullable=True),
        sa.Column("source_sheet_number", sa.String(80), nullable=True),
        sa.Column("confidence", sa.Numeric(5, 4), nullable=True),
        *_timestamps(),
        sa.CheckConstraint("length IS NULL OR length >= 0", name="ck_cable_routes_length"),
        sa.CheckConstraint(
            "length_method IN ('specified', 'calculated_from_dimensions', 'calculated_from_scale', 'estimated', 'unknown')",
            name="ck_cable_routes_length_method",
        ),
        sa.CheckConstraint(
            "confidence IS NULL OR (confidence >= 0 AND confidence <= 1)",
            name="ck_cable_routes_confidence",
        ),
        sa.ForeignKeyConstraint(["job_id"], ["electrical_extraction_jobs.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["component_type_id"], ["electrical_component_types.id"], ondelete="SET NULL"),
        sa.ForeignKeyConstraint(["from_component_id"], ["extracted_electrical_components.id"], ondelete="SET NULL"),
        sa.ForeignKeyConstraint(["to_component_id"], ["extracted_electrical_components.id"], ondelete="SET NULL"),
    )
    op.create_index("ix_cable_routes_job", "electrical_cable_routes", ["job_id"])

    op.create_table(
        "electrical_knowledge_feedback",
        _uuid(),
        sa.Column("symbol_variant_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("source_document_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("original_ai_interpretation", postgresql.JSONB(astext_type=sa.Text()), nullable=False, server_default=sa.text("'{}'::jsonb")),
        sa.Column("verified_interpretation", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column("corrected_component_type_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("review_status", sa.String(32), nullable=False, server_default="pending"),
        sa.Column("review_notes", sa.Text(), nullable=True),
        *_timestamps(),
        sa.CheckConstraint(
            "review_status IN ('pending', 'confirmed', 'rejected', 'needs_review', 'legend_extracted')",
            name="ck_knowledge_feedback_review_status",
        ),
        sa.ForeignKeyConstraint(["symbol_variant_id"], ["electrical_symbol_variants.id"], ondelete="RESTRICT"),
        sa.ForeignKeyConstraint(["source_document_id"], ["electrical_extraction_jobs.id"], ondelete="SET NULL"),
        sa.ForeignKeyConstraint(["corrected_component_type_id"], ["electrical_component_types.id"], ondelete="SET NULL"),
    )
    op.create_index("ix_knowledge_feedback_status", "electrical_knowledge_feedback", ["review_status", "created_at"])

    bind = op.get_bind()
    existing = set(sa.inspect(bind).get_table_names())
    if "extraction_jobs" in existing:
        op.execute(
            sa.text(
                """
                INSERT INTO electrical_extraction_jobs (
                    id, original_filename, file_path, file_hash, file_size, total_pages,
                    processing_status, model_name, error_code, error_message, result_json,
                    legend_found, historical_knowledge_used, started_at, completed_at,
                    created_at, updated_at
                )
                SELECT
                    j.id, j.original_filename, j.storage_key, j.checksum_sha256, j.size_bytes,
                    j.page_count, j.status, j.model_name, j.error_code, j.error_message, r.result_json,
                    COALESCE(r.legend_found, false), COALESCE(r.historical_knowledge_used, false),
                    j.started_at, j.completed_at, j.created_at, j.created_at
                FROM extraction_jobs AS j
                LEFT JOIN extraction_results AS r ON r.job_id = j.id
                """
            )
        )
        op.execute(sa.text('DROP TABLE IF EXISTS extraction_examples CASCADE'))
        op.execute(sa.text('DROP TABLE IF EXISTS electrical_symbols CASCADE'))
        op.execute(sa.text('DROP TABLE IF EXISTS extraction_results CASCADE'))
        op.execute(sa.text('DROP TABLE IF EXISTS extraction_jobs CASCADE'))


def downgrade() -> None:
    for name in NEW_TABLES:
        op.drop_table(name)
    op.create_table(
        "extraction_jobs",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("original_filename", sa.String(512), nullable=False),
        sa.Column("storage_key", sa.String(1024), nullable=False),
        sa.Column("checksum_sha256", sa.String(64), nullable=False),
        sa.Column("size_bytes", sa.BigInteger(), nullable=False),
        sa.Column("status", sa.String(20), nullable=False, server_default="queued"),
        sa.Column("page_count", sa.Integer(), nullable=True),
        sa.Column("model_name", sa.String(160), nullable=True),
        sa.Column("error_code", sa.String(100), nullable=True),
        sa.Column("error_message", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("completed_at", sa.DateTime(timezone=True), nullable=True),
        sa.CheckConstraint("status IN ('queued', 'processing', 'completed', 'failed')", name="ck_extraction_jobs_status"),
        sa.CheckConstraint("size_bytes >= 0", name="ck_extraction_jobs_size_bytes"),
        sa.UniqueConstraint("storage_key", name="uq_extraction_jobs_storage_key"),
    )
    op.create_table(
        "extraction_results",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("job_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("result_json", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("legend_found", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column("historical_knowledge_used", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.ForeignKeyConstraint(["job_id"], ["extraction_jobs.id"], ondelete="CASCADE"),
        sa.UniqueConstraint("job_id", name="uq_extraction_results_job_id"),
    )
    op.create_table(
        "electrical_symbols",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("symbol_code", sa.String(80), nullable=True),
        sa.Column("description", sa.Text(), nullable=False),
        sa.Column("category", sa.String(80), nullable=False),
        sa.Column("component_type", sa.String(160), nullable=True),
        sa.Column("specifications", postgresql.JSONB(astext_type=sa.Text()), nullable=False, server_default=sa.text("'{}'::jsonb")),
        sa.Column("image_path", sa.String(1024), nullable=True),
        sa.Column("source_job_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("source_filename", sa.String(512), nullable=True),
        sa.Column("source_page", sa.Integer(), nullable=True),
        sa.Column("sheet_number", sa.String(80), nullable=True),
        sa.Column("confidence", sa.Numeric(5, 4), nullable=True),
        sa.Column("normalized_key", sa.String(240), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.ForeignKeyConstraint(["source_job_id"], ["extraction_jobs.id"], ondelete="SET NULL"),
    )
    op.create_table(
        "extraction_examples",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("symbol_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("source_job_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("image_path", sa.String(1024), nullable=True),
        sa.Column("ai_interpretation", postgresql.JSONB(astext_type=sa.Text()), nullable=False, server_default=sa.text("'{}'::jsonb")),
        sa.Column("verified_interpretation", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column("component_category", sa.String(80), nullable=True),
        sa.Column("component_type", sa.String(160), nullable=True),
        sa.Column("source_page", sa.Integer(), nullable=True),
        sa.Column("source_filename", sa.String(512), nullable=True),
        sa.Column("review_status", sa.String(20), nullable=False, server_default="pending"),
        sa.Column("confidence", sa.Numeric(5, 4), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.ForeignKeyConstraint(["symbol_id"], ["electrical_symbols.id"], ondelete="SET NULL"),
        sa.ForeignKeyConstraint(["source_job_id"], ["extraction_jobs.id"], ondelete="SET NULL"),
    )
