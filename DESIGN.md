# Personal Chess Studio — Design Document

**Project codename:** TBD (chosen name: `mrblunder`, display "Mr Blunder")
**Author:** Daniele
**Status:** Initial design, pre-implementation
**Target:** Local-first personal chess training environment with engine play, LLM coaching, and longitudinal player profiling.

---

## 1. Vision

A fully offline chess studio for a single user that combines:

- Multi-engine play (Stockfish at variable strength, Maia for human-like sparring, optionally Leela)
- Optional in-game coaching with three escalating modes (silent, reactive, socratic)
- Deep post-game analysis with LLM-generated explanations grounded in engine output
- Longitudinal player profiling that feeds back into coaching personalization
- Targeted training generation from the user's own mistake patterns and from a master games reference database

Explicit non-goals: no multiplayer, no rated play, no cloud sync, no mobile-first UX, no monetization.

---

## 2. Architectural Overview

```
┌─────────────────────────────────────────────────────┐
│  UI Layer (FastAPI + chessground in browser)        │
└─────────────────────────────────────────────────────┘
                        ↕
┌─────────────────────────────────────────────────────┐
│  Game Orchestrator (session state, event routing)   │
└─────────────────────────────────────────────────────┘
        ↕              ↕              ↕
┌──────────────┐ ┌──────────────┐ ┌──────────────┐
│ Engine Pool  │ │ Coach Layer  │ │ Training     │
│ (UCI)        │ │ (LLM)        │ │ Generator    │
└──────────────┘ └──────────────┘ └──────────────┘
        ↕              ↕              ↕
┌─────────────────────────────────────────────────────┐
│  Data Layer (Postgres + pgvector + Redis)           │
└─────────────────────────────────────────────────────┘
                        ↕
┌─────────────────────────────────────────────────────┐
│  Reference Data (Lichess opening DB, master games)  │
└─────────────────────────────────────────────────────┘
```

All components run on a single host. No external network calls at runtime (only during initial dataset ingestion).

---

## 3. Component Specifications

### 3.1 Engine Pool

A registry of UCI-compatible engines, swappable at runtime via UI selection.

**Initial roster:**
- Stockfish 17 (system binary or bundled)
- Maia-1100, Maia-1500, Maia-1900 (Lc0 binary + Maia weight files)
- Leela Chess Zero (optional, defer to v1.1)

**Interface:** Single `Engine` abstract class wrapping `python-chess`'s UCI protocol. Methods: `analyze(position, depth, multipv)`, `play(position, time_control)`, `set_skill_level(n)`.

**Engine roles:**
- *Opponent engine*: selected by user for active play
- *Analysis engine*: always Stockfish at full strength, runs in background for ground-truth evaluation regardless of opponent

The two roles can run as separate processes simultaneously.

### 3.2 Coach Layer

LLM-based natural language explanation system. Never produces chess analysis from its own knowledge — always grounded in Stockfish output passed as context.

**LLM backend:** Ollama as gateway, default model Qwen 2.5 14B (fits in 16GB VRAM; 32B variant for users with 24GB+).

**Three operational modes:**

1. **Silent**: no coach output. Analysis still runs in background and is logged, but nothing surfaces to the user during play.
2. **Reactive**: after each user move, if centipawn loss exceeds a threshold (default 100cp), surface a "Want a hint?" prompt. User opts in to see the explanation.
3. **Socratic**: before user's move, in positions matching patterns from the user's historical weakness profile, surface an idea-level nudge ("Watch your dark squares here") without revealing the move.

**Prompt template structure** (all modes):
```
SYSTEM: [coach persona, language, style preferences]
CONTEXT:
  - Current FEN
  - Move history (last N moves in SAN)
  - Stockfish analysis (best move, eval, top-3 PVs at depth D)
  - User's last move and its centipawn loss
  - User profile summary (relevant excerpts)
TASK: [mode-specific instruction]
```

The system prompt is fully user-configurable (language, tone, focus areas).

