import { Chessground } from 'https://esm.sh/chessground@9.0.4';
import { Chess } from 'https://esm.sh/chess.js@1.0.0';
import { openStartGameDialog, normalizeOpponent } from '/static/start-game-dialog.js';

let game = null;
let cg = null;
let currentPly = 0; // 0 = starting position; 1 = after move 1; etc.
// Annotated tree from /api/games/{id}/pgn-tree — { mainline:[], variations:[] }.
// Mainline entries carry { ply, san, nags, comment }; variations carry
// { id, after_ply, moves[] }. Used to overlay NAG glyphs / comment markers
// on the moves list and render saved variations underneath.
let pgnTree = null;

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

// Convert (cp, mate) at a position with given side-to-move into a
// white-POV cp value. The post-game eval_cp/eval_mate are stored from
// side-to-move POV; here `side` is who JUST played (so the new
// side-to-move is the opposite).
function evalToWhiteCp(eval_cp, eval_mate, sidePlayed) {
    if (eval_mate != null) {
        // Mate count is from the new side-to-move's POV.
        // sidePlayed === 'w' means black is to move now; mate>0 → black mates → white loses
        const mateForBlackMover = sidePlayed === 'w';
        const sign = mateForBlackMover ? -1 : 1;
        return sign * eval_mate * 100000; // huge magnitude, sign indicates winning side
    }
    if (eval_cp == null) return 0;
    // sidePlayed === 'w' means new side to move is black, eval_cp from black POV → invert for white POV
    return sidePlayed === 'w' ? -eval_cp : eval_cp;
}

// Sigmoid mapping cp → win-chance fraction in [0..1] (Lichess-style)
function winChance(cpWhite) {
    if (cpWhite >= 99000) return 1;
    if (cpWhite <= -99000) return 0;
    return 1 / (1 + Math.exp(-cpWhite / 250));
}

const CLS_COLORS = {
    best: '#5fb46b',
    good: '#aac06f',
    inaccuracy: '#d4a44b',
    mistake: '#e08840',
    blunder: '#d96c6c',
};

// --- Per-move annotations rendered on the board (autoShapes) ---
// - Classification dot: small colored circle on the destination square of
//   the move that was actually played, color matching the classification
//   badge in the detail pane.
// - Best-move arrow: an arrow from the engine's recommended move's origin
//   to its destination, only visible when the user toggles it on (state
//   persisted in localStorage so it sticks across page reloads).
const SHOW_BEST_KEY = 'review.showBestMove';
let showBestMoveArrow = localStorage.getItem(SHOW_BEST_KEY) === '1';

function renderBoardAnnotations() {
    if (!cg) return;
    const setShapes = (shapes) => {
        if (typeof cg.setAutoShapes === 'function') cg.setAutoShapes(shapes);
        else cg.set({ drawable: { autoShapes: shapes } });
    };
    if (!game || currentPly === 0) {
        setShapes([]);
        return;
    }
    const m = game.moves[currentPly - 1];
    if (!m) {
        setShapes([]);
        return;
    }
    const shapes = [];

    // "Best move" annotation shows what the side that JUST MOVED should
    // have played instead — i.e. the engine's preferred move at fen_before.
    // Using best_move_uci (eval of fen_after) would show the opponent's
    // best reply, which is not what the user wants when reviewing their
    // own blunders. Falls back to the after-eval only if before is missing.
    const bestAlt = m.best_move_before_uci || null;
    if (showBestMoveArrow && bestAlt && bestAlt.length >= 4 && m.uci !== bestAlt) {
        const from = bestAlt.slice(0, 2);
        const to = bestAlt.slice(2, 4);
        shapes.push({ orig: from, dest: to, brush: 'green' });
    }

    setShapes(shapes);
}

function classificationCounts(moves) {
    const counts = { best: 0, good: 0, inaccuracy: 0, mistake: 0, blunder: 0, scored: 0, total: moves.length };
    for (const m of moves) {
        if (m.centipawn_loss != null) counts.scored++;
        if (m.classification && counts[m.classification] != null) counts[m.classification]++;
    }
    return counts;
}

// Lichess-style accuracy. cp → win% via sigmoid (winChance above), per-move
// loss → accuracy via exponential, aggregate as mean of volatility-weighted
// mean and harmonic mean. Penalizes blunders in critical positions instead
// of diluting them across quiet moves.
function moveAccuracyFromWinPctLoss(winPctLoss) {
    const a = 103.1668 * Math.exp(-0.04354 * winPctLoss) - 3.1669;
    return Math.max(0, Math.min(100, a));
}

function accuraciesForGame(moves) {
    const results = [];
    let prevWp = 50;
    for (const m of moves) {
        if (m.eval_cp == null && m.eval_mate == null) {
            results.push({ by_user: m.by_user, side: m.side, acc: null, weight: 0 });
            continue;
        }
        const cpWhite = evalToWhiteCp(m.eval_cp, m.eval_mate, m.side);
        const wp = winChance(cpWhite) * 100;
        const loss = m.side === 'w'
            ? Math.max(0, prevWp - wp)
            : Math.max(0, wp - prevWp);
        const acc = moveAccuracyFromWinPctLoss(loss);
        const weight = Math.max(0.5, Math.min(12, Math.abs(wp - prevWp)));
        results.push({ by_user: m.by_user, side: m.side, acc, weight });
        prevWp = wp;
    }
    return results;
}

function aggregateAccuracy(items) {
    const scored = items.filter(x => x.acc != null && x.weight > 0);
    if (!scored.length) return null;
    const totalW = scored.reduce((s, x) => s + x.weight, 0);
    const weightedMean = scored.reduce((s, x) => s + x.acc * x.weight, 0) / totalW;
    const invSum = scored.reduce((s, x) => s + 1 / Math.max(x.acc, 0.5), 0);
    const harmonic = scored.length / invSum;
    return (weightedMean + harmonic) / 2;
}

