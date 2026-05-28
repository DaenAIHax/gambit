# Mr Blunder

**Your local chess coach. Open source. Your LLM, your API key, your data.**

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/DaenAIHax/mrblunder?display_name=tag&sort=semver)](https://github.com/DaenAIHax/mrblunder/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/DaenAIHax/mrblunder/total?label=downloads)](https://github.com/DaenAIHax/mrblunder/releases)
[![Build](https://img.shields.io/github/actions/workflow/status/DaenAIHax/mrblunder/release-desktop.yml?branch=main&label=build)](https://github.com/DaenAIHax/mrblunder/actions/workflows/release-desktop.yml)

![Mr Blunder home screen](screenshots/01-home.png)

Play against Stockfish, Maia (human-style sparring), Lc0, or Komodo. Get post-game review in natural language, grounded on the engine — never on the LLM's own chess "intuition". Build a spaced-repetition repertoire. Explore branches by dragging pieces. No accounts, no telemetry, no paywall — everything runs on your machine.

Built as the open alternative to [Take Take Take](https://taketaketake.chess) and Chess.com Game Review for the player who wants a real coach without sending their games to a cloud.

> Status: **v1.0 — in active development.** The post-game coach, engine catalog, repertoire trainer, review explorer, and PGN import are production-quality. Smaller features (Lichess selective import UI, Maia/Lc0 active-engine resolver) are landing patch by patch.

## Why local?

- **Your games never leave your machine.** Cloud coaches need your PGN; we don't. The bundle ships a SQLite file you can back up, move, or delete.
- **Your LLM key, your bill.** Bring your own Anthropic / Gemini / OpenAI key, or run everything offline with Ollama. No subscription, no per-game tax.
- **Your engines, your choice.** Five engine families in the catalog, every binary verified against an upstream SHA-256. Pick the one that suits the analysis you want.

## Table of contents

- [A quick tour](#a-quick-tour)
- [Quick start](#quick-start) — desktop bundle + Docker
- [Configure the LLM coach](#configure-the-llm-coach)
- [What's inside](#whats-inside)
- [What makes the coach different](#what-makes-the-coach-different)
- [Engine catalog](#engine-catalog-no-separate-installer)
- [Developer setup](#developer-setup-nix)
- [Tech stack](#tech-stack)
- [Contributing](CONTRIBUTING.md)
- [License + Credits](#license)

---

## A quick tour

### Play

![Play setup](screenshots/02-play-new-game.png)

Pick an opponent from anything you've installed — Stockfish at any UCI Elo, Komodo, Maia at a target rating, Lc0 at a tier — set a time control (untimed, bullet, blitz, rapid, classical, or a custom Fischer increment), pick your color, click Play. The opponent dropdown surfaces every variant the Engines tab has downloaded; flipping between, say, "Stockfish 18 (bmi2)" and "Komodo 14.1" is one click.

### Openings

![Openings explorer](screenshots/03-openings-alekhine.png)

Search the full ECO catalog by name or code. Each variation shows a mini-board, the PGN line, and two actions: **Save to rep** drops it into a repertoire (pick existing or create new), **Open in review** spawns a Review tab on that exact line — explore branches or replay vs engine from there.

### Engines

![Engines catalog](screenshots/04-engines-catalog.png)

Open the Engines tab and download any binary you want — Stockfish 18 (six builds: bmi2/avx2/sse4/plain for Linux/Mac/Windows), Komodo 14.1, Lc0 0.32.1 (CPU + DirectML for any GPU on Windows), and Maia weights for 1100/1500/1900 Lichess Elo. Click **Activate** to pick the default Stockfish/Komodo variant used by Play and the coach. Binaries are SHA-256 verified before extraction; weights and zips are sourced only from upstream GitHub releases.

### Review

![Game review with multi-engine compare](screenshots/05-review-multi-engine.png)

Click any game to get the full review: move-by-move classification (best / good / inaccuracy / mistake / blunder), eval graph, accuracy stats, per-side breakdown. The right pane is a **stack of engines** — toggle Stockfish, Komodo, Maia, or Lc0 on, and watch them stream evaluations in parallel (`+0.22 · d18` vs `−0.21 · d17`). Click any line to enter exploration mode: the board becomes interactive, every position you drag into gets its own live engine analysis, and `Save as variation` writes the branch back into the PGN tree.

---

## Quick start

Two install paths. The desktop bundle is what you want if you just want to use the app. Docker is for running it as a long-lived server or for development.

### Desktop bundle (recommended)

Download for your OS from the [latest release](https://github.com/DaenAIHax/mrblunder/releases/latest):

- **Linux** — `MrBlunder-linux.tar.gz` (extract + run `./MrBlunder`)
- **macOS** — `MrBlunder-macos.dmg`
- **Windows** — `MrBlunder-windows.exe`

The bundle ships with Stockfish included. Maia, Lc0, Komodo, and other Stockfish variants are one click away in the Engines tab. Data lives in `~/.local/share/MrBlunder/` (Linux/macOS) or `%APPDATA%\MrBlunder\` (Windows) as a single SQLite file — easy to back up, easy to move.

### Docker

For self-hosting or development. Requires [Docker](https://docs.docker.com/get-docker/) (Desktop on Mac/Windows, `docker.io` + `docker-compose-plugin` on Linux).

```bash
git clone https://github.com/DaenAIHax/mrblunder.git
cd mrblunder
./mrblunder.sh
```

First build takes ~2 minutes (downloads Postgres, Redis, installs Python deps, installs Stockfish). Subsequent starts are ~5 seconds. The launcher boots the app at `http://localhost:8000`.

```bash
./mrblunder.sh stop    # tear down (your games persist)
./mrblunder.sh reset   # tear down AND wipe DB volume
```

---

## Configure the LLM coach

The coach features (`Analyze position`, post-game `Get coach review`) need an LLM API key. Open `/settings` and pick one:

- **Anthropic Claude** (recommended — best chess explanations today, ~$0.01 per review with Haiku)
- **Google Gemini**
- **OpenAI** (GPT-5)
- **Ollama** (fully local, no key needed; bring your own model)

Engine play, hint arrows, eval bar, training drills, puzzles, and the multi-engine compare all work **without** any LLM configured. Coach features just stay disabled with a clear banner.

---

## Load the puzzle database (optional)

The `/puzzles` page needs the [Lichess puzzle dump](https://database.lichess.org) (~5M positions). It's not bundled — too big — but one command pulls it in:

```bash
# Docker
docker compose exec app /app/scripts/install-puzzles.sh

# Desktop / Nix dev
scripts/install-puzzles.sh
```

This downloads ~280 MB once, ingests into your DB (~3 minutes), and persists so restarts don't re-download. Without this step the `/puzzles` route is empty.

---

## What's inside

**Play** — Any installed engine at any strength. Fischer-increment clock UI (chess.com-style top/bottom strips), 11 time-control presets, server-authoritative tick. Opponent dropdown picks the exact binary; Komodo and Stockfish variants coexist.

**Review** — Move-by-move classification with NAGs, accuracy + cp_loss + Coach Review LLM, eval graph, branch explorer with drag-to-explore and save-as-variation, multi-engine compare stack with live SSE streaming.

**Repertoire trainer** — Spaced repetition with [FSRS-5](https://github.com/open-spaced-repetition/fsrs4anki). Color-agnostic cards chained by EPD position key, so a Sicilian repertoire works whether you're playing it as White or Black. Folder-based organization, drag-and-drop, PGN import/export, tree-shaped variations.

**Openings explorer** — Full ECO catalog, search by name or code (`B02`, `Ruy López`). Click any variation: save to repertoire as bulk cards, or open in review to study the line vs engine.

**Explore** — Free-form position analysis. Drag pieces to build any line, multi-engine stack on the right pane, position editor (palette + FEN paste), save current line as repertoire cards.

**Engine catalog** — Stockfish 18, Komodo 14.1, Lc0 0.32.1, Maia 1100/1500/1900. Download + activate in-app. Six Stockfish builds covering bmi2/avx2/sse4/plain for Linux/Mac/Windows; Lc0 CPU + DirectML for any DX12 GPU. SHA-256 verification, GitHub-only sources, archive traversal guard.

**Import** — Drag-and-drop PGN (single game or many), `.zip` of PGNs, or **selective import** from Chess.com (browse month → checkbox table → pick a subset). Lichess import works via the backend; UI parity is on the roadmap.

**Profiling** — Quality Elo (time-weighted from your move accuracy) and Performance Elo (K=32) tracked over time. Breakdown by opening + ECO with W/D/L stats.

**Multi-tab shell** — 12 native views with multi-tab persistence (closeable tabs survive reload), per-tab back/forward navigation, drag-reorder, Alt-keyboard shortcuts, `#tab=…&game=…` deep links.

---

## What makes the coach different

Most LLM "chess coaches" just dump a position into a prompt and let the model wing it. Mr Blunder's coach is engineered to *never* claim something the engine didn't say. Four-layer defense:

1. **Tactical pre-compute** — Forks/pins/hanging pieces are detected by deterministic code on each position. The prompt receives "Nd6 forks Qf7 + Ke8" as text, not a board the LLM has to "see".
2. **Maia-as-judge** — The model gets the top human moves at your rating bucket alongside the engine's best, so explanations are calibrated ("plausible for a 1500 but loses an exchange to Bxh7+").
3. **Validator + retry** — The post-game review is parsed for SAN tokens; if it cites moves that aren't in the analysis, it's re-prompted with the actual move list.
4. **Routing** — Cheap model (Haiku) for in-game hints, strong model (Sonnet 4.6) for the post-game review. The cost difference is ~3¢ per analyzed game.

If you want to replicate this in your own LLM chess tool, the entire pipeline lives in `src/mrblunder/coach/`. All open.

---

## Engine catalog (no separate installer)

Open the **Engines** tab in the app. Every UCI engine the project supports is listed with a one-click Download:

| Family | Variants | License | Use |
|---|---|---|---|
| **Stockfish 18** | bmi2 / avx2 / sse4 / plain × Linux/Mac/Windows | GPL-3 | Strongest classical play + analysis |
| **Komodo 14.1** | bmi2 / plain × Linux/Mac/Windows | Proprietary (freeware) | Different style than Stockfish — second opinion |
| **Lc0 0.32.1** | CPU (DNNL) / GPU (DirectML on Windows) | GPL-3 | Neural-net engine, foundation for Maia |
| **Maia weights** | 1100 / 1500 / 1900 Lichess Elo | GPL-3 | Human-style sparring at a target rating |

All sources are upstream GitHub release URLs, with SHA-256 hashes pinned in `engines.json`. Downloads are streamed, extracted with a path-traversal guard, and the executable bit is restored where the archive format dropped it.

After download, click **Activate** on a Stockfish or Komodo variant to make it the default that Play and the post-game analyzer reach for. Maia and Lc0 currently use env-var resolvers; activate-button support is on the roadmap.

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

The frontend has **no build step**. The shell SPA uses Preact via an `<script type="importmap">` pointing at [esm.sh](https://esm.sh), so editing a `.js` under `frontend/shell/` and refreshing the browser is the entire feedback loop. CSS uses a query-string cache buster (`?v=20260528b`) bumped by hand when stylesheets change.

---

## Tech stack

- **Backend**: Python 3.11, [FastAPI](https://fastapi.tiangolo.com), SQLAlchemy 2, Alembic, [python-chess](https://github.com/niklasf/python-chess), [FSRS-5](https://github.com/open-spaced-repetition/py-fsrs)
- **Frontend**: [Preact](https://preactjs.com) via [esm.sh](https://esm.sh) importmap (no build step), [chessground](https://github.com/lichess-org/chessground), [chess.js](https://github.com/jhlywa/chess.js)
- **Storage**: SQLite (desktop bundle, single file in `~/.local/share/MrBlunder/`) or Postgres + Redis (Docker)
- **Engines**: Stockfish, Komodo, Lc0, Maia — all installable via the in-app Engines tab
- **LLM**: Anthropic / Gemini / OpenAI / Ollama via thin httpx clients (no SDK deps)
- **CI**: GitHub Actions builds desktop bundles for Linux / macOS / Windows on every `v*` tag

---

## Roadmap

Landed in v1.0 (see [CHANGELOG via git tags](https://github.com/DaenAIHax/mrblunder/tags) for the per-patch story):

- Preact shell with 12 native views, multi-tab persistence, deep-link routing
- In-app engine catalog: Stockfish 18 / Komodo 14.1 / Lc0 0.32.1 / Maia weights
- Multi-engine compare stack in Review **and** Explore (live SSE)
- Repertoire trainer with FSRS-5, folders, tree-shaped variations, PGN round-trip
- Fischer-increment time controls + chess.com-style player strips
- Selective chess.com import (browse month → checkbox table)
- CSP + SHA-pinned engine downloads + path-traversal guard on archive extract

Next up:

- Lichess selective import UI (backend already supports `max_games / since / until`)
- Activate-button for Maia/Lc0 (resolver pattern already shipped for Stockfish + Komodo)
- Deep-linked tab title plumbing (today a deep link lands on the generic "Review" / "Play" label until the view mounts)
- Bundle DB self-migration so upgrades don't require a wipe (currently `ensure_schema` adds tables but not columns)

If you want to nudge the order, open an issue with the use case and we'll talk.

## Contributing

PRs welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for the dev-setup steps, the lightweight CLA (so the project can re-license if it ever needs to), and the conventions the codebase follows (no build step, idempotent migrations, cross-dialect SQL between SQLite and Postgres).

The easiest place to start: open the [Issues](https://github.com/DaenAIHax/mrblunder/issues) tab, find anything labelled `good first issue`, and follow the dev setup below.

---

## License

[AGPLv3](LICENSE). If you fork Mr Blunder and run it as a hosted service, you must publish your modifications. This is intentional — the goal is to keep the open ecosystem open. See `CONTRIBUTING.md` for contributor terms.

---

## Credits

- [Stockfish](https://stockfishchess.org/) — the strongest open-source engine on earth.
- [Komodo Chess](https://komodochess.com/) — released as freeware after the Dragon launch; thanks for keeping the classical Komodo line free.
- [Maia Chess](https://maiachess.com) — human-style neural networks by Cornell + Toronto.
- [Lc0 / Leela Chess Zero](https://lczero.org/) — the engine Maia is built on.
- [Lichess](https://lichess.org) — for the puzzle DB ingest, the openings TSV, and as a constant source of UX inspiration.
- [Chess.com Game Review](https://chess.com) — the closed competitor whose existence motivated this project.

Built by Daniele, in the open, because chess training tools shouldn't require a subscription.
