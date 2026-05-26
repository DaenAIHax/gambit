// Train view — migrated to Preact for the new shell.
//
// Drill trainer: surfaces past blunders/mistakes as a catalog of
// replayable positions. Click a card → re-spawn the same game vs the
// engine, starting from the move *just before* the bad move.
//
// Endpoints reused (no new ones introduced):
//   GET  /api/training/catalog/openings  — feed the opening filter dropdown
//   GET  /api/training/catalog/replays?eco&phase&classifications&limit
//   POST /api/games                       — spawn the replay
//
// chess.js is pulled from esm.sh because the catalog returns a `uci_prefix`
// array of moves; we need to apply them to get the FEN to show in the
// thumbnail. Same source the legacy train.js used.
//
// The "Start game" modal still lives in the legacy /static/start-game-dialog.js
// (plain DOM, framework-agnostic) — we import it as-is rather than re-build
// it here. When the rest of the shell migrates the spawn flow, this import
// can move to a Preact equivalent.

import { h } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import { Chess } from "https://esm.sh/chess.js@1.0.0";
import {
    openStartGameDialog,
    normalizeOpponent,
} from "/static/start-game-dialog.js";

import { MiniBoard } from "../components/board.js";
import { openReviewTab } from "../app.js";


// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function fenAfterUci(ucis) {
    const chess = new Chess();
    for (const uci of ucis || []) {
        try {
            chess.move({
                from: uci.slice(0, 2),
                to: uci.slice(2, 4),
                promotion: uci.slice(4) || undefined,
            });
        } catch {
            break;
        }
    }
    return chess.fen();
}

function lastMoveFromUci(ucis) {
    if (!ucis || !ucis.length) return null;
    const uci = ucis[ucis.length - 1];
    return [uci.slice(0, 2), uci.slice(2, 4)];
}

function formatDate(iso) {
    if (!iso) return "—";
    try {
        return new Date(iso).toLocaleDateString(undefined, {
            year: "numeric", month: "short", day: "2-digit",
        });
    } catch {
        return iso;
    }
}

function buildCatalogUrl(q) {
    const p = new URLSearchParams();
    if (q.eco) p.set("eco", q.eco);
    if (q.phase) p.set("phase", q.phase);
    p.set("limit", String(q.limit));
    for (const c of q.classifications) p.append("classifications", c);
    return `/api/training/catalog/replays?${p.toString()}`;
}


// ---------------------------------------------------------------------------
// top-level view
// ---------------------------------------------------------------------------

export function TrainView({ tab }) { // eslint-disable-line no-unused-vars
    // Two panes: filter form, then catalog. We don't unmount the form,
    // we just hide it — keeps the user's last filter selection intact
    // when they click "New search".
    const [pane, setPane] = useState("setup"); // "setup" | "catalog"

    const [eco, setEco] = useState("");
    const [phase, setPhase] = useState("");
    const [classBlunder, setClassBlunder] = useState(true);
    const [classMistake, setClassMistake] = useState(true);
    const [classInaccuracy, setClassInaccuracy] = useState(false);
    const [limit, setLimit] = useState(30);

    const [openings, setOpenings] = useState([]);
    const [haveAnyAnalyzed, setHaveAnyAnalyzed] = useState(null);

    const [items, setItems] = useState(null); // null = no search yet
    const [searching, setSearching] = useState(false);
    const [errorMsg, setErrorMsg] = useState("");

    // Load the openings filter dropdown once. Doubles as a probe for
    // "has the user analyzed any games yet?" — distinguishing 0 rows
    // from 0 analyzed games is what powers the friendlier empty state.
    useEffect(() => {
        let cancelled = false;
        (async () => {
            try {
                const res = await fetch("/api/training/catalog/openings");
                if (!res.ok) {
                    if (!cancelled) setHaveAnyAnalyzed(false);
                    return;
                }
                const rows = await res.json();
                if (cancelled) return;
                setOpenings(rows);
                setHaveAnyAnalyzed(rows.length > 0);
            } catch {
                if (!cancelled) setHaveAnyAnalyzed(false);
            }
        })();
        return () => { cancelled = true; };
    }, []);

    function collectFilters() {
        const classifications = [];
        if (classBlunder) classifications.push("blunder");
        if (classMistake) classifications.push("mistake");
        if (classInaccuracy) classifications.push("inaccuracy");
        const lim = Math.max(1, Math.min(100, parseInt(limit, 10) || 30));
        return {
            eco: eco || null,
            phase: phase || null,
            classifications,
            limit: lim,
        };
    }

    async function findPositions() {
        const q = collectFilters();
        setErrorMsg("");
        setSearching(true);
        try {
            const res = await fetch(buildCatalogUrl(q));
            if (!res.ok) throw new Error(await res.text());
            const data = await res.json();
            setItems(data);
            setPane("catalog");
        } catch (err) {
            setErrorMsg(`Search failed: ${err.message}`);
        } finally {
            setSearching(false);
        }
    }

    function backToSetup() {
        setPane("setup");
    }

    return h("div", { class: "train-view" },
        pane === "setup"
            ? h(SetupPane, {
                eco, setEco,
                phase, setPhase,
                classBlunder, setClassBlunder,
                classMistake, setClassMistake,
                classInaccuracy, setClassInaccuracy,
                limit, setLimit,
                openings,
                searching,
                errorMsg,
                onFind: findPositions,
            })
            : h(CatalogPane, {
                items: items || [],
                haveAnyAnalyzed,
                onBack: backToSetup,
            }),
    );
}


