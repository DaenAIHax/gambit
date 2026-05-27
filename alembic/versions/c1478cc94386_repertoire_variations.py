"""repertoire: drop unique (rep, position) → allow variations

Revision ID: c1478cc94386
Revises: f3a4b5c6d7e8
Create Date: 2026-05-27

Repertoires used to be a linear chain: one card per (repertoire_id,
position_key), enforced by the uq_repertoire_card_position constraint.
That worked for "I want to drill the Caro-Kann mainline", but blocked
any tree-shaped repertoire — "vs e4, I play Najdorf 70%, Dragon 30%".

Dropping the constraint lets multiple cards share a position with
different `expected_move_uci`. The application layer now de-duplicates
on (position, expected_move_uci) instead — re-saving the same exact
line is still idempotent.

Cross-dialect: Postgres uses `op.drop_constraint`; SQLite ALTER TABLE
limits force a batch-mode workaround, but `op.batch_alter_table`
abstracts that uniformly so this works on both backends. Index
`idx_repertoire_cards_position_key` stays — point lookups by position
are still hot for Practice's "next card in line".
"""
from typing import Sequence, Union

from alembic import op


revision: str = "c1478cc94386"
down_revision: Union[str, Sequence[str], None] = "f3a4b5c6d7e8"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    with op.batch_alter_table("repertoire_cards") as batch_op:
        batch_op.drop_constraint(
            "uq_repertoire_card_position", type_="unique"
        )


def downgrade() -> None:
    # Re-adding the constraint would fail if any rep has multiple cards
    # per position — but downgrade is a developer-only path, so we just
    # let the constraint creation surface that as IntegrityError if so.
    with op.batch_alter_table("repertoire_cards") as batch_op:
        batch_op.create_unique_constraint(
            "uq_repertoire_card_position",
            ["repertoire_id", "position_key"],
        )
