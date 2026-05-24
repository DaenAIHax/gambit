"""Bulk-ingest a sample of a Lichess monthly dump as study material.

Use this to dogfood the cross-game search, the opening classifier, and
(soon) the pawn-structure detector on real games at scale, without having
to actually play thousands of games yourself. Imported games are tagged
`kind='study'`, `source='lichess-sample'` so they never tilt your own
Elo / accuracy aggregates.

CLI:

    # download a small old dump (cheap; ~100MB for 2014-08)
    python -m mrblunder.ingest.lichess_sample download --month 2014-08

    # ingest N games with optional filters
    python -m mrblunder.ingest.lichess_sample import \\
        --month 2014-08 --limit 10000 \\
        --min-rating 1500 --max-rating 2200 \\
        --time-class blitz

    # validate the opening classifier against the dump's ECO header
    python -m mrblunder.ingest.lichess_sample validate-openings \\
        --limit 5000

Why old months? The newest standard dumps are ~50 GB compressed; for
testing we only need diversity, not volume. 2014-08 is ~100 MB,
hundreds of thousands of games — plenty.
"""

from __future__ import annotations

import argparse
import logging
import os
import sys
import uuid
from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from urllib.request import urlopen

import chess
import chess.pgn

from mrblunder.db import SessionLocal
from mrblunder.db.models import Game, Position
from mrblunder.ingest.lichess_dump import _stream_games

logger = logging.getLogger(__name__)


DEFAULT_DUMP_DIR = Path(os.environ.get("MRBLUNDER_DATA_DIR", "/app/.data/lichess"))


def dump_url(month: str) -> str:
    """Canonical URL for a Lichess standard-rated monthly dump."""
    return f"https://database.lichess.org/standard/lichess_db_standard_rated_{month}.pgn.zst"


def dump_path(month: str, base: Path = DEFAULT_DUMP_DIR) -> Path:
    return base / f"lichess_db_standard_rated_{month}.pgn.zst"


