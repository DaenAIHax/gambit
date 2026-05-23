"""collections: user-defined folders for games, many-to-many

Revision ID: f6a7b8c9d0e1
Revises: e5f6a7b8c9d0
Create Date: 2026-05-23 18:00:00.000000

A `collection` is a named folder the user creates to group games
(e.g. "King's Gambit", "To review", "Lost vs Maia 1500"). The
association is many-to-many via `game_collections`: a single game
can sit in zero, one, or many collections, and a collection
can hold any number of games. Deleting either side cascades the
association row but leaves the other side intact.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql


revision: str = "f6a7b8c9d0e1"
down_revision: Union[str, Sequence[str], None] = "e5f6a7b8c9d0"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "collections",
        sa.Column(
            "id",
            postgresql.UUID(as_uuid=True),
            primary_key=True,
            server_default=sa.text("gen_random_uuid()"),
        ),
        sa.Column("name", sa.Text(), nullable=False),
        sa.Column("color", sa.CHAR(7), nullable=True),
        sa.Column("description", sa.Text(), nullable=True),
        sa.Column(
            "sort_order",
            sa.Integer(),
            nullable=False,
            server_default="0",
        ),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.func.now(),
        ),
        sa.UniqueConstraint("name", name="uq_collections_name"),
    )

    op.create_table(
        "game_collections",
        sa.Column(
            "collection_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("collections.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "game_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("games.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "added_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.func.now(),
        ),
        sa.PrimaryKeyConstraint(
            "collection_id", "game_id", name="pk_game_collections"
        ),
    )
    op.create_index(
        "idx_game_collections_game", "game_collections", ["game_id"]
    )


def downgrade() -> None:
    op.drop_index("idx_game_collections_game", table_name="game_collections")
    op.drop_table("game_collections")
    op.drop_table("collections")
