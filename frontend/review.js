import { Chessground } from 'https://esm.sh/chessground@9.0.4';
import { Chess } from 'https://esm.sh/chess.js@1.0.0';

let game = null;
let cg = null;
let currentPly = 0; // 0 = starting position; 1 = after move 1; etc.

// branchState lets you "explore" a multipv variation without leaving the review.
// shape:
//   {
//     startPly: int — game ply this branch was launched from,
//     baseFen: str — board state right before branch's first move,
//     plies: [{ san, uci, fen, lastMove }],
//     position: int — 0 = baseFen, 1..N = after that branch move
//   }
let branchState = null;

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

function expandPv(baseFen, uciList) {
    const chess = new Chess(baseFen);
    const plies = [];
    for (const uci of uciList) {
        try {
            const move = chess.move({
                from: uci.slice(0, 2),
                to: uci.slice(2, 4),
                promotion: uci.slice(4) || undefined,
            });
            if (!move) break;
            plies.push({
                san: move.san,
                uci,
                fen: chess.fen(),
                lastMove: squaresFromUci(uci),
            });
        } catch (e) {
            break;
        }
    }
    return plies;
}

function renderHeader() {
    document.getElementById('review-title').textContent =
        game.eco_code ? `${game.eco_code} — ${game.opening_name || ''}` : (game.opening_name || 'Game');

    const date = new Date(game.played_at).toLocaleDateString(undefined, {
        year: 'numeric', month: 'short', day: '2-digit',
    });
    const youRated = game.user_color === 'w' ? 'White' : 'Black';
    const opp = `${game.opponent_type}${game.opponent_strength ? ' (' + game.opponent_strength + ')' : ''}`;
    const result = game.result || '*';
    const tc = game.time_control || '';
    document.getElementById('review-meta').textContent =
        `${date} · You ${youRated} vs ${opp} · ${result}${tc ? ' · ' + tc : ''}`;
}

function renderMoves() {
    const ol = document.getElementById('moves-list');
    ol.innerHTML = '';
    let userBest = 0, userInacc = 0, userMist = 0, userBlund = 0;
    for (const m of game.moves) {
        const li = document.createElement('li');
        li.dataset.ply = m.ply;
        if (m.by_user) li.classList.add('user-move');
        const cls = m.classification ? `cls-${m.classification}` : '';
        const dot = m.side === 'w' ? '.' : '...';
        const cpl = m.centipawn_loss != null ? `−${m.centipawn_loss}` : '';
        li.innerHTML = `
            <span class="ply-num">${m.move_number}${dot}</span>
            <span class="move-label ${cls}">${m.san || '?'}</span>
            <span class="cpl">${cpl}</span>
        `;
        li.addEventListener('click', () => goTo(m.ply));
        ol.appendChild(li);

        if (m.by_user) {
            if (m.classification === 'blunder') userBlund++;
            else if (m.classification === 'mistake') userMist++;
            else if (m.classification === 'inaccuracy') userInacc++;
            else if (m.classification === 'best') userBest++;
        }
    }
    document.getElementById('moves-summary').textContent =
        `${game.moves.length} moves · you: ${userBest} best · ${userInacc} inacc · ${userMist} mistake · ${userBlund} blunder`;
}

function goTo(ply) {
    // any main-line nav exits the branch
    if (branchState) clearBranchUI();
    branchState = null;

    if (ply < 0) ply = 0;
    if (ply > game.moves.length) ply = game.moves.length;
    currentPly = ply;

    let fen = game.starting_fen;
    let lastMove;
    if (ply > 0) {
        const m = game.moves[ply - 1];
        fen = m.fen_after;
        lastMove = squaresFromUci(m.uci);
    }
    cg.set({ fen, lastMove });

    document.querySelectorAll('#moves-list li').forEach(li => {
        li.classList.toggle('current', parseInt(li.dataset.ply, 10) === ply);
    });
    const cur = document.querySelector('#moves-list li.current');
    if (cur) cur.scrollIntoView({ block: 'nearest', behavior: 'smooth' });

    document.getElementById('ply-indicator').textContent = `${ply} / ${game.moves.length}`;
    renderDetail();
}

