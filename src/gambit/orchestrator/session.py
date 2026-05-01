from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from threading import Lock

import chess
import chess.engine


@dataclass
class GameSession:
    game_id: uuid.UUID
    board: chess.Board
    user_color: chess.Color
    opponent: chess.engine.SimpleEngine
    analyzer: chess.engine.SimpleEngine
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
