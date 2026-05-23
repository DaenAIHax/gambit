// Train page — catalog of past mistakes, each one replayable against the
// engine from the exact pre-blunder position. Replaces the previous
// one-shot puzzle drill: instead of guessing a single best move, the user
// gets the position back into a live game where they can try anything.

import { Chessground } from 'https://esm.sh/chessground@9.0.4';
import { Chess } from 'https://esm.sh/chess.js@1.0.0';
import { openStartGameDialog, normalizeOpponent } from '/static/start-game-dialog.js';

let lastQuery = null;

function $(id) { return document.getElementById(id); }

function fenAfterUci(ucis) {
    const chess = new Chess();
    for (const uci of ucis || []) {
        try {
            chess.move({
                from: uci.slice(0, 2),
                to: uci.slice(2, 4),
                promotion: uci.slice(4) || undefined,
            });
        } catch {
            break;
        }
    }
    return chess.fen();
}

function createMiniBoard(host, fen, orientation = 'white') {
    host.classList.add('cg-wrap', 'mini-board');
    Chessground(host, {
        fen,
        orientation,
        viewOnly: true,
        coordinates: false,
        animation: { enabled: false },
        drawable: { enabled: false },
    });
}

function ensureCatalogStyle() {
    if (document.getElementById('catalog-style')) return;
    const style = document.createElement('style');
    style.id = 'catalog-style';
    style.textContent = `
        .catalog-header {
            display: flex;
            justify-content: space-between;
            align-items: center;
            margin-bottom: 0.9rem;
            gap: 1rem;
        }
        .catalog-list {
            display: grid;
            grid-template-columns: repeat(auto-fill, minmax(360px, 1fr));
            gap: 0.8rem;
        }
        .catalog-card {
            display: flex;
            gap: 0.9rem;
            padding: 0.85rem 1rem;
            background: rgba(255, 255, 255, 0.03);
            border: 1px solid #2a2d32;
            border-radius: 8px;
            transition: border-color 120ms ease, background 120ms ease;
        }
        .catalog-card-body {
            flex: 1;
            display: flex;
            flex-direction: column;
            gap: 0.45rem;
            min-width: 0;
        }
        .mini-board {
            width: 130px;
            height: 130px;
            flex: 0 0 130px;
            border-radius: 4px;
            overflow: hidden;
        }
        .catalog-card:hover {
            border-color: #3a4350;
            background: rgba(255, 255, 255, 0.05);
        }
        .catalog-card-move {
            display: flex;
            align-items: baseline;
            gap: 0.5rem;
            font-size: 1.05rem;
        }
        .catalog-card-move .ply {
            color: #9aa4b1;
            font-variant-numeric: tabular-nums;
        }
        .catalog-card-move .san {
            font-weight: 700;
        }
        .catalog-card-cls {
            font-size: 0.72rem;
            font-weight: 600;
            text-transform: uppercase;
            letter-spacing: 0.04em;
            padding: 0.1rem 0.45rem;
            border-radius: 3px;
        }
        .catalog-card-cls.blunder { background: #d96c6c; color: #1a1a1a; }
        .catalog-card-cls.mistake { background: #e08840; color: #1a1a1a; }
        .catalog-card-cls.inaccuracy { background: #d4a44b; color: #1a1a1a; }
        .catalog-card-meta {
            font-size: 0.78rem;
            color: #9aa4b1;
            line-height: 1.45;
        }
        .catalog-card-meta strong { color: #c8cdd4; font-weight: 600; }
        .catalog-card-actions {
            display: flex;
            gap: 0.4rem;
            margin-top: 0.3rem;
        }
        .catalog-replay-btn {
            display: inline-flex;
            align-items: center;
            gap: 0.3rem;
            padding: 0.4rem 0.7rem;
            font: inherit;
            font-size: 0.8rem;
            font-weight: 600;
            color: #f0f3f7;
            background: linear-gradient(180deg, #5689c9 0%, #3f6fae 100%);
            border: 1px solid #6c9ee0;
            border-radius: 6px;
            cursor: pointer;
            transition: filter 120ms ease;
            flex: 1;
        }
        .catalog-replay-btn:hover { filter: brightness(1.12); }
        .catalog-replay-btn:disabled { opacity: 0.6; cursor: wait; }
        .catalog-review-link {
            display: inline-flex;
            align-items: center;
            padding: 0.4rem 0.7rem;
            font-size: 0.8rem;
            color: #9aa4b1;
            text-decoration: none;
            border: 1px solid #2a2d32;
            border-radius: 6px;
        }
        .catalog-review-link:hover {
            color: #c8cdd4;
            border-color: #3a4350;
        }
        .catalog-empty {
            padding: 1.5rem;
            color: #9aa4b1;
            text-align: center;
            border: 1px dashed #2a2d32;
            border-radius: 8px;
        }
    `;
    document.head.appendChild(style);
}

async function loadOpeningOptions() {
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
        // catalog is optional; user can still search "Any opening"
    }
}

function readSetup() {
    const classifications = [];
    if ($('cls-blunder').checked) classifications.push('blunder');
    if ($('cls-mistake').checked) classifications.push('mistake');
    if ($('cls-inaccuracy').checked) classifications.push('inaccuracy');
    return {
        eco: $('setup-eco').value || null,
        phase: $('setup-phase').value || null,
        classifications,
        limit: Math.max(1, Math.min(100, parseInt($('setup-limit').value, 10) || 30)),
    };
}

