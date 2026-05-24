"""Build an LLMClient from a (provider, api_key, model) tuple.

Used by /api/settings/llm (when the user hits Save) and by main.py at
startup. Keeps the per-provider client modules from leaking into the
HTTP layer.
"""
from __future__ import annotations

import logging

from .anthropic_client import AnthropicClient, DEFAULT_MODEL as ANTHROPIC_DEFAULT
from .gemini_client import GeminiClient, DEFAULT_MODEL as GEMINI_DEFAULT
from .llm import LLMClient, MockLLMClient
from .ollama import OllamaClient
from .openai_client import OpenAIClient, DEFAULT_MODEL as OPENAI_DEFAULT

logger = logging.getLogger(__name__)

PROVIDERS = ("anthropic", "gemini", "openai", "ollama")

DEFAULT_MODELS = {
    "anthropic": ANTHROPIC_DEFAULT,
    "gemini": GEMINI_DEFAULT,
    "openai": OPENAI_DEFAULT,
    "ollama": "qwen3.5:4b",
}

# Known-good models surfaced as suggestions in the /settings UI. The
# input stays free-form (you can paste a brand-new model name the day
# it ships) — this is a curated dropdown for the common case.
MODELS_BY_PROVIDER: dict[str, tuple[str, ...]] = {
    "anthropic": (
        "claude-haiku-4-5-20251001",
        "claude-sonnet-4-6",
        "claude-opus-4-7",
    ),
    "gemini": (
        "gemini-2.5-flash",
        "gemini-2.5-pro",
        "gemini-2.0-flash",
    ),
    "openai": (
        "gpt-5-mini",
        "gpt-5",
        "gpt-5-nano",
        "gpt-4o",
        "gpt-4o-mini",
    ),
    "ollama": (
        "qwen3.5:4b",
        "llama3.1",
        "mistral",
        "phi3",
    ),
}


def make_llm_client(
    provider: str,
    *,
    api_key: str | None = None,
    model: str | None = None,
    ollama_base_url: str = "http://172.17.0.1:11434",
) -> LLMClient:
    """Construct a client. Raises ValueError on bad input or missing key."""
    provider = (provider or "").lower().strip()
    if provider not in PROVIDERS:
        raise ValueError(f"unknown provider: {provider!r}")

    chosen_model = model or DEFAULT_MODELS[provider]

    if provider == "anthropic":
        if not api_key:
            raise ValueError("Anthropic provider requires an API key")
        return AnthropicClient(api_key=api_key, model=chosen_model)
    if provider == "gemini":
        if not api_key:
            raise ValueError("Gemini provider requires an API key")
        return GeminiClient(api_key=api_key, model=chosen_model)
    if provider == "openai":
        if not api_key:
            raise ValueError("OpenAI provider requires an API key")
        return OpenAIClient(api_key=api_key, model=chosen_model)
    # ollama: no API key, base URL only
    return OllamaClient(base_url=ollama_base_url, model=chosen_model)


class LLMRouter:
    """Thin wrapper around the active LLMClient with hot-swap support.

    The whole app holds a single LLMRouter instance; when the user saves
    new settings, `swap()` replaces the underlying client and every
    subsequent .generate() call uses the new one — no FastAPI restart.
    """

    def __init__(self, initial: LLMClient | None = None) -> None:
        self._client: LLMClient = initial or MockLLMClient()

    @property
    def model_name(self) -> str:
        return self._client.model_name

    @property
    def inner(self) -> LLMClient:
        return self._client

    def swap(self, new_client: LLMClient) -> None:
        prev = type(self._client).__name__
        self._client = new_client
        logger.info(
            "LLM swapped: %s -> %s (model=%s)",
            prev, type(new_client).__name__, new_client.model_name,
        )

    def generate(self, messages, *, temperature=0.7, max_tokens=2000) -> str:
        return self._client.generate(
            messages, temperature=temperature, max_tokens=max_tokens
        )
