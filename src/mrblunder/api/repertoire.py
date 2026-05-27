"""Repertoire trainer — spaced-repetition over user-defined chess positions.

Three tables back this (see db/models.py):
  - repertoires            (the deck: name, preferred color, starting_fen)
  - repertoire_cards       (each card: position + expected move + FSRS state)
  - repertoire_review_log  (append-only journal of every rating)

**Color-agnostic design**: a repertoire is a graph of positions, not a
deck of one color's moves. The same saved line ("1.d4 d5 2.c4 c6") trains
as both White and Black — Practice picks one color per session, asks for
the moves of that color, and auto-plays the cards of the opposite color
in between. `repertoires.color` is kept only as a *default* color for
Practice (cosmetic), not a constraint on what's stored.

Cards chain by position: card N's resulting position (`apply(fen, move)`)
is card N+1's `fen`. The frontend Practice loop applies a move, looks up
the next card via `position_key`, and continues the line.

FSRS-5 via the `fsrs` package. We configure the scheduler with
`learning_steps=[]` / `relearning_steps=[]` so new cards graduate to
the Review state on the first Good — graduated steps make sense for
language vocabulary but feel like over-engineering for chess lines,
where the user already knows the move and just wants spacing.
"""
from __future__ import annotations

import logging
import uuid
from datetime import datetime, timezone
from typing import Literal

import io

import chess
import chess.pgn
from fastapi import APIRouter, Depends, HTTPException, UploadFile, File
from fastapi.responses import Response
from fsrs import Card as FsrsCard, Rating, Scheduler, State
from pydantic import BaseModel, Field
from sqlalchemy import case, func, select
from sqlalchemy.orm import Session as DbSession

from mrblunder.db.models import (
    Repertoire,
    RepertoireCard,
    RepertoireFolder,
    RepertoireReviewLog,
)

from .games import get_db

logger = logging.getLogger(__name__)

router = APIRouter()


# --- FSRS plumbing -------------------------------------------------------

# DB state strings ↔ fsrs.State enum. The DB also has 'new' which has no
# fsrs counterpart: 'new' means "no review has been applied yet"; on the
# first review we run an empty fsrs.Card() through the scheduler, which
# always graduates to Learning(1) → Review(2) under our config.
_STATE_TO_DB = {
    State.Learning: "learning",
    State.Review: "review",
    State.Relearning: "relearning",
}
_DB_TO_STATE = {v: k for k, v in _STATE_TO_DB.items()}


def _scheduler(target_retention: float | None = None) -> Scheduler:
    """Per-repertoire scheduler. `desired_retention` lets the user push
    intervals shorter (tournament prep) or longer (casual review)."""
    kwargs: dict = {"learning_steps": [], "relearning_steps": []}
    if target_retention is not None:
        kwargs["desired_retention"] = float(target_retention)
    return Scheduler(**kwargs)


def _card_to_fsrs(rec: RepertoireCard) -> FsrsCard:
    """Rebuild an fsrs.Card from the DB snapshot. Only called when the
    DB state is *not* 'new' — for new cards we use fsrs.Card()."""
    return FsrsCard(
        state=_DB_TO_STATE[rec.state],
        stability=float(rec.stability) if rec.stability is not None else None,
        difficulty=float(rec.difficulty) if rec.difficulty is not None else None,
        due=rec.due,
        last_review=rec.last_review,
    )


# --- Pydantic ------------------------------------------------------------

class RepertoireCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    color: Literal["w", "b"]
    description: str | None = None
    starting_fen: str | None = None
    target_retention: float | None = Field(default=None, ge=0.7, le=0.99)
    folder_id: uuid.UUID | None = None


# Sentinel used by RepertoireUpdateRequest to distinguish "field omitted"
# (= don't touch) from "field set to null" (= clear). FastAPI/Pydantic
# JSON parses missing keys as absent and `"folder_id": null` as None;
# Pydantic conflates the two unless we use `model_fields_set`.
class RepertoireUpdateRequest(BaseModel):
    """Partial update — all fields optional. To *clear* the folder
    (send the rep to uncategorized), explicitly send `"folder_id": null`."""
    name: str | None = Field(default=None, min_length=1, max_length=120)
    color: Literal["w", "b"] | None = None
    description: str | None = None
    target_retention: float | None = Field(default=None, ge=0.7, le=0.99)
    folder_id: uuid.UUID | None = None


class RepertoireOut(BaseModel):
    id: uuid.UUID
    name: str
    color: str
    description: str | None
    starting_fen: str
    target_retention: float
    folder_id: uuid.UUID | None
    folder_name: str | None  # denormalized join for convenience
    created_at: datetime
    # Inline counters so the sidebar doesn't need N round-trips.
    card_count: int
    due_now: int
    new_count: int


class FolderCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=120)


class FolderUpdateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=120)


class FolderOut(BaseModel):
    id: uuid.UUID
    name: str
    created_at: datetime
    rep_count: int  # how many reps live in this folder right now


class CardCreateRequest(BaseModel):
    fen: str
    expected_move_uci: str
    note: str | None = None