### 3.3 Training Generator

Produces drill sessions from two sources:

**A. From user's own games:**
- Identifies positions where user's centipawn loss exceeded threshold
- Clusters by ECO code, pawn structure, game phase, tactical motif
- Generates puzzle sets: "Solve 10 positions from your last 30 losses in the French Defense"

**B. From master reference database:**
- Filtered by user's repertoire (only openings the user actually plays)
- Identifies critical positions where master moves diverge from typical sub-master moves
- Generates puzzle sets: "How would a master continue here?"

Each puzzle is followed by an LLM-generated explanation comparing the user's solution to the correct move, contextualized with their historical patterns.

### 3.4 Data Layer

Postgres as primary store. Redis for ephemeral session state (active games, real-time engine streams).

**Schema (initial draft, see Section 5 for detail):**
- `games` — full PGN, metadata, result, time control, opponent type
- `positions` — every position from every game, with FEN, move number, side to move
- `evaluations` — Stockfish output per position (eval, best move, multipv lines, depth)
- `move_features` — derived per-move attributes (centipawn loss, motif tags, phase)
- `player_profile_aggregates` — materialized view, refreshed nightly
- `openings_reference` — master games indexed by ECO and FEN
- `training_sessions` — puzzle sets, attempts, results

`pgvector` extension used for similarity search on position embeddings (deferred to v1.1).

---

## 4. Data Flows

### 4.1 Live Game Flow

```
User clicks "New Game" → selects engine, color, time control, coach mode
  ↓
Orchestrator creates session in Redis, instantiates two engine processes
  (opponent + background analyzer)
  ↓
Loop until game ends:
  ↓
  User makes move
  ↓
  Position persisted to Postgres
  Background Stockfish starts analysis at depth D
  ↓
  If coach mode == reactive and CP loss > threshold:
    Coach Layer assembles prompt → LLM → surface optional hint
  ↓
  Opponent engine plays its move
  ↓
  If coach mode == socratic and position matches profile pattern:
    Coach Layer surfaces idea-level nudge before user's next move
  ↓
Game ends → trigger post-game analysis pipeline
```

### 4.2 Post-Game Analysis Flow

```
Game ends
  ↓
Re-analyze every position at higher depth (depth 25, multipv 3)
  ↓
Compute per-move features: CP loss, motif tags (pin, fork, hanging piece...),
  phase classification, time spent
  ↓
Update player_profile_aggregates (incremental)
  ↓
LLM generates narrative review:
  - High-level summary of the game
  - Key turning points
  - Mistakes contextualized against user's historical patterns
  - Suggested study focus
  ↓
Review persisted, displayed to user
```

### 4.3 Training Session Flow

```
User selects training type (e.g., "openings I lose with most")
  ↓
Training Generator queries Postgres for matching positions
  ↓
Constructs puzzle sequence (typically 5-15 positions)
  ↓
For each puzzle:
  User attempts solution
  System checks against engine's best move (with tolerance for equally good moves)
  LLM explains why the correct move is correct, referencing user's pattern
  ↓
Session results logged to training_sessions
```

---

## 5. Database Schema (Initial Draft)

This is the substrate everything else depends on. Designed for extensibility; expect refinement during implementation.

