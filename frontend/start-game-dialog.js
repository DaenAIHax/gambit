// Shared "Start game" dialog. Renders a modal with color / opponent /
// strength pickers, returns the chosen config as a body fragment ready
// to POST /api/games. Used by:
//   - openings.js  → "Play this →"
//   - review.js    → "Replay from this position vs engine"
//   - train.js     → "▶ Replay vs engine"
//
// All three entry points used to ship a hard-coded opponent (the one from
// the source game or the one selected in a top-of-page form). Surfacing a
// modal lets the user override per-launch without losing the convenient
// default.

export function openStartGameDialog(opts = {}) {
    const {
        title = 'Start game',
        defaultColor = 'w',
        defaultEngine = 'stockfish',
        defaultStrength = null,
        defaultTier = 'medium',
        confirmLabel = 'Start',
    } = opts;

    ensureDialogStyle();

    return new Promise((resolve) => {
        const overlay = document.createElement('div');
        overlay.className = 'sgd-overlay';
        overlay.innerHTML = `
            <div class="sgd-card" role="dialog" aria-modal="true">
                <h3 class="sgd-title">${escapeHtml(title)}</h3>
                <label class="sgd-row">
                    <span>Play as</span>
                    <select class="sgd-color">
                        <option value="w">White</option>
                        <option value="b">Black</option>
                    </select>
                </label>
                <label class="sgd-row">
                    <span>Opponent</span>
                    <select class="sgd-engine">
                        <option value="stockfish">Stockfish</option>
                        <option value="maia">Maia (humanlike)</option>
                        <option value="leela">Leela</option>
                    </select>
                </label>
                <label class="sgd-row sgd-strength-row">
                    <span class="sgd-strength-label">UCI elo</span>
                    <input class="sgd-strength" type="number" min="800" max="3200" placeholder="optional">
                </label>
                <label class="sgd-row sgd-tier-row" style="display:none;">
                    <span>Tier</span>
                    <select class="sgd-tier">
                        <option value="small">Small</option>
                        <option value="medium">Medium</option>
                        <option value="big">Big</option>
                    </select>
                </label>
                <div class="sgd-actions">
                    <button type="button" class="sgd-cancel">Cancel</button>
                    <button type="button" class="sgd-start">${escapeHtml(confirmLabel)}</button>
                </div>
            </div>
        `;
        document.body.appendChild(overlay);

        const $color = overlay.querySelector('.sgd-color');
        const $engine = overlay.querySelector('.sgd-engine');
        const $strength = overlay.querySelector('.sgd-strength');
        const $tier = overlay.querySelector('.sgd-tier');
        const $strengthRow = overlay.querySelector('.sgd-strength-row');
        const $tierRow = overlay.querySelector('.sgd-tier-row');
        const $strengthLabel = overlay.querySelector('.sgd-strength-label');

        $color.value = defaultColor === 'b' ? 'b' : 'w';
        $engine.value = ['stockfish', 'maia', 'leela'].includes(defaultEngine) ? defaultEngine : 'stockfish';
        if (defaultStrength != null) $strength.value = defaultStrength;
        if (defaultTier) $tier.value = defaultTier;

        function updateEngineUI() {
            const eng = $engine.value;
            if (eng === 'leela') {
                $strengthRow.style.display = 'none';
                $tierRow.style.display = '';
            } else {
                $strengthRow.style.display = '';
                $tierRow.style.display = 'none';
                $strengthLabel.textContent = eng === 'maia' ? 'Rating' : 'UCI elo';
            }
        }
        updateEngineUI();
        $engine.addEventListener('change', updateEngineUI);

        let done = false;
        function finish(value) {
            if (done) return;
            done = true;
            document.removeEventListener('keydown', onKey);
            overlay.remove();
            resolve(value);
        }
        function onKey(e) {
            if (e.key === 'Escape') finish(null);
            else if (e.key === 'Enter') confirm();
        }
        function confirm() {
            const eng = $engine.value;
            const out = {
                user_color: $color.value,
                opponent_engine: eng,
            };
            if (eng === 'leela') {
                out.opponent_tier = $tier.value;
            } else {
                const s = parseInt($strength.value, 10);
                if (!Number.isNaN(s)) out.opponent_strength = s;
            }
            finish(out);
        }

        overlay.querySelector('.sgd-cancel').addEventListener('click', () => finish(null));
        overlay.querySelector('.sgd-start').addEventListener('click', confirm);
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) finish(null);
        });
        document.addEventListener('keydown', onKey);
        setTimeout(() => overlay.querySelector('.sgd-start').focus(), 0);
    });
}

