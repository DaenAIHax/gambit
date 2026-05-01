"""phase3a_fix: profile MV LEFT JOIN to include games without cp_loss

Revision ID: ab47b7673939
Revises: 6c0829ece363
Create Date: 2026-05-01 23:42:34.553281

Reason: chess.com PGNs imported via the public archive API do NOT contain
inline `[%eval ...]` comments — those exist only when the user has run
"Game Review" manually. The previous MV used an INNER JOIN to per-game
cp_loss aggregates and therefore excluded every imported game from the
profile until a Stockfish re-analysis fills move_features.

Switching to LEFT JOIN exposes wins/draws/losses for every finished game
right away; mean_user_cp_loss stays NULL on rows without analyzed moves.
"""
from typing import Sequence, Union

from alembic import op


revision: str = "ab47b7673939"
down_revision: Union[str, Sequence[str], None] = "6c0829ece363"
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

CREATE_INDEX = (
    "CREATE INDEX idx_ppo_eco "
    "ON player_profile_by_opening (eco_code, user_color);"
)

OLD_MV = """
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
    AVG(per_game.avg_user_cp_loss)::numeric(10, 2) AS mean_user_cp_loss
FROM games g
JOIN (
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


def upgrade() -> None:
    op.execute("DROP MATERIALIZED VIEW IF EXISTS player_profile_by_opening;")
    op.execute(CREATE_MV)
    op.execute(CREATE_INDEX)


def downgrade() -> None:
    op.execute("DROP MATERIALIZED VIEW IF EXISTS player_profile_by_opening;")
    op.execute(OLD_MV)
    op.execute(CREATE_INDEX)
