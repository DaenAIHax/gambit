import { Chessground } from 'https://esm.sh/chessground@9.0.4';

let cg = null;
let state = null; // last GameStateResponse from server
let coachAvailable = true; // overwritten by /api/coach/status on init
let coachUnavailableReason = '';

// IDs of buttons that hit the LLM. When the coach isn't really wired
// (MockLLMClient fallback), these stay disabled with an explanatory tooltip.
// Only `Analyze position` is LLM-driven in-game now; `Show hint` runs on
// Stockfish, and the post-game `Get coach review` lives on /games/{id}.
const COACH_BTN_IDS = ['btn-analyze-pos'];

function applyCoachAvailability() {
    const banner = document.getElementById('coach-status-banner');
    if (banner) banner.classList.toggle('hidden', coachAvailable);
    for (const id of COACH_BTN_IDS) {
        const btn = document.getElementById(id);
        if (!btn) continue;
        if (!coachAvailable) {
            btn.disabled = true;
            btn.title = coachUnavailableReason || 'Coach LLM non configurato';
        } else {
            // Restore the original informative title (or strip the warning).
            btn.title = btn.dataset.origTitle || '';
        }
    }
}

async function fetchCoachStatus() {
    try {
        const res = await fetch('/api/coach/status');
        if (!res.ok) return;
        const data = await res.json();
        coachAvailable = !!data.available;
        coachUnavailableReason = data.reason || '';
    } catch (_err) {
        // Network blip — assume available so we don't false-positive.
        coachAvailable = true;
    } finally {
        applyCoachAvailability();
    }
}

const PROMO_PIECES = ['q', 'r', 'b', 'n'];

// Pre-game board: shown before any game is started so the user sees
// pieces in the initial position immediately. Dragging a white piece
// triggers a `newGame('w')` with whatever settings are currently set
// in the sidebar, then replays the user's move as the first move.
const INITIAL_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const INITIAL_WHITE_LEGAL = [
    'a2a3', 'a2a4', 'b2b3', 'b2b4', 'c2c3', 'c2c4', 'd2d3', 'd2d4',
    'e2e3', 'e2e4', 'f2f3', 'f2f4', 'g2g3', 'g2g4', 'h2h3', 'h2h4',
    'b1a3', 'b1c3', 'g1f3', 'g1h3',
];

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

// Drawable brushes — overrides chessground's lichess-green defaults with a
// brighter blue/red palette for hint annotations:
//   hintOrigin → solid blue ring on the square that holds the piece
//   hintDest   → solid red ring on the empty target square
//   hintArrow  → blue straight arrow between them
// The standard built-ins (green / red / blue / yellow / pale*) are kept so
// the user can still draw their own annotations with right-click as usual.
const BOARD_BRUSHES = {
    green:     { key: 'green',     color: '#15781B', opacity: 0.4,  lineWidth: 10 },
    red:       { key: 'red',       color: '#882020', opacity: 0.8,  lineWidth: 10 },
    blue:      { key: 'blue',      color: '#003088', opacity: 0.4,  lineWidth: 10 },
    yellow:    { key: 'yellow',    color: '#e68f00', opacity: 0.7,  lineWidth: 10 },
    paleBlue:  { key: 'paleBlue',  color: '#003088', opacity: 0.4,  lineWidth: 15 },
    paleGreen: { key: 'paleGreen', color: '#15781B', opacity: 0.15, lineWidth: 15 },
    paleRed:   { key: 'paleRed',   color: '#882020', opacity: 0.15, lineWidth: 15 },
    paleGrey:  { key: 'paleGrey',  color: '#4a4a4a', opacity: 0.35, lineWidth: 15 },
    purple:    { key: 'purple',    color: '#68217a', opacity: 0.65, lineWidth: 10 },
    hintOrigin:{ key: 'hintOrigin',color: '#4a90e2', opacity: 1.0,  lineWidth: 14 },
    hintDest:  { key: 'hintDest',  color: '#e25555', opacity: 1.0,  lineWidth: 14 },
    hintArrow: { key: 'hintArrow', color: '#4a90e2', opacity: 0.85, lineWidth: 14 },
};

