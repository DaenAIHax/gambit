"""game: time_initial_seconds + time_increment_seconds + position.elapsed_ms

Revision ID: f3a4b5c6d7e8
Revises: e1f2a3b4c5d6
Create Date: 2026-05-27

Adds Fischer-increment time-control to games:
- games.time_initial_seconds  (int, NULL = untimed)
- games.time_increment_seconds (int, NULL when untimed)
- positions.elapsed_ms        (int, NULL for pre-clock games)

The legacy text column `games.time_control` stays put as a category
label ("blitz" / "rapid" / "untimed" / …) — we now have two source-
of-truth fields plus the human-readable bucket.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "f3a4b5c6d7e8"
down_revision: Union[str, Sequence[str], None] = "e1f2a3b4c5d6"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column(
        "games",
        sa.Column("time_initial_seconds", sa.Integer(), nullable=True),
    )
    op.add_column(
        "games",
        sa.Column("time_increment_seconds", sa.Integer(), nullable=True),
    )
    op.add_column(
        "positions",
        sa.Column("elapsed_ms", sa.Integer(), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("positions", "elapsed_ms")
    op.drop_column("games", "time_increment_seconds")
    op.drop_column("games", "time_initial_seconds")
