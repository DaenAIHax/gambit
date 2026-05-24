import { Chessground } from 'https://esm.sh/chessground@9.0.4';
import { Chess } from 'https://esm.sh/chess.js@1.0.0';
import { openStartGameDialog } from '/static/start-game-dialog.js';

let chess = new Chess();
let cg = null;
// history: [{san, uci, fen, lastMove}], starting position is implicit (idx=0)
let history = [];
let currentIdx = 0; // 0 = starting position; N = after history[N-1]

function fmtEval(cp, mate) {
    if (mate != null) return `#${mate}`;
    if (cp == null) return '—';
    const v = cp / 100;
    return (v >= 0 ? '+' : '') + v.toFixed(2);
}

function squaresFromUci(uci) {
    if (!uci || uci.length < 4) return undefined;
    return [uci.slice(0, 2), uci.slice(2, 4)];
}

function destsForCurrent() {
    const moves = chess.moves({ verbose: true });
    const dests = new Map();
    for (const m of moves) {
        if (!dests.has(m.from)) dests.set(m.from, []);
        const arr = dests.get(m.from);
        if (!arr.includes(m.to)) arr.push(m.to);
    }
    return dests;
}

function syncBoardToChess(opts = {}) {
    const turn = chess.turn() === 'w' ? 'white' : 'black';
    const lastMove = currentIdx > 0 ? history[currentIdx - 1].lastMove : undefined;
    cg.set({
        fen: chess.fen(),
        turnColor: turn,
        movable: {
            color: 'both',
            free: false,
            dests: destsForCurrent(),
            events: { after: onUserMove },
            showDests: true,
        },
        draggable: { showGhost: true },
        ...(lastMove ? { lastMove } : { lastMove: undefined }),
        ...opts,
    });
}

function rebuildChessFromHistory() {
    chess = new Chess();
    for (let i = 0; i < currentIdx; i++) {
        const m = history[i];
        chess.move({
            from: m.uci.slice(0, 2),
            to: m.uci.slice(2, 4),
            promotion: m.uci.slice(4) || undefined,
        });
    }
}

function renderHistoryUI() {
    const ol = document.getElementById('moves-list');
    ol.innerHTML = '';
    for (let i = 0; i < history.length; i++) {
        const li = document.createElement('li');
        li.dataset.idx = i + 1;
        if (i + 1 === currentIdx) li.classList.add('current');
        const moveNum = Math.floor(i / 2) + 1;
        const dot = i % 2 === 0 ? '.' : '...';
        li.innerHTML = `
            <span class="ply-num">${moveNum}${dot}</span>
            <span class="move-label">${history[i].san}</span>
            <span class="cpl"></span>
        `;
        li.addEventListener('click', () => goTo(i + 1));
        ol.appendChild(li);
    }
    document.getElementById('ply-indicator').textContent = `${currentIdx} / ${history.length}`;
}

function goTo(idx) {
    if (idx < 0) idx = 0;
    if (idx > history.length) idx = history.length;
    currentIdx = idx;
    rebuildChessFromHistory();
    syncBoardToChess();
    renderHistoryUI();
    analyze();
}

function pushMove(moveSpec) {
    let m;
    try {
        m = chess.move(moveSpec);
    } catch (e) {
        return false;
    }
    if (!m) return false;
    const uci = m.from + m.to + (m.promotion || '');
    // truncate any forward history (we're branching from currentIdx)
    history = history.slice(0, currentIdx);
    history.push({
        san: m.san,
        uci,
        fen: chess.fen(),
        lastMove: [m.from, m.to],
    });
    currentIdx = history.length;
    syncBoardToChess();
    renderHistoryUI();
    analyze();
    return true;
}

function onUserMove(orig, dest) {
    const moves = chess.moves({ verbose: true, square: orig });
    const target = moves.find(mm => mm.to === dest);
    if (!target) {
        syncBoardToChess(); // revert visual
        return;
    }
    let promo;
    if (target.flags && target.flags.includes('p')) {
        const choice = (prompt('Promote to (q/r/b/n)?', 'q') || 'q').toLowerCase();
        promo = ['q', 'r', 'b', 'n'].includes(choice) ? choice : 'q';
    }
    pushMove({ from: orig, to: dest, promotion: promo });
}

