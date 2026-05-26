// Profile view — migrated to Preact for the new shell.
//
// Mirrors the legacy /profile page: Quality Elo + Performance Elo cards,
// performance-elo-over-time SVG chart, by-pawn-structure table, and the
// sortable by-opening table. Reuses the same endpoints as profile.js so
// behaviour is byte-equivalent.

import { h, Fragment } from "preact";
import { useEffect, useState } from "preact/hooks";

// ---------------------------------------------------------------------------
// Formatting helpers (copied from legacy profile.js)
// ---------------------------------------------------------------------------

function fmtPct(wins, total) {
    if (!total) return "—";
    return `${Math.round((wins / total) * 100)}%`;
}

function fmtNum(v, digits = 1) {
    if (v == null) return "—";
    return v.toFixed(digits);
}

function fmtDate(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    return d.toLocaleDateString("it-IT", { year: "numeric", month: "short", day: "2-digit" });
}

// ---------------------------------------------------------------------------
// Top-level view
// ---------------------------------------------------------------------------

export function ProfileView({ tab }) { // eslint-disable-line no-unused-vars
    // Bump this signal to force every card to reload after a global refresh.
    const [reloadKey, setReloadKey] = useState(0);
    const [refreshing, setRefreshing] = useState(false);
    const [refreshStatus, setRefreshStatus] = useState("");

    async function refreshAll() {
        setRefreshing(true);
        setRefreshStatus("Refreshing…");
        try {
            const res = await fetch("/api/profile/refresh", { method: "POST" });
            if (!res.ok) {
                setRefreshStatus(`Refresh failed: ${await res.text()}`);
                return;
            }
            setReloadKey(k => k + 1);
            setRefreshStatus("Refreshed.");
        } catch (err) {
            setRefreshStatus(`Refresh error: ${err.message}`);
        } finally {
            setRefreshing(false);
        }
    }

    return h("div", { class: "profile-view" },
        h("div", { class: "llm-actions", style: "margin-bottom:0.75rem;" },
            h("button", {
                type: "button",
                class: "refresh-btn",
                onClick: refreshAll,
                disabled: refreshing,
            }, refreshing ? "Refreshing…" : "Refresh data"),
            refreshStatus
                ? h("span", { class: "llm-status muted", style: "margin-left:0.75rem;" }, refreshStatus)
                : null,
        ),
        h("section", { class: "elo-row" },
            h(QualityEloCard, { reloadKey }),
            h(PerformanceEloCard, { reloadKey }),
        ),
        h(PerformanceChartCard, { reloadKey }),
        h(PawnStructureCard, { reloadKey }),
        h(OpeningsCard, { reloadKey }),
    );
}

// ---------------------------------------------------------------------------
// Quality Elo
// ---------------------------------------------------------------------------

function QualityEloCard({ reloadKey }) {
    const [value, setValue] = useState("—");
    const [detail, setDetail] = useState("Loading…");

    useEffect(() => {
        let cancelled = false;
        (async () => {
            try {
                const res = await fetch("/api/profile/elo-estimate?phase=all");
                if (!res.ok) throw new Error(await res.text());
                const data = await res.json();
                if (cancelled) return;

                if (data.estimated_rating == null) {
                    setValue("N/A");
                    if (data.user_n_moves === 0) {
                        setDetail("No analyzed moves yet — run batch-analyze on your games first.");
                    } else if (!data.all_bands || data.all_bands.length === 0) {
                        setDetail("No ELO baseline loaded — run the lichess-baseline ingest first.");
                    } else {
                        setDetail(data.interpolation);
                    }
                    return;
                }

                setValue(`~${data.estimated_rating}`);
                const moves = data.user_n_moves;
                const meanText = data.user_mean_cp_loss != null
                    ? `${data.user_mean_cp_loss.toFixed(1)} cp`
                    : "—";
                let bracketText = "";
                if (data.bracket_lower && data.bracket_upper) {
                    bracketText = ` · between ${data.bracket_lower.rating_band}`
                        + ` (mean ${data.bracket_lower.mean_cp_loss.toFixed(0)}cp) and `
                        + `${data.bracket_upper.rating_band}`
                        + ` (mean ${data.bracket_upper.mean_cp_loss.toFixed(0)}cp)`;
                } else if (data.interpolation === "lower-bound") {
                    bracketText = " · clamped to weakest band";
                } else if (data.interpolation === "upper-bound") {
                    bracketText = " · clamped to strongest band";
                }
                setDetail(`Weighted mean ${meanText} over ${moves} moves${bracketText}.`);
            } catch (err) {
                if (cancelled) return;
                setValue("—");
                setDetail(`Error: ${err.message}`);
            }
        })();
        return () => { cancelled = true; };
    }, [reloadKey]);

    return h("div", { class: "elo-card" },
        h("div", { class: "elo-label" },
            "Quality Elo ",
            h("span", { class: "elo-sublabel" }, "(weighted mean, 6-month half-life)"),
        ),
        h("div", { class: "elo-value" }, value),
        h("div", { class: "elo-detail" }, detail),
    );
}

