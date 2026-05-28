// Explore view — migrated to Preact for the new shell.
//
// Mirrors the CORE of the legacy /explore page (frontend/explore.js):
//   - Interactive board (drag-to-move) with linear move history.
//   - Live engine analysis via POST /api/explore/analyze, debounced after
//     every position change so a rapid sequence of drags doesn't saturate
//     Stockfish — only the last fen kicks off a real request.
//   - A request token invalidates stale results (the user can already
//     have advanced 3 plies past the position whose analysis comes back).
//   - Linear history pane (no branches): pushing a move from any ply
//     truncates the forward tail, matching the legacy behaviour.
//   - Click an engine line → push its first move into the history.
//   - Navigation: ⏮ Start, ◀ Prev, ▶ Next, ⏭ End, ↻ Flip, Reset, plus
//     ← / → / Home / End keyboard shortcuts (suppressed when typing in
//     the FEN input).
//   - FEN setter: textarea + Apply button. Bad FENs report inline.
//
// EXPLICITLY OUT OF SCOPE for this migration (deferred to M3c.2):
//   - Setup mode piece-editor button is wired (PositionEditor in v1.0.46).
//   - Progressive analysis ladder (quick → balanced → deep). The legacy
//     ladder is a nice-to-have UX touch; here we run a single depth-18
//     analysis per position to keep the migration tight. Adding the
//     ladder back is a swap inside runAnalyze().
//
// Multi-engine compare (added later): Stockfish stays always-on via
// /api/explore/analyze. Maia/Lc0/Komodo are surfaced as additional cards
// in the same engine stack pattern used in Review (review.js). Each card
// is opt-in — toggle "on" to start streaming evals via
// /api/analysis/multi-engine-stream.

import { h, Fragment } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { Chess } from "chess.js";

import { InteractiveBoard } from "../components/board.js";
import { PositionEditor } from "../components/position-editor.js";
import { SaveToRepertoireDialog } from "../components/save-to-rep-dialog.js";


// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const ANALYZE_ENDPOINT = "/api/explore/analyze";
const ANALYZE_DEBOUNCE_MS = 250;   // legacy uses ~200–300ms between drags
const ANALYZE_DEPTH = 18;
const ANALYZE_MULTIPV = 3;
// The InteractiveBoard fills its parent (.explore-view-board) which is
// sized by CSS; passing size=null lets it grow with the window.
const BOARD_SIZE = null;


// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function fmtEval(cp, mate) {
    if (mate != null) return `#${mate}`;
    if (cp == null) return "—";
    const v = cp / 100;
    return (v >= 0 ? "+" : "") + v.toFixed(2);
}

function squaresFromUci(uci) {
    if (!uci || uci.length < 4) return null;
    return [uci.slice(0, 2), uci.slice(2, 4)];
}

function turnColor(chess) {
    return chess.turn() === "w" ? "white" : "black";
}

// Replay UCIs into a fresh Chess so each goTo() reconstructs cleanly.
// chess.js's undo() works but linear replay is dirt cheap and avoids
// state divergence bugs.
function chessFromHistory(history, upToPly, startFen) {
    const chess = startFen ? new Chess(startFen) : new Chess();
    for (let i = 0; i < upToPly && i < history.length; i++) {
        const uci = history[i].uci;
        chess.move({
            from: uci.slice(0, 2),
            to: uci.slice(2, 4),
            promotion: uci.slice(4) || undefined,
        });
    }
    return chess;
}

// Mirror of backend `_engine_label`. Used for the loading state before
// the first event lands and gives us the server-provided label.
function defaultEngineLabel(engineId) {
    if (engineId === "stockfish") return "Stockfish";
    if (engineId === "komodo") return "Komodo";
    if (engineId.startsWith("leela:"))
        return `Leela (${engineId.slice("leela:".length)})`;
    if (engineId.startsWith("maia:"))
        return `Maia ${engineId.slice("maia:".length)}`;
    return engineId;
}

