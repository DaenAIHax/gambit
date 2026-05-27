"""Benchmark SQLite vs DuckDB on a mrblunder-shaped workload.

Generates N synthetic Games + Positions rows (avg ~40 ply per game),
loads them into a fresh SQLite file and a fresh DuckDB file using a
hand-written schema that mirrors the real columns + indexes, then
runs a set of representative queries on each and prints latency.

Usage:
    .venv/bin/python scripts/dev/bench-db.py [N_games]
"""
from __future__ import annotations

import json
import os
import random
import shutil
import statistics
import sys
import tempfile
import time
import uuid
from datetime import datetime, timedelta, timezone

from sqlalchemy import create_engine, text


N_GAMES = int(sys.argv[1]) if len(sys.argv) > 1 else 10_000
PLY_PER_GAME = 40
SEED = 42


# -------- Schema (DDL only; both dialects supported) --------------------------

DDL_SQLITE = [
    """
    CREATE TABLE games (
        id BLOB PRIMARY KEY,
        played_at TIMESTAMP NOT NULL,
        user_color CHAR(1) NOT NULL,
        opponent_type TEXT NOT NULL,
        opponent_strength INTEGER,
        time_control TEXT,
        eco_code CHAR(3),
        opening_name TEXT,
        result CHAR(3),
        termination TEXT,
        pgn TEXT NOT NULL,
        source TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'played',
        metadata TEXT,
        created_at TIMESTAMP NOT NULL
    )
    """,
    "CREATE INDEX idx_games_played_at ON games(played_at DESC)",
    "CREATE INDEX idx_games_eco ON games(eco_code)",
    "CREATE INDEX idx_games_opponent ON games(opponent_type, opponent_strength)",
    "CREATE INDEX idx_games_kind ON games(kind)",
    """
    CREATE TABLE positions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        game_id BLOB NOT NULL,
        move_number INTEGER NOT NULL,
        side_to_move CHAR(1) NOT NULL,
        fen TEXT NOT NULL,
        position_key TEXT NOT NULL,
        move_san TEXT,
        move_uci TEXT,
        elapsed_ms INTEGER
    )
    """,
    "CREATE INDEX idx_positions_game ON positions(game_id)",
    "CREATE INDEX idx_positions_position_key ON positions(position_key)",
]

DDL_DUCKDB = [
    """
    CREATE TABLE games (
        id UUID PRIMARY KEY,
        played_at TIMESTAMP NOT NULL,
        user_color VARCHAR(1) NOT NULL,
        opponent_type TEXT NOT NULL,
        opponent_strength INTEGER,
        time_control TEXT,
        eco_code VARCHAR(3),
        opening_name TEXT,
        result VARCHAR(3),
        termination TEXT,
        pgn TEXT NOT NULL,
        source TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'played',
        metadata JSON,
        created_at TIMESTAMP NOT NULL
    )
    """,
    "CREATE INDEX idx_games_played_at ON games(played_at)",
    "CREATE INDEX idx_games_eco ON games(eco_code)",
    "CREATE INDEX idx_games_opponent ON games(opponent_type, opponent_strength)",
    "CREATE INDEX idx_games_kind ON games(kind)",
    """
    CREATE TABLE positions (
        id BIGINT PRIMARY KEY,
        game_id UUID NOT NULL,
        move_number INTEGER NOT NULL,
        side_to_move VARCHAR(1) NOT NULL,
        fen TEXT NOT NULL,
        position_key TEXT NOT NULL,
        move_san TEXT,
        move_uci TEXT,
        elapsed_ms INTEGER
    )
    """,
    "CREATE INDEX idx_positions_game ON positions(game_id)",
    "CREATE INDEX idx_positions_position_key ON positions(position_key)",
]


# -------- Synthetic dataset ---------------------------------------------------

ECO_POOL = [f"{l}{i:02d}" for l in "ABCDE" for i in range(0, 100)]
TC_POOL = ["180", "300+3", "600", "1800+20", None]
OPPS = [f"player_{i:05d}" for i in range(2_000)]


