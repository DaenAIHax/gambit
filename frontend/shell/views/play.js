// Play view — migrated to Preact for the new shell.
//
// Mirrors the CORE of the legacy /play page (frontend/app.js + index.html):
//   - Pre-game: pick engine (Stockfish / Maia / Leela), color, strength → POST /api/games.
//   - In-game: interactive board (drag-to-move), live engine, eval bar,
//     hint button (3-state: idle → piece highlight → arrow → off),
//     move list, game-over banner with result + termination.
//   - End game: local reset back to the setup panel (matches legacy
//     btn-end-game behaviour — there's no backend resign endpoint).
//
// Server is the source of truth: every GameStateResponse carries fen,
// legal_moves_uci, user_to_move, is_game_over, current_eval_cp/mate,
// last_user_move, last_engine_move. The engine reply is included in the
// POST /move response — no polling needed.
//
// EXPLICITLY OUT OF SCOPE (matches the migration brief):
//   - Analyze position during play (LLM, /coach/analyze-position).
//   - LLM-driven coach hint (kept the deterministic /hint engine call).
//   - Per-position advanced eval panels (eval bar is enough for now).
//   - Engine-gating UI (Maia/Leela "not installed" hint) — surfaced via
//     a single fetch on mount + disabled radios; no install docs link.
//
// Promotion: same window.prompt fallback as legacy and puzzles.js. A real
// picker can come later.

import { h, Fragment } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { Chess } from "chess.js";

import { InteractiveBoard } from "../components/board.js";
import { openReviewTab } from "../app.js";


// ---------------------------------------------------------------------------
// Constants — mirror frontend/start-game-dialog.js + app.js sidebar.
// ---------------------------------------------------------------------------

const MAIA_RATINGS = [1100, 1200, 1300, 1400, 1500, 1600, 1700, 1800, 1900];
const LEELA_TIERS = [
    { value: "small", label: "Small (CPU-friendly)" },
    { value: "medium", label: "Medium" },
    { value: "big", label: "Big · BT4 (slow on CPU)" },
];
const LEELA_MOVE_TIMES = [
    { value: 0.5, label: "0.5s" },
    { value: 1, label: "1s" },
    { value: 2, label: "2s" },
    { value: 5, label: "5s" },
    { value: 10, label: "10s" },
];
// Curated Stockfish ladder. "" = full strength (no UCI_Elo cap).
const STOCKFISH_LEVELS = [
    { value: "", label: "Full strength (no cap)" },
    { value: "1320", label: "1320 — weakest" },
    { value: "1500", label: "1500" },
    { value: "1800", label: "1800" },
    { value: "2100", label: "2100" },
    { value: "2400", label: "2400" },
    { value: "2700", label: "2700" },
    { value: "3000", label: "3000" },
];

// Termination labels — copied verbatim from legacy app.js so the banner reads
// the same.
const TERMINATION_LABEL = {
    checkmate: "by checkmate",
    stalemate: "by stalemate",
    insufficient_material: "by insufficient material",
    fifty_moves: "by the 50-move rule",
    threefold_repetition: "by threefold repetition",
    fivefold_repetition: "by fivefold repetition",
    seventyfive_moves: "by the 75-move rule",
    variant_win: "variant win",
    variant_loss: "variant loss",
    variant_draw: "variant draw",
};

// localStorage keys — same prefixes as legacy so settings carry over.
const LS = {
    engine: "mrblunder.engine",
    maia: "mrblunder.maia_rating",
    leelaTier: "mrblunder.leela_tier",
    leelaTime: "mrblunder.leela_move_time",
    stockfish: "mrblunder.strength",
    stockfishFull: "mrblunder.strength_full",
    // Pins the specific Stockfish binary chosen in the opponent dropdown
    // (e.g. "stockfish-system", "stockfish-18-linux-bmi2"). Sent to the
    // backend so the picked binary actually runs the game, independent
    // of which one is globally activated.
    stockfishId: "mrblunder.stockfish_id",
    // Same role for Komodo. No "system" sentinel — Komodo is opt-in
    // (never on PATH by default), so the id is always a catalog id.
    komodoId: "mrblunder.komodo_id",
    // Which color the user wants to play this session. Picked in the
    // setup form before clicking Play — was previously fired on the
    // color click, which made it impossible to fix the rest of the
    // setup AFTER picking side.
    side: "mrblunder.play_side",
};


// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function squaresFromUci(uci) {
    if (!uci || uci.length < 4) return null;
    return [uci.slice(0, 2), uci.slice(2, 4)];
}

function lastMoveFromState(s) {
    if (!s) return null;
    const m = s.last_engine_move || s.last_user_move;
    return m ? squaresFromUci(m) : null;
}

function turnColorFromFen(fen) {
    return (fen || "").split(" ")[1] === "b" ? "black" : "white";
}

function colorWord(c) {
    return c === "w" ? "white" : "black";
}

function classifyResultForUser(result, userColor) {
    if (result === "1/2" || result === "1/2-1/2") return "draw";
    if (result === "1-0") return userColor === "w" ? "win" : "loss";
    if (result === "0-1") return userColor === "b" ? "win" : "loss";
    return "draw";
}

function fmtEvalLabel(s) {
    if (!s) return { pct: 50, label: "—" };
    if (s.current_eval_mate != null) {
        const m = s.current_eval_mate;
        return {
            pct: m > 0 ? 100 : 0,
            label: (m > 0 ? "+" : "-") + "M" + Math.abs(m),
        };
    }
    if (s.current_eval_cp != null) {
        const cp = Math.max(-1000, Math.min(1000, s.current_eval_cp));
        const t = Math.tanh(cp / 400);
        const pct = 50 + 50 * t;
        const v = s.current_eval_cp / 100;
        return { pct, label: (v >= 0 ? "+" : "") + v.toFixed(2) };
    }
    return { pct: 50, label: "—" };
}

