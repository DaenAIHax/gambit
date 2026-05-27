"""repertoire: add repertoire_folders + folder_id FK

Revision ID: e1f2a3b4c5d6
Revises: d8e9f0a1b2c3
Create Date: 2026-05-27

A folder is an entity with its own identity, not just a label on a
repertoire — the user can create an empty folder and then put reps
into it (Anki-style "deck/dir + flashcards"). Modeled as a separate
table + FK from `repertoires.folder_id` to `repertoire_folders.id`.

ON DELETE SET NULL on the FK: deleting a folder doesn't cascade-delete
its repertoires; they just become uncategorized again (NULL folder_id).

Folder name is uniquely indexed (case-sensitive) to keep the sidebar
list clean — duplicate "White Openings" entries would be confusing.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "e1f2a3b4c5d6"
down_revision: Union[str, Sequence[str], None] = "d8e9f0a1b2c3"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "repertoire_folders",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("name", sa.Text(), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("name", name="uq_repertoire_folders_name"),
    )
    op.add_column(
        "repertoires",
        sa.Column("folder_id", sa.Uuid(), nullable=True),
    )
    op.create_foreign_key(
        "fk_repertoires_folder_id",
        "repertoires", "repertoire_folders",
        ["folder_id"], ["id"],
        ondelete="SET NULL",
    )
    op.create_index(
        "idx_repertoires_folder_id",
        "repertoires",
        ["folder_id"],
    )


def downgrade() -> None:
    op.drop_index("idx_repertoires_folder_id", table_name="repertoires")
    op.drop_constraint("fk_repertoires_folder_id", "repertoires", type_="foreignkey")
    op.drop_column("repertoires", "folder_id")
    op.drop_table("repertoire_folders")
