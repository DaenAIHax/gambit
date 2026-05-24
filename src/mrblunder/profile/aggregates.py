"""Read + refresh helpers for the player profile materialized views."""

from sqlalchemy import text

from mrblunder.db import SessionLocal


def refresh_profile_views() -> None:
    """Refresh all player_profile_* materialized views.

    Called manually for now; the design intends a nightly job (Phase 3+).
    """
    db = SessionLocal()
    try:
        db.execute(text("REFRESH MATERIALIZED VIEW player_profile_by_opening"))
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
                "first_played_at": r[9].isoformat() if r[9] is not None else None,
                "last_played_at": r[10].isoformat() if r[10] is not None else None,
            }
            for r in rows
        ]
    finally:
        db.close()
