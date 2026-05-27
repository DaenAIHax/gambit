// Repertoire view — spaced-repetition over user-defined chess positions.
//
// Three modes share the same sidebar (list of repertoires + "New" form):
//   - Practice: shows the next due card, the user plays a move, then
//     rates Again/Hard/Good/Easy. FSRS schedules the next review on the
//     server.
//   - Build: free-roam board starting from the rep's starting position;
//     each move the user makes can be saved as a card (FEN_before +
//     played_move).
//   - Stats: counters by state + reviews logged so far.
//
// Backend (see api/repertoire.py):
//   GET    /api/repertoires
//   POST   /api/repertoires
//   DELETE /api/repertoires/{id}
//   GET    /api/repertoires/{id}/cards
//   POST   /api/repertoires/{id}/cards
//   DELETE /api/repertoires/{id}/cards/{card_id}
//   GET    /api/repertoires/{id}/cards/next-due
//   POST   /api/repertoires/{id}/cards/{card_id}/review
//   GET    /api/repertoires/{id}/stats

import { h, Fragment } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { Chess } from "https://esm.sh/chess.js@1.0.0";

import { InteractiveBoard } from "../components/board.js";
import { openPlayTab } from "../app.js";
import {
    openStartGameDialog,
    normalizeOpponent,
} from "/static/start-game-dialog.js";


// ---------------------------------------------------------------------------
// API helpers
// ---------------------------------------------------------------------------

async function apiGet(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
    return r.json();
}

async function apiSend(url, method, body) {
    const r = await fetch(url, {
        method,
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
    });
    if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
    if (r.status === 204) return null;
    return r.json();
}


// ---------------------------------------------------------------------------
// chess.js helpers
// ---------------------------------------------------------------------------

function legalDestsMap(fen) {
    // Build the Map<from-square, to-square[]> chessground wants. We pass
    // it as `dests` so the board paints legal-move dots and rejects
    // illegal drops before our onMove handler fires.
    const chess = new Chess(fen);
    const map = new Map();
    for (const mv of chess.moves({ verbose: true })) {
        const arr = map.get(mv.from) || [];
        arr.push(mv.to);
        map.set(mv.from, arr);
    }
    return map;
}

function applyMove(fen, from, to, promo) {
    const chess = new Chess(fen);
    let mv;
    try {
        mv = chess.move({ from, to, promotion: promo || undefined });
    } catch {
        return null;
    }
    if (!mv) return null;
    return {
        fenBefore: fen,
        fenAfter: chess.fen(),
        uci: mv.from + mv.to + (mv.promotion || ""),
        san: mv.san,
        color: mv.color,  // "w" | "b"
    };
}

// Whose turn is it in this FEN? Used to derive movableColor in Practice
// so the board isn't artificially locked to rep.color when the saved
// position is actually opponent-to-move.
function turnColorFromFen(fen) {
    return fen.split(" ")[1] === "b" ? "black" : "white";
}

function applyUciToFen(fen, uci) {
    const chess = new Chess(fen);
    try {
        chess.move({
            from: uci.slice(0, 2),
            to: uci.slice(2, 4),
            promotion: uci.slice(4) || undefined,
        });
    } catch {
        return null;
    }
    return chess.fen();
}

// EPD is FEN minus the last two fields (halfmove + fullmove). Matches
// what the backend uses as position_key.
function epdFromFen(fen) {
    const parts = fen.split(" ");
    return parts.slice(0, 4).join(" ");
}

function lastMoveOf(history, ply) {
    if (ply < 0 || !history[ply]) return null;
    const uci = history[ply].uci;
    return [uci.slice(0, 2), uci.slice(2, 4)];
}

function fenAtPly(history, ply, startFen) {
    if (ply < 0) return startFen;
    return history[ply].fenAfter;
}


// ---------------------------------------------------------------------------
// Top-level view
// ---------------------------------------------------------------------------

const STANDARD_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

