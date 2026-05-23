import { Chessground } from 'https://esm.sh/chessground@9.0.4';
import { Chess } from 'https://esm.sh/chess.js@1.0.0';

let cg = null;
let chess = new Chess();
let session = null;     // server response from POST /api/training
let cursor = 0;         // index of the puzzle currently shown
let attempted = false;  // user has submitted an attempt for the current puzzle
let orientation = 'white';
const score = { correct: 0, attempted: 0 };

function $(id) { return document.getElementById(id); }

async function loadCatalog() {
    try {
        const res = await fetch('/api/training/catalog/openings');
        if (!res.ok) return;
        const rows = await res.json();
        const sel = $('setup-eco');
        for (const r of rows) {
            const opt = document.createElement('option');
            opt.value = r.eco;
            opt.textContent = `${r.eco} — ${r.name || '?'} (${r.n_mistakes})`;
            sel.appendChild(opt);
        }
    } catch (err) {
        // catalog is optional; user can still start an "any opening" drill
    }
}

function readSetup() {
    const classifications = [];
    if ($('cls-blunder').checked) classifications.push('blunder');
    if ($('cls-mistake').checked) classifications.push('mistake');
    return {
        eco: $('setup-eco').value || null,
        phase: $('setup-phase').value || null,
        classifications: classifications.length ? classifications : null,
        limit: Math.max(1, Math.min(50, parseInt($('setup-limit').value, 10) || 10)),
    };
}

async function startDrill() {
    const body = readSetup();
    $('setup-error').textContent = '';
    $('btn-start').disabled = true;
    try {
        const res = await fetch('/api/training', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        if (!res.ok) throw new Error(await res.text());
        session = await res.json();
        if (!session.puzzles.length) {
            $('setup-error').textContent = 'No matching positions. Loosen the filter or play more games.';
            $('btn-start').disabled = false;
            return;
        }
        score.correct = 0;
        score.attempted = 0;
        cursor = 0;
        $('setup-pane').classList.add('hidden');
        $('puzzle-pane').classList.remove('hidden');
        renderAttemptsList();
        showPuzzle(0);
    } catch (err) {
        $('setup-error').textContent = 'Failed to start: ' + err.message;
        $('btn-start').disabled = false;
    }
}

function destsFor(chessInst) {
    const moves = chessInst.moves({ verbose: true });
    const dests = new Map();
    for (const m of moves) {
        if (!dests.has(m.from)) dests.set(m.from, []);
        const arr = dests.get(m.from);
        if (!arr.includes(m.to)) arr.push(m.to);
    }
    return dests;
}

function showPuzzle(idx) {
    const p = session.puzzles[idx];
    if (!p) return;
    cursor = idx;
    attempted = false;
    chess = new Chess(p.fen);
    orientation = p.side_to_move === 'w' ? 'white' : 'black';

    const config = {
        fen: p.fen,
        orientation,
        turnColor: p.side_to_move === 'w' ? 'white' : 'black',
        movable: {
            color: p.side_to_move === 'w' ? 'white' : 'black',
            free: false,
            dests: destsFor(chess),
            events: { after: onUserMove },
            showDests: true,
        },
        draggable: { showGhost: true },
    };
    if (cg) {
        cg.set({ ...config, lastMove: undefined });
    } else {
        cg = Chessground($('board'), config);
    }

    $('puzzle-progress').textContent = `Puzzle ${idx + 1} / ${session.puzzles.length}`;
    const ecoLabel = p.source_eco ? `${p.source_eco} · ${p.source_opening || '?'}` : 'unclassified';
    $('puzzle-meta').textContent = `From your game · ${ecoLabel} · move ${p.move_number}`;
    const sideName = p.side_to_move === 'w' ? 'White' : 'Black';
    $('puzzle-prompt').innerHTML = `<strong>${sideName} to move.</strong> Find the best move.`;
    $('puzzle-feedback').innerHTML = '';
    $('btn-next').disabled = true;
    $('btn-next').textContent = (idx + 1 < session.puzzles.length) ? 'Next puzzle →' : 'Finish';
}

async function onUserMove(orig, dest) {
    if (attempted) return;
    let promo = '';
    // detect pawn promotion
    const piece = chess.get(orig);
    if (piece && piece.type === 'p') {
        const lastRank = piece.color === 'w' ? '8' : '1';
        if (dest[1] === lastRank) {
            const choice = (prompt('Promote to (q/r/b/n)?', 'q') || 'q').toLowerCase();
            promo = ['q','r','b','n'].includes(choice) ? choice : 'q';
        }
    }
    const uci = orig + dest + promo;
    // freeze board
    cg.set({ movable: { dests: new Map() }, turnColor: undefined });
    attempted = true;

    try {
        const res = await fetch(`/api/training/${session.id}/attempt`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                position_id: session.puzzles[cursor].position_id,
                user_move_uci: uci,
            }),
        });
        if (!res.ok) throw new Error(await res.text());
        const r = await res.json();
        score.attempted += 1;
        if (r.correct) score.correct += 1;

        const fb = $('puzzle-feedback');
        if (r.correct) {
            fb.innerHTML = `<div class="cls-best"><strong>Correct.</strong> Best move: <code>${r.best_move_uci}</code></div>`;
        } else {
            const yours = `<code>${uci}</code>`;
            const best = r.best_move_uci ? `<code>${r.best_move_uci}</code>` : '(no recorded best)';
            fb.innerHTML = `<div class="cls-mistake"><strong>Not best.</strong> You: ${yours} · Best: ${best}</div>`;
        }
        $('btn-next').disabled = false;
        addAttemptRow(cursor, r.correct);
    } catch (err) {
        $('puzzle-feedback').textContent = 'Submit failed: ' + err.message;
        attempted = false;
        // restore board
        cg.set({
            movable: {
                color: chess.turn() === 'w' ? 'white' : 'black',
                dests: destsFor(chess),
            },
            turnColor: chess.turn() === 'w' ? 'white' : 'black',
        });
    }
}