// Server only returns the flat history once after the game ends (or via
// /moves), but we want a live move list as the user plays. Derive it from
// the PGN that the server keeps fresh on every state response.
function parseMovesFromPgn(pgn) {
    if (!pgn) return [];
    // Strip tag pairs and result.
    let body = pgn.replace(/\[[^\]]*\]\s*/g, "")
        .replace(/\{[^}]*\}/g, "")
        .replace(/\b(1-0|0-1|1\/2-1\/2|\*)\s*$/, "")
        .trim();
    if (!body) return [];
    // Tokens: "1." "e4" "e5" "2." "Nf3" ...
    const tokens = body.split(/\s+/).filter(Boolean);
    const sanList = [];
    for (const t of tokens) {
        if (/^\d+\.+$/.test(t)) continue;          // move number marker
        if (/^\$\d+$/.test(t)) continue;            // NAGs
        sanList.push(t);
    }
    // Group into full moves: [[white, black?], ...]
    const moves = [];
    for (let i = 0; i < sanList.length; i += 2) {
        moves.push({
            n: Math.floor(i / 2) + 1,
            white: sanList[i] || "",
            black: sanList[i + 1] || "",
        });
    }
    return moves;
}


// ---------------------------------------------------------------------------
// Setup form persistence — pulled from localStorage so the panel mirrors
// the legacy sidebar's stickiness.
// ---------------------------------------------------------------------------

// Time presets exposed in the New game form. value === "untimed" → no clock.
// Otherwise value is "initial_seconds,increment_seconds" (matches the legacy
// start-game-dialog encoding so the two stay in step).
const TIME_PRESETS = [
    { value: "untimed",   label: "Untimed" },
    { value: "60,0",      label: "1+0 Bullet" },
    { value: "120,1",     label: "2+1 Bullet" },
    { value: "180,0",     label: "3+0 Blitz" },
    { value: "180,2",     label: "3+2 Blitz" },
    { value: "300,0",     label: "5+0 Blitz" },
    { value: "300,3",     label: "5+3 Blitz" },
    { value: "600,0",     label: "10+0 Rapid" },
    { value: "600,5",     label: "10+5 Rapid" },
    { value: "900,10",    label: "15+10 Rapid" },
    { value: "1800,0",    label: "30+0 Classical" },
    { value: "1800,20",   label: "30+20 Classical" },
    { value: "custom",    label: "Custom…" },
];
const LS_TIME = "mrblunder.play.timePreset";
const LS_TIME_CUSTOM = "mrblunder.play.timeCustom";  // "initial,increment"

function loadInitialSetup() {
    const engine = localStorage.getItem(LS.engine) || "stockfish";
    const maia = parseInt(localStorage.getItem(LS.maia) || "1500", 10);
    const leelaTier = localStorage.getItem(LS.leelaTier) || "medium";
    const leelaTime = parseFloat(localStorage.getItem(LS.leelaTime) || "1");
    const stockfish = localStorage.getItem(LS.stockfish) || "1500";
    const stockfishFull = localStorage.getItem(LS.stockfishFull) === "1";
    const stockfishId = localStorage.getItem(LS.stockfishId) || "stockfish-system";
    const komodoId = localStorage.getItem(LS.komodoId) || "";
    const side = localStorage.getItem(LS.side) || "w";
    const timePreset = localStorage.getItem(LS_TIME) || "180,2";
    const timeCustom = localStorage.getItem(LS_TIME_CUSTOM) || "300,3";
    return {
        engine: ["stockfish", "maia", "leela", "komodo"].includes(engine) ? engine : "stockfish",
        maia: MAIA_RATINGS.includes(maia) ? maia : 1500,
        leelaTier: LEELA_TIERS.some((t) => t.value === leelaTier) ? leelaTier : "medium",
        leelaTime: LEELA_MOVE_TIMES.some((t) => t.value === leelaTime) ? leelaTime : 1,
        stockfish: stockfishFull ? "" : stockfish,
        stockfishId,
        komodoId,
        side: ["w", "b", "random"].includes(side) ? side : "w",
        timePreset: TIME_PRESETS.some((p) => p.value === timePreset) ? timePreset : "180,2",
        timeCustom,
    };
}

function persistSetup(s) {
    localStorage.setItem(LS.engine, s.engine);
    localStorage.setItem(LS.maia, String(s.maia));
    localStorage.setItem(LS.leelaTier, s.leelaTier);
    localStorage.setItem(LS.leelaTime, String(s.leelaTime));
    if (s.stockfish === "") {
        localStorage.setItem(LS.stockfishFull, "1");
    } else {
        localStorage.setItem(LS.stockfishFull, "0");
        localStorage.setItem(LS.stockfish, s.stockfish);
    }
    if (s.stockfishId) localStorage.setItem(LS.stockfishId, s.stockfishId);
    if (s.komodoId) localStorage.setItem(LS.komodoId, s.komodoId);
    if (s.side) localStorage.setItem(LS.side, s.side);
    if (s.timePreset) localStorage.setItem(LS_TIME, s.timePreset);
    if (s.timeCustom) localStorage.setItem(LS_TIME_CUSTOM, s.timeCustom);
}

// Parse a "initial,increment" string from the setup state into the
// backend's payload shape, or return nothing when untimed/malformed.
function timeFieldsFor(setup) {
    const v = setup.timePreset === "custom"
        ? setup.timeCustom
        : setup.timePreset;
    if (!v || v === "untimed") return {};
    const [initStr, incStr] = v.split(",");
    const init = parseInt(initStr, 10);
    const inc = parseInt(incStr, 10);
    if (!Number.isFinite(init) || init <= 0) return {};
    return {
        time_initial_seconds: init,
        time_increment_seconds: Number.isFinite(inc) && inc >= 0 ? inc : 0,
    };
}

// Player-tag helpers. The opponent's display is derived from the game
// row's `opponent_type` / `opponent_strength` (set at game creation),
// so the same call site works for live and resumed games.
function engineGlyph(opponentType) {
    if (!opponentType) return "🤖";
    if (opponentType.startsWith("maia"))   return "🧠";
    if (opponentType.startsWith("leela"))  return "🌱";
    if (opponentType === "komodo")         return "🐉";
    if (opponentType === "stockfish")      return "🐟";
    return "🤖";
}

function engineLabel(opponentType, strength) {
    if (!opponentType) return "Engine";
    if (opponentType.startsWith("maia-")) {
        return `Maia ${strength || opponentType.slice(5)}`;
    }
    if (opponentType.startsWith("leela-")) {
        return `Leela (${opponentType.slice(6)})`;
    }
    if (opponentType === "komodo") {
        return strength ? `Komodo · ${strength}` : "Komodo";
    }
    if (opponentType === "stockfish") {
        return strength ? `Stockfish · ${strength}` : "Stockfish";
    }
    // Fallback for older imports: opponent_type may be e.g. "pgn:Magnus"
    return opponentType;
}

