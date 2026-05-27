function fmtDate(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: '2-digit' })
        + ' ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

function fmtNum(v, digits = 1, suffix = '') {
    if (v == null) return '—';
    return v.toFixed(digits) + suffix;
}

function fmtResult(r, color) {
    if (!r) return '—';
    if (r === '1/2') return '½–½';
    const userWon = (r === '1-0' && color === 'w') || (r === '0-1' && color === 'b');
    const userLost = (r === '0-1' && color === 'w') || (r === '1-0' && color === 'b');
    const cls = userWon ? 'win' : userLost ? 'loss' : '';
    return `<span class="result ${cls}">${r}</span>`;
}

let allRows = [];
let collections = [];           // [{id, name, color, game_count, ...}]
let currentCollectionId = null; // null = "All games", otherwise UUID
let currentSort = { key: 'played_at', dir: 'desc' };
const SORT_DIRS = { asc: 1, desc: -1 };
const selectedIds = new Set();  // game ids checked in the bulk-select UI

function getSortValue(row, key) {
    switch (key) {
        case 'played_at':
            return row.played_at ? new Date(row.played_at).getTime() : 0;
        case 'created_at':
            return row.created_at ? new Date(row.created_at).getTime() : 0;
        case 'mean_user_cp_loss':
            return row.mean_user_cp_loss == null ? Number.POSITIVE_INFINITY : row.mean_user_cp_loss;
        case 'opponent_strength':
            return row.opponent_strength == null ? -1 : row.opponent_strength;
        case 'eco_code':
        case 'user_color':
        case 'opponent_type':
        case 'result':
        case 'opening_name':
        case 'time_control':
            return (row[key] || '').toString().toLowerCase();
        default:
            return row[key] != null ? row[key] : -1;
    }
}

function sortRows() {
    const { key, dir } = currentSort;
    const factor = SORT_DIRS[dir];
    allRows.sort((a, b) => {
        const va = getSortValue(a, key);
        const vb = getSortValue(b, key);
        if (typeof va === 'string') return factor * va.localeCompare(vb);
        if (va < vb) return -1 * factor;
        if (va > vb) return 1 * factor;
        return 0;
    });
}

function updateSortIndicators() {
    document.querySelectorAll('#games-table thead th[data-sort]').forEach(th => {
        const key = th.dataset.sort;
        th.classList.remove('sort-asc', 'sort-desc');
        if (key === currentSort.key) {
            th.classList.add(currentSort.dir === 'asc' ? 'sort-asc' : 'sort-desc');
        }
    });
}

