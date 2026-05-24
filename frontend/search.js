import { Chessground } from 'https://esm.sh/chessground@9.0.4';
import { Chess } from 'https://esm.sh/chess.js@1.0.0';

const STARTING_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

let chess = new Chess();
let cg = null;
let orientation = 'white';

function renderBoard() {
    const target = document.getElementById('board');
    if (!cg) {
        cg = Chessground(target, {
            fen: chess.fen(),
            orientation,
            viewOnly: true,
            coordinates: true,
        });
    } else {
        cg.set({ fen: chess.fen(), orientation });
    }
    document.getElementById('fen-line').textContent = chess.fen();
}

function setFenFromPrompt() {
    const fen = prompt('Paste FEN', chess.fen());
    if (!fen) return;
    try {
        chess.load(fen.trim());
    } catch (err) {
        alert('Invalid FEN: ' + err.message);
        return;
    }
    renderBoard();
}

function resetToStarting() {
    chess.load(STARTING_FEN);
    renderBoard();
}

function flip() {
    orientation = orientation === 'white' ? 'black' : 'white';
    renderBoard();
}

function fmtDate(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toISOString().slice(0, 10);
}

function userResultClass(userColor, result) {
    if (!result) return '';
    if (result === '1/2') return 'draw';
    if (result === '1-0' && userColor === 'w') return 'win';
    if (result === '0-1' && userColor === 'b') return 'win';
    return 'loss';
}

function fmtResultCell(userColor, result) {
    if (!result) return '<span class="muted">—</span>';
    const cls = userResultClass(userColor, result);
    const label = result === '1/2' ? '½–½' : result;
    return `<span class="res-result ${cls}">${label}</span>`;
}

function fmtOpponent(typ, strength) {
    if (!typ) return '—';
    if (strength) return `${typ} · ${strength}`;
    return typ;
}

function renderResults(payload) {
    const meta = document.getElementById('results-meta');
    const wrap = document.getElementById('results-wrap');

    if (payload.total === 0) {
        meta.textContent = '';
        wrap.innerHTML = '<div class="res-empty">No games contain this position.</div>';
        return;
    }

    const truncNote = payload.truncated
        ? ` <span class="muted">(showing first ${payload.results.length})</span>`
        : '';
    const noun = payload.total === 1 ? 'match' : 'matches';
    meta.innerHTML = `<strong>${payload.total}</strong> ${noun}${truncNote}`;

    const rows = payload.results.map(r => {
        const colorClass = r.user_color === 'w' ? 'res-color-w' : 'res-color-b';
        const colorGlyph = r.user_color === 'w' ? '♔' : '♚';
        const ecoLabel = r.eco_code
            ? `<span title="${(r.opening_name || '').replace(/"/g, '&quot;')}">${r.eco_code}</span>`
            : '<span class="muted">—</span>';
        const moveLabel = r.position.move_san
            ? `${r.position.move_number}${r.position.side_to_move === 'w' ? '...' : '.'} ${r.position.move_san}`
            : `<span class="muted">start</span>`;
        return `<tr>
            <td>${fmtDate(r.played_at)}</td>
            <td class="${colorClass}" title="${r.user_color === 'w' ? 'white' : 'black'}">${colorGlyph}</td>
            <td>${fmtOpponent(r.opponent_type, r.opponent_strength)}</td>
            <td>${ecoLabel}</td>
            <td>${fmtResultCell(r.user_color, r.result)}</td>
            <td>${r.kind === 'study' ? '<span class="muted">study</span>' : ''}</td>
            <td>${moveLabel}</td>
            <td><a class="game-link" href="/games/${r.game_id}">open →</a></td>
        </tr>`;
    }).join('');

    wrap.innerHTML = `
        <table class="results-table">
            <thead>
                <tr>
                    <th>Date</th><th>Me</th><th>Opponent</th><th>ECO</th>
                    <th>Result</th><th></th><th>At move</th><th></th>
                </tr>
            </thead>
            <tbody>${rows}</tbody>
        </table>
    `;
}

function collectFilters() {
    const val = (id) => {
        const el = document.getElementById(id);
        const v = el && el.value ? el.value.trim() : '';
        return v ? v : null;
    };
    const dateOr = (id, suffix) => {
        const v = val(id);
        return v ? `${v}T${suffix}` : null;
    };
    return {
        kind: val('f-kind'),
        user_color: val('f-color'),
        result: val('f-result'),
        eco_prefix: val('f-eco'),
        date_from: dateOr('f-from', '00:00:00'),
        date_to: dateOr('f-to', '23:59:59'),
    };
}

async function doSearch() {
    const btn = document.getElementById('btn-search');
    btn.disabled = true;
    const prevLabel = btn.textContent;
    btn.textContent = 'Searching…';
    try {
        const resp = await fetch('/api/search/positions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                fen: chess.fen(),
                filters: collectFilters(),
                limit: 200,
            }),
        });
        if (!resp.ok) {
            const txt = await resp.text();
            throw new Error(`HTTP ${resp.status}: ${txt}`);
        }
        const payload = await resp.json();
        renderResults(payload);
    } catch (err) {
        document.getElementById('results-wrap').innerHTML =
            `<div class="res-empty">Search failed: ${String(err.message || err)}</div>`;
        document.getElementById('results-meta').textContent = '';
    } finally {
        btn.disabled = false;
        btn.textContent = prevLabel;
    }
}

// Bootstrap
const params = new URL(window.location.href).searchParams;
const initialFen = params.get('fen');
if (initialFen) {
    try { chess.load(initialFen); } catch (_) { chess.load(STARTING_FEN); }
} else {
    chess.load(STARTING_FEN);
}

renderBoard();

document.getElementById('btn-from-fen').addEventListener('click', setFenFromPrompt);
document.getElementById('btn-start-pos').addEventListener('click', resetToStarting);
document.getElementById('btn-flip').addEventListener('click', flip);
document.getElementById('btn-search').addEventListener('click', doSearch);

// Run an initial search when arriving with ?fen= so the deep-link is useful.
if (initialFen) {
    doSearch();
}
