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


class RepertoireOut(BaseModel):
    id: uuid.UUID
    name: str
    color: str
    description: str | None
    starting_fen: str
    target_retention: float
    created_at: datetime
    # Inline counters so the sidebar doesn't need N round-trips.
    card_count: int
    due_now: int
    new_count: int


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
    return RepertoireOut(
        id=rec.id,
        name=rec.name,
        color=rec.color,
        description=rec.description,
        starting_fen=rec.starting_fen,
        target_retention=float(rec.target_retention),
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
    rec = Repertoire(
        name=req.name.strip(),
        color=req.color,
        description=(req.description or "").strip() or None,
        starting_fen=(req.starting_fen or chess.STARTING_FEN),
        target_retention=req.target_retention if req.target_retention is not None else 0.9,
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


@router.get("/{rep_id}", response_model=RepertoireOut)
def get_repertoire(rep_id: uuid.UUID, db: DbSession = Depends(get_db)):
    return _to_repertoire_out(db, _get_repertoire_or_404(db, rep_id))


@router.delete("/{rep_id}", status_code=204)
def delete_repertoire(rep_id: uuid.UUID, db: DbSession = Depends(get_db)):
    rec = _get_repertoire_or_404(db, rep_id)
    db.delete(rec)
    db.commit()
    return None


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
    _get_repertoire_or_404(db, rep_id)
    position_key, fen, san = _parse_card_input(req.fen, req.expected_move_uci)

    existing = db.execute(
        select(RepertoireCard).where(
            RepertoireCard.repertoire_id == rep_id,
            RepertoireCard.position_key == position_key,
        )
    ).scalar_one_or_none()
    if existing is not None:
        raise HTTPException(
            409,
            "a card already exists for this position in this repertoire",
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
    (bad FEN, illegal move) the whole batch rejects with 400. Cards
    whose position already has a card in this repertoire are silently
    skipped so re-saving a line that overlaps an existing prefix Just
    Works (only the new tail is appended).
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

    # Skip-if-exists in a single SELECT so we don't fire N queries.
    keys = [p[0] for p in parsed]
    existing_keys: set[str] = set(db.execute(
        select(RepertoireCard.position_key).where(
            RepertoireCard.repertoire_id == rep_id,
            RepertoireCard.position_key.in_(keys),
        )
    ).scalars().all())

    created: list[RepertoireCard] = []
    skipped = 0
    seen_in_batch: set[str] = set()
    for (position_key, fen, san, note), entry in zip(parsed, req.cards):
        if position_key in existing_keys or position_key in seen_in_batch:
            skipped += 1
            continue
        seen_in_batch.add(position_key)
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
    response_model=CardOut | None,
)
def card_by_position(
    rep_id: uuid.UUID,
    position_key: str,
    db: DbSession = Depends(get_db),
):
    """Find the card (if any) that starts from a given EPD in this rep.

    Used by Practice mode to chain cards into a continuous line: after
    rating Good the frontend computes apply(fen, move).epd() and asks
    here for the next card. Returns null if the line ends — UI offers
    'Play vs engine from here'.
    """
    _get_repertoire_or_404(db, rep_id)
    card = db.execute(
        select(RepertoireCard).where(
            RepertoireCard.repertoire_id == rep_id,
            RepertoireCard.position_key == position_key,
        )
    ).scalar_one_or_none()
    return _to_card_out(card) if card is not None else None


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


@router.get("/{rep_id}/export.pgn")
def export_repertoire_pgn(rep_id: uuid.UUID, db: DbSession = Depends(get_db)):
    """Stream the repertoire as a PGN file.

    Walks the mainline from the rep's starting FEN, following each
    position's saved card until the chain runs out. The PGN is returned
    as a download (Content-Disposition: attachment) named after the rep.
    """
    rep = _get_repertoire_or_404(db, rep_id)

    game = chess.pgn.Game()
    game.headers["Event"] = "Mr Blunder repertoire"
    game.headers["White"] = rep.name
    game.headers["Black"] = "Repertoire"
    game.headers["Site"] = "mrblunder"
    game.headers["Annotator"] = "mrblunder"
    # Custom starting position (rare today, but the rep schema allows it).
    start_fen = rep.starting_fen or chess.STARTING_FEN
    board = chess.Board(start_fen)
    if start_fen != chess.STARTING_FEN:
        game.setup(start_fen)

    # Walk the chain — for each position, pull its card and apply.
    node = game
    seen_positions: set[str] = set()
    while True:
        epd = board.epd()
        if epd in seen_positions:
            break  # cycle guard — shouldn't happen, but defensive
        seen_positions.add(epd)
        card = db.execute(
            select(RepertoireCard).where(
                RepertoireCard.repertoire_id == rep_id,
                RepertoireCard.position_key == epd,
            )
        ).scalar_one_or_none()
        if card is None:
            break
        try:
            move = chess.Move.from_uci(card.expected_move_uci)
        except ValueError:
            logger.warning("export: bad UCI in card %s: %r", card.id, card.expected_move_uci)
            break
        if move not in board.legal_moves:
            logger.warning("export: illegal move in card %s: %r at %s",
                           card.id, card.expected_move_uci, epd)
            break
        node = node.add_variation(move)
        if card.note:
            node.comment = card.note
        board.push(move)

    # python-chess serializes with the default exporter — full headers,
    # SAN moves, one move pair per "movetext line" wrapped at 80 cols.
    pgn_text = str(game) + "\n"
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

    Each game's mainline becomes a sequence of cards (one per ply).
    Variations are ignored — the rep can only hold one card per position
    for now. Multiple games in the same file are all merged; cards
    whose position already exists are skipped.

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
        board = game.board()
        for move in game.mainline_moves():
            if move not in board.legal_moves:
                # The PGN is malformed; bail rather than silently dropping.
                raise HTTPException(
                    400,
                    f"PGN game #{games_read} contains an illegal move",
                )
            payload.append(CardCreateRequest(
                fen=board.fen(),
                expected_move_uci=move.uci(),
            ))
            board.push(move)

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