class CardOut(BaseModel):
    id: uuid.UUID
    repertoire_id: uuid.UUID
    position_key: str
    fen: str
    expected_move_uci: str
    expected_move_san: str
    state: str
    stability: float | None
    difficulty: float | None
    due: datetime
    last_review: datetime | None
    reps: int
    lapses: int
    note: str | None
    created_at: datetime


class BulkCardCreateRequest(BaseModel):
    """Save a whole line at once. Each entry becomes one card.

    Cards already present (by `position_key`) are silently skipped —
    so re-saving the same line is idempotent and partial overlaps
    (two lines sharing a prefix) just add the new tail."""
    cards: list[CardCreateRequest]


class BulkCardCreateResponse(BaseModel):
    created: list[CardOut]
    skipped: int  # cards skipped because the position already had one


class CardListOut(BaseModel):
    cards: list[CardOut]


class ReviewRequest(BaseModel):
    rating: Literal[1, 2, 3, 4]  # Again, Hard, Good, Easy
    played_move_uci: str | None = None
    duration_ms: int | None = None


class ReviewResponse(BaseModel):
    card: CardOut
    next_due_in_seconds: int


class StatsOut(BaseModel):
    total: int
    new_count: int
    learning: int
    review: int
    relearning: int
    due_now: int
    reviews_logged: int


# --- Helpers -------------------------------------------------------------

def _to_repertoire_out(db: DbSession, rec: Repertoire) -> RepertoireOut:
    now = datetime.now(timezone.utc)
    counts = db.execute(
        select(
            func.count(RepertoireCard.id),
            func.sum(case((RepertoireCard.due <= now, 1), else_=0)),
            func.sum(case((RepertoireCard.state == "new", 1), else_=0)),
        ).where(RepertoireCard.repertoire_id == rec.id)
    ).one()
    total, due_now, new_count = counts
    folder_name = rec.folder.name if rec.folder is not None else None
    return RepertoireOut(
        id=rec.id,
        name=rec.name,
        color=rec.color,
        description=rec.description,
        starting_fen=rec.starting_fen,
        target_retention=float(rec.target_retention),
        folder_id=rec.folder_id,
        folder_name=folder_name,
        created_at=rec.created_at,
        card_count=int(total or 0),
        due_now=int(due_now or 0),
        new_count=int(new_count or 0),
    )


def _to_card_out(rec: RepertoireCard) -> CardOut:
    return CardOut(
        id=rec.id,
        repertoire_id=rec.repertoire_id,
        position_key=rec.position_key,
        fen=rec.fen,
        expected_move_uci=rec.expected_move_uci,
        expected_move_san=rec.expected_move_san,
        state=rec.state,
        stability=float(rec.stability) if rec.stability is not None else None,
        difficulty=float(rec.difficulty) if rec.difficulty is not None else None,
        due=rec.due,
        last_review=rec.last_review,
        reps=rec.reps,
        lapses=rec.lapses,
        note=rec.note,
        created_at=rec.created_at,
    )


def _parse_card_input(fen: str, move_uci: str) -> tuple[str, str, str]:
    """Validate FEN + UCI move; return (position_key, fen_normalized, san).

    No color check — a repertoire is color-agnostic. Whether the saved
    move is White's or Black's is decided per Practice session, not at
    card-creation time. Raises HTTPException(400) on bad input."""
    try:
        board = chess.Board(fen)
    except ValueError as exc:
        raise HTTPException(400, f"invalid FEN: {exc}") from exc
    try:
        move = chess.Move.from_uci(move_uci)
    except ValueError as exc:
        raise HTTPException(400, f"invalid UCI move: {exc}") from exc
    if move not in board.legal_moves:
        raise HTTPException(
            400, f"move {move_uci} is not legal in the given position"
        )
    return board.epd(), board.fen(), board.san(move)


def _get_repertoire_or_404(db: DbSession, rep_id: uuid.UUID) -> Repertoire:
    rec = db.get(Repertoire, rep_id)
    if rec is None:
        raise HTTPException(404, f"repertoire {rep_id} not found")
    return rec


def _get_card_or_404(
    db: DbSession, rep_id: uuid.UUID, card_id: uuid.UUID
) -> RepertoireCard:
    card = db.get(RepertoireCard, card_id)
    if card is None or card.repertoire_id != rep_id:
        raise HTTPException(404, f"card {card_id} not found in this repertoire")
    return card


# --- Endpoints: repertoires ---------------------------------------------

@router.get("", response_model=list[RepertoireOut])
def list_repertoires(db: DbSession = Depends(get_db)):
    reps = db.execute(
        select(Repertoire).order_by(Repertoire.created_at.desc())
    ).scalars().all()
    return [_to_repertoire_out(db, r) for r in reps]