// ---------------------------------------------------------------------------
// Performance Elo (card + chart share a single fetch via state lift)
// ---------------------------------------------------------------------------
//
// In the legacy code loadPerformanceElo() filled both the elo card and
// the chart card from one fetch. We split them into two components for
// layout reasons, so each does its own fetch — same endpoint, called
// twice per reload. Endpoint is cheap (single DB scan); not worth the
// plumbing to share via lifted state.

function usePerformanceEloData(reloadKey) {
    const [state, setState] = useState({ loading: true, data: null, error: null });

    useEffect(() => {
        let cancelled = false;
        setState({ loading: true, data: null, error: null });
        (async () => {
            try {
                const res = await fetch("/api/profile/performance-elo");
                if (!res.ok) throw new Error(await res.text());
                const data = await res.json();
                if (cancelled) return;
                setState({ loading: false, data, error: null });
            } catch (err) {
                if (cancelled) return;
                setState({ loading: false, data: null, error: err.message });
            }
        })();
        return () => { cancelled = true; };
    }, [reloadKey]);

    return state;
}

function PerformanceEloCard({ reloadKey }) {
    const { loading, data, error } = usePerformanceEloData(reloadKey);

    let value = "—";
    let detail = "Loading…";

    if (error) {
        detail = `Error: ${error}`;
    } else if (!loading && data) {
        if (data.final_rating == null || !data.history.length) {
            value = "N/A";
            detail = "No games with a result and opponent rating yet.";
        } else {
            value = data.final_rating.toString();
            detail = `${data.n_games} games · `
                + `${data.n_wins}W ${data.n_draws}D ${data.n_losses}L · `
                + `started from ${data.initial_rating.toFixed(0)}`;
        }
    }

    return h("div", { class: "elo-card" },
        h("div", { class: "elo-label" },
            "Performance Elo ",
            h("span", { class: "elo-sublabel" }, "(K=32, base 1100)"),
        ),
        h("div", { class: "elo-value" }, value),
        h("div", { class: "elo-detail" }, detail),
    );
}

function PerformanceChartCard({ reloadKey }) {
    const { loading, data, error } = usePerformanceEloData(reloadKey);

    let meta = "";
    let history = [];
    if (!loading && data && data.history && data.history.length) {
        history = data.history;
        const ratings = history.map(p => p.rating_after);
        const minR = Math.min(...ratings);
        const maxR = Math.max(...ratings);
        meta = `range ${Math.round(minR)} – ${Math.round(maxR)} · ${history.length} updates`;
    } else if (error) {
        meta = `Error: ${error}`;
    }

    return h("section", { class: "chart-card" },
        h("div", { class: "chart-card-header" },
            h("h2", null, "Performance Elo over time"),
            h("div", { class: "chart-card-meta" }, meta),
        ),
        h(EloChart, { history }),
    );
}

// ---------------------------------------------------------------------------
// SVG chart — declarative re-implementation of legacy renderChart()
// ---------------------------------------------------------------------------

