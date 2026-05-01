"""Centipawn-loss classification.

Thresholds chosen to match the discourse used by Lichess/chess.com so
the labels read intuitively. Tunable in one place.
"""

# Lower bound (inclusive) of each bucket, in centipawns lost.
THRESHOLDS = (
    ("best", 0),
    ("good", 30),
    ("inaccuracy", 100),
    ("mistake", 200),
    ("blunder", 300),
)


def classify_cp_loss(cp_loss: int) -> str:
    label = "best"
    for name, lower in THRESHOLDS:
        if cp_loss >= lower:
            label = name
        else:
            break
    return label
