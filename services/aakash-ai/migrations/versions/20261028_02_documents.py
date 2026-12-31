"""Add project memberships and document/drawing lifecycle tables.

Requires Migration 1 (20261028_01_identity) and the existing projects table.
The organization_id column is nullable in this phase to preserve existing projects.
Backfill ownership before making it NOT NULL in a later migration.
"""

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = "20261028_02_documents"
down_revision: Union[str, None] = "20261028_01_identity"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    # Add tenant ownership safely without assuming existing projects are empty.
    op.add_column(
        "projects",
        sa.Column("organization_id", postgresql.UUID(as_uuid=True), nullable=True),
    )
    op.add_column(
        "projects",
        sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.create_foreign_key(
        "fk_projects_organization_id",
        "projects",
        "organizations",
        ["organization_id"],
        ["id"],
        ondelete="RESTRICT",
    )
    op.create_index("ix_projects_organization_status", "projects", ["organization_id", "status"])
    op.create_index("ix_projects_organization_created_at", "projects", ["organization_id", "created_at"])

    op.create_table(
        "project_memberships",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("project_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("user_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("project_role", sa.String(length=20), server_default=sa.text("'estimator'"), nullable=False),
        sa.Column("status", sa.String(length=20), server_default=sa.text("'active'"), nullable=False),
        sa.Column("added_by", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.CheckConstraint("project_role IN ('owner', 'manager', 'estimator', 'viewer')", name="ck_project_memberships_role"),
        sa.CheckConstraint("status IN ('active', 'suspended', 'left')", name="ck_project_memberships_status"),
        sa.ForeignKeyConstraint(["added_by"], ["users.id"], ondelete="SET NULL"),
        sa.ForeignKeyConstraint(["project_id"], ["projects.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["user_id"], ["users.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("project_id", "user_id", name="uq_project_memberships_project_user"),
    )
    op.create_index("ix_project_memberships_user_status", "project_memberships", ["user_id", "status"])
    op.create_index("ix_project_memberships_project_role", "project_memberships", ["project_id", "project_role"])

    op.create_table(
        "document_sets",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("project_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("name", sa.String(length=200), nullable=False),
        sa.Column("revision_label", sa.String(length=80), nullable=False),
        sa.Column("status", sa.String(length=20), server_default=sa.text("'draft'"), nullable=False),
        sa.Column("notes", sa.Text(), nullable=True),
        sa.Column("created_by", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.CheckConstraint("status IN ('draft', 'processing', 'ready', 'failed', 'archived')", name="ck_document_sets_status"),
        sa.ForeignKeyConstraint(["created_by"], ["users.id"], ondelete="SET NULL"),
        sa.ForeignKeyConstraint(["project_id"], ["projects.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("project_id", "revision_label", name="uq_document_sets_project_revision"),
    )
    op.create_index("ix_document_sets_project_status", "document_sets", ["project_id", "status"])

    op.create_table(
        "documents",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("project_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("document_set_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("document_type", sa.String(length=30), server_default=sa.text("'drawing'"), nullable=False),
        sa.Column("title", sa.String(length=250), nullable=False),
        sa.Column("status", sa.String(length=20), server_default=sa.text("'active'"), nullable=False),
        sa.Column("current_revision_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("created_by", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.CheckConstraint("document_type IN ('drawing', 'specification', 'schedule', 'addendum', 'image', 'other')", name="ck_documents_document_type"),
        sa.CheckConstraint("status IN ('active', 'archived', 'processing', 'failed')", name="ck_documents_status"),
        sa.ForeignKeyConstraint(["created_by"], ["users.id"], ondelete="SET NULL"),
        sa.ForeignKeyConstraint(["document_set_id"], ["document_sets.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["project_id"], ["projects.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index("ix_documents_project_type", "documents", ["project_id", "document_type"])
    op.create_index("ix_documents_set_created_at", "documents", ["document_set_id", "created_at"])

    op.create_table(
        "document_revisions",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("document_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("revision_number", sa.Integer(), nullable=False),
        sa.Column("storage_key", sa.String(length=1024), nullable=False),
        sa.Column("original_filename", sa.String(length=512), nullable=False),
        sa.Column("mime_type", sa.String(length=150), nullable=False),
        sa.Column("size_bytes", sa.BigInteger(), nullable=False),
        sa.Column("checksum_sha256", sa.String(length=64), nullable=False),
        sa.Column("page_count", sa.Integer(), nullable=True),
        sa.Column("uploaded_by", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("upload_metadata", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.CheckConstraint("revision_number >= 1", name="ck_document_revisions_revision_number"),
        sa.CheckConstraint("size_bytes >= 0", name="ck_document_revisions_size_bytes"),
        sa.ForeignKeyConstraint(["document_id"], ["documents.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["uploaded_by"], ["users.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("document_id", "revision_number", name="uq_document_revisions_document_number"),
        sa.UniqueConstraint("storage_key", name="uq_document_revisions_storage_key"),
    )
    op.create_index("ix_document_revisions_document_created_at", "document_revisions", ["document_id", "created_at"])
    op.create_index("ix_document_revisions_checksum", "document_revisions", ["checksum_sha256"])
    op.create_foreign_key(
        "fk_documents_current_revision_id",
        "documents",
        "document_revisions",
        ["current_revision_id"],
        ["id"],
        ondelete="SET NULL",
    )

    op.create_table(
        "document_pages",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("document_revision_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("page_number", sa.Integer(), nullable=False),
        sa.Column("page_label", sa.String(length=80), nullable=True),
        sa.Column("width", sa.Float(), nullable=True),
        sa.Column("height", sa.Float(), nullable=True),
        sa.Column("extraction_status", sa.String(length=20), server_default=sa.text("'pending'"), nullable=False),
        sa.Column("metadata", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.CheckConstraint("page_number >= 1", name="ck_document_pages_page_number"),
        sa.CheckConstraint("width IS NULL OR width > 0", name="ck_document_pages_width_positive"),
        sa.CheckConstraint("height IS NULL OR height > 0", name="ck_document_pages_height_positive"),
        sa.CheckConstraint("extraction_status IN ('pending', 'queued', 'processing', 'completed', 'failed', 'skipped')", name="ck_document_pages_extraction_status"),
        sa.ForeignKeyConstraint(["document_revision_id"], ["document_revisions.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("document_revision_id", "page_number", name="uq_document_pages_revision_page"),
    )
    op.create_index("ix_document_pages_extraction_status", "document_pages", ["extraction_status"])

    op.create_table(
        "processing_jobs",
        sa.Column("id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("organization_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("document_revision_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("job_type", sa.String(length=30), nullable=False),
        sa.Column("status", sa.String(length=20), server_default=sa.text("'queued'"), nullable=False),
        sa.Column("attempt_count", sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column("max_attempts", sa.Integer(), server_default=sa.text("3"), nullable=False),
        sa.Column("error_code", sa.String(length=100), nullable=True),
        sa.Column("error_details", sa.Text(), nullable=True),
        sa.Column("input_metadata", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column("result_metadata", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("completed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_by", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.CheckConstraint("job_type IN ('document_scan', 'pdf_render', 'ocr', 'ai_extract', 'thumbnail', 'other')", name="ck_processing_jobs_job_type"),
        sa.CheckConstraint("status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled', 'retrying')", name="ck_processing_jobs_status"),
        sa.CheckConstraint("attempt_count >= 0", name="ck_processing_jobs_attempt_count"),
        sa.CheckConstraint("max_attempts >= 1", name="ck_processing_jobs_max_attempts"),
        sa.ForeignKeyConstraint(["created_by"], ["users.id"], ondelete="SET NULL"),
        sa.ForeignKeyConstraint(["document_revision_id"], ["document_revisions.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["organization_id"], ["organizations.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index("ix_processing_jobs_status_created_at", "processing_jobs", ["status", "created_at"])
    op.create_index("ix_processing_jobs_document_status", "processing_jobs", ["document_revision_id", "status"])


def downgrade() -> None:
    op.drop_index("ix_processing_jobs_document_status", table_name="processing_jobs")
    op.drop_index("ix_processing_jobs_status_created_at", table_name="processing_jobs")
    op.drop_table("processing_jobs")
    op.drop_index("ix_document_pages_extraction_status", table_name="document_pages")
    op.drop_table("document_pages")
    op.drop_constraint("fk_documents_current_revision_id", "documents", type_="foreignkey")
    op.drop_index("ix_document_revisions_checksum", table_name="document_revisions")
    op.drop_index("ix_document_revisions_document_created_at", table_name="document_revisions")
    op.drop_table("document_revisions")
    op.drop_index("ix_documents_set_created_at", table_name="documents")
    op.drop_index("ix_documents_project_type", table_name="documents")
    op.drop_table("documents")
    op.drop_index("ix_document_sets_project_status", table_name="document_sets")
    op.drop_table("document_sets")
    op.drop_index("ix_project_memberships_project_role", table_name="project_memberships")
    op.drop_index("ix_project_memberships_user_status", table_name="project_memberships")
    op.drop_table("project_memberships")
    op.drop_index("ix_projects_organization_created_at", table_name="projects")
    op.drop_index("ix_projects_organization_status", table_name="projects")
    op.drop_constraint("fk_projects_organization_id", "projects", type_="foreignkey")
    op.drop_column("projects", "deleted_at")
    op.drop_column("projects", "organization_id")