// Auto-recolor user-drawn shapes (right-click) so they don't keep the
// lichess-green default the user finds distracting:
//   - circle on your own piece → blue (hintOrigin)
//   - circle on empty / opponent square → red (hintDest)
//   - arrow → blue (hintArrow)
// Only the default "green" brush gets rewritten — ctrl/shift/alt
// modifiers (which already pick blue/red/yellow) are left alone, so
// the user can still force-pick a color via modifier keys.
// A filled red square highlight (not a ring) for empty / opponent squares —
// rendered via chessground's `customSvg` slot. The SVG is inserted inside a
// 1×1-square `<svg viewBox="0 0 100 100">`, so a `<rect>` covering 0..100
// in both axes paints the whole cell.
function squareFillShape(orig, color, opacity) {
    return {
        orig,
        customSvg: {
            html: `<rect x="0" y="0" width="100" height="100" fill="${color}" opacity="${opacity}" />`,
            center: 'orig',
        },
    };
}

function autoColorShape(shape, pieces, orientation) {
    if (shape.brush !== 'green' && shape.brush !== 'paleGreen') return shape;
    if (shape.dest) {
        return { ...shape, brush: 'hintArrow' };
    }
    const piece = pieces.get(shape.orig);
    if (piece && piece.color === orientation) {
        // Own piece: keep the blue ring around it — the ring reads as
        // "this piece" without obscuring the icon.
        return { ...shape, brush: 'hintOrigin' };
    }
    // Empty or opponent square: flat red fill so it doesn't look like
    // just-another-circle. Drops the brush so chessground only renders
    // the customSvg layer (full-cell rectangle).
    return squareFillShape(shape.orig, '#e25555', 0.4);
}

const HINT_BRUSHES = new Set(['hintOrigin', 'hintDest', 'hintArrow']);

function isMyShape(s) {
    return !!s.customSvg || (s.brush && HINT_BRUSHES.has(s.brush));
}

function shapeKey(s) {
    return `${s.orig}|${s.dest || ''}`;
}

let _recoloringShapes = false;

function makeDrawable() {
    return {
        enabled: true,
        brushes: BOARD_BRUSHES,
        // Chessground's built-in toggle only removes a shape on second
        // right-click if the new green shape matches an existing one
        // exactly (orig+brush). Because we rewrite green → hintOrigin /
        // hintDest / customSvg, the match breaks and shapes pile up
        // instead of toggling off. Detect the toggle ourselves: a fresh
        // green shape whose orig|dest key already has one of OUR shapes
        // means the user is asking to clear it — drop both.
        onChange: (shapes) => {
            if (_recoloringShapes || !cg) return;
            const greenIndices = [];
            const myShapesByKey = new Map();
            for (let i = 0; i < shapes.length; i++) {
                const s = shapes[i];
                if (s.brush === 'green' || s.brush === 'paleGreen') {
                    greenIndices.push(i);
                } else if (isMyShape(s)) {
                    myShapesByKey.set(shapeKey(s), i);
                }
            }
            if (!greenIndices.length) return;

            const toRemove = new Set();
            for (const gi of greenIndices) {
                const existing = myShapesByKey.get(shapeKey(shapes[gi]));
                if (existing !== undefined) {
                    toRemove.add(gi);
                    toRemove.add(existing);
                }
            }

            const pieces = cg.state.pieces;
            const orientation = cg.state.orientation;
            const result = [];
            for (let i = 0; i < shapes.length; i++) {
                if (toRemove.has(i)) continue;
                const s = shapes[i];
                if (s.brush === 'green' || s.brush === 'paleGreen') {
                    result.push(autoColorShape(s, pieces, orientation));
                } else {
                    result.push(s);
                }
            }

            _recoloringShapes = true;
            try {
                if (typeof cg.setShapes === 'function') cg.setShapes(result);
                else cg.set({ drawable: { shapes: result } });
            } finally {
                _recoloringShapes = false;
            }
        },
    };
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
        drawable: makeDrawable(),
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
    const pgnDetail = document.getElementById('pgn-detail');
    if (s.is_game_over) {
        el.textContent = `Game over · ${s.result} (${s.termination})`;
        el.className = 'status over';
        document.getElementById('pgn').textContent = s.pgn || '';
        pgnDetail.classList.remove('hidden');
        document.getElementById('btn-analyze').disabled = false;
    } else {
        const sideName = turnFromFen(s.fen) === 'white' ? 'White' : 'Black';
        const who = s.user_to_move ? 'Your turn' : 'Engine thinking…';
        el.textContent = `${sideName} to move · ${who}`;
        el.className = 'status active';
        pgnDetail.classList.add('hidden');
    }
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
    const wrap = document.getElementById('eval-bar-wrap');
    const fill = document.getElementById('eval-bar-fill');
    const label = document.getElementById('eval-label');
    if (!wrap || wrap.classList.contains('hidden')) return;

    let whitePct;     // 0 = full black, 100 = full white
    let labelText;
    if (s.current_eval_mate != null) {
        whitePct = s.current_eval_mate > 0 ? 100 : 0;
        const sign = s.current_eval_mate > 0 ? '+' : '-';
        labelText = `${sign}M${Math.abs(s.current_eval_mate)}`;
    } else if (s.current_eval_cp != null) {
        // squash with tanh-ish for visual stability; clamp at ±1000cp
        const cp = Math.max(-1000, Math.min(1000, s.current_eval_cp));
        const t = Math.tanh(cp / 400);  // -1..1
        whitePct = 50 + 50 * t;
        const v = s.current_eval_cp / 100;
        labelText = (v >= 0 ? '+' : '') + v.toFixed(2);
    } else {
        whitePct = 50;
        labelText = '—';
    }
    fill.style.height = whitePct.toFixed(2) + '%';
    label.textContent = labelText;
}

