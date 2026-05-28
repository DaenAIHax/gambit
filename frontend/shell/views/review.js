// Review view — migrated to Preact for the new shell.
//
// Mirrors the legacy /games/{id} page (frontend/review.js):
//   - Board (view-only, with smooth animations + flip), moves list,
//     branch banner. Per-move detail pane (classification, eval,
//     multipv with click-to-explore-branch, best-move arrow, replay,
//     "Analyze game" button).
//   - Eval bar (right of board) and eval graph SVG (right column),
//     plus stats summary (accuracy + counts per side).
//   - Branch tree: clicking a multipv line spawns an exploration
//     branch above the moves list; ←/→ navigate within, Esc returns
//     to the main line, "Save variation" persists it.
//   - Coach review block (LLM): generate, regenerate, click any SAN
//     in the text to seek the board to that ply. Collapse/expand
//     state persisted in localStorage.
//   - Annotation menu (right-click a move): NAG glyphs + a comment.
//   - Live engine on the currently-shown position when the saved
//     post-game analysis is missing for that ply (Quick → Balanced
//     → Deep ladder, stale-token-guarded).
//   - "Replay from here" launches a new game seeded with the first
//     N moves and opens it in a Play tab.
//
// Hosting: each Review tab carries a `gameId` in its payload. The
// games / search / train views call openReviewTab(gameId) to open
// (or focus) a tab dedicated to that game. The view re-mounts when
// the user opens a different game.

import { h, Fragment } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { Chess } from "chess.js";

import { ReviewBoard } from "../components/board.js";
import { SaveToRepertoireDialog } from "../components/save-to-rep-dialog.js";
import { openPlayTab } from "../app.js";


// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const CLS_COLORS = {
    best: "#5fb46b",
    good: "#aac06f",
    inaccuracy: "#d4a44b",
    mistake: "#e08840",
    blunder: "#d96c6c",
};

const NAG_GLYPHS = { 1: "!", 2: "?", 3: "!!", 4: "??", 5: "!?", 6: "?!" };

const GRAPH_W = 600;
const GRAPH_H = 80;
const GRAPH_PAD_Y = 4;
const CP_CLAMP = 1000;

const LIVE_STAGES = [
    { depth: 12, label: "Quick" },
    { depth: 18, label: "Balanced" },
    { depth: 24, label: "Deep" },
];

const SHOW_BEST_KEY = "review.showBestMove";
const COACH_COLLAPSED_KEY = "review.coachReviewCollapsed";

// SAN regexes — must match the backend validator so we recognize the
// same tokens the coach is allowed to cite.
const SAN_PART =
    "(?:O-O-O|O-O|[KQRBN][a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN])?[+#]?"
    + "|[a-h]x[a-h][1-8](?:=[QRBN])?[+#]?)";
const SAN_STANDALONE_RE = new RegExp(
    `(?:^|[^A-Za-z0-9])(${SAN_PART})(?=\\W|$)`, "g");
const SAN_NUMBERED_RE = new RegExp(
    `(\\d+)(\\.{1,3})\\s*(${SAN_PART})`, "g");


// ---------------------------------------------------------------------------
// Helpers — pure functions ported as-is from review.js.
// ---------------------------------------------------------------------------

function fmtEval(cp, mate) {
    if (mate != null) return `#${mate}`;
    if (cp == null) return "—";
    const v = cp / 100;
    return (v >= 0 ? "+" : "") + v.toFixed(2);
}

// Convert (cp, mate) at a position with given side-just-played into a
// white-POV cp value. Eval is stored from new-side-to-move POV.
function evalToWhiteCp(eval_cp, eval_mate, sidePlayed) {
    if (eval_mate != null) {
        const mateForBlackMover = sidePlayed === "w";
        const sign = mateForBlackMover ? -1 : 1;
        return sign * eval_mate * 100000;
    }
    if (eval_cp == null) return 0;
    return sidePlayed === "w" ? -eval_cp : eval_cp;
}

// Sigmoid mapping cp → win-chance fraction in [0..1] (Lichess-style).
function winChance(cpWhite) {
    if (cpWhite >= 99000) return 1;
    if (cpWhite <= -99000) return 0;
    return 1 / (1 + Math.exp(-cpWhite / 250));
}

function squaresFromUci(uci) {
    if (!uci || uci.length < 4) return null;
    return [uci.slice(0, 2), uci.slice(2, 4)];
}

function expandPv(baseFen, uciList) {
    const chess = new Chess(baseFen);
    const plies = [];
    for (const uci of uciList) {
        try {
            const move = chess.move({
                from: uci.slice(0, 2),
                to: uci.slice(2, 4),
                promotion: uci.slice(4) || undefined,
            });
            if (!move) break;
            plies.push({
                san: move.san,
                uci,
                fen: chess.fen(),
                lastMove: squaresFromUci(uci),
            });
        } catch (_) {
            break;
        }
    }
    return plies;
}

function nagGlyphsFor(nags) {
    if (!nags || !nags.length) return "";
    return nags.map(n => NAG_GLYPHS[n] || "").join("");
}