// Progressive analysis: kick off quick → balanced → deep. The pane updates
// after each stage so the user sees a first eval in ~1-2s and the top
// lines sharpen as Stockfish goes deeper. A token guards against stale
// stages overwriting newer state (e.g. the user moves before "deep" finishes).
const ANALYZE_STAGES = [
    { depth: 12, label: 'Quick' },
    { depth: 18, label: 'Balanced' },
    { depth: 24, label: 'Deep' },
];
let _analysisToken = 0;

async function analyze() {
    if (setupMode) return;
    const myToken = ++_analysisToken;
    const pane = document.getElementById('detail-pane');
    pane.innerHTML = '<div class="muted">Analyzing…</div>';
    let lastData = null;
    let lastErr = null;
    for (let i = 0; i < ANALYZE_STAGES.length; i++) {
        const stage = ANALYZE_STAGES[i];
        if (myToken !== _analysisToken) return;
        try {
            const res = await fetch('/api/explore/analyze', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ fen: chess.fen(), depth: stage.depth, multipv: 3 }),
            });
            if (!res.ok) throw new Error(await res.text());
            if (myToken !== _analysisToken) return;
            const data = await res.json();
            lastData = data;
            renderAnalysis(data, stage.label, i < ANALYZE_STAGES.length - 1);
        } catch (err) {
            lastErr = err;
            // Stop the ladder on first error; lower depths still showed a
            // partial result, but jumping to "Deep" after a failure isn't
            // useful and only spams the user.
            break;
        }
    }
    if (!lastData && lastErr) {
        pane.innerHTML = `<div class="muted">Error: ${lastErr.message}</div>
            <button id="btn-analyze" class="analyze-btn">Try again</button>`;
        document.getElementById('btn-analyze').addEventListener('click', analyze);
    }
}

function renderAnalysis(data, stageLabel = null, deeperInFlight = false) {
    const pane = document.getElementById('detail-pane');
    if (data.is_game_over) {
        pane.innerHTML = '<div class="muted">Game over — no legal moves.</div>'
            + '<div class="explore-actions">'
            + '  <button id="btn-analyze" class="analyze-btn">Re-analyze</button>'
            + '  <button id="btn-setup" class="analyze-btn">Explore position</button>'
            + '</div>';
        document.getElementById('btn-analyze').addEventListener('click', analyze);
        document.getElementById('btn-setup').addEventListener('click', enterSetupMode);
        return;
    }
    const evalStr = fmtEval(data.eval_cp, data.eval_mate);
    const sideText = data.side_to_move === 'w' ? 'White to move' : 'Black to move';
    const stageBadge = stageLabel
        ? ` · <span class="explore-stage${deeperInFlight ? ' running' : ''}">${stageLabel}${deeperInFlight ? '…' : ''}</span>`
        : '';
    let html = `<div class="detail-eval">${sideText} · eval <strong>${evalStr}</strong> (depth ${data.depth})${stageBadge}</div>`;
    html += '<div class="mpv-block"><div class="mpv-title">Top engine lines — click to play:</div>';
    for (let i = 0; i < data.multipv.length; i++) {
        const line = data.multipv[i];
        const v = fmtEval(line.eval_cp, line.eval_mate);
        const pvText = (line.pv_san || []).join(' ');
        html += `<div class="mpv-line clickable" data-pv-idx="${i}">
            <span class="mpv-rank">${line.rank}.</span>
            <span class="mpv-move">${line.move_san}</span>
            <span class="mpv-eval">${v}</span>
            <span class="mpv-pv">${pvText}</span>
        </div>`;
    }
    html += '</div>';
    html += '<div class="explore-actions">'
        + '  <button id="btn-analyze" class="analyze-btn">Re-analyze</button>'
        + '  <button id="btn-setup" class="analyze-btn">Explore position</button>'
        + '</div>';
    pane.innerHTML = html;
    ensureExploreActionStyle();

    pane.querySelectorAll('.mpv-line.clickable').forEach(el => {
        el.addEventListener('click', () => {
            const idx = parseInt(el.dataset.pvIdx, 10);
            const line = data.multipv[idx];
            // play just the chosen first move; subsequent multipv entries are predictions
            pushMove({
                from: line.move_uci.slice(0, 2),
                to: line.move_uci.slice(2, 4),
                promotion: line.move_uci.slice(4) || undefined,
            });
        });
    });
    document.getElementById('btn-analyze').addEventListener('click', analyze);
    document.getElementById('btn-setup').addEventListener('click', enterSetupMode);
}

