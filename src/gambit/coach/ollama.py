from __future__ import annotations

import logging

import httpx

from .llm import Message

logger = logging.getLogger(__name__)


class OllamaClient:
    """LLMClient backed by an Ollama server (HTTP /api/chat)."""

    def __init__(
        self,
        base_url: str = "http://172.17.0.1:11434",
        model: str = "qwen3.5:4b",
        timeout_s: float = 180.0,
    ) -> None:
        self._base_url = base_url.rstrip("/")
        self._model = model
        self._timeout = timeout_s

    @property
    def model_name(self) -> str:
        return self._model

    @property
    def base_url(self) -> str:
        return self._base_url

    def health_check(self) -> None:
        """GET /api/tags — raises httpx.HTTPError if Ollama is unreachable."""
        with httpx.Client(timeout=5.0) as c:
            resp = c.get(f"{self._base_url}/api/tags")
            resp.raise_for_status()

    def generate(
        self,
        messages: list[Message],
        *,
        temperature: float = 0.7,
        max_tokens: int = 2000,
    ) -> str:
        # `think: false` MUST be at the top level (not inside options).
        # qwen3.5 enables reasoning by default and otherwise drops the
        # output into message.thinking, leaving message.content empty.
        payload = {
            "model": self._model,
            "messages": messages,
            "stream": False,
            "think": False,
            "options": {
                "temperature": temperature,
                "num_predict": max_tokens,
            },
        }

        try:
            with httpx.Client(timeout=self._timeout) as c:
                resp = c.post(f"{self._base_url}/api/chat", json=payload)
                resp.raise_for_status()
                data = resp.json()
        except httpx.HTTPError as exc:
            raise RuntimeError(f"Ollama request failed: {exc}") from exc

        message = data.get("message") or {}
        content = (message.get("content") or "").strip()
        if not content:
            thinking = message.get("thinking") or ""
            raise RuntimeError(
                "Ollama returned empty content. "
                f"thinking field had {len(thinking)} chars (think=False may not be honored). "
                f"raw keys: {list(data.keys())}"
            )
        return content
