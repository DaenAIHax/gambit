import { Chessground } from 'https://esm.sh/chessground@9.0.4';

let cg = null;
let state = null; // last GameStateResponse from server

const PROMO_PIECES = ['q', 'r', 'b', 'n'];

function colorWord(c) { return c === 'w' ? 'white' : 'black'; }

function destsFromUci(legal) {
    const dests = new Map();
    for (const u of legal) {
        const from = u.slice(0, 2);
        const to = u.slice(2, 4);
        if (!dests.has(from)) dests.set(from, []);
        const arr = dests.get(from);
        if (!arr.includes(to)) arr.push(to);
    }
    return dests;
}

function turnFromFen(fen) {
    return fen.split(' ')[1] === 'w' ? 'white' : 'black';
}

function buildConfig(s, opts = {}) {
    const userColor = colorWord(s.user_color);
    const turn = turnFromFen(s.fen);
    const dests = s.user_to_move ? destsFromUci(s.legal_moves_uci) : new Map();
    return {
        fen: s.fen,
        orientation: userColor,
        turnColor: turn,
        movable: {
            color: userColor,
            free: false,
            dests,
            events: { after: opts.onMove },
            showDests: true,
        },
        draggable: { showGhost: true },
        animation: { enabled: true, duration: 200 },
        ...(opts.lastMove ? { lastMove: opts.lastMove } : {}),
    };
}

function lastMoveSquares(s) {
    const m = s.last_engine_move || s.last_user_move;
    if (!m) return undefined;
    return [m.slice(0, 2), m.slice(2, 4)];
}

function setBusy(busy) {
    document.getElementById('new-white').disabled = busy;
    document.getElementById('new-black').disabled = busy;
}

function renderStatus(s) {
    const el = document.getElementById('status');
    if (s.is_game_over) {
        el.textContent = `Game over · ${s.result} (${s.termination})`;
        el.className = 'status over';
    } else {
        const sideName = turnFromFen(s.fen) === 'white' ? 'White' : 'Black';
        const who = s.user_to_move ? 'Your turn' : 'Engine thinking…';
        el.textContent = `${sideName} to move · ${who}`;
        el.className = 'status active';
    }
    document.getElementById('pgn').textContent = s.pgn || '';
}

function applyState(s) {
    state = s;
    cg.set(buildConfig(s, { onMove, lastMove: lastMoveSquares(s) }));
    renderStatus(s);
}

function resetTools() {
    document.getElementById('btn-analyze').disabled = false;
    document.getElementById('btn-review').disabled = true;
    document.getElementById('tools-status').textContent = '';
    const review = document.getElementById('review');
    review.textContent = '';
    review.classList.add('hidden');
}

async function newGame(userColor /* 'w' | 'b' */) {
    setBusy(true);
    try {
        const res = await fetch('/api/games', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ user_color: userColor }),
        });
        if (!res.ok) throw new Error(await res.text());
        const s = await res.json();
        if (cg) cg.destroy();
        cg = Chessground(document.getElementById('board'), buildConfig(s, { onMove, lastMove: lastMoveSquares(s) }));
        state = s;
        renderStatus(s);
        resetTools();
    } catch (err) {
        alert('Failed to start game: ' + err.message);
    } finally {
        setBusy(false);
    }
}

async function onMove(orig, dest) {
    if (!state) return;
    let promo = '';
    // detect promotion: pawn moving to last rank
    const looksLikePromo =
        state.legal_moves_uci.includes(orig + dest + 'q') &&
        !state.legal_moves_uci.includes(orig + dest);
    if (looksLikePromo) {
        const choice = (prompt('Promote to (q/r/b/n)?', 'q') || 'q').toLowerCase();
        promo = PROMO_PIECES.includes(choice) ? choice : 'q';
    }
    const uci = orig + dest + promo;

    // freeze board until server replies
    cg.set({ movable: { dests: new Map() }, turnColor: undefined });
    document.getElementById('status').textContent = 'Engine thinking…';

    try {
        const res = await fetch(`/api/games/${state.id}/move`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ uci }),
        });
        if (!res.ok) {
            const body = await res.text();
            alert('Server rejected move: ' + body);
            cg.set(buildConfig(state, { onMove, lastMove: lastMoveSquares(state) }));
            return;
        }
        const s = await res.json();
        applyState(s);
    } catch (err) {
        alert('Network error: ' + err.message);
        cg.set(buildConfig(state, { onMove, lastMove: lastMoveSquares(state) }));
    }
}

async function startAnalysis() {
    if (!state) return;
    const gameId = state.id;
    const btn = document.getElementById('btn-analyze');
    const status = document.getElementById('tools-status');
    btn.disabled = true;
    status.textContent = 'Starting analysis…';

    const res = await fetch(`/api/games/${gameId}/analyze`, { method: 'POST' });
    if (!res.ok) {
        status.textContent = 'Analyze failed: ' + await res.text();
        btn.disabled = false;
        return;
    }
    pollAnalysisStatus(gameId);
}

async function pollAnalysisStatus(gameId) {
    if (!state || state.id !== gameId) return; // user moved on
    const status = document.getElementById('tools-status');
    try {
        const res = await fetch(`/api/games/${gameId}/analyze/status`);
        const data = await res.json();
        if (data.status === 'running' || data.status === 'pending') {
            status.textContent = `Analyzing… ${data.analyzed_positions}/${data.total_positions} positions`;
            setTimeout(() => pollAnalysisStatus(gameId), 2000);
        } else if (data.status === 'completed') {
            status.textContent = `Analyzed ${data.total_positions} positions ✓`;
            document.getElementById('btn-review').disabled = false;
            document.getElementById('btn-analyze').disabled = false;
        } else if (data.status === 'failed') {
            status.textContent = 'Analyze failed: ' + (data.error || 'unknown error');
            document.getElementById('btn-analyze').disabled = false;
        } else {
            status.textContent = `Analyze status: ${data.status}`;
            document.getElementById('btn-analyze').disabled = false;
        }
    } catch (err) {
        status.textContent = 'Polling error: ' + err.message;
        document.getElementById('btn-analyze').disabled = false;
    }
}

async function getReview() {
    if (!state) return;
    const gameId = state.id;
    const btn = document.getElementById('btn-review');
    const status = document.getElementById('tools-status');
    btn.disabled = true;
    status.textContent = 'Generating review…';

    let res = await fetch(`/api/games/${gameId}/review`);
    if (res.status === 404) {
        res = await fetch(`/api/games/${gameId}/review`, { method: 'POST' });
    }
    if (!res.ok) {
        status.textContent = 'Review failed: ' + await res.text();
        btn.disabled = false;
        return;
    }
    const data = await res.json();
    status.textContent = `Review ready (${data.model})`;
    const box = document.getElementById('review');
    box.textContent = data.review;
    box.classList.remove('hidden');
    btn.disabled = false;
}

document.getElementById('new-white').addEventListener('click', () => newGame('w'));
document.getElementById('new-black').addEventListener('click', () => newGame('b'));
document.getElementById('btn-analyze').addEventListener('click', startAnalysis);
document.getElementById('btn-review').addEventListener('click', getReview);
