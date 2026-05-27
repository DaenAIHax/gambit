// Engines view — download manager for chess engines & weights.
//
// Catalog lives server-side; UI just renders the list, kicks off downloads,
// and polls task status. One in-flight task per engine (the catalog API
// keys downloads by engine_id), but several engines can be downloading
// concurrently — we keep a per-engine entry in `tasks`.
//
// API surface used here:
//   GET    /api/catalog/engines                    -> { engines: [...], user_os }
//   POST   /api/catalog/engines/{id}/download      -> { task_id, started_at }
//   GET    /api/catalog/engines/download/{task_id} -> { status, downloaded_bytes,
//                                                       total_bytes, progress_pct, error }
//   DELETE /api/catalog/engines/{id}               -> { ok: true }
//   POST   /api/catalog/engines/{id}/activate      -> { ok, engine_id, kind, active }

import { h, Fragment } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";

const POLL_INTERVAL_MS = 900;

const KIND_OPTIONS = [
    { value: "", label: "All" },
    { value: "engine", label: "Engines" },
    { value: "weights", label: "Weights" },
];

const OS_OPTIONS = [
    { value: "", label: "All" },
    { value: "linux", label: "Linux" },
    { value: "macos", label: "macOS" },
    { value: "windows", label: "Windows" },
];

// Statuses that mean "still working".
const ACTIVE_STATUSES = new Set([
    "pending", "downloading", "extracting", "verifying",
]);

// ---------------------------------------------------------------------------
// Format helpers
// ---------------------------------------------------------------------------

function fmtBytes(n) {
    if (n == null || !Number.isFinite(n)) return "—";
    const mb = n / (1024 * 1024);
    if (mb < 1) {
        const kb = n / 1024;
        return `${kb.toFixed(0)} KB`;
    }
    if (mb < 10) return `${mb.toFixed(1)} MB`;
    if (mb < 1024) return `${Math.round(mb)} MB`;
    const gb = mb / 1024;
    return gb < 10 ? `${gb.toFixed(1)} GB` : `${Math.round(gb)} GB`;
}

function fmtStatusLabel(status) {
    if (!status) return "";
    return status.charAt(0).toUpperCase() + status.slice(1);
}

// Server may send "linux" / "Linux" / null; treat anything OS-agnostic as
// matching every OS filter.
function matchesOs(engine, os) {
    if (!os) return true;
    if (!engine.os) return true;          // OS-agnostic (e.g. weights)
    return String(engine.os).toLowerCase() === os;
}

function matchesKind(engine, kind) {
    if (!kind) return true;
    return engine.kind === kind;
}

function matchesSearch(engine, q) {
    if (!q) return true;
    const needle = q.toLowerCase();
    return (engine.name || "").toLowerCase().includes(needle)
        || (engine.description || "").toLowerCase().includes(needle)
        || (engine.id || "").toLowerCase().includes(needle);
}

// Mirror of backend `_engine_kind_from_id` — both must agree, since the
// preference map is keyed by resolver kind, not catalog kind.
function resolverKindFromId(id) {
    if (!id) return null;
    if (id.startsWith("stockfish-")) return "stockfish";
    if (id.startsWith("maia-")) return "maia";
    if (id.startsWith("lc0-") || id.startsWith("leela-")) return "leela";
    if (id.startsWith("komodo-")) return "komodo";
    return null;
}

function sameResolverKind(a, b) {
    const ka = resolverKindFromId(a);
    const kb = resolverKindFromId(b);
    return ka != null && ka === kb;
}

// Activate UI wires Stockfish and Komodo — both read the preference
// from app_settings. Maia/Lc0 resolvers don't yet, so showing Activate
// on them would silently mislead the user.
function canActivate(engine) {
    if (!engine || !engine.installed) return false;
    const kind = resolverKindFromId(engine.id);
    return kind === "stockfish" || kind === "komodo";
}

// ---------------------------------------------------------------------------
// Top-level view
// ---------------------------------------------------------------------------

