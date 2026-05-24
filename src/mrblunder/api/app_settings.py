"""User-facing runtime settings (LLM provider, API key, model, coach language).

Layout: a single row in `app_settings` with key='llm' and a JSONB value
holding `{provider, api_key, model, coach_language}`. The api_key is
stored verbatim server-side; GET masks it before returning.
"""
from __future__ import annotations

import logging
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session as DbSession

from mrblunder.coach import (
    DEFAULT_LANGUAGE,
    LLM_DEFAULT_MODELS,
    LLM_MODELS_BY_PROVIDER,
    LLM_PROVIDERS,
    SUPPORTED_LANGUAGES,
    CoachPersona,
    make_llm_client,
    make_persona,
)
from mrblunder.db.models import AppSetting

from .games import get_db, get_llm_router

logger = logging.getLogger(__name__)

router = APIRouter()

LLM_SETTING_KEY = "llm"
MASK_PREFIX_LEN = 4
MASK_SUFFIX_LEN = 4


def _mask_key(key: str | None) -> str | None:
    if not key:
        return None
    if len(key) <= MASK_PREFIX_LEN + MASK_SUFFIX_LEN:
        return "*" * len(key)
    return key[:MASK_PREFIX_LEN] + "…" + key[-MASK_SUFFIX_LEN:]


def _normalize_language(value: str | None) -> str:
    lang = (value or DEFAULT_LANGUAGE).lower()
    return lang if lang in SUPPORTED_LANGUAGES else DEFAULT_LANGUAGE


class LLMSettingsResponse(BaseModel):
    provider: str
    model: str
    api_key_set: bool
    api_key_preview: str | None
    coach_language: str
    providers: list[str]
    languages: list[str]
    default_models: dict[str, str]
    models_by_provider: dict[str, list[str]]
    active_model: str  # what the running router currently reports


class LLMSettingsRequest(BaseModel):
    provider: Literal["anthropic", "gemini", "openai", "ollama"]
    api_key: str | None = None  # required for non-ollama; None means "keep existing"
    model: str | None = None
    coach_language: Literal["en", "it"] | None = None


def _load_setting(db: DbSession) -> dict:
    row = db.get(AppSetting, LLM_SETTING_KEY)
    if row is None:
        return {
            "provider": "ollama",
            "api_key": None,
            "model": None,
            "coach_language": DEFAULT_LANGUAGE,
        }
    return dict(row.value or {})


def _save_setting(db: DbSession, value: dict) -> None:
    row = db.get(AppSetting, LLM_SETTING_KEY)
    if row is None:
        row = AppSetting(key=LLM_SETTING_KEY, value=value)
        db.add(row)
    else:
        row.value = value
    db.commit()


def get_coach_language(db: DbSession) -> str:
    """Resolve the coach-output language from the persisted settings row.

    Used by coach API endpoints to build a per-request persona without
    forcing every call site to load + parse the JSONB blob itself."""
    return _normalize_language(_load_setting(db).get("coach_language"))


def get_coach_persona(db: DbSession = Depends(get_db)) -> CoachPersona:
    """FastAPI dependency: persona resolved from the live language setting."""
    return make_persona(get_coach_language(db))


@router.get("/llm", response_model=LLMSettingsResponse)
def get_llm_settings(db: DbSession = Depends(get_db)):
    value = _load_setting(db)
    router_obj = get_llm_router()
    return LLMSettingsResponse(
        provider=value.get("provider") or "ollama",
        model=value.get("model") or LLM_DEFAULT_MODELS.get(
            value.get("provider") or "ollama", ""
        ),
        api_key_set=bool(value.get("api_key")),
        api_key_preview=_mask_key(value.get("api_key")),
        coach_language=_normalize_language(value.get("coach_language")),
        providers=list(LLM_PROVIDERS),
        languages=list(SUPPORTED_LANGUAGES),
        default_models=dict(LLM_DEFAULT_MODELS),
        models_by_provider={p: list(ms) for p, ms in LLM_MODELS_BY_PROVIDER.items()},
        active_model=router_obj.model_name,
    )


@router.put("/llm", response_model=LLMSettingsResponse)
def put_llm_settings(req: LLMSettingsRequest, db: DbSession = Depends(get_db)):
    existing = _load_setting(db)
    # "keep existing key" semantics: empty/missing api_key in the request
    # falls back to whatever we already stored — so the user can edit the
    # model without re-typing the key every time.
    api_key = req.api_key if req.api_key else existing.get("api_key")
    model = req.model or LLM_DEFAULT_MODELS[req.provider]
    coach_language = _normalize_language(
        req.coach_language or existing.get("coach_language")
    )

    if req.provider != "ollama" and not api_key:
        raise HTTPException(400, f"{req.provider} requires an API key")

    # Build the client first so we surface bad keys / unknown model errors
    # before we persist anything.
    try:
        client = make_llm_client(req.provider, api_key=api_key, model=model)
    except Exception as exc:
        raise HTTPException(400, f"could not build client: {exc}") from exc

    _save_setting(
        db,
        {
            "provider": req.provider,
            "api_key": api_key,
            "model": model,
            "coach_language": coach_language,
        },
    )
    get_llm_router().swap(client)

    return get_llm_settings(db)


class LLMTestRequest(BaseModel):
    provider: Literal["anthropic", "gemini", "openai", "ollama"] | None = None
    api_key: str | None = None
    model: str | None = None


class LLMTestResponse(BaseModel):
    ok: bool
    model: str
    sample: str | None = None
    error: str | None = None


@router.post("/llm/test", response_model=LLMTestResponse)
def test_llm(
    req: LLMTestRequest | None = None,
    db: DbSession = Depends(get_db),
):
    """Round-trip a tiny prompt to verify the supplied config works.

    If a body is provided, tests exactly that (provider, model, api_key)
    combo against the live API — without persisting or swapping the
    active router. Empty `api_key` falls back to the saved one *only*
    when `provider` matches what's already saved (so switching provider
    in the UI never accidentally tests with the wrong key).

    Without a body, tests whatever the in-memory router currently holds
    (legacy path; kept for backward compat).
    """
    if req is None or req.provider is None:
        router_obj = get_llm_router()
        try:
            text = router_obj.generate(_PING_MESSAGES, temperature=0.0, max_tokens=10)
            return LLMTestResponse(ok=True, model=router_obj.model_name, sample=text[:120])
        except Exception as exc:
            return LLMTestResponse(
                ok=False, model=router_obj.model_name, error=str(exc)[:300]
            )

    existing = _load_setting(db)
    api_key = req.api_key or (
        existing.get("api_key") if req.provider == existing.get("provider") else None
    )
    model = req.model or LLM_DEFAULT_MODELS[req.provider]

    if req.provider != "ollama" and not api_key:
        return LLMTestResponse(
            ok=False,
            model=model,
            error=f"{req.provider}: an API key is required to test the connection.",
        )

    try:
        client = make_llm_client(req.provider, api_key=api_key, model=model)
    except Exception as exc:
        return LLMTestResponse(ok=False, model=model, error=f"client build failed: {exc}")

    try:
        text = client.generate(_PING_MESSAGES, temperature=0.0, max_tokens=10)
        return LLMTestResponse(ok=True, model=client.model_name, sample=text[:120])
    except Exception as exc:
        return LLMTestResponse(ok=False, model=client.model_name, error=str(exc)[:300])


_PING_MESSAGES = [
    {"role": "system", "content": "Reply with exactly: PONG"},
    {"role": "user", "content": "ping"},
]