export function RepertoireView({ tab }) { // eslint-disable-line no-unused-vars
    void tab;

    const [reps, setReps] = useState([]);
    const [selectedId, setSelectedId] = useState(null);
    const [mode, setMode] = useState("practice");  // 'practice' | 'build' | 'stats'
    const [loadError, setLoadError] = useState(null);
    const [status, setStatus] = useState("");

    const aliveRef = useRef(true);
    useEffect(() => () => { aliveRef.current = false; }, []);

    const loadReps = useCallback(async () => {
        try {
            const list = await apiGet("/api/repertoires");
            if (!aliveRef.current) return;
            setReps(list);
            if (selectedId == null && list.length) setSelectedId(list[0].id);
        } catch (err) {
            if (aliveRef.current) setLoadError(err.message || String(err));
        }
    }, [selectedId]);

    useEffect(() => { loadReps(); /* eslint-disable-next-line */ }, []);

    const selected = useMemo(
        () => reps.find((r) => r.id === selectedId) || null,
        [reps, selectedId],
    );

    async function createRepertoire(payload) {
        try {
            const created = await apiSend("/api/repertoires", "POST", payload);
            if (!aliveRef.current) return;
            setStatus(`Created "${created.name}".`);
            setSelectedId(created.id);
            await loadReps();
        } catch (err) {
            setStatus(`Create failed: ${err.message || err}`);
        }
    }

    async function deleteRepertoire(rep) {
        if (!window.confirm(`Delete "${rep.name}" and all its cards?`)) return;
        try {
            await apiSend(`/api/repertoires/${rep.id}`, "DELETE");
            if (!aliveRef.current) return;
            setStatus(`Deleted "${rep.name}".`);
            if (selectedId === rep.id) setSelectedId(null);
            await loadReps();
        } catch (err) {
            setStatus(`Delete failed: ${err.message || err}`);
        }
    }

    return h("div", { class: "repertoire-view" },
        h(RepertoireSidebar, {
            reps,
            selectedId,
            onSelect: setSelectedId,
            onCreate: createRepertoire,
            onDelete: deleteRepertoire,
            loadError,
        }),
        h("div", { class: "repertoire-main" },
            selected
                ? h(Fragment, null,
                    h(RepertoireHeader, {
                        rep: selected,
                        mode,
                        onModeChange: setMode,
                        onChanged: loadReps,
                        setStatus,
                    }),
                    mode === "practice"
                        ? h(PracticePane, {
                            rep: selected,
                            onChanged: loadReps,
                            setStatus,
                        })
                        : mode === "build"
                            ? h(BuildPane, {
                                rep: selected,
                                onChanged: loadReps,
                                setStatus,
                            })
                            : h(StatsPane, { rep: selected }),
                )
                : h("div", { class: "repertoire-empty muted" },
                    "Pick a repertoire on the left, or create a new one to get started.",
                ),
            h("div", { class: "llm-status muted" }, status),
        ),
    );
}


// ---------------------------------------------------------------------------
// Sidebar
// ---------------------------------------------------------------------------

function RepertoireSidebar({ reps, selectedId, onSelect, onCreate, onDelete, loadError }) {
    const [showForm, setShowForm] = useState(false);
    const [name, setName] = useState("");
    const [color, setColor] = useState("w");

    function submit(ev) {
        ev.preventDefault();
        const trimmed = name.trim();
        if (!trimmed) return;
        onCreate({ name: trimmed, color });
        setName("");
        setShowForm(false);
    }

    return h("aside", { class: "repertoire-sidebar" },
        h("div", { class: "repertoire-sidebar-header" },
            h("h2", null, "Repertoires"),
            h("button", {
                type: "button",
                class: "repertoire-new-toggle",
                onClick: () => setShowForm((v) => !v),
            }, showForm ? "Cancel" : "+ New"),
        ),
        showForm
            ? h("form", { class: "repertoire-new-form", onSubmit: submit },
                h("input", {
                    type: "text",
                    placeholder: "e.g. White: Italian",
                    value: name,
                    onInput: (e) => setName(e.target.value),
                    autoFocus: true,
                }),
                h("div", { class: "repertoire-color-row" },
                    h("label", null,
                        h("input", {
                            type: "radio", name: "color", value: "w",
                            checked: color === "w",
                            onChange: () => setColor("w"),
                        }),
                        " White",
                    ),
                    h("label", null,
                        h("input", {
                            type: "radio", name: "color", value: "b",
                            checked: color === "b",
                            onChange: () => setColor("b"),
                        }),
                        " Black",
                    ),
                ),
                h("button", { type: "submit", class: "repertoire-new-submit" }, "Create"),
            )
            : null,
        loadError
            ? h("div", { class: "repertoire-load-error muted" }, `Error: ${loadError}`)
            : null,
        h("div", { class: "repertoire-list" },
            reps.length === 0
                ? h("div", { class: "repertoire-list-empty muted" }, "No repertoires yet.")
                : reps.map((r) => h(RepertoireListItem, {
                    key: r.id,
                    rep: r,
                    selected: r.id === selectedId,
                    onSelect: () => onSelect(r.id),
                    onDelete: () => onDelete(r),
                })),
        ),
    );
}

