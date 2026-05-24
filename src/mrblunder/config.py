from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    database_url: str
    redis_url: str | None = None

    # Ollama defaults are set for Daniele's host: docker0 bridge, qwen3.5:4b
    # (the 14B from DESIGN.md doesn't fit 6GB VRAM). Override via env if needed.
    ollama_url: str = "http://172.17.0.1:11434"
    ollama_model: str = "qwen3.5:4b"

    @property
    def sqlalchemy_url(self) -> str:
        url = self.database_url
        if url.startswith("postgresql://") and "+psycopg" not in url:
            return url.replace("postgresql://", "postgresql+psycopg://", 1)
        return url


settings = Settings()
