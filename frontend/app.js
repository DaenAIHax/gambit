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
    updateHintButton(s);
    renderEvalBar(s);
}

// Eval bar: shown only when the user toggled it on. Reads the white-POV
// eval from the latest state and paints a vertical bar (white at bottom,
// black at top), with a numeric label.
function renderEvalBar(s) {
    const bar = document.getElementById('eval-bar');
    const whiteRect = document.getElementById('eval-bar-white');
    const label = document.getElementById('eval-bar-label');
    if (!bar || bar.classList.contains('hidden')) return;

    let whitePct;     // 0 = full black, 100 = full white
    let labelText;
    if (s.current_eval_mate != null) {
        whitePct = s.current_eval_mate > 0 ? 100 : 0;
        labelText = `M${Math.abs(s.current_eval_mate)}`;
    } else if (s.current_eval_cp != null) {
        // squash with tanh-ish for visual stability; clamp at ±1000cp
        const cp = Math.max(-1000, Math.min(1000, s.current_eval_cp));
        const t = Math.tanh(cp / 400);  // -1..1
        whitePct = 50 + 50 * t;
        labelText = (cp / 100).toFixed(1);
    } else {
        whitePct = 50;
        labelText = '—';
    }
    const y = 100 - whitePct;
    whiteRect.setAttribute('y', y.toFixed(2));
    whiteRect.setAttribute('height', whitePct.toFixed(2));
    // keep label on the side opposite the dominant color, so it stays readable
    label.setAttribute('y', whitePct > 50 ? '8' : '92');
    label.setAttribute('fill', whitePct > 50 ? '#222' : '#ccc');
    label.textContent = labelText;
}

function toggleEvalBar() {
    const bar = document.getElementById('eval-bar');
    const btn = document.getElementById('btn-eval-toggle');
    const showing = !bar.classList.contains('hidden');
    if (showing) {
        bar.classList.add('hidden');
        btn.textContent = 'Show eval bar';
    } else {
        bar.classList.remove('hidden');
        btn.textContent = 'Hide eval bar';
        if (state) renderEvalBar(state);
    }
}

function resetTools() {
    document.getElementById('btn-analyze').disabled = false;
    document.getElementById('btn-review').disabled = true;
    document.getElementById('btn-eval-toggle').disabled = false;
    document.getElementById('btn-idea').disabled = false;
    document.getElementById('btn-help').disabled = false;
    document.getElementById('btn-analyze-pos').disabled = false;
    const coachOut = document.getElementById('coach-output');
    coachOut.textContent = '';
    coachOut.classList.add('hidden');
    document.getElementById('tools-status').textContent = '';
    const review = document.getElementById('review');
    review.textContent = '';
    review.classList.add('hidden');
    const hint = document.getElementById('hint');
    hint.textContent = '';
    hint.classList.add('hidden');
    const btnHint = document.getElementById('btn-hint');
    btnHint.classList.add('hidden');
    btnHint.disabled = true;
    const movesDetail = document.getElementById('moves-detail');
    movesDetail.classList.add('hidden');
    document.getElementById('moves-list').innerHTML = '';
    document.getElementById('moves-summary').textContent = '';
}

async function loadMoves(gameId) {
    try {
        const res = await fetch(`/api/games/${gameId}/moves`);
        if (!res.ok) return;
        const data = await res.json();
        if (!data.moves.length) return;
        const ol = document.getElementById('moves-list');
        ol.innerHTML = '';
        let userBlund = 0, userMist = 0, userInacc = 0, userBest = 0;
        for (const m of data.moves) {
            const li = document.createElement('li');
            if (m.by_user) li.classList.add('user-move');
            const cls = m.classification ? `cls-${m.classification}` : 'cls-unknown';
            const dot = m.side === 'w' ? '.' : '...';
            const cplText = m.centipawn_loss != null ? `−${m.centipawn_loss}` : '';
            li.innerHTML = `
                <span class="move-label ${cls}">${m.move_number}${dot} ${m.san || '?'}</span>
                <span class="cpl">${cplText}</span>
            `;
            ol.appendChild(li);
            if (m.by_user) {
                if (m.classification === 'blunder') userBlund++;
                else if (m.classification === 'mistake') userMist++;
                else if (m.classification === 'inaccuracy') userInacc++;
                else if (m.classification === 'best') userBest++;
            }
        }
        const summary = document.getElementById('moves-summary');
        summary.textContent = `· you: ${userBest} best · ${userInacc} inaccuracy · ${userMist} mistake · ${userBlund} blunder`;
        document.getElementById('moves-detail').classList.remove('hidden');
    } catch (err) {
        // fail silently — overlay is bonus, not load-bearing
    }
}

function updateHintButton(s) {
    const btn = document.getElementById('btn-hint');
    if (s.coach_hint_available) {
        btn.classList.remove('hidden');
        btn.disabled = false;
        const cp = s.last_user_cp_loss;
        btn.textContent = cp != null ? `Show hint (lost ~${cp}cp)` : 'Show hint';
    } else {
        btn.classList.add('hidden');
        btn.disabled = true;
    }
}

