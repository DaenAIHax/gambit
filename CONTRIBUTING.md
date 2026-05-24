# Contributing to Mr Blunder

Thanks for considering a contribution. A few practical notes before you
open a PR.

## License + relicensing (please read)

Mr Blunder is licensed under [AGPLv3](LICENSE). By submitting a contribution
(pull request, patch, or any code/text in this repository) you agree
that:

1. Your contribution is licensed under AGPLv3, same as the rest of the
   project.
2. You grant Daniele (the project maintainer) the right to **relicense
   your contribution** under any other open source or commercial
   license in the future, without having to re-contact you.

This is a lightweight Contributor License Agreement. It exists so the
project can evolve — for example, to dual-license under a commercial
license alongside AGPLv3 — without needing signed consent from every
past contributor. If you're not comfortable with this clause, please
don't open a PR.

(Mechanically, this is enforced via [CLA Assistant](https://cla-assistant.io)
on the GitHub repo when public; you'll be asked to click "I agree" on
your first PR.)

## How to develop

The current dev setup uses [Nix](https://nixos.org) — it installs
Postgres, Redis, Stockfish, lc0, Maia/Leela weights and the Python
runtime as a self-contained environment.

```bash
nix develop                  # enter the dev shell
.venv/bin/uvicorn mrblunder.main:app --reload --app-dir src --host 127.0.0.1 --port 8000
```

If you don't have Nix and just want to try Mr Blunder, use the
[Docker quick-start](README.md#quick-start-docker) — it doesn't need
this setup.

For non-Nix dev (pip/uv):

```bash
uv sync                      # or: pip install -e .
# you'll need postgres, redis, stockfish installed yourself
export DATABASE_URL=postgresql://...
alembic upgrade head
uvicorn mrblunder.main:app --reload --app-dir src
```

## What's worth working on

- **Bug reports** — open an issue with steps to reproduce. Screenshots help.
- **Engine pack improvements** — the Maia/Leela install path (see
  `scripts/install-engines.sh` once it exists) is the next big DX gap.
- **Translations** — UI is mostly Italian today; English is the obvious
  next pass. Strings live in the HTML files under `frontend/`.
- **Coach quality** — the LLM coach pipeline (`src/mrblunder/coach/`) is
  where the real differentiation lives. Few-shot examples, better
  validators, new motif detectors all welcome.

## Code style

- Python: follow the existing `ruff` config (`ruff check src tests`).
- Frontend: vanilla JS, no framework. Don't add a build step.
- New files: keep comments terse; only add ones that explain *why*,
  not *what*.
- Commits: imperative subject line, scope prefix when useful
  (`feat(coach): …`, `fix(review): …`).

## Tests

```bash
pytest                       # unit tests
```

If your change touches engine behavior, the test (`tests/test_*.py`)
should be runnable without an actual engine binary — use the mock
fixtures in `tests/conftest.py`.

## PR checklist

- [ ] Tests pass (`pytest`)
- [ ] No new top-level dependencies without prior discussion
- [ ] If you added a user-visible feature, the README is updated
- [ ] You agree to the CLA above
