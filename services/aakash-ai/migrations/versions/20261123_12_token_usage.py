"""Store per-job OpenAI token usage and configurable stage token limits.

Revision ID: 20261123_12_token_usage
Revises: 20261111_11_boards_circuits_boq
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "20261123_12_token_usage"
down_revision: Union[str, Sequence[str], None] = "20261111_11_boards_circuits_boq"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

# Defaults mirror the engine stages that consume OpenAI tokens.
_DEFAULT_LIMITS = (
    ("vision_extract", 600_000, "Main page-image takeoff batches"),
    ("legend_vision", 120_000, "Focused legend glyph vision pass"),
    ("symbol_localize", 900_000, "High-resolution plan tile localization"),
    ("embeddings", 250_000, "RAG text-embedding-3-large calls"),
    ("exact_pdf_cache", 0, "Exact PDF cache hits (no OpenAI calls)"),
    ("total_per_job", 1_500_000, "Soft budget for all stages combined in one job"),
)


def upgrade() -> None:
    op.add_column(
        "electrical_extraction_jobs",
        sa.Column("token_usage", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
    )
    op.create_table(
        "openai_token_limits",
        sa.Column("category", sa.String(length=64), primary_key=True, nullable=False),
        sa.Column("max_tokens", sa.BigInteger(), nullable=False),
        sa.Column("enabled", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column("description", sa.Text(), nullable=True),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
        sa.CheckConstraint("max_tokens >= 0", name="ck_openai_token_limits_max_tokens"),
    )
    limits = sa.table(
        "openai_token_limits",
        sa.column("category", sa.String),
        sa.column("max_tokens", sa.BigInteger),
        sa.column("enabled", sa.Boolean),
        sa.column("description", sa.Text),
    )
    op.bulk_insert(
        limits,
        [
            {
                "category": category,
                "max_tokens": max_tokens,
                "enabled": True,
                "description": description,
            }
            for category, max_tokens, description in _DEFAULT_LIMITS
        ],
    )


def downgrade() -> None:
    op.drop_table("openai_token_limits")
    op.drop_column("electrical_extraction_jobs", "token_usage")