function buildCatalogUrl(q) {
    const p = new URLSearchParams();
    if (q.eco) p.set('eco', q.eco);
    if (q.phase) p.set('phase', q.phase);
    p.set('limit', String(q.limit));
    for (const c of q.classifications) {
        p.append('classifications', c);
    }
    return `/api/training/catalog/replays?${p.toString()}`;
}

function formatDate(iso) {
    try {
        return new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: '2-digit' });
    } catch {
        return iso;
    }
}

function renderCatalogItem(item) {
    const dot = item.side === 'w' ? '.' : '...';
    const cpl = item.centipawn_loss != null ? ` · −${item.centipawn_loss}cp` : '';
    const ecoLabel = item.source_eco
        ? `${item.source_eco} — ${item.source_opening || 'unnamed'}`
        : 'unclassified';
    const oppLabel = item.opponent_strength != null
        ? `${item.opponent_type} ${item.opponent_strength}`
        : item.opponent_type;
    const userColorLabel = item.user_color === 'w' ? 'White' : 'Black';

    const card = document.createElement('div');
    card.className = 'catalog-card';
    card.innerHTML = `
        <div class="mini-board-host"></div>
        <div class="catalog-card-body">
            <div class="catalog-card-move">
                <span class="ply">${item.move_number}${dot}</span>
                <span class="san">${item.san}</span>
                <span class="catalog-card-cls ${item.classification}">${item.classification}${cpl}</span>
            </div>
            <div class="catalog-card-meta">
                <strong>${ecoLabel}</strong><br>
                You ${userColorLabel} vs ${oppLabel} · ${formatDate(item.played_at)}
            </div>
            <div class="catalog-card-actions">
                <button class="catalog-replay-btn" type="button">▶ Replay vs engine</button>
                <a class="catalog-review-link" href="/games/${encodeURIComponent(item.game_id)}">Open review</a>
            </div>
        </div>
    `;
    card.querySelector('.catalog-replay-btn').addEventListener('click', (e) => {
        replayCatalogItem(item, e.currentTarget);
    });
    const host = card.querySelector('.mini-board-host');
    createMiniBoard(host, fenAfterUci(item.uci_prefix), item.user_color === 'b' ? 'black' : 'white');
    return card;
}

// Distinguish "no games analyzed yet" (the user hasn't run the post-game
// analysis on anything) from "filter matched 0 rows". The catalog of
// openings is the cheap signal: if that's empty, no game has any
// classified moves on record.
let _haveAnyAnalyzed = null;
async function haveAnyAnalyzedGames() {
    if (_haveAnyAnalyzed !== null) return _haveAnyAnalyzed;
    try {
        const res = await fetch('/api/training/catalog/openings');
        if (!res.ok) return (_haveAnyAnalyzed = false);
        const rows = await res.json();
        return (_haveAnyAnalyzed = rows.length > 0);
    } catch {
        return (_haveAnyAnalyzed = false);
    }
}

async function renderCatalog(items) {
    const list = $('catalog-list');
    list.innerHTML = '';
    if (!items.length) {
        const empty = document.createElement('div');
        empty.className = 'catalog-empty';
        const hasAny = await haveAnyAnalyzedGames();
        if (!hasAny) {
            empty.innerHTML = `
                <strong>No analyzed games yet.</strong><br>
                Train surfaces your past blunders and mistakes — but those
                only exist after Stockfish has reviewed your games. Open
                <a href="/games">All games</a> and click <em>Analizza</em>
                on the games you want to drill from.
            `;
        } else {
            empty.textContent = 'No matching positions for these filters. Loosen them, or analyze more games.';
        }
        list.appendChild(empty);
        $('catalog-summary').textContent = '0 positions found';
        return;
    }
    $('catalog-summary').textContent = `${items.length} position${items.length === 1 ? '' : 's'} found`;
    for (const item of items) {
        list.appendChild(renderCatalogItem(item));
    }
}

async function findPositions() {
    const q = readSetup();
    lastQuery = q;
    $('setup-error').textContent = '';
    $('btn-find').disabled = true;
    $('btn-find').textContent = 'Searching…';
    try {
        const res = await fetch(buildCatalogUrl(q));
        if (!res.ok) throw new Error(await res.text());
        const items = await res.json();
        $('setup-pane').classList.add('hidden');
        $('catalog-pane').classList.remove('hidden');
        renderCatalog(items);
    } catch (err) {
        $('setup-error').textContent = 'Search failed: ' + err.message;
    } finally {
        $('btn-find').disabled = false;
        $('btn-find').textContent = 'Find positions';
    }
}

async function replayCatalogItem(item, btn) {
    const norm = normalizeOpponent(item.opponent_type, item.opponent_strength);
    const dot = item.side === 'w' ? '.' : '...';
    const config = await openStartGameDialog({
        title: `Replay ${item.move_number}${dot} ${item.san}`,
        defaultColor: item.user_color || 'w',
        defaultEngine: norm.engine,
        defaultStrength: norm.strength,
        defaultTier: norm.tier || 'medium',
        confirmLabel: '▶ Start replay',
    });
    if (!config) return;

    const body = {
        ...config,
        start_moves: Array.isArray(item.uci_prefix) ? item.uci_prefix : [],
    };
    const originalLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = '▶ Starting…';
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
        btn.disabled = false;
        btn.textContent = originalLabel;
        alert('Could not start replay: ' + err.message);
    }
}

function backToSetup() {
    $('catalog-pane').classList.add('hidden');
    $('setup-pane').classList.remove('hidden');
}

document.addEventListener('DOMContentLoaded', () => {
    ensureCatalogStyle();
    loadOpeningOptions();
    $('btn-find').addEventListener('click', findPositions);
    $('btn-back-to-setup').addEventListener('click', backToSetup);
});
