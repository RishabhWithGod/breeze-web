"""Store developer diagnostics beside user-facing extraction errors.

Revision ID: 20261104_10_dual_errors
Revises: 20261102_09_rag
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "20261104_10_dual_errors"
down_revision: Union[str, Sequence[str], None] = "20261102_09_rag"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column(
        "electrical_extraction_jobs",
        sa.Column("developer_error_message", sa.Text(), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("electrical_extraction_jobs", "developer_error_message")
