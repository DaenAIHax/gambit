"""phase3a: player_profile_by_opening MV

Revision ID: 6c0829ece363
Revises: c70cca5813bc
Create Date: 2026-05-01 23:01:03.142680

"""
from typing import Sequence, Union

from alembic import op


revision: str = "6c0829ece363"
down_revision: Union[str, Sequence[str], None] = "c70cca5813bc"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


# Convention reminder: positions[i].side_to_move is who is to move AT this
# position (i.e. AFTER the move that led there). The move was therefore
# played by the OPPOSITE side. So a position recording one of the user's
# moves satisfies `side_to_move <> games.user_color`.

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

CREATE_INDEX = (
    "CREATE INDEX idx_ppo_eco "
    "ON player_profile_by_opening (eco_code, user_color);"
)


def upgrade() -> None:
    op.execute(CREATE_MV)
    op.execute(CREATE_INDEX)


def downgrade() -> None:
    op.execute("DROP MATERIALIZED VIEW IF EXISTS player_profile_by_opening;")
