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

import json
from dataclasses import dataclass

from sqlalchemy import bindparam, text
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
    # Theme + exclude predicates have to be dialect-aware: on Postgres
    # `themes` is a real ARRAY(text) so `:theme = ANY(themes)` works; on
    # SQLite the same column is JSON-encoded text (see StringArray in
    # db/types.py) so we LIKE-match the serialized form. Excludes are
    # likewise: ARRAY ops on PG, an expanded NOT IN list on SQLite (also
    # works on PG, used as the common path).
    dialect = db.bind.dialect.name
    params: dict[str, object] = {
        "lo": user_rating - window,
        "hi": user_rating + window,
        "min_plays": MIN_NB_PLAYS,
    }
    where = [
        "rating BETWEEN :lo AND :hi",
        "COALESCE(nb_plays, 0) >= :min_plays",
    ]
    if theme:
        if dialect == "postgresql":
            where.append(":theme = ANY(themes)")
            params["theme"] = theme
        else:
            # SQLite stores themes as JSON like `["mate","fork"]`.
            where.append("themes LIKE :theme_like")
            params["theme_like"] = f'%"{theme}"%'
    if exclude_ids:
        where.append("id NOT IN :excluded")
        params["excluded"] = list(exclude_ids)

    sql = f"""
        SELECT id, fen, moves, rating, themes, opening_tags,
               popularity, nb_plays
        FROM puzzles
        WHERE {' AND '.join(where)}
        ORDER BY COALESCE(popularity, 0) DESC, random()
        LIMIT 1
    """
    stmt = text(sql)
    if exclude_ids:
        # `expanding=True` lets SQLAlchemy fan a list out into the
        # right number of bind placeholders behind the scenes.
        stmt = stmt.bindparams(bindparam("excluded", expanding=True))
    row = db.execute(stmt, params).first()
    if row is None:
        return None
    # Raw `text()` SQL bypasses the StringArray TypeDecorator on the
    # read path: SQLite hands back the column verbatim as JSON-encoded
    # text. On Postgres the driver already gives us a list. Normalise
    # to list-of-strings here.
    return PuzzleHit(
        id=row.id,
        fen=row.fen,
        moves=_decode_array(row.moves) or [],
        rating=int(row.rating),
        themes=_decode_array(row.themes),
        opening_tags=_decode_array(row.opening_tags),
        popularity=row.popularity,
        nb_plays=row.nb_plays,
    )


def _decode_array(value: object) -> list[str] | None:
    if value is None:
        return None
    if isinstance(value, list):
        return list(value)
    if isinstance(value, str):
        try:
            decoded = json.loads(value)
        except (TypeError, ValueError):
            return None
        return list(decoded) if isinstance(decoded, list) else None
    return None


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