```sql
-- Core entities

CREATE TABLE games (
    id UUID PRIMARY KEY,
    played_at TIMESTAMPTZ NOT NULL,
    user_color CHAR(1) NOT NULL,  -- 'w' or 'b'
    opponent_type TEXT NOT NULL,   -- 'stockfish', 'maia-1500', 'human-import', etc.
    opponent_strength INT,          -- skill level or ELO
    time_control TEXT,              -- e.g., '10+5'
    eco_code CHAR(3),
    opening_name TEXT,
    result CHAR(3) NOT NULL,        -- '1-0', '0-1', '1/2'
    termination TEXT,               -- 'checkmate', 'resignation', 'time', etc.
    pgn TEXT NOT NULL,
    source TEXT NOT NULL,           -- 'in-app', 'lichess-import', 'chesscom-import'
    metadata JSONB
);

CREATE INDEX idx_games_played_at ON games(played_at DESC);
CREATE INDEX idx_games_eco ON games(eco_code);
CREATE INDEX idx_games_opponent ON games(opponent_type, opponent_strength);

CREATE TABLE positions (
    id BIGSERIAL PRIMARY KEY,
    game_id UUID NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    move_number INT NOT NULL,
    side_to_move CHAR(1) NOT NULL,
    fen TEXT NOT NULL,
    move_san TEXT,                  -- the move played from this position
    move_uci TEXT,
    UNIQUE(game_id, move_number, side_to_move)
);

CREATE INDEX idx_positions_game ON positions(game_id);
CREATE INDEX idx_positions_fen ON positions USING hash(fen);

CREATE TABLE evaluations (
    position_id BIGINT PRIMARY KEY REFERENCES positions(id) ON DELETE CASCADE,
    depth INT NOT NULL,
    eval_cp INT,                    -- centipawns; NULL if mate score
    eval_mate INT,                  -- mate in N; NULL if cp eval
    best_move_uci TEXT NOT NULL,
    multipv JSONB,                  -- [{move, eval, pv}, ...]
    engine TEXT NOT NULL,
    analyzed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE move_features (
    position_id BIGINT PRIMARY KEY REFERENCES positions(id) ON DELETE CASCADE,
    centipawn_loss INT,             -- vs best move at same depth
    classification TEXT,             -- 'best', 'good', 'inaccuracy', 'mistake', 'blunder'
    phase TEXT NOT NULL,             -- 'opening', 'middlegame', 'endgame'
    motifs TEXT[],                  -- ['pin', 'fork', 'hanging_piece', ...]
    pawn_structure TEXT,            -- e.g., 'isolated_d_pawn', 'iqp', 'caro_formation'
    material_balance INT,
    time_spent_ms INT
);

CREATE INDEX idx_move_features_classification ON move_features(classification);
CREATE INDEX idx_move_features_motifs ON move_features USING gin(motifs);

-- Reference data

CREATE TABLE openings_reference (
    id BIGSERIAL PRIMARY KEY,
    eco_code CHAR(3) NOT NULL,
    name TEXT NOT NULL,
    fen TEXT NOT NULL,
    pgn_continuation TEXT,
    source_game_url TEXT,
    white_elo INT,
    black_elo INT,
    result CHAR(3)
);

CREATE INDEX idx_openings_eco ON openings_reference(eco_code);
CREATE INDEX idx_openings_fen ON openings_reference USING hash(fen);

-- Profile aggregates (materialized, refreshed nightly)

CREATE MATERIALIZED VIEW player_profile_by_opening AS
SELECT
    eco_code,
    opening_name,
    user_color,
    COUNT(*) AS games_played,
    SUM(CASE WHEN (result = '1-0' AND user_color = 'w')
              OR (result = '0-1' AND user_color = 'b') THEN 1 ELSE 0 END) AS wins,
    AVG(avg_cp_loss) AS mean_accuracy_cp_loss
FROM games g
JOIN (
    SELECT p.game_id, AVG(mf.centipawn_loss) AS avg_cp_loss
    FROM positions p
    JOIN move_features mf ON mf.position_id = p.id
    WHERE p.side_to_move = (SELECT user_color FROM games WHERE id = p.game_id)
    GROUP BY p.game_id
) acc ON acc.game_id = g.id
GROUP BY eco_code, opening_name, user_color;

-- Similar views for: by_phase, by_time_remaining, by_motif, by_opponent_strength

-- Training

CREATE TABLE training_sessions (
    id UUID PRIMARY KEY,
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    session_type TEXT NOT NULL,      -- 'opening_drill', 'tactic_drill', 'mistake_review'
    parameters JSONB,                -- filters used
    completed BOOLEAN DEFAULT FALSE
);

CREATE TABLE training_attempts (
    id BIGSERIAL PRIMARY KEY,
    session_id UUID NOT NULL REFERENCES training_sessions(id) ON DELETE CASCADE,
    position_id BIGINT NOT NULL REFERENCES positions(id),
    user_move_uci TEXT NOT NULL,
    correct_move_uci TEXT NOT NULL,
    is_correct BOOLEAN NOT NULL,
    time_spent_ms INT,
    attempted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
```

