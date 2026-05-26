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

function meanCpLoss(moves) {
    const cs = moves.filter(m => m.centipawn_loss != null)
        .map(m => m.centipawn_loss);
    if (!cs.length) return null;
    return cs.reduce((a, b) => a + b, 0) / cs.length;
}

function accuracyPct(mean) {
    if (mean == null) return null;
    return Math.max(0, Math.min(100, 100 - mean * 0.2));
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
    // Live analysis cache — keyed by ply. Stored in a ref so updates
    // don't re-render the whole tree; we bump liveAnalysisVersion
    // when a value changes for the *current* ply to force a refresh
    // of the detail pane.
    const liveAnalysisRef = useRef(new Map());
    const liveTokenRef = useRef(0);
    const [liveAnalysisVersion, setLiveAnalysisVersion] = useState(0);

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

    // --- Live position analysis (when saved multipv is missing) ----------

    useEffect(() => {
        if (!game || currentPly === 0 || branchState) return;
        const m = game.moves[currentPly - 1];
        if (!m) return;
        // Saved analysis present? skip — the detail pane will use it.
        if (m.multipv_before && m.multipv_before.length) return;
        if (m.multipv && m.multipv.length) return;
        const cached = liveAnalysisRef.current.get(currentPly);
        if (cached && cached.isFinal) return;

        const myPly = currentPly;
        const myToken = ++liveTokenRef.current;
        const fen = m.fen_after;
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
                    });
                    if (!res.ok) return;
                    if (myToken !== liveTokenRef.current) return;
                    const data = await res.json();
                    liveAnalysisRef.current.set(myPly, {
                        ...data,
                        stage: stage.label,
                        isFinal: i === LIVE_STAGES.length - 1,
                    });
                    if (myPly === currentPly) {
                        setLiveAnalysisVersion(v => v + 1);
                    }
                } catch (_) {
                    return;
                }
            }
        })();
    }, [game, currentPly, branchState]);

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

    // --- Branch actions --------------------------------------------------

    function enterBranch(fromPly, baseFen, uciPv) {
        const plies = expandPv(baseFen, uciPv);
        if (!plies.length) return;
        setBranchState({ startPly: fromPly, baseFen, plies, position: 1 });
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
        h("div", { class: "review-layout" },
            h(MovesPane, {
                game, pgnTree, currentPly,
                onSeek: seek,
                onOpenAnnotation: (ply, anchorEl, ann) =>
                    setAnnotationMenu({ ply, anchorEl, ann }),
                onDeleteVariation: deleteVariation,
                analyzeStatus,
            }),
            h(BoardPane, {
                game, currentPly, view, orientation, autoShapes,
                branchState,
                onSeek: seek,
                onFlip: flipBoard,
                onBranchGoto: goToBranch,
                onBranchSave: saveBranchAsVariation,
                onBranchExit: exitBranch,
            }),
            h(DetailPane, {
                game, currentPly, branchState, orientation,
                liveAnalysis: liveAnalysisRef.current,
                liveAnalysisVersion,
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
}) {
    const userMoves = game.moves.filter(m => m.by_user);
    const stats = classificationCounts(userMoves);
    const summary = `${game.moves.length} moves · you: ${stats.best} best · `
        + `${stats.inaccuracy} inacc · ${stats.mistake} mistake · `
        + `${stats.blunder} blunder`;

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
        const cur = ol.querySelector("li.current");
        if (cur && cur.scrollIntoView) {
            cur.scrollIntoView({ block: "nearest", behavior: "smooth" });
        }
    }, [currentPly]);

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
        h("div", { class: "moves-pane-header" },
            h("span", { id: "moves-summary", class: "muted" }, summary),
        ),
        analyzeBanner,
        h("ol", {
            class: "review-moves",
            ref: movesListRef,
        },
            ...game.moves.map(m => h(MoveItem, {
                key: `m-${m.ply}`,
                m, currentPly,
                annotation: annByPly.get(m.ply),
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


function MoveItem({ m, currentPly, annotation, onSeek, onOpenAnnotation }) {
    const cls = m.classification ? `cls-${m.classification}` : "";
    const dot = m.side === "w" ? "." : "...";
    const cpl = m.centipawn_loss != null ? `−${m.centipawn_loss}` : "";
    const liClass = [
        m.by_user ? "user-move" : "",
        m.ply === currentPly ? "current" : "",
    ].filter(Boolean).join(" ");
    const onClick = () => onSeek(m.ply);
    const onContext = (e) => {
        e.preventDefault();
        onOpenAnnotation(m.ply, e.currentTarget, annotation);
    };
    return h("li", {
        class: liClass,
        "data-ply": m.ply,
        onClick, onContextMenu: onContext,
    },
        h("span", { class: "ply-num" }, `${m.move_number}${dot}`),
        h("span", { class: `move-label ${cls}` },
            m.san || "?",
            annotation && annotation.nags.length
                ? h("span", { class: "move-nag" },
                    nagGlyphsFor(annotation.nags))
                : null,
        ),
        h("span", { class: "cpl" }, cpl),
        annotation && annotation.comment
            ? h("span", {
                class: "move-comment",
                title: annotation.comment,
            }, "💬")
            : null,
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
    game, currentPly, branchState, orientation,
    liveAnalysis, liveAnalysisVersion,
    showBestArrow, onToggleBestArrow,
    onEnterBranch, onReplay, onStartAnalyze, analyzeStatus,
    coachReview, coachLoading, coachCollapsed,
    onToggleCoachCollapsed, onGenerateCoach, onCoachClick,
}) {
    return h("aside", { class: "detail-pane" },
        h(CoachReviewBlock, {
            game, coachReview, coachLoading, coachCollapsed,
            onToggleCollapsed: onToggleCoachCollapsed,
            onGenerate: onGenerateCoach,
            onCoachClick,
        }),
        h(EvalGraph, { game, currentPly, onSeek: onCoachClick }),
        h(StatsSummary, { game }),
        h("div", { class: "detail-content" },
            branchState
                ? h("div", { class: "muted" },
                    "Exploring a branch. Use ←/→ or click moves; press Esc "
                    + "to return.")
                : h(PerMoveDetail, {
                    game, currentPly,
                    liveAnalysis, liveAnalysisVersion,
                    showBestArrow, onToggleBestArrow,
                    onEnterBranch, onReplay,
                    onStartAnalyze, analyzeStatus,
                }),
        ),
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
    const uAcc = accuracyPct(meanCpLoss(userMoves));
    const oAcc = accuracyPct(meanCpLoss(oppMoves));
    const userColor = game.user_color === "w" ? "White" : "Black";
    const oppColor = game.user_color === "w" ? "Black" : "White";
    const oppLabel = game.opponent_type || "Opponent";

    const row = (label, cls, uVal, oVal) =>
        h("div", { class: `stats-row ${cls}` },
            h("span", { class: "stats-label" }, label),
            h("span", { class: "stats-val" }, uVal),
            h("span", { class: "stats-val" }, oVal),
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
        row("Accuracy", "stats-accuracy",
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


function PerMoveDetail({
    game, currentPly, liveAnalysis, liveAnalysisVersion,
    showBestArrow, onToggleBestArrow, onEnterBranch, onReplay,
    onStartAnalyze, analyzeStatus,
}) {
    if (currentPly === 0) {
        return h("div", { class: "muted" },
            "Starting position. Use arrows or click a move.");
    }
    const m = game.moves[currentPly - 1];
    const evalStr = fmtEval(m.eval_cp, m.eval_mate);

    // Multipv source priority. The saved post-game data (multipv_before
    // first, falling back to multipv) wins over the live ladder.
    let mpvData = null;
    let mpvSource = "none";   // 'saved' | 'live' | 'none'
    let mpvIsClickable = false;
    let mpvDepth = m.eval_depth;
    let mpvStage = null;
    if (m.multipv_before && m.multipv_before.length) {
        mpvSource = "saved";
        mpvIsClickable = true;
        mpvData = m.multipv_before;
    } else if (m.multipv && m.multipv.length) {
        mpvSource = "saved";
        mpvIsClickable = true;
        mpvData = m.multipv;
    } else {
        const live = liveAnalysis.get(currentPly);
        if (live && live.multipv && live.multipv.length) {
            mpvSource = "live";
            mpvData = live.multipv;
            mpvDepth = live.depth;
            mpvStage = live.stage;
        }
    }
    // liveAnalysisVersion is referenced so the linter doesn't complain
    // and so future readers know we read liveAnalysis indirectly.
    void liveAnalysisVersion;

    const haveBest = !!(
        (m.best_move_before_uci && m.best_move_before_uci.length >= 4)
        || (m.best_move_uci && m.best_move_uci.length >= 4));
    const gameAlreadyAnalyzed =
        game.moves.some(mv => mv.classification != null);
    const analyzeRunning = analyzeStatus
        && (analyzeStatus.status === "running"
            || analyzeStatus.status === "starting");

    const mpvBlock = mpvData
        ? h("div", { class: "mpv-block" },
            h("div", { class: "mpv-title" },
                mpvSource === "live"
                    ? h(Fragment, null,
                        `Top engine lines (live, depth ${mpvDepth})`,
                        h("span", {
                            class: "live-stage"
                                + (mpvStage === "Deep" ? "" : " running"),
                        }, `${mpvStage}${mpvStage === "Deep" ? "" : "…"}`),
                    )
                    : "Top lines (multipv) — click to explore:",
            ),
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
                        // For the saved-data path the PV is UCI strings
                        // in line.pv; live also uses line.pv (UCI).
                        const uciPv = line.pv || [];
                        if (!uciPv.length) return;
                        onEnterBranch(currentPly, m.fen_before, uciPv);
                    },
                },
                    h("span", { class: "mpv-rank" }, `${idx + 1}.`),
                    h("span", { class: "mpv-move" }, moveLabel),
                    h("span", { class: "mpv-eval" }, v),
                    h("span", { class: "mpv-pv" }, pvText),
                );
            }),
        )
        : (m.best_move_uci
            ? h("div", { class: "mpv-block" },
                h("div", { class: "mpv-title" }, "Engine best:"),
                h("div", { class: "mpv-line" },
                    h("span", { class: "mpv-move" }, m.best_move_uci)),
            )
            : null);

    return h(Fragment, null,
        h("div", { class: "detail-move-line" },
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
        ),
        h("div", { class: "detail-eval" },
            "eval after: ",
            h("strong", null, evalStr),
            m.engine
                ? h("div", { class: "muted small" },
                    `${m.engine} d${m.eval_depth || "?"}`)
                : null,
        ),
        m.centipawn_loss != null
            ? h("div", null, "cp_loss: ",
                h("strong", null, m.centipawn_loss))
            : null,
        m.phase ? h("div", { class: "phase" }, m.phase) : null,
        mpvBlock,
        haveBest
            ? h("label", { class: "best-toggle" },
                h("input", {
                    type: "checkbox",
                    checked: showBestArrow,
                    onChange: (e) => onToggleBestArrow(e.target.checked),
                }),
                "Show best move arrow",
            )
            : null,
        !gameAlreadyAnalyzed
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
        h("div", { class: "replay-block" },
            h("button", {
                type: "button",
                class: "replay-btn",
                onClick: onReplay,
            }, "▶ Replay from this position vs engine"),
            h("div", { class: "muted small replay-hint" },
                "To try a different move on a blunder, "
                + "step back one ply first."),
        ),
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