function escapeHtml(s) {
    return s
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function stripSanDecorations(san) {
    return san.replace(/[!?+#]+$/, "");
}

function classificationCounts(moves) {
    const counts = {
        best: 0, good: 0, inaccuracy: 0, mistake: 0, blunder: 0,
        scored: 0, total: moves.length,
    };
    for (const m of moves) {
        if (m.centipawn_loss != null) counts.scored++;
        if (m.classification && counts[m.classification] != null) {
            counts[m.classification]++;
        }
    }
    return counts;
}

// Lichess-style accuracy: map per-move winning-chance loss to an accuracy
// score in [0..100]. Heavily penalizes large swings.
function moveAccuracyFromWinPctLoss(winPctLoss) {
    const a = 103.1668 * Math.exp(-0.04354 * winPctLoss) - 3.1669;
    return Math.max(0, Math.min(100, a));
}

// Per-move accuracy/weight entries for the whole game. Walks moves in
// order, computing white-POV win% before/after each move. The loss is
// taken from the perspective of the side that just moved. Weight tracks
// position volatility (Lichess heuristic: |Δ winPct| clamped to [0.5, 12])
// so critical positions dominate the aggregate.
function accuraciesForGame(moves) {
    const results = [];
    let prevWp = 50; // standard starting position is balanced
    for (const m of moves) {
        if (m.eval_cp == null && m.eval_mate == null) {
            results.push({ by_user: m.by_user, side: m.side, acc: null, weight: 0 });
            continue;
        }
        const cpWhite = evalToWhiteCp(m.eval_cp, m.eval_mate, m.side);
        const wp = winChance(cpWhite) * 100;
        const loss = m.side === "w"
            ? Math.max(0, prevWp - wp)
            : Math.max(0, wp - prevWp);
        const acc = moveAccuracyFromWinPctLoss(loss);
        const weight = Math.max(0.5, Math.min(12, Math.abs(wp - prevWp)));
        results.push({ by_user: m.by_user, side: m.side, acc, weight });
        prevWp = wp;
    }
    return results;
}

function aggregateAccuracy(items) {
    const scored = items.filter(x => x.acc != null && x.weight > 0);
    if (!scored.length) return null;
    const totalW = scored.reduce((s, x) => s + x.weight, 0);
    const weightedMean = scored.reduce((s, x) => s + x.acc * x.weight, 0)
        / totalW;
    const invSum = scored.reduce((s, x) => s + 1 / Math.max(x.acc, 0.5), 0);
    const harmonic = scored.length / invSum;
    return (weightedMean + harmonic) / 2;
}

const STANDARD_START_FEN =
    "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

function fenAtPly(game, ply) {
    if (ply === 0) return game.starting_fen || STANDARD_START_FEN;
    const m = game.moves[ply - 1];
    return m ? m.fen_after : null;
}

// Mirror of backend `_engine_label` for the loading state, when we
// haven't yet received a result and so can't read result.label.
function defaultEngineLabel(engineId) {
    if (engineId === "stockfish") return "Stockfish";
    if (engineId.startsWith("leela:"))
        return `Leela (${engineId.slice("leela:".length)})`;
    if (engineId.startsWith("maia:"))
        return `Maia ${engineId.slice("maia:".length)}`;
    return engineId;
}


// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

export function ReviewView({ tab }) {
    const gameId = tab && tab.gameId;

    const [game, setGame] = useState(null);
    const [pgnTree, setPgnTree] = useState({ mainline: [], variations: [] });
    const [currentPly, setCurrentPly] = useState(0);
    const [branchState, setBranchState] = useState(null);
    const [orientation, setOrientation] = useState("white");
    const [showBestArrow, setShowBestArrow] = useState(
        () => localStorage.getItem(SHOW_BEST_KEY) === "1");
    const [coachReview, setCoachReview] = useState(null);
    const [coachLoading, setCoachLoading] = useState(false);
    const [coachCollapsed, setCoachCollapsed] = useState(
        () => localStorage.getItem(COACH_COLLAPSED_KEY) === "1");
    const [analyzeStatus, setAnalyzeStatus] = useState(null);
    const [annotationMenu, setAnnotationMenu] = useState(null);
    const [loadError, setLoadError] = useState(null);
    const [saveToRepDialog, setSaveToRepDialog] = useState(null);
    const [saveStatus, setSaveStatus] = useState("");
    // Live analysis cache — keyed by ply. Stored in a ref so updates
    // don't re-render the whole tree; we bump liveAnalysisVersion
    // when a value changes for the *current* ply to force a refresh
    // of the detail pane.
    const liveAnalysisRef = useRef(new Map());
    const liveTokenRef = useRef(0);
    const [liveAnalysisVersion, setLiveAnalysisVersion] = useState(0);

    // Live results for every non-Stockfish engine in the stack (Maia,
    // Leela tiers, …). Kept separate from liveAnalysisRef because those
    // engines answer in one shot — no Quick→Balanced→Deep ladder — and
    // we want each engine's absence/error to be independent.
    //   Shape: Map<ply, Map<engineId, {label, depth, eval_cp, eval_mate,
    //                                  multipv: [{move_uci, move_san, ...}],
    //                                  error: string?}>>
    const liveEnginesRef = useRef(new Map());
    const enginesTokenRef = useRef(0);
    const [enginesVersion, setEnginesVersion] = useState(0);

    // FEN of the position currently on the board (mainline or branch).
    // Used as the cache key for live engine results so a branch and its
    // mainline ply don't share a bucket.
    const currentFen = useMemo(() => {
        if (!game) return null;
        if (branchState) {
            const p = branchState.position;
            if (p === 0) return branchState.baseFen;
            return branchState.plies[p - 1].fen;
        }
        return fenAtPly(game, currentPly);
    }, [game, currentPly, branchState]);

    // Capability snapshot — drives which engines populate the stack.
    // Fetched once on mount; refetching on focus would be overkill since
    // installing a new engine requires a process restart anyway.
    const [enginesStatus, setEnginesStatus] = useState(null);

    // Per-engine UI state for the analysis stack:
    //   - collapsed: header-only vs. full body. The chevron toggles this.
    //   - active:    is the engine asked to compute at all? When inactive,
    //                no /multi-engine request fires for this id. Lets the
    //                user keep heavy networks (maia, leela:big) idle until
    //                they actively click the engine on.
    // Both persisted in localStorage so preferences survive reloads.
    const COLLAPSED_KEY = "review.collapsedEngines";
    const ACTIVE_KEY = "review.activeEngines";
    const [collapsedEngines, setCollapsedEngines] = useState(() => {
        try {
            const raw = localStorage.getItem(COLLAPSED_KEY);
            if (raw) return new Set(JSON.parse(raw));
        } catch { /* fall through */ }
        // Default: every engine starts collapsed — header-only view.
        return new Set(["stockfish", "maia", "leela", "leela:small",
            "leela:medium", "leela:big"]);
    });
    const [activeEngines, setActiveEngines] = useState(() => {
        try {
            const raw = localStorage.getItem(ACTIVE_KEY);
            if (raw) return new Set(JSON.parse(raw));
        } catch { /* fall through */ }
        // Default: only Stockfish active. User opts into heavy engines
        // explicitly by clicking the card header.
        return new Set(["stockfish"]);
    });
    function toggleEngineCollapsed(id) {
        setCollapsedEngines((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            try {
                localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
            } catch { /* private mode */ }
            return next;
        });
    }
    function toggleEngineActive(id) {
        setActiveEngines((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            try {
                localStorage.setItem(ACTIVE_KEY, JSON.stringify([...next]));
            } catch { /* private mode */ }
            return next;
        });
    }

    // --- Initial load ------------------------------------------------------

    useEffect(() => {
        if (!gameId) return;
        let cancelled = false;
        (async () => {
            try {
                const [resFull, resTree] = await Promise.all([
                    fetch(`/api/games/${gameId}/full`),
                    fetch(`/api/games/${gameId}/pgn-tree`),
                ]);
                if (!resFull.ok) throw new Error(await resFull.text());
                const fullData = await resFull.json();
                const treeData = resTree.ok
                    ? await resTree.json()
                    : { mainline: [], variations: [] };
                if (cancelled) return;
                setGame(fullData);
                setPgnTree(treeData);
                setOrientation(fullData.user_color === "w" ? "white" : "black");
                setCurrentPly(0);
                // Load coach review in the background — 404 means no
                // review yet, leave the button as "Get review".
                fetch(`/api/games/${gameId}/review`)
                    .then(r => r.ok ? r.json() : null)
                    .then(data => { if (!cancelled && data) setCoachReview(data); })
                    .catch(() => { /* ignore */ });
            } catch (err) {
                if (!cancelled) setLoadError(err.message || String(err));
            }
        })();
        return () => { cancelled = true; };
    }, [gameId]);

    // --- Keyboard navigation ----------------------------------------------

    useEffect(() => {
        function onKey(e) {
            // Don't intercept arrows when the user is typing in a
            // textarea / input (annotation menu, future replay dialog).
            const tag = (e.target && e.target.tagName) || "";
            if (tag === "INPUT" || tag === "TEXTAREA") return;
            if (branchState) {
                if (e.key === "ArrowLeft") goToBranch(branchState.position - 1);
                else if (e.key === "ArrowRight") goToBranch(branchState.position + 1);
                else if (e.key === "Escape") exitBranch();
                return;
            }
            if (!game) return;
            if (e.key === "ArrowLeft") seek(currentPly - 1);
            else if (e.key === "ArrowRight") seek(currentPly + 1);
            else if (e.key === "Home") seek(0);
            else if (e.key === "End") seek(game.moves.length);
        }
        document.addEventListener("keydown", onKey);
        return () => document.removeEventListener("keydown", onKey);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [game, currentPly, branchState]);

    // --- Engine capability detection -------------------------------------
    // One-shot fetch to know whether Maia is installed (and at which
    // ratings). The Maia panel renders conditionally on this.
    useEffect(() => {
        let cancelled = false;
        (async () => {
            try {
                const res = await fetch("/api/analysis/engines");
                if (!res.ok) return;
                const data = await res.json();
                if (!cancelled) setEnginesStatus(data);
            } catch { /* ignore */ }
        })();
        return () => { cancelled = true; };
    }, []);

    // Engines beyond Stockfish that the backend can actually run for
    // this user. One card per engine kind — Maia/Leela show up only if
    // installed, and we pick the strongest installed variant.
    const availableEngineIds = useMemo(() => {
        if (!enginesStatus) return [];
        const ids = [];
        if (enginesStatus.komodo) ids.push("komodo");
        const maiaRatings = enginesStatus.maia_ratings || [];
        if (enginesStatus.maia && maiaRatings.length) {
            ids.push(`maia:${Math.max(...maiaRatings)}`);
        }
        const leelaTiers = enginesStatus.leela_tiers || [];
        if (enginesStatus.leela && leelaTiers.length) {
            const TIER_RANK = { big: 3, medium: 2, small: 1 };
            const bestTier = leelaTiers
                .slice()
                .sort((a, b) => (TIER_RANK[b] || 0) - (TIER_RANK[a] || 0))[0];
            if (bestTier) ids.push(`leela:${bestTier}`);
        }
        return ids;
    }, [enginesStatus]);
    // Subset the user has actually toggled on. The /multi-engine effect
    // only fetches these — inactive engines stay idle (no card body,
    // no engine boot, no RAM cost).
    const dynamicEngineIds = useMemo(
        () => availableEngineIds.filter((id) => activeEngines.has(id)),
        [availableEngineIds, activeEngines],
    );
    const dynamicEnginesKey = dynamicEngineIds.join(",");

    // --- Live engine stack (Maia / Leela / …) ----------------------------
    // One /multi-engine-stream call per (ply, engine-set). Server-Sent
    // Events: each engine emits incremental `update`s as its search
    // deepens, plus a final `done`. We surface every update to the UI
    // so the eval refines live (the lc0 depth-18 wait used to be 30+s
    // of nothing — now the user sees d8, d12, d15, …).
    //
    // Safety nets carried over from the non-streaming path:
    //   - 250ms debounce so rapid arrow-key scrolling doesn't fire a
    //     request per ply.
    //   - AbortController cancels the in-flight stream when the user
    //     moves on, so the backend workers stop iterating and free the
    //     engine lock for the next ply.
    useEffect(() => {
        if (!game || !currentFen) return;
        if (!dynamicEngineIds.length) return;
        const fen = currentFen;

        const cached = liveEnginesRef.current.get(fen) || new Map();
        const missing = dynamicEngineIds.filter((id) => !cached.has(id));
        if (!missing.length) return;

        const myFen = fen;
        const myToken = ++enginesTokenRef.current;
        const controller = new AbortController();

        function sanForUci(uci) {
            if (!uci || uci.length < 4) return uci;
            try {
                const c = new Chess(fen);
                const mv = c.move({
                    from: uci.slice(0, 2),
                    to: uci.slice(2, 4),
                    promotion: uci.slice(4) || undefined,
                });
                return mv ? mv.san : uci;
            } catch { return uci; }
        }

        function applyEvent(ev) {
            if (!ev || !ev.engine) return;
            if (myToken !== enginesTokenRef.current) return;
            const bucket = liveEnginesRef.current.get(myFen) || new Map();
            const prev = bucket.get(ev.engine) || {};
            if (ev.type === "error") {
                bucket.set(ev.engine, {
                    label: ev.label || prev.label || ev.engine,
                    error: ev.error || "engine error",
                    multipv: [],
                    available: false,
                });
            } else {
                const lines = (ev.multipv || []).map((line) => ({
                    ...line,
                    move_san: sanForUci(line.move_uci),
                }));
                bucket.set(ev.engine, {
                    label: ev.label || prev.label || ev.engine,
                    depth: ev.depth ?? prev.depth ?? null,
                    eval_cp: ev.eval_cp ?? null,
                    eval_mate: ev.eval_mate ?? null,
                    multipv: lines.length ? lines : (prev.multipv || []),
                    error: null,
                    available: true,
                });
            }
            liveEnginesRef.current.set(myFen, bucket);
            if (myFen === currentFen) setEnginesVersion((v) => v + 1);
        }

        const timer = setTimeout(() => {
            (async () => {
                let res;
                try {
                    res = await fetch("/api/analysis/multi-engine-stream", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            fen,
                            multipv: 3,
                            engines: missing,
                            time_limit: 4.0,
                        }),
                        signal: controller.signal,
                    });
                    if (!res.ok || !res.body) return;
                } catch (err) {
                    if (err && err.name === "AbortError") return;
                    return;
                }
                // SSE parser: split the raw stream on blank-line event
                // separators and parse each "data: …" payload as JSON.
                const reader = res.body.getReader();
                const decoder = new TextDecoder();
                let buffer = "";
                try {
                    while (true) {
                        const { value, done } = await reader.read();
                        if (done) break;
                        buffer += decoder.decode(value, { stream: true });
                        let sep;
                        while ((sep = buffer.indexOf("\n\n")) !== -1) {
                            const raw = buffer.slice(0, sep);
                            buffer = buffer.slice(sep + 2);
                            // Each event may have one or more "data:" lines.
                            const dataLines = raw.split("\n")
                                .filter((l) => l.startsWith("data:"))
                                .map((l) => l.slice(5).trimStart());
                            if (!dataLines.length) continue;
                            const payload = dataLines.join("\n");
                            if (!payload || payload === "{}") continue;
                            try {
                                applyEvent(JSON.parse(payload));
                            } catch { /* malformed line, skip */ }
                        }
                    }
                } catch (err) {
                    if (err && err.name === "AbortError") return;
                }
            })();
        }, 250);
        return () => {
            clearTimeout(timer);
            controller.abort();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [game, currentPly, branchState, dynamicEnginesKey]);

    // --- Live position analysis (when saved multipv is missing) ----------

    useEffect(() => {
        if (!game || !currentFen) return;
        // Skip the Stockfish ladder entirely when the user has turned
        // Stockfish off in the analysis stack.
        if (!activeEngines.has("stockfish")) return;
        // In a branch there is no per-move saved data; in mainline, skip
        // the ladder only when saved multipv already has the full 3 lines.
        // The persisted eval is single-line (best_move_uci only), so without
        // this check the live ladder would never fire on mainline plies and
        // the user would see the saved 1-line forever (no "Deep" depth-24
        // refinement, no top-3 alternatives).
        const m = !branchState && currentPly > 0
            ? game.moves[currentPly - 1] : null;
        const MULTIPV_TARGET = 3;
        if (m && m.multipv_before && m.multipv_before.length >= MULTIPV_TARGET) return;
        if (m && m.multipv && m.multipv.length >= MULTIPV_TARGET) return;
        const cached = liveAnalysisRef.current.get(currentFen);
        if (cached && cached.isFinal) return;
        const fen = currentFen;

        const myFen = fen;
        const myToken = ++liveTokenRef.current;
        const controller = new AbortController();
        (async () => {
            for (let i = 0; i < LIVE_STAGES.length; i++) {
                if (myToken !== liveTokenRef.current) return;
                const stage = LIVE_STAGES[i];
                try {
                    const res = await fetch("/api/explore/analyze", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            fen, depth: stage.depth, multipv: 3,
                        }),
                        signal: controller.signal,
                    });
                    if (!res.ok) return;
                    if (myToken !== liveTokenRef.current) return;
                    const data = await res.json();
                    liveAnalysisRef.current.set(myFen, {
                        ...data,
                        stage: stage.label,
                        isFinal: i === LIVE_STAGES.length - 1,
                    });
                    if (myFen === currentFen) {
                        setLiveAnalysisVersion(v => v + 1);
                    }
                } catch (_) {
                    return;
                }
            }
        })();
        return () => { controller.abort(); };
    }, [game, currentPly, branchState, activeEngines]);

    // --- Navigation actions ----------------------------------------------

    function seek(ply) {
        if (!game) return;
        if (branchState) {
            setBranchState(null);
        }
        let p = ply;
        if (p < 0) p = 0;
        if (p > game.moves.length) p = game.moves.length;
        setCurrentPly(p);
    }

    function flipBoard() {
        setOrientation(o => (o === "white" ? "black" : "white"));
    }

    function openSaveLineToRep() {
        // Build the cards payload from the game's mainline. `m.fen_after`
        // is the FEN *after* a move, so for card[i] the fen_before is
        // either the game's starting FEN (i === 0) or m[i-1].fen_after.
        if (!game || !game.moves || game.moves.length === 0) return;
        const startFen = game.starting_fen
            || "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
        const cards = game.moves
            .filter((m) => m.uci)  // skip end-of-game sentinels if any
            .map((m, i, arr) => ({
                fen: i === 0 ? startFen : arr[i - 1].fen_after,
                expected_move_uci: m.uci,
            }));
        setSaveToRepDialog({ cards });
    }

    // --- Branch actions --------------------------------------------------

    function enterBranch(fromPly, baseFen, uciPv) {
        const plies = expandPv(baseFen, uciPv);
        if (!plies.length) return;
        setBranchState({ startPly: fromPly, baseFen, plies, position: 1 });
    }

    // Drag-to-explore handler — fires from the board's `onMove` when the
    // user drags a piece. Either starts a new branch from the current
    // position (when not already exploring) or extends/truncates the
    // existing branch (so a fresh drag at branch-position 3 becomes the
    // 4th ply and drops anything that was at positions 4+).
    function onBoardMove(from, to) {
        // The board emits orig/dest; build a UCI with auto-queen
        // promotion. The branch can be re-derived by the user if they
        // wanted a minor promotion (rare in exploration).
        try {
            const fenNow = view.fen;
            const c = new Chess(fenNow);
            const probe = c.move({ from, to, promotion: "q" });
            if (!probe) return;
            const uci = probe.from + probe.to + (probe.promotion || "");
            if (branchState) {
                setBranchState((s) => {
                    if (!s) return s;
                    const head = s.position === 0
                        ? s.baseFen
                        : s.plies[s.position - 1].fen;
                    const newPlies = expandPv(head, [uci]);
                    if (!newPlies.length) return s;
                    const kept = s.plies.slice(0, s.position);
                    const combined = [...kept, ...newPlies];
                    return {
                        ...s,
                        plies: combined,
                        position: combined.length,
                    };
                });
                return;
            }
            // Brand-new branch from the position the user is looking at.
            // startPly = currentPly + 1 because the drag represents the
            // hypothetical next move (so "save as variation" lands at
            // after_ply = currentPly).
            enterBranch(currentPly + 1, fenNow, [uci]);
        } catch { /* ignore illegal drag */ }
    }

    function goToBranch(idx) {
        setBranchState(s => {
            if (!s) return s;
            let i = idx;
            if (i < 0) i = 0;
            if (i > s.plies.length) i = s.plies.length;
            return { ...s, position: i };
        });
    }

    function exitBranch() {
        setBranchState(null);
    }

    async function saveBranchAsVariation() {
        if (!branchState || !game) return;
        const ucis = branchState.plies.map(p => p.uci);
        const comment = window.prompt("Optional comment for this variation", "");
        if (comment === null) return;  // user cancelled
        try {
            const r = await fetch(`/api/games/${game.id}/variations`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    after_ply: branchState.startPly - 1,
                    moves_uci: ucis,
                    comment: comment || null,
                }),
            });
            if (!r.ok) {
                window.alert(`Could not save variation: ${await r.text()}`);
                return;
            }
            setBranchState(null);
            await refreshPgnTree();
        } catch (err) {
            window.alert(`Error: ${err.message || err}`);
        }
    }

    async function deleteVariation(varId) {
        if (!game) return;
        if (!window.confirm("Delete this variation?")) return;
        try {
            const r = await fetch(
                `/api/games/${game.id}/variations/${varId}`,
                { method: "DELETE" });
            if (!r.ok) {
                window.alert(`Could not delete: ${await r.text()}`);
                return;
            }
            await refreshPgnTree();
        } catch (err) {
            window.alert(`Error: ${err.message || err}`);
        }
    }

    async function refreshPgnTree() {
        if (!game) return;
        try {
            const r = await fetch(`/api/games/${game.id}/pgn-tree`);
            if (!r.ok) return;
            setPgnTree(await r.json());
        } catch (_) { /* keep current */ }
    }

    async function refreshGame() {
        if (!game) return;
        try {
            const r = await fetch(`/api/games/${game.id}/full`);
            if (!r.ok) return;
            setGame(await r.json());
        } catch (_) { /* keep current */ }
    }

    // --- Annotation -------------------------------------------------------

    async function saveAnnotation(ply, nag, comment) {
        if (!game) return;
        const body = {};
        if (nag !== null && nag !== undefined) body.nag = nag;
        if (comment !== null && comment !== undefined) body.comment = comment;
        try {
            const r = await fetch(
                `/api/games/${game.id}/annotations/${ply}`, {
                    method: "PUT",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(body),
                });
            if (!r.ok) {
                window.alert(`Could not save annotation: ${await r.text()}`);
                return;
            }
            setPgnTree(await r.json());
        } catch (err) {
            window.alert(`Error: ${err.message || err}`);
        }
    }

    // --- Coach review ----------------------------------------------------

    async function generateCoachReview() {
        if (!game) return;
        setCoachLoading(true);
        try {
            const r = await fetch(`/api/games/${game.id}/review`,
                { method: "POST" });
            if (!r.ok) throw new Error(await r.text());
            setCoachReview(await r.json());
        } catch (err) {
            window.alert("Coach review failed: " + (err.message || err));
        } finally {
            setCoachLoading(false);
        }
    }

    function toggleCoachCollapsed() {
        setCoachCollapsed(c => {
            const next = !c;
            localStorage.setItem(COACH_COLLAPSED_KEY, next ? "1" : "0");
            return next;
        });
    }

    function toggleBestArrow(checked) {
        setShowBestArrow(checked);
        localStorage.setItem(SHOW_BEST_KEY, checked ? "1" : "0");
    }

    // --- Analyze game (post-game Stockfish pass) -------------------------

    async function startAnalyzeGame() {
        if (!game) return;
        setAnalyzeStatus({ status: "starting" });
        const id = game.id;
        try {
            const sres = await fetch(`/api/games/${id}/analyze/status`);
            const st = sres.ok ? await sres.json() : { status: "none" };
            if (st.status !== "running") {
                const r = await fetch(`/api/games/${id}/analyze`,
                    { method: "POST" });
                if (!r.ok && r.status !== 409) {
                    setAnalyzeStatus({
                        status: "failed",
                        error_message: await r.text(),
                    });
                    return;
                }
            }
            // Poll until completion.
            while (true) {
                await new Promise(r => setTimeout(r, 1500));
                let s;
                try {
                    s = await (await fetch(
                        `/api/games/${id}/analyze/status`)).json();
                } catch { continue; }
                setAnalyzeStatus(s);
                if (s.status === "completed") {
                    await refreshGame();
                    return;
                }
                if (s.status === "failed") return;
            }
        } catch (err) {
            setAnalyzeStatus({ status: "failed", error_message: String(err) });
        }
    }

    // --- Replay from here -------------------------------------------------

    async function replayFromHere() {
        if (!game) return;
        const startMoves = game.moves
            .slice(0, currentPly).map(m => m.uci).filter(Boolean);
        try {
            const { openStartGameDialog, normalizeOpponent } =
                await import("/static/start-game-dialog.js");
            const norm = normalizeOpponent(
                game.opponent_type, game.opponent_strength);
            const config = await openStartGameDialog({
                title: `Replay from ply ${currentPly} / ${game.moves.length}`,
                defaultColor: game.user_color || "w",
                defaultEngine: norm.engine,
                defaultStrength: norm.strength,
                defaultTier: norm.tier || "medium",
                confirmLabel: "▶ Start replay",
            });
            if (!config) return;
            const body = { ...config, start_moves: startMoves };
            const res = await fetch("/api/games", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
            });
            if (!res.ok) throw new Error(await res.text());
            const newGame = await res.json();
            // Open a fresh Play tab seeded with the new game id. The
            // Play view picks up `tab.gameId`, fetches its state, and
            // mounts straight into the playing phase.
            const title = `Replay · ply ${currentPly}/${game.moves.length}`;
            openPlayTab(newGame.id, title);
        } catch (err) {
            window.alert("Could not start replay: " + (err.message || err));
        }
    }

    // --- Derived state ---------------------------------------------------

    // Whose-FEN-do-we-show + what's the lastMove + active classification.
    // Branch overrides the main-line position when active.
    const view = useMemo(() => {
        if (!game) {
            return {
                fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
                lastMove: null,
                inBranch: false,
            };
        }
        if (branchState) {
            const p = branchState.position;
            if (p === 0) {
                return {
                    fen: branchState.baseFen,
                    lastMove: null,
                    inBranch: true,
                };
            }
            const cur = branchState.plies[p - 1];
            return { fen: cur.fen, lastMove: cur.lastMove, inBranch: true };
        }
        if (currentPly === 0) {
            return {
                fen: game.starting_fen,
                lastMove: null,
                inBranch: false,
            };
        }
        const m = game.moves[currentPly - 1];
        return {
            fen: m.fen_after,
            lastMove: squaresFromUci(m.uci),
            inBranch: false,
        };
    }, [game, currentPly, branchState]);

    // Legal-move dests for the position currently shown on the board.
    // Drives drag-to-explore: chessground only accepts drags that land
    // on a legal destination. Empty map = the board ends up effectively
    // view-only, which is what we want at game-over positions.
    const boardDests = useMemo(() => {
        try {
            const c = new Chess(view.fen);
            const m = new Map();
            for (const mv of c.moves({ verbose: true })) {
                const arr = m.get(mv.from) || [];
                if (!arr.includes(mv.to)) arr.push(mv.to);
                m.set(mv.from, arr);
            }
            return m;
        } catch {
            return new Map();
        }
    }, [view.fen]);

    // Best-move arrow shapes.
    const autoShapes = useMemo(() => {
        if (!game || currentPly === 0 || branchState) return [];
        const m = game.moves[currentPly - 1];
        if (!m) return [];
        const shapes = [];
        const bestAlt = m.best_move_before_uci || null;
        if (showBestArrow && bestAlt && bestAlt.length >= 4
            && m.uci !== bestAlt) {
            shapes.push({
                orig: bestAlt.slice(0, 2),
                dest: bestAlt.slice(2, 4),
                brush: "green",
            });
        }
        return shapes;
    }, [game, currentPly, branchState, showBestArrow]);

    // --- Render ----------------------------------------------------------

    if (loadError) {
        return h("div", { class: "review-view-error" },
            h("p", { class: "muted" }, `Error loading game: ${loadError}`),
        );
    }
    if (!gameId) {
        return h("div", { class: "review-view-error" },
            h("p", { class: "muted" }, "No game selected."),
        );
    }
    if (!game) {
        return h("div", { class: "review-view-loading" },
            h("p", { class: "muted" }, "Loading game…"),
        );
    }

    return h("div", { class: "review-page review-view" },
        h(ReviewHeader, { game }),
        saveToRepDialog
            ? h(SaveToRepertoireDialog, {
                cards: saveToRepDialog.cards,
                title: `Save game (${saveToRepDialog.cards.length} moves) to repertoire`,
                onClose: () => setSaveToRepDialog(null),
                onDone: ({ created, skipped, repName }) => {
                    const tail = skipped
                        ? `, skipped ${skipped} existing`
                        : "";
                    setSaveStatus(
                        `Saved ${created} card${created === 1 ? "" : "s"} into "${repName || "repertoire"}"${tail}.`,
                    );
                },
            })
            : null,
        saveStatus
            ? h("div", { class: "explore-save-banner muted" }, saveStatus)
            : null,
        h("div", { class: "review-layout" },
            h(MovesPane, {
                game, pgnTree, currentPly,
                onSeek: seek,
                onOpenAnnotation: (ply, anchorEl, ann) =>
                    setAnnotationMenu({ ply, anchorEl, ann }),
                onDeleteVariation: deleteVariation,
                onSaveLineToRep: openSaveLineToRep,
                analyzeStatus,
            }),
            h(BoardPane, {
                game, currentPly, view, orientation, autoShapes,
                boardDests,
                onBoardMove,
                branchState,
                onSeek: seek,
                onFlip: flipBoard,
                onBranchGoto: goToBranch,
                onBranchSave: saveBranchAsVariation,
                onBranchExit: exitBranch,
            }),
            h(DetailPane, {
                game, currentPly, currentFen, branchState, orientation,
                liveAnalysis: liveAnalysisRef.current,
                liveAnalysisVersion,
                liveEngines: liveEnginesRef.current,
                enginesVersion,
                availableEngineIds,
                collapsedEngines,
                onToggleEngine: toggleEngineCollapsed,
                activeEngines,
                onToggleEngineActive: toggleEngineActive,
                showBestArrow,
                onToggleBestArrow: toggleBestArrow,
                onEnterBranch: enterBranch,
                onReplay: replayFromHere,
                onStartAnalyze: startAnalyzeGame,
                analyzeStatus,
                coachReview,
                coachLoading,
                coachCollapsed,
                onToggleCoachCollapsed: toggleCoachCollapsed,
                onGenerateCoach: generateCoachReview,
                onCoachClick: seek,
            }),
        ),
        annotationMenu
            ? h(AnnotationMenu, {
                menu: annotationMenu,
                onClose: () => setAnnotationMenu(null),
                onSave: async (ply, nag, comment) => {
                    await saveAnnotation(ply, nag, comment);
                    setAnnotationMenu(null);
                },
            })
            : null,
    );
}


