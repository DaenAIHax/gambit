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
    return d.toLocaleDateString('it-IT', { year: 'numeric', month: 'short', day: '2-digit' });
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
        tbody.innerHTML = '<tr><td colspan="10" class="muted">Nessuna partita conclusa ancora.</td></tr>';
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

async function loadQualityElo() {
    const value = document.getElementById('quality-value');
    const detail = document.getElementById('quality-detail');
    try {
        const res = await fetch('/api/profile/elo-estimate?phase=all');
        if (!res.ok) throw new Error(await res.text());
        const data = await res.json();

        if (data.estimated_rating == null) {
            value.textContent = 'N/D';
            if (data.user_n_moves === 0) {
                detail.textContent = 'Nessuna mossa analizzata ancora — lancia prima batch-analyze sulle tue partite.';
            } else if (!data.all_bands || data.all_bands.length === 0) {
                detail.textContent = 'Nessuna baseline ELO caricata — lancia prima l’ingest lichess-baseline.';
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
            bracketText = ` · tra ${data.bracket_lower.rating_band} (media ${data.bracket_lower.mean_cp_loss.toFixed(0)}cp) e ${data.bracket_upper.rating_band} (media ${data.bracket_upper.mean_cp_loss.toFixed(0)}cp)`;
        } else if (data.interpolation === 'lower-bound') {
            bracketText = ' · clamp alla banda più debole';
        } else if (data.interpolation === 'upper-bound') {
            bracketText = ' · clamp alla banda più forte';
        }
        detail.textContent = `Media pesata ${meanText} su ${moves} mosse${bracketText}.`;
    } catch (err) {
        value.textContent = '—';
        detail.textContent = `Errore: ${err.message}`;
    }
}

async function loadPerformanceElo() {
    const value = document.getElementById('performance-value');
    const detail = document.getElementById('performance-detail');
    const meta = document.getElementById('chart-meta');
    try {
        const res = await fetch('/api/profile/performance-elo');
        if (!res.ok) throw new Error(await res.text());
        const data = await res.json();

        if (data.final_rating == null || !data.history.length) {
            value.textContent = 'N/D';
            detail.textContent = 'Nessuna partita con risultato e rating avversario ancora.';
            meta.textContent = '';
            renderChart([]);
            return;
        }
        value.textContent = data.final_rating.toString();
        detail.textContent = `${data.n_games} partite · ${data.n_wins}V ${data.n_draws}P ${data.n_losses}S · partito da ${data.initial_rating.toFixed(0)}`;
        const minR = Math.min(...data.history.map(p => p.rating_after));
        const maxR = Math.max(...data.history.map(p => p.rating_after));
        meta.textContent = `range ${Math.round(minR)} – ${Math.round(maxR)} · ${data.history.length} aggiornamenti`;
        renderChart(data.history);
    } catch (err) {
        value.textContent = '—';
        detail.textContent = `Errore: ${err.message}`;
    }
}

function renderChart(history) {
    const svg = document.getElementById('elo-chart');
    if (!svg) return;
    svg.innerHTML = '';
    if (!history.length) return;

    const W = 1000, H = 280, PAD_L = 40, PAD_R = 12, PAD_T = 12, PAD_B = 24;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);

    const ts = history.map(p => new Date(p.played_at).getTime());
    const rs = history.map(p => p.rating_after);
    const tMin = Math.min(...ts), tMax = Math.max(...ts);
    const rRaw = [...rs, history[0].rating_before];
    let rMin = Math.min(...rRaw), rMax = Math.max(...rRaw);
    const margin = Math.max(20, (rMax - rMin) * 0.1);
    rMin -= margin; rMax += margin;

    const xScale = t => PAD_L + (W - PAD_L - PAD_R) * (tMax === tMin ? 0.5 : (t - tMin) / (tMax - tMin));
    const yScale = r => PAD_T + (H - PAD_T - PAD_B) * (1 - (r - rMin) / (rMax - rMin));

    const ns = 'http://www.w3.org/2000/svg';

    // gridlines + y labels every 100 elo
    const yStep = 100;
    const yStart = Math.ceil(rMin / yStep) * yStep;
    for (let r = yStart; r <= rMax; r += yStep) {
        const y = yScale(r);
        const line = document.createElementNS(ns, 'line');
        line.setAttribute('x1', PAD_L); line.setAttribute('x2', W - PAD_R);
        line.setAttribute('y1', y); line.setAttribute('y2', y);
        line.setAttribute('class', 'chart-grid');
        svg.appendChild(line);
        const label = document.createElementNS(ns, 'text');
        label.setAttribute('x', PAD_L - 6); label.setAttribute('y', y + 4);
        label.setAttribute('class', 'chart-axis-label');
        label.setAttribute('text-anchor', 'end');
        label.textContent = r.toString();
        svg.appendChild(label);
    }

    // line path
    const points = history.map(p => `${xScale(new Date(p.played_at).getTime())},${yScale(p.rating_after)}`);
    const path = document.createElementNS(ns, 'polyline');
    path.setAttribute('points', points.join(' '));
    path.setAttribute('class', 'chart-line');
    svg.appendChild(path);

    // dots colored by result
    for (const p of history) {
        const c = document.createElementNS(ns, 'circle');
        c.setAttribute('cx', xScale(new Date(p.played_at).getTime()));
        c.setAttribute('cy', yScale(p.rating_after));
        c.setAttribute('r', 3);
        const cls = p.score === 1 ? 'chart-dot-win' : p.score === 0.5 ? 'chart-dot-draw' : 'chart-dot-loss';
        c.setAttribute('class', cls);
        const title = document.createElementNS(ns, 'title');
        title.textContent = `${p.played_at.slice(0, 10)}  vs ${p.opponent_type}(${p.opponent_strength})  ${p.user_color === 'w' ? '♔' : '♚'} ${p.result}  → ${Math.round(p.rating_after)}`;
        c.appendChild(title);
        svg.appendChild(c);
    }

    // x labels: first and last date
    const firstLbl = document.createElementNS(ns, 'text');
    firstLbl.setAttribute('x', PAD_L); firstLbl.setAttribute('y', H - 6);
    firstLbl.setAttribute('class', 'chart-axis-label');
    firstLbl.textContent = history[0].played_at.slice(0, 10);
    svg.appendChild(firstLbl);
    const lastLbl = document.createElementNS(ns, 'text');
    lastLbl.setAttribute('x', W - PAD_R); lastLbl.setAttribute('y', H - 6);
    lastLbl.setAttribute('class', 'chart-axis-label');
    lastLbl.setAttribute('text-anchor', 'end');
    lastLbl.textContent = history[history.length - 1].played_at.slice(0, 10);
    svg.appendChild(lastLbl);
}