function ensureExploreActionStyle() {
    if (document.getElementById('explore-action-style')) return;
    const style = document.createElement('style');
    style.id = 'explore-action-style';
    style.textContent = `
        .explore-actions { display: flex; gap: 0.4rem; margin-top: 0.6rem; }
        .explore-actions .analyze-btn { flex: 1; }
        .explore-stage {
            font-size: 0.78rem;
            color: #9aa4b1;
            padding: 0.05rem 0.4rem;
            border: 1px solid #2a2d32;
            border-radius: 10px;
        }
        .explore-stage.running {
            color: #6c9ee0;
            border-color: rgba(108, 158, 224, 0.45);
        }
    `;
    document.head.appendChild(style);
}

function reset() {
    chess.reset();
    history = [];
    currentIdx = 0;
    syncBoardToChess();
    renderHistoryUI();
    analyze();
}

function setFen() {
    const fen = prompt('Paste FEN', chess.fen());
    if (!fen) return;
    try {
        chess.load(fen.trim());
    } catch (err) {
        alert('Invalid FEN: ' + err.message);
        return;
    }
    history = [];
    currentIdx = 0;
    syncBoardToChess();
    renderHistoryUI();
    analyze();
}

function onKey(e) {
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
    if (e.key === 'ArrowLeft') goTo(currentIdx - 1);
    else if (e.key === 'ArrowRight') goTo(currentIdx + 1);
    else if (e.key === 'Home') goTo(0);
    else if (e.key === 'End') goTo(history.length);
}

// init
cg = Chessground(document.getElementById('board'), {
    fen: chess.fen(),
    orientation: 'white',
    movable: {
        color: 'both',
        free: false,
        dests: destsForCurrent(),
        events: { after: onUserMove },
        showDests: true,
    },
    draggable: { showGhost: true },
    animation: { enabled: true, duration: 200 },
});

function fitBoard() {
    const wrap = document.getElementById('board');
    if (!wrap || !cg) return;
    wrap.style.width = '';
    wrap.style.height = '';
    requestAnimationFrame(() => {
        const rect = wrap.getBoundingClientRect();
        const size = Math.min(rect.width || 0, rect.height || 0);
        if (size <= 0) return;
        const total = Math.floor(size / 8) * 8;
        wrap.style.width = total + 'px';
        wrap.style.height = total + 'px';
        if (cg.redrawAll) cg.redrawAll();
    });
}
fitBoard();
window.addEventListener('resize', fitBoard);

// optional ?fen= on URL
const url = new URL(window.location.href);
const initialFen = url.searchParams.get('fen');
if (initialFen) {
    try {
        chess.load(initialFen.trim());
        syncBoardToChess();
    } catch (err) {
        console.warn('invalid FEN in URL:', err);
    }
}
renderHistoryUI();

document.addEventListener('keydown', onKey);
document.getElementById('btn-prev').addEventListener('click', () => goTo(currentIdx - 1));
document.getElementById('btn-next').addEventListener('click', () => goTo(currentIdx + 1));
document.getElementById('btn-start').addEventListener('click', () => goTo(0));
document.getElementById('btn-end').addEventListener('click', () => goTo(history.length));
document.getElementById('btn-flip').addEventListener('click', () => cg.toggleOrientation());
document.getElementById('btn-reset').addEventListener('click', reset);
document.getElementById('btn-set-fen').addEventListener('click', setFen);
document.getElementById('btn-multi-engine').addEventListener('click', () => openMultiEngineCompare(chess.fen()));
// btn-analyze and btn-setup live inside the detail-pane HTML rendered by
// analyze() / renderAnalysis(), so their listeners are wired there. Kick
// off the first analysis on load — the engine ladder will populate the
// pane progressively (quick → balanced → deep) without the user clicking.
analyze();

// ---------- Setup position mode ----------
// A lightweight FEN editor: pick a piece from the palette, click an empty
// square to place it; click on an existing piece (with no palette pick) to
// remove it. Choose who's to move, then "Play vs engine" → starts a new
// game seeded with the constructed FEN.