// ---------------------------------------------------------------------------
// Subcomponents
// ---------------------------------------------------------------------------

function ReviewHeader({ game }) {
    const title = game.eco_code
        ? `${game.eco_code} — ${game.opening_name || ""}`
        : (game.opening_name || "Game");
    const date = new Date(game.played_at).toLocaleDateString(undefined, {
        year: "numeric", month: "short", day: "2-digit",
    });
    const youColor = game.user_color === "w" ? "White" : "Black";
    const oppLabel = game.opponent_type
        + (game.opponent_strength ? ` (${game.opponent_strength})` : "");
    const result = game.result || "*";
    const tc = game.time_control || "";
    return h("header", { class: "profile-header review-header" },
        h("a", { href: "/app", class: "back-link" }, "← all games"),
        h("h1", { class: "review-view-title" }, title),
        h("div", { class: "review-meta" },
            `${date} · You ${youColor} vs ${oppLabel} · ${result}`
            + (tc ? ` · ${tc}` : "")),
    );
}


function MovesPane({
    game, pgnTree, currentPly, onSeek,
    onOpenAnnotation, onDeleteVariation, analyzeStatus,
    onSaveLineToRep,
}) {
    const annByPly = new Map();
    if (pgnTree && pgnTree.mainline) {
        for (const node of pgnTree.mainline) {
            if ((node.nags && node.nags.length) || node.comment) {
                annByPly.set(node.ply, {
                    nags: node.nags || [], comment: node.comment || null,
                });
            }
        }
    }

    const movesListRef = useRef(null);
    useEffect(() => {
        const ol = movesListRef.current;
        if (!ol) return;
        const cur = ol.querySelector(".cell.current");
        if (cur && cur.scrollIntoView) {
            cur.scrollIntoView({ block: "nearest", behavior: "smooth" });
        }
    }, [currentPly]);

    // Pair white + black moves into rows keyed by move_number, so the
    // moves list reads "1. e4 Nf6" / "2. Nf3 Nc6" horizontally rather
    // than stacking each ply on its own row.
    const rows = [];
    {
        let cur = null;
        for (const m of game.moves) {
            if (!cur || cur.move_number !== m.move_number) {
                cur = { move_number: m.move_number, white: null, black: null };
                rows.push(cur);
            }
            if (m.side === "w") cur.white = m;
            else cur.black = m;
        }
    }

    const analyzeBanner = analyzeStatus && analyzeStatus.status === "running"
        ? h("div", { class: "analyze-banner" },
            analyzeStatus.total_positions
                ? `Analyzing… ${analyzeStatus.analyzed_positions || 0}/`
                  + `${analyzeStatus.total_positions} positions`
                : "Analyzing…")
        : analyzeStatus && analyzeStatus.status === "failed"
            ? h("div", { class: "analyze-banner analyze-banner-error" },
                "Analysis failed: "
                + (analyzeStatus.error_message || "unknown"))
            : null;

    return h("aside", { class: "moves-pane" },
        onSaveLineToRep
            ? h("div", { class: "moves-pane-header" },
                h("button", {
                    type: "button",
                    class: "moves-pane-save",
                    title: "Save this game's mainline to a repertoire",
                    onClick: onSaveLineToRep,
                    disabled: !game || !game.moves || game.moves.length === 0,
                }, "💾 Save to rep"),
            )
            : null,
        analyzeBanner,
        h("ol", {
            class: "review-moves",
            ref: movesListRef,
        },
            ...rows.map(row => h(MoveRow, {
                key: `row-${row.move_number}`,
                row, currentPly,
                annByPly,
                onSeek, onOpenAnnotation,
            })),
            pgnTree && pgnTree.variations && pgnTree.variations.length
                ? h(VariationsSection, {
                    game, pgnTree, onDeleteVariation,
                })
                : null,
        ),
    );
}


