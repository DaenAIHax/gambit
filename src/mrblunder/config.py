from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict


def _default_sqlite_url() -> str:
    """Where to put the SQLite DB when the user doesn't tell us.

    Picks `~/.mrblunder/mrblunder.db` on Linux/Mac and the equivalent
    `%USERPROFILE%\\.mrblunder\\mrblunder.db` on Windows. Creating the
    parent dir is lazy — we only `mkdir -p` if the URL is actually used.
    """
    base = Path.home() / ".mrblunder"
    return f"sqlite:///{(base / 'mrblunder.db').as_posix()}"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    # Storage URL. Two supported schemes:
    #   postgresql://...  → server-based, used by the Docker dev stack
    #   sqlite:///path    → single-file, used by the desktop bundle
    # Defaults to a SQLite file in the user's home so a fresh boot of
    # the desktop app needs no env config. The Docker compose stack
    # sets `DATABASE_URL=postgresql://...` explicitly.
    database_url: str = _default_sqlite_url()
    redis_url: str | None = None

    # Ollama defaults: docker0 bridge under Docker; on the desktop build
    # this gets overridden to localhost by the launcher. The model is a
    # safe small default — users wire their cloud key in /settings.
    ollama_url: str = "http://172.17.0.1:11434"
    ollama_model: str = "qwen3.5:4b"

    @property
    def is_sqlite(self) -> bool:
        return self.database_url.startswith("sqlite")

    @property
    def sqlalchemy_url(self) -> str:
        url = self.database_url
        if url.startswith("sqlite"):
            # Ensure the parent directory exists so SQLite can create
            # the file. URL form is "sqlite:///<path>".
            path = url.replace("sqlite:///", "", 1)
            if path:
                Path(path).expanduser().parent.mkdir(parents=True, exist_ok=True)
            return url
        if url.startswith("postgresql://") and "+psycopg" not in url:
            return url.replace("postgresql://", "postgresql+psycopg://", 1)
        return url


settings = Settings()
