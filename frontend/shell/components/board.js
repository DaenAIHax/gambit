// Preact wrappers around Chessground (the imperative lichess board lib).
//
// Chessground manages its own DOM imperatively — you call .set() to update,
// .destroy() to clean up. To live inside a Preact tree we mount it once
// on the container div via useEffect, then sync props on subsequent
// renders. This is the canonical React/Preact pattern for wrapping
// imperative libraries.
//
// Three flavours:
//   MiniBoard         — read-only thumbnail (catalogs, opening picker
//                       cards). No interaction, no coordinates, no
//                       animation, low overhead per instance.
//   InteractiveBoard  — full live board with drag-to-move, premoves,
//                       drawable arrows. Exposes onMove(fromSquare,
//                       toSquare, promotion) to the parent.
//   ReviewBoard       — view-only board with smooth animations,
//                       reactive autoShapes (for best-move arrows /
//                       classification dots), and toggleable
//                       orientation. Used by the Review view.
//
// Both forward arbitrary extra Chessground config via the `config` prop
// for one-off overrides without growing the wrapper API.

import { h } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { Chessground } from "chessground";


// `size` accepts a number (px, fixed) or null/undefined (responsive: fills
// the parent's width and keeps a 1:1 aspect ratio). For card grids use a
// fixed size; for big analysis boards inside a flex/grid cell let it
// flow with the container.
export function MiniBoard({
    fen,
    orientation = "white",
    size = 200,
    lastMove = null,
    config = {},
}) {
    const hostRef = useRef(null);
    const cgRef = useRef(null);

    // Mount once. Chessground attaches to hostRef.current and renders
    // its own DOM tree inside it; on unmount we destroy() to release
    // listeners (scroll wheel, resize observer) Chessground installs.
    useEffect(() => {
        if (!hostRef.current || cgRef.current) return;
        cgRef.current = Chessground(hostRef.current, {
            fen,
            orientation,
            lastMove: lastMove || undefined,
            viewOnly: true,
            coordinates: false,
            animation: { duration: 0 },
            drawable: { enabled: false },
            ...config,
        });
        return () => {
            if (cgRef.current) {
                cgRef.current.destroy();
                cgRef.current = null;
            }
        };
    }, []);

    // Sync the cheap, frequently-changing props on every render. We
    // deliberately do NOT include `config` in the dependency list —
    // it's intended as initial setup, not a live channel; pass props
    // explicitly for anything that should react to prop changes.
    useEffect(() => {
        if (cgRef.current) cgRef.current.set({ fen });
    }, [fen]);

    useEffect(() => {
        if (cgRef.current) cgRef.current.set({ orientation });
    }, [orientation]);

    useEffect(() => {
        if (cgRef.current) {
            cgRef.current.set({ lastMove: lastMove || undefined });
        }
    }, [lastMove]);

    // Chessground requires .cg-wrap on the container for its CSS. When
    // size is null/undefined, fall back to a responsive square that
    // fills the parent (caller controls width via CSS).
    const styleStr = size == null
        ? "width: 100%; aspect-ratio: 1 / 1;"
        : `width: ${size}px; height: ${size}px;`;
    return h("div", {
        ref: hostRef,
        class: "cg-wrap",
        style: styleStr,
    });
}


