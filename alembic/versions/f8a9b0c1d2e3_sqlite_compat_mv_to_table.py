"""SQLite compatibility: replace player_profile_by_opening MV with a regular table

Revision ID: f8a9b0c1d2e3
Revises: e7d8f9a0b1c2
Create Date: 2026-05-24 13:00:00.000000

`player_profile_by_opening` was a Postgres MATERIALIZED VIEW refreshed
manually via the "Refresh data" button. The matview machinery doesn't
exist on SQLite, so we ship the desktop bundle's storage as a regular
TABLE with the same shape and a Python-side `DELETE + INSERT…SELECT`
refresh (see profile/aggregates.py).

The data shape is unchanged — only the storage mechanism. Anyone
running against Postgres will lose the in-MV cache on upgrade and need
to click "Refresh data" once to repopulate; new installs start empty
either way.

Both dialects end up with the same schema and the same row contents
after refresh — the migration just navigates the two different
"how do we drop the old thing" routes:

  - Postgres: DROP MATERIALIZED VIEW (CASCADE because we had an index
    on it); then CREATE TABLE.
  - SQLite:   nothing to drop (fresh DB); just CREATE TABLE.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "f8a9b0c1d2e3"
down_revision: Union[str, Sequence[str], None] = "e7d8f9a0b1c2"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


# Verbatim from migration d5e6f7a8b9c0 — kept here so `downgrade` can
# restore the previous matview without depending on that file's body.
_RESTORE_MV_SQL = """
CREATE MATERIALIZED VIEW player_profile_by_opening AS
SELECT
    g.eco_code,
    g.opening_name,
    g.user_color,
    COUNT(DISTINCT g.id) AS games_played,
    SUM(CASE WHEN (g.result = '1-0' AND g.user_color = 'w')
               OR (g.result = '0-1' AND g.user_color = 'b') THEN 1 ELSE 0 END) AS wins,
    SUM(CASE WHEN g.result = '1/2' THEN 1 ELSE 0 END) AS draws,
    SUM(CASE WHEN (g.result = '0-1' AND g.user_color = 'w')
               OR (g.result = '1-0' AND g.user_color = 'b') THEN 1 ELSE 0 END) AS losses,
    AVG(per_game.avg_user_cp_loss)::numeric(10, 2) AS mean_user_cp_loss,
    COUNT(per_game.game_id) AS games_with_cp_loss,
    MIN(g.played_at) AS first_played_at,
    MAX(g.played_at) AS last_played_at
FROM games g
LEFT JOIN (
    SELECT p.game_id, AVG(mf.centipawn_loss::numeric) AS avg_user_cp_loss
    FROM positions p
    JOIN move_features mf ON mf.position_id = p.id
    JOIN games gg ON gg.id = p.game_id
    WHERE p.move_uci IS NOT NULL
      AND p.side_to_move <> gg.user_color
      AND mf.centipawn_loss IS NOT NULL
      AND gg.kind = 'played'
    GROUP BY p.game_id
) per_game ON per_game.game_id = g.id
WHERE g.result IS NOT NULL
  AND g.kind = 'played'
GROUP BY g.eco_code, g.opening_name, g.user_color
WITH NO DATA;
"""


def upgrade() -> None:
    dialect = op.get_bind().dialect.name

    if dialect == "postgresql":
        # CASCADE drops the index attached to the matview at the same time.
        op.execute("DROP MATERIALIZED VIEW IF EXISTS player_profile_by_opening CASCADE")

    op.create_table(
        "player_profile_by_opening",
        sa.Column("eco_code", sa.CHAR(3)),
        sa.Column("opening_name", sa.Text()),
        sa.Column("user_color", sa.CHAR(1)),
        sa.Column("games_played", sa.Integer(), nullable=False),
        sa.Column("wins", sa.Integer(), nullable=False),
        sa.Column("draws", sa.Integer(), nullable=False),
        sa.Column("losses", sa.Integer(), nullable=False),
        sa.Column("mean_user_cp_loss", sa.Numeric(10, 2)),
        sa.Column("games_with_cp_loss", sa.Integer(), nullable=False),
        sa.Column("first_played_at", sa.DateTime(timezone=True)),
        sa.Column("last_played_at", sa.DateTime(timezone=True)),
    )
    op.create_index(
        "idx_ppo_eco_color",
        "player_profile_by_opening",
        ["eco_code", "user_color"],
    )


def downgrade() -> None:
    op.drop_index("idx_ppo_eco_color", table_name="player_profile_by_opening")
    op.drop_table("player_profile_by_opening")
    if op.get_bind().dialect.name == "postgresql":
        op.execute(_RESTORE_MV_SQL)
        op.execute(
            "CREATE INDEX idx_ppo_eco "
            "ON player_profile_by_opening (eco_code, user_color);"
        )
