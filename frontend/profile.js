function fmtPct(wins, total) {
    if (!total) return '—';
    return `${Math.round((wins / total) * 100)}%`;
}

function fmtNum(v, digits = 1) {
    if (v == null) return '—';
    return v.toFixed(digits);
}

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
        const rows = await res.json();
        if (!rows.length) {
            tbody.innerHTML = '<tr><td colspan="9" class="muted">No finished games yet.</td></tr>';
            meta.textContent = '';
            return;
        }
        const totalGames = rows.reduce((s, r) => s + r.games_played, 0);
        const totalWins = rows.reduce((s, r) => s + r.wins, 0);
        const totalLosses = rows.reduce((s, r) => s + r.losses, 0);
        const totalDraws = rows.reduce((s, r) => s + r.draws, 0);
        const withCpl = rows.filter(r => r.mean_user_cp_loss != null).length;
        meta.textContent = `${rows.length} unique openings · ${totalGames} games · ${totalWins}W ${totalDraws}D ${totalLosses}L · ${withCpl}/${rows.length} have cp_loss`;

        tbody.innerHTML = '';
        for (const r of rows) {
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
            `;
            tbody.appendChild(tr);
        }
    } catch (err) {
        tbody.innerHTML = `<tr><td colspan="9" class="muted">Error: ${err.message}</td></tr>`;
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
