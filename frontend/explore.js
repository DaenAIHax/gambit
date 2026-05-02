import { Chessground } from 'https://esm.sh/chessground@9.0.4';
import { Chess } from 'https://esm.sh/chess.js@1.0.0';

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