def download(month: str, base: Path = DEFAULT_DUMP_DIR, *, force: bool = False) -> Path:
    base.mkdir(parents=True, exist_ok=True)
    target = dump_path(month, base)
    if target.exists() and not force:
        logger.info("dump already present: %s", target)
        return target
    url = dump_url(month)
    logger.info("downloading %s → %s", url, target)
    tmp = target.with_suffix(target.suffix + ".partial")
    with urlopen(url) as resp, open(tmp, "wb") as out:
        # Stream in chunks so large dumps don't blow up memory.
        chunk = resp.read(1024 * 1024)
        n = 0
        while chunk:
            out.write(chunk)
            n += len(chunk)
            if n % (50 * 1024 * 1024) < len(chunk):
                logger.info("  %d MB downloaded", n // (1024 * 1024))
            chunk = resp.read(1024 * 1024)
    tmp.rename(target)
    return target


# ---------- Import ----------

@dataclass
class ImportFilters:
    min_rating: int | None = None
    max_rating: int | None = None
    time_class: str | None = None   # 'bullet' | 'blitz' | 'rapid' | 'classical'
    result_only: str | None = None  # '1-0' | '0-1' | '1/2-1/2'


# Lichess TimeControl strings → bucket. e.g. "300+0" = 5+0 = blitz.
def _classify_time_control(tc: str | None) -> str | None:
    if not tc:
        return None
    if "+" not in tc:
        return None
    try:
        base_s, inc_s = tc.split("+", 1)
        base = int(base_s)
        inc = int(inc_s)
    except ValueError:
        return None
    estimated = base + 40 * inc
    if estimated < 30:
        return "ultrabullet"
    if estimated < 180:
        return "bullet"
    if estimated < 480:
        return "blitz"
    if estimated < 1500:
        return "rapid"
    return "classical"


def _pass_filters(headers: dict, filters: ImportFilters) -> bool:
    if filters.min_rating is not None or filters.max_rating is not None:
        try:
            w = int(headers.get("WhiteElo", "0"))
            b = int(headers.get("BlackElo", "0"))
        except ValueError:
            return False
        mn = min(w, b)
        mx = max(w, b)
        if filters.min_rating is not None and mn < filters.min_rating:
            return False
        if filters.max_rating is not None and mx > filters.max_rating:
            return False
    if filters.time_class is not None:
        tc_bucket = _classify_time_control(headers.get("TimeControl"))
        if tc_bucket != filters.time_class:
            return False
    if filters.result_only is not None:
        if headers.get("Result") != filters.result_only:
            return False
    return True


@dataclass
class ImportProgress:
    seen: int = 0
    matched: int = 0
    inserted: int = 0
    errors: int = 0
    started_at: datetime | None = None
    completed_at: datetime | None = None
    eco_counts: Counter = field(default_factory=Counter)


def import_sample(
    dump: Path,
    *,
    limit: int = 10000,
    filters: ImportFilters | None = None,
    batch_size: int = 200,
    progress: ImportProgress | None = None,
) -> ImportProgress:
    """Stream the dump, persist up to `limit` games matching filters.

    No engine evaluations are computed (would take days for 50K games);
    Position rows are populated for the mainline so position search and
    pawn-structure detection have data to work on. Run `analyze game` on
    individual games later if you want their evals.
    """
    filters = filters or ImportFilters()
    if progress is None:
        progress = ImportProgress()
    progress.started_at = datetime.now(timezone.utc)

    db = SessionLocal()
    try:
        batch: list[chess.pgn.Game] = []
        for game in _stream_games(dump):
            progress.seen += 1
            if not _pass_filters(game.headers, filters):
                continue
            progress.matched += 1
            batch.append(game)
            if len(batch) >= batch_size:
                _flush_batch(db, batch, progress)
                batch = []
            if progress.inserted >= limit:
                break
        if batch and progress.inserted < limit:
            _flush_batch(db, batch, progress)
    finally:
        db.close()

    progress.completed_at = datetime.now(timezone.utc)
    return progress


def _flush_batch(db, batch: list[chess.pgn.Game], progress: ImportProgress) -> None:
    for g in batch:
        try:
            _persist_lichess_game(db, g)
            progress.inserted += 1
            eco = g.headers.get("ECO")
            if eco:
                progress.eco_counts[eco] += 1
        except Exception as exc:  # noqa: BLE001 — best-effort
            progress.errors += 1
            logger.warning("skipping malformed game: %s", exc)
    db.commit()


def _persist_lichess_game(db, pgn_game: chess.pgn.Game) -> None:
    headers = pgn_game.headers
    played_at = _parse_utc_date(headers.get("UTCDate"), headers.get("UTCTime"))
    result = headers.get("Result", "*")
    result_norm = result if result in ("1-0", "0-1", "1/2-1/2") else None
    # store '1/2' (3-char) for consistency with our convention
    if result_norm == "1/2-1/2":
        result_norm = "1/2"

    # No "user" in Lichess sample — pick white arbitrarily.
    user_color = "w"
    opponent_label = headers.get("Black", "lichess-sample")[:40]

    # Export the full PGN (incl. eval comments + NAGs) so the variation
    # tree / annotation UI can show whatever Lichess players left behind.
    import io as _io  # local
    exporter = chess.pgn.StringExporter(headers=True, variations=True, comments=True)
    pgn_str = pgn_game.accept(exporter)

    game = Game(
        played_at=played_at,
        user_color=user_color,
        opponent_type=f"lichess:{opponent_label}",
        opponent_strength=_parse_int(headers.get("BlackElo")),
        time_control=headers.get("TimeControl"),
        eco_code=headers.get("ECO"),
        opening_name=headers.get("Opening"),
        result=result_norm,
        termination=(headers.get("Termination") or "").lower() or None,
        pgn=pgn_str,
        source="lichess-sample",
        kind="study",
        extra={
            "white": headers.get("White"),
            "black": headers.get("Black"),
            "white_elo": headers.get("WhiteElo"),
            "black_elo": headers.get("BlackElo"),
            "event": headers.get("Event"),
            "site": headers.get("Site"),
            "lichess_game_id": _extract_lichess_id(headers.get("Site")),
        },
    )
    db.add(game)
    db.flush()

    board = pgn_game.board()
    db.add(Position(
        game_id=game.id,
        move_number=board.fullmove_number,
        side_to_move="w" if board.turn == chess.WHITE else "b",
        fen=board.fen(),
        position_key=board.epd(),
        move_san=None,
        move_uci=None,
    ))

    node: chess.pgn.GameNode = pgn_game
    while node.variations:
        next_node = node.variation(0)
        move = next_node.move
        san = board.san(move)
        board.push(move)
        db.add(Position(
            game_id=game.id,
            move_number=board.fullmove_number,
            side_to_move="w" if board.turn == chess.WHITE else "b",
            fen=board.fen(),
            position_key=board.epd(),
            move_san=san,
            move_uci=move.uci(),
        ))
        node = next_node


def _parse_int(s: str | None) -> int | None:
    if not s or s == "?":
        return None
    try:
        return int(s)
    except ValueError:
        return None


def _parse_utc_date(date_str: str | None, time_str: str | None) -> datetime:
    if date_str:
        try:
            d = date_str.replace(".", "-")
            t = time_str or "00:00:00"
            return datetime.fromisoformat(f"{d}T{t}").replace(tzinfo=timezone.utc)
        except ValueError:
            pass
    return datetime.now(timezone.utc)


def _extract_lichess_id(site: str | None) -> str | None:
    if not site or "lichess.org" not in site:
        return None
    return site.rstrip("/").rsplit("/", 1)[-1] or None


# ---------- Validate opening classifier ----------

def validate_openings(limit: int = 5000) -> None:
    """Compare our ECO classifier (replays moves, looks up positions in
    the openings book) against Lichess's PGN ECO header. Prints a
    summary by ECO family + top mismatches.
    """
    from mrblunder.openings import classify_pgn  # lazy: pulls DB schema

    db = SessionLocal()
    try:
        rows = (
            db.query(Game)
            .filter(Game.source == "lichess-sample", Game.eco_code.isnot(None))
            .limit(limit)
            .all()
        )
        if not rows:
            print("no lichess-sample games with an ECO header found; run `import` first")
            return

        matched = 0
        mismatched: list[tuple[str, str, str]] = []  # (truth, ours, opening_name)
        by_family_total: Counter = Counter()
        by_family_match: Counter = Counter()
        for g in rows:
            truth = g.eco_code
            family = truth[0] if truth else "?"
            by_family_total[family] += 1
            result = classify_pgn(g.pgn or "", db)
            ours = result[0] if result else None
            if ours == truth:
                matched += 1
                by_family_match[family] += 1
            else:
                mismatched.append((truth, ours or "—", g.opening_name or ""))

        total = len(rows)
        pct = (matched / total * 100) if total else 0.0
        print(f"validated {total} lichess-sample games")
        print(f"overall ECO match: {matched}/{total} ({pct:.1f}%)")
        print("by family:")
        for fam in sorted(by_family_total):
            mt = by_family_match[fam]
            tt = by_family_total[fam]
            print(f"  {fam}: {mt}/{tt} ({(mt / tt * 100) if tt else 0:.1f}%)")
        print(f"top mismatches (up to 20):")
        for truth, ours, name in mismatched[:20]:
            print(f"  lichess={truth} ours={ours:>3}  {name}")
    finally:
        db.close()


# ---------- CLI ----------

def _build_cli() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="python -m mrblunder.ingest.lichess_sample")
    sub = p.add_subparsers(dest="cmd", required=True)

    pd = sub.add_parser("download", help="download a Lichess monthly dump")
    pd.add_argument("--month", default="2014-08", help="YYYY-MM (default: 2014-08, small)")
    pd.add_argument("--force", action="store_true")
    pd.add_argument("--dir", default=str(DEFAULT_DUMP_DIR))

    pi = sub.add_parser("import", help="import games into the DB as kind='study'")
    pi.add_argument("--month", default="2014-08")
    pi.add_argument("--dir", default=str(DEFAULT_DUMP_DIR))
    pi.add_argument("--limit", type=int, default=10000)
    pi.add_argument("--min-rating", type=int)
    pi.add_argument("--max-rating", type=int)
    pi.add_argument("--time-class", choices=["bullet", "blitz", "rapid", "classical"])
    pi.add_argument("--result-only", choices=["1-0", "0-1", "1/2-1/2"])
    pi.add_argument("--also-download", action="store_true",
                    help="download the dump first if not already present")

    pv = sub.add_parser("validate-openings",
                        help="check our ECO classifier against Lichess's PGN header")
    pv.add_argument("--limit", type=int, default=5000)

    return p


