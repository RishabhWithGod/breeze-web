"""Cache electrical knowledge embeddings by content hash.

No catalogue rows are inserted. Existing symbols, jobs, and observations stay
in place. Retrieval still works from text when this cache is empty.

Revision ID: 20261102_09_rag
Revises: 20261030_08_symbol_knowledge
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "20261102_09_rag"
down_revision: Union[str, Sequence[str], None] = "20261030_08_symbol_knowledge"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "electrical_knowledge_embeddings",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("content_hash", sa.String(64), nullable=False),
        sa.Column("embedding_model", sa.String(80), nullable=False),
        sa.Column("dimensions", sa.Integer(), nullable=False),
        sa.Column("embedding", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.UniqueConstraint("content_hash", "embedding_model", name="uq_knowledge_embeddings_hash_model"),
    )
    op.create_index(
        "ix_knowledge_embeddings_model_hash",
        "electrical_knowledge_embeddings",
        ["embedding_model", "content_hash"],
    )


def downgrade() -> None:
    op.drop_index("ix_knowledge_embeddings_model_hash", table_name="electrical_knowledge_embeddings")
    op.drop_table("electrical_knowledge_embeddings")
