"""Backend-agnostic LLM interface.

The Ollama client (and any other backend later) implements this Protocol.
Until that's wired up, MockLLMClient is the default and lets the rest of
the coach pipeline run end-to-end.
"""

from __future__ import annotations

from typing import Protocol, runtime_checkable

Message = dict[str, str]  # {"role": "system|user|assistant", "content": str}


@runtime_checkable
class LLMClient(Protocol):
    @property
    def model_name(self) -> str: ...

    def generate(
        self,
        messages: list[Message],
        *,
        temperature: float = 0.7,
        max_tokens: int = 2000,
    ) -> str: ...


class MockLLMClient:
    """Echoes back a synthetic response that surfaces what the real LLM
    would have received. Useful to validate prompt assembly before any
    real backend exists."""

    def __init__(self, model_name: str = "mock-llm") -> None:
        self._model = model_name

    @property
    def model_name(self) -> str:
        return self._model

    def generate(
        self,
        messages: list[Message],
        *,
        temperature: float = 0.7,
        max_tokens: int = 2000,
    ) -> str:
        sys_msgs = [m for m in messages if m["role"] == "system"]
        user_msgs = [m for m in messages if m["role"] == "user"]
        last_user = user_msgs[-1]["content"] if user_msgs else ""
        preview = last_user[:600] + ("…" if len(last_user) > 600 else "")
        return (
            "[MOCK COACH REVIEW]\n"
            "(replace MockLLMClient with a real backend to get genuine output)\n\n"
            f"Prompt summary:\n"
            f"  - {len(sys_msgs)} system message(s)\n"
            f"  - {len(user_msgs)} user message(s)\n"
            f"  - last user message: {len(last_user)} chars, "
            f"temperature={temperature}, max_tokens={max_tokens}\n\n"
            f"User-message preview:\n{preview}\n"
        )
