// Search view — migrated to Preact for the new shell.
//
// Cross-game FEN position search. The legacy /search page renders a
// Chessground mini-board so users can drag-edit the position; this
// first port intentionally skips that and uses a plain FEN textarea
// plus a small textual breakdown (side-to-move, castling rights).
// The filter form + results table are otherwise a 1:1 port.

import { h } from "preact";
import { useEffect, useState } from "preact/hooks";

import { openReviewTab } from "../app.js";

const STARTING_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

export function SearchView() {
    const [fen, setFen] = useState(STARTING_FEN);
    const [kind, setKind] = useState("");
    const [userColor, setUserColor] = useState("");
    const [result, setResult] = useState("");
    const [eco, setEco] = useState("");
    const [dateFrom, setDateFrom] = useState("");
    const [dateTo, setDateTo] = useState("");

    const [busy, setBusy] = useState(false);
    const [status, setStatus] = useState("");
    const [payload, setPayload] = useState(null);
    const [error, setError] = useState(null);

    // Deep-link support: ?fen=... pre-fills and auto-runs the search,
    // matching the legacy page's behavior.
    useEffect(() => {
        const params = new URL(window.location.href).searchParams;
        const initialFen = params.get("fen");
        if (initialFen) {
            setFen(initialFen);
            doSearch(initialFen);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    function resetToStarting() {
        setFen(STARTING_FEN);
    }

    function collectFilters() {
        const trim = (v) => {
            const s = (v || "").trim();
            return s ? s : null;
        };
        const dateOr = (v, suffix) => {
            const s = trim(v);
            return s ? `${s}T${suffix}` : null;
        };
        return {
            kind: trim(kind),
            user_color: trim(userColor),
            result: trim(result),
            eco_prefix: trim(eco),
            date_from: dateOr(dateFrom, "00:00:00"),
            date_to: dateOr(dateTo, "23:59:59"),
        };
    }

    async function doSearch(fenOverride) {
        const fenToUse = (fenOverride || fen || "").trim();
        if (!fenToUse) {
            setStatus("Enter a FEN first.");
            return;
        }
        setBusy(true);
        setError(null);
        setStatus("Searching…");
        try {
            const resp = await fetch("/api/search/positions", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    fen: fenToUse,
                    filters: collectFilters(),
                    limit: 200,
                }),
            });
            if (!resp.ok) {
                const txt = await resp.text();
                throw new Error(`HTTP ${resp.status}: ${txt}`);
            }
            const data = await resp.json();
            setPayload(data);
            const total = data.total || 0;
            const trunc = data.truncated ? ` (showing first ${data.results.length})` : "";
            setStatus(total === 0
                ? "No matches."
                : `${total} ${total === 1 ? "match" : "matches"}${trunc}.`);
        } catch (err) {
            setPayload(null);
            setError(err.message || String(err));
            setStatus(`Search failed: ${err.message || err}`);
        } finally {
            setBusy(false);
        }
    }

    function onSubmit(e) {
        e.preventDefault();
        doSearch();
    }

    return h("div", { class: "search-view" },
        h(FenCard, {
            fen,
            setFen,
            resetToStarting,
            busy,
        }),
        h(FiltersCard, {
            kind, setKind,
            userColor, setUserColor,
            result, setResult,
            eco, setEco,
            dateFrom, setDateFrom,
            dateTo, setDateTo,
            busy,
            onSubmit,
            status,
        }),
        h(ResultsCard, { payload, error, busy }),
    );
}

// ---- FEN input card ---------------------------------------------------

function parseFenParts(fen) {
    const parts = (fen || "").trim().split(/\s+/);
    const board = parts[0] || "";
    const side = parts[1] === "b" ? "black" : parts[1] === "w" ? "white" : "?";
    const castling = parts[2] && parts[2] !== "-" ? parts[2] : "(none)";
    const ep = parts[3] && parts[3] !== "-" ? parts[3] : "(none)";
    const halfmove = parts[4] || "?";
    const fullmove = parts[5] || "?";
    return { board, side, castling, ep, halfmove, fullmove };
}