function renderDetail() {
    const box = document.getElementById('detail-pane');
    if (currentPly === 0) {
        box.innerHTML = '<div class="muted">Starting position. Use arrows or click a move.</div>';
        return;
    }
    const m = game.moves[currentPly - 1];
    const evalStr = fmtEval(m.eval_cp, m.eval_mate);
    const cls = m.classification ? `<span class="badge cls-${m.classification}">${m.classification}</span>` : '';
    const cpl = m.centipawn_loss != null ? `<div>cp_loss: <strong>${m.centipawn_loss}</strong></div>` : '';

    let mpvHtml = '';
    if (m.multipv && m.multipv.length) {
        mpvHtml = '<div class="mpv-block"><div class="mpv-title">Top lines (multipv) — click to explore:</div>'
            + m.multipv.map((line, idx) => {
                const v = fmtEval(line.eval_cp, line.eval_mate);
                const pvText = line.pv && line.pv.length ? line.pv.join(' ') : '';
                return `<div class="mpv-line clickable" data-pv-idx="${idx}">
                    <span class="mpv-rank">${idx + 1}.</span>
                    <span class="mpv-move">${line.move_uci}</span>
                    <span class="mpv-eval">${v}</span>
                    <span class="mpv-pv">${pvText}</span>
                </div>`;
            }).join('')
            + '</div>';
    } else if (m.best_move_uci) {
        mpvHtml = `<div class="mpv-block"><div class="mpv-title">Engine best:</div><div class="mpv-line"><span class="mpv-move">${m.best_move_uci}</span></div></div>`;
    }

    const phase = m.phase ? `<div class="phase">${m.phase}</div>` : '';
    const engine = m.engine ? `<div class="muted small">${m.engine} d${m.eval_depth || '?'}</div>` : '';

    box.innerHTML = `
        <div class="detail-move-line">
            <span class="ply-num">${m.move_number}${m.side === 'w' ? '.' : '...'}</span>
            <span class="move-played cls-${m.classification || 'unknown'}">${m.san}</span>
            ${cls}
            ${m.by_user ? '<span class="user-tag">you</span>' : ''}
        </div>
        <div class="detail-eval">eval after: <strong>${evalStr}</strong> ${engine}</div>
        ${cpl}
        ${phase}
        ${mpvHtml}
    `;

    box.querySelectorAll('.mpv-line.clickable').forEach(el => {
        el.addEventListener('click', () => {
            const idx = parseInt(el.dataset.pvIdx, 10);
            const line = m.multipv[idx];
            if (line && line.pv && line.pv.length) {
                enterBranch(currentPly, m.fen_before, line.pv);
            }
        });
    });
}

function enterBranch(fromPly, baseFen, uciPv) {
    const plies = expandPv(baseFen, uciPv);
    if (!plies.length) return;
    branchState = { startPly: fromPly, baseFen, plies, position: 1 };
    cg.set({ fen: plies[0].fen, lastMove: plies[0].lastMove });
    renderBranchBanner();
}

function goToBranch(idx) {
    if (!branchState) return;
    if (idx < 0) idx = 0;
    if (idx > branchState.plies.length) idx = branchState.plies.length;
    branchState.position = idx;
    if (idx === 0) {
        cg.set({ fen: branchState.baseFen, lastMove: undefined });
    } else {
        const p = branchState.plies[idx - 1];
        cg.set({ fen: p.fen, lastMove: p.lastMove });
    }
    renderBranchBanner();
}

function renderBranchBanner() {
    const banner = document.getElementById('branch-banner');
    if (!branchState) {
        banner.classList.add('hidden');
        banner.innerHTML = '';
        return;
    }
    banner.classList.remove('hidden');
    const moveLabel = (() => {
        const m = game.moves[branchState.startPly - 1];
        if (!m) return `move ${branchState.startPly}`;
        return `${m.move_number}${m.side === 'w' ? '.' : '...'} (instead of ${m.san})`;
    })();

    const pliesHtml = branchState.plies
        .map((p, i) => {
            const idx = i + 1;
            const cls = idx === branchState.position ? 'current' : '';
            return `<span class="branch-ply ${cls}" data-idx="${idx}">${p.san}</span>`;
        })
        .join(' ');

    banner.innerHTML = `
        <span class="branch-label">↳ Exploring variant from ${moveLabel}:</span>
        <span class="branch-moves">${pliesHtml}</span>
        <button id="btn-branch-prev" title="Prev (←)">◀</button>
        <button id="btn-branch-next" title="Next (→)">▶</button>
        <button id="btn-return" class="btn-return" title="Esc">return to game</button>
    `;

    document.getElementById('btn-return').addEventListener('click', exitBranch);
    document.getElementById('btn-branch-prev').addEventListener('click', () => goToBranch(branchState.position - 1));
    document.getElementById('btn-branch-next').addEventListener('click', () => goToBranch(branchState.position + 1));
    banner.querySelectorAll('.branch-ply').forEach(el => {
        el.addEventListener('click', () => goToBranch(parseInt(el.dataset.idx, 10)));
    });
}

