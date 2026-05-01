from typing import Literal

CoachMode = Literal["silent", "reactive", "socratic"]
COACH_MODES: tuple[CoachMode, ...] = ("silent", "reactive", "socratic")

# Centipawn-loss threshold above which the reactive coach offers a hint
# (default per DESIGN.md §3.2). Tunable in one place.
REACTIVE_CP_LOSS_THRESHOLD = 100