function FenCard({ fen, setFen, resetToStarting, busy }) {
    const parts = parseFenParts(fen);
    return h("section", { class: "table-card" },
        h("div", { class: "table-card-header" },
            h("h2", null, "Position (FEN)"),
            h("div", { class: "table-card-meta" },
                "Paste a FEN string to search for every game where this exact ",
                "position appeared. The drag-to-edit board lives on the legacy ",
                "/search page; this view is text-only for now.",
            ),
        ),
        h("div", { class: "llm-settings" },
            h("label", { class: "llm-row search-view-fen-row" },
                h("span", null, "FEN"),
                h("textarea", {
                    class: "search-view-fen-input",
                    rows: 2,
                    spellcheck: false,
                    autocomplete: "off",
                    value: fen,
                    onInput: (e) => setFen(e.target.value),
                    disabled: busy,
                }),
            ),
            h("div", { class: "search-view-fen-summary" },
                h("span", null, "Side to move: ",
                    h("strong", null, parts.side)),
                h("span", null, " · Castling: ",
                    h("strong", null, parts.castling)),
                h("span", null, " · En passant: ",
                    h("strong", null, parts.ep)),
                h("span", null, " · Move: ",
                    h("strong", null, parts.fullmove),
                    " (halfmove clock ", parts.halfmove, ")"),
            ),
            h("div", { class: "llm-actions" },
                h("button", {
                    type: "button",
                    onClick: resetToStarting,
                    disabled: busy,
                }, "Starting position"),
            ),
        ),
    );
}

// ---- Filters card -----------------------------------------------------

function FiltersCard({
    kind, setKind,
    userColor, setUserColor,
    result, setResult,
    eco, setEco,
    dateFrom, setDateFrom,
    dateTo, setDateTo,
    busy, onSubmit, status,
}) {
    return h("section", { class: "table-card" },
        h("div", { class: "table-card-header" },
            h("h2", null, "Filters"),
            h("div", { class: "table-card-meta" },
                "Narrow the search to a subset of your library.",
            ),
        ),
        h("form", { class: "llm-settings", onSubmit },
            h("label", { class: "llm-row" },
                h("span", null, "Game kind"),
                h("select", {
                    value: kind,
                    onChange: (e) => setKind(e.target.value),
                    disabled: busy,
                },
                    h("option", { value: "" }, "any"),
                    h("option", { value: "played" }, "played by me"),
                    h("option", { value: "study" }, "study material"),
                ),
            ),
            h("label", { class: "llm-row" },
                h("span", null, "My color"),
                h("select", {
                    value: userColor,
                    onChange: (e) => setUserColor(e.target.value),
                    disabled: busy,
                },
                    h("option", { value: "" }, "any"),
                    h("option", { value: "w" }, "white"),
                    h("option", { value: "b" }, "black"),
                ),
            ),
            h("label", { class: "llm-row" },
                h("span", null, "Result"),
                h("select", {
                    value: result,
                    onChange: (e) => setResult(e.target.value),
                    disabled: busy,
                },
                    h("option", { value: "" }, "any"),
                    h("option", { value: "1-0" }, "1–0"),
                    h("option", { value: "0-1" }, "0–1"),
                    h("option", { value: "1/2" }, "½–½"),
                ),
            ),
            h("label", { class: "llm-row" },
                h("span", null, "ECO prefix"),
                h("input", {
                    type: "text",
                    maxlength: 3,
                    placeholder: "e.g. B or B22",
                    value: eco,
                    onInput: (e) => setEco(e.target.value),
                    disabled: busy,
                }),
            ),
            h("label", { class: "llm-row" },
                h("span", null, "From date"),
                h("input", {
                    type: "date",
                    value: dateFrom,
                    onInput: (e) => setDateFrom(e.target.value),
                    disabled: busy,
                }),
            ),
            h("label", { class: "llm-row" },
                h("span", null, "To date"),
                h("input", {
                    type: "date",
                    value: dateTo,
                    onInput: (e) => setDateTo(e.target.value),
                    disabled: busy,
                }),
            ),
            h("div", { class: "llm-actions" },
                h("button", {
                    type: "submit",
                    disabled: busy,
                }, busy ? "Searching…" : "Search"),
            ),
            h("div", { class: "llm-status muted" }, status || " "),
        ),
    );
}

