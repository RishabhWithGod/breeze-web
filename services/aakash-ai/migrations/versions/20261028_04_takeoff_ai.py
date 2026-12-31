"""Takeoff, measurement evidence, AI provenance, and review audit trail.

Revision ID: 20261028_04_takeoff_ai
Revises: 20261028_03_catalog_pricing
"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = "20261028_04_takeoff_ai"
down_revision: Union[str, None] = "20261028_03_catalog_pricing"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

def upgrade() -> None:
    op.create_table("takeoff_runs",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("project_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("projects.id", ondelete="CASCADE"), nullable=False),
        sa.Column("document_set_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("document_sets.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("run_number", sa.Integer(), nullable=False),
        sa.Column("status", sa.String(24), server_default="draft", nullable=False),
        sa.Column("scope_notes", sa.Text()),
        sa.Column("settings", postgresql.JSONB(), server_default=sa.text("'{}'::jsonb"), nullable=False),
        sa.Column("created_by", postgresql.UUID(as_uuid=True), sa.ForeignKey("users.id", ondelete="SET NULL")),
        sa.Column("started_at", sa.DateTime(timezone=True)),
        sa.Column("completed_at", sa.DateTime(timezone=True)),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.CheckConstraint("status IN ('draft','queued','processing','review_required','completed','failed','cancelled')", name="ck_takeoff_runs_status"),
        sa.CheckConstraint("run_number >= 1", name="ck_takeoff_runs_run_number"),
        sa.UniqueConstraint("project_id", "run_number", name="uq_takeoff_runs_project_number"))
    op.create_index("ix_takeoff_runs_project_status", "takeoff_runs", ["project_id", "status"])

    op.create_table("takeoff_items",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("takeoff_run_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("takeoff_runs.id", ondelete="CASCADE"), nullable=False),
        sa.Column("catalog_item_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("catalog_items.id", ondelete="RESTRICT")),
        sa.Column("item_code", sa.String(100)), sa.Column("description", sa.String(500), nullable=False),
        sa.Column("quantity", sa.Numeric(18,4), nullable=False),
        sa.Column("unit_of_measure_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("units_of_measure.id", ondelete="RESTRICT")),
        sa.Column("measurement_type", sa.String(24), server_default="count", nullable=False),
        sa.Column("confidence", sa.Numeric(5,4)),
        sa.Column("status", sa.String(24), server_default="proposed", nullable=False),
        sa.Column("is_ai_generated", sa.Boolean(), server_default=sa.text("false"), nullable=False),
        sa.Column("attributes", postgresql.JSONB(), server_default=sa.text("'{}'::jsonb"), nullable=False),
        sa.Column("reviewer_notes", sa.Text()),
        sa.Column("reviewed_by", postgresql.UUID(as_uuid=True), sa.ForeignKey("users.id", ondelete="SET NULL")),
        sa.Column("reviewed_at", sa.DateTime(timezone=True)),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.CheckConstraint("status IN ('proposed','needs_review','approved','rejected','superseded')", name="ck_takeoff_items_status"),
        sa.CheckConstraint("quantity >= 0", name="ck_takeoff_items_quantity_nonnegative"),
        sa.CheckConstraint("confidence IS NULL OR (confidence >= 0 AND confidence <= 1)", name="ck_takeoff_items_confidence_range"))
    op.create_index("ix_takeoff_items_run_status", "takeoff_items", ["takeoff_run_id", "status"])
    op.create_index("ix_takeoff_items_catalog_item", "takeoff_items", ["catalog_item_id"])

    op.create_table("takeoff_evidence",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("takeoff_item_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("takeoff_items.id", ondelete="CASCADE"), nullable=False),
        sa.Column("document_page_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("document_pages.id", ondelete="SET NULL")),
        sa.Column("evidence_type", sa.String(24), nullable=False),
        sa.Column("geometry", postgresql.JSONB()), sa.Column("extracted_text", sa.Text()),
        sa.Column("measurement_value", sa.Numeric(18,4)),
        sa.Column("measurement_unit_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("units_of_measure.id", ondelete="RESTRICT")),
        sa.Column("source_metadata", postgresql.JSONB(), server_default=sa.text("'{}'::jsonb"), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.CheckConstraint("evidence_type IN ('bounding_box','polyline','point','text_region','manual_note','measurement','other')", name="ck_takeoff_evidence_type"))
    op.create_index("ix_takeoff_evidence_item", "takeoff_evidence", ["takeoff_item_id"])

    op.create_table("ai_model_runs",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("project_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("projects.id", ondelete="CASCADE"), nullable=False),
        sa.Column("processing_job_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("processing_jobs.id", ondelete="SET NULL")),
        sa.Column("takeoff_run_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("takeoff_runs.id", ondelete="SET NULL")),
        sa.Column("provider", sa.String(80), nullable=False), sa.Column("model_name", sa.String(160), nullable=False),
        sa.Column("model_version", sa.String(100)), sa.Column("prompt_version", sa.String(100)),
        sa.Column("status", sa.String(20), server_default="queued", nullable=False),
        sa.Column("input_hash", sa.String(64)), sa.Column("output_hash", sa.String(64)),
        sa.Column("usage_metadata", postgresql.JSONB(), server_default=sa.text("'{}'::jsonb"), nullable=False),
        sa.Column("error_code", sa.String(100)), sa.Column("error_summary", sa.Text()),
        sa.Column("started_at", sa.DateTime(timezone=True)), sa.Column("completed_at", sa.DateTime(timezone=True)),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.CheckConstraint("status IN ('queued','running','succeeded','failed','cancelled')", name="ck_ai_model_runs_status"))
    op.create_index("ix_ai_model_runs_project_created", "ai_model_runs", ["project_id", "created_at"])

    op.create_table("takeoff_review_events",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("takeoff_item_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("takeoff_items.id", ondelete="CASCADE"), nullable=False),
        sa.Column("actor_user_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("users.id", ondelete="SET NULL")),
        sa.Column("action", sa.String(30), nullable=False), sa.Column("previous_values", postgresql.JSONB()),
        sa.Column("new_values", postgresql.JSONB()), sa.Column("comment", sa.Text()),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False))
    op.create_index("ix_takeoff_review_events_item_created", "takeoff_review_events", ["takeoff_item_id", "created_at"])

def downgrade() -> None:
    op.drop_index("ix_takeoff_review_events_item_created", table_name="takeoff_review_events")
    op.drop_table("takeoff_review_events")
    op.drop_index("ix_ai_model_runs_project_created", table_name="ai_model_runs")
    op.drop_table("ai_model_runs")
    op.drop_index("ix_takeoff_evidence_item", table_name="takeoff_evidence")
    op.drop_table("takeoff_evidence")
    op.drop_index("ix_takeoff_items_catalog_item", table_name="takeoff_items")
    op.drop_index("ix_takeoff_items_run_status", table_name="takeoff_items")
    op.drop_table("takeoff_items")
    op.drop_index("ix_takeoff_runs_project_status", table_name="takeoff_runs")
    op.drop_table("takeoff_runs")