function MoveCell({ m, currentPly, annotation, onSeek, onOpenAnnotation }) {
    if (!m) {
        // Placeholder cell when a side didn't play in a given move number
        // (e.g. starting-FEN games where black moves first).
        return h("span", { class: "cell empty" });
    }
    const cls = m.classification ? `cls-${m.classification}` : "";
    const userTag = m.by_user ? " user" : "";
    const isCurrent = m.ply === currentPly ? " current" : "";
    const onClick = (e) => {
        e.stopPropagation();
        onSeek(m.ply);
    };
    const onContext = (e) => {
        e.preventDefault();
        e.stopPropagation();
        onOpenAnnotation(m.ply, e.currentTarget, annotation);
    };
    return h("span", {
        class: `cell ${cls}${userTag}${isCurrent}`,
        "data-ply": m.ply,
        onClick, onContextMenu: onContext,
    },
        h("span", { class: "move-label" }, m.san || "?"),
        annotation && annotation.nags.length
            ? h("span", { class: "move-nag" },
                nagGlyphsFor(annotation.nags))
            : null,
        annotation && annotation.comment
            ? h("span", { class: "move-comment", title: annotation.comment }, "💬")
            : null,
    );
}

function MoveRow({ row, currentPly, annByPly, onSeek, onOpenAnnotation }) {
    return h("li", { class: "move-row" },
        h("span", { class: "ply-num" }, `${row.move_number}.`),
        h(MoveCell, {
            m: row.white, currentPly,
            annotation: row.white ? annByPly.get(row.white.ply) : null,
            onSeek, onOpenAnnotation,
        }),
        h(MoveCell, {
            m: row.black, currentPly,
            annotation: row.black ? annByPly.get(row.black.ply) : null,
            onSeek, onOpenAnnotation,
        }),
    );
}


