"""Persist boards, circuits, and bill-of-quantity lines per extraction job.

Revision ID: 20261111_11_boards_circuits_boq
Revises: 20261104_10_dual_errors
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "20261111_11_boards_circuits_boq"
down_revision: Union[str, Sequence[str], None] = "20261104_10_dual_errors"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "electrical_extraction_boards",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column(
            "job_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("electrical_extraction_jobs.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("board_key", sa.String(40), nullable=False),
        sa.Column("name", sa.String(120), nullable=False),
        sa.Column("kind", sa.String(40), nullable=False, server_default="panelboard"),
        sa.Column("page_number", sa.Integer(), nullable=True),
        sa.Column("sheet_number", sa.String(80), nullable=True),
        sa.Column(
            "circuit_numbers",
            postgresql.JSONB(astext_type=sa.Text()),
            nullable=False,
            server_default=sa.text("'[]'::jsonb"),
        ),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
    )
    op.create_index("ix_extraction_boards_job", "electrical_extraction_boards", ["job_id"])

    op.create_table(
        "electrical_extraction_circuits",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column(
            "job_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("electrical_extraction_jobs.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "board_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("electrical_extraction_boards.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column("circuit_key", sa.String(40), nullable=False),
        sa.Column("circuit_number", sa.String(40), nullable=False),
        sa.Column("board_name", sa.String(120), nullable=True),
        sa.Column("description", sa.String(240), nullable=True),
        sa.Column("breaker", sa.String(40), nullable=True),
        sa.Column("wire", sa.String(80), nullable=True),
        sa.Column("page_number", sa.Integer(), nullable=True),
        sa.Column("sheet_number", sa.String(80), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
    )
    op.create_index("ix_extraction_circuits_job", "electrical_extraction_circuits", ["job_id"])
    op.create_index("ix_extraction_circuits_board", "electrical_extraction_circuits", ["board_id"])

    op.create_table(
        "electrical_extraction_boq_items",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column(
            "job_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("electrical_extraction_jobs.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("item_key", sa.String(40), nullable=False),
        sa.Column("description", sa.String(240), nullable=False),
        sa.Column("category", sa.String(120), nullable=False),
        sa.Column("quantity", sa.Numeric(18, 4), nullable=True),
        sa.Column("unit", sa.String(40), nullable=True),
        sa.Column("quantity_method", sa.String(24), nullable=False, server_default="unknown"),
        sa.Column("unit_rate", sa.Numeric(18, 4), nullable=True),
        sa.Column("rate_unit", sa.String(40), nullable=True),
        sa.Column("source_page_number", sa.Integer(), nullable=True),
        sa.Column("source_sheet_number", sa.String(80), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("now()"), nullable=False),
        sa.CheckConstraint(
            "quantity_method IN ('extracted', 'calculated', 'estimated', 'unknown')",
            name="ck_extraction_boq_quantity_method",
        ),
    )
    op.create_index("ix_extraction_boq_job", "electrical_extraction_boq_items", ["job_id"])


def downgrade() -> None:
    op.drop_index("ix_extraction_boq_job", table_name="electrical_extraction_boq_items")
    op.drop_table("electrical_extraction_boq_items")
    op.drop_index("ix_extraction_circuits_board", table_name="electrical_extraction_circuits")
    op.drop_index("ix_extraction_circuits_job", table_name="electrical_extraction_circuits")
    op.drop_table("electrical_extraction_circuits")
    op.drop_index("ix_extraction_boards_job", table_name="electrical_extraction_boards")
    op.drop_table("electrical_extraction_boards")
