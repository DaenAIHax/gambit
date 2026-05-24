"""PGN tree manipulation: parse, annotate, add/remove variations.

`Game.pgn` is the source of truth for the variation tree. `python-chess`
handles the heavy lifting (parsing nested variations, NAG codes, inline
comments) natively, so we don't need a custom schema. This module is a
thin layer that:

  - converts a stored PGN string into a JSON tree the UI can render
  - applies in-place edits (set NAG, set comment, add/remove variation)
    by parsing, mutating the python-chess `Game` object, re-serialising

V1 limitations:
  - Annotations editable only on the mainline; variation moves come back
    in the tree JSON read-only.
  - Variations can only be added at the top level (mainline → variation).
    Nested variations (variation → sub-variation) are preserved on read
    but the API doesn't let you create them yet.

Both restrictions are pure UX choices; the storage already supports the
full nested form, so removing them later is a pure-UI change.
"""

from __future__ import annotations

import io
from dataclasses import dataclass
from typing import Any

import chess
import chess.pgn


# Standard PGN NAG codes the UI exposes.
# Source: https://en.wikipedia.org/wiki/Numeric_Annotation_Glyphs
NAG_GOOD_MOVE = 1       # !
NAG_MISTAKE = 2         # ?
NAG_BRILLIANT = 3       # !!
NAG_BLUNDER = 4         # ??
NAG_SPECULATIVE = 5     # !?
NAG_DUBIOUS = 6         # ?!

ALLOWED_NAGS: frozenset[int] = frozenset({1, 2, 3, 4, 5, 6})

NAG_GLYPH: dict[int, str] = {
    1: "!",
    2: "?",
    3: "!!",
    4: "??",
    5: "!?",
    6: "?!",
}


class PgnTreeError(ValueError):
    """Raised when an edit is rejected (e.g. ply out of range, parse error)."""


@dataclass
class MoveNode:
    ply: int               # 1-based ply (game-level)
    move_number: int       # standard chess move number (1, 1, 2, 2, ...)
    side: str              # 'w' or 'b' — who played this move
    san: str
    uci: str
    fen_after: str
    nags: list[int]
    comment: str | None


@dataclass
class VariationBlock:
    """A variation that departs from the mainline at `after_ply`.

    `after_ply == 0` means the variation replaces the very first move
    of the mainline. `after_ply == 1` means the variation departs after
    the first mainline move was played (i.e. on the *second* mainline
    move, the variation offers a different second move).
    """
    id: int                # stable position in the mainline's variation list
    after_ply: int         # mainline ply this variation departs from
    moves: list[MoveNode]
    sub_variations: list["VariationBlock"]


@dataclass
class PgnTree:
    mainline: list[MoveNode]
    variations: list[VariationBlock]  # top-level variations only

    def to_dict(self) -> dict[str, Any]:
        return {
            "mainline": [_node_dict(m) for m in self.mainline],
            "variations": [_var_dict(v) for v in self.variations],
        }


def _node_dict(n: MoveNode) -> dict[str, Any]:
    return {
        "ply": n.ply,
        "move_number": n.move_number,
        "side": n.side,
        "san": n.san,
        "uci": n.uci,
        "fen_after": n.fen_after,
        "nags": n.nags,
        "comment": n.comment,
    }


def _var_dict(v: VariationBlock) -> dict[str, Any]:
    return {
        "id": v.id,
        "after_ply": v.after_ply,
        "moves": [_node_dict(m) for m in v.moves],
        "sub_variations": [_var_dict(s) for s in v.sub_variations],
    }


def _read_game(pgn_str: str) -> chess.pgn.Game:
    g = chess.pgn.read_game(io.StringIO(pgn_str))
    if g is None:
        raise PgnTreeError("could not parse PGN")
    return g


def _serialize(game: chess.pgn.Game) -> str:
    """Always emit a fully-annotated PGN (variations + comments + NAGs)."""
    exporter = chess.pgn.StringExporter(
        headers=True, variations=True, comments=True
    )
    return game.accept(exporter)


