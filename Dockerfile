# mrblunder V1 image — Stockfish-only.
# Maia + Leela require lc0 + neural weights; we ship them as an opt-in
# "engine pack" so the base image stays lean (~350 MB instead of ~2 GB).
# See README.md "Engine pack" for the installer.

FROM python:3.11-slim AS base

ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

# Stockfish from Debian's apt; pinned-ish: bookworm-slim ships 15.1.
# Good enough for V1; users wanting Stockfish 17 can swap the binary.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        stockfish \
        curl \
        ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    # Debian's stockfish package installs to /usr/games/stockfish, which
    # isn't on the default PATH of non-interactive shells (the uvicorn
    # process). Symlink into /usr/local/bin so `subprocess.Popen('stockfish')`
    # — what python-chess.engine does — actually finds it.
    && ln -sf /usr/games/stockfish /usr/local/bin/stockfish

WORKDIR /app

# Copy everything that the wheel build needs BEFORE installing — hatchling
# needs `src/mrblunder/` present to package the code. Otherwise `pip install .`
# silently builds an empty wheel (the deps install fine but `import mrblunder`
# fails at runtime).
COPY pyproject.toml ./
COPY src ./src
COPY frontend ./frontend
COPY alembic.ini ./
COPY alembic ./alembic

RUN pip install --upgrade pip && pip install .

# Run migrations on container start, then exec uvicorn. Keeps the user
# from needing to know about alembic.
COPY scripts/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

# Puzzle DB installer. Run inside the container with:
#   docker compose exec app /app/scripts/install-puzzles.sh
COPY scripts/install-puzzles.sh /app/scripts/install-puzzles.sh
RUN chmod +x /app/scripts/install-puzzles.sh

# Lichess sample ingester (dogfooding corpus). Run inside the container:
#   docker compose exec app /app/scripts/install-lichess-sample.sh
COPY scripts/install-lichess-sample.sh /app/scripts/install-lichess-sample.sh
RUN chmod +x /app/scripts/install-lichess-sample.sh

EXPOSE 8000

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["uvicorn", "mrblunder.main:app", "--host", "0.0.0.0", "--port", "8000", "--app-dir", "src"]
