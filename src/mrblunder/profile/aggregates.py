"""Read + refresh helpers for the player profile aggregate cache.

`player_profile_by_opening` was a Postgres MATERIALIZED VIEW once; it's
now a plain TABLE refreshed by deleting and re-inserting the aggregate
rows. Same shape, same query — just storage that survives a port to
SQLite (where matviews don't exist).

The refresh is fully synchronous; called from the "Refresh data" button.
Worst case ~250 ms for a few thousand games on a laptop.
"""

from sqlalchemy import text

from mrblunder.db import SessionLocal


# Aggregation source. Identical to the SELECT that the old matview
# carried, except `::numeric` casts are written as `CAST(... AS NUMERIC)`
# so the same statement parses on both Postgres and SQLite.
_REFRESH_SQL = """
DELETE FROM player_profile_by_opening;
"""

_INSERT_SQL = """
INSERT INTO player_profile_by_opening (
    eco_code, opening_name, user_color,
    games_played, wins, draws, losses,
    mean_user_cp_loss, games_with_cp_loss,
    first_played_at, last_played_at
)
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
    CAST(AVG(per_game.avg_user_cp_loss) AS NUMERIC(10, 2)) AS mean_user_cp_loss,
    COUNT(per_game.game_id) AS games_with_cp_loss,
    MIN(g.played_at) AS first_played_at,
    MAX(g.played_at) AS last_played_at
FROM games g
LEFT JOIN (
    SELECT p.game_id, AVG(CAST(mf.centipawn_loss AS NUMERIC)) AS avg_user_cp_loss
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
"""


def refresh_profile_views() -> None:
    db = SessionLocal()
    try:
        db.execute(text(_REFRESH_SQL))
        db.execute(text(_INSERT_SQL))
        db.commit()
    finally:
        db.close()


def profile_by_opening() -> list[dict]:
    db = SessionLocal()
    try:
        rows = db.execute(
            text(
                """
                SELECT eco_code, opening_name, user_color,
                       games_played, wins, draws, losses,
                       mean_user_cp_loss, games_with_cp_loss,
                       first_played_at, last_played_at
                FROM player_profile_by_opening
                ORDER BY games_played DESC, mean_user_cp_loss ASC NULLS LAST
                """
            )
        ).all()
        return [
            {
                "eco_code": r[0],
                "opening_name": r[1],
                "user_color": r[2],
                "games_played": r[3],
                "wins": r[4],
                "draws": r[5],
                "losses": r[6],
                "mean_user_cp_loss": float(r[7]) if r[7] is not None else None,
                "games_with_cp_loss": r[8],
                # SQLite's raw `text()` returns DATETIME as ISO strings
                # already; Postgres returns datetime objects. Normalise.
                "first_played_at": (
                    r[9] if isinstance(r[9], str) else
                    (r[9].isoformat() if r[9] is not None else None)
                ),
                "last_played_at": (
                    r[10] if isinstance(r[10], str) else
                    (r[10].isoformat() if r[10] is not None else None)
                ),
            }
            for r in rows
        ]
    finally:
        db.close()
