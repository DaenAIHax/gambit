from __future__ import annotations

import time
import uuid
from dataclasses import dataclass, field
from threading import Lock
from typing import TYPE_CHECKING

import chess
import chess.engine

if TYPE_CHECKING:
    from mrblunder.coach.context import ReactiveHintContext


@dataclass
class GameSession:
    game_id: uuid.UUID
    board: chess.Board
    user_color: chess.Color
    opponent: chess.engine.SimpleEngine
    analyzer: chess.engine.SimpleEngine
    opponent_strength: int | None = None
    opponent_kind: str = "stockfish"  # "stockfish" | "maia" | "leela"
    # Label stored in DB Game.opponent_type, e.g. "stockfish", "maia-1500",
    # "leela-medium". Computed once in _open_opponent so persistence doesn't
    # need to re-derive it.
    opponent_label: str = "stockfish"
    # Move time for time-budgeted neural engines (Leela). Unused otherwise.
    leela_move_time_s: float = 1.0
    coach_mode: str = "silent"
    # latest user-move stats — populated by make_move regardless of mode
    last_user_cp_loss: int | None = None
    # populated only when coach_mode='reactive' and cp_loss is above threshold
    last_hint_ctx: "ReactiveHintContext | None" = None
    # When False, the Game/Positions/Evaluations rows haven't been written
    # yet — we defer persistence until the user actually makes their first
    # move so that "open new game then close tab" doesn't litter the DB.
    # `pending_positions` holds the rows to flush on first persistence.
    persisted: bool = False
    pending_positions: list[dict] = field(default_factory=list)
    # White-POV current eval for the in-memory state, surfaced to the UI
    # before persistence (when there's no DB row to read from).
    pending_eval_white_cp: int | None = None
    pending_eval_white_mate: int | None = None

    # Fischer-increment time control. When time_initial_seconds is None
    # the game is untimed and the clock fields below are ignored. Otherwise
    # both clocks start at time_initial_seconds; each ply we decrement the
    # mover's clock by (now - last_move_at) and add back time_increment_seconds.
    # `last_move_at` is monotonic so a wall-clock jump doesn't deduct time.
    time_initial_seconds: int | None = None
    time_increment_seconds: int | None = None
    white_clock_ms: int | None = None
    black_clock_ms: int | None = None
    last_move_at: float | None = None  # time.monotonic() of the last clock-tick
    # When time runs out, we record who lost on time so endgame responses
    # can surface the right result + termination without recomputing.
    timed_out_color: str | None = None  # "w" / "b" / None

    lock: Lock = field(default_factory=Lock)

    def close(self) -> None:
        for eng in (self.opponent, self.analyzer):
            try:
                eng.quit()
            except Exception:
                pass


_sessions: dict[uuid.UUID, GameSession] = {}
_registry_lock = Lock()


def add(s: GameSession) -> None:
    with _registry_lock:
        _sessions[s.game_id] = s


def get(game_id: uuid.UUID) -> GameSession | None:
    with _registry_lock:
        return _sessions.get(game_id)


def remove(game_id: uuid.UUID) -> None:
    with _registry_lock:
        s = _sessions.pop(game_id, None)
    if s is not None:
        s.close()


def shutdown_all() -> None:
    with _registry_lock:
        sessions = list(_sessions.values())
        _sessions.clear()
    for s in sessions:
        s.close()
