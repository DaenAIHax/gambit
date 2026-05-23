"""LLMClient backed by Anthropic Messages API.

Pure-httpx so we don't add the `anthropic` SDK as a dependency.
Default model is `claude-haiku-4-5-20251001` which is the fastest current
Claude (Take Take Take-style sub-3s latency on short coach prompts).
"""
from __future__ import annotations

import logging

import httpx

from .llm import Message

logger = logging.getLogger(__name__)

ANTHROPIC_API = "https://api.anthropic.com/v1/messages"
DEFAULT_MODEL = "claude-haiku-4-5-20251001"
API_VERSION = "2023-06-01"


class AnthropicClient:
    def __init__(
        self,
        api_key: str,
        model: str = DEFAULT_MODEL,
        timeout_s: float = 30.0,
    ) -> None:
        if not api_key:
            raise ValueError("Anthropic API key is required")
        self._api_key = api_key
        self._model = model
        self._timeout = timeout_s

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
        # Anthropic expects system as a top-level field, not in `messages`.
        system_parts = [m["content"] for m in messages if m["role"] == "system"]
        chat = [m for m in messages if m["role"] != "system"]
        payload = {
            "model": self._model,
            "max_tokens": max_tokens,
            "temperature": temperature,
            "messages": [
                {"role": m["role"], "content": m["content"]} for m in chat
            ],
        }
        if system_parts:
            payload["system"] = "\n\n".join(system_parts)

        try:
            with httpx.Client(timeout=self._timeout) as c:
                resp = c.post(
                    ANTHROPIC_API,
                    json=payload,
                    headers={
                        "x-api-key": self._api_key,
                        "anthropic-version": API_VERSION,
                        "content-type": "application/json",
                    },
                )
                if resp.status_code >= 400:
                    raise RuntimeError(
                        f"Anthropic {resp.status_code}: {resp.text[:300]}"
                    )
                data = resp.json()
        except httpx.HTTPError as exc:
            raise RuntimeError(f"Anthropic request failed: {exc}") from exc

        blocks = data.get("content") or []
        text = "".join(b.get("text", "") for b in blocks if b.get("type") == "text")
        if not text.strip():
            raise RuntimeError(
                f"Anthropic returned empty text. raw keys: {list(data.keys())}"
            )
        return text.strip()