function VariationsSection({ game, pgnTree, onDeleteVariation }) {
    return h("li", { class: "variations-section" },
        h("div", { class: "variations-header" },
            `Variations (${pgnTree.variations.length})`),
        ...pgnTree.variations.map(v => {
            const afterMove = game.moves[v.after_ply - 1];
            const departLabel = afterMove
                ? `from ${afterMove.move_number}`
                  + `${afterMove.side === "w" ? "." : "..."} ${afterMove.san}`
                : (v.after_ply === 0 ? "from start" : `from ply ${v.after_ply}`);
            const firstComment = v.moves[0] && v.moves[0].comment;
            return h("div", {
                class: "variation-block",
                "data-var-id": v.id,
                key: `var-${v.id}`,
            },
                h("div", { class: "variation-meta" },
                    `↳ ${departLabel}`,
                    firstComment
                        ? h("span", { class: "var-comment" },
                            ` — ${firstComment}`)
                        : null,
                    h("button", {
                        class: "variation-del",
                        title: "Delete this variation",
                        onClick: (e) => {
                            e.stopPropagation();
                            onDeleteVariation(v.id);
                        },
                    }, "✕"),
                ),
                h("div", { class: "variation-moves" },
                    ...v.moves.map((mv, i) => {
                        const num = mv.side === "w"
                            ? `${mv.move_number}.`
                            : `${mv.move_number}…`;
                        const nag = mv.nags && mv.nags.length
                            ? NAG_GLYPHS[mv.nags[0]] || "" : "";
                        return h("span", {
                            class: "var-move", key: `vm-${i}`,
                        }, `${num}${mv.san}${nag}`);
                    }),
                ),
            );
        }),
    );
}


function BoardPane({
    game, currentPly, view, orientation, autoShapes,
    boardDests, onBoardMove,
    branchState, onSeek, onFlip,
    onBranchGoto, onBranchSave, onBranchExit,
}) {
    return h("main", { class: "board-pane" },
        branchState
            ? h(BranchBanner, {
                game, branchState,
                onGoto: onBranchGoto,
                onSave: onBranchSave,
                onExit: onBranchExit,
            })
            : null,
        h("div", { class: "board-and-bar review-view-board-row" },
            h("div", { class: "review-view-board-wrap" },
                h(ReviewBoard, {
                    fen: view.fen,
                    orientation,
                    lastMove: view.lastMove,
                    autoShapes,
                    dests: boardDests,
                    onMove: onBoardMove,
                }),
            ),
            h(EvalBar, { game, currentPly, branchState }),
        ),
        h("div", { class: "board-controls" },
            h("button", {
                type: "button", title: "Start (Home)",
                onClick: () => onSeek(0),
            }, "⏮"),
            h("button", {
                type: "button", title: "Previous (←)",
                onClick: () => onSeek(currentPly - 1),
            }, "◀"),
            h("span", { class: "ply-indicator" },
                `${currentPly} / ${game.moves.length}`),
            h("button", {
                type: "button", title: "Next (→)",
                onClick: () => onSeek(currentPly + 1),
            }, "▶"),
            h("button", {
                type: "button", title: "End (End)",
                onClick: () => onSeek(game.moves.length),
            }, "⏭"),
            h("button", {
                type: "button", title: "Flip board",
                onClick: onFlip,
            }, "↻"),
        ),
    );
}


function BranchBanner({ game, branchState, onGoto, onSave, onExit }) {
    const m = game.moves[branchState.startPly - 1];
    const label = m
        ? `${m.move_number}${m.side === "w" ? "." : "..."} (instead of ${m.san})`
        : `move ${branchState.startPly}`;
    const [saving, setSaving] = useState(false);
    return h("div", { class: "branch-banner" },
        h("span", { class: "branch-label" },
            `↳ Exploring variant from ${label}:`),
        h("span", { class: "branch-moves" },
            ...branchState.plies.map((p, i) => {
                const idx = i + 1;
                const cls = "branch-ply"
                    + (idx === branchState.position ? " current" : "");
                return h("span", {
                    class: cls,
                    "data-idx": idx,
                    key: `bp-${idx}`,
                    onClick: () => onGoto(idx),
                }, p.san);
            }),
        ),
        h("button", {
            type: "button", title: "Prev (←)",
            onClick: () => onGoto(branchState.position - 1),
        }, "◀"),
        h("button", {
            type: "button", title: "Next (→)",
            onClick: () => onGoto(branchState.position + 1),
        }, "▶"),
        h("button", {
            type: "button",
            class: "branch-save-btn",
            title: "Save as variation",
            disabled: saving,
            onClick: async () => {
                setSaving(true);
                try { await onSave(); }
                finally { setSaving(false); }
            },
        }, saving ? "Saving…" : "Save variation"),
        h("button", {
            type: "button",
            class: "btn-return",
            title: "Esc",
            onClick: onExit,
        }, "return to game"),
    );
}


function EvalBar({ game, currentPly, branchState }) {
    let cpWhite = 0;
    let labelText = "—";
    if (!branchState) {
        if (currentPly === 0) {
            labelText = "—";
        } else {
            const m = game.moves[currentPly - 1];
            if (m.eval_mate != null) {
                cpWhite = evalToWhiteCp(m.eval_cp, m.eval_mate, m.side);
                labelText = `${cpWhite > 0 ? "+" : "-"}M${Math.abs(m.eval_mate)}`;
            } else if (m.eval_cp != null) {
                cpWhite = evalToWhiteCp(m.eval_cp, m.eval_mate, m.side);
                const v = cpWhite / 100;
                labelText = (v >= 0 ? "+" : "") + v.toFixed(2);
            }
        }
    }
    const wc = winChance(cpWhite);
    return h("div", { class: "eval-bar-wrap" },
        h("div", { class: "eval-label" }, labelText),
        h("div", { class: "eval-bar" },
            h("div", {
                class: "eval-bar-fill",
                style: `height: ${(wc * 100).toFixed(2)}%;`,
            }),
        ),
    );
}