@router.post("", response_model=RepertoireOut, status_code=201)
def create_repertoire(req: RepertoireCreateRequest, db: DbSession = Depends(get_db)):
    if req.folder_id is not None and db.get(RepertoireFolder, req.folder_id) is None:
        raise HTTPException(404, f"folder {req.folder_id} not found")
    rec = Repertoire(
        name=req.name.strip(),
        color=req.color,
        description=(req.description or "").strip() or None,
        starting_fen=(req.starting_fen or chess.STARTING_FEN),
        target_retention=req.target_retention if req.target_retention is not None else 0.9,
        folder_id=req.folder_id,
    )
    # Sanity-check the starting FEN before we commit (catches typos).
    try:
        chess.Board(rec.starting_fen)
    except ValueError as exc:
        raise HTTPException(400, f"invalid starting FEN: {exc}") from exc
    db.add(rec)
    db.commit()
    db.refresh(rec)
    return _to_repertoire_out(db, rec)


# --- Folders CRUD --------------------------------------------------------
#
# Folders live in `repertoire_folders`. They're entity-level (vs. a label
# on each rep) so the user can create an empty folder and fill it later.
# Deleting a folder doesn't delete the reps inside — they fall back to
# uncategorized via ON DELETE SET NULL.
#
# Routes are defined BEFORE the `/{rep_id}` routes because FastAPI
# matches in registration order — without this, `/folders` would land
# inside `/{rep_id}` (typed as UUID) and 422 with "invalid UUID".

@router.get("/folders", response_model=list[FolderOut])
def list_folders(db: DbSession = Depends(get_db)):
    folder_rep_counts = dict(db.execute(
        select(Repertoire.folder_id, func.count(Repertoire.id))
        .where(Repertoire.folder_id.isnot(None))
        .group_by(Repertoire.folder_id)
    ).all())
    rows = db.execute(
        select(RepertoireFolder).order_by(RepertoireFolder.name.asc())
    ).scalars().all()
    return [
        FolderOut(
            id=f.id,
            name=f.name,
            created_at=f.created_at,
            rep_count=int(folder_rep_counts.get(f.id, 0)),
        )
        for f in rows
    ]


@router.post("/folders", response_model=FolderOut, status_code=201)
def create_folder(req: FolderCreateRequest, db: DbSession = Depends(get_db)):
    name = req.name.strip()
    if not name:
        raise HTTPException(400, "name cannot be blank")
    # Friendly 409 instead of letting the DB raise IntegrityError.
    existing = db.execute(
        select(RepertoireFolder).where(RepertoireFolder.name == name)
    ).scalar_one_or_none()
    if existing is not None:
        raise HTTPException(409, f"folder named {name!r} already exists")
    folder = RepertoireFolder(name=name)
    db.add(folder)
    db.commit()
    db.refresh(folder)
    return FolderOut(
        id=folder.id,
        name=folder.name,
        created_at=folder.created_at,
        rep_count=0,
    )


@router.patch("/folders/{folder_id}", response_model=FolderOut)
def rename_folder(
    folder_id: uuid.UUID,
    req: FolderUpdateRequest,
    db: DbSession = Depends(get_db),
):
    folder = db.get(RepertoireFolder, folder_id)
    if folder is None:
        raise HTTPException(404, f"folder {folder_id} not found")
    name = req.name.strip()
    if not name:
        raise HTTPException(400, "name cannot be blank")
    if name != folder.name:
        clash = db.execute(
            select(RepertoireFolder).where(RepertoireFolder.name == name)
        ).scalar_one_or_none()
        if clash is not None:
            raise HTTPException(409, f"folder named {name!r} already exists")
    folder.name = name
    db.commit()
    db.refresh(folder)
    rep_count = db.execute(
        select(func.count(Repertoire.id)).where(Repertoire.folder_id == folder.id)
    ).scalar_one()
    return FolderOut(
        id=folder.id,
        name=folder.name,
        created_at=folder.created_at,
        rep_count=int(rep_count),
    )


@router.delete("/folders/{folder_id}", status_code=204)
def delete_folder(folder_id: uuid.UUID, db: DbSession = Depends(get_db)):
    """Delete the folder; its reps fall back to uncategorized via the
    ON DELETE SET NULL on the FK. No cascade."""
    folder = db.get(RepertoireFolder, folder_id)
    if folder is None:
        raise HTTPException(404, f"folder {folder_id} not found")
    db.delete(folder)
    db.commit()
    return None


@router.get("/folders/{folder_id}/export.pgn")
def export_folder_pgn(folder_id: uuid.UUID, db: DbSession = Depends(get_db)):
    """Stream every rep in the folder as one multi-game PGN file.

    PGN format already supports multiple games in a single file —
    consecutive `[Event ...]` blocks separated by a blank line — so any
    PGN reader (Lichess Study, Chessable, ChessBase, our own importer)
    can split them back out into N reps."""
    folder = db.get(RepertoireFolder, folder_id)
    if folder is None:
        raise HTTPException(404, f"folder {folder_id} not found")

    reps = db.execute(
        select(Repertoire)
        .where(Repertoire.folder_id == folder_id)
        .order_by(Repertoire.name.asc())
    ).scalars().all()

    if not reps:
        raise HTTPException(400, "folder is empty — nothing to export")

    pgn_text = "\n\n".join(str(_build_pgn_for_rep(rep, db)) for rep in reps) + "\n"
    filename = _safe_filename(folder.name) + ".pgn"
    return Response(
        content=pgn_text,
        media_type="application/x-chess-pgn",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
        },
    )