function renderStats() {
    if (!game) return;
    const userMoves = game.moves.filter(m => m.by_user);
    const oppMoves = game.moves.filter(m => !m.by_user);
    const u = classificationCounts(userMoves);
    const o = classificationCounts(oppMoves);
    const perMove = accuraciesForGame(game.moves);
    const uAcc = aggregateAccuracy(perMove.filter(x => x.by_user));
    const oAcc = aggregateAccuracy(perMove.filter(x => !x.by_user));

    const userColor = game.user_color === 'w' ? 'White' : 'Black';
    const oppColor = game.user_color === 'w' ? 'Black' : 'White';
    const oppLabel = (game.opponent_type || 'Opponent');

    const row = (label, cls, uVal, oVal) =>
        `<div class="stats-row ${cls}"><span class="stats-label">${label}</span><span class="stats-val">${uVal}</span><span class="stats-val">${oVal}</span></div>`;

    // oppLabel comes from game.opponent_type, which is PGN-sourced
    // ("Maia 1500", "stockfish-2200", or whatever the [Black] header said
    // — incl. attacker-shaped content in an imported .pgn). Escape it.
    document.getElementById('stats-summary').innerHTML = `
        <div class="stats-header">
            <span></span>
            <span class="stats-name">You<br><span class="muted small">${userColor}</span></span>
            <span class="stats-name">${escapeHtml(oppLabel)}<br><span class="muted small">${oppColor}</span></span>
        </div>
        ${row('Accuracy', 'stats-accuracy', uAcc != null ? uAcc.toFixed(1) + '%' : '—', oAcc != null ? oAcc.toFixed(1) + '%' : '—')}
        ${row('Best', 'cls-best', u.best, o.best)}
        ${row('Good', 'cls-good', u.good, o.good)}
        ${row('Inaccuracy', 'cls-inaccuracy', u.inaccuracy, o.inaccuracy)}
        ${row('Mistake', 'cls-mistake', u.mistake, o.mistake)}
        ${row('Blunder', 'cls-blunder', u.blunder, o.blunder)}
        ${u.scored < u.total
            ? `<div class="muted small stats-note">${u.total - u.scored} user moves not yet analyzed</div>`
            : ''}
    `;
}

const GRAPH_W = 600;
const GRAPH_H = 80;
const GRAPH_PAD_Y = 4;
const CP_CLAMP = 1000;

function renderEvalGraph() {
    if (!game) return;
    const svg = document.getElementById('eval-graph');
    svg.setAttribute('viewBox', `0 0 ${GRAPH_W} ${GRAPH_H}`);
    const moves = game.moves;
    if (!moves.length) {
        svg.innerHTML = '';
        return;
    }
    const xs = moves.map((_, i) => ((i + 0.5) / moves.length) * GRAPH_W);
    const ys = moves.map(m => {
        const w = evalToWhiteCp(m.eval_cp, m.eval_mate, m.side);
        const clamped = Math.max(-CP_CLAMP, Math.min(CP_CLAMP, w));
        // Map: + (white better) → top; - (black better) → bottom
        const usable = GRAPH_H - 2 * GRAPH_PAD_Y;
        return GRAPH_PAD_Y + (usable / 2) - (clamped / CP_CLAMP) * (usable / 2);
    });

    const polyPoints = `0,${GRAPH_H / 2} ${xs.map((x, i) => `${x},${ys[i]}`).join(' ')} ${GRAPH_W},${ys[ys.length - 1]}`;
    // White-share polygon: from the curve down to the bottom edge of the graph.
    const whiteShare = `0,${GRAPH_H} 0,${GRAPH_H / 2} ${xs.map((x, i) => `${x},${ys[i]}`).join(' ')} ${GRAPH_W},${ys[ys.length - 1]} ${GRAPH_W},${GRAPH_H}`;

    const tpSet = new Set(game.turning_points || []);
    const dots = moves.map((m, i) => {
        const color = CLS_COLORS[m.classification] || '#666';
        const r = m.classification === 'blunder' || m.classification === 'mistake' ? 4 : 2.5;
        const isTp = tpSet.has(m.ply);
        const ring = isTp
            ? `<circle class="eval-tp-ring" cx="${xs[i]}" cy="${ys[i]}" r="7" fill="none" stroke="#6c9ee0" stroke-width="1.5" opacity="0.85" pointer-events="none" />`
            : '';
        const tpTag = isTp ? ' · turning point' : '';
        // m.san comes from python-chess on import (always a well-formed SAN
        // token in practice), but we escape it defensively — innerHTML on
        // an <svg> still HTML-parses, and a stray '<' would break the tree.
        return `${ring}<circle class="eval-point" data-ply="${m.ply}" cx="${xs[i]}" cy="${ys[i]}" r="${r}" fill="${color}"><title>${m.move_number}${m.side === 'w' ? '.' : '...'} ${escapeHtml(m.san || '')} ${m.classification ? '· ' + m.classification : ''} ${m.centipawn_loss != null ? '· −' + m.centipawn_loss : ''}${tpTag}</title></circle>`;
    }).join('');

    svg.innerHTML = `
        <rect x="0" y="0" width="${GRAPH_W}" height="${GRAPH_H}" fill="#1a1a1a" />
        <polygon points="${whiteShare}" fill="#e8e8e8" />
        <line x1="0" y1="${GRAPH_H / 2}" x2="${GRAPH_W}" y2="${GRAPH_H / 2}" stroke="rgba(255, 255, 255, 0.18)" stroke-dasharray="3 3" />
        <text x="6" y="11" fill="#e8e8e8" font-size="9" font-family="ui-sans-serif, system-ui, sans-serif" font-weight="700">B</text>
        <text x="6" y="${GRAPH_H - 4}" fill="#1a1a1a" font-size="9" font-family="ui-sans-serif, system-ui, sans-serif" font-weight="700">W</text>
        ${dots}
        <line id="eval-cursor" x1="0" y1="0" x2="0" y2="${GRAPH_H}" stroke="#6c9ee0" stroke-width="1.6" opacity="0" />
    `;

    svg.querySelectorAll('.eval-point').forEach(el => {
        el.addEventListener('click', () => goTo(parseInt(el.dataset.ply, 10)));
    });
}

function updateEvalCursor() {
    if (!game || !game.moves.length) return;
    const cursor = document.getElementById('eval-cursor');
    if (!cursor) return;
    if (currentPly === 0) {
        cursor.setAttribute('opacity', '0');
        return;
    }
    const x = ((currentPly - 0.5) / game.moves.length) * GRAPH_W;
    cursor.setAttribute('x1', x);
    cursor.setAttribute('x2', x);
    cursor.setAttribute('opacity', '1');
}