function RepertoireListItem({ rep, selected, onSelect, onDelete }) {
    return h("div", {
        class: `repertoire-list-item ${selected ? "selected" : ""}`,
        onClick: onSelect,
    },
        h("div", { class: "repertoire-list-item-main" },
            h("div", { class: "repertoire-list-item-name" }, rep.name),
            h("div", { class: "repertoire-list-item-meta muted" },
                `${rep.color === "w" ? "White" : "Black"} · ${rep.card_count} cards`,
                rep.due_now > 0 ? h("span", { class: "repertoire-due-badge" }, `${rep.due_now} due`) : null,
            ),
        ),
        h("button", {
            type: "button",
            class: "repertoire-delete-btn",
            title: "Delete repertoire",
            onClick: (e) => { e.stopPropagation(); onDelete(); },
        }, "×"),
    );
}


// ---------------------------------------------------------------------------
// Main pane header — mode tabs
// ---------------------------------------------------------------------------

function RepertoireHeader({ rep, mode, onModeChange, onChanged, setStatus }) {
    const fileInputRef = useRef(null);

    function exportPgn() {
        // Triggers the browser's native download via Content-Disposition.
        // Using location/anchor instead of fetch+blob keeps the filename
        // server-suggested (rep name, safe-filtered).
        window.location.href =
            `/api/repertoires/${rep.id}/export.pgn`;
    }

    async function importPgn(file) {
        if (!file) return;
        const form = new FormData();
        form.append("file", file);
        try {
            const res = await fetch(
                `/api/repertoires/${rep.id}/import`,
                { method: "POST", body: form },
            );
            if (!res.ok) throw new Error(await res.text());
            const payload = await res.json();
            const created = payload.created.length;
            const skipped = payload.skipped;
            setStatus(
                `Imported ${created} new card${created === 1 ? "" : "s"}`
                + (skipped ? `, skipped ${skipped} existing` : "")
                + `.`,
            );
            onChanged && onChanged();
        } catch (err) {
            setStatus(`Import failed: ${err.message || err}`);
        }
    }

    return h("div", { class: "repertoire-header" },
        h("div", { class: "repertoire-header-title" },
            h("h2", null, rep.name),
            h("div", { class: "repertoire-header-meta muted" },
                `${rep.color === "w" ? "White" : "Black"} · ${rep.card_count} cards`,
                rep.due_now > 0 ? `, ${rep.due_now} due now` : "",
            ),
        ),
        h("div", { class: "repertoire-header-actions" },
            h("input", {
                ref: fileInputRef,
                type: "file",
                accept: ".pgn,application/x-chess-pgn,text/plain",
                style: { display: "none" },
                onChange: (e) => {
                    const f = e.target.files && e.target.files[0];
                    importPgn(f);
                    e.target.value = "";  // allow re-import of same file
                },
            }),
            h("button", {
                type: "button",
                class: "repertoire-mode-tab",
                title: "Import a .pgn file into this repertoire",
                onClick: () => fileInputRef.current && fileInputRef.current.click(),
            }, "⤒ Import"),
            h("button", {
                type: "button",
                class: "repertoire-mode-tab",
                title: "Download this repertoire as .pgn",
                onClick: exportPgn,
                disabled: rep.card_count === 0,
            }, "⤓ Export"),
            h("div", { class: "repertoire-mode-tabs" },
                ["practice", "build", "stats"].map((m) => h("button", {
                    key: m,
                    type: "button",
                    class: `repertoire-mode-tab ${mode === m ? "active" : ""}`,
                    onClick: () => onModeChange(m),
                }, m[0].toUpperCase() + m.slice(1))),
            ),
        ),
    );
}


// ---------------------------------------------------------------------------
// Practice pane
// ---------------------------------------------------------------------------