def gen_game_rows(n):
    rng = random.Random(SEED)
    base = datetime(2024, 1, 1, tzinfo=timezone.utc)
    rows = []
    for i in range(n):
        gid = uuid.uuid4()
        played = base + timedelta(seconds=i * 60)
        eco = rng.choice(ECO_POOL)
        opp = rng.choice(OPPS)
        rows.append(dict(
            id=gid,
            played_at=played,
            user_color=rng.choice(["w", "b"]),
            opponent_type="chesscom-human",
            opponent_strength=rng.randint(800, 2400),
            time_control=rng.choice(TC_POOL),
            eco_code=eco,
            opening_name=f"Opening {eco}",
            result=rng.choice(["1-0", "0-1", "1/2"]),
            termination="normal",
            pgn=f"[Event \"bench\"]\n[ECO \"{eco}\"]\n1. e4 e5 2. Nf3 Nc6\n",
            source="bench",
            kind="played",
            metadata={
                "chesscom_url": f"https://www.chess.com/g/{gid.hex[:12]}",
                "opponent": opp,
            },
            created_at=played,
        ))
    return rows


def gen_position_rows(game_id, n_ply):
    out = []
    for ply in range(n_ply):
        side = "w" if ply % 2 == 0 else "b"
        out.append(dict(
            game_id=game_id,
            move_number=ply // 2 + 1,
            side_to_move=side,
            fen=(
                "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR "
                f"{side} - - 0 {ply // 2 + 1}"
            ),
            position_key=(
                "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR "
                f"{side} - -"
            ),
            move_san="e4" if ply == 0 else "Nf3",
            move_uci="e2e4" if ply == 0 else "g1f3",
            elapsed_ms=1000 + ply * 50,
        ))
    return out


# -------- Loaders -------------------------------------------------------------

def load_sqlite(engine, n_games):
    with engine.begin() as c:
        c.execute(text("PRAGMA journal_mode = WAL"))
        c.execute(text("PRAGMA synchronous = NORMAL"))
        for stmt in DDL_SQLITE:
            c.execute(text(stmt))

    games = gen_game_rows(n_games)
    t0 = time.perf_counter()
    with engine.begin() as conn:
        conn.execute(text("""
            INSERT INTO games (id, played_at, user_color, opponent_type,
              opponent_strength, time_control, eco_code, opening_name,
              result, termination, pgn, source, kind, metadata, created_at)
            VALUES (:id, :played_at, :user_color, :opponent_type,
              :opponent_strength, :time_control, :eco_code, :opening_name,
              :result, :termination, :pgn, :source, :kind, :metadata,
              :created_at)
        """), [{**g, "id": g["id"].bytes,
                "metadata": json.dumps(g["metadata"])} for g in games])

        pos_rows = []
        for g in games:
            for p in gen_position_rows(g["id"], PLY_PER_GAME):
                p["game_id"] = p["game_id"].bytes
                pos_rows.append(p)
                if len(pos_rows) >= 5000:
                    conn.execute(text("""
                        INSERT INTO positions (game_id, move_number,
                          side_to_move, fen, position_key, move_san,
                          move_uci, elapsed_ms)
                        VALUES (:game_id, :move_number, :side_to_move,
                          :fen, :position_key, :move_san, :move_uci,
                          :elapsed_ms)
                    """), pos_rows)
                    pos_rows = []
        if pos_rows:
            conn.execute(text("""
                INSERT INTO positions (game_id, move_number, side_to_move,
                  fen, position_key, move_san, move_uci, elapsed_ms)
                VALUES (:game_id, :move_number, :side_to_move, :fen,
                  :position_key, :move_san, :move_uci, :elapsed_ms)
            """), pos_rows)
    return time.perf_counter() - t0, games