// ---- Results card -----------------------------------------------------

function fmtDate(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toISOString().slice(0, 10);
}

function userResultClass(userColor, result) {
    if (!result) return "";
    if (result === "1/2") return "draw";
    if (result === "1-0" && userColor === "w") return "win";
    if (result === "0-1" && userColor === "b") return "win";
    return "loss";
}

function ResultCell({ userColor, result }) {
    if (!result) return h("span", { class: "muted" }, "—");
    const cls = userResultClass(userColor, result);
    const label = result === "1/2" ? "½–½" : result;
    return h("span", { class: `res-result ${cls}` }, label);
}

function fmtOpponent(typ, strength) {
    if (!typ) return "—";
    if (strength) return `${typ} · ${strength}`;
    return typ;
}

function ResultsCard({ payload, error, busy }) {
    if (error) {
        return h("section", { class: "table-card" },
            h("div", { class: "table-card-header" },
                h("h2", null, "Results"),
            ),
            h("div", { class: "search-view-empty" },
                "Search failed: ", error,
            ),
        );
    }

    if (!payload) {
        return h("section", { class: "table-card" },
            h("div", { class: "table-card-header" },
                h("h2", null, "Results"),
            ),
            h("div", { class: "search-view-empty" },
                busy
                    ? "Searching…"
                    : "Run a search to see matching games.",
            ),
        );
    }

    if (!payload.total) {
        return h("section", { class: "table-card" },
            h("div", { class: "table-card-header" },
                h("h2", null, "Results"),
            ),
            h("div", { class: "search-view-empty" },
                "No games contain this position.",
            ),
        );
    }

    const rows = payload.results.map((r) => {
        const colorClass = r.user_color === "w" ? "res-color-w" : "res-color-b";
        const colorGlyph = r.user_color === "w" ? "♔" : "♚";
        const ecoLabel = r.eco_code
            ? h("span", { title: r.opening_name || "" }, r.eco_code)
            : h("span", { class: "muted" }, "—");
        const moveLabel = r.position && r.position.move_san
            ? `${r.position.move_number}${r.position.side_to_move === "w" ? "..." : "."} ${r.position.move_san}`
            : h("span", { class: "muted" }, "start");
        return h("tr", { key: r.game_id },
            h("td", null, fmtDate(r.played_at)),
            h("td", {
                class: colorClass,
                title: r.user_color === "w" ? "white" : "black",
            }, colorGlyph),
            h("td", null, fmtOpponent(r.opponent_type, r.opponent_strength)),
            h("td", null, ecoLabel),
            h("td", null, h(ResultCell, { userColor: r.user_color, result: r.result })),
            h("td", null, r.kind === "study"
                ? h("span", { class: "muted" }, "study")
                : ""),
            h("td", null, moveLabel),
            h("td", null,
                h("a", {
                    class: "search-view-game-link",
                    href: `/games/${r.game_id}`,
                    onClick: (e) => {
                        if (e.button !== 0 || e.metaKey || e.ctrlKey
                            || e.shiftKey) return;
                        e.preventDefault();
                        const title = fmtOpponent(r.opponent_type, r.opponent_strength)
                            || "Review";
                        openReviewTab(r.game_id, title);
                    },
                }, "open →"),
            ),
        );
    });

    const truncNote = payload.truncated
        ? h("span", { class: "muted" },
            ` (showing first ${payload.results.length})`)
        : null;
    const noun = payload.total === 1 ? "match" : "matches";

    return h("section", { class: "table-card" },
        h("div", { class: "table-card-header" },
            h("h2", null, "Results"),
            h("div", { class: "table-card-meta" },
                h("strong", null, String(payload.total)), " ", noun, truncNote,
            ),
        ),
        h("div", { class: "search-view-results-wrap" },
            h("table", { class: "search-view-results-table" },
                h("thead", null,
                    h("tr", null,
                        h("th", null, "Date"),
                        h("th", null, "Me"),
                        h("th", null, "Opponent"),
                        h("th", null, "ECO"),
                        h("th", null, "Result"),
                        h("th", null, ""),
                        h("th", null, "At move"),
                        h("th", null, ""),
                    ),
                ),
                h("tbody", null, rows),
            ),
        ),
    );
}