function toggleEvalBar() {
    const wrap = document.getElementById('eval-bar-wrap');
    const btn = document.getElementById('btn-eval-toggle');
    const showing = !wrap.classList.contains('hidden');
    if (showing) {
        wrap.classList.add('hidden');
        btn.textContent = 'Show eval bar';
    } else {
        wrap.classList.remove('hidden');
        btn.textContent = 'Hide eval bar';
        if (state) renderEvalBar(state);
    }
}

function setGameMode(mode /* 'pre' | 'in' */) {
    document.body.classList.toggle('in-game', mode === 'in');
    document.body.classList.toggle('pre-game', mode === 'pre');
}

function resetTools() {
    document.getElementById('btn-analyze').disabled = true;
    const coachOut = document.getElementById('coach-output');
    coachOut.textContent = '';
    coachOut.classList.add('hidden');
    document.getElementById('tools-status').textContent = '';
    resetHint();
    const movesDetail = document.getElementById('moves-detail');
    movesDetail.classList.add('hidden');
    document.getElementById('moves-list').innerHTML = '';
    document.getElementById('moves-summary').textContent = '';
    document.getElementById('pgn-detail').classList.add('hidden');
    document.getElementById('pgn').textContent = '';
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

// Show-hint affordance — Chess.com style. Three states cycle on click:
//   1) idle     → fetch Stockfish best move, highlight from-square, label "Mostra freccia"
//   2) piece    → also draw the from→to arrow, label "Nascondi suggerimento"
//   3) arrow    → clear shapes, back to idle ("Mostra suggerimento")
// Auto-resets to idle on every state refresh (i.e. after a move plays).
let hintState = 'idle';
let hintMove = null;  // { from_square, to_square, san } from /hint endpoint

function setHintLabel(label) {
    const btn = document.getElementById('btn-hint');
    if (btn) btn.textContent = label;
}

function drawHintShapes(shapes) {
    if (!cg) return;
    if (typeof cg.setAutoShapes === 'function') cg.setAutoShapes(shapes);
    else cg.set({ drawable: { autoShapes: shapes } });
}

function resetHint() {
    hintState = 'idle';
    hintMove = null;
    drawHintShapes([]);
    setHintLabel('Mostra suggerimento');
    const btn = document.getElementById('btn-hint');
    if (btn) btn.disabled = false;
}

function updateHintButton(s) {
    const btn = document.getElementById('btn-hint');
    if (!btn) return;
    if (s && (s.is_game_over || !s.user_to_move)) {
        btn.disabled = true;
        resetHint();
        btn.disabled = true;
    } else {
        btn.disabled = false;
        resetHint();
    }
}

async function showHint() {
    if (!state) return;
    const btn = document.getElementById('btn-hint');
    const status = document.getElementById('tools-status');

    if (hintState === 'arrow') {
        // Third click: hide everything, back to idle.
        resetHint();
        status.textContent = '';
        return;
    }

    if (hintState === 'piece' && hintMove) {
        // Second click: red destination ring + blue arrow on top of the
        // origin's blue ring. Three cues stack: "this piece, that square,
        // this move".
        drawHintShapes([
            { orig: hintMove.from_square, brush: 'hintOrigin' },
            { orig: hintMove.to_square, brush: 'hintDest' },
            { orig: hintMove.from_square, dest: hintMove.to_square, brush: 'hintArrow' },
        ]);
        hintState = 'arrow';
        setHintLabel('Nascondi suggerimento');
        return;
    }

    // First click: ask backend for the best move.
    btn.disabled = true;
    setHintLabel('Calcolo…');
    status.textContent = '';
    try {
        const res = await fetch(`/api/games/${state.id}/hint`);
        if (!res.ok) {
            status.textContent = 'Hint failed: ' + (await res.text());
            setHintLabel('Mostra suggerimento');
            return;
        }
        hintMove = await res.json();
        drawHintShapes([{ orig: hintMove.from_square, brush: 'hintOrigin' }]);
        hintState = 'piece';
        setHintLabel('Mostra freccia');
    } catch (err) {
        status.textContent = 'Hint network error: ' + err.message;
        setHintLabel('Mostra suggerimento');
    } finally {
        btn.disabled = false;
    }
}

function readEngineChoice() {
    const engine = document.querySelector('input[name="engine"]:checked')?.value || 'stockfish';
    if (engine === 'maia') {
        return {
            opponent_engine: 'maia',
            opponent_strength: parseInt(document.getElementById('maia-rating').value, 10),
        };
    }
    if (engine === 'leela') {
        return {
            opponent_engine: 'leela',
            opponent_tier: document.getElementById('leela-tier').value,
            leela_move_time_s: parseFloat(document.getElementById('leela-move-time').value),
        };
    }
    const fullStrength = document.getElementById('strength-full').checked;
    return {
        opponent_engine: 'stockfish',
        opponent_strength: fullStrength
            ? null
            : parseInt(document.getElementById('strength-slider').value, 10),
    };
}

function mountPreGameBoard() {
    if (cg) cg.destroy();
    cg = Chessground(document.getElementById('board'), {
        fen: INITIAL_FEN,
        orientation: 'white',
        turnColor: 'white',
        movable: {
            color: 'white',
            free: false,
            dests: destsFromUci(INITIAL_WHITE_LEGAL),
            events: { after: preGameMove },
            showDests: true,
        },
        draggable: { showGhost: true },
        animation: { enabled: true, duration: 200 },
        drawable: makeDrawable(),
    });
    state = null;
    resetTools();
    setGameMode('pre');
    const el = document.getElementById('status');
    el.textContent = 'Move a piece to start playing';
    el.className = 'status';
    // hide eval bar between games
    document.getElementById('eval-bar-wrap').classList.add('hidden');
    document.getElementById('btn-eval-toggle').textContent = 'Show eval bar';
}

async function preGameMove(orig, dest) {
    // First move on the pre-game board → start a game as White with the
    // currently selected sidebar settings, then replay this move as the
    // user's first move.
    const uci = orig + dest;
    setBusy(true);
    document.getElementById('status').textContent = 'Starting game…';
    try {
        const choice = readEngineChoice();
        const res = await fetch('/api/games', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                user_color: 'w',
                coach_mode: 'silent',
                ...choice,
            }),
        });
        if (!res.ok) throw new Error(await res.text());
        const s = await res.json();
        if (cg) cg.destroy();
        cg = Chessground(
            document.getElementById('board'),
            buildConfig(s, { onMove, lastMove: lastMoveSquares(s) }),
        );
        state = s;
        resetTools();
        setGameMode('in');
        renderStatus(s);
        updateHintButton(s);
        renderEvalBar(s);
        // Now apply the move the user actually dragged.
        await onMove(orig, dest);
    } catch (err) {
        alert('Failed to start game: ' + err.message);
        mountPreGameBoard();
    } finally {
        setBusy(false);
    }
}

