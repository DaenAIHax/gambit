from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import (
    CHAR,
    BigInteger,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    Numeric,
    Text,
    UniqueConstraint,
    func,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .base import Base
from .types import BigIntPk, Json, StringArray, Uuid


class Game(Base):
    __tablename__ = "games"

    id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    played_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    user_color: Mapped[str] = mapped_column(CHAR(1), nullable=False)
    opponent_type: Mapped[str] = mapped_column(Text, nullable=False)
    opponent_strength: Mapped[int | None] = mapped_column(Integer)
    time_control: Mapped[str | None] = mapped_column(Text)
    eco_code: Mapped[str | None] = mapped_column(CHAR(3))
    opening_name: Mapped[str | None] = mapped_column(Text)
    # nullable while game in progress; set on termination
    result: Mapped[str | None] = mapped_column(CHAR(3))
    termination: Mapped[str | None] = mapped_column(Text)
    pgn: Mapped[str] = mapped_column(Text, nullable=False, default="")
    source: Mapped[str] = mapped_column(Text, nullable=False)
    # 'played' (user played or imported as their own — counts for Elo /
    # accuracy aggregation) vs 'study' (coach material — reviewable but
    # excluded from personal stats).
    kind: Mapped[str] = mapped_column(
        Text, nullable=False, server_default="played", default="played"
    )
    extra: Mapped[dict | None] = mapped_column("metadata", Json)
    # When the row was added to mrblunder. For in-app games this ~= played_at;
    # for PGN/chess.com/lichess imports this is the upload time.
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    positions: Mapped[list[Position]] = relationship(
        back_populates="game", cascade="all, delete-orphan", order_by="Position.id"
    )

    __table_args__ = (
        Index("idx_games_played_at", played_at.desc()),
        Index("idx_games_eco", "eco_code"),
        Index("idx_games_opponent", "opponent_type", "opponent_strength"),
        Index("idx_games_kind", "kind"),
    )


class Position(Base):
    __tablename__ = "positions"

    id: Mapped[int] = mapped_column(BigIntPk, primary_key=True, autoincrement=True)
    game_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True),
        ForeignKey("games.id", ondelete="CASCADE"),
        nullable=False,
    )
    move_number: Mapped[int] = mapped_column(Integer, nullable=False)
    side_to_move: Mapped[str] = mapped_column(CHAR(1), nullable=False)
    fen: Mapped[str] = mapped_column(Text, nullable=False)
    # Canonical position identity: first 4 FEN fields (board / side /
    # castling / en-passant). Same form as `board.epd()` minus ops.
    # Indexed for cross-game position search; the full `fen` keeps the
    # halfmove/fullmove counters for replay/display.
    position_key: Mapped[str] = mapped_column(Text, nullable=False)
    # the move that LED TO this position (i.e. the last move played);
    # NULL only on the initial position of a game
    move_san: Mapped[str | None] = mapped_column(Text)
    move_uci: Mapped[str | None] = mapped_column(Text)

    game: Mapped[Game] = relationship(back_populates="positions")
    evaluation: Mapped[Evaluation | None] = relationship(
        back_populates="position", cascade="all, delete-orphan", uselist=False
    )
    move_feature: Mapped[MoveFeature | None] = relationship(
        back_populates="position", cascade="all, delete-orphan", uselist=False
    )

    __table_args__ = (
        UniqueConstraint(
            "game_id", "move_number", "side_to_move", name="uq_positions_game_move"
        ),
        Index("idx_positions_game", "game_id"),
        # Default B-tree index. On Postgres a hash index would be ~10%
        # faster on equality lookups, but B-tree works on every dialect
        # and supports range scans we might use later.
        Index("idx_positions_position_key", "position_key"),
    )