function renderRows() {
    const tbody = document.getElementById('games-tbody');
    tbody.innerHTML = '';
    if (!allRows.length) {
        tbody.innerHTML = '<tr><td colspan="13" class="muted">No games match.</td></tr>';
        refreshBulkBar();
        return;
    }
    for (const r of allRows) {
        const tr = document.createElement('tr');
        const cpl = r.mean_user_cp_loss != null
            ? fmtNum(r.mean_user_cp_loss, 1, ' cp')
            : (r.n_user_moves_with_cpl > 0 ? fmtNum(r.mean_user_cp_loss, 1, ' cp') : '—');
        const checked = selectedIds.has(r.id) ? 'checked' : '';
        if (checked) tr.classList.add('is-selected');
        const kindBadge = r.kind === 'study'
            ? '<span class="kind-badge kind-badge-study" title="Study material — excluded from Elo">Study</span>'
            : '';
        // PGN-sourced fields (opponent_type, eco_code, opening_name,
        // time_control) come straight from imported PGN headers and are
        // attacker-controllable when the user imports a hostile .pgn —
        // escapeHtml prevents stored XSS via crafted [White], [Opening],
        // etc. tags. Numbers / enums (opponent_strength, result, user_color)
        // and our own UUIDs (r.id) are not user-shaped, so they stay raw.
        tr.innerHTML = `
            <td class="select-cell"><input type="checkbox" class="row-select" data-game-id="${r.id}" aria-label="Select" ${checked}></td>
            <td class="num date">${fmtDate(r.played_at)}${kindBadge}</td>
            <td class="num date muted small" title="When you uploaded this into Mr Blunder">${fmtDate(r.created_at)}</td>
            <td>${r.user_color === 'w' ? '♔ White' : '♚ Black'}</td>
            <td>${escapeHtml(r.opponent_type || '—')}</td>
            <td class="num">${r.opponent_strength ?? '—'}</td>
            <td class="num">${fmtResult(r.result, r.user_color)}</td>
            <td>${escapeHtml(r.eco_code || '—')}</td>
            <td title="${escapeHtml(r.opening_name || '')}">${escapeHtml(r.opening_name || '—')}</td>
            <td class="num">${escapeHtml(r.time_control || '—')}</td>
            <td class="num">${cpl}</td>
            <td class="folders-cell">
                <button type="button" class="row-folders-btn" data-game-id="${r.id}" title="Add to folder">📁</button>
            </td>
            <td class="delete-cell">
                <button type="button" class="row-delete-btn" data-game-id="${r.id}" title="Delete game">×</button>
            </td>
        `;
        // Row click navigates to detail. Action buttons + checkbox must NOT navigate.
        tr.addEventListener('click', (e) => {
            if (e.target.closest('.row-folders-btn')) return;
            if (e.target.closest('.row-delete-btn')) return;
            if (e.target.closest('.row-select')) return;
            if (e.target.closest('.select-cell')) return;
            window.location.href = `/games/${r.id}`;
        });
        const btn = tr.querySelector('.row-folders-btn');
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            openAssignDialog(r.id);
        });
        const delBtn = tr.querySelector('.row-delete-btn');
        delBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            deleteGame(r);
        });
        const cb = tr.querySelector('.row-select');
        cb.addEventListener('click', (e) => e.stopPropagation());
        cb.addEventListener('change', () => {
            if (cb.checked) selectedIds.add(r.id);
            else selectedIds.delete(r.id);
            tr.classList.toggle('is-selected', cb.checked);
            refreshBulkBar();
        });
        tbody.appendChild(tr);
    }
    updateSortIndicators();
    refreshBulkBar();
}

document.querySelectorAll('#games-table thead th[data-sort]').forEach(th => {
    th.addEventListener('click', () => {
        const key = th.dataset.sort;
        if (currentSort.key === key) {
            currentSort.dir = currentSort.dir === 'asc' ? 'desc' : 'asc';
        } else {
            currentSort.key = key;
            currentSort.dir = th.dataset.defaultDir || 'asc';
        }
        sortRows();
        renderRows();
    });
});

// ---------- Collections sidebar ----------

let totalGameCount = 0;

async function loadCollections() {
    try {
        const [colRes, countRes] = await Promise.all([
            fetch('/api/collections'),
            fetch('/api/games/count'),
        ]);
        if (!colRes.ok) throw new Error(await colRes.text());
        collections = await colRes.json();
        if (countRes.ok) {
            const c = await countRes.json();
            totalGameCount = c.total || 0;
        }
    } catch (err) {
        collections = [];
    }
    renderCollectionsSidebar();
}

function renderCollectionsSidebar() {
    const ul = document.getElementById('collections-list');
    ul.innerHTML = '';

    // "All games" virtual entry — same visual shape as user collections
    // so the user actually sees it's clickable.
    const allLi = document.createElement('li');
    allLi.className = 'collection-item' + (currentCollectionId === null ? ' active' : '');
    allLi.innerHTML = `
        <button type="button" class="collection-pick" data-id="">
            <span class="collection-name">All games</span>
            <span class="collection-count">${totalGameCount}</span>
        </button>
    `;
    allLi.querySelector('.collection-pick').addEventListener('click', () => selectCollection(null));
    ul.appendChild(allLi);

    if (!collections.length) {
        const empty = document.createElement('li');
        empty.className = 'collections-empty muted';
        empty.textContent = 'No folders yet. Press + to create one.';
        ul.appendChild(empty);
        return;
    }

    for (const c of collections) {
        const li = document.createElement('li');
        li.className = 'collection-item' + (currentCollectionId === c.id ? ' active' : '');
        // Show a small colored dot only when the collection has a custom
        // color set — no more empty rings, they made the row look detached.
        const swatch = c.color
            ? `<span class="collection-swatch" style="background:${c.color}"></span>`
            : '';
        li.innerHTML = `
            <button type="button" class="collection-pick" data-id="${c.id}">
                ${swatch}
                <span class="collection-name">${escapeHtml(c.name)}</span>
                <span class="collection-count">${c.game_count}</span>
            </button>
            <button type="button" class="collection-export" data-id="${c.id}" title="Export as .mrblunder-pack">📦</button>
            <button type="button" class="collection-del" data-id="${c.id}" title="Delete folder">×</button>
        `;
        li.querySelector('.collection-pick').addEventListener('click', () => selectCollection(c.id));
        li.querySelector('.collection-export').addEventListener('click', (e) => {
            e.stopPropagation();
            exportCollectionPack(c);
        });
        li.querySelector('.collection-del').addEventListener('click', (e) => {
            e.stopPropagation();
            deleteCollection(c);
        });
        ul.appendChild(li);
    }
}

