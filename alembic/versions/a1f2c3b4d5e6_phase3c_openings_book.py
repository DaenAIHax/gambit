"""phase3c: openings book table

Revision ID: a1f2c3b4d5e6
Revises: eceeb38f86da
Create Date: 2026-05-02 12:00:00.000000

Reference table for opening classification of in-app games (which lack
PGN headers). Populated once from the lichess-org/chess-openings TSVs.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "a1f2c3b4d5e6"
down_revision: Union[str, Sequence[str], None] = "eceeb38f86da"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "openings",
        sa.Column("epd", sa.Text(), nullable=False),
        sa.Column("eco", sa.CHAR(3), nullable=False),
        sa.Column("name", sa.Text(), nullable=False),
        sa.Column("ply", sa.Integer(), nullable=False),
        sa.PrimaryKeyConstraint("epd"),
    )


def downgrade() -> None:
    op.drop_table("openings")
