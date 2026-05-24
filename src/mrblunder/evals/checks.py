"""Deterministic checks applied to the LLM output of a scenario.

Each check is a function `(output, scenario_inputs, params) -> CheckResult`.
The runner dispatches by name via the CHECKS registry.

These cover the rules already encoded in `coach/prompts.py` — every
check here corresponds to an explicit instruction in a prompt template:

    REACTIVE_SYSTEM   → "Avoid raw centipawn quotes" / "2 to 4 sentences"
    OPPONENT_SYSTEM   → "Avoid the words 'mistake', 'blunder', 'wrong'"
                      → "Stay under ~150 words"
    every family      → "Use only moves listed in the candidates block"
                        / "Never invent moves"
"""

from __future__ import annotations

import json
import logging
import os
import re
from dataclasses import dataclass
from typing import Any, Callable

logger = logging.getLogger(__name__)


@dataclass
class CheckResult:
    name: str
    passed: bool
    detail: str = ""


# SAN that we treat as "definitely a move reference" — requires a piece
# prefix (KQRBN), castling, or an explicit pawn capture (axb5). Bare
# pawn pushes like "e4" / "h6" are too ambiguous in prose (they double
# as square references) so we skip them; the LLMs we worry about
# hallucinate piece moves and captures, not pawn pushes.
SAN_PATTERN = re.compile(
    r"\b("
    r"O-O-O|O-O|"
    r"[KQRBN][a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN])?[+#]?|"
    r"[a-h]x[a-h][1-8](?:=[QRBN])?[+#]?"
    r")(?=\W|$)"
)

_CP_PATTERNS = [
    re.compile(r"\b\d+\s*cp\b", re.IGNORECASE),
    re.compile(r"\bcentipawns?\b", re.IGNORECASE),
]


def must_not_contain_words(output: str, _inputs: dict, params: dict) -> CheckResult:
    words = params.get("words", [])
    found = [w for w in words if re.search(rf"\b{re.escape(w)}\b", output, re.IGNORECASE)]
    if found:
        return CheckResult("must_not_contain_words", False, f"found: {', '.join(found)}")
    return CheckResult("must_not_contain_words", True)


def must_not_quote_centipawns(output: str, _inputs: dict, _params: dict) -> CheckResult:
    for pat in _CP_PATTERNS:
        m = pat.search(output)
        if m:
            return CheckResult(
                "must_not_quote_centipawns", False, f"matched: {m.group(0)!r}"
            )
    return CheckResult("must_not_quote_centipawns", True)


def sentence_count_between(output: str, _inputs: dict, params: dict) -> CheckResult:
    min_n = int(params["min"])
    max_n = int(params["max"])
    parts = [s for s in re.split(r"[.!?]+\s+", output.strip()) if s.strip()]
    n = len(parts)
    if min_n <= n <= max_n:
        return CheckResult("sentence_count_between", True, f"count={n}")
    return CheckResult(
        "sentence_count_between", False, f"count={n}, expected {min_n}..{max_n}"
    )


def max_words(output: str, _inputs: dict, params: dict) -> CheckResult:
    limit = int(params["limit"])
    n = len(output.split())
    if n <= limit:
        return CheckResult("max_words", True, f"words={n}")
    return CheckResult("max_words", False, f"words={n}, limit={limit}")


def must_only_use_listed_moves(output: str, inputs: dict, _params: dict) -> CheckResult:
    """Every piece-move-shaped or castling token in the LLM output must
    appear in the scenario's allowed-moves set. This is the strongest
    hallucination guard — when it fires, the LLM has invented a move
    that wasn't in the engine's analysis."""
    allowed = _collect_allowed_moves(inputs)
    if not allowed:
        return CheckResult(
            "must_only_use_listed_moves", True, "(no allowed-moves list in scenario)"
        )
    found = SAN_PATTERN.findall(output)
    unlisted: list[str] = []
    for tok in found:
        stripped = re.sub(r"[!?+#]+$", "", tok)
        if tok in allowed or stripped in allowed:
            continue
        unlisted.append(tok)
    if unlisted:
        unique = sorted(set(unlisted))
        return CheckResult(
            "must_only_use_listed_moves",
            False,
            f"unlisted SAN tokens: {', '.join(unique[:6])}",
        )
    return CheckResult("must_only_use_listed_moves", True)


def _collect_allowed_moves(inputs: dict) -> set[str]:
    out: set[str] = set()
    for key in ("san_played", "best_san"):
        v = inputs.get(key)
        if isinstance(v, str) and v:
            out.add(v)
    for key in ("best_pv_san", "actual_pv_san"):
        v = inputs.get(key, [])
        if isinstance(v, list):
            out.update(s for s in v if isinstance(s, str))
    cands = inputs.get("candidates", [])
    if isinstance(cands, list):
        for c in cands:
            if not isinstance(c, dict):
                continue
            san = c.get("san")
            if isinstance(san, str):
                out.add(san)
            pv = c.get("pv_san", [])
            if isinstance(pv, list):
                out.update(s for s in pv if isinstance(s, str))
    return out