async function exportCollectionPack(c) {
    // Two-step UX: ask for optional author + notes, then trigger a
    // browser download. Keep it short — author/notes can be empty.
    const author = prompt(
        `Export "${c.name}" as a .mrblunder-pack.zip\n\nAuthor (optional, shown in the receiver's preview):`,
        ''
    );
    if (author === null) return;  // user hit Cancel
    const notes = prompt('Notes (optional, markdown; shown in the receiver\'s preview):', '');
    if (notes === null) return;
    const params = new URLSearchParams();
    if (author.trim()) params.set('author', author.trim());
    if (notes.trim()) params.set('notes', notes.trim());
    const url = `/api/packs/export/${c.id}${params.toString() ? '?' + params.toString() : ''}`;
    // Anchor download — lets the browser pick the filename from
    // Content-Disposition and avoids a fetch+blob round-trip.
    const a = document.createElement('a');
    a.href = url;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
}

function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, ch => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch]));
}

function selectCollection(id) {
    currentCollectionId = id;
    // Update title
    const title = document.getElementById('games-title');
    if (id === null) {
        title.textContent = 'All games (chronological)';
    } else {
        const c = collections.find(x => x.id === id);
        title.textContent = c ? `Folder · ${c.name}` : 'Folder';
    }
    renderCollectionsSidebar();
    loadGames();
}

async function createCollection(name) {
    name = (name || '').trim();
    if (!name) return;
    try {
        const res = await fetch('/api/collections', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name }),
        });
        if (!res.ok) {
            if (res.status === 409) {
                alert(`A folder named "${name}" already exists.`);
            } else {
                alert('Error: ' + await res.text());
            }
            return;
        }
        await loadCollections();
    } catch (err) {
        alert('Network error: ' + err.message);
    }
}

async function deleteCollection(c) {
    const msg = c.game_count > 0
        ? `Delete folder "${c.name}"?\n${c.game_count} game${c.game_count === 1 ? '' : 's'} will remain (only the folder link is removed).`
        : `Delete folder "${c.name}"?`;
    if (!confirm(msg)) return;
    try {
        const res = await fetch(`/api/collections/${c.id}`, { method: 'DELETE' });
        if (!res.ok && res.status !== 204) {
            alert('Error: ' + await res.text());
            return;
        }
        if (currentCollectionId === c.id) currentCollectionId = null;
        await loadCollections();
        loadGames();
    } catch (err) {
        alert('Network error: ' + err.message);
    }
}

// Inline "new collection" form
const newColBtn = document.getElementById('btn-new-collection');
const newColForm = document.getElementById('new-collection-form');
const newColInput = document.getElementById('new-collection-name');
const newColCancel = document.getElementById('btn-cancel-new-collection');

function openNewColForm() {
    newColForm.classList.remove('hidden');
    newColBtn.classList.add('hidden');
    newColInput.value = '';
    newColInput.focus();
}
function closeNewColForm() {
    newColForm.classList.add('hidden');
    newColBtn.classList.remove('hidden');
}
newColBtn.addEventListener('click', openNewColForm);
newColCancel.addEventListener('click', closeNewColForm);
newColForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = newColInput.value;
    await createCollection(name);
    closeNewColForm();
});
newColInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        e.preventDefault();
        closeNewColForm();
    }
});

// ---------- Assign dialog ----------

const assignDialog = document.getElementById('assign-dialog');
const assignList = document.getElementById('assign-list');
const assignEmpty = document.getElementById('assign-empty');
const assignClose = document.getElementById('assign-close');
let assignGameId = null;

