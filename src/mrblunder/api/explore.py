"""On-demand engine analysis for the standalone /explore page and for
the variation explorer inside /games/{id}.

A fresh Stockfish process spawns per request — simple and stateless.
~3-5s per call at depth 18 multipv 3 in idle conditions; longer when
the post-game batch is saturating CPU.
"""

from __future__ import annotations

import chess
import chess.engine
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from mrblunder.engines.stockfish import open_stockfish

router = APIRouter()


class AnalyzeRequest(BaseModel):
    fen: str
    depth: int = 18
    multipv: int = 3


class MultiPVLine(BaseModel):
    rank: int
    move_uci: str
    move_san: str
    eval_cp: int | None
    eval_mate: int | None
    pv_uci: list[str]
    pv_san: list[str]


class AnalyzeResponse(BaseModel):
    fen: str
    depth: int
    side_to_move: str
    is_game_over: bool
    eval_cp: int | None
    eval_mate: int | None
    best_move_uci: str | None
    multipv: list[MultiPVLine]


def _pv_to_san(start_board: chess.Board, pv: list[chess.Move], cap: int = 8) -> list[str]:
    san: list[str] = []
    tmp = start_board.copy()
    for move in pv[:cap]:
        try:
            san.append(tmp.san(move))
            tmp.push(move)
        except (ValueError, AssertionError):
            break
    return san


@router.post("/analyze", response_model=AnalyzeResponse)
def analyze_explore(req: AnalyzeRequest):
    try:
        board = chess.Board(req.fen)
    except ValueError:
        raise HTTPException(400, f"invalid fen: {req.fen}")

    side = "w" if board.turn == chess.WHITE else "b"
    if board.is_game_over(claim_draw=True):
        return AnalyzeResponse(
            fen=req.fen,
            depth=req.depth,
            side_to_move=side,
            is_game_over=True,
            eval_cp=None,
            eval_mate=None,
            best_move_uci=None,
            multipv=[],
        )

    legal_count = board.legal_moves.count()
    effective = max(1, min(req.multipv, legal_count))

    eng = open_stockfish()
    try:
        info_list = eng.analyse(
            board, chess.engine.Limit(depth=req.depth), multipv=effective
        )
        multipv: list[MultiPVLine] = []
        best_cp = best_mate = None
        best_move = ""
        for idx, info in enumerate(info_list):
            score = info["score"].pov(board.turn)
            pv = info.get("pv", [])
            if not pv:
                continue
            move = pv[0]
            try:
                move_san = board.san(move)
            except (ValueError, AssertionError):
                move_san = move.uci()
            entry = MultiPVLine(
                rank=idx + 1,
                move_uci=move.uci(),
                move_san=move_san,
                eval_cp=score.score(mate_score=None),
                eval_mate=score.mate(),
                pv_uci=[m.uci() for m in pv[:8]],
                pv_san=_pv_to_san(board, pv),
            )
            multipv.append(entry)
            if idx == 0:
                best_cp = entry.eval_cp
                best_mate = entry.eval_mate
                best_move = entry.move_uci

        return AnalyzeResponse(
            fen=req.fen,
            depth=info_list[0].get("depth", req.depth) if info_list else req.depth,
            side_to_move=side,
            is_game_over=False,
            eval_cp=best_cp,
            eval_mate=best_mate,
            best_move_uci=best_move,
            multipv=multipv,
        )
    finally:
        try:
            eng.quit()
        except Exception:
            pass
