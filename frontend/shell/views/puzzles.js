// Puzzles view — migrated to Preact for the new shell.
//
// Mirrors the legacy /puzzles page: Lichess-style puzzle ladder with an
// independent rating, theme filter, recent-attempts list, and an
// interactive board where the user solves the line one move at a time.
//
// Flow per puzzle (matches legacy puzzles.js):
//   1. Fetch /api/puzzles/next?theme=... — returns { id, fen, moves, rating, themes }.
//      `moves` is the UCI solution; moves[0] is the opponent's setup move,
//      so the user plays the OPPOSITE color from whose turn it is in `fen`.
//   2. Show the starting fen, then after ~500ms apply moves[0] (opponent setup).
//   3. User drags the next move. If it matches moves[stepIdx] the opponent's
//      reply (moves[stepIdx+1]) auto-plays after a short delay; otherwise the
//      attempt fails and the rest of the solution is played out so the user
//      sees the line.
//   4. POST /api/puzzles/{id}/result { solved, ms } to register the attempt
//      and pull the updated rating + history back. (Task spec mentioned
//      ms_elapsed but the actual API model in api/puzzles.py uses `ms`.)
//
// Differences vs legacy puzzles.js:
//   - Move validation lives in the Preact onMove handler; illegal-but-attempted
//     moves snap back by re-setting the fen (Chessground without a `dests`
//     map would let any move-from-player-color land, but chess.js rejects
//     illegal ones and we just refuse to advance).
//   - Promotion uses the same window.prompt() as legacy. Good enough for now;
//     a real picker can come later.

import { h, Fragment } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { Chess } from "chess.js";

import { InteractiveBoard } from "../components/board.js";

// ---------------------------------------------------------------------------
// Endpoints — keep in sync with src/mrblunder/api/puzzles.py
// ---------------------------------------------------------------------------

const API = {
    state: "/api/puzzles/state",
    next: (theme) => "/api/puzzles/next" + (theme ? `?theme=${encodeURIComponent(theme)}` : ""),
    result: (id) => `/api/puzzles/${id}/result`,
};

const THEMES = [
    { value: "", label: "Any" },
    { value: "mate", label: "Mate" },
    { value: "mateIn1", label: "Mate in 1" },
    { value: "mateIn2", label: "Mate in 2" },
    { value: "mateIn3", label: "Mate in 3" },
    { value: "fork", label: "Fork" },
    { value: "pin", label: "Pin" },
    { value: "skewer", label: "Skewer" },
    { value: "discoveredAttack", label: "Discovered attack" },
    { value: "sacrifice", label: "Sacrifice" },
    { value: "hangingPiece", label: "Hanging piece" },
    { value: "endgame", label: "Endgame" },
    { value: "middlegame", label: "Middlegame" },
];

const OPP_SETUP_DELAY_MS = 500;
const OPP_REPLY_DELAY_MS = 350;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function squaresFromUci(uci) {
    if (!uci || uci.length < 4) return null;
    return [uci.slice(0, 2), uci.slice(2, 4)];
}

function applyUci(chess, uci) {
    return chess.move({
        from: uci.slice(0, 2),
        to: uci.slice(2, 4),
        promotion: uci.slice(4) || undefined,
    });
}

function turnColor(chess) {
    return chess.turn() === "w" ? "white" : "black";
}

// ---------------------------------------------------------------------------
// Top-level view
// ---------------------------------------------------------------------------