class Evaluation(Base):
    __tablename__ = "evaluations"

    position_id: Mapped[int] = mapped_column(
        BigInteger,
        ForeignKey("positions.id", ondelete="CASCADE"),
        primary_key=True,
    )
    depth: Mapped[int] = mapped_column(Integer, nullable=False)
    eval_cp: Mapped[int | None] = mapped_column(Integer)
    eval_mate: Mapped[int | None] = mapped_column(Integer)
    best_move_uci: Mapped[str] = mapped_column(Text, nullable=False)
    multipv: Mapped[list | None] = mapped_column(Json)
    engine: Mapped[str] = mapped_column(Text, nullable=False)
    analyzed_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    position: Mapped[Position] = relationship(back_populates="evaluation")


class MoveFeature(Base):
    __tablename__ = "move_features"

    position_id: Mapped[int] = mapped_column(
        BigInteger,
        ForeignKey("positions.id", ondelete="CASCADE"),
        primary_key=True,
    )
    centipawn_loss: Mapped[int | None] = mapped_column(Integer)
    classification: Mapped[str | None] = mapped_column(Text)
    phase: Mapped[str] = mapped_column(Text, nullable=False)
    motifs: Mapped[list[str] | None] = mapped_column(StringArray)
    pawn_structure: Mapped[str | None] = mapped_column(Text)
    material_balance: Mapped[int | None] = mapped_column(Integer)
    time_spent_ms: Mapped[int | None] = mapped_column(Integer)

    position: Mapped[Position] = relationship(back_populates="move_feature")

    __table_args__ = (
        Index("idx_move_features_classification", "classification"),
        # GIN-on-array dropped: the `motifs` column is JSON text on
        # SQLite (no array operators). No query in the codebase filters
        # by motif content today — when we add one it'll need a
        # dialect-portable predicate (see db.types.string_array_contains).
    )


class EloBaseline(Base):
    __tablename__ = "elo_baselines"

    id: Mapped[int] = mapped_column(BigIntPk, primary_key=True, autoincrement=True)
    rating_band: Mapped[str] = mapped_column(Text, nullable=False)  # e.g. '1200-1399'
    phase: Mapped[str] = mapped_column(Text, nullable=False)  # 'all'|'opening'|'middlegame'|'endgame'
    n_games: Mapped[int] = mapped_column(Integer, nullable=False)
    n_moves: Mapped[int] = mapped_column(Integer, nullable=False)
    mean_cp_loss: Mapped[float | None] = mapped_column(Numeric(10, 2))
    p25_cp_loss: Mapped[float | None] = mapped_column(Numeric(10, 2))
    p50_cp_loss: Mapped[float | None] = mapped_column(Numeric(10, 2))
    p75_cp_loss: Mapped[float | None] = mapped_column(Numeric(10, 2))
    p90_cp_loss: Mapped[float | None] = mapped_column(Numeric(10, 2))
    source: Mapped[str] = mapped_column(Text, nullable=False)  # e.g. 'lichess-2025-12'
    computed_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    __table_args__ = (
        UniqueConstraint("rating_band", "phase", "source", name="uq_elo_baselines"),
        Index("idx_elo_baselines_band", "rating_band"),
    )


class Opening(Base):
    """Reference table of openings keyed by EPD (board+side+castling+ep).

    Loaded once from the lichess-org/chess-openings TSVs. Used to classify
    games (especially in-app games that have no PGN headers) by replaying
    moves and looking up each position's EPD; the deepest match wins.

    The `pgn` column stores the SAN sequence that reaches `epd` from the
    starting position; the openings picker uses it to spawn a free-play
    session from a chosen variation.
    """

    __tablename__ = "openings"

    epd: Mapped[str] = mapped_column(Text, primary_key=True)
    eco: Mapped[str] = mapped_column(CHAR(3), nullable=False)
    name: Mapped[str] = mapped_column(Text, nullable=False)
    ply: Mapped[int] = mapped_column(Integer, nullable=False)
    pgn: Mapped[str | None] = mapped_column(Text)