function EloChart({ history }) {
    if (!history || !history.length) {
        return h("svg", {
            class: "elo-chart",
            preserveAspectRatio: "none",
            viewBox: "0 0 1000 280",
        });
    }

    const W = 1000, H = 280, PAD_L = 40, PAD_R = 12, PAD_T = 12, PAD_B = 24;

    const ts = history.map(p => new Date(p.played_at).getTime());
    const rs = history.map(p => p.rating_after);
    const tMin = Math.min(...ts), tMax = Math.max(...ts);
    const rRaw = [...rs, history[0].rating_before];
    let rMin = Math.min(...rRaw), rMax = Math.max(...rRaw);
    const margin = Math.max(20, (rMax - rMin) * 0.1);
    rMin -= margin; rMax += margin;

    const xScale = t => PAD_L + (W - PAD_L - PAD_R)
        * (tMax === tMin ? 0.5 : (t - tMin) / (tMax - tMin));
    const yScale = r => PAD_T + (H - PAD_T - PAD_B) * (1 - (r - rMin) / (rMax - rMin));

    const children = [];

    // Gridlines + y labels every 100 elo
    const yStep = 100;
    const yStart = Math.ceil(rMin / yStep) * yStep;
    for (let r = yStart; r <= rMax; r += yStep) {
        const y = yScale(r);
        children.push(h("line", {
            class: "chart-grid",
            x1: PAD_L, x2: W - PAD_R,
            y1: y, y2: y,
        }));
        children.push(h("text", {
            class: "chart-axis-label",
            x: PAD_L - 6, y: y + 4,
            "text-anchor": "end",
        }, r.toString()));
    }

    // Line path
    const points = history
        .map(p => `${xScale(new Date(p.played_at).getTime())},${yScale(p.rating_after)}`)
        .join(" ");
    children.push(h("polyline", { class: "chart-line", points }));

    // Dots colored by result, with <title> tooltips
    for (const p of history) {
        const cls = p.score === 1 ? "chart-dot-win"
                  : p.score === 0.5 ? "chart-dot-draw"
                  : "chart-dot-loss";
        const tip = `${p.played_at.slice(0, 10)}  `
            + `vs ${p.opponent_type}(${p.opponent_strength})  `
            + `${p.user_color === "w" ? "♔" : "♚"} ${p.result}  `
            + `→ ${Math.round(p.rating_after)}`;
        children.push(h("circle", {
            class: cls,
            cx: xScale(new Date(p.played_at).getTime()),
            cy: yScale(p.rating_after),
            r: 3,
        }, h("title", null, tip)));
    }

    // X labels: first + last date
    children.push(h("text", {
        class: "chart-axis-label",
        x: PAD_L, y: H - 6,
    }, history[0].played_at.slice(0, 10)));
    children.push(h("text", {
        class: "chart-axis-label",
        x: W - PAD_R, y: H - 6,
        "text-anchor": "end",
    }, history[history.length - 1].played_at.slice(0, 10)));

    return h("svg", {
        class: "elo-chart",
        preserveAspectRatio: "none",
        viewBox: `0 0 ${W} ${H}`,
    }, ...children);
}

// ---------------------------------------------------------------------------
// By pawn structure
// ---------------------------------------------------------------------------