export function PuzzlesView({ tab }) { // eslint-disable-line no-unused-vars
    // Rating + history from /api/puzzles/state.
    const [stateInfo, setStateInfo] = useState({
        current_rating: "—",
        n_solved: 0,
        n_attempted: 0,
        last_attempts: [],
    });

    // Current puzzle payload from /api/puzzles/next.
    const [puzzle, setPuzzle] = useState(null);

    // Live board mirror — chess.js owns "what's currently on the board",
    // we expose its fen + lastMove to InteractiveBoard.
    const chessRef = useRef(new Chess());
    const [fen, setFen] = useState(chessRef.current.fen());
    const [lastMove, setLastMove] = useState(null);

    // Whose move it is right now, from the user's perspective.
    //   userColor: "white" | "black"
    //   stepIdx: index of the NEXT expected move in puzzle.moves
    //   ended:   puzzle is over (solved or failed); freezes user input
    const [userColor, setUserColor] = useState("white");
    const stepIdxRef = useRef(0);
    const endedRef = useRef(false);
    const attemptStartRef = useRef(0);

    // Board controls.
    const [orientation, setOrientation] = useState("white");
    const [theme, setTheme] = useState("");

    // Lifecycle state.
    const [busy, setBusy] = useState(false);
    const [canNext, setCanNext] = useState(false);
    const [meta, setMeta] = useState("");
    const [prompt, setPrompt] = useState("");
    const [feedback, setFeedback] = useState(null); // { tone: "good"|"best"|"mistake", html: string }

    // Guard against state updates after unmount (the puzzle flow has
    // setTimeout-driven opponent moves).
    const aliveRef = useRef(true);
    useEffect(() => () => { aliveRef.current = false; }, []);

    // -----------------------------------------------------------------------
    // State + next puzzle loaders
    // -----------------------------------------------------------------------

    async function loadState() {
        try {
            const res = await fetch(API.state);
            if (!res.ok) return;
            const s = await res.json();
            if (!aliveRef.current) return;
            setStateInfo(s);
        } catch {
            /* ignore */
        }
    }

    async function loadNext() {
        if (busy) return;
        setBusy(true);
        setCanNext(false);
        setFeedback(null);
        try {
            const res = await fetch(API.next(theme), { method: "POST" });
            if (!res.ok) {
                setMeta("");
                setPrompt("No puzzle matches your rating + filter. Loosen the theme or play more.");
                return;
            }
            const p = await res.json();
            if (!aliveRef.current) return;
            startPuzzle(p);
        } catch (err) {
            setPrompt(`Failed to load: ${err.message}`);
        } finally {
            if (aliveRef.current) setBusy(false);
        }
    }

    function startPuzzle(p) {
        setPuzzle(p);
        const chess = new Chess(p.fen);
        chessRef.current = chess;

        // moves[0] is the opponent's setup move; the user plays the OPPOSITE
        // colour. We show the raw fen first, then play the setup after a
        // short delay so the player has a beat to see the starting position.
        const setupUci = p.moves[0];
        // After applying moves[0], turn() flips to the user's colour. We
        // can compute that without mutating yet by looking at fen turn.
        const startTurn = chess.turn(); // "w" or "b"
        const uColor = startTurn === "w" ? "black" : "white";
        setUserColor(uColor);
        setOrientation(uColor);

        stepIdxRef.current = 0;
        endedRef.current = false;
        attemptStartRef.current = performance.now();

        setFen(chess.fen());
        setLastMove(null);

        const themes = (p.themes || []).slice(0, 4).join(" · ");
        setMeta(`Puzzle ${p.id} · rating ${p.rating}${themes ? " · " + themes : ""}`);
        const sideName = uColor === "white" ? "White" : "Black";
        setPrompt(`${sideName} to move. Find the best move.`);
        setFeedback(null);

        // Schedule the opponent's setup move.
        setTimeout(() => {
            if (!aliveRef.current || endedRef.current) return;
            // Make sure we're still on the same puzzle.
            if (chessRef.current !== chess) return;
            if (!setupUci) return;
            applyUci(chess, setupUci);
            stepIdxRef.current = 1;
            setFen(chess.fen());
            setLastMove(squaresFromUci(setupUci));
        }, OPP_SETUP_DELAY_MS);
    }

    // Initial load
    useEffect(() => {
        loadState();
        loadNext();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // -----------------------------------------------------------------------
    // User move handler
    // -----------------------------------------------------------------------

    function onUserMove(orig, dest) {
        if (endedRef.current || !puzzle) return;
        const chess = chessRef.current;

        // Only respond if it's actually the user's turn. Chessground's
        // movable.color already enforces this on the input side, but the
        // setTimeout-driven setup move means there's a brief window before
        // it's their turn, so be defensive.
        if (turnColor(chess) !== userColor) {
            setFen(chess.fen());
            return;
        }

        let promo = "";
        const piece = chess.get(orig);
        if (piece && piece.type === "p") {
            const lastRank = piece.color === "w" ? "8" : "1";
            if (dest[1] === lastRank) {
                const choice = (window.prompt("Promote to (q/r/b/n)?", "q") || "q").toLowerCase();
                promo = ["q", "r", "b", "n"].includes(choice) ? choice : "q";
            }
        }
        const userUci = orig + dest + promo;
        const expected = puzzle.moves[stepIdxRef.current];

        if (userUci !== expected) {
            // Validate that the move was at least legal — if not, snap back
            // without finishing the puzzle (chess.js throws on illegal).
            let legal = false;
            try {
                const probe = new Chess(chess.fen());
                if (applyUci(probe, userUci)) legal = true;
            } catch {
                legal = false;
            }
            if (!legal) {
                // Chessground already moved the piece in its DOM; force-sync.
                setFen(chess.fen());
                return;
            }
            finishPuzzle(false, userUci, expected);
            return;
        }

        // Correct move — apply it.
        applyUci(chess, userUci);
        stepIdxRef.current += 1;
        setFen(chess.fen());
        setLastMove(squaresFromUci(userUci));

        if (stepIdxRef.current >= puzzle.moves.length) {
            // User just played the final move = solved.
            finishPuzzle(true, userUci, null);
            return;
        }

        // Play opponent reply after a short beat.
        setFeedback({ tone: "good", text: "Good. Continue." });
        const replyUci = puzzle.moves[stepIdxRef.current];
        setTimeout(() => {
            if (!aliveRef.current || endedRef.current) return;
            if (chessRef.current !== chess) return;
            applyUci(chess, replyUci);
            stepIdxRef.current += 1;
            setFen(chess.fen());
            setLastMove(squaresFromUci(replyUci));
            if (stepIdxRef.current >= puzzle.moves.length) {
                // Shouldn't happen (puzzles end on a user move) but be safe.
                finishPuzzle(true, userUci, null);
            }
        }, OPP_REPLY_DELAY_MS);
    }

    // -----------------------------------------------------------------------
    // Finish + result POST
    // -----------------------------------------------------------------------

    async function finishPuzzle(solved, userUci, expected) {
        if (endedRef.current) return;
        endedRef.current = true;
        const ms = Math.round(performance.now() - attemptStartRef.current);

        // Replay the rest of the solution on the board so the user sees it.
        if (!solved && expected && puzzle) {
            const chess = chessRef.current;
            try {
                applyUci(chess, expected);
                stepIdxRef.current += 1;
                while (stepIdxRef.current < puzzle.moves.length) {
                    applyUci(chess, puzzle.moves[stepIdxRef.current]);
                    stepIdxRef.current += 1;
                }
                setFen(chess.fen());
                setLastMove(squaresFromUci(puzzle.moves[puzzle.moves.length - 1]));
            } catch {
                /* shouldn't happen */
            }
        }

        const baseFeedback = solved
            ? { tone: "best", text: "Solved." }
            : {
                tone: "mistake",
                text: expected
                    ? `Wrong. You: ${userUci} · Expected: ${expected}`
                    : `Wrong. You: ${userUci}`,
            };
        setFeedback(baseFeedback);
        setCanNext(true);

        try {
            const res = await fetch(API.result(puzzle.id), {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ solved, ms }),
            });
            if (res.ok) {
                const data = await res.json();
                if (!aliveRef.current) return;
                const sign = data.delta >= 0 ? "+" : "";
                setFeedback({
                    ...baseFeedback,
                    text: `${baseFeedback.text}  (${data.rating_before} → ${data.rating_after} ${sign}${data.delta})`,
                });
                if (data.state) setStateInfo(data.state);
            }
        } catch {
            if (!aliveRef.current) return;
            setFeedback({
                ...baseFeedback,
                text: `${baseFeedback.text}  (rating sync failed)`,
            });
        }
    }

    // -----------------------------------------------------------------------
    // Buttons
    // -----------------------------------------------------------------------

    function flipBoard() {
        setOrientation((o) => (o === "white" ? "black" : "white"));
    }

    function giveUp() {
        if (!puzzle || endedRef.current) return;
        finishPuzzle(false, "(gave up)", puzzle.moves[stepIdxRef.current]);
    }

    // -----------------------------------------------------------------------
    // Render
    // -----------------------------------------------------------------------

    // Player only moves when it's actually their turn AND the puzzle is live.
    const chess = chessRef.current;
    const userToMove = !endedRef.current
        && puzzle != null
        && turnColor(chess) === userColor;
    const movableColor = userToMove ? userColor : null;

    return h("div", { class: "puzzles-view" },
        h("div", { class: "review-layout" },
            h(LeftPane, { stateInfo }),
            h(BoardPane, {
                fen,
                orientation,
                movableColor,
                lastMove,
                onMove: onUserMove,
                onFlip: flipBoard,
                onGiveUp: giveUp,
                onNext: loadNext,
                canGiveUp: puzzle != null && !endedRef.current && !busy,
                canNext,
            }),
            h(DetailPane, {
                theme, setTheme,
                meta, prompt, feedback,
            }),
        ),
    );
}