function PracticePane({ rep, onChanged, setStatus }) {
    // Color the user chose to drill *this session*. Defaults to the
    // repertoire's preferred color but can be flipped freely — the same
    // saved line trains as both sides.
    const [practiceColor, setPracticeColor] = useState(rep.color);
    const [card, setCard] = useState(null);
    // What's on the board *right now* — drifts away from card.fen
    // during chain animations between cards in the same line.
    const [boardFen, setBoardFen] = useState(null);
    const [lastMove, setLastMove] = useState(null);
    const [loading, setLoading] = useState(true);
    const [outcome, setOutcome] = useState(null);     // { played_uci, correct }
    const [submitting, setSubmitting] = useState(false);
    const [lineEnd, setLineEnd] = useState(null);     // { fen } or null
    const aliveRef = useRef(true);
    useEffect(() => () => { aliveRef.current = false; }, []);

    const loadNext = useCallback(async (colorOverride) => {
        const col = colorOverride || practiceColor;
        setLoading(true);
        setOutcome(null);
        setLineEnd(null);
        setLastMove(null);
        try {
            const c = await apiGet(
                `/api/repertoires/${rep.id}/cards/next-due?color=${col}`,
            );
            if (!aliveRef.current) return;
            setCard(c);
            setBoardFen(c ? c.fen : null);
        } catch (err) {
            if (aliveRef.current) setStatus(`Load failed: ${err.message || err}`);
        } finally {
            if (aliveRef.current) setLoading(false);
        }
        // `rep.card_count` is in the dep list (not just rep.id) so that
        // an import that bulk-adds cards rerun loadNext for the *same*
        // repertoire — otherwise an "empty rep → import → still empty
        // UI" race makes the user think the import didn't land.
    }, [rep.id, rep.card_count, practiceColor, setStatus]);

    useEffect(() => { loadNext(); }, [loadNext]);

    function switchColor(newColor) {
        if (newColor === practiceColor) return;
        setPracticeColor(newColor);
        // Reload next-due for the new color; useEffect above will pick
        // it up via loadNext's dep.
    }

    const orientation = practiceColor === "b" ? "black" : "white";

    if (loading) {
        return h("div", { class: "repertoire-pane muted" }, "Loading next card…");
    }
    async function restartFromStart() {
        // "Again" = re-drill this line from its first move. We find the
        // first card by querying by-position with the rep's starting FEN.
        // If the rep starts elsewhere (custom starting_fen), that's the
        // root of the line.
        const startFen = rep.starting_fen || STANDARD_FEN;
        const startEpd = epdFromFen(startFen);
        try {
            const c = await apiGet(
                `/api/repertoires/${rep.id}/cards/by-position`
                + `?position_key=${encodeURIComponent(startEpd)}`,
            );
            if (!aliveRef.current) return;
            if (c) {
                // Only restart from start if the practice-color's first
                // card sits at that position — otherwise fall back to
                // next-due so the user doesn't drill the wrong side.
                if (c.fen.split(" ")[1] === practiceColor) {
                    setCard(c);
                    setBoardFen(c.fen);
                    setOutcome(null);
                    setLastMove(null);
                    setLineEnd(null);
                    return;
                }
            }
            await loadNext();
        } catch (err) {
            setStatus(`Restart failed: ${err.message || err}`);
        }
    }

    if (lineEnd) {
        return h("div", { class: "repertoire-pane repertoire-practice" },
            h(PracticeHeader, { practiceColor, onSwitchColor: switchColor }),
            h(LineEndPane, {
                rep,
                fen: lineEnd.fen,
                practiceColor,
                onContinue: () => loadNext(),
                onRestart: restartFromStart,
                setStatus,
            }),
        );
    }
    if (!card) {
        return h("div", { class: "repertoire-pane" },
            h(PracticeHeader, { practiceColor, onSwitchColor: switchColor }),
            h("div", { class: "repertoire-empty muted" },
                `No ${practiceColor === "w" ? "White" : "Black"} cards in this repertoire. `,
                "Add some in Build mode or try the other color.",
            ),
        );
    }

    const fen = boardFen || card.fen;
    const movableColor = turnColorFromFen(fen);  // derived from FEN, never stuck
    const dests = legalDestsMap(fen);

    function onUserMove(orig, dest) {
        const chess = new Chess(fen);
        const piece = chess.get(orig);
        let promo = "";
        if (piece && piece.type === "p") {
            const lastRank = piece.color === "w" ? "8" : "1";
            if (dest[1] === lastRank) {
                const choice = (window.prompt("Promote to (q/r/b/n)?", "q") || "q").toLowerCase();
                promo = ["q", "r", "b", "n"].includes(choice) ? choice : "q";
            }
        }
        const uci = orig + dest + promo;
        const correct = uci === card.expected_move_uci;
        setOutcome({ played_uci: uci, correct });
        setLastMove([uci.slice(0, 2), uci.slice(2, 4)]);
        // Pin the board to the post-move position so chessground doesn't
        // snap the piece back to the card's FEN while we wait for the
        // chain to resolve. submitRating will overwrite boardFen later
        // with the opponent-reply animation target.
        const afterUser = applyUciToFen(fen, uci);
        if (afterUser) setBoardFen(afterUser);
        // Drill semantics: matching the expected move auto-rates Good (3),
        // playing something else auto-rates Again (1) and resets the chain.
        submitRating(correct ? 3 : 1, uci, correct);
    }

    async function submitRating(rating, playedUci, wasCorrect) {
        if (submitting) return;
        setSubmitting(true);
        try {
            await apiSend(
                `/api/repertoires/${rep.id}/cards/${card.id}/review`,
                "POST",
                {
                    rating,
                    played_move_uci: wasCorrect ? null : playedUci,
                },
            );
            onChanged && onChanged();

            // Wrong answer → linger briefly on the "Wrong" feedback so the
            // user reads what the expected move was, then load next.
            if (!wasCorrect) {
                await new Promise((r) => setTimeout(r, 1200));
                if (!aliveRef.current) return;
                await loadNext();
                return;
            }

            // Correct: animate the position after the user's expected
            // move, then walk forward — apply the *opponent's* next card
            // (if any), then look up the *user's* next card from there.
            // The user sees: their move land, the opponent reply animate,
            // and the next prompt appear from the resulting position.
            const fenAfterExpected = applyUciToFen(card.fen, card.expected_move_uci);
            if (!fenAfterExpected) {
                await loadNext();
                return;
            }

            // Look up the opponent's card (turn matches *the other color*).
            const oppEpd = epdFromFen(fenAfterExpected);
            const oppCard = await apiGet(
                `/api/repertoires/${rep.id}/cards/by-position`
                + `?position_key=${encodeURIComponent(oppEpd)}`,
            );
            if (!aliveRef.current) return;

            if (!oppCard) {
                // Line ends here — no saved opponent reply. CTA: play vs engine.
                setBoardFen(fenAfterExpected);
                setLineEnd({ fen: fenAfterExpected });
                return;
            }

            // Animate the opponent's reply over ~700ms (matches chessground's
            // tween) so the user sees the line continue rather than jump.
            const replyUci = oppCard.expected_move_uci;
            const fenAfterReply = applyUciToFen(fenAfterExpected, replyUci);
            if (!fenAfterReply) {
                await loadNext();
                return;
            }
            setBoardFen(fenAfterReply);
            setLastMove([replyUci.slice(0, 2), replyUci.slice(2, 4)]);
            await new Promise((r) => setTimeout(r, 700));
            if (!aliveRef.current) return;

            // Look up the user's next card from the post-reply position.
            const userEpd = epdFromFen(fenAfterReply);
            const nextUserCard = await apiGet(
                `/api/repertoires/${rep.id}/cards/by-position`
                + `?position_key=${encodeURIComponent(userEpd)}`,
            );
            if (!aliveRef.current) return;

            if (nextUserCard) {
                setCard(nextUserCard);
                setBoardFen(nextUserCard.fen);
                setLastMove(null);
                setOutcome(null);
            } else {
                // User's line ends after the opponent's reply.
                setLineEnd({ fen: fenAfterReply });
            }
        } catch (err) {
            setStatus(`Review failed: ${err.message || err}`);
        } finally {
            if (aliveRef.current) setSubmitting(false);
        }
    }

    return h("div", { class: "repertoire-pane repertoire-practice" },
        h(PracticeHeader, { practiceColor, onSwitchColor: switchColor }),
        h("div", { class: "repertoire-practice-content" },
        h("div", { class: "repertoire-board-wrap" },
            h(InteractiveBoard, {
                fen,
                orientation,
                movableColor,
                dests: outcome == null ? dests : null,
                lastMove,
                onMove: onUserMove,
            }),
        ),
        h("div", { class: "repertoire-practice-side" },
            outcome == null
                ? h("div", { class: "repertoire-prompt" },
                    h("div", { class: "repertoire-prompt-title" }, "Your move"),
                    h("div", { class: "muted" }, "Play the move you've memorized."),
                    card.note ? h("div", { class: "repertoire-note muted" }, card.note) : null,
                )
                : h("div", {
                    class: `repertoire-outcome ${outcome.correct ? "ok" : "miss"}`,
                },
                    outcome.correct
                        ? `Correct — ${card.expected_move_san}.`
                        : `Wrong — expected ${card.expected_move_san} (you played ${
                            new Chess(card.fen).move({
                                from: outcome.played_uci.slice(0, 2),
                                to: outcome.played_uci.slice(2, 4),
                                promotion: outcome.played_uci.slice(4) || undefined,
                            })?.san || outcome.played_uci
                        }).`,
                ),
        ),
        ),
    );
}

