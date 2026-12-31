"""Estimates, immutable version records, cost snapshots, and approvals.

Revision ID: 20261028_05_estimates
Revises: 20261028_04_takeoff_ai
"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = "20261028_05_estimates"
down_revision: Union[str, None] = "20261028_04_takeoff_ai"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "estimates",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("organization_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("organizations.id", ondelete="RESTRICT"), nullable=False),
        sa.Column("project_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("projects.id", ondelete="CASCADE"), nullable=False),
        sa.Column("estimate_number", sa.String(80), nullable=False),
        sa.Column("title", sa.String(240), nullable=False),
        sa.Column("description", sa.Text()),
        sa.Column("status", sa.String(24), server_default="draft", nullable=False),
        sa.Column("created_by", postgresql.UUID(as_uuid=True), sa.ForeignKey("users.id", ondelete="SET NULL")),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.Column("archived_at", sa.DateTime(timezone=True)),
        sa.CheckConstraint("status IN ('draft','active','archived')", name="ck_estimates_status"),
        sa.UniqueConstraint("organization_id", "estimate_number", name="uq_estimates_org_number"),
    )
    op.create_index("ix_estimates_project_status", "estimates", ["project_id", "status"])
    op.create_index("ix_estimates_org_created", "estimates", ["organization_id", "created_at"])

    op.create_table(
        "estimate_versions",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("estimate_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("estimates.id", ondelete="CASCADE"), nullable=False),
        sa.Column("version_number", sa.Integer(), nullable=False),
        sa.Column("status", sa.String(24), server_default="draft", nullable=False),
        sa.Column("currency_code", sa.String(3), server_default="INR", nullable=False),
        sa.Column("tax_rate", sa.Numeric(7,4), server_default="0", nullable=False),
        sa.Column("overhead_rate", sa.Numeric(7,4), server_default="0", nullable=False),
        sa.Column("profit_margin_rate", sa.Numeric(7,4), server_default="0", nullable=False),
        sa.Column("discount_amount", sa.Numeric(18,4), server_default="0", nullable=False),
        sa.Column("subtotal_material", sa.Numeric(18,4), server_default="0", nullable=False),
        sa.Column("subtotal_labor", sa.Numeric(18,4), server_default="0", nullable=False),
        sa.Column("subtotal_equipment", sa.Numeric(18,4), server_default="0", nullable=False),
        sa.Column("subtotal_other", sa.Numeric(18,4), server_default="0", nullable=False),
        sa.Column("tax_amount", sa.Numeric(18,4), server_default="0", nullable=False),
        sa.Column("total_amount", sa.Numeric(18,4), server_default="0", nullable=False),
        sa.Column("assumptions", postgresql.JSONB(), server_default=sa.text("'{}'::jsonb"), nullable=False),
        sa.Column("source_takeoff_run_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("takeoff_runs.id", ondelete="SET NULL")),
        sa.Column("created_by", postgresql.UUID(as_uuid=True), sa.ForeignKey("users.id", ondelete="SET NULL")),
        sa.Column("finalized_by", postgresql.UUID(as_uuid=True), sa.ForeignKey("users.id", ondelete="SET NULL")),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.Column("finalized_at", sa.DateTime(timezone=True)),
        sa.Column("content_hash", sa.String(64)),
        sa.CheckConstraint("version_number >= 1", name="ck_estimate_versions_number"),
        sa.CheckConstraint("status IN ('draft','in_review','approved','issued','superseded','cancelled')", name="ck_estimate_versions_status"),
        sa.CheckConstraint("tax_rate >= 0 AND overhead_rate >= 0 AND profit_margin_rate >= 0", name="ck_estimate_versions_rates_nonnegative"),
        sa.CheckConstraint("discount_amount >= 0", name="ck_estimate_versions_discount_nonnegative"),
        sa.CheckConstraint("total_amount >= 0", name="ck_estimate_versions_total_nonnegative"),
        sa.UniqueConstraint("estimate_id", "version_number", name="uq_estimate_versions_number"),
    )
    op.create_index("ix_estimate_versions_estimate_status", "estimate_versions", ["estimate_id", "status"])

    op.create_table(
        "estimate_line_items",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("estimate_version_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("estimate_versions.id", ondelete="CASCADE"), nullable=False),
        sa.Column("line_number", sa.Integer(), nullable=False),
        sa.Column("parent_line_item_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("estimate_line_items.id", ondelete="SET NULL")),
        sa.Column("line_type", sa.String(24), server_default="material", nullable=False),
        sa.Column("catalog_item_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("catalog_items.id", ondelete="SET NULL")),
        sa.Column("labor_unit_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("labor_units.id", ondelete="SET NULL")),
        sa.Column("item_code_snapshot", sa.String(100)),
        sa.Column("description", sa.String(500), nullable=False),
        sa.Column("quantity", sa.Numeric(18,4), nullable=False),
        sa.Column("unit_of_measure_code_snapshot", sa.String(40)),
        sa.Column("unit_price", sa.Numeric(18,4), nullable=False),
        sa.Column("extended_amount", sa.Numeric(18,4), nullable=False),
        sa.Column("cost_type", sa.String(24), server_default="direct", nullable=False),
        sa.Column("price_source_type", sa.String(32)),
        sa.Column("price_source_id", postgresql.UUID(as_uuid=True)),
        sa.Column("price_snapshot", postgresql.JSONB(), server_default=sa.text("'{}'::jsonb"), nullable=False),
        sa.Column("attributes_snapshot", postgresql.JSONB(), server_default=sa.text("'{}'::jsonb"), nullable=False),
        sa.Column("notes", sa.Text()),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.CheckConstraint("line_number >= 1", name="ck_estimate_line_items_line_number"),
        sa.CheckConstraint("line_type IN ('material','labor','equipment','assembly','other')", name="ck_estimate_line_items_type"),
        sa.CheckConstraint("cost_type IN ('direct','allowance','contingency','other')", name="ck_estimate_line_items_cost_type"),
        sa.CheckConstraint("quantity >= 0 AND unit_price >= 0 AND extended_amount >= 0", name="ck_estimate_line_items_amounts_nonnegative"),
        sa.UniqueConstraint("estimate_version_id", "line_number", name="uq_estimate_line_items_number"),
    )
    op.create_index("ix_estimate_line_items_version", "estimate_line_items", ["estimate_version_id"])
    op.create_index("ix_estimate_line_items_catalog", "estimate_line_items", ["catalog_item_id"])

    op.create_table(
        "estimate_line_item_sources",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("estimate_line_item_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("estimate_line_items.id", ondelete="CASCADE"), nullable=False),
        sa.Column("takeoff_item_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("takeoff_items.id", ondelete="SET NULL")),
        sa.Column("takeoff_evidence_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("takeoff_evidence.id", ondelete="SET NULL")),
        sa.Column("source_type", sa.String(24), nullable=False),
        sa.Column("source_reference", sa.String(240)),
        sa.Column("quantity_contribution", sa.Numeric(18,4)),
        sa.Column("source_snapshot", postgresql.JSONB(), server_default=sa.text("'{}'::jsonb"), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.CheckConstraint("source_type IN ('takeoff_item','manual','assembly','allowance','other')", name="ck_estimate_line_item_sources_type"),
        sa.CheckConstraint("quantity_contribution IS NULL OR quantity_contribution >= 0", name="ck_estimate_line_item_sources_quantity"),
    )
    op.create_index("ix_estimate_line_item_sources_line", "estimate_line_item_sources", ["estimate_line_item_id"])

    op.create_table(
        "estimate_approval_events",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("estimate_version_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("estimate_versions.id", ondelete="CASCADE"), nullable=False),
        sa.Column("actor_user_id", postgresql.UUID(as_uuid=True), sa.ForeignKey("users.id", ondelete="SET NULL")),
        sa.Column("action", sa.String(30), nullable=False),
        sa.Column("comment", sa.Text()),
        sa.Column("metadata", postgresql.JSONB(), server_default=sa.text("'{}'::jsonb"), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
    )
    op.create_index("ix_estimate_approval_events_version_created", "estimate_approval_events", ["estimate_version_id", "created_at"])


def downgrade() -> None:
    op.drop_index("ix_estimate_approval_events_version_created", table_name="estimate_approval_events")
    op.drop_table("estimate_approval_events")
    op.drop_index("ix_estimate_line_item_sources_line", table_name="estimate_line_item_sources")
    op.drop_table("estimate_line_item_sources")
    op.drop_index("ix_estimate_line_items_catalog", table_name="estimate_line_items")
    op.drop_index("ix_estimate_line_items_version", table_name="estimate_line_items")
    op.drop_table("estimate_line_items")
    op.drop_index("ix_estimate_versions_estimate_status", table_name="estimate_versions")
    op.drop_table("estimate_versions")
    op.drop_index("ix_estimates_org_created", table_name="estimates")
    op.drop_index("ix_estimates_project_status", table_name="estimates")
    op.drop_table("estimates")
