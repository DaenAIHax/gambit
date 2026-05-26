// Games view — Preact port of the legacy /games list, scoped to read-only
// browsing. The legacy page (still live at /games) keeps bulk select, bulk
// delete, collection assignment, PGN import, pack import/export, and the
// batch-analyze flow. This view migrates only the table + filters +
// paginated browsing + click-a-row to open the legacy review.
//
// API surface used here (intentionally narrow):
//   GET /api/games?limit=&offset=&kind=&collection_id=&source=
//   GET /api/collections
//
// The backend currently does not accept since/until/result/opening filters
// on /api/games, so those filters are applied client-side over the page
// returned by the server. That keeps the contract here additive with the
// existing endpoint — no backend changes needed for the shell migration.

import { h, Fragment } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";

import { openReviewTab } from "../app.js";

const PAGE_SIZE = 50;

const KIND_OPTIONS = [
    { value: "", label: "All" },
    { value: "played", label: "Played" },
    { value: "study", label: "Study" },
];

const RESULT_OPTIONS = [
    { value: "", label: "Any result" },
    { value: "1-0", label: "1–0 (white wins)" },
    { value: "0-1", label: "0–1 (black wins)" },
    { value: "1/2", label: "½–½ (draw)" },
    { value: "none", label: "No result recorded" },
];

function fmtDate(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "—";
    return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "2-digit" })
        + " " + d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

function fmtCpLoss(v) {
    if (v == null) return "—";
    return v.toFixed(1) + " cp";
}

function fmtResultCell(r, userColor) {
    if (!r) return h("span", { class: "muted" }, "—");
    if (r === "1/2") return h("span", { class: "result" }, "½–½");
    const userWon = (r === "1-0" && userColor === "w") || (r === "0-1" && userColor === "b");
    const userLost = (r === "0-1" && userColor === "w") || (r === "1-0" && userColor === "b");
    const cls = userWon ? "result win" : userLost ? "result loss" : "result";
    return h("span", { class: cls }, r);
}

function toDateOnly(iso) {
    if (!iso) return null;
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    // Normalise to a yyyy-mm-dd string so we can compare with the date
    // inputs without TZ surprises.
    return d.toISOString().slice(0, 10);
}

function applyClientFilters(rows, { since, until, result, opening }) {
    const op = opening.trim().toLowerCase();
    return rows.filter((r) => {
        if (since) {
            const d = toDateOnly(r.played_at);
            if (!d || d < since) return false;
        }
        if (until) {
            const d = toDateOnly(r.played_at);
            if (!d || d > until) return false;
        }
        if (result) {
            if (result === "none") {
                if (r.result) return false;
            } else if (r.result !== result) {
                return false;
            }
        }
        if (op) {
            const eco = (r.eco_code || "").toLowerCase();
            const name = (r.opening_name || "").toLowerCase();
            if (!eco.startsWith(op) && !name.includes(op)) return false;
        }
        return true;
    });
}

