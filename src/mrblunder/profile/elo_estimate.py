"""Estimate the user's playing strength by comparing their average
centipawn-loss against the precomputed Lichess Elo baselines.

Approach (deliberately simple — pgvector-based similarity is deferred
to v1.1 per DESIGN.md §8):

1. Take the user's mean cp_loss across all their analysed user-side
   moves (optionally filtered by phase / source / opponent_type)
2. Walk the elo_baselines rows for the same phase, ordered by midpoint
   rating, and find the two adjacent bands that bracket the user's
   value
3. Linearly interpolate the user's estimated rating between those two
   band midpoints based on where their mean lies between the bands'
   means
4. Report the chosen baselines + the estimate, so a future LLM coach
   can phrase it however it wants ("your average loss puts you around
   1750 — look at bands 1600-1799 (mean 110cp) vs 1800-1999 (mean 80cp)")
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Literal

from sqlalchemy import text

from mrblunder.db import SessionLocal

Phase = Literal["all", "opening", "middlegame", "endgame"]

BAND_PATTERN = re.compile(r"^(<|)(\d+)(?:-(\d+)|\+|)$")


@dataclass
class BandStat:
    rating_band: str
    midpoint: int
    mean_cp_loss: float
    n_games: int
    n_moves: int


@dataclass
class EloEstimate:
    user_mean_cp_loss: float | None
    user_n_moves: int
    phase: Phase
    source: str | None
    estimated_rating: int | None
    estimated_band: str | None
    interpolation: str  # 'lower-bound' | 'upper-bound' | 'between' | 'no-data'
    bracket_lower: BandStat | None
    bracket_upper: BandStat | None
    all_bands: list[BandStat]


def _band_midpoint(band: str) -> int:
    """'<1200' -> 1100, '1200-1399' -> 1300, '2400+' -> 2500"""
    if band.startswith("<"):
        try:
            top = int(band[1:])
            return max(top - 100, top // 2)
        except ValueError:
            return 1000
    if band.endswith("+"):
        try:
            return int(band[:-1]) + 100
        except ValueError:
            return 2500
    m = BAND_PATTERN.match(band)
    if m and m.group(2) and m.group(3):
        return (int(m.group(2)) + int(m.group(3))) // 2
    return 0


def _user_mean_cp_loss(
    db,
    *,
    phase: Phase = "all",
    source: str | None = None,
    half_life_days: float | None = 180.0,
) -> tuple[float | None, int]:
    """Average cp_loss across the user's own moves, optionally filtered by
    phase or game source. Returns (mean_or_None, n_moves).

    If `half_life_days` is set, each move is weighted by
    `exp(-Δt / half_life)` where Δt is days since the game was played, so
    recent games dominate the average. Pass `None` for an unweighted mean.
    """
    where = ["p.move_uci IS NOT NULL", "p.side_to_move <> g.user_color", "mf.centipawn_loss IS NOT NULL"]
    params: dict[str, object] = {}
    if phase != "all":
        where.append("mf.phase = :phase")
        params["phase"] = phase
    if source is not None:
        where.append("g.source = :source")
        params["source"] = source

    if half_life_days is None:
        avg_expr = "AVG(CAST(mf.centipawn_loss AS NUMERIC))"
    else:
        # exp(-ln(2) * age_days / half_life)  → weight halves every half_life.
        # `age_days` is the only piece that depends on the dialect:
        #   Postgres:  EXTRACT(EPOCH FROM (NOW() - g.played_at)) / 86400
        #   SQLite:    julianday('now') - julianday(g.played_at)
        # Both yield a fractional day count. We pick the form from the
        # bound engine's dialect (db.bind, fall back to the default).
        from mrblunder.db.session import engine as _engine
        dialect = (db.bind or _engine).dialect.name
        if dialect == "postgresql":
            age_days_expr = "EXTRACT(EPOCH FROM (NOW() - g.played_at)) / 86400"
        else:
            age_days_expr = "(julianday('now') - julianday(g.played_at))"
        avg_expr = (
            f"SUM(EXP(-LN(2) * {age_days_expr} / :hl) "
            "    * CAST(mf.centipawn_loss AS NUMERIC)) "
            f"/ NULLIF(SUM(EXP(-LN(2) * {age_days_expr} / :hl)), 0)"
        )
        params["hl"] = half_life_days

    sql = f"""
        SELECT {avg_expr} AS m, COUNT(*) AS n
        FROM positions p
        JOIN move_features mf ON mf.position_id = p.id
        JOIN games g ON g.id = p.game_id
        WHERE {" AND ".join(where)}
    """
    row = db.execute(text(sql), params).first()
    if row is None or row.n == 0 or row.m is None:
        return None, 0
    return float(row.m), int(row.n)


def _load_baselines(db, *, phase: Phase, source: str | None) -> list[BandStat]:
    sql = """
        SELECT rating_band, mean_cp_loss, n_games, n_moves
        FROM elo_baselines
        WHERE phase = :phase
    """
    params: dict[str, object] = {"phase": phase}
    if source is not None:
        sql += " AND source = :source"
        params["source"] = source
    rows = db.execute(text(sql), params).all()
    bands = [
        BandStat(
            rating_band=r.rating_band,
            midpoint=_band_midpoint(r.rating_band),
            mean_cp_loss=float(r.mean_cp_loss) if r.mean_cp_loss is not None else float("inf"),
            n_games=int(r.n_games),
            n_moves=int(r.n_moves),
        )
        for r in rows
    ]
    bands.sort(key=lambda b: b.midpoint)
    return bands


def _interpolate(
    user_mean: float, bands: list[BandStat]
) -> tuple[int | None, str | None, str, BandStat | None, BandStat | None]:
    """Lower cp_loss = stronger play, so band means are MONOTONICALLY DECREASING
    in midpoint ordering. We bracket the user's value accordingly."""
    if not bands:
        return None, None, "no-data", None, None

    # bands are sorted by midpoint asc; for each consecutive pair, mean_cp_loss
    # should generally decrease (higher rating = lower loss). Find the pair
    # (lower, upper) where lower.mean >= user_mean >= upper.mean.
    if user_mean >= bands[0].mean_cp_loss:
        # User loses MORE than the weakest band — clamp to that band
        b = bands[0]
        return b.midpoint, b.rating_band, "lower-bound", b, None
    if user_mean <= bands[-1].mean_cp_loss:
        # User loses LESS than the strongest band — clamp to top
        b = bands[-1]
        return b.midpoint, b.rating_band, "upper-bound", None, b

    for lo, hi in zip(bands, bands[1:]):
        if lo.mean_cp_loss >= user_mean >= hi.mean_cp_loss:
            span = lo.mean_cp_loss - hi.mean_cp_loss
            if span <= 0:
                return lo.midpoint, lo.rating_band, "between", lo, hi
            t = (lo.mean_cp_loss - user_mean) / span  # 0 at lo, 1 at hi
            est = round(lo.midpoint + t * (hi.midpoint - lo.midpoint))
            # band that contains the estimate, by midpoint distance
            chosen = lo if abs(est - lo.midpoint) <= abs(est - hi.midpoint) else hi
            return est, chosen.rating_band, "between", lo, hi

    # fallback (shouldn't normally hit): pick the closest by mean
    closest = min(bands, key=lambda b: abs(b.mean_cp_loss - user_mean))
    return closest.midpoint, closest.rating_band, "between", closest, None


