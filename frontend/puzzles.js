import { Chessground } from 'https://esm.sh/chessground@9.0.4';
import { Chess } from 'https://esm.sh/chess.js@1.0.0';

let cg = null;
let chess = new Chess();
let puzzle = null;       // current puzzle from /api/puzzles/next
let stepIdx = 0;         // index into puzzle.moves of the NEXT expected move
let userColor = 'white'; // 'white' | 'black' — set when puzzle loads
let busy = false;
let attemptStartedAt = 0;
let endedThisPuzzle = false;

function $(id) { return document.getElementById(id); }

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

function squaresFromUci(uci) {
    if (!uci || uci.length < 4) return undefined;
    return [uci.slice(0, 2), uci.slice(2, 4)];
}

function applyMoveToChess(uci) {
    return chess.move({
        from: uci.slice(0, 2),
        to: uci.slice(2, 4),
        promotion: uci.slice(4) || undefined,
    });
}

function syncBoard(opts = {}) {
    const turn = chess.turn() === 'w' ? 'white' : 'black';
    const userToMove = turn === userColor && !endedThisPuzzle;
    cg.set({
        fen: chess.fen(),
        turnColor: turn,
        orientation: userColor,
        movable: {
            color: userToMove ? userColor : undefined,
            free: false,
            dests: userToMove ? destsFor(chess) : new Map(),
            events: { after: onUserMove },
            showDests: true,
        },
        draggable: { showGhost: true },
        ...opts,
    });
}

async function loadState() {
    try {
        const r = await fetch('/api/puzzles/state');
        if (!r.ok) return;
        const s = await r.json();
        renderState(s);
    } catch (err) { /* ignore */ }
}

function renderState(s) {
    $('user-rating').textContent = s.current_rating;
    $('user-score').textContent = `${s.n_solved}/${s.n_attempted}`;
    const ol = $('recent-attempts');
    ol.innerHTML = '';
    for (const a of s.last_attempts) {
        const li = document.createElement('li');
        const cls = a.solved ? 'cls-best' : 'cls-mistake';
        const sign = (a.rating_after - a.rating_before) >= 0 ? '+' : '';
        li.innerHTML = `
            <span class="ply-num">${a.solved ? '✓' : '✗'}</span>
            <span class="move-label ${cls}">${a.puzzle_id}</span>
            <span class="cpl">${sign}${a.rating_after - a.rating_before}</span>
        `;
        ol.appendChild(li);
    }
}

async function loadNext() {
    if (busy) return;
    busy = true;
    $('btn-next').disabled = true;
    $('btn-give-up').disabled = false;
    $('puzzle-feedback').innerHTML = '';
    const theme = $('theme-filter').value || '';
    const url = '/api/puzzles/next' + (theme ? `?theme=${encodeURIComponent(theme)}` : '');
    try {
        const r = await fetch(url, { method: 'POST' });
        if (!r.ok) {
            $('puzzle-meta').textContent = '';
            $('puzzle-prompt').innerHTML = '<em class="muted">No puzzle matches your rating + filter. Loosen the theme or play more.</em>';
            return;
        }
        puzzle = await r.json();
        startPuzzle();
    } catch (err) {
        $('puzzle-prompt').textContent = 'Failed to load: ' + err.message;
    } finally {
        busy = false;
    }
}

function startPuzzle() {
    chess = new Chess(puzzle.fen);
    stepIdx = 0;
    endedThisPuzzle = false;
    attemptStartedAt = performance.now();

    // moves[0] is the opponent's setup move; the user plays the OPPOSITE color.
    // Apply moves[0], then it's the user's turn.
    const setup = puzzle.moves[0];
    if (setup) {
        applyMoveToChess(setup);
        stepIdx = 1;
    }
    userColor = chess.turn() === 'w' ? 'white' : 'black';

    if (cg) {
        cg.set({ fen: puzzle.fen, lastMove: undefined });
    } else {
        cg = Chessground($('board'), {
            fen: puzzle.fen,
            orientation: userColor,
        });
    }
    syncBoard({ lastMove: squaresFromUci(setup) });

    const themes = (puzzle.themes || []).slice(0, 4).join(' · ');
    $('puzzle-meta').textContent = `Puzzle ${puzzle.id} · rating ${puzzle.rating}${themes ? ' · ' + themes : ''}`;
    const sideName = userColor === 'white' ? 'White' : 'Black';
    $('puzzle-prompt').innerHTML = `<strong>${sideName} to move.</strong> Find the best move.`;
    $('puzzle-feedback').innerHTML = '';
    $('btn-next').disabled = true;
}