function updateEvalBar() {
    const fill = document.getElementById('eval-bar-fill');
    const label = document.getElementById('eval-label');
    if (!fill || !game) return;

    let cpWhite = 0;
    let labelText = '0.00';
    if (currentPly === 0) {
        // unknown until first eval
        labelText = '—';
    } else {
        const m = game.moves[currentPly - 1];
        if (m.eval_mate != null) {
            cpWhite = evalToWhiteCp(m.eval_cp, m.eval_mate, m.side);
            labelText = `${cpWhite > 0 ? '+' : '-'}M${Math.abs(m.eval_mate)}`;
        } else if (m.eval_cp != null) {
            cpWhite = evalToWhiteCp(m.eval_cp, m.eval_mate, m.side);
            const v = cpWhite / 100;
            labelText = (v >= 0 ? '+' : '') + v.toFixed(2);
        } else {
            labelText = '—';
        }
    }

    const wc = winChance(cpWhite);
    // bar fill height is the white share, anchored bottom (white is at the bottom)
    fill.style.height = (wc * 100) + '%';
    label.textContent = labelText;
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

// Map move-quality NAG codes to their printable glyphs (PGN standard).
const NAG_GLYPHS = { 1: '!', 2: '?', 3: '!!', 4: '??', 5: '!?', 6: '?!' };

function nagGlyphsFor(nags) {
    if (!nags || !nags.length) return '';
    return nags.map(n => NAG_GLYPHS[n] || '').join('');
}

function annotationByPly() {
    // Build a ply→{nags, comment} map from pgnTree.mainline for fast lookup
    // inside renderMoves. Returns an empty Map when the tree isn't loaded.
    const m = new Map();
    if (!pgnTree || !pgnTree.mainline) return m;
    for (const node of pgnTree.mainline) {
        if (node.nags && node.nags.length || node.comment) {
            m.set(node.ply, { nags: node.nags || [], comment: node.comment || null });
        }
    }
    return m;
}

function renderMoves() {
    const ol = document.getElementById('moves-list');
    ol.innerHTML = '';
    const ann = annotationByPly();
    let userBest = 0, userInacc = 0, userMist = 0, userBlund = 0;
    for (const m of game.moves) {
        const li = document.createElement('li');
        li.dataset.ply = m.ply;
        if (m.by_user) li.classList.add('user-move');
        const cls = m.classification ? `cls-${m.classification}` : '';
        const dot = m.side === 'w' ? '.' : '...';
        const cpl = m.centipawn_loss != null ? `−${m.centipawn_loss}` : '';
        const a = ann.get(m.ply);
        const nagHtml = a && a.nags.length
            ? `<span class="move-nag">${nagGlyphsFor(a.nags)}</span>` : '';
        // Comment is PGN-sourced and attacker-shaped on a hostile import.
        // The full escapeHtml is the right level (& < > " '), not just "
        // — same goes for m.san which we escape defensively (see SVG title
        // above for the rationale).
        const cmtHtml = a && a.comment
            ? `<span class="move-comment" title="${escapeHtml(a.comment)}">💬</span>` : '';
        li.innerHTML = `
            <span class="ply-num">${m.move_number}${dot}</span>
            <span class="move-label ${cls}">${escapeHtml(m.san || '?')}${nagHtml}</span>
            <span class="cpl">${cpl}</span>
            ${cmtHtml}
        `;
        li.addEventListener('click', () => goTo(m.ply));
        li.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            openAnnotationMenu(li, m.ply, a);
        });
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

    renderVariationsList();
}

function renderVariationsList() {
    const ol = document.getElementById('moves-list');
    if (!pgnTree || !pgnTree.variations || !pgnTree.variations.length) return;
    const wrap = document.createElement('li');
    wrap.className = 'variations-section';
    wrap.innerHTML = `<div class="variations-header">Variations (${pgnTree.variations.length})</div>`;
    for (const v of pgnTree.variations) {
        const moves = v.moves.map(mv => {
            const dot = mv.side === 'w' ? '.' : '...';
            const num = mv.side === 'w' ? `${mv.move_number}.` : `${mv.move_number}…`;
            const nag = mv.nags && mv.nags.length ? NAG_GLYPHS[mv.nags[0]] || '' : '';
            return `<span class="var-move">${num}${mv.san}${nag}</span>`;
        }).join(' ');
        const afterMove = game.moves[v.after_ply - 1];
        const departLabel = afterMove
            ? `from ${afterMove.move_number}${afterMove.side === 'w' ? '.' : '...'} ${afterMove.san}`
            : (v.after_ply === 0 ? 'from start' : `from ply ${v.after_ply}`);
        const firstComment = v.moves[0] && v.moves[0].comment
            ? ` <span class="var-comment">— ${v.moves[0].comment}</span>` : '';
        const block = document.createElement('div');
        block.className = 'variation-block';
        block.dataset.varId = v.id;
        block.innerHTML = `
            <div class="variation-meta">↳ ${departLabel}${firstComment}
                <button class="variation-del" title="Delete this variation">✕</button>
            </div>
            <div class="variation-moves">${moves}</div>
        `;
        block.querySelector('.variation-del').addEventListener('click', (e) => {
            e.stopPropagation();
            deleteVariationApi(v.id);
        });
        wrap.appendChild(block);
    }
    ol.appendChild(wrap);
}

// ---------- Annotation context menu ----------

let activeMenu = null;

function closeAnnotationMenu() {
    if (activeMenu) {
        activeMenu.remove();
        activeMenu = null;
        document.removeEventListener('click', _onDocClickCloseMenu, true);
    }
}

function _onDocClickCloseMenu(e) {
    if (activeMenu && !activeMenu.contains(e.target)) closeAnnotationMenu();
}

