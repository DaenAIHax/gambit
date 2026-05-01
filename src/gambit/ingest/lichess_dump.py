"""Stream a Lichess monthly dump (PGN.zst) to compute ELO baselines.

The dump is large (tens of GB compressed); we never read it into memory.
Strategy:

1. Open the .pgn.zst file as a streaming zstd decoder
2. Wrap as a text stream and feed `chess.pgn.read_game()` iteratively
3. Skip games that don't carry inline `[%eval ...]` annotations (only
   games where the Lichess user enabled "Computer Analysis" do)
4. For every move played by a side in band B, compute the centipawn
   loss (eval(prev) + eval(next), both from the mover's POV after sign
   flips), bucket by (rating_band, phase)
5. Stop scanning a band once it has enough samples (per `sample_per_band`)
6. Aggregate per-bucket: count, mean, p25/p50/p75/p90
7. Persist to `elo_baselines` with a unique (band, phase, source) key
"""

from __future__ import annotations

import io
import logging
import os
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from statistics import quantiles

import chess
import chess.pgn
import zstandard as zstd
from sqlalchemy.dialects.postgresql import insert as pg_insert

from gambit.analysis.phase import classify_phase
from gambit.db import SessionLocal
from gambit.db.models import EloBaseline

logger = logging.getLogger(__name__)

EVAL_PATTERN = re.compile(r"\[%eval\s+([^\]]+)\]")

# rating bands: half-open intervals, lower bound inclusive
DEFAULT_BANDS: tuple[tuple[int, int, str], ...] = (
    (0, 1200, "<1200"),
    (1200, 1400, "1200-1399"),
    (1400, 1600, "1400-1599"),
    (1600, 1800, "1600-1799"),
    (1800, 2000, "1800-1999"),
    (2000, 2200, "2000-2199"),
    (2200, 2400, "2200-2399"),
    (2400, 9999, "2400+"),
)


@dataclass
class BaselineProgress:
    source: str
    games_seen: int = 0
    games_with_eval: int = 0
    games_used: int = 0  # games that contributed to at least one band
    bands_completed: list[str] = field(default_factory=list)
    started_at: datetime | None = None
    completed_at: datetime | None = None
    error: str | None = None
    rows_written: int = 0

    @property
    def status(self) -> str:
        if self.error:
            return "failed"
        if self.completed_at:
            return "completed"
        if self.started_at:
            return "running"
        return "pending"


def _parse_eval_token(tok: str) -> tuple[int | None, int | None]:
    tok = tok.strip()
    if tok.startswith("#"):
        try:
            return None, int(tok[1:].strip())
        except ValueError:
            return None, None
    try:
        return int(round(float(tok) * 100)), None
    except ValueError:
        return None, None


def _band_for_rating(rating: int, bands: tuple[tuple[int, int, str], ...]) -> str | None:
    for lo, hi, label in bands:
        if lo <= rating < hi:
            return label
    return None


def _stream_games(path: Path):
    """Yield parsed `chess.pgn.Game` objects from a .pgn.zst dump."""
    with open(path, "rb") as f:
        dctx = zstd.ZstdDecompressor()
        with dctx.stream_reader(f) as reader:
            text = io.TextIOWrapper(reader, encoding="utf-8", errors="replace")
            while True:
                game = chess.pgn.read_game(text)
                if game is None:
                    return
                yield game


def _percentile(sorted_values: list[float], p: float) -> float:
    if not sorted_values:
        return 0.0
    if len(sorted_values) == 1:
        return float(sorted_values[0])
    # nearest-rank percentile (no interpolation): good enough for a baseline
    k = int(round((p / 100.0) * (len(sorted_values) - 1)))
    return float(sorted_values[k])