// ---------------------------------------------------------------------------
// Subcomponents
// ---------------------------------------------------------------------------

function LeftPane({ stateInfo }) {
    return h("aside", { class: "moves-pane" },
        h("div", { class: "moves-pane-header" },
            h("div", { class: "puzzle-rating" },
                h("span", { class: "muted" }, "Your puzzle rating"),
                h("strong", null, String(stateInfo.current_rating ?? "—")),
            ),
            h("div", { class: "puzzle-score muted" },
                h("span", null, `${stateInfo.n_solved || 0}/${stateInfo.n_attempted || 0}`),
            ),
        ),
        h("ol", { class: "review-moves" },
            (stateInfo.last_attempts || []).map((a, i) => {
                const delta = (a.rating_after ?? 0) - (a.rating_before ?? 0);
                const sign = delta >= 0 ? "+" : "";
                const cls = a.solved ? "cls-best" : "cls-mistake";
                return h("li", { key: `${a.puzzle_id}-${i}` },
                    h("span", { class: "ply-num" }, a.solved ? "✓" : "✗"),
                    h("span", { class: `move-label ${cls}` }, String(a.puzzle_id)),
                    h("span", { class: "cpl" }, `${sign}${delta}`),
                );
            }),
        ),
    );
}

function BoardPane({
    fen, orientation, movableColor, lastMove, onMove,
    onFlip, onGiveUp, onNext, canGiveUp, canNext,
}) {
    return h("main", { class: "board-pane" },
        h(InteractiveBoard, {
            fen,
            orientation,
            size: null,        // responsive: fills .board-pane
            movableColor,
            lastMove,
            onMove,
        }),
        h("div", { class: "board-controls" },
            h("button", {
                type: "button",
                title: "Flip board",
                onClick: onFlip,
            }, "↻"),
            h("button", {
                type: "button",
                onClick: onGiveUp,
                disabled: !canGiveUp,
            }, "Give up"),
            h("button", {
                type: "button",
                onClick: onNext,
                disabled: !canNext,
            }, "Next puzzle →"),
        ),
    );
}

function DetailPane({ theme, setTheme, meta, prompt, feedback }) {
    return h("aside", { class: "detail-pane" },
        h("div", { class: "train-row" },
            h("label", { for: "puzzles-theme-filter" }, "Theme"),
            h("select", {
                id: "puzzles-theme-filter",
                value: theme,
                onChange: (e) => setTheme(e.target.value),
            },
                THEMES.map((t) => h("option", { key: t.value, value: t.value }, t.label)),
            ),
        ),
        h("div", { class: "muted" }, meta),
        h("div", null, h("strong", null, prompt)),
        feedback
            ? h("div", { class: `cls-${feedback.tone}` }, feedback.text)
            : null,
    );
}
