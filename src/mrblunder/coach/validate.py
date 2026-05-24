"""Runtime validator for coach output text.

The motif detectors and the engine analysis ground the LLM's INPUT,
but nothing forces the LLM to stay grounded in its OUTPUT — Sonnet/
Haiku will happily invent a "Rxa5 follows" sub-line or claim "your
knight on c6 was perfectly placed" when no such piece exists in the
game. This module parses the LLM's text after the fact and flags
moves it cited that don't actually appear anywhere in the analysis.

A failed validation triggers ONE retry with a feedback message
appended to the conversation — the LLM rewrites grounded in the
issues we surfaced.
"""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass, field

from mrblunder.evals.checks import SAN_PATTERN

from .context import GameReviewContext, TurningPoint

logger = logging.getLogger(__name__)


@dataclass
class ValidationIssue:
    kind: str        # "san_not_in_analysis" | future kinds
    detail: str      # human-readable summary used in the retry feedback


@dataclass
class ValidationResult:
    ok: bool
    issues: list[ValidationIssue] = field(default_factory=list)


def _strip_san_decorations(san: str) -> str:
    """Drop '+', '#', '!', '?' from a SAN token so 'Nxf7+' matches 'Nxf7'."""
    return re.sub(r"[!?+#]+$", "", san)


def collect_allowed_san(
    ctx: GameReviewContext, tps: list[TurningPoint]
) -> set[str]:
    """Every SAN the review is allowed to cite without making things up:
    moves actually played in the game, plus the engine PVs around each
    turning point.
    """
    allowed: set[str] = set()
    for pos in ctx.positions:
        if pos.move_san:
            allowed.add(_strip_san_decorations(pos.move_san))
    for tp in tps:
        if tp.best_san:
            allowed.add(_strip_san_decorations(tp.best_san))
        if tp.san_played:
            allowed.add(_strip_san_decorations(tp.san_played))
        for san in tp.best_pv_san:
            allowed.add(_strip_san_decorations(san))
        for san in tp.actual_pv_san:
            allowed.add(_strip_san_decorations(san))
    return allowed


def validate_review_text(text: str, allowed_san: set[str]) -> ValidationResult:
    """Flag SAN tokens in the LLM output that aren't in `allowed_san`.

    Bare pawn pushes ('e4', 'h6') aren't matched by SAN_PATTERN by design
    — they double as square references in prose and the regex avoids
    them. We accept the false-negative trade-off (we won't catch an
    invented pawn push) over the false-positive risk (flagging 'e4' in
    'the e4 square is weak').
    """
    found = SAN_PATTERN.findall(text)
    unlisted: list[str] = []
    for tok in found:
        stripped = _strip_san_decorations(tok)
        if stripped in allowed_san:
            continue
        unlisted.append(tok)
    issues: list[ValidationIssue] = []
    if unlisted:
        unique = sorted(set(unlisted))
        # Cap the surfaced list — feedback message stays readable even
        # when an LLM goes wildly off-script.
        issues.append(
            ValidationIssue(
                kind="san_not_in_analysis",
                detail=(
                    "the previous draft cited moves that don't appear in the "
                    f"analysis I gave you: {', '.join(unique[:8])}"
                ),
            )
        )
    return ValidationResult(ok=not issues, issues=issues)


def build_retry_user_message(issues: list[ValidationIssue]) -> str:
    """Compose a follow-up user turn that asks the LLM to rewrite the
    review grounded in the data, citing the specific issues found.
    Kept short so it doesn't burn the cached system."""
    lines = [
        "Your previous draft had grounding issues. Please rewrite it:",
    ]
    for issue in issues:
        lines.append(f"- {issue.detail}")
    lines.append(
        "Use ONLY moves that appear in the analysis above (best_san, "
        "best_pv_san, actual_pv_san, or moves played in the PGN). "
        "Don't invent continuations or pieces."
    )
    return "\n".join(lines)