async function openAssignDialog(gameId) {
    assignGameId = gameId;
    assignList.innerHTML = '<li class="muted">Loading…</li>';
    assignEmpty.classList.add('hidden');
    if (typeof assignDialog.showModal === 'function') assignDialog.showModal();
    else assignDialog.setAttribute('open', '');
    try {
        // Make sure we have the latest collections list
        if (!collections.length) await loadCollections();
        const memRes = await fetch(`/api/collections/by-game/${gameId}`);
        const memberships = memRes.ok ? await memRes.json() : [];
        renderAssignList(memberships);
    } catch (err) {
        assignList.innerHTML = `<li class="muted">Error: ${err.message}</li>`;
    }
}
function closeAssignDialog() {
    if (typeof assignDialog.close === 'function' && assignDialog.open) assignDialog.close();
    else assignDialog.removeAttribute('open');
    assignGameId = null;
}
assignClose.addEventListener('click', closeAssignDialog);
assignDialog.addEventListener('click', (e) => {
    if (e.target === assignDialog) closeAssignDialog();
});

function renderAssignList(memberships) {
    const memSet = new Set(memberships);
    assignList.innerHTML = '';
    if (!collections.length) {
        assignEmpty.classList.remove('hidden');
        return;
    }
    assignEmpty.classList.add('hidden');
    for (const c of collections) {
        const li = document.createElement('li');
        li.className = 'assign-item';
        const checked = memSet.has(c.id) ? 'checked' : '';
        const swatch = c.color
            ? `<span class="collection-swatch" style="background:${c.color}"></span>`
            : `<span class="collection-swatch collection-swatch-empty"></span>`;
        li.innerHTML = `
            <label>
                <input type="checkbox" data-id="${c.id}" ${checked}>
                ${swatch}
                <span>${escapeHtml(c.name)}</span>
            </label>
        `;
        const input = li.querySelector('input');
        input.addEventListener('change', async () => {
            input.disabled = true;
            try {
                if (input.checked) {
                    await fetch(`/api/collections/${c.id}/games/${assignGameId}`, { method: 'POST' });
                } else {
                    await fetch(`/api/collections/${c.id}/games/${assignGameId}`, { method: 'DELETE' });
                }
                // Refresh counts in the sidebar
                await loadCollections();
                // If we were filtering by this collection and the user just unchecked, refresh games list
                if (currentCollectionId === c.id) loadGames();
            } catch (err) {
                input.checked = !input.checked; // revert
                alert('Error: ' + err.message);
            } finally {
                input.disabled = false;
            }
        });
        assignList.appendChild(li);
    }
}

// ---------- Games table ----------

const deleteDialog = document.getElementById('delete-dialog');
const deleteWhen = document.getElementById('delete-when');
const deleteWho = document.getElementById('delete-who');
const deleteResult = document.getElementById('delete-result');
const deleteConfirmBtn = document.getElementById('delete-confirm');
const deleteCancelBtn = document.getElementById('delete-cancel');
const deleteCancelX = document.getElementById('delete-cancel-x');

function confirmDelete(row) {
    deleteWhen.textContent = row.played_at ? fmtDate(row.played_at) : '—';
    deleteWho.textContent = row.opponent_type || 'unknown';
    deleteResult.textContent = row.result || '—';
    return new Promise((resolve) => {
        let resolved = false;
        const finish = (value) => {
            if (resolved) return;
            resolved = true;
            deleteConfirmBtn.onclick = null;
            deleteCancelBtn.onclick = null;
            deleteCancelX.onclick = null;
            deleteDialog.removeEventListener('click', onBackdrop);
            if (deleteDialog.open) deleteDialog.close();
            resolve(value);
        };
        const onBackdrop = (e) => { if (e.target === deleteDialog) finish(false); };
        deleteConfirmBtn.onclick = () => finish(true);
        deleteCancelBtn.onclick = () => finish(false);
        deleteCancelX.onclick = () => finish(false);
        deleteDialog.addEventListener('click', onBackdrop);
        // ESC fires the native 'cancel' event then 'close' — catch once.
        deleteDialog.addEventListener('close', () => finish(false), { once: true });
        if (typeof deleteDialog.showModal === 'function') deleteDialog.showModal();
        else deleteDialog.setAttribute('open', '');
        // Focus the dangerous action last so ENTER doesn't auto-confirm.
        deleteCancelBtn.focus();
    });
}