const ROLES = ['king', 'queen', 'rook', 'bishop', 'knight', 'pawn'];
const ROLE_LETTER = { king: 'K', queen: 'Q', rook: 'R', bishop: 'B', knight: 'N', pawn: 'P' };
const ROLE_FEN = { king: 'k', queen: 'q', rook: 'r', bishop: 'b', knight: 'n', pawn: 'p' };

let setupMode = false;
let palettePick = null;     // { role, color } | null
let setupToMove = 'w';
let preSetupSnapshot = null; // remember the chess state to restore on cancel

function ensureSetupStyle() {
    if (document.getElementById('setup-style')) return;
    const style = document.createElement('style');
    style.id = 'setup-style';
    style.textContent = `
        .setup-panel { display: flex; flex-direction: column; gap: 0.7rem; }
        .setup-title {
            margin: 0;
            font-size: 1.05rem;
            font-weight: 600;
            color: #f0f3f7;
        }
        .setup-palette {
            display: grid;
            grid-template-columns: repeat(6, 1fr);
            gap: 0.3rem;
            padding: 0.4rem;
            background: rgba(255,255,255,0.04);
            border: 1px solid #2a2d32;
            border-radius: 6px;
        }
        .palette-piece {
            width: 100%;
            aspect-ratio: 1 / 1;
            background-color: transparent;
            background-size: 84%;
            background-position: center;
            background-repeat: no-repeat;
            border: 2px solid transparent;
            border-radius: 4px;
            cursor: pointer;
            transition: background-color 100ms ease, border-color 100ms ease;
        }
        .palette-piece:hover { background-color: rgba(255,255,255,0.06); }
        .palette-piece.picked { border-color: #3a82ff; background-color: rgba(58,130,255,0.12); }
        .setup-row {
            display: flex;
            align-items: center;
            gap: 0.6rem;
            font-size: 0.85rem;
            color: #c8cdd4;
        }
        .setup-actions { display: flex; flex-wrap: wrap; gap: 0.4rem; margin-top: 0.4rem; }
        .setup-actions button {
            flex: 1;
            min-width: 90px;
            padding: 0.45rem 0.7rem;
            font: inherit;
            font-size: 0.82rem;
            font-weight: 600;
            border-radius: 5px;
            cursor: pointer;
            border: 1px solid #2a2d32;
            background: rgba(255,255,255,0.04);
            color: #c8cdd4;
        }
        .setup-actions button:hover { background: rgba(255,255,255,0.08); }
        .setup-actions button.primary {
            color: #f0f3f7;
            background: linear-gradient(180deg, #5689c9 0%, #3f6fae 100%);
            border-color: #6c9ee0;
        }
        .setup-actions button.primary:hover { filter: brightness(1.12); }
        .setup-hint { font-size: 0.74rem; color: #9aa4b1; }
    `;
    document.head.appendChild(style);
}

function pieceUrl(role, color) {
    const set = document.body.dataset.pieceSet || 'cburnett';
    const prefix = color === 'white' ? 'w' : 'b';
    return `/static/pieces/${set}/${prefix}${ROLE_LETTER[role]}.svg`;
}