// Map a Game.opponent_type label ("stockfish" / "maia-1500" / "leela-medium")
// back to the NewGameRequest fields the API expects.
export function normalizeOpponent(opponentType, opponentStrength) {
    if (!opponentType) return { engine: 'stockfish', strength: opponentStrength, tier: null };
    const parts = String(opponentType).split('-');
    const engine = parts[0].toLowerCase();
    if (engine === 'leela') {
        return { engine: 'leela', strength: null, tier: parts[1] || 'medium' };
    }
    if (engine === 'maia' || engine === 'stockfish') {
        // maia labels carry the rating in the suffix; opponent_strength
        // already holds the numeric value in the API response, so we
        // prefer that — but fall back to the suffix when the response
        // didn't include it (older rows).
        const fromSuffix = parseInt(parts[1], 10);
        return {
            engine,
            strength: opponentStrength != null
                ? opponentStrength
                : Number.isNaN(fromSuffix) ? null : fromSuffix,
            tier: null,
        };
    }
    return { engine: 'stockfish', strength: opponentStrength, tier: null };
}

function ensureDialogStyle() {
    if (document.getElementById('sgd-style')) return;
    const style = document.createElement('style');
    style.id = 'sgd-style';
    style.textContent = `
        .sgd-overlay {
            position: fixed;
            inset: 0;
            background: rgba(0, 0, 0, 0.6);
            display: flex;
            align-items: center;
            justify-content: center;
            z-index: 1000;
        }
        .sgd-card {
            min-width: 340px;
            max-width: 92vw;
            padding: 1.2rem 1.4rem;
            background: #1c1f24;
            border: 1px solid #2a2d32;
            border-radius: 10px;
            color: #f0f3f7;
            box-shadow: 0 12px 40px rgba(0, 0, 0, 0.45);
            font: inherit;
        }
        .sgd-title {
            margin: 0 0 1rem 0;
            font-size: 1.02rem;
            font-weight: 600;
        }
        .sgd-row {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 0.6rem;
            margin: 0.55rem 0;
            font-size: 0.88rem;
            color: #c8cdd4;
        }
        .sgd-row select,
        .sgd-row input {
            min-width: 170px;
            padding: 0.4rem 0.55rem;
            background: rgba(255, 255, 255, 0.05);
            border: 1px solid #2a2d32;
            color: #f0f3f7;
            border-radius: 4px;
            font: inherit;
        }
        .sgd-row select:focus,
        .sgd-row input:focus {
            outline: none;
            border-color: #6c9ee0;
        }
        .sgd-actions {
            display: flex;
            gap: 0.5rem;
            justify-content: flex-end;
            margin-top: 1rem;
        }
        .sgd-actions button {
            padding: 0.5rem 1rem;
            font: inherit;
            font-weight: 600;
            font-size: 0.85rem;
            border-radius: 6px;
            cursor: pointer;
            border: 1px solid #2a2d32;
        }
        .sgd-cancel {
            color: #9aa4b1;
            background: transparent;
        }
        .sgd-cancel:hover {
            color: #c8cdd4;
            border-color: #3a4350;
        }
        .sgd-start {
            color: #f0f3f7;
            background: linear-gradient(180deg, #5689c9 0%, #3f6fae 100%);
            border-color: #6c9ee0;
        }
        .sgd-start:hover { filter: brightness(1.12); }
    `;
    document.head.appendChild(style);
}

function escapeHtml(s) {
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