def estimate_user_elo(
    *,
    phase: Phase = "all",
    source: str | None = None,
    baseline_source: str | None = None,
    half_life_days: float | None = 180.0,
) -> EloEstimate:
    """Compute one ELO estimate.

    `source`: filter user games (e.g. 'chesscom-import'); None = all.
    `baseline_source`: pin a specific elo_baselines source label (e.g.
        'lichess_db_standard_rated_2025-12'); None = use any (will mix).
    `half_life_days`: time-decay half-life applied to per-move weights.
        Default 180 days; pass `None` for an unweighted mean.
    """
    db = SessionLocal()
    try:
        user_mean, n_moves = _user_mean_cp_loss(
            db, phase=phase, source=source, half_life_days=half_life_days
        )
        bands = _load_baselines(db, phase=phase, source=baseline_source)

        if user_mean is None or not bands:
            return EloEstimate(
                user_mean_cp_loss=user_mean,
                user_n_moves=n_moves,
                phase=phase,
                source=source,
                estimated_rating=None,
                estimated_band=None,
                interpolation="no-data",
                bracket_lower=None,
                bracket_upper=None,
                all_bands=bands,
            )

        est, band_label, mode, lo, hi = _interpolate(user_mean, bands)
        return EloEstimate(
            user_mean_cp_loss=round(user_mean, 2),
            user_n_moves=n_moves,
            phase=phase,
            source=source,
            estimated_rating=est,
            estimated_band=band_label,
            interpolation=mode,
            bracket_lower=lo,
            bracket_upper=hi,
            all_bands=bands,
        )
    finally:
        db.close()
