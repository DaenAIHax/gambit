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
    const [folders, setFolders] = useState([]);  // [{id, name, rep_count, ...}]
    const [selectedId, setSelectedId] = useState(null);
    const [mode, setMode] = useState("practice");  // 'practice' | 'build' | 'stats'
    const [loadError, setLoadError] = useState(null);
    const [status, setStatus] = useState("");

    const aliveRef = useRef(true);
    useEffect(() => () => { aliveRef.current = false; }, []);

    const loadReps = useCallback(async () => {
        try {
            const [list, folderList] = await Promise.all([
                apiGet("/api/repertoires"),
                apiGet("/api/repertoires/folders"),
            ]);
            if (!aliveRef.current) return;
            setReps(list);
            setFolders(folderList);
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

    async function updateRepertoire(rep, patch) {
        try {
            const updated = await apiSend(
                `/api/repertoires/${rep.id}`, "PATCH", patch,
            );
            if (!aliveRef.current) return;
            setStatus(`Updated "${updated.name}".`);
            await loadReps();
        } catch (err) {
            setStatus(`Update failed: ${err.message || err}`);
        }
    }

    async function createFolder(name) {
        try {
            const created = await apiSend(
                "/api/repertoires/folders", "POST", { name },
            );
            if (!aliveRef.current) return;
            setStatus(`Created folder "${created.name}".`);
            await loadReps();
        } catch (err) {
            const msg = String(err.message || err);
            setStatus(msg.startsWith("409")
                ? `A folder named "${name}" already exists.`
                : `Create folder failed: ${msg}`);
        }
    }

    async function renameFolder(folder, newName) {
        try {
            await apiSend(
                `/api/repertoires/folders/${folder.id}`,
                "PATCH",
                { name: newName },
            );
            if (!aliveRef.current) return;
            setStatus(`Renamed folder to "${newName}".`);
            await loadReps();
        } catch (err) {
            setStatus(`Rename failed: ${err.message || err}`);
        }
    }

    function exportFolder(folder) {
        // Browser-native download via Content-Disposition. Stays in the
        // same tab — the response is a file attachment, not navigation.
        window.location.href = `/api/repertoires/folders/${folder.id}/export.pgn`;
    }

    async function importFolderPgn(folder, file) {
        const form = new FormData();
        form.append("file", file);
        try {
            const res = await fetch(
                `/api/repertoires/folders/${folder.id}/import`,
                { method: "POST", body: form },
            );
            if (!res.ok) throw new Error(await res.text());
            const payload = await res.json();
            const created = payload.created_reps.length;
            const dup = payload.duplicate_names;
            const skipped = payload.skipped_games;
            let msg = `Imported ${created} repertoire${created === 1 ? "" : "s"} into "${folder.name}"`;
            if (dup) msg += `, skipped ${dup} duplicate name${dup === 1 ? "" : "s"}`;
            if (skipped) msg += `, skipped ${skipped} empty game${skipped === 1 ? "" : "s"}`;
            msg += ".";
            if (aliveRef.current) setStatus(msg);
            await loadReps();
        } catch (err) {
            if (aliveRef.current) setStatus(`Folder import failed: ${err.message || err}`);
        }
    }

    async function moveRepToFolder(repId, folderId) {
        // Drag-and-drop wrapper around updateRepertoire — kept separate
        // so the drag handlers can call it with a bare id without having
        // to rebuild the full rep object.
        const rep = reps.find((r) => r.id === repId);
        if (!rep) return;
        if ((rep.folder_id || null) === (folderId || null)) return;  // no-op
        await updateRepertoire(rep, { folder_id: folderId || null });
    }

    async function deleteFolder(folder) {
        const inside = folder.rep_count;
        const prompt = inside > 0
            ? `Delete folder "${folder.name}"? Its ${inside} repertoire${inside === 1 ? "" : "s"} won't be deleted — they'll move to Uncategorized.`
            : `Delete folder "${folder.name}"?`;
        if (!window.confirm(prompt)) return;
        try {
            await apiSend(`/api/repertoires/folders/${folder.id}`, "DELETE");
            if (!aliveRef.current) return;
            setStatus(`Deleted folder "${folder.name}".`);
            await loadReps();
        } catch (err) {
            setStatus(`Delete folder failed: ${err.message || err}`);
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
            folders,
            selectedId,
            onSelect: setSelectedId,
            onCreate: createRepertoire,
            onUpdate: updateRepertoire,
            onDelete: deleteRepertoire,
            onCreateFolder: createFolder,
            onRenameFolder: renameFolder,
            onDeleteFolder: deleteFolder,
            onMoveRep: moveRepToFolder,
            onExportFolder: exportFolder,
            onImportFolder: importFolderPgn,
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

function RepertoireSidebar({
    reps, folders, selectedId, onSelect,
    onCreate, onUpdate, onDelete,
    onCreateFolder, onRenameFolder, onDeleteFolder,
    onMoveRep, onExportFolder, onImportFolder,
    loadError,
}) {
    // "form" is the mini-form currently open at the top: null, "dir"
    // (new folder), or "rep" (new repertoire). Two separate forms so
    // "+ Dir" doesn't share fields with "+ New".
    const [form, setForm] = useState(null);
    const [editingRepId, setEditingRepId] = useState(null);
    const [editingFolderId, setEditingFolderId] = useState(null);
    const [collapsedFolders, setCollapsedFolders] = useState(loadCollapsedFolders);

    function toggleCollapsed(folderId) {
        setCollapsedFolders((prev) => {
            const next = new Set(prev);
            if (next.has(folderId)) next.delete(folderId);
            else next.add(folderId);
            saveCollapsedFolders(next);
            return next;
        });
    }


    // Group reps by folder_id. Uncategorized go into a `null` key
    // rendered last with no header. Folders without any reps still
    // surface because we iterate `folders`, not `reps`.
    const grouped = useMemo(() => {
        const byFolder = new Map();
        for (const f of folders) byFolder.set(f.id, []);
        const uncategorized = [];
        for (const r of reps) {
            if (r.folder_id && byFolder.has(r.folder_id)) {
                byFolder.get(r.folder_id).push(r);
            } else {
                uncategorized.push(r);
            }
        }
        for (const arr of byFolder.values()) {
            arr.sort((a, b) => a.name.localeCompare(b.name));
        }
        uncategorized.sort((a, b) => a.name.localeCompare(b.name));
        return { byFolder, uncategorized };
    }, [reps, folders]);

    return h("aside", { class: "repertoire-sidebar" },
        h("div", { class: "repertoire-sidebar-header" },
            h("h2", null, "Repertoires"),
            h("div", { class: "repertoire-sidebar-actions" },
                h("button", {
                    type: "button",
                    class: "repertoire-new-toggle",
                    onClick: () => setForm(form === "dir" ? null : "dir"),
                }, form === "dir" ? "Cancel" : "+ Dir"),
                h("button", {
                    type: "button",
                    class: "repertoire-new-toggle",
                    onClick: () => setForm(form === "rep" ? null : "rep"),
                }, form === "rep" ? "Cancel" : "+ New"),
            ),
        ),
        form === "dir"
            ? h(NewDirForm, {
                onSubmit: (name) => { onCreateFolder(name); setForm(null); },
                onCancel: () => setForm(null),
            })
            : null,
        form === "rep"
            ? h(NewRepForm, {
                folders,
                onSubmit: (payload) => { onCreate(payload); setForm(null); },
                onCancel: () => setForm(null),
            })
            : null,
        loadError
            ? h("div", { class: "repertoire-load-error muted" }, `Error: ${loadError}`)
            : null,
        h("div", { class: "repertoire-list" },
            (reps.length === 0 && folders.length === 0)
                ? h("div", { class: "repertoire-list-empty muted" },
                    "No repertoires yet. Make a folder or repertoire to start.")
                : null,
            // Folder sections (even empty ones — the user just created one).
            folders.map((f) => h(FolderSection, {
                key: f.id,
                folder: f,
                folders,
                reps: grouped.byFolder.get(f.id) || [],
                selectedId,
                editingRepId,
                editing: editingFolderId === f.id,
                onSelect,
                onEditFolderToggle: () => setEditingFolderId(
                    editingFolderId === f.id ? null : f.id,
                ),
                onRenameFolder: (newName) => {
                    onRenameFolder(f, newName);
                    setEditingFolderId(null);
                },
                onDeleteFolder: () => onDeleteFolder(f),
                onEditRepToggle: (id) => setEditingRepId(
                    editingRepId === id ? null : id,
                ),
                onSaveRep: (rep, patch) => {
                    onUpdate(rep, patch);
                    setEditingRepId(null);
                },
                onDeleteRep: onDelete,
                onMoveRep,
                collapsed: collapsedFolders.has(f.id),
                onToggleCollapsed: () => toggleCollapsed(f.id),
                onExportFolder,
                onImportFolder,
            })),
            // Uncategorized section. Always rendered when there are
            // folders so the user has a drop target to send a rep to
            // "no folder" — otherwise the only way out is the edit form.
            (grouped.uncategorized.length > 0 || folders.length > 0)
                ? h(UncategorizedDropZone, {
                    reps: grouped.uncategorized,
                    folders,
                    selectedId,
                    editingRepId,
                    setEditingRepId,
                    onSelect,
                    onUpdate,
                    onDelete,
                    onMoveRep,
                    showHeader: folders.length > 0,
                })
                : null,
        ),
    );
}

function NewDirForm({ onSubmit, onCancel }) {
    const [name, setName] = useState("");
    return h("form", {
        class: "repertoire-new-form",
        onSubmit: (e) => { e.preventDefault(); if (name.trim()) onSubmit(name.trim()); },
    },
        h("input", {
            type: "text",
            placeholder: "Folder name (e.g. White Openings)",
            value: name,
            onInput: (e) => setName(e.target.value),
            autoFocus: true,
        }),
        h("div", { class: "repertoire-edit-actions" },
            h("button", { type: "submit", class: "repertoire-new-submit" }, "Create dir"),
            h("button", { type: "button", class: "repertoire-new-toggle", onClick: onCancel }, "Cancel"),
        ),
    );
}

function NewRepForm({ folders, onSubmit, onCancel }) {
    const [name, setName] = useState("");
    const [color, setColor] = useState("w");
    const [folderId, setFolderId] = useState("");

    return h("form", {
        class: "repertoire-new-form",
        onSubmit: (e) => {
            e.preventDefault();
            const t = name.trim();
            if (!t) return;
            onSubmit({
                name: t,
                color,
                folder_id: folderId || null,
            });
        },
    },
        h("input", {
            type: "text",
            placeholder: "Repertoire name (e.g. Italian)",
            value: name,
            onInput: (e) => setName(e.target.value),
            autoFocus: true,
        }),
        h("select", {
            value: folderId,
            onChange: (e) => setFolderId(e.target.value),
        },
            h("option", { value: "" }, "— No folder —"),
            folders.map((f) => h("option", { key: f.id, value: f.id }, f.name)),
        ),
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
        h("div", { class: "repertoire-edit-actions" },
            h("button", { type: "submit", class: "repertoire-new-submit" }, "Create"),
            h("button", { type: "button", class: "repertoire-new-toggle", onClick: onCancel }, "Cancel"),
        ),
    );
}

// localStorage key holds the set of collapsed folder ids so the
// sidebar layout survives a refresh. Plain string (comma-joined) to
// dodge JSON quirks — folder ids are uuids, no commas in them.
const COLLAPSED_KEY = "mrblunder.repertoire.collapsedFolders";
function loadCollapsedFolders() {
    try {
        return new Set((localStorage.getItem(COLLAPSED_KEY) || "").split(",").filter(Boolean));
    } catch {
        return new Set();
    }
}
function saveCollapsedFolders(set) {
    try {
        localStorage.setItem(COLLAPSED_KEY, Array.from(set).join(","));
    } catch { /* quota / privacy mode */ }
}

function FolderSection({
    folder, folders, reps,
    selectedId, editingRepId, editing,
    onSelect, onEditFolderToggle, onRenameFolder, onDeleteFolder,
    onEditRepToggle, onSaveRep, onDeleteRep, onMoveRep,
    collapsed, onToggleCollapsed,
    onImportFolder, onExportFolder,
}) {
    const [dragOver, setDragOver] = useState(false);
    const fileInputRef = useRef(null);

    function onDragEnter(e) {
        // Only show drop-target highlight if the drag carries a rep id.
        // dataTransfer.types is the only thing we can sniff before drop;
        // we put rep ids under "application/x-mrblunder-rep" (custom mime).
        if (e.dataTransfer && e.dataTransfer.types.includes("application/x-mrblunder-rep")) {
            e.preventDefault();
            setDragOver(true);
        }
    }
    function onDragOver(e) {
        if (e.dataTransfer && e.dataTransfer.types.includes("application/x-mrblunder-rep")) {
            e.preventDefault();
            e.dataTransfer.dropEffect = "move";
        }
    }
    function onDragLeave(e) {
        // Fire only when leaving the section root, not when crossing
        // between children (relatedTarget is the new hover target).
        if (!e.currentTarget.contains(e.relatedTarget)) setDragOver(false);
    }
    function onDrop(e) {
        e.preventDefault();
        setDragOver(false);
        const repId = e.dataTransfer.getData("application/x-mrblunder-rep");
        if (repId) onMoveRep(repId, folder.id);
    }

    return h("div", {
        class: `repertoire-folder-group ${dragOver ? "drop-target" : ""}`,
        onDragEnter,
        onDragOver,
        onDragLeave,
        onDrop,
    },
        h("input", {
            ref: fileInputRef,
            type: "file",
            accept: ".pgn,application/x-chess-pgn,text/plain",
            style: { display: "none" },
            onChange: (e) => {
                const f = e.target.files && e.target.files[0];
                if (f) onImportFolder(folder, f);
                e.target.value = "";
            },
        }),
        editing
            ? h(FolderRenameForm, {
                folder,
                onSubmit: onRenameFolder,
                onCancel: onEditFolderToggle,
            })
            : h("div", { class: "repertoire-folder-header" },
                h("button", {
                    type: "button",
                    class: "repertoire-folder-toggle",
                    onClick: onToggleCollapsed,
                    title: collapsed ? "Expand" : "Collapse",
                }, collapsed ? "▶" : "▼"),
                h("div", {
                    class: "repertoire-folder-label muted",
                    onClick: onToggleCollapsed,
                    style: { cursor: "pointer" },
                },
                    folder.name,
                    h("span", { class: "repertoire-folder-count" }, `${reps.length}`),
                ),
                h("div", { class: "repertoire-folder-actions" },
                    h("button", {
                        type: "button",
                        class: "repertoire-edit-btn",
                        title: "Import PGN into this folder",
                        onClick: () => fileInputRef.current && fileInputRef.current.click(),
                    }, "⤒"),
                    h("button", {
                        type: "button",
                        class: "repertoire-edit-btn",
                        title: reps.length === 0
                            ? "Folder is empty — nothing to export"
                            : "Export folder as multi-game PGN",
                        disabled: reps.length === 0,
                        onClick: () => onExportFolder(folder),
                    }, "⤓"),
                    h("button", {
                        type: "button",
                        class: "repertoire-edit-btn",
                        title: "Rename folder",
                        onClick: onEditFolderToggle,
                    }, "✎"),
                    h("button", {
                        type: "button",
                        class: "repertoire-delete-btn",
                        title: "Delete folder",
                        onClick: onDeleteFolder,
                    }, "×"),
                ),
            ),
        collapsed
            ? null
            : (reps.length === 0
                ? h("div", { class: "repertoire-folder-empty muted" }, "Empty — drop or create a repertoire here.")
                : reps.map((r) => h(RepertoireListItem, {
                    key: r.id,
                    rep: r,
                    folders,
                    selected: r.id === selectedId,
                    editing: editingRepId === r.id,
                    onSelect: () => onSelect(r.id),
                    onEditToggle: () => onEditRepToggle(r.id),
                    onSave: (patch) => onSaveRep(r, patch),
                    onDelete: () => onDeleteRep(r),
                }))),
    );
}

function UncategorizedDropZone({
    reps, folders, selectedId, editingRepId, setEditingRepId,
    onSelect, onUpdate, onDelete, onMoveRep, showHeader,
}) {
    const [dragOver, setDragOver] = useState(false);

    function onDragEnter(e) {
        if (e.dataTransfer && e.dataTransfer.types.includes("application/x-mrblunder-rep")) {
            e.preventDefault();
            setDragOver(true);
        }
    }
    function onDragOver(e) {
        if (e.dataTransfer && e.dataTransfer.types.includes("application/x-mrblunder-rep")) {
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
        const repId = e.dataTransfer.getData("application/x-mrblunder-rep");
        if (repId) onMoveRep(repId, null);  // null = uncategorized
    }

    return h("div", {
        class: `repertoire-folder-group ${dragOver ? "drop-target" : ""}`,
        onDragEnter, onDragOver, onDragLeave, onDrop,
    },
        showHeader
            ? h("div", { class: "repertoire-folder-label muted" }, "Uncategorized")
            : null,
        reps.length === 0
            ? h("div", { class: "repertoire-folder-empty muted" }, "Drop a repertoire here to uncategorize.")
            : reps.map((r) => h(RepertoireListItem, {
                key: r.id,
                rep: r,
                folders,
                selected: r.id === selectedId,
                editing: editingRepId === r.id,
                onSelect: () => onSelect(r.id),
                onEditToggle: () => setEditingRepId(
                    editingRepId === r.id ? null : r.id,
                ),
                onSave: (patch) => {
                    onUpdate(r, patch);
                    setEditingRepId(null);
                },
                onDelete: () => onDelete(r),
            })),
    );
}

function FolderRenameForm({ folder, onSubmit, onCancel }) {
    const [name, setName] = useState(folder.name);
    return h("form", {
        class: "repertoire-folder-rename",
        onSubmit: (e) => { e.preventDefault(); const t = name.trim(); if (t) onSubmit(t); },
    },
        h("input", {
            type: "text",
            value: name,
            onInput: (e) => setName(e.target.value),
            autoFocus: true,
        }),
        h("div", { class: "repertoire-edit-actions" },
            h("button", { type: "submit", class: "repertoire-new-submit" }, "Save"),
            h("button", { type: "button", class: "repertoire-new-toggle", onClick: onCancel }, "Cancel"),
        ),
    );
}

function RepertoireListItem({ rep, folders, selected, editing, onSelect, onEditToggle, onSave, onDelete }) {
    const [name, setName] = useState(rep.name);
    const [folderId, setFolderId] = useState(rep.folder_id || "");

    // Reset draft when entering edit mode for a different rep or when
    // the upstream record changes (the user just saved, or a refresh
    // arrived from elsewhere — we want the inputs to mirror reality).
    useEffect(() => {
        setName(rep.name);
        setFolderId(rep.folder_id || "");
    }, [rep.id, rep.name, rep.folder_id, editing]);

    function submit(ev) {
        ev.preventDefault();
        ev.stopPropagation();
        const trimmed = name.trim();
        if (!trimmed) return;
        // Build the PATCH body explicitly so the "unchanged" case omits
        // the key (folder_id null = clear; missing key = leave alone).
        const patch = {};
        if (trimmed !== rep.name) patch.name = trimmed;
        const newFolder = folderId || null;
        if (newFolder !== (rep.folder_id || null)) patch.folder_id = newFolder;
        onSave(patch);
    }

    if (editing) {
        return h("form", {
            class: "repertoire-list-item editing",
            onSubmit: submit,
            onClick: (e) => e.stopPropagation(),
        },
            h("input", {
                type: "text",
                value: name,
                onInput: (e) => setName(e.target.value),
                autoFocus: true,
            }),
            h("select", {
                value: folderId,
                onChange: (e) => setFolderId(e.target.value),
            },
                h("option", { value: "" }, "— Uncategorized —"),
                folders.map((f) => h("option", { key: f.id, value: f.id }, f.name)),
            ),
            h("div", { class: "repertoire-edit-actions" },
                h("button", { type: "submit", class: "repertoire-new-submit" }, "Save"),
                h("button", {
                    type: "button",
                    class: "repertoire-new-toggle",
                    onClick: onEditToggle,
                }, "Cancel"),
            ),
        );
    }

    return h("div", {
        class: `repertoire-list-item ${selected ? "selected" : ""}`,
        onClick: onSelect,
        // Drag the rep onto a FolderSection (or UncategorizedDropZone)
        // to move it. Custom mime so we can sniff types in dragOver
        // without reading the data (which is blocked until drop).
        draggable: true,
        onDragStart: (e) => {
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("application/x-mrblunder-rep", rep.id);
            // Fallback for browsers that still want text/plain populated.
            e.dataTransfer.setData("text/plain", rep.name);
        },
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
            class: "repertoire-edit-btn",
            title: "Edit name / folder",
            onClick: (e) => { e.stopPropagation(); onEditToggle(); },
        }, "✎"),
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
    // When the post-reply position has more than one user card (a branch
    // point), the canonical first is drilled by setCard and the rest land
    // here so a small "switch branch" affordance can offer them up.
    const [branchAlternatives, setBranchAlternatives] = useState(null);
    const aliveRef = useRef(true);
    useEffect(() => () => { aliveRef.current = false; }, []);

    const loadNext = useCallback(async (colorOverride) => {
        const col = colorOverride || practiceColor;
        setLoading(true);
        setOutcome(null);
        setLineEnd(null);
        setLastMove(null);
        setBranchAlternatives(null);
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
        // root of the line. With branching reps the endpoint returns
        // multiple cards — we pick the canonical first (oldest by
        // created_at, which is how the backend orders them).
        const startFen = rep.starting_fen || STANDARD_FEN;
        const startEpd = epdFromFen(startFen);
        try {
            const cards = await apiGet(
                `/api/repertoires/${rep.id}/cards/by-position`
                + `?position_key=${encodeURIComponent(startEpd)}`,
            );
            if (!aliveRef.current) return;
            const c = (cards && cards.length) ? cards[0] : null;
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
                    setBranchAlternatives(
                        cards.length > 1 ? cards.slice(1) : null,
                    );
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

            // Look up the opponent's reply (turn matches *the other color*).
            // With branching reps there may be several saved opponent
            // replies — we pick the canonical first one as the auto-played
            // reply. A future picker UI could let the user choose which
            // opponent line to drill against.
            const oppEpd = epdFromFen(fenAfterExpected);
            const oppCards = await apiGet(
                `/api/repertoires/${rep.id}/cards/by-position`
                + `?position_key=${encodeURIComponent(oppEpd)}`,
            );
            if (!aliveRef.current) return;
            const oppCard = (oppCards && oppCards.length) ? oppCards[0] : null;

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
            // Multiple cards = branch point; pick the canonical first
            // and stash the rest so the UI can offer a "switch branch"
            // affordance (shown via setBranchAlternatives below).
            const userEpd = epdFromFen(fenAfterReply);
            const nextUserCards = await apiGet(
                `/api/repertoires/${rep.id}/cards/by-position`
                + `?position_key=${encodeURIComponent(userEpd)}`,
            );
            if (!aliveRef.current) return;
            const nextUserCard = (nextUserCards && nextUserCards.length)
                ? nextUserCards[0] : null;

            if (nextUserCard) {
                setCard(nextUserCard);
                setBoardFen(nextUserCard.fen);
                setLastMove(null);
                setOutcome(null);
                setBranchAlternatives(
                    nextUserCards.length > 1
                        ? nextUserCards.slice(1)
                        : null,
                );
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
            branchAlternatives && branchAlternatives.length && outcome == null
                ? h("div", { class: "repertoire-branch-switch" },
                    h("div", { class: "muted repertoire-branch-switch-title" },
                        `Other branches from this position (${branchAlternatives.length}):`),
                    ...branchAlternatives.map((alt) => h("button", {
                        key: alt.id,
                        type: "button",
                        class: "repertoire-branch-pill",
                        title: "Drill this branch instead",
                        onClick: () => {
                            setCard(alt);
                            setBoardFen(alt.fen);
                            setOutcome(null);
                            setLastMove(null);
                            setBranchAlternatives(
                                branchAlternatives
                                    .filter((b) => b.id !== alt.id)
                                    .concat([card]),
                            );
                        },
                    }, alt.expected_move_san)),
                )
                : null,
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
