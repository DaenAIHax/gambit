// Position editor — full-board piece placement for setting up a custom
// starting position (puzzles, endgame studies, "what if my opponent had
// played X earlier"). Used from /explore but the component is generic.
//
// Interaction:
//   - Pick a piece from the palette on the right (click = arm).
//   - Click a board square: place the armed piece, or remove if the
//     same piece is already there.
//   - Click "Trash" on the palette and then a square to remove that
//     square's piece (or just drag a piece off the board — chessground
//     supports deleteOnDropOff in editable mode).
//   - Side-to-move toggle, "Empty board", "Standard start", FEN text
//     fallback for paste-in.
//   - "Apply" commits the FEN; "Cancel" discards.
//
// The board uses chessground directly because the existing
// InteractiveBoard is tied to "play a move" semantics (legal-only,
// turn-based) which doesn't apply here.

import { h, Fragment } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { Chess } from "chess.js";
import { Chessground } from "chessground";


const STANDARD_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const EMPTY_FEN = "8/8/8/8/8/8/8/8 w - - 0 1";

// Palette entries — Unicode `label` is kept as an a11y fallback / aria
// label, but the visible rendering uses the same SVG sprites the board
// itself loads (under /static/pieces/<set>/<color><piece>.svg). The
// piece set selected in Settings reaches us through document.body's
// data-piece-set attribute; we read it at render time so a user who
// changes the set sees it reflected here too.
const PALETTE = [
    { piece: "k", role: "king",   color: "black", letter: "K", label: "♚" },
    { piece: "q", role: "queen",  color: "black", letter: "Q", label: "♛" },
    { piece: "r", role: "rook",   color: "black", letter: "R", label: "♜" },
    { piece: "b", role: "bishop", color: "black", letter: "B", label: "♝" },
    { piece: "n", role: "knight", color: "black", letter: "N", label: "♞" },
    { piece: "p", role: "pawn",   color: "black", letter: "P", label: "♟" },
    { piece: "K", role: "king",   color: "white", letter: "K", label: "♔" },
    { piece: "Q", role: "queen",  color: "white", letter: "Q", label: "♕" },
    { piece: "R", role: "rook",   color: "white", letter: "R", label: "♖" },
    { piece: "B", role: "bishop", color: "white", letter: "B", label: "♗" },
    { piece: "N", role: "knight", color: "white", letter: "N", label: "♘" },
    { piece: "P", role: "pawn",   color: "white", letter: "P", label: "♙" },
];

function pieceImageUrl(p) {
    const set = (document.body && document.body.dataset.pieceSet) || "cburnett";
    const colorLetter = p.color === "white" ? "w" : "b";
    return `/static/pieces/${set}/${colorLetter}${p.letter}.svg`;
}


// Parse the board's piece placement (1st field of FEN) into a
// Map<square, "K"|"q"|…> for direct edit. The other FEN fields
// (side, castling, ep, half/full) live in separate state and recombine
// on `currentFen()`.
function parseBoardField(boardField) {
    const m = new Map();
    const ranks = boardField.split("/");
    for (let r = 0; r < 8; r++) {
        const rank = 8 - r;
        let file = 0;
        for (const ch of ranks[r] || "") {
            if (/\d/.test(ch)) {
                file += parseInt(ch, 10);
            } else {
                const sq = "abcdefgh"[file] + rank;
                m.set(sq, ch);
                file += 1;
            }
        }
    }
    return m;
}

function buildBoardField(pieces) {
    let s = "";
    for (let r = 8; r >= 1; r--) {
        let run = 0;
        for (const f of "abcdefgh") {
            const sq = f + r;
            const p = pieces.get(sq);
            if (!p) {
                run += 1;
            } else {
                if (run > 0) { s += String(run); run = 0; }
                s += p;
            }
        }
        if (run > 0) s += String(run);
        if (r > 1) s += "/";
    }
    return s;
}

function fenFromState(pieces, turn) {
    // Castling/EP are non-trivial to infer from raw pieces; we drop
    // castling rights and EP target when the user edits manually.
    // The user can re-paste a full FEN if they need exact castling.
    return `${buildBoardField(pieces)} ${turn} - - 0 1`;
}