def _build_mainline_nodes(game: chess.pgn.Game) -> list[MoveNode]:
    nodes: list[MoveNode] = []
    board = game.board()
    node: chess.pgn.GameNode = game
    ply = 0
    while node.variations:
        next_node = node.variation(0)
        move = next_node.move
        san = board.san(move)
        side = "w" if board.turn == chess.WHITE else "b"
        move_number = board.fullmove_number
        board.push(move)
        ply += 1
        nodes.append(
            MoveNode(
                ply=ply,
                move_number=move_number,
                side=side,
                san=san,
                uci=move.uci(),
                fen_after=board.fen(),
                nags=sorted(next_node.nags),
                comment=(next_node.comment or None),
            )
        )
        node = next_node
    return nodes


def _build_variation_block(
    parent_board: chess.Board,
    var_root: chess.pgn.GameNode,
    var_id: int,
    after_ply: int,
) -> VariationBlock:
    """Render the variation rooted at `var_root` into a JSON block.

    `parent_board` is the position AT `var_root.parent` — i.e. the same
    starting position as the mainline move this variation departs from.

    Sub-variations (variation → sub-variation, V1: read-only) get
    descriptive IDs of the form `parent_id * 100 + 1`, `... + 2`, etc.
    The IDs are only ever surfaced for display; V1 mutation endpoints
    operate on top-level variations only.
    """
    moves: list[MoveNode] = []
    sub_vars: list[VariationBlock] = []
    board = parent_board.copy()
    node: chess.pgn.GameNode = var_root
    # First move of this variation lives at the same ply as the mainline
    # move it replaces.
    ply = after_ply + 1
    while True:
        move = node.move
        san = board.san(move)
        side = "w" if board.turn == chess.WHITE else "b"
        move_number = board.fullmove_number
        board.push(move)
        moves.append(
            MoveNode(
                ply=ply,
                move_number=move_number,
                side=side,
                san=san,
                uci=move.uci(),
                fen_after=board.fen(),
                nags=sorted(node.nags),
                comment=(node.comment or None),
            )
        )

        # `node.variations[1:]` are alternative continuations from THIS
        # node's position — i.e. the current `board` (post node.move).
        if len(node.variations) > 1:
            for sub_idx, sib in enumerate(node.variations[1:], start=1):
                sub_vars.append(
                    _build_variation_block(
                        board, sib, var_id * 100 + sub_idx, after_ply=ply
                    )
                )

        if not node.variations:
            break
        node = node.variations[0]
        ply += 1

    return VariationBlock(
        id=var_id, after_ply=after_ply, moves=moves, sub_variations=sub_vars
    )


def _collect_top_level_variations(game: chess.pgn.Game) -> list[VariationBlock]:
    """Walk the mainline and collect every variation that departs from it.

    Only TOP-LEVEL variations of mainline moves — sub-variations within
    variations are nested inside the returned blocks (see VariationBlock).
    """
    variations: list[VariationBlock] = []
    board = game.board()
    node: chess.pgn.GameNode = game
    after_ply = 0
    var_id_counter = 0
    while node.variations:
        # node.variations[0] is the mainline continuation; [1:] are
        # alternative moves at the SAME starting position (departing
        # from `after_ply`).
        for sib in node.variations[1:]:
            variations.append(
                _build_variation_block(
                    board, sib, var_id_counter, after_ply=after_ply
                )
            )
            var_id_counter += 1
        # Advance along the mainline.
        next_node = node.variations[0]
        board.push(next_node.move)
        after_ply += 1
        node = next_node
    return variations


def parse_tree(pgn_str: str) -> PgnTree:
    game = _read_game(pgn_str)
    return PgnTree(
        mainline=_build_mainline_nodes(game),
        variations=_collect_top_level_variations(game),
    )


def _mainline_node_at_ply(game: chess.pgn.Game, ply: int) -> chess.pgn.GameNode:
    """Return the GameNode whose move PRODUCES the position at `ply`.

    ply == 1 → first move node, etc. Raises if ply is out of range.
    """
    if ply < 1:
        raise PgnTreeError("ply must be >= 1")
    node: chess.pgn.GameNode = game
    for _ in range(ply):
        if not node.variations:
            raise PgnTreeError(f"ply {ply} out of range")
        node = node.variation(0)
    return node


