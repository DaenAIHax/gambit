"""CLI entry for the eval harness.

    python -m mrblunder.evals list
    python -m mrblunder.evals run                       # all scenarios via Ollama
    python -m mrblunder.evals run --mock                # MockLLMClient (pipeline smoke test)
    python -m mrblunder.evals run --only reactive_dropped_bishop
    python -m mrblunder.evals run --model qwen3.5:4b -v
"""

from __future__ import annotations

import argparse
import sys

from mrblunder.coach.llm import LLMClient, MockLLMClient
from mrblunder.coach.ollama import OllamaClient

from .runner import ScenarioResult, run_scenario
from .scenario import load_all


def _make_client(use_mock: bool, model: str | None) -> LLMClient:
    if use_mock:
        return MockLLMClient(model_name="mock-evals")
    if model:
        return OllamaClient(model=model)
    return OllamaClient()


def cmd_run(args: argparse.Namespace) -> int:
    scenarios = load_all()
    if args.only:
        wanted = set(args.only)
        scenarios = [s for s in scenarios if s.id in wanted]
        if not scenarios:
            print(f"no scenarios matched: {args.only}", file=sys.stderr)
            return 2

    client = _make_client(args.mock, args.model)
    print(f"running {len(scenarios)} scenario(s) via {client.model_name}\n")

    results: list[ScenarioResult] = []
    for s in scenarios:
        try:
            r = run_scenario(s, client)
        except Exception as exc:
            print(f"  {s.id:38} ERROR  {type(exc).__name__}: {exc}")
            continue
        results.append(r)
        _print_result(r, verbose=args.verbose)

    _print_summary(results)
    return 0 if results and all(r.passed for r in results) else 1


def _print_result(r: ScenarioResult, *, verbose: bool) -> None:
    badge = "PASS" if r.passed else "FAIL"
    failed = [c for c in r.checks if not c.passed]
    detail = ""
    if failed:
        detail = "  " + "; ".join(f"{c.name}: {c.detail}" for c in failed)
    print(f"  {r.scenario_id:38} {badge}  {r.latency_ms:5}ms{detail}")
    if verbose:
        preview = r.output[:400]
        suffix = "…" if len(r.output) > 400 else ""
        print(f"    output: {preview}{suffix}")


def _print_summary(results: list[ScenarioResult]) -> None:
    if not results:
        return
    passed = sum(1 for r in results if r.passed)
    total = len(results)
    avg_lat = sum(r.latency_ms for r in results) // total
    print(f"\n{passed}/{total} passed, avg latency {avg_lat}ms")


def cmd_list(_args: argparse.Namespace) -> int:
    scenarios = load_all()
    for s in scenarios:
        print(f"  {s.id:38} [{s.family:8}]  {s.description}")
    print(f"\n{len(scenarios)} scenario(s)")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m mrblunder.evals")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_run = sub.add_parser("run", help="run scenarios and print results")
    p_run.add_argument("--mock", action="store_true", help="use MockLLMClient")
    p_run.add_argument("--model", default=None, help="Ollama model override")
    p_run.add_argument("--only", nargs="*", help="run only the given scenario IDs")
    p_run.add_argument("--verbose", "-v", action="store_true")
    p_run.set_defaults(func=cmd_run)

    p_list = sub.add_parser("list", help="list available scenarios")
    p_list.set_defaults(func=cmd_list)

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
