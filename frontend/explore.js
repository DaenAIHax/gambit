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

async function analyze() {
    const pane = document.getElementById('detail-pane');
    pane.innerHTML = '<div class="muted">Analyzing… (3-5s when CPU is idle, longer if batch is running)</div>';
    try {
        const res = await fetch('/api/explore/analyze', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fen: chess.fen(), depth: 18, multipv: 3 }),
        });
        if (!res.ok) throw new Error(await res.text());
        const data = await res.json();
        renderAnalysis(data);
    } catch (err) {
        pane.innerHTML = `<div class="muted">Error: ${err.message}</div>
            <button id="btn-analyze" class="analyze-btn">Try again</button>`;
        document.getElementById('btn-analyze').addEventListener('click', analyze);
    }
}

function renderAnalysis(data) {
    const pane = document.getElementById('detail-pane');
    if (data.is_game_over) {
        pane.innerHTML = '<div class="muted">Game over — no legal moves.</div>'
            + '<button id="btn-analyze" class="analyze-btn">Re-analyze</button>';
        document.getElementById('btn-analyze').addEventListener('click', analyze);
        return;
    }
    const evalStr = fmtEval(data.eval_cp, data.eval_mate);
    const sideText = data.side_to_move === 'w' ? 'White to move' : 'Black to move';
    let html = `<div class="detail-eval">${sideText} · eval <strong>${evalStr}</strong> (depth ${data.depth})</div>`;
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
    html += '<button id="btn-analyze" class="analyze-btn">Re-analyze</button>';
    pane.innerHTML = html;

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
}

function reset() {
    chess.reset();
    history = [];
    currentIdx = 0;
    syncBoardToChess();
    renderHistoryUI();
    const pane = document.getElementById('detail-pane');
    pane.innerHTML = '<div class="muted">Drag a piece, or click <strong>Analyze position</strong>.</div>'
        + '<button id="btn-analyze" class="analyze-btn">Analyze position</button>';
    document.getElementById('btn-analyze').addEventListener('click', analyze);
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
document.getElementById('btn-analyze').addEventListener('click', analyze);
document.getElementById('btn-setup').addEventListener('click', enterSetupMode);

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
