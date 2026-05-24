"""games.kind: distinguish played-by-user vs study material

Revision ID: d5e6f7a8b9c0
Revises: a1b2c3d4e5f6
Create Date: 2026-05-24 10:30:00.000000

Add `kind` column on games (`'played' | 'study'`). Existing rows default
to 'played' so personal Elo aggregation keeps its current behavior.
Study games are imported material (typically via a `.mrblunder-pack.zip`
from a coach or peer) and are excluded from Elo / accuracy aggregation
but available for review, coach commentary, and branch exploration.

Also rebuilds the `player_profile_by_opening` MV to filter on
`kind = 'played'` so loading 50 master games doesn't tilt the user's
opening stats.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "d5e6f7a8b9c0"
down_revision: Union[str, Sequence[str], None] = "a1b2c3d4e5f6"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


CREATE_MV_PLAYED_ONLY = """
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

# Restore the previous MV shape (no kind filter) on downgrade. Copied
# verbatim from migration eceeb38f86da so the rollback round-trips.
RESTORE_MV_NO_KIND_FILTER = """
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
    GROUP BY p.game_id
) per_game ON per_game.game_id = g.id
WHERE g.result IS NOT NULL
GROUP BY g.eco_code, g.opening_name, g.user_color
WITH NO DATA;
"""

MV_INDEX = (
    "CREATE INDEX idx_ppo_eco "
    "ON player_profile_by_opening (eco_code, user_color);"
)


def upgrade() -> None:
    op.add_column(
        "games",
        sa.Column(
            "kind",
            sa.Text(),
            nullable=False,
            server_default="played",
        ),
    )
    op.create_check_constraint(
        "ck_games_kind",
        "games",
        "kind in ('played', 'study')",
    )
    op.create_index("idx_games_kind", "games", ["kind"])

    op.execute("DROP MATERIALIZED VIEW IF EXISTS player_profile_by_opening;")
    op.execute(CREATE_MV_PLAYED_ONLY)
    op.execute(MV_INDEX)


def downgrade() -> None:
    op.execute("DROP MATERIALIZED VIEW IF EXISTS player_profile_by_opening;")
    op.execute(RESTORE_MV_NO_KIND_FILTER)
    op.execute(MV_INDEX)

    op.drop_index("idx_games_kind", table_name="games")
    op.drop_constraint("ck_games_kind", "games", type_="check")
    op.drop_column("games", "kind")
