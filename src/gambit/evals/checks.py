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

import re
from dataclasses import dataclass
from typing import Any, Callable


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


CHECKS: dict[str, Callable[[str, dict, dict], CheckResult]] = {
    "must_not_contain_words": must_not_contain_words,
    "must_not_quote_centipawns": must_not_quote_centipawns,
    "sentence_count_between": sentence_count_between,
    "max_words": max_words,
    "must_only_use_listed_moves": must_only_use_listed_moves,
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
