import logging
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from gambit.api.explore import router as explore_router
from gambit.api.explore import router as explore_router
from gambit.api.games import router as games_router
from gambit.api.games import set_llm
from gambit.api.ingest import router as ingest_router
from gambit.api.profile import router as profile_router
from gambit.coach import OllamaClient
from gambit.config import settings
from gambit.orchestrator import session as session_module

logger = logging.getLogger(__name__)

FRONTEND_DIR = Path(__file__).resolve().parents[2] / "frontend"


def _wire_llm() -> None:
    """Try to attach an OllamaClient. Fall back silently to MockLLMClient
    (already wired by default) if Ollama is unreachable at startup, so the
    rest of the app stays usable."""
    try:
        client = OllamaClient(
            base_url=settings.ollama_url, model=settings.ollama_model
        )
        client.health_check()
        set_llm(client)
        logger.info(
            "coach LLM ready: model=%s base_url=%s",
            client.model_name,
            client.base_url,
        )
    except Exception as exc:
        logger.warning(
            "Ollama unreachable (%s) — keeping MockLLMClient. "
            "Reviews will still work but produce stub output.",
            exc,
        )


@asynccontextmanager
async def lifespan(app: FastAPI):
    _wire_llm()
    yield
    session_module.shutdown_all()


app = FastAPI(title="gambit", version="0.1.0", lifespan=lifespan)
app.include_router(games_router, prefix="/api/games", tags=["games"])
app.include_router(profile_router, prefix="/api/profile", tags=["profile"])
app.include_router(ingest_router, prefix="/api/ingest", tags=["ingest"])
app.include_router(explore_router, prefix="/api/explore", tags=["explore"])
app.include_router(explore_router, prefix="/api/explore", tags=["explore"])


@app.get("/", include_in_schema=False)
def index() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "index.html")


@app.get("/profile", include_in_schema=False)
def profile_page() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "profile.html")


@app.get("/games", include_in_schema=False)
def games_page() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "games.html")


@app.get("/games/{game_id}", include_in_schema=False)
def game_review_page(game_id: str) -> FileResponse:
    return FileResponse(FRONTEND_DIR / "review.html")


@app.get("/explore", include_in_schema=False)
def explore_page() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "explore.html")


@app.get("/explore", include_in_schema=False)
def explore_page() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "explore.html")


app.mount("/static", StaticFiles(directory=FRONTEND_DIR), name="static")
