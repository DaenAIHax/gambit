"""repertoire: drop opponent_reply_* — superseded by color-agnostic linear chain

Revision ID: d8e9f0a1b2c3
Revises: c9d0e1f2a3b4
Create Date: 2026-05-27

The opponent_reply columns were added in c9d0e1f2a3b4 as a way to chain
cards into a line. The follow-up design dropped that approach: each card
is now a single ply ({fen, move}), lines are reconstructed by walking
position keys (card[i+1].fen == apply(card[i].fen, card[i].move_uci)).
The repertoire is also color-agnostic — the same line trains as both
White and Black depending on what the user picks at Practice time.

These columns never shipped (added + dropped in the same release branch),
so the drop is safe with no data backfill.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "d8e9f0a1b2c3"
down_revision: Union[str, Sequence[str], None] = "c9d0e1f2a3b4"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.drop_column("repertoire_cards", "opponent_reply_san")
    op.drop_column("repertoire_cards", "opponent_reply_uci")


def downgrade() -> None:
    op.add_column(
        "repertoire_cards",
        sa.Column("opponent_reply_uci", sa.Text(), nullable=True),
    )
    op.add_column(
        "repertoire_cards",
        sa.Column("opponent_reply_san", sa.Text(), nullable=True),
    )