async function loadOpenings() {
    const tbody = document.getElementById('opening-tbody');
    const meta = document.getElementById('opening-meta');
    try {
        const res = await fetch('/api/profile/by-opening');
        if (!res.ok) throw new Error(await res.text());
        openingsRows = await res.json();
        if (!openingsRows.length) {
            tbody.innerHTML = '<tr><td colspan="10" class="muted">Nessuna partita conclusa ancora.</td></tr>';
            meta.textContent = '';
            return;
        }
        const totalGames = openingsRows.reduce((s, r) => s + r.games_played, 0);
        const totalWins = openingsRows.reduce((s, r) => s + r.wins, 0);
        const totalLosses = openingsRows.reduce((s, r) => s + r.losses, 0);
        const totalDraws = openingsRows.reduce((s, r) => s + r.draws, 0);
        const withCpl = openingsRows.filter(r => r.mean_user_cp_loss != null).length;
        meta.textContent = `${openingsRows.length} aperture distinte · ${totalGames} partite · ${totalWins}V ${totalDraws}P ${totalLosses}S · ${withCpl}/${openingsRows.length} con cp_loss · clic sull’intestazione per ordinare`;
        sortRows();
        renderRows();
    } catch (err) {
        tbody.innerHTML = `<tr><td colspan="10" class="muted">Errore: ${err.message}</td></tr>`;
    }
}

async function refreshAll() {
    const btn = document.getElementById('btn-refresh');
    btn.disabled = true;
    btn.textContent = 'Aggiornamento…';
    try {
        await fetch('/api/profile/refresh', { method: 'POST' });
        await Promise.all([loadQualityElo(), loadPerformanceElo(), loadOpenings()]);
    } finally {
        btn.disabled = false;
        btn.textContent = 'Aggiorna dati';
    }
}

document.getElementById('btn-refresh').addEventListener('click', refreshAll);
loadQualityElo();
loadPerformanceElo();
loadOpenings();