function PracticeHeader({ practiceColor, onSwitchColor }) {
    return h("div", { class: "repertoire-practice-header" },
        h("span", { class: "muted" }, "Practicing as:"),
        h("div", { class: "repertoire-color-toggle" },
            h("label", { class: practiceColor === "w" ? "active" : "" },
                h("input", {
                    type: "radio",
                    name: "practice-color",
                    value: "w",
                    checked: practiceColor === "w",
                    onChange: () => onSwitchColor("w"),
                }),
                " White",
            ),
            h("label", { class: practiceColor === "b" ? "active" : "" },
                h("input", {
                    type: "radio",
                    name: "practice-color",
                    value: "b",
                    checked: practiceColor === "b",
                    onChange: () => onSwitchColor("b"),
                }),
                " Black",
            ),
        ),
    );
}

// "Line ended" pane shown after the last card of a chain. The user can
// either grab the next due card (continue practicing a different line)
// or spawn a live game from the current position vs the engine.
function LineEndPane({ rep, fen, practiceColor, onContinue, onRestart, setStatus }) {
    const [busy, setBusy] = useState(false);
    const orientation = practiceColor === "b" ? "black" : "white";

    async function playFromHere() {
        if (busy) return;
        const config = await openStartGameDialog({
            title: "Play vs engine from this position",
            defaultColor: practiceColor,
            defaultEngine: "stockfish",
            defaultStrength: 1800,
            defaultTier: "medium",
            confirmLabel: "▶ Start",
        });
        if (!config) return;
        setBusy(true);
        try {
            const body = { ...config, starting_fen: fen };
            const res = await fetch("/api/games", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
            });
            if (!res.ok) throw new Error(await res.text());
            const game = await res.json();
            // Open inside the SPA — openPlayTab focuses an existing tab
            // for the same gameId or creates a new one. Stays in /app.
            openPlayTab(game.id, "Play (from repertoire)");
        } catch (err) {
            setStatus(`Failed to start game: ${err.message || err}`);
            setBusy(false);
        }
    }

    return h("div", { class: "repertoire-practice-content" },
        h("div", { class: "repertoire-board-wrap" },
            h(InteractiveBoard, {
                fen,
                orientation,
                movableColor: null,  // view-only
                dests: null,
            }),
        ),
        h("div", { class: "repertoire-practice-side" },
            h("div", { class: "repertoire-outcome ok" }, "Line complete!"),
            h("div", { class: "muted" },
                "You've reached the end of this line — nothing more memorized from this position.",
            ),
            h("div", { class: "repertoire-line-end-actions" },
                h("button", {
                    type: "button",
                    class: "repertoire-build-save",
                    onClick: onRestart,
                    disabled: busy,
                }, "↻ Again (restart line)"),
                h("button", {
                    type: "button",
                    class: "repertoire-build-save secondary",
                    onClick: playFromHere,
                    disabled: busy,
                }, busy ? "Starting…" : "▶ Play vs engine from here"),
                h("button", {
                    type: "button",
                    class: "repertoire-mode-tab",
                    onClick: onContinue,
                    disabled: busy,
                }, "Next due card →"),
            ),
        ),
    );
}

