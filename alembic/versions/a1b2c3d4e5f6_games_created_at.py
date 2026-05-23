"""games: add created_at for "imported on" sortable column

Revision ID: a1b2c3d4e5f6
Revises: f6a7b8c9d0e1
Create Date: 2026-05-23 22:30:00.000000

`played_at` is the chess truth (when the game was actually played). For
imports of historical PGNs this can be years ago, which makes the row
disappear into the bottom of the chronological list. `created_at`
records when the row landed in our DB — so the user can sort by
"latest added" too, mirroring Lichess / ChessBase behavior.

Existing rows: we backfill `created_at = played_at` since they were
ingested during the early phase when imports were rare and roughly
contemporaneous with the play date.
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "a1b2c3d4e5f6"
down_revision: Union[str, Sequence[str], None] = "f6a7b8c9d0e1"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column(
        "games",
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.func.now(),
        ),
    )
    # Backfill historical rows: assume row was added around the time of
    # play. New rows from now on get NOW() via server_default.
    op.execute("UPDATE games SET created_at = played_at")
    op.create_index("idx_games_created_at", "games", [sa.text("created_at DESC")])


def downgrade() -> None:
    op.drop_index("idx_games_created_at", table_name="games")
    op.drop_column("games", "created_at")
