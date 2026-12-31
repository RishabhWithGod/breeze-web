"""Parent job linkage and enhancement query metadata for smart re-extraction.

Revision ID: 20261123_13_enhancement
Revises: 20261123_12_token_usage
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "20261123_13_enhancement"
down_revision: Union[str, Sequence[str], None] = "20261123_12_token_usage"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column(
        "electrical_extraction_jobs",
        sa.Column(
            "parent_job_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("electrical_extraction_jobs.id", ondelete="SET NULL"),
            nullable=True,
        ),
    )
    op.add_column(
        "electrical_extraction_jobs",
        sa.Column("enhancement_query", sa.Text(), nullable=True),
    )
    op.add_column(
        "electrical_extraction_jobs",
        sa.Column("enhancement_status", sa.String(length=40), nullable=True),
    )
    op.add_column(
        "electrical_extraction_jobs",
        sa.Column("enhancement_metadata", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
    )
    op.create_index(
        "ix_elec_jobs_parent_job_id",
        "electrical_extraction_jobs",
        ["parent_job_id"],
    )


def downgrade() -> None:
    op.drop_index("ix_elec_jobs_parent_job_id", table_name="electrical_extraction_jobs")
    op.drop_column("electrical_extraction_jobs", "enhancement_metadata")
    op.drop_column("electrical_extraction_jobs", "enhancement_status")
    op.drop_column("electrical_extraction_jobs", "enhancement_query")
    op.drop_column("electrical_extraction_jobs", "parent_job_id")