class FolderImportResponse(BaseModel):
    folder_id: uuid.UUID
    created_reps: list[RepertoireOut]
    skipped_games: int  # games that ended up with zero importable cards
    duplicate_names: int  # games whose [White] header was already taken


@router.post(
    "/folders/{folder_id}/import",
    response_model=FolderImportResponse,
    status_code=201,
)
def import_folder_pgn(
    folder_id: uuid.UUID,
    file: UploadFile = File(...),
    db: DbSession = Depends(get_db),
):
    """Import a multi-game PGN into the folder.

    Each game in the PGN becomes a new repertoire inside this folder.
    The rep name comes from the [White] header (so files produced by
    our own folder-export round-trip cleanly), with a fallback of
    "Imported #N". Duplicate names are skipped — the user can rename
    the offending source and retry rather than ending up with two reps
    that look identical in the sidebar.

    PGN games without a mainline are skipped (no cards to import).
    A game whose starting FEN doesn't match standard is preserved
    by setting the new rep's starting_fen accordingly."""
    folder = db.get(RepertoireFolder, folder_id)
    if folder is None:
        raise HTTPException(404, f"folder {folder_id} not found")

    raw = file.file.read()
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        try:
            text = raw.decode("latin-1")
        except UnicodeDecodeError as exc:
            raise HTTPException(400, f"could not decode PGN: {exc}") from exc

    pgn_io = io.StringIO(text)
    created: list[RepertoireOut] = []
    skipped_games = 0
    duplicate_names = 0
    counter = 0

    # Existing rep names in this folder (case-sensitive uniqueness — we
    # have no DB constraint on this, but the UI gets confused with two
    # rows showing the same name in the same place).
    existing_names = set(db.execute(
        select(Repertoire.name).where(Repertoire.folder_id == folder_id)
    ).scalars().all())

    while True:
        game = chess.pgn.read_game(pgn_io)
        if game is None:
            break
        counter += 1

        # Collect every move in the game tree — mainline plus any
        # variations — so a tree-shaped PGN imports as a tree of cards.
        # De-dup on (position, uci) so siblings sharing a prefix don't
        # produce duplicate cards.
        moves_set: set[tuple[str, str, str]] = set()  # (fen, uci, epd)
        moves: list[tuple[str, str]] = []  # (fen_before, uci) preserves insertion order
        start_fen = game.headers.get("FEN", chess.STARTING_FEN)
        try:
            root_board = chess.Board(start_fen)
        except ValueError:
            skipped_games += 1
            continue

        ok = True

        def collect(node: chess.pgn.GameNode, board: chess.Board) -> None:
            nonlocal ok
            for child in node.variations:
                mv = child.move
                if mv is None or mv not in board.legal_moves:
                    ok = False
                    return
                key = (board.fen(), mv.uci(), board.epd())
                if key not in moves_set:
                    moves_set.add(key)
                    moves.append((board.fen(), mv.uci()))
                board.push(mv)
                collect(child, board)
                board.pop()
                if not ok:
                    return

        collect(game, root_board)
        if not ok or not moves:
            skipped_games += 1
            continue

        # Name from [White] header, with sensible fallbacks.
        raw_name = (game.headers.get("White") or "").strip()
        if not raw_name or raw_name.lower() in ("user", "?"):
            raw_name = f"Imported #{counter}"
        name = raw_name[:120]
        if name in existing_names:
            duplicate_names += 1
            continue
        existing_names.add(name)

        rep = Repertoire(
            name=name,
            color="w",  # we don't try to infer color from PGN headers;
                        # the user can flip in the rep's edit form
            starting_fen=start_fen,
            target_retention=0.9,
            folder_id=folder_id,
        )
        db.add(rep)
        db.flush()  # need rep.id for the cards
        for (fen, uci) in moves:
            mv = chess.Move.from_uci(uci)
            san_board = chess.Board(fen)
            san = san_board.san(mv)
            db.add(RepertoireCard(
                repertoire_id=rep.id,
                position_key=san_board.epd(),
                fen=fen,
                expected_move_uci=uci,
                expected_move_san=san,
                state="new",
            ))
        created.append(rep)

    db.commit()
    for rep in created:
        db.refresh(rep)

    return FolderImportResponse(
        folder_id=folder_id,
        created_reps=[_to_repertoire_out(db, rep) for rep in created],
        skipped_games=skipped_games,
        duplicate_names=duplicate_names,
    )


@router.get("/{rep_id}", response_model=RepertoireOut)
def get_repertoire(rep_id: uuid.UUID, db: DbSession = Depends(get_db)):
    return _to_repertoire_out(db, _get_repertoire_or_404(db, rep_id))