---

## 6. Technology Stack

| Layer | Choice | Rationale |
|-------|--------|-----------|
| Language | Python 3.11 | Familiar, mature chess + ML ecosystem |
| Web framework | FastAPI | Async, familiar, good for SSE streaming |
| Chess primitives | python-chess | De facto standard, handles UCI, PGN, FEN |
| Engines | Stockfish 17, Maia (via Lc0) | Best-in-class + best human-like sparring |
| LLM runtime | Ollama | Simplest local LLM gateway |
| LLM model | Qwen 2.5 14B (default) | Good chess discourse, fits 16GB VRAM |
| Database | PostgreSQL 16 | Familiar, JSONB, materialized views |
| Vector ext | pgvector | For position similarity (v1.1) |
| Cache/queue | Redis | Session state, job queue |
| Frontend board | chessground (Lichess) | Best-in-class chess board library |
| Frontend framework | Vanilla JS + HTMX, or React | TBD based on complexity tolerance |
| Packaging | Docker Compose for dev, optional Tauri for desktop bundle | |

---

## 7. Implementation Phases

Estimates assume directed work via Claude Code, not from-scratch hand-coding.

### Phase 1 — MVP (target: 1-2 weeks)
- Schema migration + base CRUD
- Stockfish integration (play + analyze)
- Minimal web UI: board, move input, game persistence
- Post-game analysis (Stockfish-only, no LLM yet)
- Manual PGN import

**Exit criterion:** Can play a game vs Stockfish in browser, game saved with full per-move evaluations.

### Phase 2 — LLM Coach (target: +1 week)
- Ollama integration
- Coach Layer with three modes
- Prompt templates and persona configuration
- Post-game narrative review

**Exit criterion:** After a game, get a coherent LLM-generated review grounded in Stockfish data.

### Phase 3 — Profiling (target: +1 week)
- Materialized views and aggregate computation
- Profile dashboard UI
- Profile context injection into Coach Layer prompts
- Lichess/Chess.com bulk import via API

**Exit criterion:** Dashboard shows accuracy by opening, phase, opponent strength. Coach references profile in commentary.

### Phase 4 — Training Generator (target: +1 week)
- Mistake clustering and puzzle extraction from user games
- Training session UI
- Session result tracking and feedback

**Exit criterion:** Can run "drill my recent mistakes in the French Defense" session end-to-end.

### Phase 5 — Engine Zoo (target: +3-5 days)
- Maia integration (Lc0 binary + weight files)
- Engine selector UI
- Per-engine play history tracking

**Exit criterion:** Can choose between Stockfish (skill 0-20) and Maia (1100/1500/1900) for opponent.

### Phase 6 — Reference Data + Master Drills (target: +1 week)
- Lichess opening DB ingestion
- Lichess Elite games ingestion
- Master-divergence puzzle generation

**Exit criterion:** Can run "how would a master play here" drills based on user's actual repertoire.

### Phase 7 — Polish (target: +1-2 weeks)
- Socratic mode with pattern matching against profile
- UI refinement
- Optional Tauri packaging
- Configuration UI for coach personas, language, engine defaults

**Total realistic estimate: 6-9 weeks of focused work.**

---

## 8. Key Design Decisions and Open Questions

### Decided

