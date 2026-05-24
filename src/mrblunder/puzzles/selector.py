"""Pick the next puzzle to serve based on the user's current rating.

Selection strategy:
  1. Find puzzles within ±window of user_rating, optionally filtered by theme.
  2. Exclude puzzles attempted in the last EXCLUDE_RECENT attempts so we
     don't show the same puzzle twice in quick succession.
  3. Order by popularity DESC (well-played puzzles are higher quality),
     then random tie-break, take the top one.
  4. If nothing matches, widen the window up to MAX_WINDOW.
"""

from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy import text
from sqlalchemy.orm import Session


INITIAL_WINDOW = 80
MAX_WINDOW = 400
WINDOW_STEP = 80
MIN_NB_PLAYS = 50  # filter out under-tested puzzles
EXCLUDE_RECENT = 200


@dataclass
class PuzzleHit:
    id: str
    fen: str
    moves: list[str]
    rating: int
    themes: list[str] | None
    opening_tags: list[str] | None
    popularity: int | None
    nb_plays: int | None


def _try_window(
    db: Session,
    user_rating: int,
    window: int,
    theme: str | None,
    exclude_ids: list[str],
) -> PuzzleHit | None:
    sql = """
        SELECT id, fen, moves, rating, themes, opening_tags, popularity, nb_plays
        FROM puzzles
        WHERE rating BETWEEN :lo AND :hi
          AND COALESCE(nb_plays, 0) >= :min_plays
          AND (CAST(:theme AS text) IS NULL OR :theme = ANY(themes))
          AND (cardinality(CAST(:excluded AS text[])) = 0 OR id <> ALL(:excluded))
        ORDER BY COALESCE(popularity, 0) DESC, random()
        LIMIT 1
    """
    row = db.execute(
        text(sql),
        {
            "lo": user_rating - window,
            "hi": user_rating + window,
            "min_plays": MIN_NB_PLAYS,
            "theme": theme,
            "excluded": exclude_ids,
        },
    ).first()
    if row is None:
        return None
    return PuzzleHit(
        id=row.id,
        fen=row.fen,
        moves=list(row.moves),
        rating=int(row.rating),
        themes=list(row.themes) if row.themes else None,
        opening_tags=list(row.opening_tags) if row.opening_tags else None,
        popularity=row.popularity,
        nb_plays=row.nb_plays,
    )


def recently_attempted_ids(db: Session, limit: int = EXCLUDE_RECENT) -> list[str]:
    rows = db.execute(
        text(
            "SELECT puzzle_id FROM puzzle_attempts "
            "ORDER BY id DESC LIMIT :lim"
        ),
        {"lim": limit},
    ).all()
    return [r.puzzle_id for r in rows]


def pick_next(
    db: Session, user_rating: int, theme: str | None = None
) -> PuzzleHit | None:
    excluded = recently_attempted_ids(db)
    window = INITIAL_WINDOW
    while window <= MAX_WINDOW:
        hit = _try_window(db, user_rating, window, theme, excluded)
        if hit is not None:
            return hit
        window += WINDOW_STEP
    return None
