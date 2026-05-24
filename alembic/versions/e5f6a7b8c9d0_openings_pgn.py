"""openings: store the SAN pgn for each row so we can replay variations

Revision ID: e5f6a7b8c9d0
Revises: d4e5f6a7b8c9
Create Date: 2026-05-23 16:00:00.000000

The openings table started life as a classification book (EPD → name)
populated from lichess-org/chess-openings TSVs. We now also need the
SAN move sequence to *play* a variation against the engine from the
opening picker, so add the column and let the loader backfill it.

`pgn` is nullable while old rows are migrated; the loader rewrites the
table on `python -m mrblunder.openings`, after which every row has a value.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "e5f6a7b8c9d0"
down_revision: Union[str, Sequence[str], None] = "d4e5f6a7b8c9"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column("openings", sa.Column("pgn", sa.Text(), nullable=True))
    # Cheap search index for the picker's typeahead (LIKE 'caro%').
    op.create_index(
        "idx_openings_name_lower",
        "openings",
        [sa.text("lower(name)")],
    )


def downgrade() -> None:
    op.drop_index("idx_openings_name_lower", table_name="openings")
    op.drop_column("openings", "pgn")
