// Games view — Preact port of the legacy /games list, with feature
// parity for the day-to-day workflow:
//   - Collections sidebar (list / create / delete / filter)
//   - Per-row delete + bulk delete
//   - Per-row folder picker + bulk "Move to folder"
//   - Per-row + bulk "Analyze" hitting POST /api/games/batch-analyze
//     plus polling /batch-analyze/status with a top-of-table banner
//   - Filters (kind, source, folder server-side; date/result/opening
//     client-side over the current page)
//
// Explicitly skipped (still legacy-only, for now):
//   - PGN import dialog
//   - .mrblunder-pack import/export
//   - Column sort by header click — the previous shell view didn't
//     have it either; keeping it that way to stay focused.
//
// All bulk endpoints exist on the backend; bulk-delete shipped in the
// same release as this port (POST /api/games/bulk-delete).

import { h, Fragment } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";

import { openReviewTab } from "../app.js";


// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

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

const ANALYZE_POLL_MS = 1500;


// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function fmtDate(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "—";
    return d.toLocaleDateString(undefined, {
        year: "numeric", month: "short", day: "2-digit",
    }) + " " + d.toLocaleTimeString(undefined, {
        hour: "2-digit", minute: "2-digit",
    });
}

// Render "initial+increment" with initial in minutes when ≥ 60s.
// Untimed / pre-v1.0.48 rows show "—".
function fmtTimeControl(row) {
    const init = row.time_initial_seconds;
    if (init == null) return "—";
    const inc = row.time_increment_seconds || 0;
    const initLabel = init >= 60 && init % 60 === 0
        ? `${Math.floor(init / 60)}m`
        : `${init}s`;
    return `${initLabel}+${inc}`;
}

function fmtCpLoss(v) {
    if (v == null) return "—";
    return v.toFixed(1) + " cp";
}

function fmtResultCell(r, userColor) {
    if (!r) return h("span", { class: "muted" }, "—");
    if (r === "1/2") return h("span", { class: "result" }, "½–½");
    const userWon = (r === "1-0" && userColor === "w")
        || (r === "0-1" && userColor === "b");
    const userLost = (r === "0-1" && userColor === "w")
        || (r === "1-0" && userColor === "b");
    const cls = userWon ? "result win" : userLost ? "result loss" : "result";
    return h("span", { class: cls }, r);
}

