// Preact wrappers around Chessground (the imperative lichess board lib).
//
// Chessground manages its own DOM imperatively — you call .set() to update,
// .destroy() to clean up. To live inside a Preact tree we mount it once
// on the container div via useEffect, then sync props on subsequent
// renders. This is the canonical React/Preact pattern for wrapping
// imperative libraries.
//
// Two flavours:
//   MiniBoard         — read-only thumbnail (catalogs, opening picker
//                       cards). No interaction, no coordinates, no
//                       animation, low overhead per instance.
//   InteractiveBoard  — full live board with drag-to-move, premoves,
//                       drawable arrows. Exposes onMove(fromSquare,
//                       toSquare, promotion) to the parent.
//
// Both forward arbitrary extra Chessground config via the `config` prop
// for one-off overrides without growing the wrapper API.

import { h } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { Chessground } from "chessground";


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

    // Chessground requires .cg-wrap on the container for its CSS to
    // work; size goes inline so callers can use any pixel dimension.
    return h("div", {
        ref: hostRef,
        class: "cg-wrap",
        style: `width: ${size}px; height: ${size}px;`,
    });
}


export function InteractiveBoard({
    fen,
    orientation = "white",
    size = 480,
    movableColor = "both",   // "white" | "black" | "both" | null (view only)
    lastMove = null,
    check = false,
    onMove,                   // (from, to, capturedPiece?) => void
    config = {},
}) {
    const hostRef = useRef(null);
    const cgRef = useRef(null);
    const onMoveRef = useRef(onMove);

    // Keep the latest callback in a ref so the handler installed once
    // at mount always calls the current closure (avoids re-mounting
    // Chessground whenever the parent's onMove identity changes).
    useEffect(() => { onMoveRef.current = onMove; }, [onMove]);

    useEffect(() => {
        if (!hostRef.current || cgRef.current) return;
        cgRef.current = Chessground(hostRef.current, {
            fen,
            orientation,
            lastMove: lastMove || undefined,
            check: check || undefined,
            movable: {
                color: movableColor || undefined,
                free: false,
                showDests: true,
            },
            premovable: { enabled: false },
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

    useEffect(() => {
        if (cgRef.current) cgRef.current.set({ fen });
    }, [fen]);

    useEffect(() => {
        if (cgRef.current) cgRef.current.set({ orientation });
    }, [orientation]);

    useEffect(() => {
        if (cgRef.current) {
            cgRef.current.set({
                lastMove: lastMove || undefined,
                check: check || undefined,
                movable: {
                    color: movableColor || undefined,
                    free: false,
                    showDests: true,
                },
            });
        }
    }, [lastMove, check, movableColor]);

    return h("div", {
        ref: hostRef,
        class: "cg-wrap",
        style: `width: ${size}px; height: ${size}px;`,
    });
}
