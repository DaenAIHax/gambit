"""Rich tactical facts about a chess position.

Sibling of `motifs.py`. Where `motifs.py` returns flat labels
("fork", "pin") suitable for indexing in `move_features.motifs`,
this module returns *details* suitable for grounding an LLM prompt:
not "there's a fork" but "knight on d6 forks king e8 and queen f7".

The goal is to shrink the LLM's hallucination surface. With only the
label "fork" in the prompt, the LLM has to guess which pieces are
involved and may invent. With the explicit attackers/targets, the
correct answer is already written down — the LLM just translates it
into prose.

All detectors are pure python-chess + bitboard arithmetic. No engine
calls, no LLM calls. Cheap enough to run on every move.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import chess

from .motifs import detect_motifs  # re-export the flat-label detector

_PIECE_VALUE: dict[int, int] = {
    chess.PAWN: 1,
    chess.KNIGHT: 3,
    chess.BISHOP: 3,
    chess.ROOK: 5,
    chess.QUEEN: 9,
    chess.KING: 100,
}

# Long-range pieces: only these can pin or skewer.
_SLIDERS: dict[int, tuple[int, ...]] = {
    chess.BISHOP: (chess.BISHOP, chess.QUEEN),
    chess.ROOK: (chess.ROOK, chess.QUEEN),
    chess.QUEEN: (chess.BISHOP, chess.ROOK, chess.QUEEN),
}


@dataclass
class HangingPiece:
    square: str       # "e5"
    piece: str        # "Nf3" style — piece letter + square
    side: str         # "white" | "black"
    attackers: list[str]  # SAN-square list of attacking pieces, e.g. ["pawn g4"]


@dataclass
class PinDetail:
    pinned_piece: str   # "Nd7"
    pinner: str         # "Bg5"
    against: str        # "Qd8"  — the higher-value piece behind
    color: str          # "white" | "black" — color of the PINNED piece


@dataclass
class ForkDetail:
    attacker: str       # "Nd6"
    attacker_color: str  # "white" | "black"
    targets: list[str]  # ["Ke8", "Qf7"]


@dataclass
class TacticalFacts:
    """Bag of structured facts. Empty lists mean "nothing of that kind"."""

    hanging: list[HangingPiece] = field(default_factory=list)
    pins: list[PinDetail] = field(default_factory=list)
    forks: list[ForkDetail] = field(default_factory=list)
    discovered_attack: bool = False
    structural: list[str] = field(default_factory=list)  # doubled / passed pawns flags
    raw_labels: list[str] = field(default_factory=list)  # backward-compat motifs


# ---- builders ---------------------------------------------------------------


def _piece_letter(piece: chess.Piece) -> str:
    """SAN-style letter ('' for pawn, 'N' for knight, ...)."""
    if piece.piece_type == chess.PAWN:
        return ""
    return piece.symbol().upper()


def _piece_name_at(board: chess.Board, square: int) -> str:
    """Render a piece as 'Nd6' / 'd2' (pawn) for use in fact lines."""
    piece = board.piece_at(square)
    if piece is None:
        return chess.SQUARE_NAMES[square]
    return f"{_piece_letter(piece)}{chess.SQUARE_NAMES[square]}"


def _color_word(color: chess.Color) -> str:
    return "white" if color == chess.WHITE else "black"


def detect_hanging(board: chess.Board) -> list[HangingPiece]:
    """All non-pawn, non-king pieces of either side that are attacked at
    least once and defended zero times."""
    out: list[HangingPiece] = []
    for color in (chess.WHITE, chess.BLACK):
        enemy = not color
        for sq in chess.scan_forward(board.occupied_co[color]):
            piece = board.piece_at(sq)
            if piece is None or piece.piece_type in (chess.KING, chess.PAWN):
                continue
            attackers = int(board.attackers_mask(enemy, sq))
            if not attackers:
                continue
            defenders = int(board.attackers_mask(color, sq))
            if defenders:
                continue
            out.append(
                HangingPiece(
                    square=chess.SQUARE_NAMES[sq],
                    piece=_piece_name_at(board, sq),
                    side=_color_word(color),
                    attackers=[
                        _piece_name_at(board, a) for a in chess.scan_forward(attackers)
                    ],
                )
            )
    return out


def _find_pinner_for(
    board: chess.Board, pinned_sq: int, pinned_color: chess.Color
) -> tuple[int, int] | None:
    """Given a pinned piece, walk outward from the king through the pinned
    piece to find (pinner_sq, behind_sq). 'behind_sq' is the piece the
    pinned piece is shielding — usually the king for absolute pins,
    but the helper also works for non-king shields if we ever generalize.
    """
    king_sq = board.king(pinned_color)
    if king_sq is None:
        return None
    # Direction from king toward pinned piece, then keep going.
    kf, kr = chess.square_file(king_sq), chess.square_rank(king_sq)
    pf, pr = chess.square_file(pinned_sq), chess.square_rank(pinned_sq)
    df = (pf - kf) and ((pf - kf) // abs(pf - kf))
    dr = (pr - kr) and ((pr - kr) // abs(pr - kr))
    if (df, dr) == (0, 0):
        return None
    # Step from the pinned square outward until we hit a piece — that's
    # the pinner (must be a slider of the enemy color whose ray matches).
    f, r = pf + df, pr + dr
    while 0 <= f < 8 and 0 <= r < 8:
        sq = chess.square(f, r)
        piece = board.piece_at(sq)
        if piece is not None:
            if piece.color == pinned_color:
                return None  # blocked by our own piece, not a real pin
            # Validate that this slider can attack along (df, dr):
            slider_types: tuple[int, ...]
            if df != 0 and dr != 0:
                slider_types = _SLIDERS[chess.BISHOP]
            else:
                slider_types = _SLIDERS[chess.ROOK]
            if piece.piece_type not in slider_types:
                return None
            return sq, king_sq
        f += df
        r += dr
    return None


def detect_pins(board: chess.Board) -> list[PinDetail]:
    """Every absolute pin (against the king) for both sides, with the
    full chain pinner → pinned → against."""
    out: list[PinDetail] = []
    for color in (chess.WHITE, chess.BLACK):
        for sq in chess.scan_forward(board.occupied_co[color]):
            if board.piece_at(sq).piece_type == chess.KING:
                continue
            if not board.is_pinned(color, sq):
                continue
            chain = _find_pinner_for(board, sq, color)
            if chain is None:
                continue
            pinner_sq, behind_sq = chain
            out.append(
                PinDetail(
                    pinned_piece=_piece_name_at(board, sq),
                    pinner=_piece_name_at(board, pinner_sq),
                    against=_piece_name_at(board, behind_sq),
                    color=_color_word(color),
                )
            )
    return out


def detect_forks(board: chess.Board) -> list[ForkDetail]:
    """For each piece, if it currently attacks ≥2 enemy pieces such that
    either the enemy king is one of the targets or both targets are of
    value ≥ the attacker, record the attacker + the target squares.

    Skips "fake" forks: when the attacker is itself hanging (attacked,
    undefended) AND the fork doesn't give check, the defender can just
    capture the attacker for free instead of saving the high-value
    target — that isn't a real fork and surfacing it would mislead.
    A fork giving check still counts (defender must respond to check
    first and can't grab the attacker).
    """
    out: list[ForkDetail] = []
    for color in (chess.WHITE, chess.BLACK):
        defender = not color
        for sq in chess.scan_forward(board.occupied_co[color]):
            piece = board.piece_at(sq)
            if piece is None:
                continue
            attacker_val = _PIECE_VALUE[piece.piece_type]
            target_mask = int(board.attacks(sq)) & board.occupied_co[defender]
            if chess.popcount(target_mask) < 2:
                continue
            worthwhile: list[int] = []
            king_in = False
            for t in chess.scan_forward(target_mask):
                tp = board.piece_at(t)
                if tp is None:
                    continue
                if tp.piece_type == chess.KING:
                    king_in = True
                    worthwhile.append(t)
                    continue
                if _PIECE_VALUE[tp.piece_type] >= attacker_val:
                    worthwhile.append(t)
            if len(worthwhile) < 2:
                continue
            # Fake-fork filter: if no check and the attacker is hanging,
            # the defender just captures the attacker — don't surface.
            if not king_in:
                enemy_attackers = int(board.attackers_mask(defender, sq))
                own_defenders = int(board.attackers_mask(color, sq))
                if enemy_attackers and not own_defenders:
                    continue
            out.append(
                ForkDetail(
                    attacker=_piece_name_at(board, sq),
                    attacker_color=_color_word(color),
                    targets=[_piece_name_at(board, t) for t in worthwhile],
                )
            )
    return out


def build_tactical_facts(
    board_after: chess.Board,
    *,
    board_before: chess.Board | None = None,
    last_move: chess.Move | None = None,
) -> TacticalFacts:
    """One-stop builder: structured facts + raw labels for backward
    compat with `move_features.motifs`."""
    raw_labels = detect_motifs(
        board_after, board_before=board_before, last_move=last_move
    )
    structural = [m for m in raw_labels if m.startswith(("doubled_", "passed_"))]
    return TacticalFacts(
        hanging=detect_hanging(board_after),
        pins=detect_pins(board_after),
        forks=detect_forks(board_after),
        discovered_attack="discovered_attack" in raw_labels,
        structural=structural,
        raw_labels=raw_labels,
    )


# ---- formatting -------------------------------------------------------------


def format_tactical_block(facts: TacticalFacts) -> str:
    """Render facts as a prompt-friendly multi-line block. Empty string
    when there's nothing of substance — keeps the surrounding template
    compact in quiet positions."""
    lines: list[str] = []

    if facts.hanging:
        rendered = ", ".join(
            f"{h.piece} ({h.side}, attacked by {'+'.join(h.attackers) or '?'})"
            for h in facts.hanging
        )
        lines.append(f"  Hanging pieces: {rendered}")

    if facts.pins:
        rendered = ", ".join(
            f"{p.pinned_piece} ({p.color}) pinned by {p.pinner} against {p.against}"
            for p in facts.pins
        )
        lines.append(f"  Pins: {rendered}")

    if facts.forks:
        rendered = "; ".join(
            f"{f.attacker} ({f.attacker_color}) forks " + " + ".join(f.targets)
            for f in facts.forks
        )
        lines.append(f"  Forks present: {rendered}")

    if facts.discovered_attack:
        lines.append("  Discovered attack: the last move uncovered a new attacker.")

    if facts.structural:
        pretty = {
            "doubled_pawns_w": "white has doubled pawns",
            "doubled_pawns_b": "black has doubled pawns",
            "passed_pawn_w": "white has a passed pawn",
            "passed_pawn_b": "black has a passed pawn",
        }
        rendered = "; ".join(pretty.get(s, s) for s in facts.structural)
        lines.append(f"  Pawn structure: {rendered}")

    if not lines:
        return ""
    return "\n  TACTICAL FACTS\n" + "\n".join(lines)
