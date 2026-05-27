"""Openings picker API.

Powers the opening browser (frontend `/openings`): the user types a
name fragment ("caro"), gets matching variations, picks one, and
the frontend spawns a new game with that variation's UCI move list
as `start_moves`.

The book itself is the `openings` table populated from the
lichess-org/chess-openings TSVs (see mrblunder.openings.loader). Each
row already carries the SAN `pgn` it was learned from; we convert
SAN→UCI on the fly so the new-game endpoint stays UCI-only.
"""

from __future__ import annotations

import logging

import chess
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session as DbSession

from mrblunder.db import SessionLocal
from mrblunder.db.models import Opening

logger = logging.getLogger(__name__)

router = APIRouter()


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


class OpeningHit(BaseModel):
    eco: str
    name: str
    ply: int
    pgn: str            # SAN sequence as stored ("1. e4 c6 2. Nc3 d5")
    moves_uci: list[str]  # ready to feed to /api/games/new start_moves


class OpeningGroup(BaseModel):
    key: str            # "e4" | "d4" | "c4" | "Nf3" | "other"
    label: str          # human-friendly label for the button
    n_families: int     # how many distinct families live under it


class OpeningFamily(BaseModel):
    name: str           # "Caro-Kann Defense", "Sicilian Defense", ...
    eco: str            # representative ECO (the shortest-ply row's)
    n_variations: int   # how many openings rows under this family


# Macro groups keyed by SAN first move. "other" catches the long tail
# (b3, g3, b4, Na3, ...). Labels mirror what a chess player would say.
_GROUP_DEFS: list[tuple[str, str]] = [
    ("e4", "1. e4 — King's Pawn"),
    ("d4", "1. d4 — Queen's Pawn"),
    ("c4", "1. c4 — English"),
    ("Nf3", "1. Nf3 — Réti / KIA"),
    ("other", "Other first moves"),
]
_KNOWN_FIRST_MOVES = {key for key, _ in _GROUP_DEFS if key != "other"}


def _first_move_san(pgn: str) -> str:
    """Pull the first SAN token from a "1. e4 c5 2. ..." string."""
    for token in pgn.split():
        if token and token[0].isdigit() and "." in token:
            continue
        return token
    return ""


def _family_of(name: str) -> str:
    """Family is the part of the name before the first ':' (variation
    separator used by lichess-org/chess-openings). Falls back to the
    full name when there's no colon."""
    return name.split(":", 1)[0].strip()


def _group_key_for(pgn: str) -> str:
    first = _first_move_san(pgn)
    return first if first in _KNOWN_FIRST_MOVES else "other"


def _pgn_san_to_uci(san_pgn: str) -> list[str] | None:
    """Replay the SAN move list on a fresh board, return UCI list.
    None if any move is invalid (shouldn't happen with loader-verified rows,
    but guard against future TSV drift)."""
    board = chess.Board()
    out: list[str] = []
    for token in san_pgn.split():
        if token and token[0].isdigit() and "." in token:
            continue  # "1." / "12..." move numbers
        try:
            mv = board.push_san(token)
        except (ValueError, chess.IllegalMoveError, chess.InvalidMoveError):
            return None
        out.append(mv.uci())
    return out


@router.get("/search", response_model=list[OpeningHit])
def search_openings(
    q: str = Query(..., min_length=1, max_length=80),
    limit: int = Query(30, ge=1, le=200),
    db: DbSession = Depends(get_db),
):
    """Case-insensitive substring match on opening name OR ECO code.

    Matching on ECO ("B02", "C60") lets users jump straight to a family
    by its classification code without remembering the long name.

    Results are ordered by ply ascending so the user sees the *main* line
    of a family before its deeper sub-variations.
    """
    needle = f"%{q.strip().lower()}%"
    stmt = (
        select(Opening)
        .where(Opening.pgn.is_not(None))
        .where(or_(Opening.name.ilike(needle), Opening.eco.ilike(needle)))
        .order_by(Opening.ply.asc(), Opening.name.asc())
        .limit(limit)
    )
    rows = db.execute(stmt).scalars().all()

    hits: list[OpeningHit] = []
    for row in rows:
        if not row.pgn:
            continue
        uci = _pgn_san_to_uci(row.pgn)
        if uci is None:
            logger.warning("opening %s has unparseable pgn: %r", row.name, row.pgn)
            continue
        hits.append(
            OpeningHit(
                eco=row.eco,
                name=row.name,
                ply=row.ply,
                pgn=row.pgn,
                moves_uci=uci,
            )
        )
    if not hits:
        raise HTTPException(404, f"no openings matched {q!r}")
    return hits


