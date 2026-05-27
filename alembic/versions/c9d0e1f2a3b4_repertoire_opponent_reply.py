"""repertoire: add opponent_reply_uci + opponent_reply_san to cards

Revision ID: c9d0e1f2a3b4
Revises: 48c01f5157f6
Create Date: 2026-05-27

Each card now represents one half-move of a line: the *user's* expected
move PLUS the opponent's typical reply. Practice mode chains cards into
full lines by looking up `apply(fen, expected_move, opponent_reply)` as
the position of the next card.

Nullable for back-compat with the v1.0.42 MVP cards that don't have a
reply yet — they'll behave as line-terminators (= no auto-chain).
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "c9d0e1f2a3b4"
down_revision: Union[str, Sequence[str], None] = "48c01f5157f6"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column(
        "repertoire_cards",
        sa.Column("opponent_reply_uci", sa.Text(), nullable=True),
    )
    op.add_column(
        "repertoire_cards",
        sa.Column("opponent_reply_san", sa.Text(), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("repertoire_cards", "opponent_reply_san")
    op.drop_column("repertoire_cards", "opponent_reply_uci")
