"""Eval harness for the coach prompt families.

Each scenario is a self-contained JSON file under `scenarios/` that
mirrors the inputs of one coach context dataclass (reactive or
opponent for v1) and declares a list of deterministic checks to
apply to the LLM output.

Entry point: `python -m mrblunder.evals run`.
"""