export function GamesView({ tab }) {
    // `tab` is accepted to match the shell signature but ignored — Games
    // is a single-pane view for now.
    void tab;

    const [kind, setKind] = useState("");
    const [collectionId, setCollectionId] = useState("");
    const [since, setSince] = useState("");
    const [until, setUntil] = useState("");
    const [result, setResult] = useState("");
    const [opening, setOpening] = useState("");
    const [page, setPage] = useState(0);

    const [collections, setCollections] = useState([]);
    const [collectionsErr, setCollectionsErr] = useState(null);

    const [serverRows, setServerRows] = useState([]);
    const [hasMore, setHasMore] = useState(false);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(null);

    // Load collections once for the dropdown.
    useEffect(() => {
        let cancelled = false;
        (async () => {
            try {
                const res = await fetch("/api/collections");
                if (!res.ok) throw new Error(await res.text());
                const data = await res.json();
                if (!cancelled) setCollections(Array.isArray(data) ? data : []);
            } catch (err) {
                if (!cancelled) setCollectionsErr(err.message || String(err));
            }
        })();
        return () => { cancelled = true; };
    }, []);

    // Reset to page 0 whenever any filter changes. Without this you can
    // page past the end of the new filtered set and see "empty page" even
    // though results exist on page 0.
    useEffect(() => {
        setPage(0);
    }, [kind, collectionId, since, until, result, opening]);

    // Fetch the server page on kind/collection/page change. since/until/
    // result/opening are applied client-side below so they don't trigger
    // a refetch — the server doesn't accept them anyway.
    useEffect(() => {
        let cancelled = false;
        setLoading(true);
        setError(null);
        (async () => {
            try {
                // Over-fetch by 1 so we can tell whether there's a next
                // page without a separate count query.
                const params = new URLSearchParams();
                params.set("limit", String(PAGE_SIZE + 1));
                params.set("offset", String(page * PAGE_SIZE));
                if (kind) params.set("kind", kind);
                if (collectionId) params.set("collection_id", collectionId);
                const res = await fetch(`/api/games?${params.toString()}`);
                if (!res.ok) throw new Error(await res.text());
                const data = await res.json();
                if (cancelled) return;
                const rows = Array.isArray(data) ? data : [];
                setHasMore(rows.length > PAGE_SIZE);
                setServerRows(rows.slice(0, PAGE_SIZE));
            } catch (err) {
                if (!cancelled) setError(err.message || String(err));
            } finally {
                if (!cancelled) setLoading(false);
            }
        })();
        return () => { cancelled = true; };
    }, [kind, collectionId, page]);

    const visibleRows = useMemo(
        () => applyClientFilters(serverRows, { since, until, result, opening }),
        [serverRows, since, until, result, opening],
    );

    const clientFiltered = serverRows.length !== visibleRows.length;

    return h("div", { class: "games-view" },
        h(HeaderCard),
        h(FiltersCard, {
            kind, setKind,
            collectionId, setCollectionId,
            collections, collectionsErr,
            since, setSince,
            until, setUntil,
            result, setResult,
            opening, setOpening,
        }),
        h(TableCard, {
            rows: visibleRows,
            loading,
            error,
            page,
            hasMore,
            clientFiltered,
            serverCount: serverRows.length,
            onPrev: () => setPage((p) => Math.max(0, p - 1)),
            onNext: () => setPage((p) => p + 1),
        }),
    );
}

function HeaderCard() {
    return h("section", { class: "table-card" },
        h("div", { class: "table-card-header" },
            h("h2", null, "Games"),
            h("div", { class: "table-card-meta" },
                "Browse your imported games and open one to review. ",
                "For bulk select, folder assignment, PGN import, and pack ",
                "import/export, use the legacy page.",
            ),
        ),
        h("div", { class: "llm-actions" },
            h("a", {
                href: "/games",
                class: "shell-link-btn",
            }, "Open legacy /games for import + bulk actions →"),
        ),
    );
}

function FiltersCard(props) {
    const {
        kind, setKind,
        collectionId, setCollectionId,
        collections, collectionsErr,
        since, setSince,
        until, setUntil,
        result, setResult,
        opening, setOpening,
    } = props;
    return h("section", { class: "table-card" },
        h("div", { class: "table-card-header" },
            h("h2", null, "Filters"),
            h("div", { class: "table-card-meta" },
                "Kind + folder filter server-side; date, result, and opening ",
                "narrow the current page client-side.",
            ),
        ),
        h("div", { class: "llm-settings" },
            h("div", { class: "llm-row" },
                h("span", null, "Kind"),
                h("div", { class: "kind-tabs", role: "tablist", "aria-label": "Kind" },
                    KIND_OPTIONS.map((opt) => h("button", {
                        type: "button",
                        class: "kind-tab" + (kind === opt.value ? " active" : ""),
                        role: "tab",
                        "aria-selected": kind === opt.value ? "true" : "false",
                        onClick: () => setKind(opt.value),
                    }, opt.label)),
                ),
            ),
            h("label", { class: "llm-row" },
                h("span", null, "Folder"),
                h("select", {
                    value: collectionId,
                    onChange: (e) => setCollectionId(e.target.value),
                    disabled: !!collectionsErr,
                },
                    h("option", { value: "" }, collectionsErr
                        ? `All folders (load failed: ${collectionsErr})`
                        : "All folders"),
                    collections.map((c) => h("option", {
                        value: c.id,
                        key: c.id,
                    }, c.name + (c.game_count != null ? ` (${c.game_count})` : ""))),
                ),
            ),
            h("label", { class: "llm-row" },
                h("span", null, "Date from"),
                h("input", {
                    type: "date",
                    value: since,
                    onInput: (e) => setSince(e.target.value),
                }),
            ),
            h("label", { class: "llm-row" },
                h("span", null, "Date to"),
                h("input", {
                    type: "date",
                    value: until,
                    onInput: (e) => setUntil(e.target.value),
                }),
            ),
            h("label", { class: "llm-row" },
                h("span", null, "Result"),
                h("select", {
                    value: result,
                    onChange: (e) => setResult(e.target.value),
                },
                    RESULT_OPTIONS.map((opt) => h("option", {
                        value: opt.value,
                        key: opt.value || "any",
                    }, opt.label)),
                ),
            ),
            h("label", { class: "llm-row" },
                h("span", null, "Opening / ECO"),
                h("input", {
                    type: "text",
                    placeholder: "e.g. B12 or Caro-Kann",
                    value: opening,
                    onInput: (e) => setOpening(e.target.value),
                }),
            ),
        ),
    );
}