function RatingButton({ rating, label, onClick, disabled }) {
    return h("button", {
        type: "button",
        class: `repertoire-rating-btn repertoire-rating-${rating}`,
        onClick,
        disabled,
    }, label);
}


// ---------------------------------------------------------------------------
// Build pane — free-roam board + "Save card from this move"
// ---------------------------------------------------------------------------

function BuildPane({ rep, onChanged, setStatus }) {
    const startFen = rep.starting_fen || STANDARD_FEN;
    const [history, setHistory] = useState([]);  // [{fenBefore, fenAfter, uci, san, color}]
    const [currentPly, setCurrentPly] = useState(-1);
    const [note, setNote] = useState("");
    const [cards, setCards] = useState([]);
    const [saving, setSaving] = useState(false);
    const aliveRef = useRef(true);
    useEffect(() => () => { aliveRef.current = false; }, []);

    const loadCards = useCallback(async () => {
        try {
            const res = await apiGet(`/api/repertoires/${rep.id}/cards`);
            if (aliveRef.current) setCards(res.cards || []);
        } catch (err) {
            if (aliveRef.current) setStatus(`Card list failed: ${err.message || err}`);
        }
    }, [rep.id, setStatus]);

    useEffect(() => { loadCards(); }, [loadCards]);

    const fen = fenAtPly(history, currentPly, startFen);
    const dests = legalDestsMap(fen);

    function onUserMove(orig, dest) {
        const chess = new Chess(fen);
        const piece = chess.get(orig);
        let promo = "";
        if (piece && piece.type === "p") {
            const lastRank = piece.color === "w" ? "8" : "1";
            if (dest[1] === lastRank) {
                const choice = (window.prompt("Promote to (q/r/b/n)?", "q") || "q").toLowerCase();
                promo = ["q", "r", "b", "n"].includes(choice) ? choice : "q";
            }
        }
        const move = applyMove(fen, orig, dest, promo);
        if (!move) return;
        const truncated = history.slice(0, currentPly + 1);
        const nextHistory = [...truncated, move];
        setHistory(nextHistory);
        setCurrentPly(nextHistory.length - 1);
    }

    const currentMove = currentPly >= 0 ? history[currentPly] : null;
    const canSaveLast = currentMove != null;
    const canSaveLine = history.length > 0;  // at least one ply played

    async function saveLastMove() {
        if (!canSaveLast || saving) return;
        const mv = currentMove;
        setSaving(true);
        try {
            await apiSend(`/api/repertoires/${rep.id}/cards`, "POST", {
                fen: mv.fenBefore,
                expected_move_uci: mv.uci,
                note: note.trim() || null,
            });
            setStatus(`Saved ${mv.san}.`);
            setNote("");
            await loadCards();
            onChanged && onChanged();
        } catch (err) {
            const msg = String(err.message || err);
            setStatus(msg.startsWith("409")
                ? "A card already exists for this position."
                : `Save failed: ${msg}`);
        } finally {
            if (aliveRef.current) setSaving(false);
        }
    }

    async function saveWholeLine() {
        // Save every ply from 0..currentPly as one card each. Backend
        // bulk endpoint skips duplicates so re-clicking is harmless and
        // partial overlaps with existing cards just add the new tail.
        if (!canSaveLine || saving) return;
        const payload = history.slice(0, currentPly + 1).map((mv) => ({
            fen: mv.fenBefore,
            expected_move_uci: mv.uci,
            note: null,  // notes are per-card, not per-line — applied to single saves only
        }));
        setSaving(true);
        try {
            const res = await apiSend(
                `/api/repertoires/${rep.id}/cards/bulk`,
                "POST",
                { cards: payload },
            );
            const created = res.created.length;
            const skipped = res.skipped;
            setStatus(
                skipped === 0
                    ? `Saved ${created} card${created === 1 ? "" : "s"}.`
                    : `Saved ${created} new, skipped ${skipped} existing.`,
            );
            await loadCards();
            onChanged && onChanged();
        } catch (err) {
            setStatus(`Bulk save failed: ${err.message || err}`);
        } finally {
            if (aliveRef.current) setSaving(false);
        }
    }

    async function deleteCard(card) {
        if (!window.confirm(`Delete card ${card.expected_move_san}?`)) return;
        try {
            await apiSend(`/api/repertoires/${rep.id}/cards/${card.id}`, "DELETE");
            setStatus("Card deleted.");
            await loadCards();
            onChanged && onChanged();
        } catch (err) {
            setStatus(`Delete failed: ${err.message || err}`);
        }
    }

    function goTo(target) {
        let next = target;
        if (next < -1) next = -1;
        if (next > history.length - 1) next = history.length - 1;
        setCurrentPly(next);
    }

    function resetBuilder() {
        setHistory([]);
        setCurrentPly(-1);
        setNote("");
    }

    const orientation = rep.color === "b" ? "black" : "white";

    return h("div", { class: "repertoire-pane repertoire-build" },
        h("div", { class: "repertoire-board-wrap" },
            h(InteractiveBoard, {
                fen,
                orientation,
                movableColor: "both",  // free roam — play both colors
                dests,
                lastMove: lastMoveOf(history, currentPly),
                onMove: onUserMove,
            }),
            h("div", { class: "repertoire-nav-row" },
                h("button", { type: "button", onClick: () => goTo(-1), disabled: currentPly < 0 }, "⏮"),
                h("button", { type: "button", onClick: () => goTo(currentPly - 1), disabled: currentPly < 0 }, "◀"),
                h("button", { type: "button", onClick: () => goTo(currentPly + 1), disabled: currentPly >= history.length - 1 }, "▶"),
                h("button", { type: "button", onClick: () => goTo(history.length - 1), disabled: currentPly >= history.length - 1 }, "⏭"),
                h("button", { type: "button", onClick: resetBuilder, disabled: history.length === 0 }, "Reset"),
                h("span", { class: "repertoire-nav-pos muted" },
                    history.length === 0
                        ? "Starting position — play moves to build a line."
                        : `Ply ${currentPly + 1} / ${history.length}`,
                ),
            ),
        ),
        h("div", { class: "repertoire-build-side" },
            h("div", { class: "repertoire-build-current" },
                h("div", { class: "repertoire-build-label muted" }, "Save"),
                canSaveLast
                    ? h(Fragment, null,
                        h("div", { class: "repertoire-build-san" },
                            `Last move: `, h("strong", null, currentMove.san),
                            ` (${currentMove.color === "w" ? "White" : "Black"})`,
                        ),
                        h("textarea", {
                            class: "repertoire-build-note",
                            placeholder: "Optional note for 'Save last move' (key idea, source game…)",
                            value: note,
                            onInput: (e) => setNote(e.target.value),
                            rows: 2,
                        }),
                        h("div", { class: "repertoire-build-save-row" },
                            h("button", {
                                type: "button",
                                class: "repertoire-build-save",
                                onClick: saveLastMove,
                                disabled: saving,
                            }, saving ? "Saving…" : `Save last move`),
                            h("button", {
                                type: "button",
                                class: "repertoire-build-save secondary",
                                onClick: saveWholeLine,
                                disabled: saving,
                            }, saving ? "Saving…" : `Save whole line (${history.length} plies)`),
                        ),
                        h("div", { class: "repertoire-rating-hint muted" },
                            "Whole line saves every ply as a card (notes ignored). Existing positions are skipped.",
                        ),
                    )
                    : h("div", { class: "muted" },
                        "Play moves on the board to build a line. You can play both sides.",
                    ),
            ),
            h("div", { class: "repertoire-build-cards" },
                h("div", { class: "repertoire-build-label muted" }, `Cards (${cards.length})`),
                cards.length === 0
                    ? h("div", { class: "muted" }, "No cards yet.")
                    : h("ul", { class: "repertoire-card-list" },
                        cards.map((c) => h("li", { key: c.id, class: "repertoire-card-item" },
                            h("span", { class: "repertoire-card-san" }, c.expected_move_san),
                            h("span", { class: "repertoire-card-turn muted" },
                                c.fen.split(" ")[1] === "w" ? "W" : "B",
                            ),
                            h("span", { class: `repertoire-card-state state-${c.state}` }, c.state),
                            h("button", {
                                type: "button",
                                class: "repertoire-card-delete",
                                onClick: () => deleteCard(c),
                                title: "Delete",
                            }, "×"),
                        )),
                    ),
            ),
        ),
    );
}