async function onUserMove(orig, dest) {
    if (endedThisPuzzle) return;
    let promo = '';
    const piece = chess.get(orig);
    if (piece && piece.type === 'p') {
        const lastRank = piece.color === 'w' ? '8' : '1';
        if (dest[1] === lastRank) {
            const choice = (prompt('Promote to (q/r/b/n)?', 'q') || 'q').toLowerCase();
            promo = ['q','r','b','n'].includes(choice) ? choice : 'q';
        }
    }
    const userUci = orig + dest + promo;
    const expected = puzzle.moves[stepIdx];

    // freeze user input until we resolve
    cg.set({ movable: { dests: new Map() }, turnColor: undefined });

    if (userUci !== expected) {
        // Wrong move. Lichess convention: if the user's move is itself a
        // checkmate, that's a win even if it's not the recorded line. For
        // a slim slice we do a strict equality check.
        await finishPuzzle(false, userUci, expected);
        return;
    }

    // Correct: apply user move + opponent's forced reply (if any).
    applyMoveToChess(userUci);
    stepIdx += 1;
    if (stepIdx >= puzzle.moves.length) {
        // user just played the final move of the puzzle = solved
        await finishPuzzle(true, userUci, null);
        return;
    }
    // play opponent reply automatically
    const reply = puzzle.moves[stepIdx];
    applyMoveToChess(reply);
    stepIdx += 1;
    syncBoard({ lastMove: squaresFromUci(reply) });

    if (stepIdx >= puzzle.moves.length) {
        // shouldn't happen (puzzles always end on a user move) but be safe
        await finishPuzzle(true, userUci, null);
    } else {
        $('puzzle-feedback').innerHTML = `<span class="cls-good">Good. Continue.</span>`;
    }
}

async function finishPuzzle(solved, userUci, expected) {
    endedThisPuzzle = true;
    const ms = Math.round(performance.now() - attemptStartedAt);
    const fb = $('puzzle-feedback');
    if (solved) {
        fb.innerHTML = `<div class="cls-best"><strong>Solved.</strong></div>`;
    } else {
        const yours = `<code>${userUci}</code>`;
        const exp = expected ? `<code>${expected}</code>` : '';
        fb.innerHTML = `<div class="cls-mistake"><strong>Wrong.</strong> You: ${yours}${exp ? ' · Expected: ' + exp : ''}</div>`;
        // Replay the rest of the solution on the board so the user sees it
        if (expected) {
            try {
                applyMoveToChess(expected);
                stepIdx += 1;
                while (stepIdx < puzzle.moves.length) {
                    applyMoveToChess(puzzle.moves[stepIdx]);
                    stepIdx += 1;
                }
                syncBoard({ lastMove: squaresFromUci(puzzle.moves[puzzle.moves.length - 1]) });
            } catch (e) { /* shouldn't happen */ }
        }
    }
    try {
        const r = await fetch(`/api/puzzles/${puzzle.id}/result`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ solved, ms }),
        });
        if (r.ok) {
            const data = await r.json();
            const sign = data.delta >= 0 ? '+' : '';
            fb.innerHTML += ` <span class="muted">(${data.rating_before} → ${data.rating_after} <span class="${solved ? 'cls-best' : 'cls-mistake'}">${sign}${data.delta}</span>)</span>`;
            renderState(data.state);
        }
    } catch (err) {
        fb.innerHTML += ' <span class="muted">(rating sync failed)</span>';
    }
    $('btn-next').disabled = false;
    $('btn-give-up').disabled = true;
}

function flipBoard() {
    if (!cg) return;
    const cur = cg.state.orientation === 'white' ? 'black' : 'white';
    cg.set({ orientation: cur });
}

async function giveUp() {
    if (!puzzle || endedThisPuzzle) return;
    await finishPuzzle(false, '(gave up)', puzzle.moves[stepIdx]);
}

document.addEventListener('DOMContentLoaded', () => {
    loadState();
    loadNext();
    $('btn-next').addEventListener('click', loadNext);
    $('btn-flip').addEventListener('click', flipBoard);
    $('btn-give-up').addEventListener('click', giveUp);
    $('theme-filter').addEventListener('change', () => {
        // applies to the next puzzle, not the current one
    });
});