def build_elo_baseline(
    dump_path: str | os.PathLike,
    *,
    sample_per_band: int = 5000,
    bands: tuple[tuple[int, int, str], ...] = DEFAULT_BANDS,
    progress: BaselineProgress | None = None,
    max_games_seen: int | None = None,
) -> BaselineProgress:
    """Walk the Lichess dump, accumulate cp_loss buckets per band & phase,
    persist to elo_baselines. Stops scanning once every band reached
    `sample_per_band` *games* (not moves) — bands with rare populations
    may stay below the target if the dump runs out first."""
    path = Path(dump_path)
    if not path.exists():
        raise FileNotFoundError(path)

    source_label = path.stem.replace(".pgn", "")  # e.g. lichess_db_standard_rated_2025-12

    if progress is None:
        progress = BaselineProgress(source=source_label)
    progress.started_at = datetime.now(timezone.utc)

    band_labels = [b[2] for b in bands]
    # band -> phase -> list[int]
    losses: dict[str, dict[str, list[int]]] = {
        bl: {"all": [], "opening": [], "middlegame": [], "endgame": []}
        for bl in band_labels
    }
    games_per_band: dict[str, int] = dict.fromkeys(band_labels, 0)

    try:
        for game in _stream_games(path):
            progress.games_seen += 1
            if max_games_seen is not None and progress.games_seen >= max_games_seen:
                break

            # quick reject if no eval anywhere in main line
            # (cheap heuristic: check the first comment)
            first_node = game.next()
            if first_node is None or "%eval" not in (first_node.comment or ""):
                continue
            progress.games_with_eval += 1

            try:
                white_elo = int(game.headers.get("WhiteElo", "?"))
                black_elo = int(game.headers.get("BlackElo", "?"))
            except ValueError:
                continue

            white_band = _band_for_rating(white_elo, bands)
            black_band = _band_for_rating(black_elo, bands)
            if white_band is None and black_band is None:
                continue
            # if both bands are full, skip the game entirely
            white_full = (
                white_band is None
                or games_per_band[white_band] >= sample_per_band
            )
            black_full = (
                black_band is None
                or games_per_band[black_band] >= sample_per_band
            )
            if white_full and black_full:
                continue

            # walk through the game collecting eval per node
            board = game.board()
            prev_eval_white: int | None = None
            prev_eval_mate: int | None = None
            game_contributed = False

            node = game
            while node.variations:
                next_node = node.variation(0)
                move = next_node.move

                m = EVAL_PATTERN.search(next_node.comment or "")
                cur_eval_white = cur_eval_mate = None
                if m:
                    cur_eval_white, cur_eval_mate = _parse_eval_token(m.group(1))

                # cp_loss is the loss attributed to the mover going from
                # `node` -> `next_node`. Mover side = board.turn BEFORE push.
                mover_white = board.turn == chess.WHITE
                mover_band = (
                    white_band if mover_white else black_band
                )
                if mover_band is not None and games_per_band[mover_band] < sample_per_band:
                    if (
                        prev_eval_white is not None
                        and cur_eval_white is not None
                        and prev_eval_mate is None
                        and cur_eval_mate is None
                    ):
                        # both prev and cur are white-POV centipawns
                        # mover-POV: prev_for_mover = prev * (1 if white else -1)
                        # cur is from white POV after the move (side has flipped)
                        # cp_loss = prev_mover_pov - (-cur_mover_pov)
                        #        = prev_mover_pov + cur_mover_pov where cur in white POV
                        sign = 1 if mover_white else -1
                        prev_mover = sign * prev_eval_white
                        cur_mover = sign * cur_eval_white
                        cp_loss = max(prev_mover - (-cur_mover), 0)
                        # phase based on board BEFORE the move
                        phase = classify_phase(
                            board, has_eco=bool(game.headers.get("ECO"))
                        )
                        losses[mover_band]["all"].append(cp_loss)
                        losses[mover_band][phase].append(cp_loss)
                        game_contributed = True

                board.push(move)
                prev_eval_white = cur_eval_white
                prev_eval_mate = cur_eval_mate
                node = next_node

            if game_contributed:
                progress.games_used += 1
                if white_band and not white_full:
                    games_per_band[white_band] += 1
                if black_band and not black_full:
                    games_per_band[black_band] += 1
                # check if all bands hit their cap → early exit
                if all(games_per_band[bl] >= sample_per_band for bl in band_labels):
                    break

        # persist aggregates
        rows = 0
        db = SessionLocal()
        try:
            for band_label in band_labels:
                for phase_label in ("all", "opening", "middlegame", "endgame"):
                    arr = losses[band_label][phase_label]
                    if not arr:
                        continue
                    sorted_arr = sorted(arr)
                    n_moves = len(sorted_arr)
                    mean = sum(sorted_arr) / n_moves
                    stmt = pg_insert(EloBaseline).values(
                        rating_band=band_label,
                        phase=phase_label,
                        n_games=games_per_band[band_label],
                        n_moves=n_moves,
                        mean_cp_loss=round(mean, 2),
                        p25_cp_loss=round(_percentile(sorted_arr, 25), 2),
                        p50_cp_loss=round(_percentile(sorted_arr, 50), 2),
                        p75_cp_loss=round(_percentile(sorted_arr, 75), 2),
                        p90_cp_loss=round(_percentile(sorted_arr, 90), 2),
                        source=source_label,
                    )
                    stmt = stmt.on_conflict_do_update(
                        constraint="uq_elo_baselines",
                        set_=dict(
                            n_games=stmt.excluded.n_games,
                            n_moves=stmt.excluded.n_moves,
                            mean_cp_loss=stmt.excluded.mean_cp_loss,
                            p25_cp_loss=stmt.excluded.p25_cp_loss,
                            p50_cp_loss=stmt.excluded.p50_cp_loss,
                            p75_cp_loss=stmt.excluded.p75_cp_loss,
                            p90_cp_loss=stmt.excluded.p90_cp_loss,
                            computed_at=datetime.now(timezone.utc),
                        ),
                    )
                    db.execute(stmt)
                    rows += 1
            db.commit()
        finally:
            db.close()

        progress.rows_written = rows
        progress.bands_completed = [
            b for b, n in games_per_band.items() if n >= sample_per_band
        ]
        progress.completed_at = datetime.now(timezone.utc)
        return progress
    except Exception as exc:
        progress.error = f"{type(exc).__name__}: {exc}"
        logger.exception("lichess baseline failed")
        return progress
