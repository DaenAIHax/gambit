from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from gambit.api.games import router as games_router
from gambit.api.profile import router as profile_router
from gambit.orchestrator import session as session_module

FRONTEND_DIR = Path(__file__).resolve().parents[2] / "frontend"


@asynccontextmanager
async def lifespan(app: FastAPI):
    yield
    session_module.shutdown_all()


app = FastAPI(title="gambit", version="0.1.0", lifespan=lifespan)
app.include_router(games_router, prefix="/api/games", tags=["games"])
app.include_router(profile_router, prefix="/api/profile", tags=["profile"])


@app.get("/", include_in_schema=False)
def index() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "index.html")


app.mount("/static", StaticFiles(directory=FRONTEND_DIR), name="static")
