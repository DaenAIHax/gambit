"""Scenario data model + JSON loader.

A scenario JSON looks like:

    {
      "id": "reactive_dropped_bishop",
      "family": "reactive",
      "description": "...",
      "source": "synthetic" | "game:<uuid>:ply:<n>",
      "inputs": { ...family-specific... },
      "checks": [ {"check": "...", ...params} ]
    }
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

Family = Literal[
    "reactive", "opponent", "idea", "move_help", "position_analysis"
]

SCENARIOS_DIR = Path(__file__).parent / "scenarios"


@dataclass
class Scenario:
    id: str
    family: Family
    description: str
    inputs: dict[str, Any]
    checks: list[dict[str, Any]]
    source: str = ""


def load_scenario(path: Path) -> Scenario:
    data = json.loads(path.read_text())
    return Scenario(
        id=data["id"],
        family=data["family"],
        description=data.get("description", ""),
        inputs=data["inputs"],
        checks=data.get("checks", []),
        source=data.get("source", ""),
    )


def load_all(directory: Path | None = None) -> list[Scenario]:
    directory = directory or SCENARIOS_DIR
    return [load_scenario(p) for p in sorted(directory.glob("*.json"))]