function DetailPane({
    game, currentPly, currentFen, branchState, orientation,
    liveAnalysis, liveAnalysisVersion,
    liveEngines, enginesVersion, availableEngineIds,
    collapsedEngines, onToggleEngine,
    activeEngines, onToggleEngineActive,
    showBestArrow, onToggleBestArrow,
    onEnterBranch, onReplay, onStartAnalyze, analyzeStatus,
    coachReview, coachLoading, coachCollapsed,
    onToggleCoachCollapsed, onGenerateCoach, onCoachClick,
}) {
    return h("aside", { class: "detail-pane" },
        h("div", { class: "detail-content" },
            branchState
                ? h("div", { class: "muted small branch-hint" },
                    "Exploring a branch. Use ←/→ or click moves; press Esc "
                    + "to return.")
                : null,
            h(PerMoveDetail, {
                game, currentPly,
                cacheKey: currentFen,
                isBranch: !!branchState,
                branchFen: currentFen,
                liveAnalysis, liveAnalysisVersion,
                liveEngines, enginesVersion, availableEngineIds,
                collapsedEngines, onToggleEngine,
                activeEngines, onToggleEngineActive,
                showBestArrow, onToggleBestArrow,
                onEnterBranch, onReplay,
                onStartAnalyze, analyzeStatus,
            }),
        ),
        h(EvalGraph, { game, currentPly, onSeek: onCoachClick }),
        h(StatsSummary, { game }),
        h(CoachReviewBlock, {
            game, coachReview, coachLoading, coachCollapsed,
            onToggleCollapsed: onToggleCoachCollapsed,
            onGenerate: onGenerateCoach,
            onCoachClick,
        }),
    );
}


function CoachReviewBlock({
    game, coachReview, coachLoading, coachCollapsed,
    onToggleCollapsed, onGenerate, onCoachClick,
}) {
    const text = coachReview && coachReview.review;
    const textRef = useRef(null);

    // Wire SAN clicks after each render of the body.
    useEffect(() => {
        const el = textRef.current;
        if (!el) return;
        const onClick = (e) => {
            const tgt = e.target;
            if (tgt && tgt.classList && tgt.classList.contains("coach-san")) {
                const ply = parseInt(tgt.dataset.ply, 10);
                if (Number.isFinite(ply)) onCoachClick(ply);
            }
        };
        el.addEventListener("click", onClick);
        return () => el.removeEventListener("click", onClick);
    }, [text, onCoachClick]);

    const cls = "coach-review-block" + (coachCollapsed ? " collapsed" : "");
    const btnLabel = coachLoading
        ? "Generating…"
        : (coachReview ? "Regenerate" : "Get review");

    let body = null;
    if (coachLoading) {
        body = h("div", { class: "coach-review-text" },
            "The coach is thinking… (~25-40s on first call after idle, "
            + "then ~10-15s)");
    } else if (text) {
        const html = annotateClickableSan(text, game.moves);
        body = h("div", {
            class: "coach-review-text",
            ref: textRef,
            dangerouslySetInnerHTML: { __html: html },
        });
    } else {
        body = null;
    }

    let meta = null;
    if (coachReview) {
        const when = new Date(coachReview.generated_at).toLocaleString();
        meta = h("div", { class: "coach-review-meta muted small" },
            `${coachReview.model || ""} · ${coachReview.persona || ""} · ${when}`);
    }

    return h("div", { class: cls },
        h("div", { class: "coach-review-header" },
            h("button", {
                type: "button",
                class: "coach-review-toggle",
                title: coachCollapsed ? "Show review" : "Hide review",
                "aria-label": "Show/hide coach review",
                onClick: onToggleCollapsed,
            }, coachCollapsed ? "▶" : "▼"),
            h("span", { class: "coach-review-title" }, "Coach review"),
            h("button", {
                type: "button",
                class: "coach-review-btn",
                disabled: coachLoading,
                onClick: onGenerate,
            }, btnLabel),
        ),
        body,
        meta,
    );
}


function annotateClickableSan(text, moves) {
    if (!moves || !moves.length) return escapeHtml(text);
    const numbered = new Map();
    const sanToPlies = new Map();
    for (const m of moves) {
        if (!m.san) continue;
        numbered.set(`${m.move_number}${m.side}`, m.ply);
        const stripped = stripSanDecorations(m.san);
        if (!sanToPlies.has(stripped)) sanToPlies.set(stripped, []);
        sanToPlies.get(stripped).push(m.ply);
    }
    const matches = [];

    let m;
    SAN_NUMBERED_RE.lastIndex = 0;
    while ((m = SAN_NUMBERED_RE.exec(text)) !== null) {
        const [full, num, dots, san] = m;
        const side = dots === "." ? "w" : (dots === "..." ? "b" : null);
        if (!side) continue;
        const ply = numbered.get(`${num}${side}`);
        if (ply == null) continue;
        const sanStart = m.index + full.length - san.length;
        matches.push({ start: sanStart, end: sanStart + san.length, ply });
    }

    let s;
    SAN_STANDALONE_RE.lastIndex = 0;
    while ((s = SAN_STANDALONE_RE.exec(text)) !== null) {
        const san = s[1];
        const prefix = s[0].length - san.length;
        const sanStart = s.index + prefix;
        const sanEnd = sanStart + san.length;
        if (matches.some(x => x.start < sanEnd && x.end > sanStart)) {
            SAN_STANDALONE_RE.lastIndex = sanEnd;
            continue;
        }
        const plies = sanToPlies.get(stripSanDecorations(san));
        if (!plies || plies.length !== 1) {
            SAN_STANDALONE_RE.lastIndex = sanEnd;
            continue;
        }
        matches.push({ start: sanStart, end: sanEnd, ply: plies[0] });
        SAN_STANDALONE_RE.lastIndex = sanEnd;
    }

    matches.sort((a, b) => a.start - b.start);
    let html = "";
    let pos = 0;
    for (const mt of matches) {
        if (mt.start < pos) continue;
        html += escapeHtml(text.slice(pos, mt.start));
        html += `<span class="coach-san" data-ply="${mt.ply}">`
              + `${escapeHtml(text.slice(mt.start, mt.end))}</span>`;
        pos = mt.end;
    }
    html += escapeHtml(text.slice(pos));
    return html;
}


function EvalGraph({ game, currentPly, onSeek }) {
    const moves = game.moves;
    if (!moves.length) {
        return h("svg", {
            class: "eval-graph eval-graph-side",
            preserveAspectRatio: "none",
            viewBox: `0 0 ${GRAPH_W} ${GRAPH_H}`,
        });
    }
    const xs = moves.map((_, i) => ((i + 0.5) / moves.length) * GRAPH_W);
    const ys = moves.map(m => {
        const w = evalToWhiteCp(m.eval_cp, m.eval_mate, m.side);
        const clamped = Math.max(-CP_CLAMP, Math.min(CP_CLAMP, w));
        const usable = GRAPH_H - 2 * GRAPH_PAD_Y;
        return GRAPH_PAD_Y + (usable / 2) - (clamped / CP_CLAMP) * (usable / 2);
    });

    const polyPoints =
        `0,${GRAPH_H / 2} `
        + xs.map((x, i) => `${x},${ys[i]}`).join(" ")
        + ` ${GRAPH_W},${ys[ys.length - 1]}`;
    const whiteShare =
        `0,${GRAPH_H} 0,${GRAPH_H / 2} `
        + xs.map((x, i) => `${x},${ys[i]}`).join(" ")
        + ` ${GRAPH_W},${ys[ys.length - 1]} ${GRAPH_W},${GRAPH_H}`;

    const tpSet = new Set(game.turning_points || []);
    const cursorX = currentPly > 0
        ? ((currentPly - 0.5) / moves.length) * GRAPH_W
        : null;

    return h("svg", {
        class: "eval-graph eval-graph-side",
        preserveAspectRatio: "none",
        viewBox: `0 0 ${GRAPH_W} ${GRAPH_H}`,
        onClick: (e) => {
            // Click handler at the SVG level — children inside fire too.
            const tgt = e.target;
            const ply = tgt && tgt.dataset && tgt.dataset.ply;
            if (ply) onSeek(parseInt(ply, 10));
        },
    },
        h("rect", { x: 0, y: 0, width: GRAPH_W, height: GRAPH_H,
            fill: "#1a1a1a" }),
        h("polygon", { points: whiteShare, fill: "#dadada", opacity: 0.85 }),
        h("polyline", {
            points: polyPoints, fill: "none",
            stroke: "#6c9ee0", "stroke-width": 1,
        }),
        h("line", {
            x1: 0, x2: GRAPH_W, y1: GRAPH_H / 2, y2: GRAPH_H / 2,
            stroke: "#2a2d32", "stroke-width": 0.5,
        }),
        ...moves.flatMap((m, i) => {
            const color = CLS_COLORS[m.classification] || "#666";
            const r = m.classification === "blunder"
                  || m.classification === "mistake" ? 4 : 2.5;
            const isTp = tpSet.has(m.ply);
            const tpTag = isTp ? " · turning point" : "";
            const cpTag = m.centipawn_loss != null
                ? ` · −${m.centipawn_loss}` : "";
            const clsTag = m.classification ? ` · ${m.classification}` : "";
            const title = `${m.move_number}${m.side === "w" ? "." : "..."}`
                + ` ${m.san}${clsTag}${cpTag}${tpTag}`;
            const out = [];
            if (isTp) {
                out.push(h("circle", {
                    key: `tp-${m.ply}`,
                    class: "eval-tp-ring",
                    cx: xs[i], cy: ys[i], r: 7,
                    fill: "none", stroke: "#6c9ee0",
                    "stroke-width": 1.5, opacity: 0.85,
                    "pointer-events": "none",
                }));
            }
            out.push(h("circle", {
                key: `pt-${m.ply}`,
                class: "eval-point",
                "data-ply": m.ply,
                cx: xs[i], cy: ys[i], r,
                fill: color,
                style: "cursor: pointer;",
            }, h("title", null, title)));
            return out;
        }),
        cursorX != null
            ? h("line", {
                x1: cursorX, x2: cursorX,
                y1: 0, y2: GRAPH_H,
                stroke: "#f0f3f7", "stroke-width": 1, opacity: 0.6,
            })
            : null,
    );
}