function sanForUciInFen(uci, fen) {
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


// ---------------------------------------------------------------------------
// Top-level view
// ---------------------------------------------------------------------------

export function ExploreView({ tab }) { // eslint-disable-line no-unused-vars
    // The "starting" FEN for the current line — null = standard start.
    // Changing this (via Apply FEN or Reset) wipes the history.
    const [startFen, setStartFen] = useState(null);

    // history: linear list of plies played from startFen.
    //   { ply: 1-based, san, uci, fen }
    const [history, setHistory] = useState([]);

    // currentPly: -1 = starting position, 0 = after history[0], etc.
    // (Legacy explore.js uses 0 = start; we use -1 to keep arithmetic
    // sane: currentPly === history.length - 1 means "at the tip".)
    const [currentPly, setCurrentPly] = useState(-1);

    // Board state derived from history + currentPly.
    const [fen, setFen] = useState(new Chess().fen());
    const [lastMove, setLastMove] = useState(null);
    const [orientation, setOrientation] = useState("white");
    // Bump this whenever the board needs a forced resync — chessground
    // animates illegal-move attempts optimistically and won't snap back
    // on its own if the React fen prop is unchanged. We pass syncEpoch
    // to InteractiveBoard, which re-applies the current fen on bump.
    const [syncEpoch, setSyncEpoch] = useState(0);

    // Engine analysis for the currently-displayed position.
    //   { loading: bool, data: AnalyzeResponse | null, error: string | null }
    const [analysis, setAnalysis] = useState({ loading: true, data: null, error: null });

    // FEN setter UI state.
    const [fenInput, setFenInput] = useState("");

    // Save-to-repertoire dialog state. null = closed; {cards, title}
    // when open. Computed at trigger time so it captures the history
    // snapshot the user clicked from (not whatever ply they navigate
    // to while the dialog is open).
    const [saveToRepDialog, setSaveToRepDialog] = useState(null);
    const [saveStatus, setSaveStatus] = useState("");
    const [fenError, setFenError] = useState("");
    const [editorOpen, setEditorOpen] = useState(false);

    // Async lifecycle.
    const aliveRef = useRef(true);
    useEffect(() => () => { aliveRef.current = false; }, []);

    // Token + AbortController for analyze requests so a stale response can't
    // overwrite a fresher one. Bumped on every new analyze() invocation.
    const analyzeTokenRef = useRef(0);
    const analyzeAbortRef = useRef(null);
    const analyzeTimerRef = useRef(null);

    // ---- Multi-engine stack -----------------------------------------------
    // One-shot capability probe: which extra engines (Maia/Lc0/Komodo) are
    // actually installed. Drives which cards appear in the stack.
    const [enginesStatus, setEnginesStatus] = useState(null);

    // UI state for the stack:
    //   - collapsed: header-only vs. open card
    //   - active:    is the engine actually being asked to compute?
    // Persisted under explore-specific keys so review.js and explore.js
    // don't fight over the same set.
    const COLLAPSED_KEY = "explore.collapsedEngines";
    const ACTIVE_KEY = "explore.activeEngines";
    const [collapsedEngines, setCollapsedEngines] = useState(() => {
        try {
            const raw = localStorage.getItem(COLLAPSED_KEY);
            if (raw) return new Set(JSON.parse(raw));
        } catch { /* fall through */ }
        // Every engine starts collapsed except Stockfish (the one card
        // the user has always seen open in explore).
        return new Set(["maia", "leela", "komodo",
            "maia:1100", "maia:1500", "maia:1900",
            "leela:small", "leela:medium", "leela:big"]);
    });
    const [activeEngines, setActiveEngines] = useState(() => {
        try {
            const raw = localStorage.getItem(ACTIVE_KEY);
            if (raw) return new Set(JSON.parse(raw));
        } catch { /* fall through */ }
        // Default: only Stockfish active. Maia/Lc0/Komodo are opt-in so
        // we don't fire requests on every drag for engines the user
        // didn't ask for.
        return new Set(["stockfish"]);
    });
    function toggleEngineCollapsed(id) {
        setCollapsedEngines((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next])); }
            catch { /* private mode */ }
            return next;
        });
    }
    function toggleEngineActive(id) {
        setActiveEngines((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            try { localStorage.setItem(ACTIVE_KEY, JSON.stringify([...next])); }
            catch { /* private mode */ }
            return next;
        });
    }

    // liveEngines: Map<fen, Map<engineId, entry>>. Cached across plies so
    // walking back to a position we already analyzed shows results
    // instantly. enginesVersion is a render-bump because we mutate a ref
    // and React can't see that.
    const liveEnginesRef = useRef(new Map());
    const [enginesVersion, setEnginesVersion] = useState(0);
    const enginesTokenRef = useRef(0);

    // One-shot fetch of which engines are installed.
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

    // Same heuristic as review.js: one card per kind, picking the strongest
    // installed variant for Maia/Leela so we don't clutter the stack with
    // every rating bucket.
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

    const dynamicEngineIds = useMemo(
        () => availableEngineIds.filter((id) => activeEngines.has(id)),
        [availableEngineIds, activeEngines],
    );
    const dynamicEnginesKey = dynamicEngineIds.join(",");

    // Compute the side to move for the displayed position. This is derived
    // from the fen and is what determines `movableColor`.
    const sideToMove = useMemo(() => {
        // fen is " ... w ..." or " ... b ..." — second field.
        const parts = (fen || "").split(" ");
        return parts[1] === "b" ? "black" : "white";
    }, [fen]);

    // -----------------------------------------------------------------------
    // Apply a "new position" — wraps board sync + history replay + analyze.
    // -----------------------------------------------------------------------

    function applyPosition(nextHistory, nextPly, nextStartFen) {
        const chess = chessFromHistory(nextHistory, nextPly + 1, nextStartFen);
        const newFen = chess.fen();
        const lm = nextPly >= 0 ? squaresFromUci(nextHistory[nextPly].uci) : null;
        setHistory(nextHistory);
        setCurrentPly(nextPly);
        setStartFen(nextStartFen);
        setFen(newFen);
        setLastMove(lm);
        scheduleAnalyze(newFen);
    }

    // -----------------------------------------------------------------------
    // Engine analysis with debounce + cancellation
    // -----------------------------------------------------------------------

    function scheduleAnalyze(forFen) {
        // Bump the token immediately so any in-flight response is invalidated
        // even before the debounce timer fires.
        const token = ++analyzeTokenRef.current;
        if (analyzeAbortRef.current) {
            analyzeAbortRef.current.abort();
            analyzeAbortRef.current = null;
        }
        if (analyzeTimerRef.current) {
            clearTimeout(analyzeTimerRef.current);
        }
        // Mirror review.js: when Stockfish is toggled off the user has
        // explicitly opted out of running it. Don't burn CPU + bandwidth
        // for a card whose body won't render anyway.
        if (!activeEngines.has("stockfish")) {
            setAnalysis({ loading: false, data: null, error: null });
            return;
        }
        setAnalysis({ loading: true, data: null, error: null });
        analyzeTimerRef.current = setTimeout(() => {
            runAnalyze(forFen, token);
        }, ANALYZE_DEBOUNCE_MS);
    }

    async function runAnalyze(forFen, token) {
        const controller = new AbortController();
        analyzeAbortRef.current = controller;
        try {
            const res = await fetch(ANALYZE_ENDPOINT, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    fen: forFen,
                    depth: ANALYZE_DEPTH,
                    multipv: ANALYZE_MULTIPV,
                }),
                signal: controller.signal,
            });
            if (token !== analyzeTokenRef.current || !aliveRef.current) return;
            if (!res.ok) {
                const txt = await res.text();
                throw new Error(txt || `HTTP ${res.status}`);
            }
            const data = await res.json();
            if (token !== analyzeTokenRef.current || !aliveRef.current) return;
            setAnalysis({ loading: false, data, error: null });
        } catch (err) {
            if (err.name === "AbortError") return;
            if (token !== analyzeTokenRef.current || !aliveRef.current) return;
            setAnalysis({ loading: false, data: null, error: err.message || String(err) });
        }
    }

    // Kick off the first analysis on mount.
    useEffect(() => {
        scheduleAnalyze(fen);
        return () => {
            if (analyzeTimerRef.current) clearTimeout(analyzeTimerRef.current);
            if (analyzeAbortRef.current) analyzeAbortRef.current.abort();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Re-schedule when the user turns Stockfish back on — otherwise the
    // section would stay empty until the next position change.
    const sfActive = activeEngines.has("stockfish");
    useEffect(() => {
        if (sfActive && !analysis.data && !analysis.loading) {
            scheduleAnalyze(fen);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [sfActive]);

    // -----------------------------------------------------------------------
    // Multi-engine streaming (Maia / Lc0 / Komodo). Mirrors the review.js
    // pattern — one /multi-engine-stream call per (fen, active-set), with
    // a debounce so rapid piece drags don't spawn a request per ply. Each
    // SSE event lands in liveEnginesRef cached by fen.
    // -----------------------------------------------------------------------

    useEffect(() => {
        if (!dynamicEngineIds.length) return;
        const myFen = fen;
        const cached = liveEnginesRef.current.get(myFen) || new Map();
        const missing = dynamicEngineIds.filter((id) => !cached.has(id));
        if (!missing.length) return;

        const myToken = ++enginesTokenRef.current;
        const controller = new AbortController();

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
                    move_san: sanForUciInFen(line.move_uci, myFen),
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
            if (myFen === fen) setEnginesVersion((v) => v + 1);
        }

        const timer = setTimeout(() => {
            (async () => {
                let res;
                try {
                    res = await fetch("/api/analysis/multi-engine-stream", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            fen: myFen,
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
                            const dataLines = raw.split("\n")
                                .filter((l) => l.startsWith("data:"))
                                .map((l) => l.slice(5).trimStart());
                            if (!dataLines.length) continue;
                            const payload = dataLines.join("\n");
                            if (!payload || payload === "{}") continue;
                            try { applyEvent(JSON.parse(payload)); }
                            catch { /* malformed line */ }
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
    }, [fen, dynamicEnginesKey]);

    // -----------------------------------------------------------------------
    // User actions
    // -----------------------------------------------------------------------

    // Push a UCI move from the *current* position. Truncates any forward
    // tail of the history (linear-only model — no branches).
    function pushMove(uci) {
        const chess = chessFromHistory(history, currentPly + 1, startFen);
        let mv;
        try {
            mv = chess.move({
                from: uci.slice(0, 2),
                to: uci.slice(2, 4),
                promotion: uci.slice(4) || undefined,
            });
        } catch {
            return false;
        }
        if (!mv) return false;
        const truncated = history.slice(0, currentPly + 1);
        const entry = {
            ply: truncated.length + 1,
            san: mv.san,
            uci: mv.from + mv.to + (mv.promotion || ""),
            fen: chess.fen(),
        };
        const nextHistory = [...truncated, entry];
        applyPosition(nextHistory, nextHistory.length - 1, startFen);
        return true;
    }

    function onUserMove(orig, dest) {
        // Promotion check: chess.js will throw if we omit promotion on a
        // pawn-to-last-rank move, so detect and prompt like the legacy view.
        const chess = chessFromHistory(history, currentPly + 1, startFen);
        const piece = chess.get(orig);
        let promo = "";
        if (piece && piece.type === "p") {
            const lastRank = piece.color === "w" ? "8" : "1";
            if (dest[1] === lastRank) {
                const choice = (window.prompt("Promote to (q/r/b/n)?", "q") || "q").toLowerCase();
                promo = ["q", "r", "b", "n"].includes(choice) ? choice : "q";
            }
        }
        const ok = pushMove(orig + dest + promo);
        if (!ok) {
            // Illegal — snap board back to the current position. The fen
            // state is unchanged but we need to nudge InteractiveBoard to
            // re-apply it because chessground already animated the piece
            // to its new square optimistically. Bumping syncEpoch forces
            // a re-set even when the fen prop didn't change.
            const current = chessFromHistory(history, currentPly + 1, startFen).fen();
            setFen(current);
            setSyncEpoch((e) => e + 1);
        }
    }


    function goTo(targetPly) {
        let next = targetPly;
        if (next < -1) next = -1;
        if (next > history.length - 1) next = history.length - 1;
        if (next === currentPly) return;
        applyPosition(history, next, startFen);
    }

    function flipBoard() {
        setOrientation((o) => (o === "white" ? "black" : "white"));
    }

    function resetBoard() {
        applyPosition([], -1, null);
    }

    function applyFen() {
        const raw = (fenInput || "").trim();
        if (!raw) {
            setFenError("Paste a FEN first.");
            return;
        }
        try {
            // chess.js validates the FEN by attempting to load it.
            new Chess(raw);
        } catch (err) {
            setFenError(`Invalid FEN: ${err.message || err}`);
            return;
        }
        setFenError("");
        setFenInput("");
        applyPosition([], -1, raw);
    }

    // -----------------------------------------------------------------------
    // Keyboard shortcuts
    // -----------------------------------------------------------------------

    useEffect(() => {
        function onKey(e) {
            // Ignore when the user is typing in any text input — the FEN
            // textarea is the most obvious case but be defensive.
            const tag = e.target && e.target.tagName;
            if (tag === "INPUT" || tag === "TEXTAREA" || (e.target && e.target.isContentEditable)) {
                return;
            }
            if (e.key === "ArrowLeft") {
                e.preventDefault();
                goTo(currentPly - 1);
            } else if (e.key === "ArrowRight") {
                e.preventDefault();
                goTo(currentPly + 1);
            } else if (e.key === "Home") {
                e.preventDefault();
                goTo(-1);
            } else if (e.key === "End") {
                e.preventDefault();
                goTo(history.length - 1);
            }
        }
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [currentPly, history.length, history, startFen]);

    // -----------------------------------------------------------------------
    // Render
    // -----------------------------------------------------------------------

    const plyIndicator = `${currentPly + 1} / ${history.length}`;

    function openSaveToRep() {
        // Build the bulk-cards payload from history[0..currentPly]. fenBefore
        // of card[i] is the FEN *before* the move was played — either the
        // root startFen or the previous ply's resulting FEN.
        const slice = history.slice(0, currentPly + 1);
        if (slice.length === 0) return;
        const rootFen = startFen || new Chess().fen();
        const cards = slice.map((entry, i) => ({
            fen: i === 0 ? rootFen : slice[i - 1].fen,
            expected_move_uci: entry.uci,
        }));
        setSaveToRepDialog({ cards });
    }

    return h("div", { class: "explore-view" },
        editorOpen
            ? h(PositionEditor, {
                initialFen: fen,
                orientation,
                onCancel: () => setEditorOpen(false),
                onApply: (newFen) => {
                    // Same path as Apply FEN: drop history, seed startFen
                    // with the editor's output. Runs analyze for free
                    // because applyPosition triggers the analyze effect.
                    applyPosition([], -1, newFen);
                    setEditorOpen(false);
                },
            })
            : null,
        saveToRepDialog
            ? h(SaveToRepertoireDialog, {
                cards: saveToRepDialog.cards,
                title: `Save ${saveToRepDialog.cards.length}-move line to repertoire`,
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
                history,
                currentPly,
                onClickPly: goTo,
                onSaveToRep: openSaveToRep,
            }),
            h(BoardPane, {
                fen,
                orientation,
                movableColor: sideToMove,
                lastMove,
                syncEpoch,
                onMove: onUserMove,
                onStart: () => goTo(-1),
                onPrev: () => goTo(currentPly - 1),
                onNext: () => goTo(currentPly + 1),
                onEnd: () => goTo(history.length - 1),
                onFlip: flipBoard,
                onReset: resetBoard,
                onEdit: () => setEditorOpen(true),
                plyIndicator,
                canBack: currentPly > -1,
                canForward: currentPly < history.length - 1,
            }),
            h(DetailPane, {
                analysis,
                fenInput,
                setFenInput,
                onApplyFen: applyFen,
                fenError,
                currentFen: fen,
                onPlayLine: (uci) => pushMove(uci),
                availableEngineIds,
                collapsedEngines,
                onToggleEngine: toggleEngineCollapsed,
                activeEngines,
                onToggleEngineActive: toggleEngineActive,
                liveEngines: liveEnginesRef.current,
                enginesVersion,
            }),
        ),
    );
}


// ---------------------------------------------------------------------------
// Subcomponents
// ---------------------------------------------------------------------------

function MovesPane({ history, currentPly, onClickPly, onSaveToRep }) {
    const canSave = currentPly >= 0;  // need at least one ply
    return h("aside", { class: "moves-pane" },
        h("div", { class: "moves-pane-header" },
            h("span", { class: "muted" }, "Move history"),
            h("button", {
                type: "button",
                class: "moves-pane-save",
                title: canSave
                    ? "Save current line to a repertoire"
                    : "Play a move first",
                onClick: onSaveToRep,
                disabled: !canSave,
            }, "💾 Save to rep"),
        ),
        h("ol", { class: "review-moves" },
            history.length === 0
                ? h("li", { class: "muted", style: "border-left-color: transparent;" }, "No moves yet")
                : history.map((m, i) => {
                    const moveNum = Math.floor(i / 2) + 1;
                    const dot = i % 2 === 0 ? "." : "...";
                    const cls = i === currentPly ? "current" : "";
                    return h("li", {
                        key: `${i}-${m.uci}`,
                        class: cls,
                        onClick: () => onClickPly(i),
                        style: "cursor: pointer;",
                    },
                        h("span", { class: "ply-num" }, `${moveNum}${dot}`),
                        h("span", { class: "move-label" }, m.san),
                        h("span", { class: "cpl" }, ""),
                    );
                }),
        ),
    );
}

function BoardPane({
    fen, orientation, movableColor, lastMove, onMove, syncEpoch,
    onStart, onPrev, onNext, onEnd, onFlip, onReset, onEdit,
    plyIndicator, canBack, canForward,
}) {
    return h("main", { class: "board-pane" },
        h(InteractiveBoard, {
            fen,
            orientation,
            size: BOARD_SIZE,
            movableColor,
            lastMove,
            syncEpoch,
            onMove,
        }),
        h("div", { class: "board-controls" },
            h("button", { type: "button", title: "Start (Home)", onClick: onStart, disabled: !canBack }, "⏮"),
            h("button", { type: "button", title: "Previous (←)", onClick: onPrev, disabled: !canBack }, "◀"),
            h("span", { class: "ply-indicator" }, plyIndicator),
            h("button", { type: "button", title: "Next (→)", onClick: onNext, disabled: !canForward }, "▶"),
            h("button", { type: "button", title: "End (End)", onClick: onEnd, disabled: !canForward }, "⏭"),
            h("button", { type: "button", title: "Flip board", onClick: onFlip }, "↻"),
            h("button", { type: "button", title: "Reset to starting position", onClick: onReset }, "Reset"),
            h("button", { type: "button", title: "Edit position from scratch", onClick: onEdit }, "✎ Edit"),
        ),
    );
}

function DetailPane({
    analysis,
    fenInput,
    setFenInput,
    onApplyFen,
    fenError,
    currentFen,
    onPlayLine,
    availableEngineIds,
    collapsedEngines,
    onToggleEngine,
    activeEngines,
    onToggleEngineActive,
    liveEngines,
    enginesVersion,
}) {
    return h("aside", { class: "detail-pane" },
        h(EngineStack, {
            analysis,
            onPlayLine,
            currentFen,
            availableEngineIds,
            collapsedEngines,
            onToggleEngine,
            activeEngines,
            onToggleEngineActive,
            liveEngines,
            enginesVersion,
        }),
        h(FenSetter, {
            fenInput,
            setFenInput,
            onApplyFen,
            fenError,
            currentFen,
        }),
    );
}

// ---------------------------------------------------------------------------
// Engine stack — Stockfish (always-on, drives the live /explore/analyze
// request) + opt-in sections for every additional engine the backend
// reports as installed. Same visual pattern as review.js.
// ---------------------------------------------------------------------------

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
                title: isActive ? "Spegni " + label : "Accendi " + label,
                "aria-pressed": String(!!isActive),
                onClick: () => onToggleActive(id),
            },
                h("span", { class: "engine-section-label" }, label),
                h("span", { class: "engine-section-headline" },
                    isActive ? headline : "spento"),
            ),
        ),
        isCollapsed || !isActive
            ? null
            : h("div", { class: "engine-section-body" }, children),
    );
}

function EngineStack({
    analysis, onPlayLine, currentFen,
    availableEngineIds,
    collapsedEngines, onToggleEngine,
    activeEngines, onToggleEngineActive,
    liveEngines, enginesVersion,
}) {
    // ---- Stockfish (always available, drives /explore/analyze) ------------
    const sfActive = activeEngines && activeEngines.has("stockfish");
    const sfCollapsed = collapsedEngines && collapsedEngines.has("stockfish");

    let sfHeadline;
    let sfBody;
    if (!sfActive) {
        sfHeadline = "spento";
        sfBody = null;
    } else if (analysis.loading && !analysis.data) {
        sfHeadline = "analyzing…";
        sfBody = h("div", { class: "muted small" }, "Analyzing…");
    } else if (analysis.error) {
        sfHeadline = "error";
        sfBody = h("div", { class: "muted small" }, `Error: ${analysis.error}`);
    } else if (!analysis.data) {
        sfHeadline = "—";
        sfBody = h("div", { class: "muted small" }, "—");
    } else if (analysis.data.is_game_over) {
        sfHeadline = "game over";
        sfBody = h("div", { class: "muted small" }, "Game over — no legal moves.");
    } else {
        const data = analysis.data;
        const evalStr = fmtEval(data.eval_cp, data.eval_mate);
        sfHeadline = `${evalStr} · d${data.depth}`;
        sfBody = h(Fragment, null,
            h("div", { class: "mpv-title mpv-title-inline" },
                "Click a line to play that move."),
            ...(data.multipv || []).map((line) =>
                h("div", {
                    key: `sf-${line.rank}-${line.move_uci}`,
                    class: "mpv-line clickable",
                    onClick: () => onPlayLine(line.move_uci),
                    title: "Play this move",
                },
                    h("span", { class: "mpv-rank" }, `${line.rank}.`),
                    h("span", { class: "mpv-move" }, line.move_san),
                    h("span", { class: "mpv-eval" },
                        fmtEval(line.eval_cp, line.eval_mate)),
                    h("span", { class: "mpv-pv" }, (line.pv_san || []).join(" ")),
                ),
            ),
        );
    }

    const stockfishSection = h(EngineSection, {
        id: "stockfish",
        label: "Stockfish",
        headline: sfHeadline,
        isCollapsed: sfCollapsed,
        onToggleCollapsed: onToggleEngine,
        isActive: sfActive,
        onToggleActive: onToggleEngineActive,
    }, sfBody);

    // ---- Dynamic sections (Maia / Lc0 / Komodo) ---------------------------
    // Cached results land in liveEngines.get(currentFen).get(engineId).
    // The version bump prop forces a re-render whenever the ref Map mutates.
    void enginesVersion;
    const bucket = liveEngines && liveEngines.get
        ? liveEngines.get(currentFen)
        : null;

    const dynamicSections = (availableEngineIds || []).map((engineId) => {
        const entry = bucket && bucket.get ? bucket.get(engineId) : null;
        const label = entry && entry.label
            ? entry.label
            : defaultEngineLabel(engineId);
        const isMaia = engineId.startsWith("maia:");
        const isCollapsed = collapsedEngines && collapsedEngines.has(engineId);
        const isActive = activeEngines && activeEngines.has(engineId);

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
                    const v = isMaia
                        ? "—"
                        : fmtEval(line.eval_cp, line.eval_mate);
                    const pv = line.pv && line.pv.length
                        ? line.pv : (line.pv_san || []);
                    const moveLabel = line.move_san || line.move_uci || "";
                    // Click pushes the top move of the line into explore
                    // history. Maia returns only a single ply so that
                    // semantic is identical — still useful as a "play
                    // what Maia would play" shortcut.
                    return h("div", {
                        class: "mpv-line clickable",
                        key: `${engineId}-${idx}`,
                        onClick: () => onPlayLine(line.move_uci),
                        title: "Play this move",
                    },
                        h("span", { class: "mpv-rank" }, `${idx + 1}.`),
                        h("span", { class: "mpv-move" }, moveLabel),
                        h("span", { class: "mpv-eval" }, v),
                        h("span", { class: "mpv-pv" },
                            isMaia ? "(predicted human move)" : pv.join(" ")),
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

    return h("div", { class: "engine-stack" },
        stockfishSection,
        ...dynamicSections,
    );
}

function FenSetter({ fenInput, setFenInput, onApplyFen, fenError, currentFen }) {
    return h("div", { class: "explore-view-fen-block" },
        h("div", { class: "explore-view-fen-label muted" }, "Set position from FEN"),
        h("textarea", {
            class: "explore-view-fen-input",
            placeholder: currentFen,
            value: fenInput,
            rows: 2,
            spellcheck: false,
            onInput: (e) => setFenInput(e.target.value),
        }),
        fenError
            ? h("div", { class: "explore-view-fen-error" }, fenError)
            : null,
        h("div", { class: "explore-view-fen-actions" },
            h("button", { type: "button", onClick: onApplyFen }, "Apply FEN"),
        ),
    );
}