- **All engines speak UCI**: trivializes engine swapping, no per-engine adapter code
- **Coach is always grounded**: LLM never analyzes from its own knowledge, always receives Stockfish context
- **Single-user assumption**: no auth layer, no multi-tenancy. If multi-user is ever needed, retrofit is significant but not architectural rewrite
- **Postgres for everything**: no separate analytics store. Materialized views handle aggregation
- **Local-first absolute**: no telemetry, no remote calls at runtime

### Open

- **Frontend framework**: vanilla JS + HTMX is simpler and lighter; React is more capable for the training UI. Defer decision until Phase 1 UI prototyping.
- **Embedding model for position similarity**: deferred to v1.1, but worth considering whether to embed FENs directly (simple but lossy) or derive structural features first (richer but more code)
- **LLM model choice**: Qwen 2.5 14B is the default but the user should benchmark 32B and Llama 3.3 70B (if hardware allows) for explanation quality
- **Storage growth**: full per-position multipv evaluation at depth 25 is non-trivial. After 1000 games (~80k positions), expect ~500MB-1GB just for evaluations. Acceptable, but worth monitoring.
- **Time control during in-game LLM coaching**: LLM inference takes 1-5 seconds for a paragraph. In bullet/blitz this is incompatible with reactive mode. Reactive mode should auto-disable below a time control threshold.

---

## 9. Risk Register

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|------------|
| LLM produces chess hallucinations despite grounding | Medium | High | Strict prompt structure, post-generation validation against Stockfish output, refuse to surface if validation fails |
| Maia setup complexity (Lc0 + weights) deters users | Medium | Low | Document carefully; Stockfish-only is fully functional fallback |
| Postgres schema needs significant refactoring after Phase 3 | Medium | Medium | Use Alembic from day one; design schema with extensibility in mind |
| Storage explosion from per-position multipv at high depth | Low | Medium | Monitor; truncate older evaluations or store only top-3 PV moves |
| LLM model too slow for reactive mode on user hardware | Medium | Low | Make model swappable; suggest smaller model for low-spec hosts |
| Master DB ingestion is multi-day operation | High | Low | One-time cost, document expectation, allow partial ingestion |

---

## 10. Out of Scope (v1)

- Multiplayer / online play
- Mobile app
- Cloud sync between devices
- Authentication and multi-user support
- Rated play / ELO tracking against a global pool
- Voice interface
- Video lesson integration
- Chess variants (Chess960, Atomic, etc.)
- Custom engine fine-tuning

---

## 11. Repository Structure (Proposed)

```
mrblunder/
├── DESIGN.md                  # this document
├── README.md
├── docker-compose.yml
├── pyproject.toml
├── alembic/                   # DB migrations
├── src/
│   ├── mrblunder/
│   │   ├── api/              # FastAPI routes
│   │   ├── engines/          # UCI wrappers, engine pool
│   │   ├── coach/            # LLM prompt templates, coach modes
│   │   ├── analysis/         # Move feature extraction, motif detection
│   │   ├── training/         # Puzzle generation
│   │   ├── profile/          # Aggregate computation
│   │   ├── ingest/           # PGN import, master DB ingestion
│   │   ├── db/               # SQLAlchemy models, repository layer
│   │   └── orchestrator/     # Game session state machine
├── frontend/
│   ├── static/
│   └── templates/
├── tests/
├── scripts/
│   ├── ingest_lichess_openings.py
│   ├── ingest_master_games.py
│   └── refresh_profile_views.py
└── data/
    ├── engines/              # Stockfish, Lc0 binaries
    └── weights/              # Maia weights
```

---

## 12. Success Criteria

The project is successful (for its single user) when:

1. The user prefers playing in Mr Blunder over Chess.com for casual training
2. The post-game review surfaces at least one insight per game that the user finds non-obvious
3. The longitudinal profile correctly identifies at least three distinct weakness patterns the user recognizes as real
4. Targeted training sessions feel meaningfully different from generic puzzle drills
5. Total time from "I have a 30-minute break" to "I'm playing a game" is under 10 seconds

These are subjective metrics, appropriate for a single-user personal tool.
