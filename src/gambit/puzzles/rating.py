"""Tiny Elo update for the user's puzzle rating.

Glicko would be more accurate (Lichess publishes a Glicko rating per
puzzle so we'd be on the same scale), but plain Elo with K=32 tracks
the user's level closely enough for a single-user training app and
keeps the math obvious.
"""

from __future__ import annotations

K_FACTOR = 32
MIN_RATING = 400
MAX_RATING = 3000

# Lichess puzzle ratings start ~400; we anchor the user's starting ladder
# slot here so beginners don't get dropped into 1500-rated tactics.
INITIAL_USER_RATING = 600


def expected_score(user_rating: int, puzzle_rating: int) -> float:
    return 1.0 / (1.0 + 10 ** ((puzzle_rating - user_rating) / 400))


def update_rating(user_rating: int, puzzle_rating: int, solved: bool) -> int:
    score = 1.0 if solved else 0.0
    new = user_rating + K_FACTOR * (score - expected_score(user_rating, puzzle_rating))
    return max(MIN_RATING, min(MAX_RATING, round(new)))