function clearBranchUI() {
    const banner = document.getElementById('branch-banner');
    banner.classList.add('hidden');
    banner.innerHTML = '';
}

function exitBranch() {
    branchState = null;
    clearBranchUI();
    goTo(currentPly);
}

function onKey(e) {
    if (branchState) {
        if (e.key === 'ArrowLeft') goToBranch(branchState.position - 1);
        else if (e.key === 'ArrowRight') goToBranch(branchState.position + 1);
        else if (e.key === 'Escape') exitBranch();
        return;
    }
    if (e.key === 'ArrowLeft') goTo(currentPly - 1);
    else if (e.key === 'ArrowRight') goTo(currentPly + 1);
    else if (e.key === 'Home') goTo(0);
    else if (e.key === 'End') goTo(game.moves.length);
}

async function loadExistingReview() {
    const id = window.location.pathname.split('/').filter(Boolean).pop();
    const text = document.getElementById('coach-review-text');
    const meta = document.getElementById('coach-review-meta');
    const btn = document.getElementById('btn-coach-review');
    try {
        const res = await fetch(`/api/games/${id}/review`);
        if (res.status === 404) return; // no review yet — leave button as "Get review"
        if (!res.ok) return;
        const data = await res.json();
        text.textContent = data.review;
        text.classList.remove('hidden');
        const when = new Date(data.generated_at).toLocaleString();
        meta.textContent = `${data.model || ''} · ${data.persona || ''} · ${when}`;
        btn.textContent = 'Regenerate';
    } catch (err) {
        // ignore — review block stays empty
    }
}

async function generateReview() {
    const id = window.location.pathname.split('/').filter(Boolean).pop();
    const btn = document.getElementById('btn-coach-review');
    const text = document.getElementById('coach-review-text');
    const meta = document.getElementById('coach-review-meta');
    btn.disabled = true;
    const originalLabel = btn.textContent;
    btn.textContent = 'Generating…';
    text.classList.remove('hidden');
    text.textContent = 'The coach is thinking… (~25-40s on first call after idle, then ~10-15s)';
    try {
        const res = await fetch(`/api/games/${id}/review`, { method: 'POST' });
        if (!res.ok) throw new Error(await res.text());
        const data = await res.json();
        text.textContent = data.review;
        const when = new Date(data.generated_at).toLocaleString();
        meta.textContent = `${data.model || ''} · ${data.persona || ''} · ${when}`;
        btn.textContent = 'Regenerate';
    } catch (err) {
        text.textContent = 'Error: ' + err.message;
        btn.textContent = originalLabel;
    } finally {
        btn.disabled = false;
    }
}

async function load() {
    const id = window.location.pathname.split('/').filter(Boolean).pop();
    try {
        const res = await fetch(`/api/games/${id}/full`);
        if (!res.ok) throw new Error(await res.text());
        game = await res.json();
        renderHeader();
        cg = Chessground(document.getElementById('board'), {
            fen: game.starting_fen,
            orientation: game.user_color === 'w' ? 'white' : 'black',
            viewOnly: true,
            animation: { enabled: true, duration: 200 },
        });
        renderMoves();
        goTo(0);
        document.addEventListener('keydown', onKey);
        loadExistingReview();
    } catch (err) {
        document.getElementById('detail-pane').innerHTML = `<div class="muted">Error: ${err.message}</div>`;
    }
}

document.getElementById('btn-prev').addEventListener('click', () => goTo(currentPly - 1));
document.getElementById('btn-next').addEventListener('click', () => goTo(currentPly + 1));
document.getElementById('btn-start').addEventListener('click', () => goTo(0));
document.getElementById('btn-end').addEventListener('click', () => goTo(game ? game.moves.length : 0));
document.getElementById('btn-flip').addEventListener('click', () => cg && cg.toggleOrientation());
document.getElementById('btn-coach-review').addEventListener('click', generateReview);

load();