// ---------------------------------------------------------------------------
// Setup pane (filter form)
// ---------------------------------------------------------------------------

function SetupPane(props) {
    const {
        eco, setEco,
        phase, setPhase,
        classBlunder, setClassBlunder,
        classMistake, setClassMistake,
        classInaccuracy, setClassInaccuracy,
        limit, setLimit,
        openings,
        searching,
        errorMsg,
        onFind,
    } = props;

    return h("section", { class: "table-card train-view-setup" },
        h("div", { class: "table-card-header" },
            h("h2", null, "Find positions to replay"),
            h("div", { class: "table-card-meta" },
                "Replay positions where you previously blundered or made a mistake — ",
                "against the engine, from where you went wrong.",
            ),
        ),
        h("div", { class: "llm-settings" },
            h("label", { class: "llm-row" },
                h("span", null, "Opening"),
                h("select", {
                    value: eco,
                    onChange: (e) => setEco(e.target.value),
                },
                    h("option", { value: "" }, "Any opening"),
                    ...openings.map(o => h("option", { value: o.eco },
                        `${o.eco} — ${o.name || "?"} (${o.n_mistakes})`,
                    )),
                ),
            ),
            h("label", { class: "llm-row" },
                h("span", null, "Phase"),
                h("select", {
                    value: phase,
                    onChange: (e) => setPhase(e.target.value),
                },
                    h("option", { value: "" }, "Any phase"),
                    h("option", { value: "opening" }, "Opening"),
                    h("option", { value: "middlegame" }, "Middlegame"),
                    h("option", { value: "endgame" }, "Endgame"),
                ),
            ),
            h("label", { class: "llm-row train-view-severity-row" },
                h("span", null, "Severity"),
                h("span", { class: "train-view-chips" },
                    h("label", { class: "train-view-chip" },
                        h("input", {
                            type: "checkbox",
                            checked: classBlunder,
                            onChange: (e) => setClassBlunder(e.target.checked),
                        }),
                        " blunder",
                    ),
                    h("label", { class: "train-view-chip" },
                        h("input", {
                            type: "checkbox",
                            checked: classMistake,
                            onChange: (e) => setClassMistake(e.target.checked),
                        }),
                        " mistake",
                    ),
                    h("label", { class: "train-view-chip" },
                        h("input", {
                            type: "checkbox",
                            checked: classInaccuracy,
                            onChange: (e) => setClassInaccuracy(e.target.checked),
                        }),
                        " inaccuracy",
                    ),
                ),
            ),
            h("label", { class: "llm-row" },
                h("span", null, "Max results"),
                h("input", {
                    type: "number",
                    min: "1",
                    max: "100",
                    value: limit,
                    onInput: (e) => setLimit(e.target.value),
                }),
            ),
            h("div", { class: "llm-actions" },
                h("button", {
                    type: "button",
                    onClick: onFind,
                    disabled: searching,
                }, searching ? "Searching…" : "Find positions"),
            ),
            errorMsg
                ? h("div", { class: "llm-status muted" }, errorMsg)
                : null,
        ),
    );
}


// ---------------------------------------------------------------------------
// Catalog pane (grid of replay cards)
// ---------------------------------------------------------------------------

function CatalogPane({ items, haveAnyAnalyzed, onBack }) {
    const summary = items.length
        ? `${items.length} position${items.length === 1 ? "" : "s"} found`
        : "0 positions found";

    return h("section", { class: "table-card train-view-catalog" },
        h("div", { class: "table-card-header" },
            h("h2", null, "Replay catalog"),
            h("div", { class: "table-card-meta" }, summary),
        ),
        h("div", { class: "llm-actions", style: "margin-bottom:0.75rem;" },
            h("button", { type: "button", onClick: onBack }, "New search"),
        ),
        items.length === 0
            ? h(EmptyState, { haveAnyAnalyzed })
            : h("div", { class: "train-view-grid" },
                items.map(item => h(CatalogCard, {
                    key: `${item.game_id}-${item.move_number}-${item.side}`,
                    item,
                })),
            ),
    );
}