function buildNewGameBody(setup, userColor) {
    const body = {
        user_color: userColor,
        coach_mode: "silent",
    };
    if (setup.engine === "maia") {
        body.opponent_engine = "maia";
        body.opponent_strength = setup.maia;
    } else if (setup.engine === "leela") {
        body.opponent_engine = "leela";
        body.opponent_tier = setup.leelaTier;
        body.leela_move_time_s = setup.leelaTime;
    } else if (setup.engine === "komodo") {
        body.opponent_engine = "komodo";
        // Komodo accepts UCI_Elo with the same range knob Stockfish does,
        // so we share the strength slider. Empty string = full strength.
        body.opponent_strength = setup.stockfish === ""
            ? null
            : parseInt(setup.stockfish, 10);
        if (setup.komodoId) body.opponent_engine_id = setup.komodoId;
    } else {
        body.opponent_engine = "stockfish";
        body.opponent_strength = setup.stockfish === ""
            ? null
            : parseInt(setup.stockfish, 10);
        // Pin the specific binary chosen in the opponent dropdown — the
        // backend resolves this to a path independently of the globally-
        // activated engine, so picking "Stockfish (system)" while a
        // downloaded engine is active still routes to the system one.
        if (setup.stockfishId) body.opponent_engine_id = setup.stockfishId;
    }
    Object.assign(body, timeFieldsFor(setup));
    return body;
}


// ---------------------------------------------------------------------------
// Top-level view
// ---------------------------------------------------------------------------