async function deleteGame(row) {
    const ok = await confirmDelete(row);
    if (!ok) return;
    try {
        const res = await fetch(`/api/games/${row.id}`, { method: 'DELETE' });
        if (!res.ok && res.status !== 204) {
            alert('Error: ' + await res.text());
            return;
        }
        // Drop the row locally and re-render. Also refresh collection counts
        // since the deleted game's memberships are gone (cascade).
        allRows = allRows.filter(r => r.id !== row.id);
        renderRows();
        await loadCollections();
    } catch (err) {
        alert('Network error: ' + err.message);
    }
}

let currentKind = '';  // '' = all, 'played', or 'study'

async function loadGames() {
    const meta = document.getElementById('games-meta');
    const tbody = document.getElementById('games-tbody');
    const source = document.getElementById('filter-source').value;
    try {
        const params = new URLSearchParams({ limit: '500' });
        if (source) params.set('source', source);
        if (currentKind) params.set('kind', currentKind);
        if (currentCollectionId) params.set('collection_id', currentCollectionId);
        const res = await fetch(`/api/games?${params.toString()}`);
        if (!res.ok) throw new Error(await res.text());
        allRows = await res.json();
        const withCpl = allRows.filter(r => r.mean_user_cp_loss != null).length;
        const kindLabel = currentKind ? ` · ${currentKind} only` : '';
        meta.textContent = `${allRows.length} games · ${withCpl} analyzed${kindLabel} · click headers to sort`;
        sortRows();
        renderRows();
    } catch (err) {
        tbody.innerHTML = `<tr><td colspan="12" class="muted">Error: ${err.message}</td></tr>`;
    }
}

document.getElementById('filter-source').addEventListener('change', loadGames);

// Kind tabs: All / Played / Study. Re-fetches with kind param applied.
document.querySelectorAll('.kind-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
        if (btn.classList.contains('active')) return;
        document.querySelectorAll('.kind-tab').forEach((b) => {
            b.classList.remove('active');
            b.setAttribute('aria-selected', 'false');
        });
        btn.classList.add('active');
        btn.setAttribute('aria-selected', 'true');
        currentKind = btn.dataset.kind || '';
        loadGames();
    });
});
loadCollections();
loadGames();

// ---------------------------------------------------------------------------
// PGN import: dialog → POST raw bytes to /api/ingest/pgn with X-Filename
// and X-Username headers. Skips multipart so we don't need an extra Python
// dep in the venv.
// ---------------------------------------------------------------------------
const importDialog = document.getElementById('import-dialog');
const importStatus = document.getElementById('import-status');
const importFile = document.getElementById('import-file');
const importUsername = document.getElementById('import-username');
const importSubmit = document.getElementById('import-submit');

function openImportDialog() {
    importFile.value = '';
    importStatus.textContent = '';
    importSubmit.disabled = false;
    importDialog.showModal();
}
function closeImportDialog() { importDialog.close(); }

document.getElementById('btn-import-pgn').addEventListener('click', openImportDialog);
document.getElementById('import-close').addEventListener('click', closeImportDialog);
document.getElementById('import-cancel').addEventListener('click', closeImportDialog);