function EmptyState({ haveAnyAnalyzed }) {
    if (haveAnyAnalyzed === false) {
        return h("div", { class: "train-view-empty" },
            h("strong", null, "No analyzed games yet."),
            h("br"),
            "Train surfaces your past blunders and mistakes — but those only ",
            "exist after Stockfish has reviewed your games. Open ",
            h("a", { href: "/games" }, "All games"),
            " and click ",
            h("em", null, "Analizza"),
            " on the games you want to drill from.",
        );
    }
    return h("div", { class: "train-view-empty" },
        "No matching positions for these filters. Loosen them, or analyze more games.",
    );
}


// ---------------------------------------------------------------------------
// One catalog card — miniboard + metadata + replay action
// ---------------------------------------------------------------------------

function CatalogCard({ item }) {
    const [busy, setBusy] = useState(false);
    const [err, setErr] = useState("");

    // Computing the FEN from the UCI prefix runs chess.js once per item.
    // Memoize so re-renders (e.g. busy state flip) don't repeat the work.
    const fen = useMemo(() => fenAfterUci(item.uci_prefix), [item.uci_prefix]);
    const lastMove = useMemo(() => lastMoveFromUci(item.uci_prefix), [item.uci_prefix]);

    const dot = item.side === "w" ? "." : "...";
    const cplSuffix = item.centipawn_loss != null ? ` · −${item.centipawn_loss}cp` : "";
    const ecoLabel = item.source_eco
        ? `${item.source_eco} — ${item.source_opening || "unnamed"}`
        : "unclassified";
    const oppLabel = item.opponent_strength != null
        ? `${item.opponent_type} ${item.opponent_strength}`
        : item.opponent_type;
    const userColorLabel = item.user_color === "w" ? "White" : "Black";
    const orientation = item.user_color === "b" ? "black" : "white";

    async function onReplay() {
        const norm = normalizeOpponent(item.opponent_type, item.opponent_strength);
        const config = await openStartGameDialog({
            title: `Replay ${item.move_number}${dot} ${item.san}`,
            defaultColor: item.user_color || "w",
            defaultEngine: norm.engine,
            defaultStrength: norm.strength,
            defaultTier: norm.tier || "medium",
            confirmLabel: "▶ Start replay",
        });
        if (!config) return;

        setBusy(true);
        setErr("");
        try {
            const body = {
                ...config,
                start_moves: Array.isArray(item.uci_prefix) ? item.uci_prefix : [],
            };
            const res = await fetch("/api/games", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
            });
            if (!res.ok) throw new Error(await res.text());
            const newGame = await res.json();
            // The play-vs-engine page lives at /?game=<id>. Per the legacy
            // train.js and review.js spawn flows, that's where the replay
            // becomes interactive.
            window.location.href = `/?game=${encodeURIComponent(newGame.id)}`;
        } catch (e) {
            setErr(e.message);
            setBusy(false);
        }
    }

    return h("div", { class: "train-view-card" },
        h("div", { class: "train-view-card-board" },
            h(MiniBoard, {
                fen,
                orientation,
                size: 160,
                lastMove,
            }),
        ),
        h("div", { class: "train-view-card-body" },
            h("div", { class: "train-view-card-move" },
                h("span", { class: "train-view-ply" }, `${item.move_number}${dot}`),
                h("span", { class: "train-view-san" }, item.san),
                h("span", {
                    class: `train-view-cls train-view-cls-${item.classification}`,
                }, `${item.classification}${cplSuffix}`),
            ),
            h("div", { class: "train-view-card-meta" },
                h("strong", null, ecoLabel),
                h("br"),
                `You ${userColorLabel} vs ${oppLabel} · ${formatDate(item.played_at)}`,
            ),
            h("div", { class: "llm-actions train-view-card-actions" },
                h("button", {
                    type: "button",
                    class: "train-view-replay-btn",
                    onClick: onReplay,
                    disabled: busy,
                }, busy ? "▶ Starting…" : "▶ Replay vs engine"),
                h("a", {
                    class: "train-view-review-link",
                    href: `/games/${encodeURIComponent(item.game_id)}`,
                    onClick: (e) => {
                        if (e.button !== 0 || e.metaKey || e.ctrlKey
                            || e.shiftKey) return;
                        e.preventDefault();
                        openReviewTab(item.game_id, "Review");
                    },
                }, "Open review"),
            ),
            err ? h("div", { class: "llm-status muted" }, `Could not start: ${err}`) : null,
        ),
    );
}