// ---------------------------------------------------------------------------
// Stats pane
// ---------------------------------------------------------------------------

function StatsPane({ rep }) {
    const [stats, setStats] = useState(null);
    const [err, setErr] = useState(null);

    useEffect(() => {
        let alive = true;
        (async () => {
            try {
                const s = await apiGet(`/api/repertoires/${rep.id}/stats`);
                if (alive) setStats(s);
            } catch (e) {
                if (alive) setErr(e.message || String(e));
            }
        })();
        return () => { alive = false; };
    }, [rep.id]);

    if (err) return h("div", { class: "repertoire-pane muted" }, `Error: ${err}`);
    if (!stats) return h("div", { class: "repertoire-pane muted" }, "Loading stats…");

    const stat = (label, value, hint) => h("div", { class: "repertoire-stat" },
        h("div", { class: "repertoire-stat-value" }, String(value)),
        h("div", { class: "repertoire-stat-label muted" }, label),
        hint ? h("div", { class: "repertoire-stat-hint muted" }, hint) : null,
    );

    return h("div", { class: "repertoire-pane repertoire-stats" },
        h("div", { class: "repertoire-stats-grid" },
            stat("Total", stats.total, "All cards"),
            stat("Due now", stats.due_now, "Ready for review"),
            stat("New", stats.new_count, "Never reviewed"),
            stat("Learning", stats.learning, "In initial steps"),
            stat("Review", stats.review, "Graduated"),
            stat("Relearning", stats.relearning, "Recovering from lapse"),
            stat("Reviews logged", stats.reviews_logged, "Lifetime ratings"),
        ),
    );
}