export function InteractiveBoard({
    fen,
    orientation = "white",
    size = null,              // null = responsive (fills parent, 1:1 ratio)
    movableColor = "both",   // "white" | "black" | "both" | null (view only)
    lastMove = null,
    check = false,
    onMove,                   // (from, to, capturedPiece?) => void
    premove = false,          // allow queueing a move while it's the opponent's turn
    premoveDests = null,      // optional Map<square, square[]> — restricts which premoves are accepted
    dests = null,             // optional Map<square, square[]> — when set, paint legal-destination dots and reject non-legal moves
    syncEpoch = 0,            // bump to force a re-sync even if fen is unchanged
    config = {},
}) {
    const hostRef = useRef(null);
    const cgRef = useRef(null);
    const onMoveRef = useRef(onMove);
    // Ref so the chessground-installed premovable.events.set handler
    // sees the latest dests map without us having to re-mount.
    const premoveDestsRef = useRef(premoveDests);

    // Keep the latest callback in a ref so the handler installed once
    // at mount always calls the current closure (avoids re-mounting
    // Chessground whenever the parent's onMove identity changes).
    useEffect(() => { onMoveRef.current = onMove; }, [onMove]);
    useEffect(() => { premoveDestsRef.current = premoveDests; }, [premoveDests]);

    // Whose turn it is, derived from the FEN. chessground tracks turnColor
    // internally and won't accept a drag if it disagrees with movable.color
    // — and it doesn't update turnColor automatically when you set a new
    // FEN, so after the engine reply our white-to-move position would
    // still have turnColor="black" inside chessground until we explicitly
    // set it. That's the "second move freezes" bug.
    const turnColor = (fen.split(" ")[1] === "b") ? "black" : "white";

    useEffect(() => {
        if (!hostRef.current || cgRef.current) return;
        cgRef.current = Chessground(hostRef.current, {
            fen,
            orientation,
            turnColor,
            lastMove: lastMove || undefined,
            check: check || undefined,
            movable: {
                // Two modes:
                //   - dests provided (Play view, where the server gives
                //     us legal_moves_uci): `free: false` + showDests on,
                //     chessground paints the dots and rejects illegal
                //     drops before our handler fires.
                //   - dests null (Explore view, where the user is
                //     free-roaming): `free: true`, caller validates.
                color: movableColor || undefined,
                free: dests == null,
                dests: dests || undefined,
                showDests: dests != null,
            },
            // Premove: when enabled, the user can drag a piece during
            // the opponent's turn. chessground queues the move visually
            // (orange arrow) and auto-fires events.move as soon as
            // turnColor flips back. Same surface as Lichess play.
            premovable: {
                enabled: premove,
                showDests: false,
                castle: true,
                // chessground v9 computes its own premove dests purely from
                // piece movement patterns (knight L, bishop diagonal at any
                // distance, …) and does NOT accept an explicit dests map.
                // We validate in the `set` event instead: if the (orig,
                // dest) isn't in the caller's premoveDests Map, we cancel
                // the premove the same tick — the orange arrow appears
                // briefly and disappears, so visually it reads as "rejected".
                events: {
                    set: (orig, dest) => {
                        const map = premoveDestsRef.current;
                        if (!map) return;  // no restrictions provided
                        const allowed = map.get(orig) || [];
                        if (!allowed.includes(dest)) {
                            if (cgRef.current
                                && typeof cgRef.current.cancelPremove === "function") {
                                cgRef.current.cancelPremove();
                            }
                        }
                    },
                    unset: () => { /* user cancelled premove */ },
                },
            },
            draggable: { enabled: true, showGhost: true },
            highlight: { lastMove: true, check: true },
            events: {
                move: (orig, dest, capturedPiece) => {
                    if (onMoveRef.current) onMoveRef.current(orig, dest, capturedPiece);
                },
            },
            ...config,
        });
        return () => {
            if (cgRef.current) {
                cgRef.current.destroy();
                cgRef.current = null;
            }
        };
    }, []);

    // lastMove is a fresh [from,to] array on every parent render even
    // when the actual squares haven't changed. Using it directly as a
    // useEffect dep would cause every parent re-render (e.g. setBusy
    // during a move) to retrigger set() with the *current-state* fen —
    // which is stale until the POST /move response lands → visible
    // snap-back. Derive a primitive key so the dep only "changes" when
    // the actual squares change.
    const lastMoveKey = lastMove ? `${lastMove[0]}|${lastMove[1]}` : "";

    // Single set() per render — earlier we split into three useEffects
    // (fen / orientation / movable) and chessground ended up with stale
    // movable.color after the engine reply landed, so the board froze on
    // the user's second turn. set() takes a partial state object and
    // applies it atomically; one call per re-render keeps it consistent.
    // turnColor must be re-sent on every update or chessground sticks
    // with the previous turn and rejects drags.
    useEffect(() => {
        if (!cgRef.current) return;
        cgRef.current.set({
            fen,
            orientation,
            turnColor,
            lastMove: lastMove || undefined,
            check: check || undefined,
            movable: {
                color: movableColor || undefined,
                free: dests == null,
                dests: dests || undefined,
                showDests: dests != null,
            },
            // Re-send premovable on each update; otherwise toggling it
            // at runtime (Play view's "Premove" switch) wouldn't take
            // effect until the next remount. Also: chessground clears
            // any pending premove when premovable.enabled flips off.
            premovable: {
                enabled: premove,
                showDests: false,
                castle: true,
                // No `dests` here — see init for why. The events.set
                // handler installed at init reads premoveDestsRef on
                // every drop, so the latest restrictions apply without
                // re-mounting chessground.
            },
        });
        // Fire the queued premove (if any) the moment the turn flips
        // to the user's color. set() alone is not enough on chessground
        // v9 — you have to call playPremove() to commit the queued move
        // and trigger the events.move handler. Without this the orange
        // arrow stays on screen and the move never gets POSTed.
        if (premove && movableColor && movableColor === turnColor) {
            if (typeof cgRef.current.playPremove === "function") {
                cgRef.current.playPremove();
            }
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [fen, orientation, turnColor, lastMoveKey, check, movableColor, premove, premoveDests, dests, syncEpoch]);

    const styleStr = size == null
        ? "width: 100%; aspect-ratio: 1 / 1;"
        : `width: ${size}px; height: ${size}px;`;
    return h("div", {
        ref: hostRef,
        class: "cg-wrap",
        style: styleStr,
    });
}


// View-only board with smooth move animations and reactive auto-shapes
// (used for the best-move arrow in the Review view). Mirrors MiniBoard's
// mount-once / sync-on-prop pattern but keeps animations on, exposes
// orientation as a live prop, and pushes shapes via setAutoShapes() so
// the parent can toggle arrows without remounting the board.
export function ReviewBoard({
    fen,
    orientation = "white",
    size = null,
    lastMove = null,
    autoShapes = [],
    // Optional — when provided, the board becomes drag-to-explore.
    // `dests` (Map<square, square[]>) constrains drag to legal moves;
    // `onMove(from, to)` fires after a user drag, with promotion left
    // to the parent (we always queue "q" via auto-promotion and let
    // the parent re-emit if it cares).
    onMove = null,
    dests = null,
}) {
    const hostRef = useRef(null);
    const cgRef = useRef(null);
    // Hold onto the latest onMove in a ref so chessground's installed
    // events.after handler always reaches the current callback, even
    // if the parent passes a new identity each render.
    const onMoveRef = useRef(onMove);
    useEffect(() => { onMoveRef.current = onMove; }, [onMove]);
    const interactive = !!onMove;

    useEffect(() => {
        if (!hostRef.current || cgRef.current) return;
        cgRef.current = Chessground(hostRef.current, {
            fen,
            orientation,
            lastMove: lastMove || undefined,
            viewOnly: !interactive,
            coordinates: true,
            animation: { enabled: true, duration: 200 },
            drawable: { enabled: true, autoShapes },
            highlight: { lastMove: true, check: true },
            movable: interactive
                ? {
                    free: false,
                    // Whoever's to move can drag — derived from the FEN
                    // at every set() below.
                    color: fen && fen.split(" ")[1] === "b" ? "black" : "white",
                    dests: dests || new Map(),
                    showDests: true,
                    events: {
                        after: (orig, dest) => {
                            if (onMoveRef.current) {
                                onMoveRef.current(orig, dest);
                            }
                        },
                    },
                }
                : undefined,
            // Auto-promote to queen on drag — the explore branch can
            // be edited later if the user wanted a minor promotion.
            premovable: { enabled: false },
            predroppable: { enabled: false },
            draggable: interactive ? { showGhost: true } : undefined,
        });
        return () => {
            if (cgRef.current) {
                cgRef.current.destroy();
                cgRef.current = null;
            }
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    useEffect(() => {
        if (!cgRef.current) return;
        if (interactive) {
            cgRef.current.set({
                fen,
                movable: {
                    color: fen && fen.split(" ")[1] === "b" ? "black" : "white",
                    dests: dests || new Map(),
                },
            });
        } else {
            cgRef.current.set({ fen });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [fen, dests]);

    useEffect(() => {
        if (cgRef.current) cgRef.current.set({ orientation });
    }, [orientation]);

    // Stable key trick — see InteractiveBoard for the rationale.
    const lastMoveKey = lastMove ? `${lastMove[0]}|${lastMove[1]}` : "";
    useEffect(() => {
        if (cgRef.current) {
            cgRef.current.set({ lastMove: lastMove || undefined });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [lastMoveKey]);

    // Push shapes via setAutoShapes when available (preferred on v9);
    // fall back to set({ drawable }) if the method is missing.
    const shapesKey = JSON.stringify(autoShapes || []);
    useEffect(() => {
        const cg = cgRef.current;
        if (!cg) return;
        if (typeof cg.setAutoShapes === "function") {
            cg.setAutoShapes(autoShapes || []);
        } else {
            cg.set({ drawable: { autoShapes: autoShapes || [] } });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [shapesKey]);

    const styleStr = size == null
        ? "width: 100%; aspect-ratio: 1 / 1;"
        : `width: ${size}px; height: ${size}px;`;
    return h("div", {
        ref: hostRef,
        class: "cg-wrap",
        style: styleStr,
    });
}
