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
let currentSort = { key: 'played_at', dir: 'desc' };
const SORT_DIRS = { asc: 1, desc: -1 };

function getSortValue(row, key) {
    switch (key) {
        case 'played_at':
            return row.played_at ? new Date(row.played_at).getTime() : 0;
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
        tbody.innerHTML = '<tr><td colspan="9" class="muted">No games match.</td></tr>';
        return;
    }
    for (const r of allRows) {
        const tr = document.createElement('tr');
        const cpl = r.mean_user_cp_loss != null
            ? fmtNum(r.mean_user_cp_loss, 1, ' cp')
            : (r.n_user_moves_with_cpl > 0 ? fmtNum(r.mean_user_cp_loss, 1, ' cp') : '—');
        tr.innerHTML = `
            <td class="num date">${fmtDate(r.played_at)}</td>
            <td>${r.user_color === 'w' ? '♔ White' : '♚ Black'}</td>
            <td>${r.opponent_type || '—'}</td>
            <td class="num">${r.opponent_strength ?? '—'}</td>
            <td class="num">${fmtResult(r.result, r.user_color)}</td>
            <td>${r.eco_code || '—'}</td>
            <td title="${r.opening_name || ''}">${r.opening_name || '—'}</td>
            <td class="num">${r.time_control || '—'}</td>
            <td class="num">${cpl}</td>
        `;
        tr.addEventListener('click', () => {
            window.location.href = `/games/${r.id}`;
        });
        tbody.appendChild(tr);
    }
    updateSortIndicators();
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

async function loadGames() {
    const meta = document.getElementById('games-meta');
    const tbody = document.getElementById('games-tbody');
    const source = document.getElementById('filter-source').value;
    try {
        const params = new URLSearchParams({ limit: '500' });
        if (source) params.set('source', source);
        const res = await fetch(`/api/games?${params.toString()}`);
        if (!res.ok) throw new Error(await res.text());
        allRows = await res.json();
        const withCpl = allRows.filter(r => r.mean_user_cp_loss != null).length;
        meta.textContent = `${allRows.length} games · ${withCpl} analyzed · click headers to sort`;
        sortRows();
        renderRows();
    } catch (err) {
        tbody.innerHTML = `<tr><td colspan="9" class="muted">Error: ${err.message}</td></tr>`;
    }
}

document.getElementById('filter-source').addEventListener('change', loadGames);
loadGames();
