function fmtPct(wins, total) {
    if (!total) return '—';
    return `${Math.round((wins / total) * 100)}%`;
}

function fmtNum(v, digits = 1) {
    if (v == null) return '—';
    return v.toFixed(digits);
}

function fmtDate(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: '2-digit' });
}

let openingsRows = [];
let currentSort = { key: 'games_played', dir: 'desc' };

const SORT_DIRS = { asc: 1, desc: -1 };

function getSortValue(row, key) {
    switch (key) {
        case 'win_pct':
            return row.games_played ? row.wins / row.games_played : -1;
        case 'mean_user_cp_loss':
            return row.mean_user_cp_loss == null ? Number.POSITIVE_INFINITY : row.mean_user_cp_loss;
        case 'last_played_at':
        case 'first_played_at':
            return row[key] ? new Date(row[key]).getTime() : 0;
        case 'opening_name':
        case 'eco_code':
        case 'user_color':
            return (row[key] || '').toString().toLowerCase();
        default:
            return row[key] != null ? row[key] : -1;
    }
}

function sortRows() {
    const { key, dir } = currentSort;
    const factor = SORT_DIRS[dir];
    openingsRows.sort((a, b) => {
        const va = getSortValue(a, key);
        const vb = getSortValue(b, key);
        if (typeof va === 'string') return factor * va.localeCompare(vb);
        if (va < vb) return -1 * factor;
        if (va > vb) return 1 * factor;
        return 0;
    });
}

function renderRows() {
    const tbody = document.getElementById('opening-tbody');
    tbody.innerHTML = '';
    if (!openingsRows.length) {
        tbody.innerHTML = '<tr><td colspan="10" class="muted">No finished games yet.</td></tr>';
        return;
    }
    for (const r of openingsRows) {
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td>${r.eco_code || '—'}</td>
            <td title="${r.opening_name || ''}">${r.opening_name || '—'}</td>
            <td>${r.user_color === 'w' ? '♔' : '♚'}</td>
            <td class="num">${r.games_played}</td>
            <td class="num win">${r.wins}</td>
            <td class="num">${r.draws}</td>
            <td class="num loss">${r.losses}</td>
            <td class="num">${fmtPct(r.wins, r.games_played)}</td>
            <td class="num">${fmtNum(r.mean_user_cp_loss, 1)}${r.mean_user_cp_loss != null ? ' cp' : ''}</td>
            <td class="num date">${fmtDate(r.last_played_at)}</td>
        `;
        tbody.appendChild(tr);
    }
    updateSortIndicators();
}

function updateSortIndicators() {
    document.querySelectorAll('#opening-table thead th[data-sort]').forEach(th => {
        const key = th.dataset.sort;
        th.classList.remove('sort-asc', 'sort-desc');
        if (key === currentSort.key) {
            th.classList.add(currentSort.dir === 'asc' ? 'sort-asc' : 'sort-desc');
        }
    });
}

document.querySelectorAll('#opening-table thead th[data-sort]').forEach(th => {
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

async function loadElo() {
    const card = document.getElementById('elo-card');
    const value = document.getElementById('elo-value');
    const detail = document.getElementById('elo-detail');
    try {
        const res = await fetch('/api/profile/elo-estimate?phase=all');
        if (!res.ok) throw new Error(await res.text());
        const data = await res.json();

        if (data.estimated_rating == null) {
            value.textContent = 'N/A';
            if (data.user_n_moves === 0) {
                detail.textContent = 'No analyzed user moves yet — run batch-analyze on your games first.';
            } else if (!data.all_bands || data.all_bands.length === 0) {
                detail.textContent = 'No ELO baselines loaded — run lichess-baseline ingest first.';
            } else {
                detail.textContent = data.interpolation;
            }
            return;
        }

        value.textContent = `~${data.estimated_rating}`;
        const moves = data.user_n_moves;
        const meanText = data.user_mean_cp_loss != null ? `${data.user_mean_cp_loss.toFixed(1)} cp` : '—';
        let bracketText = '';
        if (data.bracket_lower && data.bracket_upper) {
            bracketText = ` · between ${data.bracket_lower.rating_band} (mean ${data.bracket_lower.mean_cp_loss.toFixed(0)}cp) and ${data.bracket_upper.rating_band} (mean ${data.bracket_upper.mean_cp_loss.toFixed(0)}cp)`;
        } else if (data.interpolation === 'lower-bound') {
            bracketText = ' · clamped to weakest band';
        } else if (data.interpolation === 'upper-bound') {
            bracketText = ' · clamped to strongest band';
        }
        detail.textContent = `Average ${meanText} across ${moves} moves${bracketText}.`;
    } catch (err) {
        value.textContent = '—';
        detail.textContent = `Error: ${err.message}`;
    }
}

async function loadOpenings() {
    const tbody = document.getElementById('opening-tbody');
    const meta = document.getElementById('opening-meta');
    try {
        const res = await fetch('/api/profile/by-opening');
        if (!res.ok) throw new Error(await res.text());
        openingsRows = await res.json();
        if (!openingsRows.length) {
            tbody.innerHTML = '<tr><td colspan="10" class="muted">No finished games yet.</td></tr>';
            meta.textContent = '';
            return;
        }
        const totalGames = openingsRows.reduce((s, r) => s + r.games_played, 0);
        const totalWins = openingsRows.reduce((s, r) => s + r.wins, 0);
        const totalLosses = openingsRows.reduce((s, r) => s + r.losses, 0);
        const totalDraws = openingsRows.reduce((s, r) => s + r.draws, 0);
        const withCpl = openingsRows.filter(r => r.mean_user_cp_loss != null).length;
        meta.textContent = `${openingsRows.length} unique openings · ${totalGames} games · ${totalWins}W ${totalDraws}D ${totalLosses}L · ${withCpl}/${openingsRows.length} have cp_loss · click headers to sort`;
        sortRows();
        renderRows();
    } catch (err) {
        tbody.innerHTML = `<tr><td colspan="10" class="muted">Error: ${err.message}</td></tr>`;
    }
}

async function refreshAll() {
    const btn = document.getElementById('btn-refresh');
    btn.disabled = true;
    btn.textContent = 'Refreshing…';
    try {
        await fetch('/api/profile/refresh', { method: 'POST' });
        await Promise.all([loadElo(), loadOpenings()]);
    } finally {
        btn.disabled = false;
        btn.textContent = 'Refresh aggregates';
    }
}

document.getElementById('btn-refresh').addEventListener('click', refreshAll);
loadElo();
loadOpenings();