class GameReview(Base):
    __tablename__ = "game_reviews"

    id: Mapped[int] = mapped_column(BigIntPk, primary_key=True, autoincrement=True)
    game_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True),
        ForeignKey("games.id", ondelete="CASCADE"),
        nullable=False,
    )
    generated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    model: Mapped[str] = mapped_column(Text, nullable=False)
    persona: Mapped[str | None] = mapped_column(Text)
    # the full messages list sent to the LLM (system + user)
    prompt: Mapped[list | None] = mapped_column(Json)
    review: Mapped[str] = mapped_column(Text, nullable=False)
    extra: Mapped[dict | None] = mapped_column("metadata", Json)

    game: Mapped[Game] = relationship()

    __table_args__ = (Index("idx_game_reviews_game", "game_id"),)


class TrainingSession(Base):
    """A drill session: an ordered playlist of puzzle positions (drawn
    from the user's own past mistakes), plus the filter that built them."""

    __tablename__ = "training_sessions"

    id: Mapped[int] = mapped_column(BigIntPk, primary_key=True, autoincrement=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    name: Mapped[str | None] = mapped_column(Text)
    filter_json: Mapped[dict] = mapped_column(Json, nullable=False)
    # Stored as a JSON list[int] so the column ports between dialects
    # (Postgres ARRAY isn't supported on SQLite). Sessions are small
    # (5-15 puzzle ids) and never queried by element, so the slower
    # JSON encoding is invisible to the user.
    position_ids: Mapped[list[int]] = mapped_column(Json, nullable=False)


class Puzzle(Base):
    """A single tactical puzzle from the Lichess Puzzle Database.

    `moves` is the UCI sequence: moves[0] is the opponent's setup move
    (replayed from `fen` to reach the user's puzzle position), then it
    alternates expected user move / forced opponent reply until the
    sequence runs out (mate, decisive material gain, or trivially
    winning endgame).
    """

    __tablename__ = "puzzles"

    id: Mapped[str] = mapped_column(Text, primary_key=True)  # e.g. "00sHx"
    fen: Mapped[str] = mapped_column(Text, nullable=False)
    moves: Mapped[list[str]] = mapped_column(StringArray, nullable=False)
    rating: Mapped[int] = mapped_column(Integer, nullable=False)
    rating_deviation: Mapped[int | None] = mapped_column(Integer)
    popularity: Mapped[int | None] = mapped_column(Integer)
    nb_plays: Mapped[int | None] = mapped_column(Integer)
    themes: Mapped[list[str] | None] = mapped_column(StringArray)
    opening_tags: Mapped[list[str] | None] = mapped_column(StringArray)

    __table_args__ = (
        Index("idx_puzzles_rating", "rating"),
        # See note on idx_move_features_motifs: GIN-on-array isn't
        # portable. Theme filtering currently uses LIKE on the JSON text.
    )


class PuzzleAttempt(Base):
    __tablename__ = "puzzle_attempts"

    id: Mapped[int] = mapped_column(BigIntPk, primary_key=True, autoincrement=True)
    puzzle_id: Mapped[str] = mapped_column(
        Text, ForeignKey("puzzles.id", ondelete="CASCADE"), nullable=False
    )
    solved: Mapped[bool] = mapped_column(nullable=False)
    ms: Mapped[int | None] = mapped_column(Integer)
    rating_before: Mapped[int] = mapped_column(Integer, nullable=False)
    rating_after: Mapped[int] = mapped_column(Integer, nullable=False)
    attempted_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    __table_args__ = (
        Index("idx_puzzle_attempts_attempted", "attempted_at"),
    )


class PuzzleUserState(Base):
    """Single-row user state for the puzzle ladder. The local-first design
    has one user, so we don't bother with a user_id column; id is always 1.
    """

    __tablename__ = "puzzle_user_state"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)  # always 1
    current_rating: Mapped[int] = mapped_column(Integer, nullable=False)
    n_solved: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    n_attempted: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )


class TrainingAttempt(Base):
    __tablename__ = "training_attempts"

    id: Mapped[int] = mapped_column(BigIntPk, primary_key=True, autoincrement=True)
    session_id: Mapped[int] = mapped_column(
        BigInteger,
        ForeignKey("training_sessions.id", ondelete="CASCADE"),
        nullable=False,
    )
    position_id: Mapped[int] = mapped_column(
        BigInteger,
        ForeignKey("positions.id", ondelete="CASCADE"),
        nullable=False,
    )
    ordinal: Mapped[int] = mapped_column(Integer, nullable=False)
    user_move_uci: Mapped[str] = mapped_column(Text, nullable=False)
    correct: Mapped[bool] = mapped_column(nullable=False)
    ms: Mapped[int | None] = mapped_column(Integer)
    attempted_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    __table_args__ = (
        Index("idx_training_attempts_session", "session_id"),
    )


class AppSetting(Base):
    """Generic key/value config for runtime-tweakable settings (LLM provider,
    API keys, model overrides, future toggles)."""

    __tablename__ = "app_settings"

    key: Mapped[str] = mapped_column(Text, primary_key=True)
    value: Mapped[dict] = mapped_column(Json, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )


# Cache table for the by-opening profile aggregates. Used to be a
# Postgres MATERIALIZED VIEW; matviews don't exist on SQLite, so the
# desktop bundle uses a regular table refreshed via DELETE +
# INSERT…SELECT (see profile/aggregates.py).
#
# Declared as a bare `Table` (not a declarative class) for two reasons:
# (1) it has no natural primary key — the original MV had none — and
# SQLAlchemy's ORM mapper requires one for class-mapped tables;
# (2) nothing in the codebase queries this table via ORM, only via raw
# `text(…)` SQL, so the ORM class would be dead weight.
#
# Registered against `Base.metadata` so `metadata.create_all()` picks
# it up during the SQLite bootstrap path. Postgres installs created
# the same shape via the f8a9b0c1d2e3 migration.
from sqlalchemy import Column as _Column, Table as _Table  # local to keep
                                                            # public model
                                                            # imports clean

player_profile_by_opening = _Table(
    "player_profile_by_opening",
    Base.metadata,
    _Column("eco_code", CHAR(3)),
    _Column("opening_name", Text),
    _Column("user_color", CHAR(1)),
    _Column("games_played", Integer, nullable=False),
    _Column("wins", Integer, nullable=False),
    _Column("draws", Integer, nullable=False),
    _Column("losses", Integer, nullable=False),
    _Column("mean_user_cp_loss", Numeric(10, 2)),
    _Column("games_with_cp_loss", Integer, nullable=False),
    _Column("first_played_at", DateTime(timezone=True)),
    _Column("last_played_at", DateTime(timezone=True)),
    Index("idx_ppo_eco_color", "eco_code", "user_color"),
)


class Collection(Base):
    """User-defined folder grouping games. Many-to-many with Game via
    `game_collections`: one game can sit in multiple collections.
    `color` is an optional hex string (e.g. '#c8a560') the UI can use
    to tint the collection chip."""

    __tablename__ = "collections"

    id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    name: Mapped[str] = mapped_column(Text, nullable=False)
    color: Mapped[str | None] = mapped_column(CHAR(7))
    description: Mapped[str | None] = mapped_column(Text)
    sort_order: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default="0"
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    __table_args__ = (UniqueConstraint("name", name="uq_collections_name"),)


class GameCollection(Base):
    """Association row Collection ↔ Game. Both FKs cascade-delete so
    removing either side cleans up the join transparently."""

    __tablename__ = "game_collections"

    collection_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True),
        ForeignKey("collections.id", ondelete="CASCADE"),
        primary_key=True,
    )
    game_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True),
        ForeignKey("games.id", ondelete="CASCADE"),
        primary_key=True,
    )
    added_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    __table_args__ = (Index("idx_game_collections_game", "game_id"),)