def load_duckdb(duck_path, n_games):
    """Bypass SQLAlchemy — DuckDB row-by-row INSERT is pathologically
    slow. Idiomatic bulk path is CSV → `COPY FROM`, which streams at
    near-disk speed."""
    import csv as _csv
    import duckdb

    conn = duckdb.connect(duck_path)
    for stmt in DDL_DUCKDB:
        conn.execute(stmt)

    games = gen_game_rows(n_games)
    workdir = os.path.dirname(duck_path)
    games_csv = os.path.join(workdir, "games.csv")
    pos_csv = os.path.join(workdir, "positions.csv")

    t0 = time.perf_counter()

    # Games CSV
    with open(games_csv, "w", newline="") as f:
        w = _csv.writer(f)
        w.writerow([
            "id", "played_at", "user_color", "opponent_type",
            "opponent_strength", "time_control", "eco_code",
            "opening_name", "result", "termination", "pgn", "source",
            "kind", "metadata", "created_at",
        ])
        for g in games:
            w.writerow([
                str(g["id"]), g["played_at"].isoformat(), g["user_color"],
                g["opponent_type"], g["opponent_strength"],
                g["time_control"] or "", g["eco_code"], g["opening_name"],
                g["result"], g["termination"], g["pgn"], g["source"],
                g["kind"], json.dumps(g["metadata"]),
                g["created_at"].isoformat(),
            ])

    # Positions CSV
    with open(pos_csv, "w", newline="") as f:
        w = _csv.writer(f)
        w.writerow([
            "id", "game_id", "move_number", "side_to_move", "fen",
            "position_key", "move_san", "move_uci", "elapsed_ms",
        ])
        next_pos_id = 1
        for g in games:
            gid_str = str(g["id"])
            for p in gen_position_rows(g["id"], PLY_PER_GAME):
                w.writerow([
                    next_pos_id, gid_str, p["move_number"],
                    p["side_to_move"], p["fen"], p["position_key"],
                    p["move_san"], p["move_uci"], p["elapsed_ms"],
                ])
                next_pos_id += 1

    conn.execute(
        f"COPY games FROM '{games_csv}' (FORMAT CSV, HEADER, NULLSTR '')"
    )
    conn.execute(
        f"COPY positions FROM '{pos_csv}' (FORMAT CSV, HEADER, NULLSTR '')"
    )
    conn.close()
    return time.perf_counter() - t0, games


# -------- Queries -------------------------------------------------------------

def run_queries(engine, sample_game, dialect):
    sample_id_native = (
        sample_game["id"].bytes if dialect == "sqlite"
        else str(sample_game["id"])
    )
    sample_eco = sample_game["eco_code"]
    sample_opp = sample_game["metadata"]["opponent"]

    if dialect == "sqlite":
        json_extract = "json_extract(metadata, '$.opponent')"
    else:
        json_extract = "json_extract_string(metadata, '$.opponent')"

    queries = [
        ("pk lookup (1 game by id)",
         "SELECT * FROM games WHERE id = :id",
         {"id": sample_id_native}),
        ("filter eco + order played_at desc limit 50",
         "SELECT id, played_at, opponent_strength "
         "FROM games WHERE eco_code = :e "
         "ORDER BY played_at DESC LIMIT 50",
         {"e": sample_eco}),
        ("aggregate: count + avg_rating per ECO",
         "SELECT eco_code, count(*), avg(opponent_strength) "
         "FROM games GROUP BY eco_code ORDER BY count(*) DESC LIMIT 10",
         {}),
        ("join games + positions, count plies for 100 games",
         "SELECT g.id, count(p.id) AS plies "
         "FROM games g JOIN positions p ON p.game_id = g.id "
         "GROUP BY g.id LIMIT 100",
         {}),
        ("search by opponent (JSON — no index)",
         f"SELECT id FROM games WHERE {json_extract} = :opp",
         {"opp": sample_opp}),
        ("position_key lookup (start position)",
         "SELECT count(*) FROM positions WHERE position_key = :pk",
         {"pk": "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w - -"}),
        ("aggregate: avg(opponent_strength) by month",
         "SELECT strftime('%Y-%m', played_at) AS m, "
         "       avg(opponent_strength) "
         "FROM games GROUP BY m ORDER BY m DESC LIMIT 12"
         if dialect == "sqlite"
         else "SELECT strftime(played_at, '%Y-%m') AS m, "
              "       avg(opponent_strength) "
              "FROM games GROUP BY m ORDER BY m DESC LIMIT 12",
         {}),
    ]

    out = []
    with engine.connect() as c:
        for label, sql, params in queries:
            durations = []
            n = None
            for _ in range(3):
                t0 = time.perf_counter()
                rows = c.execute(text(sql), params).fetchall()
                durations.append((time.perf_counter() - t0) * 1000)
                n = len(rows)
            out.append((label, statistics.median(durations), n))
    return out