export function PlayView({ tab }) {
    // When the tab carries a `gameId` payload (Replay-from-Review and
    // similar handoffs), the view skips setup and resumes the live
    // session directly. Mounted-once load below.
    const seededGameId = tab && tab.gameId;

    // Phase: 'setup' before a game starts (or after End game),
    // 'playing' while a game is in progress (banner still shows on
    // game-over), 'resuming' while we fetch the seeded state.
    const [phase, setPhase] = useState(seededGameId ? "resuming" : "setup");
    const [setup, setSetup] = useState(loadInitialSetup);

    // Engine availability — gates Maia/Leela radios when those engines
    // aren't installed.
    const [enginesStatus, setEnginesStatus] = useState(null);

    // Playable opponents (Stockfish + downloaded engines + Maia weights).
    // Source: /api/catalog/engines/installed. Drives the unified
    // "Opponent" dropdown so the user only sees what they can actually
    // start a game against.
    const [installedEngines, setInstalledEngines] = useState(null);

    // Last GameStateResponse from the server. Source of truth for fen,
    // legal moves, eval, game-over.
    const [state, setState] = useState(null);

    // Busy flags + transient status string ("Engine thinking…", errors).
    const [busy, setBusy] = useState(false);
    const [statusText, setStatusText] = useState("");

    // Eval bar toggle. Persists in memory for the session; legacy hides it
    // by default and shows it on user request.
    const [showEvalBar, setShowEvalBar] = useState(false);

    // Premove toggle. On by default — matches lichess play. Persists
    // in localStorage so a refresh keeps the user's preference.
    const [premoveEnabled, setPremoveEnabledRaw] = useState(() => {
        try {
            const v = localStorage.getItem("mrblunder.premove");
            return v === null ? true : v === "1";
        } catch { return true; }
    });
    function setPremoveEnabled(next) {
        setPremoveEnabledRaw(next);
        try { localStorage.setItem("mrblunder.premove", next ? "1" : "0"); }
        catch { /* private mode */ }
    }

    // Bumped when we need to force-sync the chessground board even
    // though the fen hasn't changed — currently after a server-rejected
    // illegal move (e.g. user drops a knight on top of their own
    // bishop). Without this, chessground's optimistic update sticks
    // visually because useEffect[fen] doesn't fire.
    const [boardSyncEpoch, setBoardSyncEpoch] = useState(0);
    const forceBoardSync = () => setBoardSyncEpoch((v) => v + 1);

    // Hint button state machine — 3 clicks cycle through:
    //   idle  → fetch best move, paint blue ring on origin       ("Move")
    //   piece → also paint red ring on dest + blue arrow         ("Hide")
    //   arrow → clear, back to idle                              ("Hint")
    const [hint, setHint] = useState({ phase: "idle", move: null, busy: false });

    // Async lifecycle — block setState after unmount.
    const aliveRef = useRef(true);
    useEffect(() => () => { aliveRef.current = false; }, []);

    // Seeded session: when the tab arrived with a gameId (Replay from
    // Review handoff), skip the setup form, fetch the live state, and
    // mount straight into the playing phase. On failure (game deleted,
    // 404, etc.) drop back to setup with an error string instead of
    // staying on a permanent "resuming…" splash.
    useEffect(() => {
        if (!seededGameId) return;
        let cancelled = false;
        (async () => {
            try {
                const res = await fetch(`/api/games/${seededGameId}`);
                if (!res.ok) throw new Error(await res.text());
                const s = await res.json();
                if (cancelled || !aliveRef.current) return;
                setState(s);
                setPhase("playing");
                setStatusText("");
                setHint({ phase: "idle", move: null, busy: false });
            } catch (err) {
                if (cancelled || !aliveRef.current) return;
                setPhase("setup");
                setStatusText(
                    `Could not resume game: ${err.message || err}`);
            }
        })();
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [seededGameId]);

    // Engine availability check (fires once on mount).
    useEffect(() => {
        let cancelled = false;
        (async () => {
            try {
                const res = await fetch("/api/analysis/engines");
                if (!res.ok) return;
                const data = await res.json();
                if (cancelled || !aliveRef.current) return;
                setEnginesStatus(data);
                // If saved engine isn't installed, snap to stockfish.
                if ((setup.engine === "maia" && !data.maia) ||
                    (setup.engine === "leela" && !data.leela)) {
                    setSetup((s) => ({ ...s, engine: "stockfish" }));
                }
            } catch { /* ignore */ }
        })();
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Fetch the list of playable opponents (system Stockfish + everything
    // installed via the catalog). Refetched whenever the user might have
    // installed something — we re-poll when the tab gains focus.
    useEffect(() => {
        let cancelled = false;
        async function load() {
            try {
                const res = await fetch("/api/catalog/engines/installed");
                if (!res.ok) return;
                const data = await res.json();
                if (cancelled || !aliveRef.current) return;
                setInstalledEngines(data.engines || []);
            } catch { /* ignore */ }
        }
        load();
        // Refetch on focus so newly-downloaded engines appear without
        // a hard reload of the Play view.
        const onFocus = () => { if (aliveRef.current) load(); };
        window.addEventListener("focus", onFocus);
        return () => {
            cancelled = true;
            window.removeEventListener("focus", onFocus);
        };
    }, []);

    // If the user is still on the "Stockfish (built-in)" default but
    // has actually downloaded an optimized binary (bmi2/avx2/…), bump
    // them to that on first load. The built-in falls through to PATH,
    // which on dev is the nix stockfish — generic, not tuned for the
    // host CPU — and games against a depth-18 opponent ended up taking
    // 30-50s/move. Done ONCE per mount (didDefaultUpgrade) so a later
    // explicit pick of "built-in" by the user sticks.
    const didDefaultUpgrade = useRef(false);
    useEffect(() => {
        if (didDefaultUpgrade.current) return;
        if (!installedEngines || installedEngines.length === 0) return;
        if (setup.stockfishId && setup.stockfishId !== "stockfish-system") {
            didDefaultUpgrade.current = true;
            return;
        }
        const stockfishes = installedEngines.filter(
            (e) => e.kind === "stockfish" && e.source === "downloaded");
        if (!stockfishes.length) {
            didDefaultUpgrade.current = true;
            return;
        }
        const active = stockfishes.find(
            (e) => (e.name || "").includes("· active"));
        const pick = active || stockfishes[0];
        setSetup((s) => ({ ...s, stockfishId: pick.id }));
        didDefaultUpgrade.current = true;
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [installedEngines]);

    // -----------------------------------------------------------------------
    // New game
    // -----------------------------------------------------------------------

    async function newGame(userColor /* 'w' | 'b' | 'random' */) {
        if (busy) return;
        let color = userColor;
        if (color === "random") color = Math.random() < 0.5 ? "w" : "b";
        persistSetup(setup);
        setBusy(true);
        setStatusText("Starting game…");
        try {
            const res = await fetch("/api/games", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(buildNewGameBody(setup, color)),
            });
            if (!res.ok) throw new Error(await res.text());
            const s = await res.json();
            if (!aliveRef.current) return;
            setState(s);
            setPhase("playing");
            setStatusText("");
            setHint({ phase: "idle", move: null, busy: false });
        } catch (err) {
            if (!aliveRef.current) return;
            setStatusText(`Failed to start: ${err.message || err}`);
        } finally {
            if (aliveRef.current) setBusy(false);
        }
    }

    // -----------------------------------------------------------------------
    // User move
    // -----------------------------------------------------------------------

    async function onUserMove(orig, dest) {
        if (!state || busy || state.is_game_over || !state.user_to_move) return;

        // Client-side legality check using the server's legal_moves_uci.
        // chessground accepts any move (free:true) so it'll happily let
        // the user drop a queen on their own king — without this check
        // we'd send it to the server, see "illegal move: …", and the
        // user would briefly see the wrong piece on the wrong square
        // before the snap-back lands. Reject locally instead.
        const baseUci = orig + dest;
        const isLegal = state.legal_moves_uci.includes(baseUci)
            || state.legal_moves_uci.some(
                (m) => m.length === 5 && m.slice(0, 4) === baseUci
            );
        if (!isLegal) {
            // Snap the piece back without bothering the network.
            setState({ ...state });
            forceBoardSync();
            return;
        }

        // Promotion detection: same trick as legacy — check whether the
        // base UCI is illegal but UCI+q is legal in this position.
        let promo = "";
        const looksLikePromo =
            state.legal_moves_uci.includes(orig + dest + "q") &&
            !state.legal_moves_uci.includes(orig + dest);
        if (looksLikePromo) {
            const choice = (window.prompt("Promote to (q/r/b/n)?", "q") || "q").toLowerCase();
            promo = ["q", "r", "b", "n"].includes(choice) ? choice : "q";
        }
        const uci = orig + dest + promo;

        setBusy(true);
        setStatusText("Engine thinking…");
        // Clear any hint shapes — legacy auto-resets the hint on state change.
        setHint({ phase: "idle", move: null, busy: false });

        try {
            const res = await fetch(`/api/games/${state.id}/move`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ uci }),
            });
            if (!res.ok) {
                const txt = await res.text();
                if (!aliveRef.current) return;
                setStatusText(`Server rejected move: ${txt}`);
                // Force a re-sync to snap the board back. Same-fen
                // setState alone won't fire the board update effect
                // because primitive deps haven't changed; bump the
                // sync epoch to force chessground.set({fen}).
                setState({ ...state });
                forceBoardSync();
                return;
            }
            const s = await res.json();
            if (!aliveRef.current) return;
            setState(s);
            setStatusText("");
        } catch (err) {
            if (!aliveRef.current) return;
            setStatusText(`Network error: ${err.message || err}`);
            setState({ ...state });
            forceBoardSync();
        } finally {
            if (aliveRef.current) setBusy(false);
        }
    }

    // -----------------------------------------------------------------------
    // Hint button
    // -----------------------------------------------------------------------

    async function onHint() {
        if (!state || state.is_game_over || !state.user_to_move) return;

        if (hint.phase === "arrow") {
            setHint({ phase: "idle", move: null, busy: false });
            return;
        }
        if (hint.phase === "piece" && hint.move) {
            setHint({ phase: "arrow", move: hint.move, busy: false });
            return;
        }

        // Idle → fetch best move from /hint.
        setHint({ phase: "idle", move: null, busy: true });
        try {
            const res = await fetch(`/api/games/${state.id}/hint`);
            if (!res.ok) {
                if (!aliveRef.current) return;
                setHint({ phase: "idle", move: null, busy: false });
                setStatusText(`Hint failed: ${await res.text()}`);
                return;
            }
            const data = await res.json();
            if (!aliveRef.current) return;
            setHint({ phase: "piece", move: data, busy: false });
        } catch (err) {
            if (!aliveRef.current) return;
            setHint({ phase: "idle", move: null, busy: false });
            setStatusText(`Hint error: ${err.message || err}`);
        }
    }

    // -----------------------------------------------------------------------
    // End game / new game button (when game is over)
    // -----------------------------------------------------------------------

    function endGame() {
        // Legacy btn-end-game does a local-only reset back to the pre-game
        // board. No backend resign endpoint exists; the half-played game
        // simply stays "open" on the server until garbage-collected.
        setState(null);
        setStatusText("");
        setHint({ phase: "idle", move: null, busy: false });
        setPhase("setup");
    }

    // -----------------------------------------------------------------------
    // Derived board props
    // -----------------------------------------------------------------------

    // Build the shapes (auto-arrows) to overlay for the current hint phase.
    const hintShapes = (() => {
        if (!hint.move) return [];
        const { from_square, to_square } = hint.move;
        if (hint.phase === "piece") {
            return [{ orig: from_square, brush: "blue" }];
        }
        if (hint.phase === "arrow") {
            return [
                { orig: from_square, brush: "blue" },
                { orig: to_square, brush: "red" },
                { orig: from_square, dest: to_square, brush: "blue" },
            ];
        }
        return [];
    })();

    // Legal-move dests for the side that's about to move. Source: the
    // server's `legal_moves_uci` (authoritative). Wrapped in useMemo
    // keyed on the FEN so chessground only re-applies it when the
    // position actually changes; otherwise a new Map identity every
    // render would re-fire the board's set() useEffect and could
    // interrupt drag/animation. When it's the engine's turn we pass
    // an empty Map — premove logic uses its own `premoveDests`.
    const legalDestsMap = useMemo(() => {
        if (!state || state.is_game_over || !state.user_to_move) {
            return new Map();
        }
        const m = new Map();
        for (const uci of state.legal_moves_uci) {
            const from = uci.slice(0, 2);
            const to = uci.slice(2, 4);
            const arr = m.get(from) || [];
            if (!arr.includes(to)) arr.push(to);
            m.set(from, arr);
        }
        return m;
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [state ? state.fen : null]);

    // Pseudo-legal moves for the player on the current position, used to
    // restrict which premoves chessground accepts. Without this, premove
    // would allow geometrically-possible-but-blocked moves (bishop
    // through an obstacle, knight onto your own piece, etc.) and the
    // queued move would silently get rejected later when the engine's
    // reply lands and the auto-fire validation fails.
    //
    // chess.js requires it to be the side-to-move's turn, so we flip the
    // FEN's side flag to the player's color. Castling rights stay valid
    // for the player; en-passant target is cleared since flipping turn
    // makes the previous ep state meaningless.
    const premoveDestsMap = (() => {
        if (!state || state.is_game_over) return null;
        const userTurn = state.user_color;
        const parts = state.fen.split(" ");
        if (parts.length < 6) return null;
        if (parts[1] === userTurn) {
            // Already user's turn — chessground's movable.color path
            // handles legality; premove is inert.
            return null;
        }
        parts[1] = userTurn;
        parts[3] = "-";
        try {
            const c = new Chess(parts.join(" "));
            const m = new Map();
            for (const mv of c.moves({ verbose: true })) {
                const arr = m.get(mv.from) || [];
                arr.push(mv.to);
                m.set(mv.from, arr);
            }
            return m;
        } catch {
            // FEN flip didn't validate — fall back to chessground default
            // (any geometric move), better than disabling premove entirely.
            return null;
        }
    })();

    let boardFen, boardOrientation, boardMovable, boardLastMove;
    if (state) {
        boardFen = state.fen;
        boardOrientation = colorWord(state.user_color);
        boardLastMove = lastMoveFromState(state);
        // Movable stays on the user's color even while it's the engine's
        // turn — combined with premove enabled, chessground lets the
        // user queue a move that auto-fires the moment turnColor flips
        // back. Only game-over locks the board.
        boardMovable = state.is_game_over ? null : colorWord(state.user_color);
    } else {
        // Setup phase placeholder board.
        boardFen = new Chess().fen();
        boardOrientation = "white";
        boardLastMove = null;
        boardMovable = null;
    }

    const moves = state ? parseMovesFromPgn(state.pgn) : [];

    // -----------------------------------------------------------------------
    // Render
    // -----------------------------------------------------------------------

    // Seeded-game resume splash. We don't have a state or a fen to mount
    // the board with yet; rendering the full layout would flash setup +
    // empty board for one frame.
    if (phase === "resuming") {
        return h("div", { class: "play-view play-view-loading" },
            h("p", { class: "muted" }, "Loading game…"),
        );
    }

    return h("div", { class: "play-view" },
        h("div", { class: "review-layout" },
            h(LeftPane, {
                phase, state, moves, statusText,
            }),
            h(BoardPane, {
                fen: boardFen,
                orientation: boardOrientation,
                movableColor: boardMovable,
                lastMove: boardLastMove,
                onMove: onUserMove,
                premoveEnabled,
                premoveDests: premoveDestsMap,
                dests: legalDestsMap,
                syncEpoch: boardSyncEpoch,
                showEvalBar,
                evalInfo: fmtEvalLabel(state),
                gameOver: state && state.is_game_over,
                gameOverBanner: state && state.is_game_over ? {
                    outcome: classifyResultForUser(state.result, state.user_color),
                    score: state.result === "1/2" ? "½–½" : (state.result || ""),
                    term: TERMINATION_LABEL[state.termination]
                        || (state.termination || "").replace(/_/g, " "),
                    gameId: state.id,
                } : null,
                onNewGameFromBanner: endGame,
                shapes: hintShapes,
                // Clock pills. `hasClock` gates rendering so untimed
                // games keep the existing board layout. The "top clock
                // is opponent" mapping comes from rendering: top pill
                // sits above the board, which from the user's POV is
                // the other side.
                //
                // Activity tracking has to react to `busy` too because
                // between the user clicking a move and the server's
                // response landing, state.fen still shows the user's
                // turn — without overriding here the user's pill would
                // keep ticking while the engine thinks.
                hasClock: !!(state && state.time_initial_seconds),
                topClockMs: state && state.user_color === "w"
                    ? state.black_clock_ms
                    : state && state.white_clock_ms,
                bottomClockMs: state && state.user_color === "w"
                    ? state.white_clock_ms
                    : state && state.black_clock_ms,
                topClockActive: state
                    && !state.is_game_over
                    && state.fen
                    && (busy || state.fen.split(" ")[1] !== state.user_color),
                bottomClockActive: state
                    && !state.is_game_over
                    && state.fen
                    && !busy
                    && state.fen.split(" ")[1] === state.user_color,
                opponentGlyph: state ? engineGlyph(state.opponent_type) : null,
                opponentLabel: state
                    ? engineLabel(state.opponent_type, state.opponent_strength)
                    : null,
            }),
            h(DetailPane, {
                phase,
                setup, setSetup,
                enginesStatus,
                installedEngines,
                busy,
                statusText,
                onNewGame: newGame,
                state,
                hint,
                onHint,
                showEvalBar,
                onToggleEvalBar: () => setShowEvalBar((v) => !v),
                premoveEnabled,
                onTogglePremove: () => setPremoveEnabled(!premoveEnabled),
                onEndGame: endGame,
            }),
        ),
    );
}


// ---------------------------------------------------------------------------
// LeftPane — move list (live, parsed from server PGN).
// ---------------------------------------------------------------------------

function LeftPane({ phase, state, moves, statusText }) {
    if (phase === "setup") {
        return h("aside", { class: "moves-pane" },
            h("div", { class: "moves-pane-header" },
                h("span", { class: "muted" }, "Move history"),
            ),
            h("ol", { class: "review-moves" },
                h("li", {
                    class: "muted",
                    style: "border-left-color: transparent;",
                }, "No game in progress"),
            ),
        );
    }

    return h("aside", { class: "moves-pane" },
        h("div", { class: "moves-pane-header" },
            h("span", { class: "muted" },
                state ? `Moves · ${moves.length} full` : "Move history",
            ),
        ),
        h("ol", { class: "review-moves" },
            moves.length === 0
                ? h("li", {
                    class: "muted",
                    style: "border-left-color: transparent;",
                }, statusText || "—")
                : moves.map((m) => h("li", {
                    key: `m-${m.n}`,
                    class: "move-row",
                },
                    h("span", { class: "ply-num" }, `${m.n}.`),
                    h("span", { class: "cell" },
                        h("span", { class: "move-label" }, m.white || "")),
                    h("span", { class: "cell" },
                        h("span", { class: "move-label" }, m.black || "")),
                )),
        ),
    );
}


// ---------------------------------------------------------------------------
// BoardPane — interactive board + eval bar + game-over overlay.
// ---------------------------------------------------------------------------

function BoardPane({
    fen, orientation, movableColor, lastMove, onMove, premoveEnabled,
    premoveDests, dests, syncEpoch,
    showEvalBar, evalInfo, gameOver, gameOverBanner,
    onNewGameFromBanner, shapes,
    topClockMs, bottomClockMs, topClockActive, bottomClockActive,
    hasClock, opponentGlyph, opponentLabel,
}) {
    const showPlayerStrips = !!opponentLabel;
    return h("main", { class: "board-pane play-view-board-pane" },
        h("div", { class: "play-view-board-row" },
            showEvalBar
                ? h("div", { class: "play-view-eval-col" },
                    h("div", { class: "eval-label" }, evalInfo.label),
                    h("div", { class: "eval-bar" },
                        h("div", {
                            class: "eval-bar-fill",
                            style: `height: ${evalInfo.pct.toFixed(2)}%;`,
                        }),
                    ),
                )
                : null,
            h("div", { class: "play-view-board-frame" },
                showPlayerStrips
                    ? h(PlayerStrip, {
                        kind: opponentKind(opponentLabel),
                        label: opponentLabel,
                        isUser: false,
                    })
                    : null,
                h("div", { class: "play-view-board-stack" },
                    hasClock
                        ? h(Clock, {
                            valueMs: topClockMs,
                            active: topClockActive && !gameOver,
                            label: "opponent",
                        })
                        : null,
                    h(InteractiveBoard, {
                        fen,
                        orientation,
                        size: null,  // responsive — sized by .play-view-board-stack CSS
                        movableColor,
                        lastMove,
                        onMove,
                        premove: premoveEnabled,
                        premoveDests,
                        dests,
                        syncEpoch,
                        config: {
                            drawable: {
                                enabled: true,
                                autoShapes: shapes,
                            },
                        },
                    }),
                    hasClock
                        ? h(Clock, {
                            valueMs: bottomClockMs,
                            active: bottomClockActive && !gameOver,
                            label: "you",
                        })
                        : null,
                    gameOver && gameOverBanner
                        ? h(GameOverBanner, {
                            info: gameOverBanner,
                            onNewGame: onNewGameFromBanner,
                        })
                        : null,
                ),
                showPlayerStrips
                    ? h(PlayerStrip, {
                        kind: "you",
                        label: "You",
                        isUser: true,
                    })
                    : null,
            ),
        ),
    );
}


// Resolve the engine label back to a kind for the avatar class — small
// helper so the PlayerStrip stays presentational. Falls back to "engine"
// for unknown opponents (older PGN imports etc.).
function opponentKind(label) {
    if (!label) return "engine";
    const lc = label.toLowerCase();
    if (lc.startsWith("stockfish")) return "stockfish";
    if (lc.startsWith("maia"))      return "maia";
    if (lc.startsWith("leela"))     return "leela";
    if (lc.startsWith("komodo"))    return "komodo";
    return "engine";
}


// Avatar + label strip sat above/below the board. The avatar is a round
// monogram tinted per engine (chess.com-style) — visually distinct without
// shipping bitmap logos. PlayerStrip is presentational; opponentKind()
// upstream maps the label back to a class.
const KIND_GLYPH = {
    stockfish: "S",
    maia:      "M",
    leela:     "L",
    komodo:    "K",
    engine:    "E",
    // User avatar is intentionally empty — the "You" label sits next to
    // an unadorned platinum circle (chess.com-ish "anonymous avatar").
    you:       "",
};

function PlayerStrip({ kind, label, isUser }) {
    return h("div", {
        class: "play-view-player-strip"
            + (isUser ? " is-user" : " is-opponent"),
    },
        h("span", {
            class: `play-view-player-avatar avatar-${kind}`,
            "aria-hidden": "true",
        }, KIND_GLYPH[kind] ?? "?"),
        h("span", { class: "play-view-player-label" }, label),
    );
}


// Ticking clock pill. The server state is ground truth — every move
// response carries the exact clock_ms, which resets the local counter.
// Between moves the active side's ms decreases at wall-clock speed
// using setInterval(100ms). Inactive side stays frozen at its last
// snapshot, so the user always sees the right number, even while the
// engine is thinking and no response is in flight yet.
function Clock({ valueMs, active, label }) {
    const [displayMs, setDisplayMs] = useState(valueMs ?? 0);
    const lastSyncMsRef = useRef(valueMs ?? 0);
    const lastSyncWallRef = useRef(Date.now());

    // Reset baseline when the prop changes (a fresh server snapshot).
    useEffect(() => {
        lastSyncMsRef.current = valueMs ?? 0;
        lastSyncWallRef.current = Date.now();
        setDisplayMs(valueMs ?? 0);
    }, [valueMs]);

    useEffect(() => {
        if (!active) return undefined;
        const id = setInterval(() => {
            const elapsed = Date.now() - lastSyncWallRef.current;
            const remaining = Math.max(0, lastSyncMsRef.current - elapsed);
            setDisplayMs(remaining);
        }, 100);
        return () => clearInterval(id);
    }, [active]);

    const danger = displayMs <= 30_000 && displayMs > 0;
    const expired = displayMs <= 0;

    return h("div", {
        class: "play-clock"
            + (active ? " active" : "")
            + (danger ? " danger" : "")
            + (expired ? " expired" : ""),
        "aria-label": `${label} clock`,
    }, formatClock(displayMs));
}

function formatClock(ms) {
    const total = Math.max(0, Math.round(ms / 1000));
    const m = Math.floor(total / 60);
    const s = total % 60;
    if (m >= 10) {
        // Drop the leading zero so tournament times read naturally (e.g.
        // "12:05" instead of "12:05.0"). Decisecond precision only kicks
        // in when below 10 seconds so the user sees the burn rate at the
        // end of a flag-fall.
        return `${m}:${String(s).padStart(2, "0")}`;
    }
    if (total >= 10) {
        return `${m}:${String(s).padStart(2, "0")}`;
    }
    // Sub-10s: include a decisecond so the user can tell how fast it's
    // ticking down. Recompute ds from raw ms.
    const ds = Math.floor((ms % 1000) / 100);
    return `${s}.${ds}s`;
}


function GameOverBanner({ info, onNewGame }) {
    let title;
    if (info.outcome === "win") title = "You won";
    else if (info.outcome === "loss") title = "You lost";
    else title = "Draw";
    const subtitle = [info.score, info.term].filter(Boolean).join(" · ");
    return h("div", { class: "game-over-banner" },
        h("div", { class: `gob-title ${info.outcome}` }, title),
        h("div", { class: "gob-subtitle" }, subtitle),
        h("div", { class: "gob-actions" },
            h("button", {
                type: "button",
                class: "gob-btn",
                onClick: () => {
                    if (info.gameId) openReviewTab(info.gameId, "Review");
                },
            }, "Review"),
            h("button", {
                type: "button",
                class: "gob-btn primary",
                onClick: onNewGame,
            }, "New game"),
        ),
    );
}


// ---------------------------------------------------------------------------
// DetailPane — setup form when pre-game; live tools when in-game.
// ---------------------------------------------------------------------------

function DetailPane({
    phase, setup, setSetup, enginesStatus, installedEngines,
    busy, statusText, onNewGame,
    state, hint, onHint, showEvalBar, onToggleEvalBar,
    premoveEnabled, onTogglePremove, onEndGame,
}) {
    if (phase === "setup") {
        return h("aside", { class: "detail-pane play-view-setup" },
            h(SetupForm, {
                setup, setSetup, enginesStatus, installedEngines, busy,
                statusText, onNewGame,
            }),
        );
    }

    return h("aside", { class: "detail-pane play-view-tools" },
        h(InGameTools, {
            state, busy, statusText, hint, onHint,
            showEvalBar, onToggleEvalBar,
            premoveEnabled, onTogglePremove,
            onEndGame,
        }),
    );
}


function SetupForm({ setup, setSetup, enginesStatus, installedEngines, busy, statusText, onNewGame }) {
    const maiaDisabled = enginesStatus && !enginesStatus.maia;
    const leelaDisabled = enginesStatus && !enginesStatus.leela;

    function setField(key, value) {
        setSetup((s) => ({ ...s, [key]: value }));
    }

    // Build the unified Opponent dropdown options from the installed list.
    // Each option carries an `engine` kind plus the strength/tier (and,
    // for Stockfish, the binary id) that identifies the exact variant —
    // picking "Maia 1500" sets engine="maia" + maia=1500, picking
    // "Stockfish 18 (linux, bmi2)" sets engine="stockfish" +
    // stockfishId="stockfish-18-linux-bmi2", in one click.
    const opponentOptions = (installedEngines || []).map((e, idx) => ({
        key: `${e.kind}-${e.id}-${idx}`,
        id: e.id,
        label: e.name,
        kind: e.kind,
        strength: e.strength,
        leelaTier: e.leela_tier,
    }));

    // Which option is currently selected — match by kind + variant key
    // (binary id for stockfish/komodo, rating for maia, tier for leela).
    const currentOptionKey = (() => {
        const opt = opponentOptions.find((o) => {
            if (o.kind !== setup.engine) return false;
            if (o.kind === "maia") return o.strength === setup.maia;
            if (o.kind === "leela") return o.leelaTier === setup.leelaTier;
            if (o.kind === "komodo") return o.id === setup.komodoId;
            // stockfish: match by binary id so the dropdown sticks on the
            // user's pick across re-renders.
            return o.id === setup.stockfishId;
        });
        return opt ? opt.key : "";
    })();

    function pickOpponent(key) {
        const opt = opponentOptions.find((o) => o.key === key);
        if (!opt) return;
        setSetup((s) => ({
            ...s,
            engine: opt.kind,
            ...(opt.kind === "stockfish" ? { stockfishId: opt.id } : {}),
            ...(opt.kind === "komodo" ? { komodoId: opt.id } : {}),
            ...(opt.kind === "maia" ? { maia: opt.strength } : {}),
            ...(opt.kind === "leela" && opt.leelaTier
                ? { leelaTier: opt.leelaTier }
                : {}),
        }));
    }

    return h(Fragment, null,
        h("h3", { class: "play-view-section-title" }, "New game"),

        // --- Opponent picker (single dropdown populated from installed engines) ---
        h("div", { class: "play-view-section" },
            h("label", { class: "strength-row" },
                h("span", null, "Opponent"),
                installedEngines === null
                    ? h("span", { class: "muted" }, "Loading…")
                    : opponentOptions.length === 0
                        ? h("span", { class: "muted" }, "No engines installed — open the Engines tab to add one.")
                        : h("select", {
                            value: currentOptionKey,
                            onChange: (e) => pickOpponent(e.target.value),
                        },
                            opponentOptions.map((o) =>
                                h("option", { key: o.key, value: o.key }, o.label),
                            ),
                        ),
            ),
        ),

        // --- Stockfish / Komodo strength (both honour UCI_Elo) ---
        (setup.engine === "stockfish" || setup.engine === "komodo")
            ? h("label", { class: "strength-row" },
                h("span", null,
                    setup.engine === "komodo"
                        ? "Komodo strength"
                        : "Stockfish strength",
                ),
                h("select", {
                    value: setup.stockfish,
                    onChange: (e) => setField("stockfish", e.target.value),
                },
                    STOCKFISH_LEVELS.map((lvl) =>
                        h("option", { key: lvl.value, value: lvl.value }, lvl.label),
                    ),
                ),
            )
            : null,

        // Maia rating + Leela network are now implicit in the Opponent
        // dropdown above (each Maia/Leela variant is its own entry), so
        // these selectors are gone. Only Leela move time stays separate
        // because it's a runtime knob, not a binary/weights identity.

        // --- Leela move time ---
        setup.engine === "leela"
            ? h(Fragment, null,
                h("label", { class: "strength-row" },
                    h("span", null, "Move time"),
                    h("select", {
                        value: String(setup.leelaTime),
                        onChange: (e) => setField("leelaTime", parseFloat(e.target.value)),
                    },
                        LEELA_MOVE_TIMES.map((t) =>
                            h("option", { key: t.value, value: String(t.value) }, t.label),
                        ),
                    ),
                ),
            )
            : null,

        // --- Time control ---
        h("label", { class: "strength-row" },
            h("span", null, "Time control"),
            h("select", {
                value: setup.timePreset,
                onChange: (e) => setField("timePreset", e.target.value),
            },
                TIME_PRESETS.map((p) =>
                    h("option", { key: p.value, value: p.value }, p.label),
                ),
            ),
        ),
        setup.timePreset === "custom"
            ? h("div", { class: "play-view-time-custom" },
                h("input", {
                    type: "number", min: "5", step: "5",
                    placeholder: "Initial (sec)",
                    value: (setup.timeCustom || "300,3").split(",")[0],
                    onInput: (e) => {
                        const cur = (setup.timeCustom || "300,3").split(",");
                        setField("timeCustom", `${e.target.value || "300"},${cur[1] || "0"}`);
                    },
                }),
                h("span", null, "+"),
                h("input", {
                    type: "number", min: "0", step: "1",
                    placeholder: "Increment (sec)",
                    value: (setup.timeCustom || "300,3").split(",")[1],
                    onInput: (e) => {
                        const cur = (setup.timeCustom || "300,3").split(",");
                        setField("timeCustom", `${cur[0] || "300"},${e.target.value || "0"}`);
                    },
                }),
                h("span", { class: "muted" }, "seconds"),
            )
            : null,

        // --- Play as (color selector — Play button below kicks off) ---
        h("div", { class: "play-view-section" },
            h("div", { class: "muted" }, "Play as"),
            h("div", { class: "color-choice play-view-color-choice" },
                h("button", {
                    type: "button",
                    class: "color-btn color-white"
                        + (setup.side === "w" ? " is-active" : ""),
                    disabled: busy,
                    onClick: () => setField("side", "w"),
                    "aria-pressed": setup.side === "w" ? "true" : "false",
                },
                    h("span", { class: "color-swatch", "aria-hidden": "true" }, "♔"),
                    h("span", null, "White"),
                ),
                h("button", {
                    type: "button",
                    class: "color-btn color-black"
                        + (setup.side === "b" ? " is-active" : ""),
                    disabled: busy,
                    onClick: () => setField("side", "b"),
                    "aria-pressed": setup.side === "b" ? "true" : "false",
                },
                    h("span", { class: "color-swatch", "aria-hidden": "true" }, "♚"),
                    h("span", null, "Black"),
                ),
                h("button", {
                    type: "button",
                    class: "color-btn"
                        + (setup.side === "random" ? " is-active" : ""),
                    disabled: busy,
                    onClick: () => setField("side", "random"),
                    title: "Random side",
                    "aria-pressed": setup.side === "random" ? "true" : "false",
                },
                    h("span", { class: "color-swatch", "aria-hidden": "true" }, "⚄"),
                    h("span", null, "Random"),
                ),
            ),
        ),

        h("div", { class: "play-view-section" },
            h("button", {
                type: "button",
                class: "play-view-start-btn",
                disabled: busy,
                onClick: () => onNewGame(setup.side || "w"),
            }, busy ? "Starting…" : "▶ Play"),
        ),

        statusText
            ? h("div", { class: "play-view-status muted" }, statusText)
            : null,
    );
}


function InGameTools({
    state, busy, statusText, hint, onHint,
    showEvalBar, onToggleEvalBar,
    premoveEnabled, onTogglePremove,
    onEndGame,
}) {
    if (!state) return null;

    const sideToMove = turnColorFromFen(state.fen);
    const sideName = sideToMove === "white" ? "White" : "Black";
    // During the brief window between the user's POST and the server's
    // response, state.user_to_move is still true — but the engine is
    // already thinking. Surface that intermediate phase using `busy` so
    // the header doesn't lie about whose turn it is.
    const turnText = state.is_game_over
        ? `Game over · ${state.result || ""}`
        : (busy
            ? `${sideName} to move · Engine thinking…`
            : (state.user_to_move
                ? `${sideName} to move · Your turn`
                : `${sideName} to move · Engine thinking…`));

    const hintLabel = hint.busy
        ? "Calcolo…"
        : hint.phase === "piece"
            ? "Move"
            : hint.phase === "arrow"
                ? "Hide"
                : "Hint";

    const hintDisabled = hint.busy
        || state.is_game_over
        || !state.user_to_move
        || busy;

    return h(Fragment, null,
        h("h3", { class: "play-view-section-title" }, "Game"),
        h("div", { class: `play-view-turn ${state.is_game_over ? "over" : "active"}` },
            turnText,
        ),
        statusText
            ? h("div", { class: "play-view-status muted" }, statusText)
            : null,

        h("div", { class: "play-view-tool-buttons" },
            h("button", {
                type: "button",
                onClick: onToggleEvalBar,
            }, showEvalBar ? "Hide eval bar" : "Show eval bar"),
            h("button", {
                type: "button",
                onClick: onHint,
                disabled: hintDisabled,
                title: "Show engine hint",
            }, hintLabel),
            h("button", {
                type: "button",
                onClick: onTogglePremove,
                title: "Queue a move during the engine's turn",
            }, premoveEnabled ? "Premove: on" : "Premove: off"),
            h("button", {
                type: "button",
                onClick: onEndGame,
                title: "End the current game and start a new setup",
            }, "End game · new game"),
        ),

        // Opponent info — a tiny reminder of who they're playing.
        h("div", { class: "play-view-opponent muted small" },
            `Playing as ${colorWord(state.user_color)}`,
        ),
    );
}