function PawnStructureCard({ reloadKey }) {
    const [state, setState] = useState({ loading: true, rows: [], error: null });

    useEffect(() => {
        let cancelled = false;
        setState({ loading: true, rows: [], error: null });
        (async () => {
            try {
                const res = await fetch("/api/profile/by-pawn-structure");
                if (!res.ok) throw new Error(await res.text());
                const rows = await res.json();
                if (cancelled) return;
                setState({ loading: false, rows, error: null });
            } catch (err) {
                if (cancelled) return;
                setState({ loading: false, rows: [], error: err.message });
            }
        })();
        return () => { cancelled = true; };
    }, [reloadKey]);

    const { loading, rows, error } = state;
    const totalGames = rows.reduce((s, r) => s + r.games_played, 0);
    const meta = error
        ? ""
        : (!loading && rows.length
            ? `${rows.length} structures · ${totalGames} game appearances`
            : "");

    let body;
    if (loading) {
        body = h("tr", null, h("td", { colspan: "7", class: "muted" }, "Loading…"));
    } else if (error) {
        body = h("tr", null, h("td", { colspan: "7", class: "muted" }, `Error: ${error}`));
    } else if (!rows.length) {
        body = h("tr", null, h("td", { colspan: "7", class: "muted" },
            'No analyzed games with a named pawn structure yet. '
            + 'Play a few games and click "Analyze game" on the review page.'));
    } else {
        body = rows.map(r => {
            const winPct = r.win_rate != null ? `${(r.win_rate * 100).toFixed(0)}%` : "—";
            const cpl = r.mean_user_cp_loss != null ? r.mean_user_cp_loss.toFixed(1) : "—";
            return h("tr", null,
                h("td", null, r.label),
                h("td", null, r.games_played),
                h("td", null, r.wins),
                h("td", null, r.draws),
                h("td", null, r.losses),
                h("td", null, winPct),
                h("td", null, cpl),
            );
        });
    }

    return h("section", { class: "table-card" },
        h("div", { class: "table-card-header" },
            h("h2", null, "By pawn structure"),
            h("div", { class: "table-card-meta" }, meta),
        ),
        h("p", { class: "hint-line" },
            "Counts each (game × named structure) pair once. ",
            h("em", null, "None"),
            " isn't shown — only positions that match a teachable pattern "
            + "(IQP, hanging pawns, closed/open center) contribute.",
        ),
        h("div", { class: "table-wrap" },
            h("table", null,
                h("thead", null, h("tr", null,
                    h("th", null, "Structure"),
                    h("th", null, "Games"),
                    h("th", null, "W"),
                    h("th", null, "D"),
                    h("th", null, "L"),
                    h("th", null, "Win %"),
                    h("th", null, "Mean cp_loss"),
                )),
                h("tbody", null, body),
            ),
        ),
    );
}

// ---------------------------------------------------------------------------
// By opening (sortable table)
// ---------------------------------------------------------------------------

const OPENING_COLUMNS = [
    { key: "eco_code",          label: "ECO",          defaultDir: "asc"  },
    { key: "opening_name",      label: "Opening",      defaultDir: "asc"  },
    { key: "user_color",        label: "Color",        defaultDir: "asc"  },
    { key: "games_played",      label: "Games",        defaultDir: "desc" },
    { key: "wins",              label: "W",            defaultDir: "desc" },
    { key: "draws",             label: "D",            defaultDir: "desc" },
    { key: "losses",            label: "L",            defaultDir: "desc" },
    { key: "win_pct",           label: "Win %",        defaultDir: "desc" },
    { key: "mean_user_cp_loss", label: "Mean cp_loss", defaultDir: "asc"  },
    { key: "last_played_at",    label: "Last",         defaultDir: "desc" },
];

function getSortValue(row, key) {
    switch (key) {
        case "win_pct":
            return row.games_played ? row.wins / row.games_played : -1;
        case "mean_user_cp_loss":
            return row.mean_user_cp_loss == null
                ? Number.POSITIVE_INFINITY
                : row.mean_user_cp_loss;
        case "last_played_at":
        case "first_played_at":
            return row[key] ? new Date(row[key]).getTime() : 0;
        case "opening_name":
        case "eco_code":
        case "user_color":
            return (row[key] || "").toString().toLowerCase();
        default:
            return row[key] != null ? row[key] : -1;
    }
}

function sortRows(rows, key, dir) {
    const factor = dir === "asc" ? 1 : -1;
    const out = rows.slice();
    out.sort((a, b) => {
        const va = getSortValue(a, key);
        const vb = getSortValue(b, key);
        if (typeof va === "string") return factor * va.localeCompare(vb);
        if (va < vb) return -1 * factor;
        if (va > vb) return 1 * factor;
        return 0;
    });
    return out;
}