export function EnginesView({ tab }) { // eslint-disable-line no-unused-vars
    void tab;

    const [engines, setEngines] = useState([]);
    const [userOs, setUserOs] = useState("");
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState(null);

    // Filters. osFilter defaults to user_os once the catalog loads;
    // osTouched flips on first user change so we stop overwriting it.
    const [osFilter, setOsFilter] = useState("");
    const [osTouched, setOsTouched] = useState(false);
    const [kindFilter, setKindFilter] = useState("");
    const [query, setQuery] = useState("");

    // tasks[engine_id] = { taskId, status, progressPct, downloaded, total, error }
    const [tasks, setTasks] = useState({});
    const [status, setStatus] = useState("");

    // Skip setState after unmount — downloads may still be polling.
    const aliveRef = useRef(true);
    useEffect(() => () => { aliveRef.current = false; }, []);

    async function loadCatalog() {
        setLoading(true);
        setLoadError(null);
        try {
            const res = await fetch("/api/catalog/engines");
            if (!res.ok) throw new Error(await res.text());
            const data = await res.json();
            if (!aliveRef.current) return;
            const list = Array.isArray(data.engines) ? data.engines : [];
            setEngines(list);
            const detectedOs = (data.user_os || "").toLowerCase();
            setUserOs(detectedOs);
            if (!osTouched && detectedOs) setOsFilter(detectedOs);
        } catch (err) {
            if (!aliveRef.current) return;
            setLoadError(err.message || String(err));
        } finally {
            if (aliveRef.current) setLoading(false);
        }
    }

    useEffect(() => { loadCatalog(); /* eslint-disable-next-line */ }, []);

    // -----------------------------------------------------------------------
    // Task lifecycle: start / poll / finish
    // -----------------------------------------------------------------------

    function updateTask(engineId, patch) {
        setTasks((prev) => {
            const cur = prev[engineId] || {};
            return { ...prev, [engineId]: { ...cur, ...patch } };
        });
    }

    function clearTask(engineId) {
        setTasks((prev) => {
            if (!(engineId in prev)) return prev;
            const { [engineId]: _drop, ...rest } = prev;
            return rest;
        });
    }

    async function pollUntilDone(engineId, taskId) {
        // Stop the loop on unmount, completion, failure, or fetch error.
        while (aliveRef.current) {
            await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
            if (!aliveRef.current) return;
            let payload;
            try {
                const res = await fetch(`/api/catalog/engines/download/${encodeURIComponent(taskId)}`);
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                payload = await res.json();
            } catch (err) {
                if (!aliveRef.current) return;
                updateTask(engineId, {
                    status: "failed",
                    error: `Polling error: ${err.message}`,
                });
                setStatus(`Download status check failed for ${engineId}: ${err.message}`);
                return;
            }
            if (!aliveRef.current) return;
            updateTask(engineId, {
                status: payload.status,
                progressPct: payload.progress_pct,
                downloaded: payload.downloaded_bytes,
                total: payload.total_bytes,
                error: payload.error || null,
            });

            if (payload.status === "completed") {
                setStatus(`Installed ${engineId}.`);
                // Mark engine installed locally so the row updates without
                // needing a full catalog refetch.
                setEngines((list) => list.map((e) => (
                    e.id === engineId ? { ...e, installed: true } : e
                )));
                // Leave the row in the "completed" state briefly so the user
                // sees the 100% bar, then drop the task so the button re-renders
                // as "Installed".
                setTimeout(() => {
                    if (!aliveRef.current) return;
                    clearTask(engineId);
                }, 600);
                return;
            }
            if (payload.status === "failed") {
                setStatus(`Download failed for ${engineId}${payload.error ? `: ${payload.error}` : ""}.`);
                return;
            }
            // pending / downloading / extracting / verifying — keep polling.
        }
    }

    async function startDownload(engine) {
        if (!engine || !engine.id) return;
        // Refuse double-start.
        const existing = tasks[engine.id];
        if (existing && ACTIVE_STATUSES.has(existing.status)) return;

        updateTask(engine.id, {
            taskId: null,
            status: "pending",
            progressPct: 0,
            downloaded: 0,
            total: engine.size_bytes || 0,
            error: null,
        });
        setStatus(`Starting download: ${engine.name}…`);

        let payload;
        try {
            const res = await fetch(
                `/api/catalog/engines/${encodeURIComponent(engine.id)}/download`,
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({}),
                },
            );
            if (!res.ok) throw new Error(await res.text());
            payload = await res.json();
        } catch (err) {
            if (!aliveRef.current) return;
            updateTask(engine.id, {
                status: "failed",
                error: err.message || String(err),
            });
            setStatus(`Failed to start ${engine.name}: ${err.message}`);
            return;
        }
        if (!aliveRef.current) return;
        updateTask(engine.id, { taskId: payload.task_id });
        pollUntilDone(engine.id, payload.task_id);
    }

    async function uninstall(engine) {
        if (!engine || !engine.id) return;
        if (!window.confirm(`Uninstall ${engine.name}?`)) return;
        setStatus(`Uninstalling ${engine.name}…`);
        try {
            const res = await fetch(
                `/api/catalog/engines/${encodeURIComponent(engine.id)}`,
                { method: "DELETE" },
            );
            if (!res.ok) throw new Error(await res.text());
            if (!aliveRef.current) return;
            // Removed engine can't stay "active"; clear locally too.
            setEngines((list) => list.map((e) => (
                e.id === engine.id ? { ...e, installed: false, active: false } : e
            )));
            clearTask(engine.id);
            setStatus(`Uninstalled ${engine.name}.`);
        } catch (err) {
            if (!aliveRef.current) return;
            setStatus(`Uninstall failed: ${err.message}`);
        }
    }

    async function activate(engine) {
        if (!engine || !engine.id || !engine.installed) return;
        setStatus(`Activating ${engine.name}…`);
        try {
            const res = await fetch(
                `/api/catalog/engines/${encodeURIComponent(engine.id)}/activate`,
                { method: "POST" },
            );
            if (!res.ok) throw new Error(await res.text());
            const payload = await res.json();
            if (!aliveRef.current) return;
            // Flip `active` on the chosen row; flip off any other row of the
            // same resolver kind (stockfish-* etc.) so the badge moves.
            setEngines((list) => list.map((e) => {
                if (e.id === engine.id) return { ...e, active: true };
                if (sameResolverKind(e.id, engine.id) && e.active) {
                    return { ...e, active: false };
                }
                return e;
            }));
            setStatus(`Activated ${engine.name} as preferred ${payload.kind}.`);
        } catch (err) {
            if (!aliveRef.current) return;
            setStatus(`Activate failed: ${err.message || err}`);
        }
    }

    // -----------------------------------------------------------------------
    // Derived view: filter + group
    // -----------------------------------------------------------------------

    const filtered = useMemo(() => engines.filter((e) => (
        matchesOs(e, osFilter)
        && matchesKind(e, kindFilter)
        && matchesSearch(e, query)
    )), [engines, osFilter, kindFilter, query]);

    // Engines first, weights second — within each group, installed at the
    // top, then alphabetical.
    const grouped = useMemo(() => {
        const byKind = { engine: [], weights: [], other: [] };
        for (const e of filtered) {
            const bucket = e.kind === "engine" ? "engine"
                         : e.kind === "weights" ? "weights"
                         : "other";
            byKind[bucket].push(e);
        }
        for (const k of Object.keys(byKind)) {
            byKind[k].sort((a, b) => {
                if (!!b.installed - !!a.installed !== 0) {
                    return (b.installed ? 1 : 0) - (a.installed ? 1 : 0);
                }
                return (a.name || "").localeCompare(b.name || "");
            });
        }
        return byKind;
    }, [filtered]);

    return h("div", { class: "engines-view" },
        h(HeaderCard),
        h(FiltersCard, {
            osFilter,
            setOsFilter: (v) => { setOsTouched(true); setOsFilter(v); },
            userOs,
            kindFilter, setKindFilter,
            query, setQuery,
        }),
        h(AvailableCard, {
            grouped,
            loading,
            loadError,
            tasks,
            onDownload: startDownload,
            onUninstall: uninstall,
            onActivate: activate,
            totalShown: filtered.length,
            totalAll: engines.length,
        }),
        h("div", { class: "llm-status muted" }, status),
    );
}