async function newGame(userColor /* 'w' | 'b' */) {
    setBusy(true);
    const coachMode = 'silent';  // dropdown removed; on-demand coach buttons replace mode-based hints
    const choice = readEngineChoice();
    try {
        const res = await fetch('/api/games', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                user_color: userColor,
                coach_mode: coachMode,
                ...choice,
            }),
        });
        if (!res.ok) throw new Error(await res.text());
        const s = await res.json();
        if (cg) cg.destroy();
        cg = Chessground(document.getElementById('board'), buildConfig(s, { onMove, lastMove: lastMoveSquares(s) }));
        state = s;
        resetTools();
        setGameMode('in');
        renderStatus(s);
        updateHintButton(s);
        renderEvalBar(s);
        closeNewGameDialog();
    } catch (err) {
        alert('Failed to start game: ' + err.message);
    } finally {
        setBusy(false);
    }
}

// New-game modal: open on "New game" sidebar button, close on success / × / ESC.
const newGameDialog = document.getElementById('newgame-dialog');
function openNewGameDialog() {
    if (!newGameDialog) return;
    if (typeof newGameDialog.showModal === 'function') newGameDialog.showModal();
    else newGameDialog.setAttribute('open', '');
}
function closeNewGameDialog() {
    if (!newGameDialog) return;
    if (typeof newGameDialog.close === 'function' && newGameDialog.open) newGameDialog.close();
    else newGameDialog.removeAttribute('open');
}
document.getElementById('btn-open-newgame')?.addEventListener('click', openNewGameDialog);
document.getElementById('newgame-close')?.addEventListener('click', closeNewGameDialog);
newGameDialog?.addEventListener('click', (e) => {
    // click on backdrop (outside the card) closes the dialog
    if (e.target === newGameDialog) closeNewGameDialog();
});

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
    const preset = window.gambitAnalysisPreset?.getAnalysisPreset() || 'balanced';
    status.textContent = `Starting analysis (${preset})…`;

    const res = await fetch(`/api/games/${gameId}/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preset }),
    });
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

// (Coach review now lives on /games/{id} — see review.html / review.js.)

// engine picker: toggle Stockfish vs Maia vs Leela rows
const stockfishRow = document.getElementById('stockfish-strength-row');
const maiaRow = document.getElementById('maia-strength-row');
const leelaRow = document.getElementById('leela-strength-row');
const maiaRating = document.getElementById('maia-rating');
const leelaTier = document.getElementById('leela-tier');
const leelaMoveTime = document.getElementById('leela-move-time');
function refreshEngineUI() {
    const engine = document.querySelector('input[name="engine"]:checked')?.value || 'stockfish';
    stockfishRow.classList.toggle('hidden', engine !== 'stockfish');
    maiaRow.classList.toggle('hidden', engine !== 'maia');
    leelaRow.classList.toggle('hidden', engine !== 'leela');
    localStorage.setItem('gambit.engine', engine);
}
const savedEngine = localStorage.getItem('gambit.engine') || 'stockfish';
const savedEngineRadio = document.querySelector(`input[name="engine"][value="${savedEngine}"]`);
if (savedEngineRadio) savedEngineRadio.checked = true;
const savedMaia = localStorage.getItem('gambit.maia_rating');
if (savedMaia) maiaRating.value = savedMaia;
maiaRating.addEventListener('change', () => localStorage.setItem('gambit.maia_rating', maiaRating.value));
const savedLeelaTier = localStorage.getItem('gambit.leela_tier');
if (savedLeelaTier) leelaTier.value = savedLeelaTier;
leelaTier.addEventListener('change', () => localStorage.setItem('gambit.leela_tier', leelaTier.value));
const savedLeelaTime = localStorage.getItem('gambit.leela_move_time');
if (savedLeelaTime) leelaMoveTime.value = savedLeelaTime;
leelaMoveTime.addEventListener('change', () => localStorage.setItem('gambit.leela_move_time', leelaMoveTime.value));
document.querySelectorAll('input[name="engine"]').forEach(r => r.addEventListener('change', refreshEngineUI));
refreshEngineUI();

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

// Bootstrap: if the URL carries ?game=<id> (the openings picker uses
// this to hand off after spawning a game with a chosen variation),
// resume that live session. Otherwise show the pre-game board.
(async function bootstrap() {
    const gameId = new URLSearchParams(window.location.search).get('game');
    if (!gameId) {
        mountPreGameBoard();
        return;
    }
    try {
        const res = await fetch(`/api/games/${gameId}`);
        if (!res.ok) {
            mountPreGameBoard();
            return;
        }
        const s = await res.json();
        if (cg) cg.destroy();
        cg = Chessground(
            document.getElementById('board'),
            buildConfig(s, { onMove, lastMove: lastMoveSquares(s) }),
        );
        state = s;
        resetTools();
        setGameMode('in');
        renderStatus(s);
        updateHintButton(s);
        renderEvalBar(s);
    } catch (_err) {
        mountPreGameBoard();
    }
})();
document.getElementById('btn-analyze').addEventListener('click', startAnalysis);
document.getElementById('btn-hint').addEventListener('click', showHint);
document.getElementById('btn-eval-toggle').addEventListener('click', toggleEvalBar);
document.getElementById('btn-analyze-pos').addEventListener('click', () => askCoach('analyze-position', 'btn-analyze-pos', 'Analyze position'));
document.getElementById('btn-end-game').addEventListener('click', mountPreGameBoard);

// Cache each coach button's original title so we can restore it after a
// transient coach-off state, and kick off the availability probe.
for (const id of COACH_BTN_IDS) {
    const btn = document.getElementById(id);
    if (btn && btn.title) btn.dataset.origTitle = btn.title;
}
fetchCoachStatus();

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
        btn.disabled = !coachAvailable;
    }
}