async function newGame(userColor /* 'w' | 'b' */) {
    setBusy(true);
    const coachMode = 'silent';  // dropdown removed; on-demand coach buttons replace mode-based hints
    const fullStrength = document.getElementById('strength-full').checked;
    const strength = fullStrength
        ? null
        : parseInt(document.getElementById('strength-slider').value, 10);
    try {
        const res = await fetch('/api/games', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                user_color: userColor,
                coach_mode: coachMode,
                opponent_strength: strength,
            }),
        });
        if (!res.ok) throw new Error(await res.text());
        const s = await res.json();
        if (cg) cg.destroy();
        cg = Chessground(document.getElementById('board'), buildConfig(s, { onMove, lastMove: lastMoveSquares(s) }));
        state = s;
        renderStatus(s);
        resetTools();
        updateHintButton(s);
        renderEvalBar(s);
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
            if (state) loadMoves(state.id);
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

async function showHint() {
    if (!state) return;
    const gameId = state.id;
    const btn = document.getElementById('btn-hint');
    const status = document.getElementById('tools-status');
    btn.disabled = true;
    status.textContent = 'Asking the coach…';
    try {
        const res = await fetch(`/api/games/${gameId}/coach/hint`, { method: 'POST' });
        if (!res.ok) {
            status.textContent = 'Hint failed: ' + await res.text();
            btn.disabled = false;
            return;
        }
        const data = await res.json();
        status.textContent = `Hint (${data.model})`;
        const box = document.getElementById('hint');
        box.textContent = `${data.san_played} (~${data.cp_loss}cp loss):\n\n${data.hint}`;
        box.classList.remove('hidden');
    } catch (err) {
        status.textContent = 'Hint network error: ' + err.message;
        btn.disabled = false;
    }
}

// strength slider + full-strength toggle, persisted in localStorage
const strengthSlider = document.getElementById('strength-slider');
const strengthValue = document.getElementById('strength-value');
const strengthFull = document.getElementById('strength-full');
const strengthRow = strengthSlider.closest('.strength-row');

function refreshStrengthUI() {
    strengthValue.textContent = strengthFull.checked ? '∞' : strengthSlider.value;
    strengthRow.classList.toggle('disabled', strengthFull.checked);
    strengthSlider.disabled = strengthFull.checked;
}

const savedStrength = localStorage.getItem('gambit.strength');
if (savedStrength) strengthSlider.value = savedStrength;
const savedFull = localStorage.getItem('gambit.strength_full') === '1';
strengthFull.checked = savedFull;
refreshStrengthUI();

strengthSlider.addEventListener('input', () => {
    localStorage.setItem('gambit.strength', strengthSlider.value);
    refreshStrengthUI();
});
strengthFull.addEventListener('change', () => {
    localStorage.setItem('gambit.strength_full', strengthFull.checked ? '1' : '0');
    refreshStrengthUI();
});

document.getElementById('new-white').addEventListener('click', () => newGame('w'));
document.getElementById('new-black').addEventListener('click', () => newGame('b'));
document.getElementById('btn-analyze').addEventListener('click', startAnalysis);
document.getElementById('btn-review').addEventListener('click', getReview);
document.getElementById('btn-hint').addEventListener('click', showHint);
document.getElementById('btn-eval-toggle').addEventListener('click', toggleEvalBar);
document.getElementById('btn-idea').addEventListener('click', () => askCoach('idea', 'btn-idea', 'Suggerimento'));
document.getElementById('btn-help').addEventListener('click', () => askCoach('help', 'btn-help', 'Aiuto'));
document.getElementById('btn-analyze-pos').addEventListener('click', () => askCoach('analyze-position', 'btn-analyze-pos', 'Analyze position'));

// Generic on-demand coach call. `kind` is the route segment after `/coach/`.
async function askCoach(kind, btnId, label) {
    if (!state) return;
    const gameId = state.id;
    const btn = document.getElementById(btnId);
    const status = document.getElementById('tools-status');
    const out = document.getElementById('coach-output');
    btn.disabled = true;
    status.textContent = `${label}: thinking…`;
    try {
        const res = await fetch(`/api/games/${gameId}/coach/${kind}`, { method: 'POST' });
        if (!res.ok) {
            status.textContent = `${label} failed: ${await res.text()}`;
            return;
        }
        const data = await res.json();
        status.textContent = `${label} (${data.model}, eval ${data.eval_text} @ d${data.depth})`;
        out.textContent = `${label.toUpperCase()} — ${data.side_to_move} to move (eval ${data.eval_text})\n\n${data.text}`;
        out.classList.remove('hidden');
    } catch (err) {
        status.textContent = `${label} network error: ${err.message}`;
    } finally {
        btn.disabled = false;
    }
}
