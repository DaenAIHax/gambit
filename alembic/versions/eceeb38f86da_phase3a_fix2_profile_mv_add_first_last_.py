"""phase3a_fix2: profile MV add first/last_played_at

Revision ID: eceeb38f86da
Revises: e2826133669a
Create Date: 2026-05-02 01:02:52.383713

Adds chronological columns so the dashboard can sort each opening by
recency (last_played_at) or first appearance (first_played_at).
"""
from typing import Sequence, Union

from alembic import op


revision: str = "eceeb38f86da"
down_revision: Union[str, Sequence[str], None] = "e2826133669a"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


CREATE_MV = """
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

CREATE_INDEX = (
    "CREATE INDEX idx_ppo_eco "
    "ON player_profile_by_opening (eco_code, user_color);"
)


def upgrade() -> None:
    op.execute("DROP MATERIALIZED VIEW IF EXISTS player_profile_by_opening;")
    op.execute(CREATE_MV)
    op.execute(CREATE_INDEX)


def downgrade() -> None:
    # restore previous shape (no chronological columns)
    op.execute("DROP MATERIALIZED VIEW IF EXISTS player_profile_by_opening;")
    op.execute(
        """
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
            COUNT(per_game.game_id) AS games_with_cp_loss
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
    )
    op.execute(CREATE_INDEX)