function renderSetupPanel() {
    const pane = document.getElementById('detail-pane');
    const rows = [];
    for (const color of ['white', 'black']) {
        for (const role of ROLES) {
            rows.push(
                `<button class="palette-piece" data-role="${role}" data-color="${color}" ` +
                `style="background-image:url('${pieceUrl(role, color)}')" ` +
                `title="${color} ${role}"></button>`,
            );
        }
    }
    pane.innerHTML = `
        <div class="setup-panel">
            <h3 class="setup-title">Explore position</h3>
            <div class="setup-palette">${rows.join('')}</div>
            <div class="setup-hint">Click a piece, then click a square. Click again to remove. Use the buttons below to start over.</div>
            <div class="setup-row">
                <label><input type="radio" name="setup-to-move" value="w" checked> White to move</label>
                <label><input type="radio" name="setup-to-move" value="b"> Black to move</label>
            </div>
            <div class="setup-actions">
                <button id="btn-setup-clear">Clear</button>
                <button id="btn-setup-start">Starting pos</button>
                <button id="btn-setup-cancel">Cancel</button>
                <button id="btn-setup-play" class="primary">Play vs engine</button>
            </div>
        </div>
    `;

    pane.querySelectorAll('.palette-piece').forEach(el => {
        el.addEventListener('click', () => {
            const role = el.dataset.role;
            const color = el.dataset.color;
            if (palettePick && palettePick.role === role && palettePick.color === color) {
                palettePick = null;
            } else {
                palettePick = { role, color };
            }
            pane.querySelectorAll('.palette-piece').forEach(b => {
                const picked = palettePick && b.dataset.role === palettePick.role
                    && b.dataset.color === palettePick.color;
                b.classList.toggle('picked', !!picked);
            });
        });
    });
    pane.querySelectorAll('input[name="setup-to-move"]').forEach(el => {
        el.addEventListener('change', () => { setupToMove = el.value; });
    });
    document.getElementById('btn-setup-clear').addEventListener('click', () => setSetupBoard(new Map()));
    document.getElementById('btn-setup-start').addEventListener('click', () => {
        const tmp = new Chess();
        setSetupBoard(fenToPiecesMap(tmp.fen()));
    });
    document.getElementById('btn-setup-cancel').addEventListener('click', exitSetupMode);
    document.getElementById('btn-setup-play').addEventListener('click', playFromSetup);
}

function fenToPiecesMap(fen) {
    const tmp = new Chess(fen);
    const map = new Map();
    const ROLES_BY_TYPE = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
    for (const file of 'abcdefgh') {
        for (const rank of '12345678') {
            const sq = file + rank;
            const piece = tmp.get(sq);
            if (piece) map.set(sq, { role: ROLES_BY_TYPE[piece.type], color: piece.color === 'w' ? 'white' : 'black' });
        }
    }
    return map;
}

function setSetupBoard(pieces) {
    cg.set({ fen: piecesMapToFen(pieces, setupToMove) });
}

function piecesMapToFen(pieces, toMove) {
    const ranks = [];
    for (let r = 7; r >= 0; r--) {
        let row = '';
        let empty = 0;
        for (let f = 0; f < 8; f++) {
            const key = 'abcdefgh'[f] + (r + 1);
            const piece = pieces.get(key);
            if (!piece) { empty++; continue; }
            if (empty) { row += empty; empty = 0; }
            const c = ROLE_FEN[piece.role];
            row += piece.color === 'white' ? c.toUpperCase() : c;
        }
        if (empty) row += empty;
        ranks.push(row);
    }
    return ranks.join('/') + ' ' + toMove + ' - - 0 1';
}

function enterSetupMode() {
    if (setupMode) return;
    ensureSetupStyle();
    setupMode = true;
    palettePick = null;
    setupToMove = 'w';
    preSetupSnapshot = { fen: chess.fen(), history: history.slice(), currentIdx };

    // Switch the board to free-edit mode. We disable chessground's own
    // movement logic and rely on events.select for click-to-place.
    cg.set({
        viewOnly: false,
        movable: { color: undefined, free: true, dests: new Map(), showDests: false },
        draggable: { enabled: false },
        events: { select: onSetupSelect },
        lastMove: undefined,
    });
    document.getElementById('moves-list').innerHTML = '';
    renderSetupPanel();
}

function exitSetupMode() {
    if (!setupMode) return;
    setupMode = false;
    palettePick = null;
    if (preSetupSnapshot) {
        try { chess.load(preSetupSnapshot.fen); } catch (_) { chess.reset(); }
        history = preSetupSnapshot.history;
        currentIdx = preSetupSnapshot.currentIdx;
        preSetupSnapshot = null;
    }
    cg.set({ events: { select: undefined } });
    syncBoardToChess();
    renderHistoryUI();
    reset();  // resets detail-pane to "Drag a piece, or click Analyze position"
}

function currentSetupPieces() {
    // chessground's pieces Map is the source of truth in setup mode.
    return cg.state.pieces;
}

function onSetupSelect(key) {
    if (!setupMode) return;
    const pieces = new Map(currentSetupPieces());
    if (palettePick) {
        pieces.set(key, { role: palettePick.role, color: palettePick.color });
    } else if (pieces.has(key)) {
        pieces.delete(key);
    } else {
        return;  // empty cell, no palette pick — nothing to do
    }
    setSetupBoard(pieces);
}