function openAnnotationMenu(anchorEl, ply, currentAnn) {
    closeAnnotationMenu();
    ensureAnnotationMenuStyle();
    const currentNag = currentAnn && currentAnn.nags && currentAnn.nags[0];
    const currentComment = (currentAnn && currentAnn.comment) || '';
    const menu = document.createElement('div');
    menu.className = 'annotation-menu';
    menu.innerHTML = `
        <div class="annotation-menu-title">Annotate move ${ply}</div>
        <div class="annotation-nag-row">
            ${[3, 1, 5, 6, 2, 4].map(n => {
                const active = n === currentNag ? ' active' : '';
                return `<button class="nag-btn${active}" data-nag="${n}" title="${NAG_GLYPHS[n]}">${NAG_GLYPHS[n]}</button>`;
            }).join('')}
            <button class="nag-btn nag-clear" data-nag="0" title="Clear NAG">✕</button>
        </div>
        <textarea class="annotation-comment" placeholder="Comment (optional)" rows="3">${currentComment.replace(/</g, '&lt;')}</textarea>
        <div class="annotation-menu-actions">
            <button class="annotation-cancel">Cancel</button>
            <button class="annotation-save primary">Save</button>
        </div>
    `;
    document.body.appendChild(menu);
    activeMenu = menu;

    // position near the anchor
    const rect = anchorEl.getBoundingClientRect();
    const top = Math.min(window.innerHeight - 220, rect.bottom + 4);
    const left = Math.min(window.innerWidth - 280, rect.left);
    menu.style.top = `${top + window.scrollY}px`;
    menu.style.left = `${left + window.scrollX}px`;

    let pendingNag = currentNag != null ? currentNag : null;
    menu.querySelectorAll('.nag-btn').forEach(b => {
        b.addEventListener('click', () => {
            const n = parseInt(b.dataset.nag, 10);
            pendingNag = n;
            menu.querySelectorAll('.nag-btn').forEach(x => x.classList.toggle('active', parseInt(x.dataset.nag, 10) === n));
        });
    });
    menu.querySelector('.annotation-cancel').addEventListener('click', closeAnnotationMenu);
    menu.querySelector('.annotation-save').addEventListener('click', async () => {
        const newComment = menu.querySelector('.annotation-comment').value;
        await saveAnnotation(ply, pendingNag, newComment);
        closeAnnotationMenu();
    });

    // Defer the click-outside listener so this click doesn't immediately close us.
    setTimeout(() => document.addEventListener('click', _onDocClickCloseMenu, true), 0);
}

function ensureAnnotationMenuStyle() {
    if (document.getElementById('annotation-menu-style')) return;
    const style = document.createElement('style');
    style.id = 'annotation-menu-style';
    style.textContent = `
        .annotation-menu {
            position: absolute;
            z-index: 200;
            background: #1e2025;
            border: 1px solid #2a2d32;
            border-radius: 7px;
            box-shadow: 0 8px 24px rgba(0,0,0,0.45);
            padding: 0.7rem;
            min-width: 250px;
            display: flex; flex-direction: column; gap: 0.5rem;
        }
        .annotation-menu-title { font-size: 0.8rem; color: #9aa4b1; }
        .annotation-nag-row { display: flex; gap: 0.3rem; flex-wrap: wrap; }
        .nag-btn {
            min-width: 38px; padding: 0.35rem 0.5rem;
            font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
            font-weight: 600; font-size: 0.95rem;
            color: #e0e3e7; background: rgba(255,255,255,0.05);
            border: 1px solid #2a2d32; border-radius: 4px; cursor: pointer;
        }
        .nag-btn:hover { background: rgba(255,255,255,0.1); }
        .nag-btn.active { background: rgba(108,158,224,0.25); border-color: #6c9ee0; color: #f0f3f7; }
        .nag-btn.nag-clear { color: #9aa4b1; }
        .annotation-comment {
            font: inherit; font-size: 0.85rem;
            background: rgba(255,255,255,0.04); color: #f0f3f7;
            border: 1px solid #2a2d32; border-radius: 5px;
            padding: 0.4rem 0.5rem; resize: vertical; min-height: 60px;
        }
        .annotation-menu-actions { display: flex; gap: 0.4rem; justify-content: flex-end; }
        .annotation-menu-actions button {
            padding: 0.35rem 0.7rem;
            font: inherit; font-size: 0.82rem; font-weight: 600;
            border-radius: 5px; cursor: pointer;
            border: 1px solid #2a2d32; background: rgba(255,255,255,0.04); color: #c8cdd4;
        }
        .annotation-menu-actions .primary {
            color: #f0f3f7;
            background: linear-gradient(180deg, #5689c9 0%, #3f6fae 100%);
            border-color: #6c9ee0;
        }
        .move-nag {
            color: #f5cf5e; font-weight: 700; margin-left: 0.15rem;
            font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        }
        .move-comment { margin-left: 0.25rem; cursor: help; opacity: 0.85; }
        .variations-section {
            list-style: none; margin-top: 0.7rem; padding-top: 0.5rem;
            border-top: 1px dashed #2a2d32;
        }
        .variations-header { font-size: 0.78rem; color: #9aa4b1; padding: 0.15rem 0.3rem 0.35rem; }
        .variation-block {
            background: rgba(255,255,255,0.03);
            border-left: 2px solid #5689c9;
            padding: 0.4rem 0.55rem; margin: 0.25rem 0;
            border-radius: 0 4px 4px 0;
        }
        .variation-meta { font-size: 0.74rem; color: #9aa4b1; display: flex; align-items: center; gap: 0.4rem; }
        .variation-meta .variation-del {
            margin-left: auto;
            background: transparent; border: none;
            color: #6f747c; cursor: pointer; font-size: 0.85rem;
            padding: 0 0.25rem;
        }
        .variation-meta .variation-del:hover { color: #e07b7b; }
        .variation-comment { color: #c8cdd4; font-style: italic; }
        .variation-moves {
            font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
            font-size: 0.82rem; color: #c8cdd4; margin-top: 0.2rem;
        }
        .var-move { display: inline-block; margin-right: 0.4rem; }
        .branch-save-btn {
            margin-left: 0.5rem;
            padding: 0.2rem 0.55rem;
            font: inherit; font-size: 0.78rem; font-weight: 600;
            background: rgba(108,158,224,0.2);
            color: #b0d2ff;
            border: 1px solid rgba(108,158,224,0.5);
            border-radius: 4px; cursor: pointer;
        }
        .branch-save-btn:hover { background: rgba(108,158,224,0.35); }
        .branch-save-btn:disabled { opacity: 0.55; cursor: progress; }
    `;
    document.head.appendChild(style);
}

