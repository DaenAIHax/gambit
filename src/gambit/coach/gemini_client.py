"""LLMClient backed by Google Gemini (v1beta generateContent).

Pure-httpx, no SDK dep. Default model is `gemini-2.5-flash` — the model
Take Take Take ships in production for sub-3s latency.
"""
from __future__ import annotations

import logging

import httpx

from .llm import Message

logger = logging.getLogger(__name__)

GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models"
DEFAULT_MODEL = "gemini-2.5-flash"


class GeminiClient:
    def __init__(
        self,
        api_key: str,
        model: str = DEFAULT_MODEL,
        timeout_s: float = 30.0,
    ) -> None:
        if not api_key:
            raise ValueError("Gemini API key is required")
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
        # Gemini uses `systemInstruction` separately + roles "user"/"model".
        system_parts = [m["content"] for m in messages if m["role"] == "system"]
        contents = []
        for m in messages:
            if m["role"] == "system":
                continue
            role = "model" if m["role"] == "assistant" else "user"
            contents.append({"role": role, "parts": [{"text": m["content"]}]})

        payload: dict = {
            "contents": contents,
            "generationConfig": {
                "temperature": temperature,
                "maxOutputTokens": max_tokens,
            },
        }
        if system_parts:
            payload["systemInstruction"] = {
                "parts": [{"text": "\n\n".join(system_parts)}]
            }

        url = f"{GEMINI_API_BASE}/{self._model}:generateContent?key={self._api_key}"
        try:
            with httpx.Client(timeout=self._timeout) as c:
                resp = c.post(url, json=payload, headers={"content-type": "application/json"})
                if resp.status_code >= 400:
                    raise RuntimeError(
                        f"Gemini {resp.status_code}: {resp.text[:300]}"
                    )
                data = resp.json()
        except httpx.HTTPError as exc:
            raise RuntimeError(f"Gemini request failed: {exc}") from exc

        candidates = data.get("candidates") or []
        if not candidates:
            raise RuntimeError(f"Gemini returned no candidates: {data}")
        parts = candidates[0].get("content", {}).get("parts", []) or []
        text = "".join(p.get("text", "") for p in parts)
        if not text.strip():
            raise RuntimeError(f"Gemini returned empty text. raw: {data}")
        return text.strip()