function renderAttemptsList() {
    const ol = $('attempts-list');
    ol.innerHTML = '';
    for (let i = 0; i < session.puzzles.length; i++) {
        const li = document.createElement('li');
        li.dataset.idx = i;
        li.innerHTML = `
            <span class="ply-num">#${i + 1}</span>
            <span class="move-label cls-unknown">pending</span>
        `;
        li.addEventListener('click', () => {
            if (i <= cursor) showPuzzle(i);
        });
        ol.appendChild(li);
    }
}

function addAttemptRow(idx, correct) {
    const li = $('attempts-list').querySelector(`li[data-idx="${idx}"]`);
    if (!li) return;
    const label = li.querySelector('.move-label');
    label.classList.remove('cls-unknown');
    label.classList.add(correct ? 'cls-best' : 'cls-mistake');
    label.textContent = correct ? '✓ correct' : '✗ missed';
}

function nextPuzzle() {
    if (cursor + 1 < session.puzzles.length) {
        showPuzzle(cursor + 1);
    } else {
        finishSession();
    }
}

function finishSession() {
    $('puzzle-feedback').innerHTML = '';
    $('puzzle-prompt').innerHTML = '';
    const summary = $('puzzle-summary');
    summary.classList.remove('hidden');
    summary.innerHTML = `
        <h3>Done</h3>
        <p><strong>${score.correct} / ${score.attempted}</strong> correct.</p>
        <button id="btn-back-to-setup" class="analyze-btn">New drill</button>
    `;
    $('btn-next').disabled = true;
    document.getElementById('btn-back-to-setup').addEventListener('click', () => {
        $('puzzle-pane').classList.add('hidden');
        $('setup-pane').classList.remove('hidden');
        $('btn-start').disabled = false;
        if (cg) { cg.destroy(); cg = null; }
    });
}

function flipBoard() {
    orientation = orientation === 'white' ? 'black' : 'white';
    if (cg) cg.set({ orientation });
}

function restartFromSetup() {
    if (cg) { cg.destroy(); cg = null; }
    $('puzzle-pane').classList.add('hidden');
    $('setup-pane').classList.remove('hidden');
    $('btn-start').disabled = false;
}

document.addEventListener('DOMContentLoaded', () => {
    loadCatalog();
    $('btn-start').addEventListener('click', startDrill);
    $('btn-next').addEventListener('click', nextPuzzle);
    $('btn-flip').addEventListener('click', flipBoard);
    $('btn-restart').addEventListener('click', restartFromSetup);
});