def _main(argv: list[str] | None = None) -> int:
    logging.basicConfig(
        level=os.environ.get("MRBLUNDER_LOG_LEVEL", "INFO"),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    args = _build_cli().parse_args(argv)

    if args.cmd == "download":
        target = download(args.month, Path(args.dir), force=args.force)
        print(f"dump at {target}")
        return 0

    if args.cmd == "import":
        path = dump_path(args.month, Path(args.dir))
        if not path.exists():
            if args.also_download:
                path = download(args.month, Path(args.dir))
            else:
                print(f"dump not found at {path}; run `download` first or pass --also-download",
                      file=sys.stderr)
                return 2
        filters = ImportFilters(
            min_rating=args.min_rating,
            max_rating=args.max_rating,
            time_class=args.time_class,
            result_only=args.result_only,
        )
        print(f"importing up to {args.limit} games from {path}…")
        prog = import_sample(path, limit=args.limit, filters=filters)
        print(f"  seen={prog.seen} matched={prog.matched} inserted={prog.inserted} errors={prog.errors}")
        top = prog.eco_counts.most_common(10)
        if top:
            print("  top ECOs:", ", ".join(f"{c}={n}" for c, n in top))
        return 0

    if args.cmd == "validate-openings":
        validate_openings(limit=args.limit)
        return 0

    return 1


if __name__ == "__main__":
    sys.exit(_main())
