"""LLMClient backed by OpenAI Chat Completions API.

Pure-httpx, no SDK dep. Default model `gpt-5-mini` (latest small + fast).
Also works against any OpenAI-compatible endpoint (Groq, Together,
DeepInfra…) by passing a custom base_url.
"""
from __future__ import annotations

import logging

import httpx

from .llm import Message

logger = logging.getLogger(__name__)

OPENAI_API_BASE = "https://api.openai.com/v1"
DEFAULT_MODEL = "gpt-5-mini"


class OpenAIClient:
    def __init__(
        self,
        api_key: str,
        model: str = DEFAULT_MODEL,
        base_url: str = OPENAI_API_BASE,
        timeout_s: float = 30.0,
    ) -> None:
        if not api_key:
            raise ValueError("OpenAI API key is required")
        self._api_key = api_key
        self._model = model
        self._base_url = base_url.rstrip("/")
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
        payload = {
            "model": self._model,
            "messages": [
                {"role": m["role"], "content": m["content"]} for m in messages
            ],
            "temperature": temperature,
            "max_tokens": max_tokens,
        }
        try:
            with httpx.Client(timeout=self._timeout) as c:
                resp = c.post(
                    f"{self._base_url}/chat/completions",
                    json=payload,
                    headers={
                        "Authorization": f"Bearer {self._api_key}",
                        "content-type": "application/json",
                    },
                )
                if resp.status_code >= 400:
                    raise RuntimeError(
                        f"OpenAI {resp.status_code}: {resp.text[:300]}"
                    )
                data = resp.json()
        except httpx.HTTPError as exc:
            raise RuntimeError(f"OpenAI request failed: {exc}") from exc

        choices = data.get("choices") or []
        if not choices:
            raise RuntimeError(f"OpenAI returned no choices: {data}")
        content = (choices[0].get("message") or {}).get("content") or ""
        if not content.strip():
            raise RuntimeError(f"OpenAI returned empty content. raw: {data}")
        return content.strip()