function TableCard(props) {
    const {
        rows, loading, error, page, hasMore,
        clientFiltered, serverCount,
        onPrev, onNext,
    } = props;

    // "Total pages" is unknown because the API doesn't return a count.
    // We treat the current page as authoritative and use hasMore (from
    // the over-fetch trick) to decide whether Next is enabled.
    const pageLabel = hasMore
        ? `Page ${page + 1}`
        : `Page ${page + 1} of ${page + 1}`;

    const meta = loading
        ? "Loading…"
        : clientFiltered
            ? `${rows.length} of ${serverCount} on this page match local filters`
            : `${rows.length} games on this page`;

    return h("section", { class: "table-card" },
        h("div", { class: "table-card-header" },
            h("h2", null, "Results"),
            h("div", { class: "table-card-meta" }, meta),
        ),
        h("div", { class: "table-wrap" },
            h("table", { class: "games-view-table" },
                h("thead", null,
                    h("tr", null,
                        h("th", null, "Date"),
                        h("th", null, "You"),
                        h("th", null, "Opponent"),
                        h("th", { class: "num" }, "Rating"),
                        h("th", { class: "num" }, "Result"),
                        h("th", null, "ECO"),
                        h("th", null, "Opening"),
                        h("th", { class: "num" }, "Mean cp_loss"),
                    ),
                ),
                h("tbody", null, renderBody(rows, loading, error)),
            ),
        ),
        h("div", { class: "llm-actions games-view-pager" },
            h("button", {
                type: "button",
                onClick: onPrev,
                disabled: loading || page === 0,
            }, "← Previous"),
            h("span", { class: "muted small" }, pageLabel),
            h("button", {
                type: "button",
                onClick: onNext,
                disabled: loading || !hasMore,
            }, "Next →"),
        ),
    );
}

function renderBody(rows, loading, error) {
    if (loading) {
        return h("tr", null,
            h("td", { colspan: 8, class: "muted" }, "Loading…"));
    }
    if (error) {
        return h("tr", null,
            h("td", { colspan: 8, class: "muted" }, `Error: ${error}`));
    }
    if (!rows.length) {
        return h("tr", null,
            h("td", { colspan: 8, class: "muted" }, "No games match."));
    }
    return rows.map((r) => h(GameRow, { row: r, key: r.id }));
}

function GameRow({ row }) {
    // Each row opens a Review tab in the SPA. The first cell keeps a
    // real <a href="/games/{id}"> so right/middle/Cmd-click still
    // route to the legacy page (handy as an escape hatch); a normal
    // left-click on the row spawns the SPA tab instead.
    const href = `/games/${row.id}`;
    const dateLabel = fmtDate(row.played_at);
    const reviewTitle = `${dateLabel || "Game"} · ${row.opponent_type || ""}`
        .replace(/\s*·\s*$/, "");
    const openInTab = (e) => {
        e.preventDefault();
        e.stopPropagation();
        openReviewTab(row.id, reviewTitle);
    };
    const onRowClick = (e) => {
        if (e.defaultPrevented) return;
        if (window.getSelection && window.getSelection().toString()) return;
        // Middle-click and Cmd/Ctrl-click should keep their native
        // open-in-new-tab semantics, which only fire on the anchor
        // itself. Plain left-clicks on the row open the SPA tab.
        if (e.button !== 0) return;
        openReviewTab(row.id, reviewTitle);
    };
    return h("tr", {
        class: "games-view-row",
        onClick: onRowClick,
    },
        h("td", { class: "num date" },
            h("a", {
                href,
                class: "games-view-row-link",
                onClick: openInTab,
            }, dateLabel),
        ),
        h("td", null, row.user_color === "w" ? "♔ White" : "♚ Black"),
        h("td", null, row.opponent_type || "—"),
        h("td", { class: "num" }, row.opponent_strength != null ? row.opponent_strength : "—"),
        h("td", { class: "num" }, fmtResultCell(row.result, row.user_color)),
        h("td", null, row.eco_code || "—"),
        h("td", { title: row.opening_name || "" }, row.opening_name || "—"),
        h("td", { class: "num" }, fmtCpLoss(row.mean_user_cp_loss)),
    );
}