function toDateOnly(iso) {
    if (!iso) return null;
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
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


// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

export function GamesView({ tab }) {
    void tab;

    const [kind, setKind] = useState("");
    const [collectionId, setCollectionId] = useState("");
    const [since, setSince] = useState("");
    const [until, setUntil] = useState("");
    const [result, setResult] = useState("");
    const [opening, setOpening] = useState("");
    const [timeCategory, setTimeCategory] = useState("");  // "" = all
    const [page, setPage] = useState(0);

    const [collections, setCollections] = useState([]);
    const [collectionsErr, setCollectionsErr] = useState(null);

    const [serverRows, setServerRows] = useState([]);
    const [hasMore, setHasMore] = useState(false);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(null);

    // Selection (Set of game ids). When non-empty the BulkBar shows.
    const [selected, setSelected] = useState(new Set());

    // Folder picker modal — keyed by gameId. null = closed.
    const [folderPickerFor, setFolderPickerFor] = useState(null);

    // Batch analyze status. null = idle; {status, total_positions,
    // analyzed_positions, error_message?} during/after a run.
    const [analyzeStatus, setAnalyzeStatus] = useState(null);

    // Counter bumped whenever something is created/deleted; useEffects
    // that fetch lists subscribe to it so they refresh after a mutation.
    const [refreshTick, setRefreshTick] = useState(0);
    const bumpRefresh = () => setRefreshTick(t => t + 1);

    // -- Collections -------------------------------------------------------

    async function refreshCollections() {
        try {
            const res = await fetch("/api/collections");
            if (!res.ok) throw new Error(await res.text());
            const data = await res.json();
            setCollections(Array.isArray(data) ? data : []);
            setCollectionsErr(null);
        } catch (err) {
            setCollectionsErr(err.message || String(err));
        }
    }

    useEffect(() => { refreshCollections(); }, [refreshTick]);

    async function createCollection(name) {
        try {
            const res = await fetch("/api/collections", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name }),
            });
            if (!res.ok) {
                window.alert("Could not create folder: " + await res.text());
                return false;
            }
            bumpRefresh();
            return true;
        } catch (err) {
            window.alert("Could not create folder: " + (err.message || err));
            return false;
        }
    }

    async function deleteCollection(c) {
        if (!window.confirm(
            `Delete folder "${c.name}"? Games inside it are not deleted.`
        )) return;
        try {
            const res = await fetch(`/api/collections/${c.id}`, {
                method: "DELETE",
            });
            if (!res.ok) {
                window.alert("Could not delete: " + await res.text());
                return;
            }
            if (collectionId === c.id) setCollectionId("");
            bumpRefresh();
        } catch (err) {
            window.alert("Could not delete: " + (err.message || err));
        }
    }

    async function renameCollection(c, newName) {
        try {
            const res = await fetch(`/api/collections/${c.id}`, {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name: newName }),
            });
            if (!res.ok) {
                window.alert("Rename failed: " + await res.text());
                return false;
            }
            bumpRefresh();
            return true;
        } catch (err) {
            window.alert("Rename failed: " + (err.message || err));
            return false;
        }
    }

    function exportCollectionPgn(c) {
        // Browser-native download via Content-Disposition. Empty-folder
        // 400 surfaces as a download-fail toast from the browser; we
        // disable the button client-side when game_count === 0 anyway.
        window.location.href = `/api/collections/${c.id}/export.pgn`;
    }

    async function importCollectionPgn(c, file, kind = "study") {
        // `kind` controls how the new games are tagged. The default is
        // "study" because the typical multi-PGN dump (master games, GM
        // databases) is study material; "played" is used when the user
        // is importing their own historical games — those should count
        // toward personal stats and Elo aggregation.
        const form = new FormData();
        form.append("file", file);
        try {
            const res = await fetch(
                `/api/collections/${c.id}/import?kind=${encodeURIComponent(kind)}`,
                { method: "POST", body: form },
            );
            if (!res.ok) {
                window.alert("Import failed: " + await res.text());
                return;
            }
            const summary = await res.json();
            const errCount = (summary.errors || []).length;
            const warnCount = (summary.warnings || []).length;
            let msg = `Imported ${summary.imported} game${summary.imported === 1 ? "" : "s"} into "${c.name}".`;
            if (errCount) msg += ` ${errCount} parse error${errCount === 1 ? "" : "s"}.`;
            if (warnCount) msg += ` ${warnCount} warning${warnCount === 1 ? "" : "s"}.`;
            // Use status surface that's already in this view — the analyze
            // banner. Reuse keeps the UI vocabulary consistent.
            setAnalyzeStatus({ status: "completed", message: msg });
            bumpRefresh();
        } catch (err) {
            window.alert("Import failed: " + (err.message || err));
        }
    }

    async function moveGameToCollection(gameId, targetCollectionId) {
        // Drag-drop handler: attach the game to the target collection.
        // We don't remove it from other collections (multi-membership is
        // the model) — to "move" the user can also drag, the source
        // collection just keeps its row until they manually remove it.
        // For the dragged-from "remove from source" gesture, see the
        // Uncategorized drop zone or the explicit folder picker.
        if (!gameId || !targetCollectionId) return;
        try {
            const res = await fetch(
                `/api/collections/${targetCollectionId}/games/${gameId}`,
                { method: "POST" },
            );
            if (!res.ok) {
                window.alert("Move failed: " + await res.text());
                return;
            }
            bumpRefresh();
        } catch (err) {
            window.alert("Move failed: " + (err.message || err));
        }
    }

    // -- Games list refetch ------------------------------------------------

    useEffect(() => {
        setPage(0);
    }, [kind, collectionId, since, until, result, opening, timeCategory]);

    useEffect(() => {
        let cancelled = false;
        setLoading(true);
        setError(null);
        (async () => {
            try {
                const params = new URLSearchParams();
                params.set("limit", String(PAGE_SIZE + 1));
                params.set("offset", String(page * PAGE_SIZE));
                if (kind) params.set("kind", kind);
                if (collectionId) params.set("collection_id", collectionId);
                if (timeCategory) params.set("time_category", timeCategory);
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
    }, [kind, collectionId, page, refreshTick, timeCategory]);

    const visibleRows = useMemo(
        () => applyClientFilters(serverRows,
            { since, until, result, opening }),
        [serverRows, since, until, result, opening],
    );
    const clientFiltered = serverRows.length !== visibleRows.length;

    // -- Delete (single + bulk) -------------------------------------------

    async function deleteGame(row) {
        if (!window.confirm(
            `Delete game from ${fmtDate(row.played_at)}? `
            + `This is irreversible.`
        )) return;
        try {
            const res = await fetch(`/api/games/${row.id}`,
                { method: "DELETE" });
            if (!res.ok) {
                window.alert("Could not delete: " + await res.text());
                return;
            }
            setSelected(s => {
                if (!s.has(row.id)) return s;
                const next = new Set(s);
                next.delete(row.id);
                return next;
            });
            bumpRefresh();
        } catch (err) {
            window.alert("Could not delete: " + (err.message || err));
        }
    }

    async function bulkDelete() {
        const ids = Array.from(selected);
        if (!ids.length) return;
        if (!window.confirm(
            `Delete ${ids.length} game${ids.length === 1 ? "" : "s"}? `
            + `This is irreversible.`
        )) return;
        try {
            const res = await fetch("/api/games/bulk-delete", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ ids }),
            });
            if (!res.ok) {
                window.alert("Could not delete: " + await res.text());
                return;
            }
            setSelected(new Set());
            bumpRefresh();
        } catch (err) {
            window.alert("Could not delete: " + (err.message || err));
        }
    }

    // -- Analyze (per-row, bulk, all) -------------------------------------

    async function startBatchAnalyze(body, label) {
        setAnalyzeStatus({ status: "starting" });
        try {
            const res = await fetch("/api/games/batch-analyze", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body || {}),
            });
            if (!res.ok && res.status !== 409) {
                setAnalyzeStatus({
                    status: "failed",
                    error_message: await res.text(),
                });
                return;
            }
            // Poll loop. status keys mirror the backend's BatchAnalyze
            // schema; we keep going until completed/failed.
            // eslint-disable-next-line no-constant-condition
            while (true) {
                await new Promise(r => setTimeout(r, ANALYZE_POLL_MS));
                let s;
                try {
                    s = await (await fetch(
                        "/api/games/batch-analyze/status")).json();
                } catch { continue; }
                setAnalyzeStatus({ ...s, label });
                if (s.status === "completed") {
                    bumpRefresh();  // pick up new classifications
                    return;
                }
                if (s.status === "failed") return;
            }
        } catch (err) {
            setAnalyzeStatus({
                status: "failed", error_message: String(err),
            });
        }
    }

    async function analyzeOne(row) {
        await startBatchAnalyze(
            { game_ids: [row.id] },
            `Analyzing game from ${fmtDate(row.played_at)}`);
    }

    async function bulkAnalyze() {
        const ids = Array.from(selected);
        if (!ids.length) return;
        await startBatchAnalyze(
            { game_ids: ids },
            `Analyzing ${ids.length} game${ids.length === 1 ? "" : "s"}`);
    }

    async function analyzeAll() {
        await startBatchAnalyze({}, "Analyzing all unprocessed games");
    }

    // -- Selection helpers ------------------------------------------------

    function toggleSelected(id) {
        setSelected(s => {
            const next = new Set(s);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    }

    function toggleSelectAll() {
        setSelected(s => {
            // If every visible row is already selected, clear the
            // visible-row subset; otherwise add them all in.
            const visibleIds = visibleRows.map(r => r.id);
            const allOn = visibleIds.length > 0
                && visibleIds.every(id => s.has(id));
            if (allOn) {
                const next = new Set(s);
                for (const id of visibleIds) next.delete(id);
                return next;
            }
            const next = new Set(s);
            for (const id of visibleIds) next.add(id);
            return next;
        });
    }

    function clearSelection() {
        setSelected(new Set());
    }

    // -- Render -----------------------------------------------------------

    return h("div", { class: "games-layout games-view-layout" },
        h(CollectionsSidebar, {
            collections, collectionsErr,
            activeCollectionId: collectionId,
            onSelect: setCollectionId,
            onCreate: createCollection,
            onDelete: deleteCollection,
            onRename: renameCollection,
            onExport: exportCollectionPgn,
            onImport: importCollectionPgn,
            onMoveGame: moveGameToCollection,
        }),
        h("div", { class: "games-view-main" },
            h(HeaderCard, {
                onAnalyzeAll: analyzeAll,
                analyzeRunning: analyzeStatus
                    && (analyzeStatus.status === "running"
                        || analyzeStatus.status === "starting"),
            }),
            analyzeStatus
                ? h(AnalyzeBanner, {
                    status: analyzeStatus,
                    onDismiss: () => setAnalyzeStatus(null),
                })
                : null,
            h(Toolbar, {
                kind, setKind,
                since, setSince,
                until, setUntil,
                result, setResult,
                opening, setOpening,
                timeCategory, setTimeCategory,
            }),
            selected.size > 0
                ? h(BulkBar, {
                    count: selected.size,
                    onAnalyze: bulkAnalyze,
                    onDelete: bulkDelete,
                    onClear: clearSelection,
                })
                : null,
            h(TableCard, {
                rows: visibleRows,
                loading, error,
                page, hasMore,
                clientFiltered,
                serverCount: serverRows.length,
                onPrev: () => setPage((p) => Math.max(0, p - 1)),
                onNext: () => setPage((p) => p + 1),
                selected,
                onToggleRow: toggleSelected,
                onToggleAll: toggleSelectAll,
                onDeleteRow: deleteGame,
                onAnalyzeRow: analyzeOne,
                onOpenFolderPicker: setFolderPickerFor,
                collections,
            }),
        ),
        folderPickerFor
            ? h(FolderPickerDialog, {
                gameId: folderPickerFor,
                collections,
                onClose: () => setFolderPickerFor(null),
                onChanged: () => { bumpRefresh(); },
            })
            : null,
    );
}


// ---------------------------------------------------------------------------
// CollectionsSidebar
// ---------------------------------------------------------------------------

// Collapse state for the Games sidebar lives in localStorage — separate
// key from the Repertoire sidebar so the two views remember their own
// expanded folders. Same scheme: comma-joined uuid set.
const COLLECTIONS_COLLAPSED_KEY = "mrblunder.games.collapsedCollections";
function loadCollapsedCollections() {
    try {
        return new Set((localStorage.getItem(COLLECTIONS_COLLAPSED_KEY) || "")
            .split(",").filter(Boolean));
    } catch {
        return new Set();
    }
}
function saveCollapsedCollections(set) {
    try {
        localStorage.setItem(
            COLLECTIONS_COLLAPSED_KEY, Array.from(set).join(","),
        );
    } catch { /* quota / private mode */ }
}

function CollectionsSidebar({
    collections, collectionsErr,
    activeCollectionId, onSelect,
    onCreate, onDelete, onRename, onExport, onImport, onMoveGame,
}) {
    const [showForm, setShowForm] = useState(false);
    const [name, setName] = useState("");
    const [busy, setBusy] = useState(false);
    const [editingId, setEditingId] = useState(null);
    const [collapsed, setCollapsed] = useState(loadCollapsedCollections);

    function toggleCollapsed(id) {
        setCollapsed((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            saveCollapsedCollections(next);
            return next;
        });
    }

    async function submit(e) {
        e.preventDefault();
        const trimmed = name.trim();
        if (!trimmed) return;
        setBusy(true);
        try {
            if (await onCreate(trimmed)) {
                setName("");
                setShowForm(false);
            }
        } finally {
            setBusy(false);
        }
    }

    return h("aside", { class: "collections-sidebar" },
        h("div", { class: "collections-head" },
            h("h3", null, "Folders"),
            h("button", {
                type: "button",
                class: "collections-add",
                title: "New folder",
                onClick: () => setShowForm(s => !s),
            }, showForm ? "×" : "+"),
        ),
        showForm
            ? h("form", {
                class: "new-collection-form",
                onSubmit: submit,
                autocomplete: "off",
            },
                h("input", {
                    type: "text",
                    placeholder: "Folder name…",
                    maxlength: 120,
                    required: true,
                    value: name,
                    onInput: (e) => setName(e.target.value),
                    autoFocus: true,
                }),
                h("div", { class: "new-collection-actions" },
                    h("button", {
                        type: "submit", disabled: busy,
                    }, busy ? "Creating…" : "Create"),
                    h("button", {
                        type: "button", class: "ghost",
                        onClick: () => { setShowForm(false); setName(""); },
                    }, "Cancel"),
                ),
            )
            : null,
        h("ul", { class: "collections-list" },
            h("li", {
                class: "collection-item"
                    + (activeCollectionId === "" ? " active" : ""),
            },
                h("button", {
                    type: "button",
                    class: "collection-pick",
                    onClick: () => onSelect(""),
                },
                    h("span", { class: "collection-name" }, "All games"),
                ),
            ),
            collectionsErr
                ? h("li", { class: "muted small" },
                    `Could not load: ${collectionsErr}`)
                : collections.map(c => h(CollectionItem, {
                    key: c.id, c,
                    active: activeCollectionId === c.id,
                    collapsed: collapsed.has(c.id),
                    editing: editingId === c.id,
                    onSelect: () => onSelect(c.id),
                    onDelete: () => onDelete(c),
                    onRename: async (newName) => {
                        if (await onRename(c, newName)) setEditingId(null);
                    },
                    onEditToggle: () => setEditingId(
                        editingId === c.id ? null : c.id,
                    ),
                    onToggleCollapsed: () => toggleCollapsed(c.id),
                    onExport: () => onExport(c),
                    onImport: (file) => onImport(c, file),
                    onMoveGame,
                })),
        ),
    );
}


function CollectionItem({
    c, active, collapsed, editing,
    onSelect, onDelete, onRename, onEditToggle,
    onToggleCollapsed, onExport, onImport, onMoveGame,
}) {
    const fileInputRef = useRef(null);
    // Tracks the kind the user picked in the import popover — must be
    // set before the file picker opens so the change handler can read
    // it at file-selected time. Ref instead of state because the popover
    // closes before onChange fires and a stale closure would otherwise
    // win.
    const pendingKindRef = useRef("study");
    const [renameDraft, setRenameDraft] = useState(c.name);
    const [dragOver, setDragOver] = useState(false);
    const [importMenuOpen, setImportMenuOpen] = useState(false);

    useEffect(() => { setRenameDraft(c.name); }, [c.name, editing]);

    // Close the import popover on outside click / Escape so it feels
    // like a native menu instead of a sticky pill.
    useEffect(() => {
        if (!importMenuOpen) return;
        function onDocClick() { setImportMenuOpen(false); }
        function onKey(e) { if (e.key === "Escape") setImportMenuOpen(false); }
        document.addEventListener("click", onDocClick);
        document.addEventListener("keydown", onKey);
        return () => {
            document.removeEventListener("click", onDocClick);
            document.removeEventListener("keydown", onKey);
        };
    }, [importMenuOpen]);

    function pickImportKind(kind) {
        pendingKindRef.current = kind;
        setImportMenuOpen(false);
        // Defer to next tick so the menu's outside-click handler doesn't
        // re-fire on the synthetic click bubbling from this option.
        setTimeout(() => {
            fileInputRef.current && fileInputRef.current.click();
        }, 0);
    }

    function submitRename(e) {
        e.preventDefault();
        e.stopPropagation();
        const trimmed = renameDraft.trim();
        if (!trimmed || trimmed === c.name) {
            onEditToggle();
            return;
        }
        onRename(trimmed);
    }

    // Drop target for dragged games. Uses the same custom-mime trick as
    // the repertoire sidebar so we can sniff `dataTransfer.types` in
    // dragOver without reading the data.
    function onDragEnter(e) {
        if (e.dataTransfer && e.dataTransfer.types.includes("application/x-mrblunder-game")) {
            e.preventDefault();
            setDragOver(true);
        }
    }
    function onDragOver(e) {
        if (e.dataTransfer && e.dataTransfer.types.includes("application/x-mrblunder-game")) {
            e.preventDefault();
            e.dataTransfer.dropEffect = "move";
        }
    }
    function onDragLeave(e) {
        if (!e.currentTarget.contains(e.relatedTarget)) setDragOver(false);
    }
    function onDrop(e) {
        e.preventDefault();
        setDragOver(false);
        const gameId = e.dataTransfer.getData("application/x-mrblunder-game");
        if (gameId && onMoveGame) onMoveGame(gameId, c.id);
    }

    return h("li", {
        class: "collection-item"
            + (active ? " active" : "")
            + (dragOver ? " drop-target" : ""),
        onDragEnter, onDragOver, onDragLeave, onDrop,
    },
        h("input", {
            ref: fileInputRef,
            type: "file",
            accept: ".pgn,application/x-chess-pgn,text/plain",
            style: { display: "none" },
            onChange: (e) => {
                const f = e.target.files && e.target.files[0];
                if (f) onImport(f, pendingKindRef.current);
                e.target.value = "";
            },
        }),
        editing
            ? h("form", {
                class: "collection-rename",
                onSubmit: submitRename,
                onClick: (e) => e.stopPropagation(),
            },
                h("input", {
                    type: "text",
                    value: renameDraft,
                    onInput: (e) => setRenameDraft(e.target.value),
                    autoFocus: true,
                    maxlength: 120,
                }),
                h("button", { type: "submit" }, "Save"),
                h("button", {
                    type: "button", class: "ghost",
                    onClick: onEditToggle,
                }, "Cancel"),
            )
            : h(Fragment, null,
                h("button", {
                    type: "button",
                    class: "collection-toggle",
                    title: collapsed ? "Expand" : "Collapse",
                    onClick: (e) => { e.stopPropagation(); onToggleCollapsed(); },
                }, collapsed ? "▶" : "▼"),
                h("button", {
                    type: "button",
                    class: "collection-pick",
                    onClick: onSelect,
                },
                    h("span", { class: "collection-name" }, c.name),
                    c.game_count != null
                        ? h("span", { class: "collection-count" }, c.game_count)
                        : null,
                ),
                h("div", { class: "collection-actions" },
                    h("div", { class: "collection-import-wrap" },
                        h("button", {
                            type: "button",
                            class: "collection-action",
                            title: "Import PGN into this folder",
                            "aria-haspopup": "menu",
                            "aria-expanded": importMenuOpen ? "true" : "false",
                            onClick: (e) => {
                                e.stopPropagation();
                                setImportMenuOpen((v) => !v);
                            },
                        }, "⤒"),
                        importMenuOpen
                            ? h("div", {
                                class: "collection-import-menu",
                                role: "menu",
                                onClick: (e) => e.stopPropagation(),
                            },
                                h("div", { class: "collection-import-menu-hint muted" },
                                    "Import as:"),
                                h("button", {
                                    type: "button",
                                    class: "collection-import-menu-item",
                                    role: "menuitem",
                                    onClick: () => pickImportKind("played"),
                                    title: "Counts toward personal stats / Elo",
                                }, "🧑 Mine (played)"),
                                h("button", {
                                    type: "button",
                                    class: "collection-import-menu-item",
                                    role: "menuitem",
                                    onClick: () => pickImportKind("study"),
                                    title: "Master games / GM database — excluded from personal stats",
                                }, "📚 Study"),
                            )
                            : null,
                    ),
                    h("button", {
                        type: "button",
                        class: "collection-action",
                        title: c.game_count === 0
                            ? "Folder is empty — nothing to export"
                            : "Export folder as multi-game PGN",
                        disabled: c.game_count === 0,
                        onClick: (e) => { e.stopPropagation(); onExport(); },
                    }, "⤓"),
                    h("button", {
                        type: "button",
                        class: "collection-action",
                        title: "Rename folder",
                        onClick: (e) => { e.stopPropagation(); onEditToggle(); },
                    }, "✎"),
                    h("button", {
                        type: "button",
                        class: "collection-del",
                        title: `Delete folder "${c.name}"`,
                        onClick: (e) => { e.stopPropagation(); onDelete(); },
                    }, "×"),
                ),
            ),
    );
}


// ---------------------------------------------------------------------------
// Header / toolbar
// ---------------------------------------------------------------------------

function HeaderCard({ onAnalyzeAll, analyzeRunning }) {
    return h("section", { class: "table-card" },
        h("div", { class: "table-card-header" },
            h("h2", null, "Games"),
            h("div", { class: "table-card-meta" },
                "Browse, organise, and analyse. Use folders to group ",
                "studies; bulk-select rows to act on multiple at once.",
            ),
        ),
        h("div", { class: "llm-actions" },
            h("button", {
                type: "button",
                class: "bulk-btn-ghost",
                title: "Analyze every game that hasn't been processed yet",
                disabled: analyzeRunning,
                onClick: onAnalyzeAll,
            }, analyzeRunning ? "⚙ Analyzing…" : "⚙ Analyze all"),
            h("a", {
                href: "/games",
                class: "shell-link-btn",
                title: "PGN import + pack import/export still live "
                    + "on the legacy page",
            }, "Legacy /games (import) →"),
        ),
    );
}


function AnalyzeBanner({ status, onDismiss }) {
    let cls = "analyze-banner";
    let label;
    if (status.status === "starting") {
        label = "Starting analysis…";
    } else if (status.status === "running") {
        if (status.total_positions) {
            label = (status.label ? `${status.label} · ` : "")
                + `${status.analyzed_positions || 0}/`
                + `${status.total_positions} positions`;
        } else {
            label = status.label || "Analyzing…";
        }
    } else if (status.status === "completed") {
        cls += " analyze-banner-done";
        label = "Analysis complete";
    } else if (status.status === "failed") {
        cls += " analyze-banner-error";
        label = "Analysis failed: "
            + (status.error_message || status.error || "unknown");
    } else {
        label = status.status;
    }
    return h("div", { class: cls },
        h("span", null, label),
        (status.status === "completed" || status.status === "failed")
            ? h("button", {
                type: "button",
                class: "bulk-btn-ghost",
                onClick: onDismiss,
            }, "Dismiss")
            : null,
    );
}


// ---------------------------------------------------------------------------
// FiltersCard
// ---------------------------------------------------------------------------

function Toolbar(props) {
    const {
        kind, setKind,
        since, setSince,
        until, setUntil,
        result, setResult,
        opening, setOpening,
        timeCategory, setTimeCategory,
    } = props;
    const [showFilters, setShowFilters] = useState(false);
    const rootRef = useRef(null);

    // Close the dropdown when the click lands outside it. Listens at
    // document level so the panel collapses naturally without a backdrop.
    useEffect(() => {
        if (!showFilters) return undefined;
        function onDocClick(ev) {
            if (rootRef.current && !rootRef.current.contains(ev.target)) {
                setShowFilters(false);
            }
        }
        document.addEventListener("mousedown", onDocClick);
        return () => document.removeEventListener("mousedown", onDocClick);
    }, [showFilters]);

    const activeFilterCount =
        (since ? 1 : 0)
        + (until ? 1 : 0)
        + (result ? 1 : 0)
        + (opening ? 1 : 0)
        + (timeCategory ? 1 : 0);

    return h("div", { class: "games-toolbar", ref: rootRef },
        h("div", {
            class: "kind-tabs",
            role: "tablist",
            "aria-label": "Kind",
        },
            KIND_OPTIONS.map((opt) => h("button", {
                type: "button",
                class: "kind-tab"
                    + (kind === opt.value ? " active" : ""),
                role: "tab",
                "aria-selected": kind === opt.value ? "true" : "false",
                onClick: () => setKind(opt.value),
            }, opt.label)),
        ),
        h("div", { class: "games-toolbar-spacer" }),
        h("div", { class: "games-toolbar-filter" },
            h("button", {
                type: "button",
                class: "games-toolbar-filter-btn"
                    + (showFilters ? " open" : "")
                    + (activeFilterCount > 0 ? " has-filters" : ""),
                onClick: () => setShowFilters(s => !s),
            },
                "Filters",
                activeFilterCount > 0
                    ? h("span", { class: "games-toolbar-filter-badge" },
                        String(activeFilterCount))
                    : null,
                h("span", { class: "games-toolbar-filter-chev" },
                    showFilters ? "▴" : "▾"),
            ),
            showFilters
                ? h("div", { class: "games-toolbar-filter-panel" },
                    h("label", { class: "games-toolbar-row" },
                        h("span", null, "Date from"),
                        h("input", {
                            type: "date",
                            value: since,
                            onInput: (e) => setSince(e.target.value),
                        }),
                    ),
                    h("label", { class: "games-toolbar-row" },
                        h("span", null, "Date to"),
                        h("input", {
                            type: "date",
                            value: until,
                            onInput: (e) => setUntil(e.target.value),
                        }),
                    ),
                    h("label", { class: "games-toolbar-row" },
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
                    h("label", { class: "games-toolbar-row" },
                        h("span", null, "Opening / ECO"),
                        h("input", {
                            type: "text",
                            placeholder: "e.g. B12 or Caro-Kann",
                            value: opening,
                            onInput: (e) => setOpening(e.target.value),
                        }),
                    ),
                    h("label", { class: "games-toolbar-row" },
                        h("span", null, "Time control"),
                        h("select", {
                            value: timeCategory,
                            onChange: (e) => setTimeCategory(e.target.value),
                        },
                            h("option", { value: "" }, "All"),
                            h("option", { value: "untimed" }, "Untimed"),
                            h("option", { value: "bullet" }, "Bullet"),
                            h("option", { value: "blitz" }, "Blitz"),
                            h("option", { value: "rapid" }, "Rapid"),
                            h("option", { value: "classical" }, "Classical"),
                        ),
                    ),
                    activeFilterCount > 0
                        ? h("div", { class: "games-toolbar-clear-row" },
                            h("button", {
                                type: "button",
                                class: "games-toolbar-clear",
                                onClick: () => {
                                    setSince(""); setUntil("");
                                    setResult(""); setOpening("");
                                    setTimeCategory("");
                                },
                            }, "Clear filters"),
                        )
                        : null,
                )
                : null,
        ),
    );
}


// ---------------------------------------------------------------------------
// BulkBar
// ---------------------------------------------------------------------------

function BulkBar({ count, onAnalyze, onDelete, onClear }) {
    return h("div", { class: "bulk-bar" },
        h("span", { class: "bulk-count" },
            `${count} selected`),
        h("span", { class: "bulk-spacer" }),
        h("button", {
            type: "button",
            class: "bulk-btn",
            onClick: onAnalyze,
        }, "⚙ Analyze"),
        h("button", {
            type: "button",
            class: "bulk-btn bulk-btn-danger",
            onClick: onDelete,
        }, "× Delete"),
        h("button", {
            type: "button",
            class: "bulk-btn-ghost",
            title: "Clear selection",
            onClick: onClear,
        }, "Cancel"),
    );
}


// ---------------------------------------------------------------------------
// TableCard
// ---------------------------------------------------------------------------

function TableCard(props) {
    const {
        rows, loading, error, page, hasMore,
        clientFiltered, serverCount,
        onPrev, onNext,
        selected, onToggleRow, onToggleAll,
        onDeleteRow, onAnalyzeRow, onOpenFolderPicker,
        collections,
    } = props;

    const pageLabel = hasMore
        ? `Page ${page + 1}`
        : `Page ${page + 1} of ${page + 1}`;

    const meta = loading
        ? "Loading…"
        : clientFiltered
            ? `${rows.length} of ${serverCount} on this page match local filters`
            : `${rows.length} games on this page`;

    const visibleIds = rows.map(r => r.id);
    const allChecked = visibleIds.length > 0
        && visibleIds.every(id => selected.has(id));
    const someChecked = visibleIds.some(id => selected.has(id));

    return h("section", { class: "table-card" },
        h("div", { class: "table-card-header" },
            h("h2", null, "Results"),
            h("div", { class: "table-card-meta" }, meta),
        ),
        h("div", { class: "table-wrap" },
            h("table", { class: "games-view-table" },
                h("thead", null,
                    h("tr", null,
                        h("th", { class: "select-col" },
                            h("input", {
                                type: "checkbox",
                                checked: allChecked,
                                indeterminate: !allChecked && someChecked,
                                onChange: onToggleAll,
                                title: "Select all rows on this page",
                                "aria-label": "Select all rows on this page",
                            }),
                        ),
                        h("th", null, "Date"),
                        h("th", null, "You"),
                        h("th", null, "Opponent"),
                        h("th", { class: "num" }, "Rating"),
                        h("th", null, "Time"),
                        h("th", { class: "num" }, "Result"),
                        h("th", null, "ECO"),
                        h("th", null, "Opening"),
                        h("th", { class: "num" }, "Mean cp_loss"),
                        h("th", { class: "folders-col",
                            "aria-label": "Folders" }),
                        h("th", { class: "delete-col",
                            "aria-label": "Delete" }),
                    ),
                ),
                h("tbody", null,
                    renderBody(rows, loading, error, {
                        selected, onToggleRow,
                        onDeleteRow, onAnalyzeRow,
                        onOpenFolderPicker, collections,
                    })),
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


function renderBody(rows, loading, error, rowProps) {
    const cols = 11;
    if (loading) {
        return h("tr", null,
            h("td", { colspan: cols, class: "muted" }, "Loading…"));
    }
    if (error) {
        return h("tr", null,
            h("td", { colspan: cols, class: "muted" }, `Error: ${error}`));
    }
    if (!rows.length) {
        return h("tr", null,
            h("td", { colspan: cols, class: "muted" }, "No games match."));
    }
    return rows.map((r) => h(GameRow, {
        row: r, key: r.id, ...rowProps,
    }));
}


function GameRow({
    row, selected, onToggleRow,
    onDeleteRow, onAnalyzeRow, onOpenFolderPicker,
}) {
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
        if (window.getSelection
            && window.getSelection().toString()) return;
        if (e.button !== 0) return;
        // Don't open the review tab when the click landed on an
        // action button or the row checkbox — those have their own
        // handlers that call stopPropagation, but the <input> click
        // bubbles before checked toggles, so we filter on tag too.
        const tag = (e.target && e.target.tagName) || "";
        if (tag === "INPUT" || tag === "BUTTON") return;
        openReviewTab(row.id, reviewTitle);
    };
    const isSelected = selected.has(row.id);
    return h("tr", {
        class: "games-view-row" + (isSelected ? " selected" : ""),
        onClick: onRowClick,
        // Drag onto a CollectionItem in the sidebar to attach this game
        // to that folder. Custom mime so the drop target can sniff
        // `dataTransfer.types` and only highlight for our payloads.
        draggable: true,
        onDragStart: (e) => {
            e.dataTransfer.effectAllowed = "copyMove";
            e.dataTransfer.setData("application/x-mrblunder-game", row.id);
            e.dataTransfer.setData("text/plain", row.id);
        },
    },
        h("td", { class: "select-col" },
            h("input", {
                type: "checkbox",
                checked: isSelected,
                onChange: () => onToggleRow(row.id),
                onClick: (e) => e.stopPropagation(),
                "aria-label": "Select row",
            }),
        ),
        h("td", { class: "num date" },
            h("a", {
                href,
                class: "games-view-row-link",
                onClick: openInTab,
            }, dateLabel),
        ),
        h("td", null, row.user_color === "w" ? "♔ White" : "♚ Black"),
        h("td", null, row.opponent_type || "—"),
        h("td", { class: "num" },
            row.opponent_strength != null ? row.opponent_strength : "—"),
        h("td", null, fmtTimeControl(row)),
        h("td", { class: "num" }, fmtResultCell(row.result, row.user_color)),
        h("td", null, row.eco_code || "—"),
        h("td", { title: row.opening_name || "" },
            row.opening_name || "—"),
        h("td", { class: "num" }, fmtCpLoss(row.mean_user_cp_loss)),
        h("td", { class: "folders-col" },
            h("button", {
                type: "button",
                class: "row-action-btn",
                title: "Move to folder…",
                onClick: (e) => {
                    e.stopPropagation();
                    onOpenFolderPicker(row.id);
                },
            }, "📁"),
        ),
        h("td", { class: "delete-col" },
            h("button", {
                type: "button",
                class: "row-action-btn row-action-danger",
                title: "Delete this game",
                onClick: (e) => {
                    e.stopPropagation();
                    onDeleteRow(row);
                },
            }, "×"),
        ),
    );
}


// ---------------------------------------------------------------------------
// FolderPickerDialog — per-game folder assignment
// ---------------------------------------------------------------------------

function FolderPickerDialog({ gameId, collections, onClose, onChanged }) {
    const [memberships, setMemberships] = useState(null);
    const [busyId, setBusyId] = useState(null);
    const [err, setErr] = useState(null);

    useEffect(() => {
        let cancelled = false;
        (async () => {
            try {
                const res = await fetch(
                    `/api/collections/by-game/${gameId}`);
                if (!res.ok) throw new Error(await res.text());
                const data = await res.json();
                if (!cancelled) setMemberships(new Set(data));
            } catch (e) {
                if (!cancelled) setErr(e.message || String(e));
            }
        })();
        return () => { cancelled = true; };
    }, [gameId]);

    async function toggle(c) {
        if (!memberships) return;
        setBusyId(c.id);
        const isMember = memberships.has(c.id);
        try {
            const res = await fetch(
                `/api/collections/${c.id}/games/${gameId}`,
                { method: isMember ? "DELETE" : "POST" });
            if (!res.ok) {
                window.alert("Could not update: " + await res.text());
                return;
            }
            const next = new Set(memberships);
            if (isMember) next.delete(c.id);
            else next.add(c.id);
            setMemberships(next);
            onChanged();
        } catch (e) {
            window.alert("Network error: " + (e.message || e));
        } finally {
            setBusyId(null);
        }
    }

    return h("div", {
        class: "modal-overlay",
        onClick: (e) => { if (e.target === e.currentTarget) onClose(); },
    },
        h("div", { class: "modal-card folder-picker-modal" },
            h("header", { class: "modal-head" },
                h("h2", null, "Move to folder"),
                h("button", {
                    type: "button",
                    class: "modal-close",
                    onClick: onClose,
                    "aria-label": "Close",
                }, "×"),
            ),
            h("section", { class: "modal-section" },
                err
                    ? h("p", { class: "muted" },
                        `Could not load memberships: ${err}`)
                    : memberships == null
                        ? h("p", { class: "muted" }, "Loading…")
                        : collections.length === 0
                            ? h("p", { class: "muted" },
                                "No folders yet. Create one from the "
                                + "sidebar first.")
                            : h("ul", { class: "folder-picker-list" },
                                ...collections.map(c => h("li", {
                                    key: c.id,
                                    class: "folder-picker-item",
                                },
                                    h("label", null,
                                        h("input", {
                                            type: "checkbox",
                                            checked: memberships.has(c.id),
                                            disabled: busyId === c.id,
                                            onChange: () => toggle(c),
                                        }),
                                        h("span", null, c.name),
                                    ),
                                )),
                            ),
            ),
            h("footer", { class: "modal-foot" },
                h("button", {
                    type: "button",
                    class: "bulk-btn-ghost",
                    onClick: onClose,
                }, "Done"),
            ),
        ),
    );
}