// ---------------------------------------------------------------------------
// Subcomponents
// ---------------------------------------------------------------------------

function HeaderCard() {
    return h("section", { class: "table-card" },
        h("div", { class: "table-card-header" },
            h("h2", null, "Engines"),
            h("div", { class: "table-card-meta" },
                "Download chess engines from official sources. ",
                "Each download is verified before install.",
            ),
        ),
    );
}

function FiltersCard(props) {
    const {
        osFilter, setOsFilter, userOs,
        kindFilter, setKindFilter,
        query, setQuery,
    } = props;
    return h("section", { class: "table-card" },
        h("div", { class: "table-card-header" },
            h("h2", null, "Filter"),
            h("div", { class: "table-card-meta" },
                userOs
                    ? h(Fragment, null,
                        "Detected OS: ",
                        h("strong", null, userOs),
                        ". Override below if you're staging a build for another machine.",
                    )
                    : "Pick an OS to narrow the list, or leave on All.",
            ),
        ),
        h("div", { class: "llm-settings" },
            h("label", { class: "llm-row" },
                h("span", null, "Operating system"),
                h("select", {
                    value: osFilter,
                    onChange: (e) => setOsFilter(e.target.value),
                },
                    OS_OPTIONS.map((opt) => h("option", {
                        key: opt.value || "any",
                        value: opt.value,
                    }, opt.label + (opt.value && opt.value === userOs ? " (this machine)" : ""))),
                ),
            ),
            h("label", { class: "llm-row" },
                h("span", null, "Kind"),
                h("select", {
                    value: kindFilter,
                    onChange: (e) => setKindFilter(e.target.value),
                },
                    KIND_OPTIONS.map((opt) => h("option", {
                        key: opt.value || "any",
                        value: opt.value,
                    }, opt.label)),
                ),
            ),
            h("label", { class: "llm-row" },
                h("span", null, "Search"),
                h("input", {
                    type: "search",
                    placeholder: "stockfish, leela, maia…",
                    value: query,
                    onInput: (e) => setQuery(e.target.value),
                }),
            ),
        ),
    );
}