def set_annotation(
    pgn_str: str, ply: int, nag: int | None, comment: str | None
) -> str:
    """Set NAG and/or comment on the mainline move at `ply`.

    `nag=None` means "leave NAGs untouched"; pass an empty int set via
    `nag=0` to clear instead. `comment=None` means "leave untouched";
    pass empty string to clear.

    We accept ONE NAG at a time (the UI exposes a single move-quality
    glyph). If the move already has another move-quality NAG (1-6), we
    replace it; other NAGs (e.g. position-evaluation $13) are preserved.
    """
    game = _read_game(pgn_str)
    node = _mainline_node_at_ply(game, ply)

    if nag is not None:
        if nag == 0:
            # Clear move-quality NAGs only.
            node.nags = {n for n in node.nags if n not in ALLOWED_NAGS}
        else:
            if nag not in ALLOWED_NAGS:
                raise PgnTreeError(f"NAG {nag} not in allowed set {sorted(ALLOWED_NAGS)}")
            kept = {n for n in node.nags if n not in ALLOWED_NAGS}
            kept.add(nag)
            node.nags = kept

    if comment is not None:
        node.comment = comment.strip()

    return _serialize(game)


def add_variation(
    pgn_str: str,
    after_ply: int,
    moves_uci: list[str],
    comment: str | None = None,
) -> tuple[str, int]:
    """Add a new top-level variation that departs after the mainline
    move at `after_ply`. `after_ply == 0` adds a variation to the very
    first mainline move (i.e. an alternative first move).

    Returns the new PGN and the variation's index (0-based, among the
    top-level variations departing from that ply).
    """
    if not moves_uci:
        raise PgnTreeError("moves_uci must contain at least one move")
    game = _read_game(pgn_str)

    # Navigate to the PARENT node (= the mainline node BEFORE the move
    # we want to offer an alternative for).
    parent: chess.pgn.GameNode = game
    board = game.board()
    for _ in range(after_ply):
        if not parent.variations:
            raise PgnTreeError(f"after_ply {after_ply} out of range")
        next_main = parent.variation(0)
        board.push(next_main.move)
        parent = next_main

    # Build the variation by pushing moves on a board started at `board`.
    sandbox = board.copy()
    first_move: chess.Move | None = None
    moves_parsed: list[chess.Move] = []
    for uci in moves_uci:
        try:
            mv = chess.Move.from_uci(uci)
        except ValueError as exc:
            raise PgnTreeError(f"invalid uci '{uci}': {exc}") from exc
        if mv not in sandbox.legal_moves:
            raise PgnTreeError(
                f"illegal move {uci} at position {sandbox.fen()}"
            )
        if first_move is None:
            first_move = mv
        moves_parsed.append(mv)
        sandbox.push(mv)

    assert first_move is not None
    new_var = parent.add_variation(first_move)
    node = new_var
    for mv in moves_parsed[1:]:
        node = node.add_variation(mv)

    if comment:
        new_var.comment = comment.strip()

    # Compute the index of this new variation among top-level variations
    # departing from the same parent. python-chess appends, so it's the
    # last in `parent.variations[1:]`.
    siblings = parent.variations
    # mainline at [0], variations at [1:]; the one we just added is the last.
    new_idx_in_parent = len(siblings) - 2  # zero-based among siblings excluding mainline

    # Compute the GLOBAL index (across all top-level variations of the
    # whole game) by re-walking — keeps the API contract (one stable
    # numeric id per variation) consistent with parse_tree's numbering.
    walk = game
    walk_board = game.board()
    global_idx = 0
    found = -1
    walked_ply = 0
    while walk.variations:
        for sib_idx, sib in enumerate(walk.variations[1:]):
            if walked_ply == after_ply and sib_idx == new_idx_in_parent:
                found = global_idx
            global_idx += 1
        walk_board.push(walk.variation(0).move)
        walk = walk.variation(0)
        walked_ply += 1

    if found < 0:
        raise PgnTreeError("internal: failed to locate the new variation")

    return _serialize(game), found


def delete_variation(pgn_str: str, var_id: int) -> str:
    """Remove the variation with index `var_id` (as returned by
    parse_tree / add_variation). Sub-variations attached to it are
    removed together.
    """
    game = _read_game(pgn_str)

    node: chess.pgn.GameNode = game
    global_idx = 0
    target: tuple[chess.pgn.GameNode, int] | None = None
    while node.variations:
        for sib_idx, sib in enumerate(node.variations[1:], start=1):
            if global_idx == var_id:
                target = (node, sib_idx)
                break
            global_idx += 1
        if target is not None:
            break
        node = node.variation(0)

    if target is None:
        raise PgnTreeError(f"variation id {var_id} not found")

    parent, sib_idx = target
    sub = parent.variations[sib_idx]
    parent.remove_variation(sub.move)
    return _serialize(game)