async function saveAnnotation(ply, nag, comment) {
    if (!game) return;
    const body = {};
    if (nag !== null && nag !== undefined) body.nag = nag;
    if (comment !== null && comment !== undefined) body.comment = comment;
    try {
        const r = await fetch(`/api/games/${game.id}/annotations/${ply}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        if (!r.ok) {
            const txt = await r.text();
            alert(`Could not save annotation: ${txt}`);
            return;
        }
        pgnTree = await r.json();
        renderMoves();
    } catch (err) {
        alert(`Error: ${err.message}`);
    }
}

async function deleteVariationApi(varId) {
    if (!game) return;
    if (!confirm('Delete this variation?')) return;
    try {
        const r = await fetch(`/api/games/${game.id}/variations/${varId}`, {
            method: 'DELETE',
        });
        if (!r.ok) {
            alert(`Could not delete: ${await r.text()}`);
            return;
        }
        await refreshPgnTree();
    } catch (err) {
        alert(`Error: ${err.message}`);
    }
}

async function saveBranchAsVariation() {
    if (!branchState || !game) return;
    const ucis = branchState.plies.map(p => p.uci);
    const comment = prompt('Optional comment for this variation', '');
    try {
        const r = await fetch(`/api/games/${game.id}/variations`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                after_ply: branchState.startPly - 1,
                moves_uci: ucis,
                comment: comment || null,
            }),
        });
        if (!r.ok) {
            alert(`Could not save variation: ${await r.text()}`);
            return;
        }
        exitBranch();
        await refreshPgnTree();
    } catch (err) {
        alert(`Error: ${err.message}`);
    }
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
    renderBoardAnnotations();

    document.querySelectorAll('#moves-list li').forEach(li => {
        li.classList.toggle('current', parseInt(li.dataset.ply, 10) === ply);
    });
    const cur = document.querySelector('#moves-list li.current');
    if (cur) cur.scrollIntoView({ block: 'nearest', behavior: 'smooth' });

    document.getElementById('ply-indicator').textContent = `${ply} / ${game.moves.length}`;
    updateEvalBar();
    updateEvalCursor();
    renderDetail();
    analyzeLivePosition();
}

// Live engine on the currently-shown position. Same pattern as
// /explore: depth 12 → 18 → 24, stale-token guard so an old "Deep"
// from a previous ply doesn't overwrite the newer cell. Results land
// in liveAnalysis[ply] and renderDetail picks them up when the saved
// multipv is missing (i.e. the game hasn't been fully analyzed yet).
const LIVE_STAGES = [
    { depth: 12, label: 'Quick' },
    { depth: 18, label: 'Balanced' },
    { depth: 24, label: 'Deep' },
];
const liveAnalysis = new Map();  // ply -> { eval_cp, eval_mate, depth, multipv, stage, isFinal }
let _liveAnalysisToken = 0;

async function analyzeLivePosition() {
    if (!game || currentPly === 0) return;
    const myPly = currentPly;
    const m = game.moves[myPly - 1];
    if (!m) return;
    // If the saved post-game analysis already covers this move, the
    // detail-pane shows that (deeper / multipv 3) — don't spin the
    // engine for nothing.
    if (m.multipv && m.multipv.length) return;
    const fen = m.fen_after;
    const cached = liveAnalysis.get(myPly);
    if (cached && cached.isFinal) return;

    const myToken = ++_liveAnalysisToken;
    for (let i = 0; i < LIVE_STAGES.length; i++) {
        if (myToken !== _liveAnalysisToken) return;
        const stage = LIVE_STAGES[i];
        try {
            const res = await fetch('/api/explore/analyze', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ fen, depth: stage.depth, multipv: 3 }),
            });
            if (!res.ok) return;
            if (myToken !== _liveAnalysisToken) return;
            const data = await res.json();
            liveAnalysis.set(myPly, {
                ...data,
                stage: stage.label,
                isFinal: i === LIVE_STAGES.length - 1,
            });
            if (currentPly === myPly) renderDetail();
        } catch (_err) {
            return;
        }
    }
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

    // Multipv priority: full post-game analysis (saved) wins over the
    // live engine cache — the saved one was run at the user's chosen
    // preset and produces the classification badges. Otherwise fall
    // back to whatever the live ladder has cached for this ply.
    let mpvHtml = '';
    let mpvSource = 'none';      // 'saved' | 'live' | 'none'
    let mpvIsClickable = false;  // only "saved" PVs carry SAN strings we want to click into
    let mpvData = null;
    let mpvDepth = m.eval_depth;
    let mpvStage = null;
    // Prefer multipv_before — alternatives at the position BEFORE this
    // move was played (= what the mover could have chosen instead).
    // m.multipv (after-pos) shows opponent's expected reply, which is
    // not what "what should I have played" asks for.
    if (m.multipv_before && m.multipv_before.length) {
        mpvSource = 'saved';
        mpvIsClickable = true;
        mpvData = m.multipv_before;
    } else if (m.multipv && m.multipv.length) {
        mpvSource = 'saved';
        mpvIsClickable = true;
        mpvData = m.multipv;
    } else {
        const live = liveAnalysis.get(currentPly);
        if (live && live.multipv && live.multipv.length) {
            mpvSource = 'live';
            mpvData = live.multipv;
            mpvDepth = live.depth;
            mpvStage = live.stage;
        }
    }
    if (mpvData) {
        const titleSuffix = mpvSource === 'live'
            ? ` <span class="live-stage${mpvStage === 'Deep' ? '' : ' running'}">${mpvStage}${mpvStage === 'Deep' ? '' : '…'}</span>`
            : '';
        const title = mpvSource === 'live'
            ? `Top engine lines (live, depth ${mpvDepth})${titleSuffix}`
            : 'Top lines (multipv) — click to explore:';
        mpvHtml = `<div class="mpv-block"><div class="mpv-title">${title}</div>`
            + mpvData.map((line, idx) => {
                const v = fmtEval(line.eval_cp, line.eval_mate);
                const pv = line.pv && line.pv.length ? line.pv : (line.pv_san || []);
                const pvText = pv.length ? pv.join(' ') : '';
                const moveLabel = line.move_san || line.move_uci || '';
                const cls = mpvIsClickable ? 'mpv-line clickable' : 'mpv-line';
                return `<div class="${cls}" data-pv-idx="${idx}">
                    <span class="mpv-rank">${idx + 1}.</span>
                    <span class="mpv-move">${moveLabel}</span>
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

    // "Analyze game" button — visible only until the post-game pass has
    // run on this game. Clicking starts the full Stockfish analysis
    // (depth/multipv preset on the backend) and the banner / classification
    // badges populate progressively as positions finish.
    const gameAlreadyAnalyzed = game.moves.some(mv => mv.classification != null);
    const analyzeGameBlock = gameAlreadyAnalyzed
        ? ''
        : `<div class="analyze-game-block">
              <button id="btn-analyze-game" class="analyze-game-btn" type="button">
                  ⚙ Analyze game (best/good/blunder badges)
              </button>
              <div class="muted small">
                  Runs Stockfish on every position. Takes a few seconds; you can keep navigating while it works.
              </div>
           </div>`;
    ensureLiveStageStyle();

    // "Replay from here": spawn a new game seeded with the first `currentPly`
    // moves of this game and let the engine answer. The user is back in the
    // exact position shown on the board — free to try a different line.
    // To re-attempt a specific move, the user navigates one ply back first.
    const replayBlock = `
        <div class="replay-block">
            <button id="btn-replay-here" class="replay-btn" type="button">
                ▶ Replay from this position vs engine
            </button>
            <div class="muted small replay-hint">
                To try a different move on a blunder, step back one ply first.
            </div>
        </div>
    `;
    ensureReplayStyle();

    // Best-move arrow toggle — only useful once analysis is in. Prefer
    // best_move_before_uci (what the mover should have played); fall back
    // to best_move_uci (best response from opponent) if before is missing.
    const haveBest = !!(
        (m.best_move_before_uci && m.best_move_before_uci.length >= 4)
        || (m.best_move_uci && m.best_move_uci.length >= 4)
    );
    const showBestToggle = haveBest
        ? `<label class="best-toggle">
              <input type="checkbox" id="chk-best-arrow" ${showBestMoveArrow ? 'checked' : ''}>
              Show best move arrow
           </label>`
        : '';

    box.innerHTML = `
        <div class="detail-move-line">
            <span class="ply-num">${m.move_number}${m.side === 'w' ? '.' : '...'}</span>
            <span class="move-played cls-${m.classification || 'unknown'}">${escapeHtml(m.san || '')}</span>
            ${cls}
            ${m.by_user ? '<span class="user-tag">you</span>' : ''}
        </div>
        <div class="detail-eval">eval after: <strong>${evalStr}</strong> ${engine}</div>
        ${cpl}
        ${phase}
        ${mpvHtml}
        ${showBestToggle}
        ${analyzeGameBlock}
        ${replayBlock}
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

    const replayBtn = document.getElementById('btn-replay-here');
    if (replayBtn) {
        replayBtn.addEventListener('click', () => replayFromHere(currentPly));
    }

    const analyzeGameBtn = document.getElementById('btn-analyze-game');
    if (analyzeGameBtn) {
        analyzeGameBtn.addEventListener('click', () => {
            analyzeGameBtn.disabled = true;
            analyzeGameBtn.textContent = '⚙ Starting…';
            const id = window.location.pathname.split('/').filter(Boolean).pop();
            ensureAnalyzed(id);
        });
    }

    const bestToggle = document.getElementById('chk-best-arrow');
    if (bestToggle) {
        bestToggle.addEventListener('change', (e) => {
            showBestMoveArrow = e.target.checked;
            localStorage.setItem(SHOW_BEST_KEY, showBestMoveArrow ? '1' : '0');
            renderBoardAnnotations();
        });
    }
}

function ensureLiveStageStyle() {
    if (document.getElementById('live-stage-style')) return;
    const style = document.createElement('style');
    style.id = 'live-stage-style';
    style.textContent = `
        .live-stage {
            display: inline-block;
            margin-left: 0.4rem;
            padding: 0.05rem 0.4rem;
            font-size: 0.72rem;
            color: #9aa4b1;
            border: 1px solid #2a2d32;
            border-radius: 10px;
        }
        .live-stage.running {
            color: #6c9ee0;
            border-color: rgba(108, 158, 224, 0.45);
        }
        .analyze-game-block {
            margin-top: 0.8rem;
            padding-top: 0.7rem;
            border-top: 1px solid #2a2d32;
            display: flex;
            flex-direction: column;
            gap: 0.35rem;
        }
        .analyze-game-btn {
            padding: 0.5rem 0.8rem;
            font: inherit;
            font-size: 0.82rem;
            font-weight: 600;
            color: #f0f3f7;
            background: rgba(255, 255, 255, 0.06);
            border: 1px solid #3a4350;
            border-radius: 6px;
            cursor: pointer;
        }
        .analyze-game-btn:hover { background: rgba(255, 255, 255, 0.1); }
        .analyze-game-btn:disabled { opacity: 0.6; cursor: wait; }
        .best-toggle {
            display: flex;
            align-items: center;
            gap: 0.4rem;
            margin-top: 0.6rem;
            font-size: 0.82rem;
            color: #c8cdd4;
            cursor: pointer;
            user-select: none;
        }
        .best-toggle input { accent-color: #5fb46b; }
    `;
    document.head.appendChild(style);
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
        return `${m.move_number}${m.side === 'w' ? '.' : '...'} (instead of ${escapeHtml(m.san || '')})`;
    })();

    // Branch plies originate from the engine multipv (server-side), not from
    // imported PGN, but the renderer is shared with PGN-driven flows in
    // future variants — escape m.san defensively.
    const pliesHtml = branchState.plies
        .map((p, i) => {
            const idx = i + 1;
            const cls = idx === branchState.position ? 'current' : '';
            return `<span class="branch-ply ${cls}" data-idx="${idx}">${escapeHtml(p.san || '')}</span>`;
        })
        .join(' ');

    banner.innerHTML = `
        <span class="branch-label">↳ Exploring variant from ${moveLabel}:</span>
        <span class="branch-moves">${pliesHtml}</span>
        <button id="btn-branch-prev" title="Prev (←)">◀</button>
        <button id="btn-branch-next" title="Next (→)">▶</button>
        <button id="btn-branch-save" class="branch-save-btn" title="Save as variation">Save variation</button>
        <button id="btn-return" class="btn-return" title="Esc">return to game</button>
    `;

    document.getElementById('btn-return').addEventListener('click', exitBranch);
    document.getElementById('btn-branch-prev').addEventListener('click', () => goToBranch(branchState.position - 1));
    document.getElementById('btn-branch-next').addEventListener('click', () => goToBranch(branchState.position + 1));
    document.getElementById('btn-branch-save').addEventListener('click', () => {
        const btn = document.getElementById('btn-branch-save');
        btn.disabled = true;
        btn.textContent = 'Saving…';
        saveBranchAsVariation();
    });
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

// Coach review text: parse SAN tokens (numbered "13.Bg5", "13...Nf6", or
// standalone "Nf6" when unambiguous) and wrap them in clickable spans that
// seek the board to the matching ply. Mirrors the SAN_PATTERN used by the
// backend validator so we recognize the same tokens the coach is allowed
// to cite.

const SAN_PART = '(?:O-O-O|O-O|[KQRBN][a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN])?[+#]?|[a-h]x[a-h][1-8](?:=[QRBN])?[+#]?)';
const SAN_STANDALONE_RE = new RegExp(`(?:^|[^A-Za-z0-9])(${SAN_PART})(?=\\W|$)`, 'g');
const SAN_NUMBERED_RE = new RegExp(`(\\d+)(\\.{1,3})\\s*(${SAN_PART})`, 'g');

function escapeHtml(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function stripSanDecorations(san) {
    return san.replace(/[!?+#]+$/, '');
}

function buildSanIndexes(moves) {
    const numbered = new Map();
    const sanToPlies = new Map();
    for (const m of moves) {
        if (!m.san) continue;
        numbered.set(`${m.move_number}${m.side}`, m.ply);
        const stripped = stripSanDecorations(m.san);
        if (!sanToPlies.has(stripped)) sanToPlies.set(stripped, []);
        sanToPlies.get(stripped).push(m.ply);
    }
    return { numbered, sanToPlies };
}

function annotateClickableSan(text, moves) {
    if (!moves || !moves.length) return escapeHtml(text);
    const { numbered, sanToPlies } = buildSanIndexes(moves);
    const matches = [];

    // Pass 1: numbered tokens give an exact ply.
    let m;
    SAN_NUMBERED_RE.lastIndex = 0;
    while ((m = SAN_NUMBERED_RE.exec(text)) !== null) {
        const [full, num, dots, san] = m;
        const side = dots === '.' ? 'w' : (dots === '...' ? 'b' : null);
        if (!side) continue;
        const ply = numbered.get(`${num}${side}`);
        if (ply == null) continue;
        const sanStart = m.index + full.length - san.length;
        matches.push({ start: sanStart, end: sanStart + san.length, ply });
    }

    // Pass 2: standalone tokens only when there's exactly one game move
    // with this SAN — otherwise we'd jump to an arbitrary occurrence.
    let s;
    SAN_STANDALONE_RE.lastIndex = 0;
    while ((s = SAN_STANDALONE_RE.exec(text)) !== null) {
        const san = s[1];
        const prefix = s[0].length - san.length;
        const sanStart = s.index + prefix;
        const sanEnd = sanStart + san.length;
        if (matches.some(x => x.start < sanEnd && x.end > sanStart)) {
            SAN_STANDALONE_RE.lastIndex = sanEnd;
            continue;
        }
        const plies = sanToPlies.get(stripSanDecorations(san));
        if (!plies || plies.length !== 1) {
            SAN_STANDALONE_RE.lastIndex = sanEnd;
            continue;
        }
        matches.push({ start: sanStart, end: sanEnd, ply: plies[0] });
        SAN_STANDALONE_RE.lastIndex = sanEnd;
    }

    matches.sort((a, b) => a.start - b.start);

    let html = '';
    let pos = 0;
    for (const mt of matches) {
        if (mt.start < pos) continue;
        html += escapeHtml(text.slice(pos, mt.start));
        html += `<span class="coach-san" data-ply="${mt.ply}">${escapeHtml(text.slice(mt.start, mt.end))}</span>`;
        pos = mt.end;
    }
    html += escapeHtml(text.slice(pos));
    return html;
}

function ensureCoachSanStyle() {
    if (document.getElementById('coach-san-style')) return;
    const style = document.createElement('style');
    style.id = 'coach-san-style';
    style.textContent = `
        .coach-san {
            cursor: pointer;
            color: #6c9ee0;
            text-decoration: underline;
            text-decoration-style: dotted;
            text-underline-offset: 2px;
        }
        .coach-san:hover {
            color: #8fb8ff;
            background: rgba(108, 158, 224, 0.18);
            border-radius: 3px;
        }
    `;
    document.head.appendChild(style);
}

function renderCoachReview(textEl, reviewText) {
    ensureCoachSanStyle();
    textEl.innerHTML = annotateClickableSan(reviewText, game ? game.moves : []);
    textEl.querySelectorAll('.coach-san').forEach(el => {
        el.addEventListener('click', () => goTo(parseInt(el.dataset.ply, 10)));
    });
}

function ensureReplayStyle() {
    if (document.getElementById('replay-style')) return;
    const style = document.createElement('style');
    style.id = 'replay-style';
    style.textContent = `
        .replay-block {
            margin-top: 0.7rem;
            padding-top: 0.7rem;
            border-top: 1px solid #2a2d32;
        }
        .replay-btn {
            display: inline-flex;
            align-items: center;
            gap: 0.35rem;
            padding: 0.45rem 0.8rem;
            font: inherit;
            font-size: 0.82rem;
            font-weight: 600;
            color: #f0f3f7;
            background: linear-gradient(180deg, #5689c9 0%, #3f6fae 100%);
            border: 1px solid #6c9ee0;
            border-radius: 6px;
            cursor: pointer;
            transition: filter 120ms ease;
        }
        .replay-btn:hover { filter: brightness(1.12); }
        .replay-btn:disabled { opacity: 0.6; cursor: wait; }
        .replay-hint {
            margin-top: 0.4rem;
            font-size: 0.72rem;
        }
    `;
    document.head.appendChild(style);
}

async function replayFromHere(uptoPly) {
    if (!game) return;
    const btn = document.getElementById('btn-replay-here');
    const startMoves = game.moves.slice(0, uptoPly).map(m => m.uci).filter(Boolean);
    const norm = normalizeOpponent(game.opponent_type, game.opponent_strength);
    const config = await openStartGameDialog({
        title: `Replay from ply ${uptoPly} / ${game.moves.length}`,
        defaultColor: game.user_color || 'w',
        defaultEngine: norm.engine,
        defaultStrength: norm.strength,
        defaultTier: norm.tier || 'medium',
        confirmLabel: '▶ Start replay',
    });
    if (!config) return;

    const body = { ...config, start_moves: startMoves };
    if (btn) {
        btn.disabled = true;
        btn.textContent = '▶ Starting…';
    }
    try {
        const res = await fetch('/api/games', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        if (!res.ok) throw new Error(await res.text());
        const newGame = await res.json();
        window.location.href = `/?game=${encodeURIComponent(newGame.id)}`;
    } catch (err) {
        if (btn) {
            btn.disabled = false;
            btn.textContent = '▶ Replay from this position vs engine';
        }
        alert('Could not start replay: ' + err.message);
    }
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
        renderCoachReview(text, data.review);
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
        renderCoachReview(text, data.review);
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

// Snap the board to a multiple-of-8 pixel size so chessground's 8 columns
// all render with the same width — otherwise pieces and square boundaries
// can drift by a pixel or two on non-divisible widths.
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

async function load() {
    const id = window.location.pathname.split('/').filter(Boolean).pop();
    try {
        const [resFull, resTree] = await Promise.all([
            fetch(`/api/games/${id}/full`),
            fetch(`/api/games/${id}/pgn-tree`),
        ]);
        if (!resFull.ok) throw new Error(await resFull.text());
        game = await resFull.json();
        // pgn-tree may fail on malformed PGNs; degrade gracefully.
        pgnTree = resTree.ok ? await resTree.json() : { mainline: [], variations: [] };
        renderHeader();
        cg = Chessground(document.getElementById('board'), {
            fen: game.starting_fen,
            orientation: game.user_color === 'w' ? 'white' : 'black',
            viewOnly: true,
            animation: { enabled: true, duration: 200 },
        });
        ensureAnnotationMenuStyle();
        renderMoves();
        renderStats();
        renderEvalGraph();
        goTo(0);
        fitBoard();
        window.addEventListener('resize', fitBoard);
        document.addEventListener('keydown', onKey);
        setupCoachReviewToggle();
        loadExistingReview();

        // The full post-game analysis (best/good/inaccuracy/mistake/blunder
        // for every move) is no longer kicked off automatically — it's
        // gated behind the "Analyze game" button so opening a review is
        // fast and the user pays for compute only when they ask for it.
        // What IS automatic is the live engine on the currently-shown
        // position (top-3 lines, quick → balanced → deep), same UX as
        // /explore — see analyzeLivePosition().
        analyzeLivePosition();
    } catch (err) {
        document.getElementById('detail-pane').innerHTML = `<div class="muted">Error: ${err.message}</div>`;
    }
}

const COACH_COLLAPSED_KEY = 'review.coachReviewCollapsed';

function setupCoachReviewToggle() {
    const block = document.getElementById('coach-review-block');
    if (!block || block.querySelector('.coach-review-toggle')) return;
    const header = block.querySelector('.coach-review-header');
    if (!header) return;

    if (!document.getElementById('coach-review-toggle-style')) {
        const style = document.createElement('style');
        style.id = 'coach-review-toggle-style';
        style.textContent = `
            .coach-review-toggle {
                background: transparent;
                border: none;
                color: #9aa4b1;
                cursor: pointer;
                font-size: 0.9rem;
                padding: 0.1rem 0.35rem;
                margin-right: 0.4rem;
                line-height: 1;
            }
            .coach-review-toggle:hover { color: #f0f3f7; }
            .coach-review-block.collapsed .coach-review-text,
            .coach-review-block.collapsed .coach-review-meta,
            .coach-review-block.collapsed .coach-review-btn {
                display: none !important;
            }
        `;
        document.head.appendChild(style);
    }

    const btn = document.createElement('button');
    btn.className = 'coach-review-toggle';
    btn.type = 'button';
    btn.setAttribute('aria-label', 'Show/hide coach review');

    let collapsed = localStorage.getItem(COACH_COLLAPSED_KEY) === '1';
    function apply() {
        block.classList.toggle('collapsed', collapsed);
        btn.textContent = collapsed ? '▶' : '▼';
        btn.title = collapsed ? 'Show review' : 'Hide review';
    }
    apply();

    btn.addEventListener('click', () => {
        collapsed = !collapsed;
        localStorage.setItem(COACH_COLLAPSED_KEY, collapsed ? '1' : '0');
        apply();
    });

    header.insertBefore(btn, header.firstChild);
}

function showAnalyzeBanner(text) {
    let el = document.getElementById('analyze-banner');
    if (!el) {
        el = document.createElement('div');
        el.id = 'analyze-banner';
        el.className = 'analyze-banner';
        const header = document.querySelector('.moves-pane-header');
        if (header) header.parentNode.insertBefore(el, header.nextSibling);
        else document.body.appendChild(el);
    }
    el.textContent = text;
    el.classList.remove('hidden');
}

function hideAnalyzeBanner() {
    const el = document.getElementById('analyze-banner');
    if (el) el.classList.add('hidden');
}

async function refreshGameData(id) {
    const r = await fetch(`/api/games/${id}/full`);
    if (!r.ok) return;
    game = await r.json();
    renderMoves();
    renderStats();
    renderEvalGraph();
    renderDetail();
    updateEvalBar();
}

async function refreshPgnTree() {
    if (!game) return;
    try {
        const r = await fetch(`/api/games/${game.id}/pgn-tree`);
        if (!r.ok) return;
        pgnTree = await r.json();
        renderMoves();
    } catch (_) { /* keep current tree */ }
}

async function ensureAnalyzed(id) {
    showAnalyzeBanner('Starting Stockfish analysis…');

    // Check existing status first; only POST /analyze if not already running.
    let st;
    try {
        st = await (await fetch(`/api/games/${id}/analyze/status`)).json();
    } catch {
        st = { status: 'none' };
    }
    if (st.status !== 'running') {
        try {
            const r = await fetch(`/api/games/${id}/analyze`, { method: 'POST' });
            if (!r.ok && r.status !== 409) {
                showAnalyzeBanner('Analysis failed: ' + (await r.text()));
                return;
            }
        } catch (err) {
            showAnalyzeBanner('Analysis failed: ' + err.message);
            return;
        }
    }

    // Poll status until completion. Each iteration ~1.5s — analysis of a
    // 40-ply game at Stockfish depth 18 typically takes 30-90s on CPU.
    while (true) {
        await new Promise(r => setTimeout(r, 1500));
        let s;
        try {
            s = await (await fetch(`/api/games/${id}/analyze/status`)).json();
        } catch {
            continue;
        }
        if (s.status === 'running') {
            if (s.total_positions) {
                showAnalyzeBanner(
                    `Analyzing… ${s.analyzed_positions || 0}/${s.total_positions} positions`
                );
            } else {
                showAnalyzeBanner('Analyzing…');
            }
        } else if (s.status === 'completed') {
            await refreshGameData(id);
            hideAnalyzeBanner();
            return;
        } else if (s.status === 'failed') {
            showAnalyzeBanner('Analysis failed: ' + (s.error_message || 'unknown'));
            return;
        }
    }
}

document.getElementById('btn-prev').addEventListener('click', () => goTo(currentPly - 1));
document.getElementById('btn-next').addEventListener('click', () => goTo(currentPly + 1));
document.getElementById('btn-start').addEventListener('click', () => goTo(0));
document.getElementById('btn-end').addEventListener('click', () => goTo(game ? game.moves.length : 0));
document.getElementById('btn-flip').addEventListener('click', () => cg && cg.toggleOrientation());
document.getElementById('btn-coach-review').addEventListener('click', generateReview);

load();