function AvailableCard(props) {
    const {
        grouped, loading, loadError, tasks,
        onDownload, onUninstall, onActivate, totalShown, totalAll,
    } = props;

    const meta = loading
        ? "Loading catalog…"
        : loadError
            ? `Failed to load catalog: ${loadError}`
            : `${totalShown} of ${totalAll} engines match`;

    const groups = [
        { key: "engine", label: "Engines", rows: grouped.engine },
        { key: "weights", label: "Weights", rows: grouped.weights },
        { key: "other", label: "Other", rows: grouped.other },
    ].filter((g) => g.rows && g.rows.length);

    return h("section", { class: "table-card" },
        h("div", { class: "table-card-header" },
            h("h2", null, "Available engines"),
            h("div", { class: "table-card-meta" }, meta),
        ),
        loading
            ? h("div", { class: "muted engines-view-empty" }, "Loading…")
            : loadError
                ? h("div", { class: "muted engines-view-empty" }, `Error: ${loadError}`)
                : groups.length === 0
                    ? h("div", { class: "muted engines-view-empty" }, "No engines match the current filter.")
                    : h("div", { class: "engines-view-list" },
                        groups.map((g) => h(EngineGroup, {
                            key: g.key,
                            label: g.label,
                            rows: g.rows,
                            tasks,
                            onDownload,
                            onUninstall,
                            onActivate,
                        })),
                    ),
    );
}