function piecesToCgMap(pieces) {
    // chessground expects Map<square, {role, color}>; convert from our
    // single-letter representation.
    const out = new Map();
    for (const [sq, ch] of pieces.entries()) {
        const color = ch === ch.toUpperCase() ? "white" : "black";
        const lower = ch.toLowerCase();
        const role = (
            { k: "king", q: "queen", r: "rook", b: "bishop", n: "knight", p: "pawn" }
        )[lower];
        if (role) out.set(sq, { role, color });
    }
    return out;
}


function PaletteButton({ p, armed, onClick }) {
    return h("button", {
        type: "button",
        class: "position-editor-piece"
            + (armed ? " armed" : "")
            + (p.color === "white" ? " w" : " b"),
        title: `${p.color} ${p.role}`,
        "aria-label": `${p.color} ${p.role}`,
        onClick,
    },
        h("img", {
            class: "position-editor-piece-img",
            src: pieceImageUrl(p),
            alt: p.label,
            draggable: false,
        }),
    );
}

function paletteEntryFor(piece) {
    return PALETTE.find((p) => p.piece === piece) || null;
}


export function PositionEditor({ initialFen, orientation = "white", onApply, onCancel }) {
    const safeInitial = (() => {
        try { new Chess(initialFen); return initialFen; }
        catch { return STANDARD_FEN; }
    })();

    const [pieces, setPieces] = useState(
        () => parseBoardField(safeInitial.split(" ")[0]),
    );
    const [turn, setTurn] = useState(
        () => (safeInitial.split(" ")[1] === "b" ? "b" : "w"),
    );
    const [armedPiece, setArmedPiece] = useState(null);  // "K"/"q"/null/"trash"
    const [fenInput, setFenInput] = useState(safeInitial);
    const [error, setError] = useState("");

    const hostRef = useRef(null);
    const cgRef = useRef(null);

    // Compute the current FEN every render (cheap).
    const currentFen = useMemo(
        () => fenFromState(pieces, turn),
        [pieces, turn],
    );

    // Mount chessground once. Subsequent piece/turn changes go through
    // setPieces() / set({ orientation }) below to avoid teardown noise.
    useEffect(() => {
        if (!hostRef.current || cgRef.current) return;
        cgRef.current = Chessground(hostRef.current, {
            fen: currentFen,
            orientation,
            coordinates: true,
            viewOnly: false,
            highlight: { lastMove: false, check: false },
            // Free movement — any piece, any square, ignoring chess rules.
            // chessground triggers `move` even when the user drops onto
            // an occupied square; our handler does the bookkeeping.
            movable: {
                color: "both",
                free: true,
                showDests: false,
            },
            draggable: {
                enabled: true,
                showGhost: true,
                deleteOnDropOff: true,
            },
            // Suppress the "you clicked this piece" selection ring +
            // destination dots. The position editor uses arm-from-palette
            // + drag semantics, not chessground's built-in click-to-move,
            // so the highlight is pure noise.
            selectable: { enabled: false },
            highlight: { lastMove: false, check: false },
            drawable: { enabled: false },
            events: {
                // Drag piece A → square B: capture-or-move semantics.
                // Our `pieces` map stays source-of-truth, so we overwrite.
                move: (orig, dest, _captured) => {
                    setPieces((prev) => {
                        const next = new Map(prev);
                        const moving = next.get(orig);
                        next.delete(orig);
                        if (moving) next.set(dest, moving);
                        return next;
                    });
                },
                // Click on a square:
                //   - Trash armed → clear the square (occupied or not).
                //   - Piece armed + empty square → place.
                //   - Square already has a piece → do nothing. The user
                //     drags to move (or right-clicks to clear). The
                //     armed piece never overwrites an existing one —
                //     keeps the model simple: arm = "I want to add",
                //     drag = "I want to rearrange".
                // chessground fires `select` only when there's no drag,
                // so this co-exists with drag-and-drop.
                select: (sq) => {
                    const armed = armedPieceRef.current;
                    const occupant = piecesRef.current.get(sq);
                    if (armed === "trash") {
                        if (occupant) {
                            setPieces((prev) => {
                                const next = new Map(prev);
                                next.delete(sq);
                                return next;
                            });
                        }
                        return;
                    }
                    if (!armed) return;
                    if (occupant) return;  // never overwrite — drag instead
                    setPieces((prev) => {
                        const next = new Map(prev);
                        next.set(sq, armed);
                        return next;
                    });
                },
            },
        });
        return () => {
            if (cgRef.current) {
                cgRef.current.destroy();
                cgRef.current = null;
            }
        };
        // eslint-disable-next-line
    }, []);

    // armedPiece + pieces kept in refs so the chessground handlers
    // installed once at mount can read fresh values without re-mounting.
    const armedPieceRef = useRef(armedPiece);
    useEffect(() => { armedPieceRef.current = armedPiece; }, [armedPiece]);
    const piecesRef = useRef(pieces);
    useEffect(() => { piecesRef.current = pieces; }, [pieces]);

    // ESC disarms (in addition to closing the dialog when nothing armed).
    useEffect(() => {
        function onKey(e) {
            if (e.key === "Escape") {
                if (armedPieceRef.current) {
                    setArmedPiece(null);
                    e.stopPropagation();
                } else {
                    onCancel();
                }
            }
        }
        document.addEventListener("keydown", onKey);
        return () => document.removeEventListener("keydown", onKey);
    }, [onCancel]);

    // Right-click handler installed once on the board wrapper element.
    // chessground swallows mousedown for drag, but contextmenu still
    // reaches us. Compute the square from the event geometry and clear
    // the piece there — no need to "arm" a trash mode first.
    const orientationRef = useRef(orientation);
    useEffect(() => { orientationRef.current = orientation; }, [orientation]);
    useEffect(() => {
        const el = hostRef.current;
        if (!el) return undefined;
        function onContextMenu(ev) {
            // Compute target square from event coords + board geometry.
            // Board is always rendered 1:1, so width === height.
            const rect = el.getBoundingClientRect();
            if (rect.width === 0) return;
            const size = rect.width;
            const x = ev.clientX - rect.left;
            const y = ev.clientY - rect.top;
            if (x < 0 || y < 0 || x >= size || y >= size) return;
            ev.preventDefault();
            const fileIdx = Math.floor((x / size) * 8);
            const rankIdx = 7 - Math.floor((y / size) * 8);
            const flipped = orientationRef.current === "black";
            const file = flipped ? 7 - fileIdx : fileIdx;
            const rank = flipped ? 7 - rankIdx : rankIdx;
            const sq = "abcdefgh"[file] + String(rank + 1);
            setPieces((prev) => {
                if (!prev.has(sq)) return prev;
                const next = new Map(prev);
                next.delete(sq);
                return next;
            });
        }
        el.addEventListener("contextmenu", onContextMenu);
        return () => el.removeEventListener("contextmenu", onContextMenu);
    }, []);

    // Push the pieces map and orientation into chessground when they
    // change. setPieces is a partial update; we pass undefined to clear
    // squares that used to have a piece.
    useEffect(() => {
        if (!cgRef.current) return;
        // Full sync via fen — cheap and unambiguous.
        cgRef.current.set({ fen: currentFen });
    }, [currentFen]);

    useEffect(() => {
        if (cgRef.current) cgRef.current.set({ orientation });
    }, [orientation]);

    // Keep FEN textarea in sync with the editor's authoritative state.
    useEffect(() => { setFenInput(currentFen); }, [currentFen]);

    // Action handlers.
    function clearBoard() {
        setPieces(new Map());
        setArmedPiece(null);
    }
    function loadStandard() {
        setPieces(parseBoardField(STANDARD_FEN.split(" ")[0]));
        setTurn("w");
        setArmedPiece(null);
    }
    function flipTurn() { setTurn((t) => (t === "w" ? "b" : "w")); }

    function applyFenInput() {
        try {
            const c = new Chess(fenInput.trim());
            setPieces(parseBoardField(c.fen().split(" ")[0]));
            setTurn(c.fen().split(" ")[1] === "b" ? "b" : "w");
            setError("");
        } catch (err) {
            setError(`Invalid FEN: ${err.message || err}`);
        }
    }

    function commit() {
        // Final validation — must have exactly one king per side and a
        // legal-ish position; we lean on chess.js to catch the egregious
        // cases. Anything chess.js refuses to load won't load downstream
        // either, so it's the right gate.
        try {
            const c = new Chess(currentFen);
            onApply(c.fen());
        } catch (err) {
            setError(`Position not playable: ${err.message || err}`);
        }
    }

    return h("div", {
        class: "position-editor-backdrop",
        onClick: (e) => { if (e.target === e.currentTarget) onCancel(); },
    },
        h("div", { class: "position-editor" },
            h("div", { class: "position-editor-header" },
                h("h3", null, "Edit position"),
                h("button", {
                    type: "button",
                    class: "position-editor-close",
                    onClick: onCancel,
                    "aria-label": "Close",
                }, "×"),
            ),
            h("div", { class: "position-editor-body" },
                h("div", {
                    class: "position-editor-board cg-wrap",
                    ref: hostRef,
                }),
                h("div", { class: "position-editor-side" },
                    h("div", { class: "position-editor-section-label muted" },
                        "Pieces",
                        h("span", { class: "position-editor-hint muted" },
                            " · armed piece places on empty squares only · drag to rearrange · right-click clears · ESC disarms",
                        ),
                    ),
                    h("div", { class: "position-editor-palette" },
                        // Black row, white row, then trash on its own line.
                        // Showing them in colour-grouped rows reads faster
                        // than mixing them, and lets us reserve a clearly
                        // separate trash affordance.
                        PALETTE.filter(p => p.color === "black").map((p) =>
                            h(PaletteButton, {
                                key: p.piece, p, armed: armedPiece === p.piece,
                                onClick: () => setArmedPiece(
                                    armedPiece === p.piece ? null : p.piece,
                                ),
                            }),
                        ),
                        PALETTE.filter(p => p.color === "white").map((p) =>
                            h(PaletteButton, {
                                key: p.piece, p, armed: armedPiece === p.piece,
                                onClick: () => setArmedPiece(
                                    armedPiece === p.piece ? null : p.piece,
                                ),
                            }),
                        ),
                    ),
                    h("div", { class: "position-editor-palette-trash-row" },
                        h("button", {
                            type: "button",
                            class: "position-editor-piece trash"
                                + (armedPiece === "trash" ? " armed" : ""),
                            title: "Click a square to remove its piece",
                            onClick: () => setArmedPiece(
                                armedPiece === "trash" ? null : "trash",
                            ),
                        }, "🗑 Erase mode"),
                    ),
                    h("div", {
                        class: "position-editor-armed-status"
                            + (armedPiece ? " active" : " idle"),
                    },
                        armedPiece === "trash"
                            ? "Erase mode armed — click any square to clear. (Right-click works too.)"
                            : armedPiece
                                ? (() => {
                                    const entry = paletteEntryFor(armedPiece);
                                    if (!entry) return null;
                                    return h(Fragment, null,
                                        "Armed: ",
                                        h("img", {
                                            class: "position-editor-armed-icon",
                                            src: pieceImageUrl(entry),
                                            alt: "",
                                        }),
                                        ` ${entry.color} ${entry.role} — click an empty square to place.`,
                                    );
                                })()
                                : "Disarmed — click a piece above to arm, or drag pieces on the board.",
                    ),
                    h("div", { class: "position-editor-section-label muted" }, "Turn"),
                    h("div", { class: "position-editor-turn-row" },
                        h("button", {
                            type: "button",
                            class: "position-editor-turn-btn"
                                + (turn === "w" ? " active" : ""),
                            onClick: () => setTurn("w"),
                        }, "White to move"),
                        h("button", {
                            type: "button",
                            class: "position-editor-turn-btn"
                                + (turn === "b" ? " active" : ""),
                            onClick: () => setTurn("b"),
                        }, "Black to move"),
                    ),
                    h("div", { class: "position-editor-section-label muted" }, "Quick presets"),
                    h("div", { class: "position-editor-preset-row" },
                        h("button", {
                            type: "button",
                            onClick: loadStandard,
                        }, "Standard start"),
                        h("button", {
                            type: "button",
                            onClick: clearBoard,
                        }, "Empty board"),
                        h("button", {
                            type: "button",
                            onClick: flipTurn,
                        }, "Flip turn"),
                    ),
                    h("div", { class: "position-editor-section-label muted" }, "FEN"),
                    h("textarea", {
                        class: "position-editor-fen",
                        value: fenInput,
                        rows: 3,
                        onInput: (e) => setFenInput(e.target.value),
                    }),
                    h("div", { class: "position-editor-fen-actions" },
                        h("button", {
                            type: "button",
                            onClick: applyFenInput,
                        }, "Apply FEN"),
                    ),
                    error
                        ? h("div", { class: "position-editor-error" }, error)
                        : null,
                ),
            ),
            h("div", { class: "position-editor-footer" },
                h("button", {
                    type: "button",
                    class: "position-editor-cancel",
                    onClick: onCancel,
                }, "Cancel"),
                h("button", {
                    type: "button",
                    class: "position-editor-apply",
                    onClick: commit,
                }, "Apply position"),
            ),
        ),
    );
}
