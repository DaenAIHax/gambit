"""positions: add position_key for cross-game position search

Revision ID: e7d8f9a0b1c2
Revises: d5e6f7a8b9c0
Create Date: 2026-05-24 12:00:00.000000

The existing `idx_positions_fen` hashes the full FEN string, which
includes the halfmove clock and fullmove counter. That makes the index
useless for "find all my games where this position appeared", since the
same board reached in move 8 vs move 12 produces two different FENs.

We add a canonical `position_key` = first four FEN fields
(board / side / castling / en-passant) — i.e. what python-chess returns
from `board.epd()` without the operations suffix — and hash-index it.
This is the same canonical form already used by `openings/classify.py`
for opening matching, so we stay consistent.

Backfill: derive `position_key` from existing `fen` by joining the
first four whitespace-separated tokens.

The old `idx_positions_fen` is dropped — nothing queries by full FEN.
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op


revision: str = "e7d8f9a0b1c2"
down_revision: Union[str, Sequence[str], None] = "d5e6f7a8b9c0"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column(
        "positions",
        sa.Column("position_key", sa.Text(), nullable=True),
    )
    bind = op.get_bind()
    dialect = bind.dialect.name
    # Backfill from the existing `fen` column. Both dialects support
    # standard SQL substring/position functions, but `string_to_array`
    # / `array_to_string` are Postgres-only — we keep that fast path
    # there and use a portable substring on SQLite (and any new install
    # where the table is empty anyway).
    if dialect == "postgresql":
        op.execute(
            """
            UPDATE positions
            SET position_key = array_to_string(
                (string_to_array(fen, ' '))[1:4],
                ' '
            )
            """
        )
    # SQLite needs no backfill: SQLite support is brand new (no legacy
    # data exists in the wild). Fresh SQLite installs run this on an
    # empty table and the NOT NULL constraint below is satisfied
    # vacuously. Newly inserted rows always carry position_key from
    # `board.epd()` at write time (see api/games.py, ingest/*.py).

    op.alter_column("positions", "position_key", nullable=False)

    # idx_positions_fen only exists if the prior schema actually
    # created it (which it did on Postgres only — the hash-index DDL
    # was Postgres-specific). Drop conditionally so a fresh SQLite
    # install doesn't fail on a missing index.
    if dialect == "postgresql":
        op.drop_index("idx_positions_fen", table_name="positions")
        op.create_index(
            "idx_positions_position_key",
            "positions",
            ["position_key"],
            postgresql_using="hash",
        )
    else:
        op.create_index(
            "idx_positions_position_key",
            "positions",
            ["position_key"],
        )


def downgrade() -> None:
    op.drop_index("idx_positions_position_key", table_name="positions")
    op.create_index(
        "idx_positions_fen",
        "positions",
        ["fen"],
        postgresql_using="hash",
    )
    op.drop_column("positions", "position_key")