function StatsSummary({ game }) {
    const userMoves = game.moves.filter(m => m.by_user);
    const oppMoves = game.moves.filter(m => !m.by_user);
    const u = classificationCounts(userMoves);
    const o = classificationCounts(oppMoves);
    const perMove = accuraciesForGame(game.moves);
    const uAcc = aggregateAccuracy(perMove.filter(x => x.by_user));
    const oAcc = aggregateAccuracy(perMove.filter(x => !x.by_user));
    const userColor = game.user_color === "w" ? "White" : "Black";
    const oppColor = game.user_color === "w" ? "Black" : "White";
    const oppLabel = game.opponent_type || "Opponent";

    const row = (label, cls, uVal, oVal) =>
        h("div", { class: `stats-row ${cls}` },
            h("span", { class: "stats-label" }, label),
            h("span", { class: "stats-val" }, uVal),
            h("span", { class: "stats-val" }, oVal),
        );

    const accuracyLabel = h(Fragment, null,
        "Accuracy ",
        h("span", {
            class: "stats-info",
            title:
                "Lichess-style: each move's loss is measured as a drop "
                + "in winning chance (sigmoid of the engine eval), "
                + "converted to a per-move accuracy with an exponential "
                + "penalty, then aggregated as the mean of a "
                + "volatility-weighted average and a harmonic mean — so "
                + "a single blunder in a critical position dominates the "
                + "score rather than being diluted by quiet moves.",
            "aria-label": "Accuracy info",
        }, "ⓘ"),
    );

    return h("div", { class: "stats-summary" },
        h("div", { class: "stats-header" },
            h("span"),
            h("span", { class: "stats-name" },
                "You",
                h("br"),
                h("span", { class: "muted small" }, userColor),
            ),
            h("span", { class: "stats-name" },
                oppLabel,
                h("br"),
                h("span", { class: "muted small" }, oppColor),
            ),
        ),
        row(accuracyLabel, "stats-accuracy",
            uAcc != null ? uAcc.toFixed(1) + "%" : "—",
            oAcc != null ? oAcc.toFixed(1) + "%" : "—"),
        row("Best", "cls-best", u.best, o.best),
        row("Good", "cls-good", u.good, o.good),
        row("Inaccuracy", "cls-inaccuracy", u.inaccuracy, o.inaccuracy),
        row("Mistake", "cls-mistake", u.mistake, o.mistake),
        row("Blunder", "cls-blunder", u.blunder, o.blunder),
        u.scored < u.total
            ? h("div", { class: "muted small stats-note" },
                `${u.total - u.scored} user moves not yet analyzed`)
            : null,
    );
}


// Collapsible "card" for one engine in the analysis stack. Two click
// targets in the header:
//   - chevron (left) → expand/collapse the body (multipv lines)
//   - main bar (label + headline + right side) → toggle active/inactive,
//     which controls whether the engine is asked to compute at all
// Visual: active = full-opacity with accent border; inactive = muted.
function EngineSection({
    id, label, headline,
    isCollapsed, onToggleCollapsed,
    isActive, onToggleActive,
    children,
}) {
    return h("div", {
        class: "engine-section"
            + (isCollapsed ? " collapsed" : "")
            + (isActive ? " active" : " inactive"),
    },
        h("div", { class: "engine-section-header" },
            h("button", {
                type: "button",
                class: "engine-section-arrow-btn",
                title: isCollapsed ? "Show top lines" : "Hide top lines",
                "aria-expanded": String(!isCollapsed),
                onClick: (e) => {
                    e.stopPropagation();
                    onToggleCollapsed(id);
                },
            }, isCollapsed ? "▸" : "▾"),
            h("button", {
                type: "button",
                class: "engine-section-toggle",
                title: isActive
                    ? "Turn off " + label
                    : "Turn on " + label,
                "aria-pressed": String(!!isActive),
                onClick: () => onToggleActive(id),
            },
                h("span", { class: "engine-section-label" }, label),
                h("span", { class: "engine-section-headline" },
                    isActive ? headline : "off"),
            ),
        ),
        isCollapsed || !isActive
            ? null
            : h("div", { class: "engine-section-body" }, children),
    );
}