@router.delete("/{rep_id}", status_code=204)
def delete_repertoire(rep_id: uuid.UUID, db: DbSession = Depends(get_db)):
    rec = _get_repertoire_or_404(db, rep_id)
    db.delete(rec)
    db.commit()
    return None


@router.patch("/{rep_id}", response_model=RepertoireOut)
def update_repertoire(
    rep_id: uuid.UUID,
    req: RepertoireUpdateRequest,
    db: DbSession = Depends(get_db),
):
    """Edit name / color / description / target_retention / folder_id.

    Field semantics use Pydantic's `model_fields_set` to distinguish
    "key omitted" (= leave unchanged) from "key explicitly null" (= clear).
    So sending `{"folder_id": null}` moves the rep to uncategorized,
    while sending `{}` leaves folder_id alone."""
    rec = _get_repertoire_or_404(db, rep_id)
    set_fields = req.model_fields_set
    if "name" in set_fields and req.name is not None:
        rec.name = req.name.strip()
    if "color" in set_fields and req.color is not None:
        rec.color = req.color
    if "description" in set_fields:
        rec.description = (req.description or "").strip() or None
    if "target_retention" in set_fields and req.target_retention is not None:
        rec.target_retention = req.target_retention
    if "folder_id" in set_fields:
        if req.folder_id is not None:
            if db.get(RepertoireFolder, req.folder_id) is None:
                raise HTTPException(404, f"folder {req.folder_id} not found")
        rec.folder_id = req.folder_id
    db.commit()
    db.refresh(rec)
    return _to_repertoire_out(db, rec)


# --- Endpoints: cards ----------------------------------------------------

@router.get("/{rep_id}/cards", response_model=CardListOut)
def list_cards(
    rep_id: uuid.UUID,
    limit: int = 500,
    db: DbSession = Depends(get_db),
):
    _get_repertoire_or_404(db, rep_id)
    rows = db.execute(
        select(RepertoireCard)
        .where(RepertoireCard.repertoire_id == rep_id)
        .order_by(RepertoireCard.created_at.asc())
        .limit(min(max(limit, 1), 2000))
    ).scalars().all()
    return CardListOut(cards=[_to_card_out(c) for c in rows])


@router.post("/{rep_id}/cards", response_model=CardOut, status_code=201)
def create_card(
    rep_id: uuid.UUID,
    req: CardCreateRequest,
    db: DbSession = Depends(get_db),
):
    """Add a card to the repertoire.

    Variations are supported: same `position_key` may carry multiple
    cards with different `expected_move_uci` (e.g. "vs 1.e4 I play
    Najdorf 70%, Dragon 30%"). The 409 only fires when the *exact*
    (position, expected move) pair already exists — re-saving the same
    line is still idempotent."""
    _get_repertoire_or_404(db, rep_id)
    position_key, fen, san = _parse_card_input(req.fen, req.expected_move_uci)

    existing = db.execute(
        select(RepertoireCard).where(
            RepertoireCard.repertoire_id == rep_id,
            RepertoireCard.position_key == position_key,
            RepertoireCard.expected_move_uci == req.expected_move_uci,
        )
    ).scalar_one_or_none()
    if existing is not None:
        raise HTTPException(
            409,
            "this position already has a card with the same expected move",
        )

    card = RepertoireCard(
        repertoire_id=rep_id,
        position_key=position_key,
        fen=fen,
        expected_move_uci=req.expected_move_uci,
        expected_move_san=san,
        state="new",
        note=(req.note or "").strip() or None,
    )
    db.add(card)
    db.commit()
    db.refresh(card)
    return _to_card_out(card)


@router.post(
    "/{rep_id}/cards/bulk",
    response_model=BulkCardCreateResponse,
    status_code=201,
)
def create_cards_bulk(
    rep_id: uuid.UUID,
    req: BulkCardCreateRequest,
    db: DbSession = Depends(get_db),
):
    """Save a sequence of cards in one round-trip — used by the Build
    UI's 'Save whole line' button.

    All-or-nothing on validation: if any payload entry is malformed
    (bad FEN, illegal move) the whole batch rejects with 400.
    De-duplication is on the (position, expected move) pair: re-saving
    the same line is idempotent, but saving a *variation* (same position,
    different move — e.g. adding a second response to 1.e4) creates a new
    card. So importing a tree of lines that share a prefix just appends
    the new branches.
    """
    _get_repertoire_or_404(db, rep_id)

    # Pre-parse everything so we surface validation errors before we
    # write any row. Same _parse_card_input the single-create uses, so
    # the error messages stay consistent.
    parsed: list[tuple[str, str, str, str | None]] = []
    for i, entry in enumerate(req.cards):
        try:
            position_key, fen, san = _parse_card_input(
                entry.fen, entry.expected_move_uci
            )
        except HTTPException as exc:
            # Re-raise with index so the UI can pinpoint which row broke.
            raise HTTPException(
                exc.status_code,
                f"card #{i + 1}: {exc.detail}",
            ) from exc
        note = (entry.note or "").strip() or None
        parsed.append((position_key, fen, san, note))

    # Skip-if-exists on the (position, expected move) pair. One SELECT
    # for the whole batch — N queries would be wasteful for a 30-ply line.
    pairs_in_batch = {
        (p[0], entry.expected_move_uci)
        for p, entry in zip(parsed, req.cards)
    }
    existing_pairs: set[tuple[str, str]] = set(db.execute(
        select(
            RepertoireCard.position_key,
            RepertoireCard.expected_move_uci,
        ).where(
            RepertoireCard.repertoire_id == rep_id,
            RepertoireCard.position_key.in_({p[0] for p in pairs_in_batch}),
        )
    ).all())

    created: list[RepertoireCard] = []
    skipped = 0
    seen_in_batch: set[tuple[str, str]] = set()
    for (position_key, fen, san, note), entry in zip(parsed, req.cards):
        pair = (position_key, entry.expected_move_uci)
        if pair in existing_pairs or pair in seen_in_batch:
            skipped += 1
            continue
        seen_in_batch.add(pair)
        card = RepertoireCard(
            repertoire_id=rep_id,
            position_key=position_key,
            fen=fen,
            expected_move_uci=entry.expected_move_uci,
            expected_move_san=san,
            state="new",
            note=note,
        )
        db.add(card)
        created.append(card)
    db.commit()
    for c in created:
        db.refresh(c)
    return BulkCardCreateResponse(
        created=[_to_card_out(c) for c in created],
        skipped=skipped,
    )