async function playFromSetup() {
    const fen = piecesMapToFen(currentSetupPieces(), setupToMove);
    // Validate via chess.js so the user gets a nice error instead of a 400
    // from the API. chess.js throws if the FEN is malformed (e.g. king missing).
    try {
        new Chess(fen);
    } catch (err) {
        alert('Position is not legal: ' + (err.message || err));
        return;
    }
    const config = await openStartGameDialog({
        title: 'Play this position vs engine',
        defaultColor: setupToMove,
        defaultEngine: 'stockfish',
        confirmLabel: '▶ Play',
    });
    if (!config) return;

    const body = { ...config, starting_fen: fen };
    try {
        const res = await fetch('/api/games', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        if (!res.ok) throw new Error(await res.text());
        const game = await res.json();
        window.location.href = `/?game=${encodeURIComponent(game.id)}`;
    } catch (err) {
        alert('Could not start game: ' + err.message);
    }
}


// ---------- Multi-engine compare modal ----------

function ensureMultiEngineStyle() {
    if (document.getElementById('multi-engine-style')) return;
    const style = document.createElement('style');
    style.id = 'multi-engine-style';
    style.textContent = `
        .me-modal-backdrop {
            position: fixed; inset: 0; z-index: 250;
            background: rgba(0,0,0,0.55);
            display: flex; align-items: center; justify-content: center;
        }
        .me-modal {
            background: #1e2025; border: 1px solid #2a2d32; border-radius: 10px;
            max-width: 920px; width: min(92vw, 920px);
            max-height: 86vh; overflow: auto;
            padding: 1.2rem 1.3rem;
            box-shadow: 0 20px 60px rgba(0,0,0,0.55);
        }
        .me-head { display: flex; align-items: center; gap: 0.6rem; margin-bottom: 0.7rem; }
        .me-head h3 { margin: 0; font-size: 1.05rem; font-weight: 600; color: #f0f3f7; flex: 1; }
        .me-head button.close {
            background: transparent; border: none; color: #9aa4b1;
            font-size: 1.4rem; cursor: pointer; line-height: 1;
        }
        .me-head button.close:hover { color: #f0f3f7; }
        .me-meta { font-size: 0.78rem; color: #9aa4b1; margin-bottom: 0.7rem; }
        .me-grid {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
            gap: 0.9rem;
        }
        .me-card {
            background: rgba(255,255,255,0.03);
            border: 1px solid #2a2d32; border-radius: 8px;
            padding: 0.8rem 0.9rem;
        }
        .me-card-title {
            font-size: 0.92rem; font-weight: 600; color: #f0f3f7;
            display: flex; align-items: center; gap: 0.4rem;
            margin-bottom: 0.4rem;
        }
        .me-eval {
            font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
            font-size: 1.5rem; font-weight: 700; color: #f0f3f7;
            margin: 0.1rem 0 0.4rem 0;
        }
        .me-depth { font-size: 0.74rem; color: #9aa4b1; margin-left: 0.4rem; }
        .me-line {
            font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
            font-size: 0.82rem; color: #c8cdd4; padding: 0.18rem 0;
            display: flex; gap: 0.5rem; align-items: baseline;
        }
        .me-line-rank { color: #6f747c; min-width: 1.2em; }
        .me-line-eval { color: #b0d2ff; min-width: 4em; }
        .me-line-pv { color: #c8cdd4; }
        .me-error { color: #e07b7b; font-size: 0.82rem; }
        .me-unavailable { color: #9aa4b1; font-size: 0.82rem; font-style: italic; }
        .me-divergence {
            background: rgba(245,207,94,0.12);
            border-left: 2px solid #f5cf5e;
            padding: 0.4rem 0.55rem;
            border-radius: 0 4px 4px 0;
            font-size: 0.82rem; color: #d4b85d;
            margin-bottom: 0.7rem;
        }
    `;
    document.head.appendChild(style);
}

function fmtMpvEval(line) {
    if (line.eval_mate != null) return `#${line.eval_mate}`;
    if (line.eval_cp == null) return '—';
    const v = line.eval_cp / 100;
    return (v >= 0 ? '+' : '') + v.toFixed(2);
}

function renderMultiEngineCard(r) {
    if (!r.available) {
        return `<div class="me-card">
            <div class="me-card-title">${r.label}</div>
            <div class="me-unavailable">${r.error || 'not installed'} — install the engine pack to enable</div>
        </div>`;
    }
    if (r.error) {
        return `<div class="me-card">
            <div class="me-card-title">${r.label}</div>
            <div class="me-error">Error: ${r.error}</div>
        </div>`;
    }
    const evalStr = r.eval_mate != null
        ? `#${r.eval_mate}`
        : (r.eval_cp != null ? ((r.eval_cp / 100 >= 0 ? '+' : '') + (r.eval_cp / 100).toFixed(2)) : '—');
    const lines = (r.multipv || []).map((line) => {
        const sanFromUci = line.pv && line.pv.length ? line.pv[0] : line.move_uci;
        return `<div class="me-line">
            <span class="me-line-rank">${line.rank}.</span>
            <span class="me-line-eval">${fmtMpvEval(line)}</span>
            <span class="me-line-pv">${sanFromUci}${(line.pv || []).slice(1, 6).map(u => ' ' + u).join('')}</span>
        </div>`;
    }).join('');
    return `<div class="me-card">
        <div class="me-card-title">${r.label}<span class="me-depth">depth ${r.depth || '?'}</span></div>
        <div class="me-eval">${evalStr}</div>
        ${lines}
    </div>`;
}

function divergenceLine(results) {
    // Flag the engines as "disagreeing" if their best moves differ OR
    // if their cp evaluations differ by 50+ centipawns. Both signal an
    // ambiguous position — the whole point of this view.
    const ok = results.filter(r => r.available && !r.error && r.best_move_uci);
    if (ok.length < 2) return '';
    const bestMoves = new Set(ok.map(r => r.best_move_uci));
    let cpSpread = 0;
    const cps = ok.map(r => r.eval_cp).filter(v => v != null);
    if (cps.length >= 2) {
        cpSpread = Math.max(...cps) - Math.min(...cps);
    }
    if (bestMoves.size > 1 && cpSpread >= 50) {
        return `<div class="me-divergence">⚠️ Engines disagree on best move AND eval spread is ${cpSpread} cp — this position is ambiguous.</div>`;
    }
    if (bestMoves.size > 1) {
        return `<div class="me-divergence">Engines pick different best moves — worth a closer look.</div>`;
    }
    if (cpSpread >= 50) {
        return `<div class="me-divergence">Same best move, but eval spread is ${cpSpread} cp.</div>`;
    }
    return '';
}

async function openMultiEngineCompare(fen) {
    ensureMultiEngineStyle();
    const backdrop = document.createElement('div');
    backdrop.className = 'me-modal-backdrop';
    backdrop.innerHTML = `
        <div class="me-modal">
            <div class="me-head">
                <h3>Compare engines</h3>
                <button class="close" type="button" aria-label="Close">×</button>
            </div>
            <div class="me-meta">${fen}</div>
            <div class="me-loading" style="color:#9aa4b1;font-size:0.85rem">Analyzing… (this can take 5-15 seconds)</div>
            <div id="me-results" style="display:none"></div>
        </div>
    `;
    document.body.appendChild(backdrop);
    const close = () => backdrop.remove();
    backdrop.querySelector('button.close').addEventListener('click', close);
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });

    try {
        const res = await fetch('/api/analysis/multi-engine', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fen, depth: 18, multipv: 3, engines: [] }),
        });
        if (!res.ok) throw new Error(await res.text());
        const payload = await res.json();
        const wrap = backdrop.querySelector('#me-results');
        const loading = backdrop.querySelector('.me-loading');
        if (loading) loading.remove();
        wrap.style.display = '';
        const cards = payload.results.map(renderMultiEngineCard).join('');
        wrap.innerHTML = `
            ${divergenceLine(payload.results)}
            <div class="me-grid">${cards}</div>
        `;
    } catch (err) {
        const loading = backdrop.querySelector('.me-loading');
        if (loading) loading.outerHTML = `<div class="me-error">Error: ${err.message}</div>`;
    }
}