function PerMoveDetail({
    game, currentPly, cacheKey, isBranch, branchFen,
    liveAnalysis, liveAnalysisVersion,
    liveEngines, enginesVersion, availableEngineIds,
    collapsedEngines, onToggleEngine,
    activeEngines, onToggleEngineActive,
    showBestArrow, onToggleBestArrow, onEnterBranch, onReplay,
    onStartAnalyze, analyzeStatus,
}) {
    // In a branch there is no per-move row to read saved data from. In
    // mainline, m is the row for the move played at currentPly.
    const m = !isBranch && currentPly > 0
        ? game.moves[currentPly - 1] : null;
    const evalStr = m ? fmtEval(m.eval_cp, m.eval_mate) : null;
    const fenForBranch = isBranch
        ? branchFen
        : (m ? m.fen_before : fenAtPly(game, 0));

    // Multipv source priority. Saved post-game data (multipv_before first,
    // falling back to multipv) is the persisted single-line eval. The
    // live ladder fetches up to 3 lines, so we prefer it when it has
    // MORE lines than the saved data — otherwise we'd freeze the user
    // on the 1-line saved snapshot even after the deeper, wider live
    // result has landed. At ply 0 there is no per-move row, so only
    // the live ladder is relevant.
    let mpvData = null;
    let mpvSource = "none";   // 'saved' | 'live' | 'none'
    let mpvIsClickable = false;
    let mpvDepth = m ? m.eval_depth : null;
    let mpvStage = null;
    const savedMpv =
        (m && m.multipv_before && m.multipv_before.length && {
            data: m.multipv_before, depth: m.depth_before,
        })
        || (m && m.multipv && m.multipv.length && {
            data: m.multipv, depth: m.depth,
        })
        || null;
    const live = liveAnalysis.get(cacheKey);
    const liveMpv = (live && live.multipv && live.multipv.length)
        ? { data: live.multipv, depth: live.depth, stage: live.stage }
        : null;
    if (liveMpv && (!savedMpv || liveMpv.data.length > savedMpv.data.length)) {
        mpvSource = "live";
        mpvData = liveMpv.data;
        mpvDepth = liveMpv.depth;
        mpvStage = liveMpv.stage;
    } else if (savedMpv) {
        mpvSource = "saved";
        mpvIsClickable = true;
        mpvData = savedMpv.data;
        if (savedMpv.depth != null) mpvDepth = savedMpv.depth;
    } else if (liveMpv) {
        mpvSource = "live";
        mpvData = liveMpv.data;
        mpvDepth = liveMpv.depth;
        mpvStage = liveMpv.stage;
    }
    // liveAnalysisVersion is referenced so the linter doesn't complain
    // and so future readers know we read liveAnalysis indirectly.
    void liveAnalysisVersion;

    const haveBest = !!(m && (
        (m.best_move_before_uci && m.best_move_before_uci.length >= 4)
        || (m.best_move_uci && m.best_move_uci.length >= 4)));
    const gameAlreadyAnalyzed =
        game.moves.some(mv => mv.classification != null);
    const analyzeRunning = analyzeStatus
        && (analyzeStatus.status === "running"
            || analyzeStatus.status === "starting");

    // Stockfish stack section — wraps the existing mpv body and surfaces
    // a header line readable when collapsed (eval + depth + stage tag).
    const sfTop = (mpvData && mpvData[0]) || null;
    const sfTopEval = sfTop ? fmtEval(sfTop.eval_cp, sfTop.eval_mate) : null;
    const sfHeadlineParts = [];
    if (sfTopEval) sfHeadlineParts.push(sfTopEval);
    if (mpvDepth) sfHeadlineParts.push(`d${mpvDepth}`);
    if (mpvSource === "live" && mpvStage)
        sfHeadlineParts.push(`${mpvStage}${mpvStage === "Deep" ? "" : "…"}`);
    const sfHeadline = sfHeadlineParts.length
        ? sfHeadlineParts.join(" · ")
        : (m && m.best_move_uci ? "best move only" : "no analysis");

    const sfBody = mpvData
        ? h(Fragment, null,
            mpvSource === "live"
                ? null
                : h("div", { class: "mpv-title mpv-title-inline" },
                    "Click a line to explore."),
            ...mpvData.map((line, idx) => {
                const v = fmtEval(line.eval_cp, line.eval_mate);
                const pv = line.pv && line.pv.length
                    ? line.pv : (line.pv_san || []);
                const pvText = pv.length ? pv.join(" ") : "";
                const moveLabel = line.move_san || line.move_uci || "";
                const cls = mpvIsClickable ? "mpv-line clickable" : "mpv-line";
                return h("div", {
                    class: cls,
                    key: `mpv-${idx}`,
                    onClick: () => {
                        if (!mpvIsClickable) return;
                        const uciPv = line.pv || [];
                        if (!uciPv.length) return;
                        onEnterBranch(currentPly, fenForBranch, uciPv);
                    },
                },
                    h("span", { class: "mpv-rank" }, `${idx + 1}.`),
                    h("span", { class: "mpv-move" }, moveLabel),
                    h("span", { class: "mpv-eval" }, v),
                    h("span", { class: "mpv-pv" }, pvText),
                );
            }),
        )
        : (m && m.best_move_uci
            ? h("div", { class: "mpv-line" },
                h("span", { class: "mpv-move" }, m.best_move_uci))
            : h("div", { class: "muted small" }, "No analysis yet."));

    const sfCollapsed = collapsedEngines && collapsedEngines.has("stockfish");
    const sfActive = activeEngines && activeEngines.has("stockfish");
    const stockfishSection = h(EngineSection, {
        id: "stockfish",
        label: "Stockfish",
        headline: sfHeadline,
        isCollapsed: sfCollapsed,
        onToggleCollapsed: onToggleEngine,
        isActive: sfActive,
        onToggleActive: onToggleEngineActive,
    }, sfBody);

    // Dynamic sections — one card per engine ID surfaced by the backend
    // (Maia rating, the strongest installed Leela tier, …). The card is
    // rendered for every available engine; only ACTIVE ones actually
    // fetch and show body content.
    void enginesVersion;  // dep is consumed via liveEngines.get below
    const bucketForKey = liveEngines && liveEngines.get
        ? liveEngines.get(cacheKey)
        : null;
    const dynamicSections = (availableEngineIds || []).map((engineId) => {
        const entry = bucketForKey && bucketForKey.get
            ? bucketForKey.get(engineId)
            : null;
        const label = entry && entry.label
            ? entry.label
            : defaultEngineLabel(engineId);
        const isMaia = engineId.startsWith("maia:");
        const isCollapsed = collapsedEngines
            && collapsedEngines.has(engineId);
        const isActive = activeEngines && activeEngines.has(engineId);
        // Headline: top eval + depth for real-eval engines, or the
        // predicted SAN for Maia (no eval). Loading placeholder while
        // we wait for the network round-trip.
        let headline;
        let body;
        if (!entry) {
            headline = "computing…";
            body = h("div", { class: "muted small" }, "Awaiting analysis.");
        } else if (entry.error) {
            headline = "unavailable";
            body = h("div", { class: "muted small" }, entry.error);
        } else if (!entry.multipv || !entry.multipv.length) {
            headline = "no moves";
            body = h("div", { class: "muted small" }, "Engine returned nothing.");
        } else {
            const top = entry.multipv[0];
            if (isMaia) {
                headline = top.move_san || top.move_uci || "—";
            } else {
                const parts = [fmtEval(top.eval_cp, top.eval_mate)];
                if (entry.depth) parts.push(`d${entry.depth}`);
                headline = parts.join(" · ");
            }
            body = h(Fragment, null,
                ...entry.multipv.map((line, idx) => {
                    const v = isMaia ? "—" : fmtEval(line.eval_cp, line.eval_mate);
                    const pv = line.pv && line.pv.length
                        ? line.pv : (line.pv_san || []);
                    const pvText = pv.length ? pv.join(" ") : "";
                    const moveLabel = line.move_san || line.move_uci || "";
                    // The exploration branch only makes sense for engines
                    // that returned a real PV (Stockfish/Leela). Maia's
                    // "PV" is a single ply, so clicking it would just
                    // play the predicted move — not useful as a branch.
                    const clickable = !isMaia && pv.length > 0;
                    return h("div", {
                        class: "mpv-line" + (clickable ? " clickable" : ""),
                        key: `${engineId}-${idx}`,
                        onClick: () => {
                            if (!clickable) return;
                            onEnterBranch(currentPly, fenForBranch, pv);
                        },
                    },
                        h("span", { class: "mpv-rank" }, `${idx + 1}.`),
                        h("span", { class: "mpv-move" }, moveLabel),
                        h("span", { class: "mpv-eval" }, v),
                        h("span", { class: "mpv-pv" },
                            isMaia ? "(predicted human move)" : pvText),
                    );
                }),
            );
        }
        return h(EngineSection, {
            id: engineId,
            key: engineId,
            label,
            headline,
            isCollapsed,
            onToggleCollapsed: onToggleEngine,
            isActive,
            onToggleActive: onToggleEngineActive,
        }, body);
    });

    const engineStack = h("div", { class: "engine-stack" },
        stockfishSection,
        ...dynamicSections,
    );

    return h(Fragment, null,
        m
            ? h("div", { class: "detail-move-line" },
                h("span", { class: "ply-num" },
                    `${m.move_number}${m.side === "w" ? "." : "..."}`),
                h("span", {
                    class: `move-played cls-${m.classification || "unknown"}`,
                }, m.san),
                m.classification
                    ? h("span", { class: `badge cls-${m.classification}` },
                        m.classification)
                    : null,
                m.by_user ? h("span", { class: "user-tag" }, "you") : null,
            )
            : h("div", { class: "detail-move-line muted" },
                isBranch ? "exploring branch" : "starting position"),
        m
            ? h("div", { class: "detail-eval" },
                "eval after: ",
                h("strong", null, evalStr),
                m.engine
                    ? h("div", { class: "muted small" },
                        `${m.engine} d${m.eval_depth || "?"}`)
                    : null,
            )
            : null,
        m && m.centipawn_loss != null
            ? h("div", null, "cp_loss: ",
                h("strong", null, m.centipawn_loss))
            : null,
        m && m.phase ? h("div", { class: "phase" }, m.phase) : null,
        engineStack,
        !isBranch && haveBest
            ? h("label", { class: "best-toggle" },
                h("input", {
                    type: "checkbox",
                    checked: showBestArrow,
                    onChange: (e) => onToggleBestArrow(e.target.checked),
                }),
                "Show best move arrow",
            )
            : null,
        !isBranch && !gameAlreadyAnalyzed
            ? h("div", { class: "analyze-game-block" },
                h("button", {
                    type: "button",
                    class: "analyze-game-btn",
                    disabled: analyzeRunning,
                    onClick: onStartAnalyze,
                }, analyzeRunning
                    ? "⚙ Analyzing…"
                    : "⚙ Analyze game (best/good/blunder badges)"),
                h("div", { class: "muted small" },
                    "Runs Stockfish on every position. "
                    + "Takes a few seconds; you can keep navigating "
                    + "while it works."),
            )
            : null,
        !isBranch
            ? h("div", { class: "replay-block" },
                h("button", {
                    type: "button",
                    class: "replay-btn",
                    onClick: onReplay,
                }, "▶ Replay from this position vs engine"),
                h("div", { class: "muted small replay-hint" },
                    "To try a different move on a blunder, "
                    + "step back one ply first."),
            )
            : null,
    );
}


function AnnotationMenu({ menu, onClose, onSave }) {
    const initialNag = menu.ann && menu.ann.nags && menu.ann.nags[0];
    const initialComment = (menu.ann && menu.ann.comment) || "";
    const [pendingNag, setPendingNag] = useState(
        initialNag != null ? initialNag : null);
    const [comment, setComment] = useState(initialComment);
    const menuRef = useRef(null);

    // Position the popup near the anchor.
    const [pos, setPos] = useState({ top: 0, left: 0 });
    useEffect(() => {
        const anchor = menu.anchorEl;
        if (!anchor) return;
        const rect = anchor.getBoundingClientRect();
        const top = Math.min(window.innerHeight - 220, rect.bottom + 4);
        const left = Math.min(window.innerWidth - 280, rect.left);
        setPos({
            top: top + window.scrollY,
            left: left + window.scrollX,
        });
    }, [menu]);

    useEffect(() => {
        function onDocClick(e) {
            if (menuRef.current && !menuRef.current.contains(e.target)) {
                onClose();
            }
        }
        // Defer so the click that opened the menu doesn't immediately
        // close it.
        const t = setTimeout(
            () => document.addEventListener("click", onDocClick, true),
            0);
        return () => {
            clearTimeout(t);
            document.removeEventListener("click", onDocClick, true);
        };
    }, [onClose]);

    const nagBtns = [3, 1, 5, 6, 2, 4];

    return h("div", {
        class: "annotation-menu",
        ref: menuRef,
        style: `top: ${pos.top}px; left: ${pos.left}px;`,
    },
        h("div", { class: "annotation-menu-title" },
            `Annotate move ${menu.ply}`),
        h("div", { class: "annotation-nag-row" },
            ...nagBtns.map(n => h("button", {
                key: `nag-${n}`,
                class: "nag-btn" + (n === pendingNag ? " active" : ""),
                title: NAG_GLYPHS[n],
                onClick: () => setPendingNag(n),
            }, NAG_GLYPHS[n])),
            h("button", {
                class: "nag-btn nag-clear",
                title: "Clear NAG",
                onClick: () => setPendingNag(0),
            }, "✕"),
        ),
        h("textarea", {
            class: "annotation-comment",
            rows: 3,
            placeholder: "Comment (optional)",
            value: comment,
            onInput: (e) => setComment(e.target.value),
        }),
        h("div", { class: "annotation-menu-actions" },
            h("button", {
                class: "annotation-cancel",
                onClick: onClose,
            }, "Cancel"),
            h("button", {
                class: "annotation-save primary",
                onClick: () => onSave(menu.ply, pendingNag, comment),
            }, "Save"),
        ),
    );
}
