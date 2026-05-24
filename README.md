# Mr Blunder

**Your local chess coach. Open source. Your LLM, your API key, your data.**

Play against Stockfish (and optionally [Maia](https://maiachess.com) for human-like sparring). Get post-game review in natural language, grounded on Stockfish — never on the LLM's own chess "intuition". Explore variations on the review board. Track your performance over time. No accounts, no telemetry, no paywall — everything runs on your machine.

Built as the open alternative to [Take Take Take](https://taketaketake.chess) and Chess.com Game Review for the player who wants a real coach without sending their games to a cloud.

> Status: **v0.1 — first public release.** Italian UI by default; English translation coming soon. The post-game coach is the production-quality bit; engine play, review explorer, and PGN import are solid; everything else is being polished out in the open.

---

## Quick start (Docker)

The fastest path. Requires [Docker](https://docs.docker.com/get-docker/) (Desktop on Mac/Windows, `docker.io` + `docker-compose-plugin` on Linux).

```bash
git clone https://github.com/DaenAIHax/mrblunder.git
cd mrblunder
./mrblunder.sh
```

First build takes ~2 minutes (downloads Postgres, Redis, installs Python deps, installs Stockfish). Subsequent starts are ~5 seconds.

The launcher boots the app and opens `http://localhost:8000` in your browser.

```bash
./mrblunder.sh stop    # tear down (your games persist)
./mrblunder.sh reset   # tear down AND wipe DB volume
```

### Configure the LLM coach

The coach features (`Analyze position`, post-game `Get coach review`) need an LLM API key. Open `/settings` and pick one:

- **Anthropic Claude** (recommended — best chess explanations today, ~$0.01 per review with Haiku)
- **Google Gemini**
- **OpenAI** (GPT-5)
- **Ollama** (fully local, no key needed; bring your own model)

Stockfish play, hint arrows, eval bar, training drills, puzzle ladder all work **without** any LLM configured. Coach features just stay disabled with a clear banner.

### Load the puzzle database (optional)

The `/puzzles` page needs the [Lichess puzzle dump](https://database.lichess.org) (~5M positions). It's not bundled — too big — but one command pulls it in:

```bash
docker compose exec app /app/scripts/install-puzzles.sh
```

This downloads ~280 MB once, ingests into Postgres (~3 minutes), and persists in a Docker volume so restarts don't re-download. Without this step, the `/puzzles` route is empty.

---

## What's in V1

**Play** — New Game vs Stockfish at any UCI Elo (1320–3190 or full strength). Optional Italian-style hint button: click once to highlight the best piece, again for the arrow.

**Post-game review** — Click any game → board with eval bar + accuracy stats + multipv top lines. `Get coach review` generates a few-paragraph commentary in Italian (or your chosen persona language) grounded on Stockfish, with the [Maia rating context](#what-makes-the-coach-different) injected so you get "this is plausible for a 1500 player but…" instead of generic advice.

**Branch explorer** — On the review page, drag any piece on the board. If your move differs from what was actually played you enter exploration mode: Stockfish analyzes each branch position live, top-3 alternatives shown, escape with one click.

**Import** — `📥 Importa PGN` button on the games page. Accepts `.pgn` (single game or many concatenated) and `.zip` of PGNs. Drop in your Lichess `/export` or chess.com archive and start using the coach on history.

**Training** — Auto-generated drill sessions from your own past mistakes (clustered by ECO + phase). Lichess puzzle ladder integration.

**Profiling** — Quality Elo (time-weighted from your move accuracy) and Performance Elo (K=32) tracked over time. Breakdown by opening + ECO with W/D/L stats.

---

## What makes the coach different

Most LLM "chess coaches" just dump a position into a prompt and let the model wing it. Mr Blunder's coach is engineered to *never* claim something the engine didn't say. Four-layer defense:

1. **Tactical pre-compute** — Forks/pins/hanging pieces are detected by deterministic code on each position. The prompt receives "Nd6 forks Qf7 + Ke8" as text, not a board the LLM has to "see".
2. **Maia-as-judge** — The model gets the top human moves at your rating bucket alongside the engine's best, so explanations are calibrated ("plausible for a 1500 but loses an exchange to Bxh7+").
3. **Validator + retry** — The post-game review is parsed for SAN tokens; if it cites moves that aren't in the analysis, it's re-prompted with the actual move list.
4. **Routing** — Cheap model (Haiku) for in-game hints, strong model (Sonnet 4.6) for the post-game review. The cost difference is ~3¢ per analyzed game.

If you want to replicate this in your own LLM chess tool, the entire pipeline lives in `src/mrblunder/coach/`. All open.

---

## Engine pack (Maia + Leela) — coming soon

The lean V1 Docker image ships only Stockfish to keep the install fast and the image small (~350 MB instead of ~2 GB).

Maia (the human-style neural opponent) and Leela require `lc0` + neural weights. They're being packaged as an opt-in installer that drops binaries + weights into a Docker volume:

```bash
# Coming in v0.2
docker exec mrblunder-app /app/scripts/install-engines.sh
```

In the meantime, the New Game dialog shows them as "non installato" with a link back here. If you want them today, use the [developer setup](#developer-setup-nix) below — Nix handles all of this automatically.

---

## Developer setup (Nix)

This is what the maintainer uses. Installs Postgres, Redis, Stockfish, lc0, Maia/Leela weights, and the Python runtime in a hermetic shell.

```bash
git clone https://github.com/DaenAIHax/mrblunder.git
cd mrblunder
nix develop
.venv/bin/uvicorn mrblunder.main:app --reload --app-dir src --host 127.0.0.1 --port 8000
```

For non-Nix dev install, see `CONTRIBUTING.md`.

---

## Tech stack

- **Backend**: Python 3.11, FastAPI, SQLAlchemy 2, Alembic, [python-chess](https://github.com/niklasf/python-chess)
- **Frontend**: Vanilla JS + [chessground](https://github.com/lichess-org/chessground) (no framework, no build step)
- **Storage**: Postgres + Redis (compose-managed)
- **Engines**: Stockfish 15.1 (lean) / Stockfish 17 + Maia + Leela (Nix dev install)
- **LLM**: Anthropic / Gemini / OpenAI / Ollama via thin httpx clients (no SDK deps)

---

## License

[AGPLv3](LICENSE). If you fork Mr Blunder and run it as a hosted service, you must publish your modifications. This is intentional — the goal is to keep the open ecosystem open. See `CONTRIBUTING.md` for contributor terms.

---

## Credits

- [Stockfish](https://stockfishchess.org/) — the strongest open-source engine on earth.
- [Maia Chess](https://maiachess.com) — human-style neural networks by Cornell + Toronto.
- [Lc0 / Leela Chess Zero](https://lczero.org/) — the engine Maia is built on.
- [Lichess](https://lichess.org) — for the puzzle DB ingest and as a constant source of UX inspiration.
- [Chess.com Game Review](https://chess.com) — the closed competitor whose existence motivated this project.

Built by Daniele, in the open, because chess training tools shouldn't require a subscription.
