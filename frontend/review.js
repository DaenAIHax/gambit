import { Chessground } from 'https://esm.sh/chessground@9.0.4';

let game = null;
let cg = null;
let currentPly = 0; // 0 = starting position; 1 = after move 1; etc.

function fmtEval(cp, mate) {
    if (mate != null) return `#${mate}`;
    if (cp == null) return '—';
    const v = cp / 100;
    return (v >= 0 ? '+' : '') + v.toFixed(2);
}

function lastMoveSquares(uci) {
    if (!uci || uci.length < 4) return undefined;
    return [uci.slice(0, 2), uci.slice(2, 4)];
}

function uciPvToSan(startFen, uciPv) {
    // best-effort PV-SAN reconstruction would need a chess engine in JS;
    // for now we just return UCI joined — the backend already converts PVs
    // to SAN in the post-game review endpoint, but in the raw multipv we
    // still have UCI. Keep as UCI here (still readable: e2e4 e7e5 g1f3 ...).
    return uciPv.join(' ');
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
    const summary = document.getElementById('moves-summary');
    summary.textContent = `${game.moves.length} moves · you: ${userBest} best · ${userInacc} inacc · ${userMist} mistake · ${userBlund} blunder`;
}

function goTo(ply) {
    if (ply < 0) ply = 0;
    if (ply > game.moves.length) ply = game.moves.length;
    currentPly = ply;

    let fen = game.starting_fen;
    let lastMove;
    if (ply > 0) {
        const m = game.moves[ply - 1];
        fen = m.fen_after;
        lastMove = lastMoveSquares(m.uci);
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
        mpvHtml = '<div class="mpv-block"><div class="mpv-title">Top lines (multipv):</div>'
            + m.multipv.map((line, idx) => {
                const v = fmtEval(line.eval_cp, line.eval_mate);
                const pvText = line.pv && line.pv.length ? uciPvToSan(m.fen_before, line.pv) : '';
                return `<div class="mpv-line"><span class="mpv-rank">${idx + 1}.</span><span class="mpv-move">${line.move_uci}</span><span class="mpv-eval">${v}</span><span class="mpv-pv">${pvText}</span></div>`;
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
}

function onKey(e) {
    if (e.key === 'ArrowLeft') goTo(currentPly - 1);
    else if (e.key === 'ArrowRight') goTo(currentPly + 1);
    else if (e.key === 'Home') goTo(0);
    else if (e.key === 'End') goTo(game.moves.length);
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
    } catch (err) {
        document.getElementById('detail-pane').innerHTML = `<div class="muted">Error: ${err.message}</div>`;
    }
}

document.getElementById('btn-prev').addEventListener('click', () => goTo(currentPly - 1));
document.getElementById('btn-next').addEventListener('click', () => goTo(currentPly + 1));
document.getElementById('btn-start').addEventListener('click', () => goTo(0));
document.getElementById('btn-end').addEventListener('click', () => goTo(game ? game.moves.length : 0));
document.getElementById('btn-flip').addEventListener('click', () => cg && cg.toggleOrientation());

load();
