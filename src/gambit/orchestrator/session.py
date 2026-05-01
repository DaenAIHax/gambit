from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from threading import Lock
from typing import TYPE_CHECKING

import chess
import chess.engine

if TYPE_CHECKING:
    from gambit.coach.context import ReactiveHintContext


@dataclass
class GameSession:
    game_id: uuid.UUID
    board: chess.Board
    user_color: chess.Color
    opponent: chess.engine.SimpleEngine
    analyzer: chess.engine.SimpleEngine
    coach_mode: str = "silent"
    # latest user-move stats — populated by make_move regardless of mode
    last_user_cp_loss: int | None = None
    # populated only when coach_mode='reactive' and cp_loss is above threshold
    last_hint_ctx: "ReactiveHintContext | None" = None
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