@router.get("/groups", response_model=list[OpeningGroup])
def list_groups(db: DbSession = Depends(get_db)):
    """Top-level browse: macro groups by first move + family counts.

    Done in Python rather than pure SQL because grouping needs both the
    first-SAN extraction and the family-name split — both small string
    ops that don't translate cleanly to portable SQL. The table is
    ~3.7k rows, the scan is fast enough.
    """
    rows = (
        db.execute(select(Opening.pgn, Opening.name).where(Opening.pgn.is_not(None)))
        .all()
    )
    families_per_group: dict[str, set[str]] = {key: set() for key, _ in _GROUP_DEFS}
    for pgn, name in rows:
        if not pgn:
            continue
        key = _group_key_for(pgn)
        families_per_group[key].add(_family_of(name))
    return [
        OpeningGroup(
            key=key, label=label, n_families=len(families_per_group[key])
        )
        for key, label in _GROUP_DEFS
    ]


@router.get("/families", response_model=list[OpeningFamily])
def list_families(
    group: str = Query(..., min_length=1, max_length=20),
    db: DbSession = Depends(get_db),
):
    """Second-level browse: families under a macro group.

    A family is "Caro-Kann Defense", "Sicilian Defense" — the part of
    the opening name before the first colon. Each family is returned
    with the ECO of its shortest-ply row (the mainline) and how many
    sub-variations live underneath.
    """
    if group not in {key for key, _ in _GROUP_DEFS}:
        raise HTTPException(400, f"unknown group {group!r}")
    rows = (
        db.execute(
            select(Opening.pgn, Opening.name, Opening.eco, Opening.ply)
            .where(Opening.pgn.is_not(None))
        )
        .all()
    )
    # family -> {"eco": eco-of-shortest, "ply": shortest-ply, "n": count}
    by_family: dict[str, dict] = {}
    for pgn, name, eco, ply in rows:
        if not pgn:
            continue
        if _group_key_for(pgn) != group:
            continue
        fam = _family_of(name)
        entry = by_family.get(fam)
        if entry is None:
            by_family[fam] = {"eco": eco, "ply": ply, "n": 1}
        else:
            entry["n"] += 1
            if ply < entry["ply"]:
                entry["ply"] = ply
                entry["eco"] = eco
    if not by_family:
        raise HTTPException(404, f"no families under {group!r}")
    return sorted(
        (
            OpeningFamily(name=fam, eco=e["eco"], n_variations=e["n"])
            for fam, e in by_family.items()
        ),
        key=lambda f: f.name,
    )


@router.get("/variations", response_model=list[OpeningHit])
def list_variations(
    family: str = Query(..., min_length=1, max_length=120),
    limit: int = Query(200, ge=1, le=500),
    db: DbSession = Depends(get_db),
):
    """Third-level browse: every variation under a family.

    Matches either the family name exactly (the bare mainline row) or
    rows starting with "<family>:" (sub-variations). Ordered by ply so
    the mainline shows first.
    """
    fam = family.strip()
    pattern = f"{fam}:%"
    stmt = (
        select(Opening)
        .where(Opening.pgn.is_not(None))
        .where((Opening.name == fam) | (Opening.name.like(pattern)))
        .order_by(Opening.ply.asc(), Opening.name.asc())
        .limit(limit)
    )
    rows = db.execute(stmt).scalars().all()
    hits: list[OpeningHit] = []
    for row in rows:
        if not row.pgn:
            continue
        uci = _pgn_san_to_uci(row.pgn)
        if uci is None:
            continue
        hits.append(
            OpeningHit(
                eco=row.eco,
                name=row.name,
                ply=row.ply,
                pgn=row.pgn,
                moves_uci=uci,
            )
        )
    if not hits:
        raise HTTPException(404, f"no variations under family {family!r}")
    return hits