@router.get(
    "/{rep_id}/cards/by-position",
    response_model=list[CardOut],
)
def cards_by_position(
    rep_id: uuid.UUID,
    position_key: str,
    db: DbSession = Depends(get_db),
):
    """Find every card that starts from a given EPD in this repertoire.

    Used by Practice mode to chain cards into a continuous line: after
    rating Good the frontend computes apply(fen, move).epd() and asks
    here for the next step. A repertoire is a tree of lines, so a
    position can carry zero, one, or several cards:

      - 0 → line ends; UI offers "Play vs engine from here".
      - 1 → continue down that branch (the common case for mainline reps).
      - >1 → branch point; UI asks the user which line to drill (or
            auto-picks by due/state for the opponent's reply).

    Cards are ordered by created_at so the user sees the branches in
    the order they were added — predictable for picker UIs.
    """
    _get_repertoire_or_404(db, rep_id)
    cards = db.execute(
        select(RepertoireCard).where(
            RepertoireCard.repertoire_id == rep_id,
            RepertoireCard.position_key == position_key,
        ).order_by(RepertoireCard.created_at.asc())
    ).scalars().all()
    return [_to_card_out(c) for c in cards]


@router.delete("/{rep_id}/cards/{card_id}", status_code=204)
def delete_card(
    rep_id: uuid.UUID,
    card_id: uuid.UUID,
    db: DbSession = Depends(get_db),
):
    card = _get_card_or_404(db, rep_id, card_id)
    db.delete(card)
    db.commit()
    return None


@router.get("/{rep_id}/cards/next-due", response_model=CardOut | None)
def next_due_card(
    rep_id: uuid.UUID,
    color: Literal["w", "b"] | None = None,
    db: DbSession = Depends(get_db),
):
    """Pick the card the user should drill next.

    For an opening repertoire the user wants to *loop through the line
    several times in a session* — not wait two days for FSRS's next
    review. So we don't hard-cutoff on `due <= now`; we sort:
      1. New cards first (never reviewed),
      2. then due cards (due <= now), oldest-due first,
      3. then non-due cards, soonest-due first (so the card the user
         just rated Good comes back near the top of the cycle).

    FSRS still updates `stability` / `due` correctly per review, so
    long-term scheduling is preserved across sessions — we just don't
    let it block the in-session drill.

    `color` filters by which side moves at the card's position. Returns
    null only when the repertoire has zero cards for that color."""
    _get_repertoire_or_404(db, rep_id)
    now = datetime.now(timezone.utc)
    stmt = (
        select(RepertoireCard)
        .where(RepertoireCard.repertoire_id == rep_id)
        .order_by(
            # New cards first (treat them as urgent — never seen yet).
            (RepertoireCard.state != "new").asc(),
            # Then "actually due" before "not yet due". This boolean-as-
            # ASC trick keeps overdue cards on top within the new/non-new
            # buckets without a CASE statement.
            (RepertoireCard.due > now).asc(),
            # Within each bucket, oldest due first (most overdue, or for
            # not-yet-due cards the soonest-coming-back).
            RepertoireCard.due.asc(),
        )
    )
    if color is not None:
        # `position_key` is an EPD: "<board> <turn> <castling> <ep>".
        # Match any board where it's `color`'s turn to move.
        stmt = stmt.where(RepertoireCard.position_key.like(f"% {color} %"))
    card = db.execute(stmt.limit(1)).scalar_one_or_none()
    return _to_card_out(card) if card is not None else None