importSubmit.addEventListener('click', async () => {
    const file = importFile.files && importFile.files[0];
    if (!file) {
        importStatus.textContent = 'Pick a .pgn or .zip file.';
        return;
    }
    const lower = file.name.toLowerCase();
    if (!lower.endsWith('.pgn') && !lower.endsWith('.zip')) {
        importStatus.textContent = 'Unsupported format (need .pgn or .zip).';
        return;
    }
    importSubmit.disabled = true;
    importStatus.textContent = `Uploading ${file.name}…`;
    try {
        const headers = {
            'Content-Type': 'application/octet-stream',
            'X-Filename': file.name,
        };
        const username = importUsername.value.trim();
        if (username) headers['X-Username'] = username;
        const kindRadio = document.querySelector('input[name="import-kind"]:checked');
        if (kindRadio && kindRadio.value) headers['X-Kind'] = kindRadio.value;
        const res = await fetch('/api/ingest/pgn', {
            method: 'POST',
            headers,
            body: file,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            importStatus.textContent = `Error: ${data.detail || res.status}`;
            importSubmit.disabled = false;
            return;
        }
        const parts = [];
        if (data.errors && data.errors.length) parts.push(`${data.errors.length} errors`);
        if (data.warnings && data.warnings.length) parts.push(`${data.warnings.length} with warnings`);
        const suffix = parts.length ? ` · ${parts.join(' · ')}` : '';
        importStatus.textContent = `Imported ${data.imported}/${data.seen} games${suffix}.`;

        // Switch the source filter to "pgn-import" so the user actually sees
        // what they just imported — the PGN dates can be older than recent
        // in-app games, so without this they'd vanish to the bottom.
        if (data.imported > 0) {
            const filter = document.getElementById('filter-source');
            filter.value = 'pgn-import';
        }
        await loadGames();

        // Auto-close only when truly clean (no errors AND no warnings).
        const clean = (!data.errors || !data.errors.length) && (!data.warnings || !data.warnings.length);
        if (clean) {
            setTimeout(closeImportDialog, 900);
        } else {
            importSubmit.disabled = false;
        }
    } catch (err) {
        importStatus.textContent = `Network error: ${err.message}`;
        importSubmit.disabled = false;
    }
});

// ---------------------------------------------------------------------------
// Bulk selection: floating action bar + delete + assign-to-folder
// ---------------------------------------------------------------------------

function refreshBulkBar() {
    const bar = document.getElementById('bulk-bar');
    const count = selectedIds.size;
    bar.classList.toggle('hidden', count === 0);
    document.getElementById('bulk-count').textContent =
        count === 1 ? '1 selezionata' : `${count} selezionate`;
    // Sync the "select all" checkbox state with what's currently rendered.
    const allCb = document.getElementById('bulk-select-all');
    if (allCb && allRows.length) {
        const visibleIds = allRows.map(r => r.id);
        const allChecked = visibleIds.every(id => selectedIds.has(id));
        const noneChecked = visibleIds.every(id => !selectedIds.has(id));
        allCb.checked = allChecked && visibleIds.length > 0;
        allCb.indeterminate = !allChecked && !noneChecked;
    }
}

document.getElementById('bulk-select-all').addEventListener('change', (e) => {
    const want = e.target.checked;
    for (const r of allRows) {
        if (want) selectedIds.add(r.id);
        else selectedIds.delete(r.id);
    }
    renderRows();
});

document.getElementById('btn-bulk-clear').addEventListener('click', () => {
    selectedIds.clear();
    renderRows();
});

// --- bulk analyze + analyze-all ---
// Reuses the existing POST /api/games/batch-analyze + polling endpoint.
// Empty selection → "all not-yet-analyzed" via only_missing=true; non-empty
// selection → only those game_ids. The banner up top streams progress; the
// rows themselves auto-refresh when the batch completes.
let _analyzeBannerPolling = false;
const analyzeBanner = document.getElementById('analyze-banner');

// Light inline styling for the always-visible "Analyze all" toolbar.
// Avoids touching the shared style.css that another agent is iterating on.
(() => {
    if (document.getElementById('games-toolbar-style')) return;
    const style = document.createElement('style');
    style.id = 'games-toolbar-style';
    style.textContent = `
        .games-toolbar {
            display: flex;
            align-items: center;
            gap: 0.6rem;
            padding: 0.4rem 0;
            margin-bottom: 0.4rem;
        }
        .games-toolbar #analyze-banner {
            font-size: 0.78rem;
        }
    `;
    document.head.appendChild(style);
})();

function showAnalyzeBanner(text) {
    if (!analyzeBanner) return;
    analyzeBanner.textContent = text;
    analyzeBanner.classList.remove('hidden');
}
function hideAnalyzeBanner() {
    if (!analyzeBanner) return;
    analyzeBanner.classList.add('hidden');
    analyzeBanner.textContent = '';
}

async function pollAnalyzeStatus() {
    if (_analyzeBannerPolling) return;
    _analyzeBannerPolling = true;
    try {
        while (true) {
            await new Promise(r => setTimeout(r, 2000));
            let s;
            try {
                s = await (await fetch('/api/games/batch-analyze/status')).json();
            } catch {
                continue;
            }
            if (s.status === 'running') {
                showAnalyzeBanner(`Analyzing… ${s.completed_games}/${s.total_games} games`);
            } else if (s.status === 'completed') {
                showAnalyzeBanner(`Done · ${s.completed_games}/${s.total_games} analyzed${s.failed_games ? ` · ${s.failed_games} failed` : ''}`);
                setTimeout(hideAnalyzeBanner, 4000);
                // Refresh the games table so newly-classified games update.
                if (typeof loadGames === 'function') loadGames();
                return;
            } else if (s.status === 'failed') {
                showAnalyzeBanner(`Analysis failed: ${s.error || 'unknown'}`);
                return;
            } else {
                // 'idle' or unknown — nothing running; stop polling.
                return;
            }
        }
    } finally {
        _analyzeBannerPolling = false;
    }
}

async function startAnalyzeBatch(body, kindLabel) {
    showAnalyzeBanner(`Starting ${kindLabel}…`);
    try {
        const res = await fetch('/api/games/batch-analyze', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        if (!res.ok) {
            const msg = await res.text();
            if (res.status === 409) {
                showAnalyzeBanner('A batch is already running — watching it…');
                pollAnalyzeStatus();
                return;
            }
            showAnalyzeBanner(`Failed to start: ${msg}`);
            return;
        }
        pollAnalyzeStatus();
    } catch (err) {
        showAnalyzeBanner(`Network error: ${err.message}`);
    }
}

document.getElementById('btn-bulk-analyze').addEventListener('click', () => {
    if (!selectedIds.size) return;
    const ids = Array.from(selectedIds);
    startAnalyzeBatch({ game_ids: ids, only_missing: false }, `${ids.length} selected`);
});

document.getElementById('btn-analyze-all').addEventListener('click', () => {
    startAnalyzeBatch({ only_missing: true }, 'analysis of pending games');
});

// On page load, surface any batch that's already running from a previous
// session — keeps the banner accurate across reloads.
(async () => {
    try {
        const s = await (await fetch('/api/games/batch-analyze/status')).json();
        if (s.status === 'running') pollAnalyzeStatus();
    } catch {}
})();

// --- bulk delete ---

const bulkDeleteDialog = document.getElementById('bulk-delete-dialog');

document.getElementById('btn-bulk-delete').addEventListener('click', () => {
    if (!selectedIds.size) return;
    document.getElementById('bulk-delete-count').textContent =
        `${selectedIds.size} ${selectedIds.size === 1 ? 'game' : 'games'}`;
    bulkDeleteDialog.showModal();
});
document.getElementById('bulk-delete-cancel').addEventListener('click', () => bulkDeleteDialog.close());
document.getElementById('bulk-delete-cancel-x').addEventListener('click', () => bulkDeleteDialog.close());

document.getElementById('bulk-delete-confirm').addEventListener('click', async () => {
    const confirmBtn = document.getElementById('bulk-delete-confirm');
    confirmBtn.disabled = true;
    confirmBtn.textContent = 'Deleting…';
    try {
        const ids = Array.from(selectedIds);
        const res = await fetch('/api/games/bulk-delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids }),
        });
        if (!res.ok) {
            alert('Error: ' + (await res.text()));
            return;
        }
        selectedIds.clear();
        await Promise.all([loadCollections(), loadGames()]);
        bulkDeleteDialog.close();
    } catch (err) {
        alert('Network error: ' + err.message);
    } finally {
        confirmBtn.disabled = false;
        confirmBtn.textContent = 'Delete';
    }
});

// --- bulk assign to folder ---

const bulkAssignDialog = document.getElementById('bulk-assign-dialog');

document.getElementById('btn-bulk-assign').addEventListener('click', async () => {
    if (!selectedIds.size) return;
    document.getElementById('bulk-assign-count').textContent =
        `${selectedIds.size} ${selectedIds.size === 1 ? 'game selected' : 'games selected'}`;
    await renderBulkAssignList();
    bulkAssignDialog.showModal();
});
document.getElementById('bulk-assign-close').addEventListener('click', () => bulkAssignDialog.close());

async function renderBulkAssignList() {
    const ul = document.getElementById('bulk-assign-list');
    const empty = document.getElementById('bulk-assign-empty');
    ul.innerHTML = '';
    if (!collections.length) await loadCollections();
    if (!collections.length) {
        empty.classList.remove('hidden');
        return;
    }
    empty.classList.add('hidden');
    for (const c of collections) {
        const li = document.createElement('li');
        li.className = 'assign-item';
        li.innerHTML = `
            <button type="button" class="assign-pick" data-id="${c.id}">
                <span class="assign-name">${escapeHtml(c.name)}</span>
                <span class="assign-count muted small">${c.game_count} games</span>
            </button>
        `;
        li.querySelector('.assign-pick').addEventListener('click', async () => {
            const btn = li.querySelector('.assign-pick');
            btn.disabled = true;
            try {
                const ids = Array.from(selectedIds);
                const res = await fetch(`/api/collections/${c.id}/games/bulk-add`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ game_ids: ids }),
                });
                if (!res.ok) throw new Error(await res.text());
                const data = await res.json();
                bulkAssignDialog.close();
                selectedIds.clear();
                await Promise.all([loadCollections(), loadGames()]);
                // Quick toast via the games-meta line (cheap feedback channel).
                const meta = document.getElementById('games-meta');
                const orig = meta.textContent;
                meta.textContent = `→ added ${data.added} to "${c.name}"${data.skipped_existing ? ` (${data.skipped_existing} already there)` : ''}`;
                setTimeout(() => { if (meta.textContent.startsWith('→')) meta.textContent = orig; }, 3500);
            } catch (err) {
                alert('Error: ' + err.message);
                btn.disabled = false;
            }
        });
        ul.appendChild(li);
    }
}

