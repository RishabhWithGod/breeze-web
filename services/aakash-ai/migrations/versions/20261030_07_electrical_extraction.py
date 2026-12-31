"""Replace the estimating schema with electrical PDF extraction tables.

Back up the database before applying this revision. Upgrade drops every table
that belonged to authentication, organizations, projects, documents, catalog
pricing, takeoff, estimates, and production hardening. Existing migration
files are left unchanged. Downgrade removes the extraction tables and does
not recreate the previous estimating schema; restore that data from backup.

Revision ID: 20261030_07_electrical
Revises: 20261028_06_hardening
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "20261030_07_electrical"
down_revision: Union[str, Sequence[str], None] = "20261028_06_hardening"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

# Child tables first. document_revisions and documents reference each other, so
# each drop uses CASCADE to remove the remaining foreign key.
OBSOLETE_TABLES = (
    "processing_job_attempts",
    "estimate_line_item_sources",
    "estimate_approval_events",
    "estimate_line_items",
    "estimate_versions",
    "estimates",
    "takeoff_review_events",
    "takeoff_evidence",
    "ai_model_runs",
    "takeoff_items",
    "takeoff_runs",
    "assembly_components",
    "catalog_item_prices",
    "price_lists",
    "labor_units",
    "assemblies",
    "catalog_items",
    "catalog_categories",
    "suppliers",
    "units_of_measure",
    "document_pages",
    "processing_jobs",
    "outbox_events",
    "idempotency_keys",
    "audit_log_entries",
    "document_revisions",
    "documents",
    "document_sets",
    "project_memberships",
    "auth_events",
    "user_sessions",
    "password_reset_tokens",
    "email_verification_tokens",
    "organization_memberships",
    "role_permissions",
    "user_credentials",
    "roles",
    "permissions",
    "organizations",
    "users",
    "projects",
)


def _drop_obsolete_tables() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    existing = set(inspector.get_table_names())
    for name in OBSOLETE_TABLES:
        if name in existing:
            op.execute(sa.text(f'DROP TABLE IF EXISTS "{name}" CASCADE'))


def upgrade() -> None:
    op.execute(sa.text("ALTER TABLE alembic_version ALTER COLUMN version_num TYPE VARCHAR(255)"))
    _drop_obsolete_tables()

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
        sa.CheckConstraint(
            "status IN ('queued', 'processing', 'completed', 'failed')",
            name="ck_extraction_jobs_status",
        ),
        sa.CheckConstraint("size_bytes >= 0", name="ck_extraction_jobs_size_bytes"),
        sa.UniqueConstraint("storage_key", name="uq_extraction_jobs_storage_key"),
    )
    op.create_index("ix_extraction_jobs_status_created", "extraction_jobs", ["status", "created_at"])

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
        sa.CheckConstraint(
            "confidence IS NULL OR (confidence >= 0 AND confidence <= 1)",
            name="ck_electrical_symbols_confidence",
        ),
        sa.ForeignKeyConstraint(["source_job_id"], ["extraction_jobs.id"], ondelete="SET NULL"),
    )
    op.create_index("ix_electrical_symbols_category", "electrical_symbols", ["category"])
    op.create_index("ix_electrical_symbols_normalized_key", "electrical_symbols", ["normalized_key"])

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
        sa.CheckConstraint(
            "review_status IN ('pending', 'confirmed', 'rejected')",
            name="ck_extraction_examples_review_status",
        ),
        sa.CheckConstraint(
            "confidence IS NULL OR (confidence >= 0 AND confidence <= 1)",
            name="ck_extraction_examples_confidence",
        ),
        sa.ForeignKeyConstraint(["symbol_id"], ["electrical_symbols.id"], ondelete="SET NULL"),
        sa.ForeignKeyConstraint(["source_job_id"], ["extraction_jobs.id"], ondelete="SET NULL"),
    )
    op.create_index("ix_extraction_examples_review", "extraction_examples", ["review_status", "created_at"])


def downgrade() -> None:
    op.drop_table("extraction_examples")
    op.drop_table("electrical_symbols")
    op.drop_table("extraction_results")
    op.drop_table("extraction_jobs")