@router.post(
    "/{rep_id}/cards/{card_id}/review",
    response_model=ReviewResponse,
)
def review_card(
    rep_id: uuid.UUID,
    card_id: uuid.UUID,
    req: ReviewRequest,
    db: DbSession = Depends(get_db),
):
    rep = _get_repertoire_or_404(db, rep_id)
    card = _get_card_or_404(db, rep_id, card_id)

    rating = Rating(req.rating)
    scheduler = _scheduler(target_retention=float(rep.target_retention))

    # Build the fsrs.Card. 'new' means no fsrs state yet → start from empty.
    fsrs_card = FsrsCard() if card.state == "new" else _card_to_fsrs(card)

    now = datetime.now(timezone.utc)
    new_card, _log = scheduler.review_card(fsrs_card, rating, review_datetime=now)

    # Snapshot the *before* state so the journal row is self-contained
    # (lets us replay scheduling decisions or audit retention).
    state_before = card.state
    stability_before = card.stability
    difficulty_before = card.difficulty

    # Apply.
    card.state = _STATE_TO_DB[new_card.state]
    card.stability = new_card.stability
    card.difficulty = new_card.difficulty
    card.due = new_card.due
    card.last_review = new_card.last_review or now
    card.reps += 1
    if rating == Rating.Again:
        card.lapses += 1

    log = RepertoireReviewLog(
        card_id=card.id,
        rating=req.rating,
        state_before=state_before,
        stability_before=stability_before,
        difficulty_before=difficulty_before,
        state_after=card.state,
        stability_after=card.stability,
        difficulty_after=card.difficulty,
        due_after=card.due,
        duration_ms=req.duration_ms,
        played_move_uci=req.played_move_uci if rating == Rating.Again else None,
    )
    db.add(log)
    db.commit()
    db.refresh(card)

    seconds = max(0, int((card.due - datetime.now(timezone.utc)).total_seconds()))
    return ReviewResponse(card=_to_card_out(card), next_due_in_seconds=seconds)


# --- Endpoints: stats ----------------------------------------------------

@router.get("/{rep_id}/stats", response_model=StatsOut)
def repertoire_stats(rep_id: uuid.UUID, db: DbSession = Depends(get_db)):
    _get_repertoire_or_404(db, rep_id)
    now = datetime.now(timezone.utc)

    by_state = dict(db.execute(
        select(RepertoireCard.state, func.count(RepertoireCard.id))
        .where(RepertoireCard.repertoire_id == rep_id)
        .group_by(RepertoireCard.state)
    ).all())

    total = sum(by_state.values()) if by_state else 0
    due_now = db.execute(
        select(func.count(RepertoireCard.id)).where(
            RepertoireCard.repertoire_id == rep_id,
            RepertoireCard.due <= now,
        )
    ).scalar_one()

    reviews_logged = db.execute(
        select(func.count(RepertoireReviewLog.id))
        .join(RepertoireCard, RepertoireReviewLog.card_id == RepertoireCard.id)
        .where(RepertoireCard.repertoire_id == rep_id)
    ).scalar_one()

    return StatsOut(
        total=total,
        new_count=int(by_state.get("new", 0)),
        learning=int(by_state.get("learning", 0)),
        review=int(by_state.get("review", 0)),
        relearning=int(by_state.get("relearning", 0)),
        due_now=int(due_now),
        reviews_logged=int(reviews_logged),
    )


# --- PGN import/export ---------------------------------------------------
#
# The repertoire stores a graph of positions (one card per position with
# its expected move). For interchange with other tools (Lichess Study,
# Chessable, ChessBase, ChessTempo, …) we export/import standard PGN —
# the universal opening-line format.
#
# Current limitation: every position can carry only one card
# (UniqueConstraint), so the rep is effectively a single mainline. PGN
# variations are read but skipped on import (only the mainline becomes
# cards); on export there's no fan-out to render. Multi-branch reps
# come in a later release that drops the UniqueConstraint.

def _safe_filename(name: str) -> str:
    """Strip path separators / non-printable chars so the Content-Disposition
    filename can't be coerced into something weird. Keeps unicode letters
    so 'Italiana.pgn' survives."""
    cleaned = "".join(
        ch for ch in name.strip()
        if ch.isalnum() or ch in " -_.()[]"
    )
    return cleaned[:60] or "repertoire"