def file_size_mb(path):
    return os.path.getsize(path) / 1024 / 1024 if os.path.isfile(path) else 0


def main():
    print(f"\nN_GAMES = {N_GAMES:,}, PLY/game = {PLY_PER_GAME}")
    print(f"=> positions = {N_GAMES * PLY_PER_GAME:,}\n")

    workdir = tempfile.mkdtemp(prefix="mrblunder-bench-")
    sqlite_path = os.path.join(workdir, "bench.db")
    duck_path = os.path.join(workdir, "bench.duckdb")

    rows = []
    configs = [
        ("SQLite", f"sqlite:///{sqlite_path}", sqlite_path, "sqlite"),
        ("DuckDB", f"duckdb:///{duck_path}", duck_path, "duckdb"),
    ]
    for label, url, path, dialect in configs:
        print(f"=== {label} ===")
        engine = create_engine(url, future=True)
        try:
            if dialect == "sqlite":
                dt_load, games = load_sqlite(engine, N_GAMES)
            else:
                engine.dispose()  # native appender opens its own conn
                dt_load, games = load_duckdb(path, N_GAMES)
                engine = create_engine(url, future=True)
        except Exception as exc:
            print(f"  LOAD FAILED: {type(exc).__name__}: {exc}")
            engine.dispose()
            continue
        size = file_size_mb(path)
        print(f"  load: {dt_load:.2f}s ({N_GAMES/dt_load:.0f} games/s), "
              f"file: {size:.1f} MB")
        sample = games[len(games) // 2]
        try:
            results = run_queries(engine, sample, dialect)
        except Exception as exc:
            print(f"  QUERY FAILED: {type(exc).__name__}: {exc}")
            engine.dispose()
            continue
        engine.dispose()

        for q_label, ms, n in results:
            print(f"  {q_label:<54s} {ms:>10.2f} ms ({n} rows)")
            rows.append((label, q_label, ms, n))
        print()

    # Side-by-side
    print("=== side by side (median ms, lower = better) ===")
    queries = []
    seen = set()
    for r in rows:
        if r[1] not in seen:
            seen.add(r[1])
            queries.append(r[1])
    print(f"  {'query':<54s} {'SQLite':>10} {'DuckDB':>10}  ratio")
    for q in queries:
        sq = next((r[2] for r in rows if r[0] == "SQLite" and r[1] == q), None)
        du = next((r[2] for r in rows if r[0] == "DuckDB" and r[1] == q), None)
        if sq is not None and du is not None and du > 0:
            ratio = f"{sq / du:.1f}x" + (" (Duck)" if sq > du else " (SQLite)")
        else:
            ratio = "—"
        sq_s = f"{sq:.2f}" if sq is not None else "—"
        du_s = f"{du:.2f}" if du is not None else "—"
        print(f"  {q:<54s} {sq_s:>10} {du_s:>10}  {ratio}")

    shutil.rmtree(workdir, ignore_errors=True)


if __name__ == "__main__":
    main()
