"""phase4b: lichess puzzles + user puzzle ladder

Revision ID: c3d4e5f6a7b8
Revises: b2c3d4e5f6a7
Create Date: 2026-05-02 23:00:00.000000

Adds the Lichess Puzzle DB reference table plus the user's puzzle-ladder
state and per-attempt history. Puzzle rating is tracked separately from
game ELO: the user climbs the ladder by solving harder puzzles, even
when their over-the-board play hovers at a different level.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import ARRAY


revision: str = "c3d4e5f6a7b8"
down_revision: Union[str, Sequence[str], None] = "b2c3d4e5f6a7"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "puzzles",
        sa.Column("id", sa.Text(), nullable=False),
        sa.Column("fen", sa.Text(), nullable=False),
        sa.Column("moves", ARRAY(sa.Text()), nullable=False),
        sa.Column("rating", sa.Integer(), nullable=False),
        sa.Column("rating_deviation", sa.Integer(), nullable=True),
        sa.Column("popularity", sa.Integer(), nullable=True),
        sa.Column("nb_plays", sa.Integer(), nullable=True),
        sa.Column("themes", ARRAY(sa.Text()), nullable=True),
        sa.Column("opening_tags", ARRAY(sa.Text()), nullable=True),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index("idx_puzzles_rating", "puzzles", ["rating"], unique=False)
    op.create_index(
        "idx_puzzles_themes",
        "puzzles",
        ["themes"],
        unique=False,
        postgresql_using="gin",
    )

    op.create_table(
        "puzzle_attempts",
        sa.Column("id", sa.BigInteger(), autoincrement=True, nullable=False),
        sa.Column("puzzle_id", sa.Text(), nullable=False),
        sa.Column("solved", sa.Boolean(), nullable=False),
        sa.Column("ms", sa.Integer(), nullable=True),
        sa.Column("rating_before", sa.Integer(), nullable=False),
        sa.Column("rating_after", sa.Integer(), nullable=False),
        sa.Column(
            "attempted_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(
            ["puzzle_id"], ["puzzles.id"], ondelete="CASCADE"
        ),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "idx_puzzle_attempts_attempted",
        "puzzle_attempts",
        ["attempted_at"],
        unique=False,
    )

    op.create_table(
        "puzzle_user_state",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("current_rating", sa.Integer(), nullable=False),
        sa.Column("n_solved", sa.Integer(), nullable=False),
        sa.Column("n_attempted", sa.Integer(), nullable=False),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.PrimaryKeyConstraint("id"),
    )


def downgrade() -> None:
    op.drop_table("puzzle_user_state")
    op.drop_index("idx_puzzle_attempts_attempted", table_name="puzzle_attempts")
    op.drop_table("puzzle_attempts")
    op.drop_index("idx_puzzles_themes", table_name="puzzles")
    op.drop_index("idx_puzzles_rating", table_name="puzzles")
    op.drop_table("puzzles")