def _build_pgn_for_rep(rep: Repertoire, db: DbSession) -> chess.pgn.Game:
    """Walk the rep's tree of lines starting from its starting_fen and emit
    a chess.pgn.Game ready to be serialized. Shared between single-rep
    export and folder export.

    For each position the rep has N cards (one per branch). The first
    card (oldest by created_at) becomes the mainline continuation; any
    additional cards become PGN variations at that node. Recursion goes
    depth-first so each branch carries its own sub-tree."""
    game = chess.pgn.Game()
    game.headers["Event"] = "Mr Blunder repertoire"
    game.headers["White"] = rep.name
    game.headers["Black"] = "Repertoire"
    game.headers["Site"] = "mrblunder"
    game.headers["Annotator"] = "mrblunder"
    start_fen = rep.starting_fen or chess.STARTING_FEN
    board = chess.Board(start_fen)
    if start_fen != chess.STARTING_FEN:
        game.setup(start_fen)

    # `path_epds` tracks positions currently on the recursion stack so a
    # benign transposition (sibling branch loops back to an ancestor)
    # doesn't spin forever. Cleared on backtrack so a transposition
    # reached again via a different path still gets rendered.
    path_epds: set[str] = set()

    def walk(node: chess.pgn.GameNode, board: chess.Board) -> None:
        epd = board.epd()
        if epd in path_epds:
            return
        path_epds.add(epd)
        cards = db.execute(
            select(RepertoireCard).where(
                RepertoireCard.repertoire_id == rep.id,
                RepertoireCard.position_key == epd,
            ).order_by(RepertoireCard.created_at.asc())
        ).scalars().all()
        for card in cards:
            try:
                move = chess.Move.from_uci(card.expected_move_uci)
            except ValueError:
                logger.warning(
                    "export: bad UCI in card %s: %r", card.id, card.expected_move_uci,
                )
                continue
            if move not in board.legal_moves:
                logger.warning(
                    "export: illegal move in card %s: %r at %s",
                    card.id, card.expected_move_uci, epd,
                )
                continue
            # First add_variation on a node becomes the mainline; subsequent
            # calls become sidelines — the natural shape we want.
            child = node.add_variation(move)
            if card.note:
                child.comment = card.note
            board.push(move)
            walk(child, board)
            board.pop()
        path_epds.discard(epd)

    walk(game, board)
    return game


@router.get("/{rep_id}/export.pgn")
def export_repertoire_pgn(rep_id: uuid.UUID, db: DbSession = Depends(get_db)):
    """Stream the repertoire as a PGN file (single game)."""
    rep = _get_repertoire_or_404(db, rep_id)
    pgn_text = str(_build_pgn_for_rep(rep, db)) + "\n"
    filename = _safe_filename(rep.name) + ".pgn"
    return Response(
        content=pgn_text,
        media_type="application/x-chess-pgn",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
        },
    )


@router.post(
    "/{rep_id}/import",
    response_model=BulkCardCreateResponse,
    status_code=201,
)
def import_repertoire_pgn(
    rep_id: uuid.UUID,
    file: UploadFile = File(...),
    db: DbSession = Depends(get_db),
):
    """Import a PGN file into the repertoire.

    Each game's tree of moves becomes a tree of cards. Variations are
    walked recursively — at every variation node we emit one card per
    branch (mainline + sidelines), so a tree-shaped PGN round-trips
    cleanly with the export.

    Multiple games in the same file are all merged; cards whose
    (position, expected_move) pair already exists are silently skipped
    by the underlying bulk create.

    The PGN's starting position has to match the rep's starting FEN, or
    we reject — silently grafting a foreign line into the middle of the
    rep would confuse the chain walk.
    """
    _get_repertoire_or_404(db, rep_id)
    rep = db.get(Repertoire, rep_id)  # for starting_fen
    rep_start_fen = rep.starting_fen or chess.STARTING_FEN

    raw = file.file.read()
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        try:
            text = raw.decode("latin-1")
        except UnicodeDecodeError as exc:
            raise HTTPException(400, f"could not decode PGN: {exc}") from exc

    pgn_io = io.StringIO(text)
    payload: list[CardCreateRequest] = []
    games_read = 0

    def walk_node(node: chess.pgn.GameNode, board: chess.Board) -> None:
        """Emit one CardCreateRequest per move out of this node — covers
        both the mainline and every variation at this point in the tree —
        then recurse into each branch on its own board copy."""
        for child in node.variations:
            move = child.move
            if move is None or move not in board.legal_moves:
                # Malformed branch — log via the caller's exception path
                # rather than silently skipping the rest of the game.
                raise HTTPException(
                    400,
                    f"PGN game #{games_read} contains an illegal move",
                )
            payload.append(CardCreateRequest(
                fen=board.fen(),
                expected_move_uci=move.uci(),
            ))
            board.push(move)
            walk_node(child, board)
            board.pop()

    while True:
        game = chess.pgn.read_game(pgn_io)
        if game is None:
            break
        games_read += 1
        # Reject lines that don't start where our rep starts. The
        # mainline only makes sense when concatenated to existing cards.
        game_start_fen = game.headers.get("FEN", chess.STARTING_FEN)
        if game_start_fen != rep_start_fen:
            raise HTTPException(
                400,
                f"PGN game #{games_read} starts at a different position "
                f"than this repertoire — can't merge cleanly",
            )
        walk_node(game, game.board())

    if games_read == 0 or not payload:
        # Either no games parsed, or every parsed game had zero mainline
        # moves. python-chess is permissive — a file with "hello world"
        # parses as one empty game — so this catches the "garbage upload"
        # case the user wouldn't otherwise notice.
        raise HTTPException(400, "no moves found in PGN")

    # Reuse the bulk create logic — same skip-if-exists semantics.
    return create_cards_bulk(
        rep_id,
        BulkCardCreateRequest(cards=payload),
        db,
    )