# ---- LLM-as-judge ------------------------------------------------------------
#
# An optional second-tier check: feed the response to a separate LLM with
# a rubric ("did this explain the IDEA without naming a specific move?")
# and trust its yes/no. Used for criteria that resist deterministic
# checking — coaching tone, conceptual clarity, whether an explanation
# actually addresses the underlying motif rather than just paraphrasing
# the engine line.
#
# Skipped when the judge isn't configured (no EVALS_JUDGE_PROVIDER env
# var) so CI without API keys still passes the rest of the suite.

_JUDGE_CACHE: dict[str, Any] = {"client": None, "loaded": False}


def _get_judge_client() -> Any | None:
    """Lazy-build the judge LLM from env vars. None when not configured."""
    if _JUDGE_CACHE["loaded"]:
        return _JUDGE_CACHE["client"]
    _JUDGE_CACHE["loaded"] = True

    provider = os.environ.get("EVALS_JUDGE_PROVIDER", "").strip().lower()
    if not provider:
        return None
    api_key = os.environ.get("EVALS_JUDGE_API_KEY") or None
    model = os.environ.get("EVALS_JUDGE_MODEL") or None

    try:
        # Local import — keeps the eval harness importable in contexts
        # where the LLM client deps aren't installed (e.g. pure schema
        # tests under CI).
        from mrblunder.coach import make_llm_client  # noqa: PLC0415

        client = make_llm_client(provider, api_key=api_key, model=model)
    except Exception as exc:  # noqa: BLE001
        logger.warning("EVALS_JUDGE_* configured but client failed (%s)", exc)
        return None
    _JUDGE_CACHE["client"] = client
    return client


_JUDGE_SYSTEM = (
    "You evaluate a single chess coach response against a rubric. "
    "Return strict JSON only (no markdown fences, no prose): "
    '{"pass": true|false, "reason": "<short reason>"}.'
)


def _extract_json(text: str) -> dict[str, Any] | None:
    """Tolerate models that wrap JSON in code fences or add prose around it."""
    text = text.strip()
    # Drop markdown fences if present.
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text)
        text = re.sub(r"\s*```$", "", text)
    # First-brace heuristic for prose-wrapped output.
    if not text.startswith("{"):
        m = re.search(r"\{.*\}", text, re.DOTALL)
        if m:
            text = m.group(0)
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        return None
    return data if isinstance(data, dict) else None


def llm_judge(output: str, _inputs: dict, params: dict) -> CheckResult:
    """Pass the coach output to a judge LLM with a rubric.

    `params["rubric"]` is the criterion in plain English. Example:
        "The response must describe the underlying idea or theme,
         NOT name any specific move (no SAN like Nf3, no UCI)."
    """
    rubric = (params.get("rubric") or "").strip()
    if not rubric:
        return CheckResult("llm_judge", False, "no rubric in scenario")
    judge = _get_judge_client()
    if judge is None:
        return CheckResult("llm_judge", True, "skipped (no judge configured)")

    messages = [
        {"role": "system", "content": _JUDGE_SYSTEM},
        {
            "role": "user",
            "content": f"RUBRIC:\n{rubric}\n\nRESPONSE:\n{output}\n\nReturn JSON now.",
        },
    ]
    try:
        raw = judge.generate(messages, temperature=0, max_tokens=200)
    except Exception as exc:  # noqa: BLE001
        return CheckResult("llm_judge", False, f"judge call failed: {exc}")

    data = _extract_json(raw)
    if data is None:
        return CheckResult("llm_judge", False, f"non-JSON: {raw[:80]!r}")
    passed = bool(data.get("pass"))
    reason = str(data.get("reason", ""))[:160]
    return CheckResult("llm_judge", passed, reason)


CHECKS: dict[str, Callable[[str, dict, dict], CheckResult]] = {
    "must_not_contain_words": must_not_contain_words,
    "must_not_quote_centipawns": must_not_quote_centipawns,
    "sentence_count_between": sentence_count_between,
    "max_words": max_words,
    "must_only_use_listed_moves": must_only_use_listed_moves,
    "llm_judge": llm_judge,
}


def run_checks(
    output: str, inputs: dict, check_specs: list[dict[str, Any]]
) -> list[CheckResult]:
    results: list[CheckResult] = []
    for spec in check_specs:
        name = spec.get("check", "")
        params = {k: v for k, v in spec.items() if k != "check"}
        fn = CHECKS.get(name)
        if fn is None:
            results.append(CheckResult(name or "(unnamed)", False, "unknown check"))
            continue
        results.append(fn(output, inputs, params))
    return results
