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
        # We pass it as a single text block tagged with `cache_control`
        # so consecutive calls within the 5-minute TTL get a cache hit
        # on the (identical) system prompt. Note: Anthropic only actually
        # caches prompts above its minimum-tokens threshold (~1024 for
        # Sonnet 4.x, ~2048 for Haiku/Opus); below that, the tag is a
        # no-op and we get billed full price. Tagging anyway is harmless
        # and lights up automatically the day prompts grow past the cap.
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
            payload["system"] = [
                {
                    "type": "text",
                    "text": "\n\n".join(system_parts),
                    "cache_control": {"type": "ephemeral"},
                }
            ]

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

        # Visibility on prompt-cache effectiveness — fired only when
        # caching actually engaged (skipped silently when the prompt
        # was below the minimum-cacheable size).
        usage = data.get("usage") or {}
        cache_created = int(usage.get("cache_creation_input_tokens") or 0)
        cache_read = int(usage.get("cache_read_input_tokens") or 0)
        if cache_created or cache_read:
            logger.info(
                "anthropic cache: read=%d created=%d input=%d output=%d",
                cache_read,
                cache_created,
                int(usage.get("input_tokens") or 0),
                int(usage.get("output_tokens") or 0),
            )

        blocks = data.get("content") or []
        text = "".join(b.get("text", "") for b in blocks if b.get("type") == "text")
        if not text.strip():
            raise RuntimeError(
                f"Anthropic returned empty text. raw keys: {list(data.keys())}"
            )
        return text.strip()
