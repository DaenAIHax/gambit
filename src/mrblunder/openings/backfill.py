"""Backfill eco_code / opening_name on games that don't have them yet.

Used both as a one-shot CLI (`python -m mrblunder.openings backfill`) after
loading the openings book, and as a building block if we ever want to
re-classify after updating the book.
"""

from __future__ import annotations

import logging

from sqlalchemy.orm import Session

from mrblunder.db.models import Game
from mrblunder.profile import refresh_profile_views

from .classify import classify_pgn

logger = logging.getLogger(__name__)


def backfill_unclassified(db: Session) -> tuple[int, int]:
    """Classify every game where eco_code IS NULL and PGN is non-empty.

    Refreshes player_profile_by_opening if anything changed, so the
    profile dashboard picks up the newly-classified games immediately.

    Returns (matched, scanned).
    """
    games = (
        db.query(Game)
        .filter(Game.eco_code.is_(None))
        .filter(Game.pgn != "")
        .all()
    )
    matched = 0
    for g in games:
        result = classify_pgn(g.pgn, db)
        if result is None:
            continue
        g.eco_code, g.opening_name = result
        matched += 1
    db.commit()
    if matched:
        refresh_profile_views()
    logger.info("backfill: matched %d / %d unclassified games", matched, len(games))
    return matched, len(games)
