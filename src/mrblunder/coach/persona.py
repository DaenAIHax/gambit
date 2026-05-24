from dataclasses import dataclass, field
from typing import Literal

CoachLanguage = Literal["en", "it"]
SUPPORTED_LANGUAGES: tuple[CoachLanguage, ...] = ("en", "it")
DEFAULT_LANGUAGE: CoachLanguage = "en"


@dataclass
class CoachPersona:
    """How the coach speaks. Tunable per user (or per session).

    Used to template the system message; the model itself stays the same.
    """

    name: str = "mrblunder-coach"
    language: str = "en"
    tone: str = "concise and direct, like a strong clubmate giving a fast read"
    focus_areas: list[str] = field(
        default_factory=lambda: [
            "positional understanding",
            "tactical awareness",
            "endgame technique",
        ]
    )
    style_notes: str = (
        "Lead with the idea, not the move. Avoid raw centipawn numbers — "
        "paraphrase in human terms what the engine sees. Never invent moves "
        "or evaluations that are not in the supplied analysis."
    )


_IT_PERSONA = CoachPersona(
    language="it",
    tone="conciso e diretto, come un amico forte di circolo",
    focus_areas=[
        "comprensione posizionale",
        "attenzione tattica",
        "tecnica di finale",
    ],
    style_notes=(
        "Parti dall'idea, non dalla mossa. Evita di citare i centipawn — "
        "parafrasa in termini umani quello che il motore vede. Non inventare "
        "mosse o valutazioni che non sono nell'analisi fornita."
    ),
)


def make_persona(language: str | None) -> CoachPersona:
    """Return the default persona for the requested language.

    Unknown / missing values fall back to the English default — this is the
    safest behavior for a freshly installed app (no settings row yet)."""
    lang = (language or DEFAULT_LANGUAGE).lower()
    if lang == "it":
        return _IT_PERSONA
    return CoachPersona()


DEFAULT_PERSONA = make_persona(DEFAULT_LANGUAGE)