// ---------------------------------------------------------------------------
// .mrblunder-pack import: file → preview → confirm → POST /api/packs/import
// ---------------------------------------------------------------------------
const packDialog = document.getElementById('pack-dialog');
const packFile = document.getElementById('pack-file');
const packStatus = document.getElementById('pack-status');
const packPreview = document.getElementById('pack-preview');
const packImportConfirm = document.getElementById('pack-import-confirm');
let pendingPackBytes = null;  // ArrayBuffer kept around between preview and confirm

function resetPackDialog() {
    packFile.value = '';
    packStatus.textContent = '';
    packPreview.classList.add('hidden');
    packImportConfirm.disabled = true;
    pendingPackBytes = null;
}

function openPackDialog() {
    resetPackDialog();
    packDialog.showModal();
}

document.getElementById('btn-import-pack').addEventListener('click', openPackDialog);
document.getElementById('pack-close').addEventListener('click', () => packDialog.close());
document.getElementById('pack-cancel').addEventListener('click', () => packDialog.close());

packFile.addEventListener('change', async () => {
    const file = packFile.files && packFile.files[0];
    if (!file) {
        resetPackDialog();
        return;
    }
    packStatus.textContent = 'Reading pack…';
    packImportConfirm.disabled = true;
    try {
        const bytes = await file.arrayBuffer();
        const res = await fetch('/api/packs/preview', {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: bytes,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            packStatus.textContent = `Error: ${data.detail || res.status}`;
            return;
        }
        document.getElementById('pack-preview-title').textContent = data.title || '(untitled)';
        const authorEl = document.getElementById('pack-preview-author');
        authorEl.textContent = data.author ? `by ${data.author}` : '';
        document.getElementById('pack-preview-desc').textContent = data.description || '';
        document.getElementById('pack-preview-ngames').textContent = data.n_games;
        const created = data.created_at ? new Date(data.created_at).toLocaleDateString() : '';
        document.getElementById('pack-preview-created').textContent = created ? `· created ${created}` : '';
        const notesWrap = document.getElementById('pack-preview-notes-wrap');
        if (data.has_notes && data.notes_markdown) {
            notesWrap.classList.remove('hidden');
            document.getElementById('pack-preview-notes').textContent = data.notes_markdown;
        } else {
            notesWrap.classList.add('hidden');
        }
        packPreview.classList.remove('hidden');
        packStatus.textContent = '';
        packImportConfirm.disabled = false;
        pendingPackBytes = bytes;
    } catch (err) {
        packStatus.textContent = `Error: ${err.message}`;
    }
});

packImportConfirm.addEventListener('click', async () => {
    if (!pendingPackBytes) return;
    packImportConfirm.disabled = true;
    packStatus.textContent = 'Importing…';
    try {
        const res = await fetch('/api/packs/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: pendingPackBytes,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            packStatus.textContent = `Error: ${data.detail || res.status}`;
            packImportConfirm.disabled = false;
            return;
        }
        packStatus.textContent = `Imported ${data.imported} game(s) into "${data.collection_name}".`;
        await Promise.all([loadCollections(), loadGames()]);
        setTimeout(() => packDialog.close(), 1500);
    } catch (err) {
        packStatus.textContent = `Error: ${err.message}`;
        packImportConfirm.disabled = false;
    }
});