function OpeningsCard({ reloadKey }) {
    const [state, setState] = useState({ loading: true, rows: [], error: null });
    const [sort, setSort] = useState({ key: "games_played", dir: "desc" });

    useEffect(() => {
        let cancelled = false;
        setState({ loading: true, rows: [], error: null });
        (async () => {
            try {
                const res = await fetch("/api/profile/by-opening");
                if (!res.ok) throw new Error(await res.text());
                const rows = await res.json();
                if (cancelled) return;
                setState({ loading: false, rows, error: null });
            } catch (err) {
                if (cancelled) return;
                setState({ loading: false, rows: [], error: err.message });
            }
        })();
        return () => { cancelled = true; };
    }, [reloadKey]);

    function clickHeader(col) {
        setSort(prev => {
            if (prev.key === col.key) {
                return { key: col.key, dir: prev.dir === "asc" ? "desc" : "asc" };
            }
            return { key: col.key, dir: col.defaultDir || "asc" };
        });
    }

    const { loading, rows, error } = state;

    let meta = "";
    if (!loading && !error && rows.length) {
        const totalGames = rows.reduce((s, r) => s + r.games_played, 0);
        const totalWins = rows.reduce((s, r) => s + r.wins, 0);
        const totalLosses = rows.reduce((s, r) => s + r.losses, 0);
        const totalDraws = rows.reduce((s, r) => s + r.draws, 0);
        const withCpl = rows.filter(r => r.mean_user_cp_loss != null).length;
        meta = `${rows.length} distinct openings · ${totalGames} games · `
            + `${totalWins}W ${totalDraws}D ${totalLosses}L · `
            + `${withCpl}/${rows.length} with cp_loss · click a header to sort`;
    }

    let body;
    if (loading) {
        body = h("tr", null, h("td", { colspan: "10", class: "muted" }, "Loading…"));
    } else if (error) {
        body = h("tr", null, h("td", { colspan: "10", class: "muted" }, `Error: ${error}`));
    } else if (!rows.length) {
        body = h("tr", null, h("td", { colspan: "10", class: "muted" }, "No finished games yet."));
    } else {
        const sorted = sortRows(rows, sort.key, sort.dir);
        body = sorted.map(r => h("tr", null,
            h("td", null, r.eco_code || "—"),
            h("td", { title: r.opening_name || "" }, r.opening_name || "—"),
            h("td", null, r.user_color === "w" ? "♔" : "♚"),
            h("td", { class: "num" }, r.games_played),
            h("td", { class: "num win" }, r.wins),
            h("td", { class: "num" }, r.draws),
            h("td", { class: "num loss" }, r.losses),
            h("td", { class: "num" }, fmtPct(r.wins, r.games_played)),
            h("td", { class: "num" },
                fmtNum(r.mean_user_cp_loss, 1)
                    + (r.mean_user_cp_loss != null ? " cp" : ""),
            ),
            h("td", { class: "num date" }, fmtDate(r.last_played_at)),
        ));
    }

    return h("section", { class: "table-card" },
        h("div", { class: "table-card-header" },
            h("h2", null, "By opening"),
            h("div", { class: "table-card-meta" }, meta),
        ),
        h("p", { class: "hint-line" },
            "Each row groups all games that share the same ECO. ",
            "For single games in chronological order, see ",
            h("a", { href: "/games" }, "All games"),
            ".",
        ),
        h("div", { class: "table-wrap" },
            h("table", null,
                h("thead", null, h("tr", null,
                    ...OPENING_COLUMNS.map(col => {
                        const isActive = sort.key === col.key;
                        const cls = isActive
                            ? (sort.dir === "asc" ? "sort-asc" : "sort-desc")
                            : "";
                        return h("th", {
                            class: cls,
                            style: "cursor:pointer;",
                            onClick: () => clickHeader(col),
                        }, col.label);
                    }),
                )),
                h("tbody", null, body),
            ),
        ),
    );
}
