"""Run scenarios through the coach pipeline and collect results.

The runner is intentionally thin:

  1. Dispatch by `scenario.family` to a context builder that recreates
     the right context dataclass directly from the scenario JSON.
  2. Build the prompt messages via the same helpers production uses
     (`build_reactive_messages` / `build_opponent_messages`).
  3. Call the LLM, time the call, run the declared checks.

Scenario JSON stores SAN-rendered fields directly (vs UCI) so the file
is human-readable; the UCI→SAN conversion that the live API does is
not exercised here on purpose — that path has its own tests and the
eval harness is about validating LLM behavior, not converters.
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Any

from mrblunder.coach.context import ReactiveHintContext, build_reactive_messages
from mrblunder.coach.inplay import (
    InplayContext,
    build_idea_messages,
    build_move_help_messages,
    build_position_analysis_messages,
)
from mrblunder.coach.llm import LLMClient
from mrblunder.coach.opponent import (
    OpponentMoveContext,
    build_opponent_messages,
    describe_opponent,
)
from mrblunder.coach.persona import DEFAULT_PERSONA, CoachPersona

from .checks import CheckResult, run_checks
from .scenario import Scenario


@dataclass
class ScenarioResult:
    scenario_id: str
    family: str
    output: str
    latency_ms: int
    checks: list[CheckResult]

    @property
    def passed(self) -> bool:
        return all(c.passed for c in self.checks)


def run_scenario(
    scenario: Scenario,
    llm: LLMClient,
    *,
    persona: CoachPersona = DEFAULT_PERSONA,
) -> ScenarioResult:
    if scenario.family == "reactive":
        messages = _build_reactive(scenario, persona)
    elif scenario.family == "opponent":
        messages = _build_opponent(scenario, persona)
    elif scenario.family == "idea":
        messages = build_idea_messages(_build_inplay_ctx(scenario, persona))
    elif scenario.family == "move_help":
        messages = build_move_help_messages(_build_inplay_ctx(scenario, persona))
    elif scenario.family == "position_analysis":
        messages = build_position_analysis_messages(
            _build_inplay_ctx(scenario, persona)
        )
    else:
        raise ValueError(f"unknown scenario family: {scenario.family!r}")

    t0 = time.perf_counter()
    output = llm.generate(messages, temperature=0.7, max_tokens=400)
    latency_ms = int((time.perf_counter() - t0) * 1000)

    checks = run_checks(output, scenario.inputs, scenario.checks)
    return ScenarioResult(
        scenario_id=scenario.id,
        family=scenario.family,
        output=output,
        latency_ms=latency_ms,
        checks=checks,
    )


def _build_reactive(
    scenario: Scenario, persona: CoachPersona
) -> list[dict[str, str]]:
    i = scenario.inputs
    ctx = ReactiveHintContext(
        fen_before=i["fen_before"],
        san_played=i["san_played"],
        fen_after=i["fen_after"],
        cp_loss=int(i["cp_loss"]),
        best_san=i["best_san"],
        best_pv_san=list(i.get("best_pv_san", [])),
        actual_pv_san=list(i.get("actual_pv_san", [])),
        persona=persona,
        motifs=list(i.get("motifs", [])),
        maia_line=i.get("maia_line", ""),
    )
    return build_reactive_messages(ctx)


def _build_inplay_ctx(
    scenario: Scenario, persona: CoachPersona
) -> InplayContext:
    """Shared builder for idea / move_help / position_analysis families.
    All three feed the same InplayContext through different prompt
    templates."""
    i = scenario.inputs
    cands = list(i.get("candidates", []))
    return InplayContext(
        fen=i["fen"],
        side_to_move=i["side_to_move"],
        eval_text=i.get("eval_text", "?"),
        depth=int(i.get("depth", 0)),
        n_pv=len(cands),
        candidates_block=_format_candidates(cands),
        persona=persona,
        motifs=list(i.get("motifs", [])),
        maia_line=i.get("maia_line", ""),
    )


def _build_opponent(
    scenario: Scenario, persona: CoachPersona
) -> list[dict[str, str]]:
    i = scenario.inputs
    opp = describe_opponent(
        i.get("opponent_type"), free_label=i.get("opponent_label")
    )
    cands = list(i.get("candidates", []))
    ctx = OpponentMoveContext(
        fen_before=i["fen_before"],
        san_played=i["san_played"],
        side_to_move=i["side_to_move"],
        eval_before_text=i.get("eval_before", "?"),
        eval_after_text=i.get("eval_after", "?"),
        eval_shift_text=i.get("eval_shift", "(unknown)"),
        best_san=i["best_san"],
        best_pv_san=list(i.get("best_pv_san", [])),
        n_pv=len(cands),
        candidates_block=_format_candidates(cands),
        opponent=opp,
        persona=persona,
        maia_line=i.get("maia_line", ""),
    )
    return build_opponent_messages(ctx)


def _format_candidates(cands: list[dict[str, Any]]) -> str:
    if not cands:
        return "(no candidates)"
    lines: list[str] = []
    for c in cands:
        rank = c.get("rank", "?")
        san = c.get("san", "?")
        eval_text = c.get("eval", "?")
        pv_san = c.get("pv_san", [])
        pv_str = " ".join(pv_san) if pv_san else "(no line)"
        lines.append(f"{rank}. {san}   eval {eval_text}   line: {pv_str}")
    return "\n".join(lines)