function EngineGroup({ label, rows, tasks, onDownload, onUninstall, onActivate }) {
    return h("div", { class: "engines-view-group" },
        h("div", { class: "engines-view-group-label muted" }, label),
        rows.map((e) => h(EngineRow, {
            key: e.id,
            engine: e,
            task: tasks[e.id] || null,
            onDownload,
            onUninstall,
            onActivate,
        })),
    );
}

function EngineRow({ engine, task, onDownload, onUninstall, onActivate }) {
    const busy = task && ACTIVE_STATUSES.has(task.status);
    const failed = task && task.status === "failed";

    return h("div", { class: "engines-view-row" },
        h("div", { class: "engines-view-row-main" },
            h("div", { class: "engines-view-row-title" },
                h("span", { class: "engines-view-name" }, engine.name),
                engine.version
                    ? h("span", { class: "engines-view-version muted" }, `v${engine.version}`)
                    : null,
                engine.elo != null
                    ? h("span", { class: "engines-view-elo" }, `~${engine.elo} Elo`)
                    : null,
                engine.license
                    ? h("span", { class: "engines-view-badge" }, engine.license)
                    : null,
                engine.active
                    ? h("span", { class: "engines-view-badge engines-view-badge-active" }, "Active")
                    : (engine.installed && !busy)
                        ? h("span", { class: "engines-view-badge engines-view-badge-installed" }, "Installed")
                        : null,
            ),
            engine.description
                ? h("div", { class: "engines-view-desc muted" }, engine.description)
                : null,
            h("div", { class: "engines-view-meta muted" },
                h("span", null, fmtBytes(engine.size_bytes)),
                engine.os
                    ? h("span", null, ` · ${engine.os}`)
                    : h("span", null, " · cross-platform"),
                engine.source_homepage
                    ? h(Fragment, null,
                        h("span", null, " · "),
                        h("a", {
                            href: engine.source_homepage,
                            target: "_blank",
                            rel: "noopener noreferrer",
                            class: "engines-view-source",
                        }, "source"),
                    )
                    : null,
            ),
        ),
        h("div", { class: "engines-view-row-action" },
            renderAction({ engine, task, busy, failed, onDownload, onUninstall, onActivate }),
        ),
    );
}

function renderAction({ engine, task, busy, failed, onDownload, onUninstall, onActivate }) {
    if (busy) {
        const pct = Math.max(0, Math.min(100, task.progressPct ?? 0));
        const label = fmtStatusLabel(task.status);
        const ratio = task.total
            ? `${fmtBytes(task.downloaded || 0)} / ${fmtBytes(task.total)}`
            : fmtBytes(task.downloaded || 0);
        return h("div", { class: "engines-view-progress-wrap" },
            h("div", { class: "engines-view-progress" },
                h("div", {
                    class: "engines-view-progress-fill",
                    style: { width: `${pct}%` },
                }),
            ),
            h("div", { class: "engines-view-progress-meta muted" },
                `${label} · ${pct.toFixed(0)}% · ${ratio}`,
            ),
        );
    }
    if (engine.installed) {
        const showActivate = canActivate(engine) && !engine.active;
        return h("div", { class: "engines-view-action-stack" },
            showActivate
                ? h("button", {
                    type: "button",
                    class: "engines-view-activate",
                    onClick: () => onActivate(engine),
                }, "Activate")
                : null,
            h("button", {
                type: "button",
                class: "engines-view-uninstall",
                onClick: () => onUninstall(engine),
            }, "Uninstall"),
        );
    }
    return h("div", { class: "engines-view-action-stack" },
        h("button", {
            type: "button",
            class: "engines-view-download",
            onClick: () => onDownload(engine),
        }, "Download"),
        failed
            ? h("div", { class: "engines-view-error" },
                task.error || "Download failed. Try again.")
            : null,
    );
}
