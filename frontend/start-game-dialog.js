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

// Mirror of backend AVAILABLE_RATINGS / AVAILABLE_TIERS — both Maia and
// Leela accept only these discrete values, so we surface them as a
// dropdown instead of letting the user type a free-form number that the
// API would reject.
const MAIA_RATINGS = [1100, 1200, 1300, 1400, 1500, 1600, 1700, 1800, 1900];
const LEELA_TIERS = [
    { value: 'small', label: 'Small (CPU-friendly)' },
    { value: 'medium', label: 'Medium' },
    { value: 'big', label: 'Big · BT4 (slow on CPU)' },
];
// Stockfish accepts any UCI_Elo in [1320, 3190] but a curated ladder
// matches how the user actually thinks about strength.
const STOCKFISH_LEVELS = [
    { value: '', label: 'Full strength (no cap)' },
    { value: '1320', label: '1320 — weakest' },
    { value: '1500', label: '1500' },
    { value: '1800', label: '1800' },
    { value: '2100', label: '2100' },
    { value: '2400', label: '2400' },
    { value: '2700', label: '2700' },
    { value: '3000', label: '3000' },
];

function snapToNumeric(value, options) {
    if (value == null) return null;
    let best = options[0];
    let bestDiff = Math.abs(value - best);
    for (const v of options) {
        const d = Math.abs(value - v);
        if (d < bestDiff) { best = v; bestDiff = d; }
    }
    return best;
}

// Cache the engines-status response across dialog opens (saves a round
// trip when the user opens "Start game" multiple times in a session).
let _enginesStatusPromise = null;
function fetchEnginesStatus() {
    if (!_enginesStatusPromise) {
        _enginesStatusPromise = fetch('/api/analysis/engines')
            .then(r => r.ok ? r.json() : null)
            .catch(() => null);
    }
    return _enginesStatusPromise;
}

async function applyEngineGating($engine, $hint, onChange) {
    const status = await fetchEnginesStatus();
    if (!status) return;  // backend unreachable — leave everything enabled
    const missing = [];
    for (const opt of $engine.querySelectorAll('option[data-needs]')) {
        const needs = opt.dataset.needs;
        const ok = !!status[needs];
        opt.disabled = !ok;
        if (!ok) {
            opt.textContent = opt.textContent.replace(/ \(not installed\)$/, '') + ' (not installed)';
            missing.push(needs);
        }
    }
    // If the default selection ended up disabled, snap to stockfish.
    if ($engine.selectedOptions[0]?.disabled) {
        $engine.value = 'stockfish';
        onChange && onChange();
    }
    if (missing.length) {
        $hint.style.display = '';
        $hint.innerHTML =
            `${missing.map(m => m === 'maia' ? 'Maia' : 'Leela').join(' / ')} not installed. ` +
            `<a href="https://github.com/DaenAIHax/mrblunder#engine-pack" target="_blank" rel="noreferrer">How to enable them</a>.`;
    }
}

function snapToStockfishLevel(value) {
    if (value == null) return '';
    const numeric = STOCKFISH_LEVELS
        .map(l => l.value)
        .filter(v => v !== '')
        .map(v => parseInt(v, 10));
    return String(snapToNumeric(value, numeric));
}

// Preset time controls. `initial`+`increment` in seconds; null = untimed.
// Each preset's value is `"initial,increment"` (or "untimed" / "custom")
// so the select round-trips cleanly via string compare.
const TIME_PRESETS = [
    { value: 'untimed',  label: 'Untimed' },
    { value: '60,0',     label: 'Bullet · 1+0' },
    { value: '120,1',    label: 'Bullet · 2+1' },
    { value: '180,0',    label: 'Blitz · 3+0' },
    { value: '180,2',    label: 'Blitz · 3+2' },
    { value: '300,0',    label: 'Blitz · 5+0' },
    { value: '300,3',    label: 'Blitz · 5+3' },
    { value: '600,0',    label: 'Rapid · 10+0' },
    { value: '600,5',    label: 'Rapid · 10+5' },
    { value: '900,10',   label: 'Rapid · 15+10' },
    { value: '1800,0',   label: 'Classical · 30+0' },
    { value: '1800,20',  label: 'Classical · 30+20' },
    { value: 'custom',   label: 'Custom…' },
];

export function openStartGameDialog(opts = {}) {
    const {
        title = 'Start game',
        defaultColor = 'w',
        defaultEngine = 'stockfish',
        defaultStrength = null,
        defaultTier = 'medium',
        confirmLabel = 'Start',
        defaultTimePreset = '180,2',  // 3+2 blitz — sensible warm-up default
    } = opts;

    ensureDialogStyle();

    return new Promise((resolve) => {
        const overlay = document.createElement('div');
        overlay.className = 'sgd-overlay';
        const stockfishOptions = STOCKFISH_LEVELS
            .map(l => `<option value="${l.value}">${escapeHtml(l.label)}</option>`)
            .join('');
        const maiaOptions = MAIA_RATINGS
            .map(r => `<option value="${r}">${r}</option>`)
            .join('');
        const leelaOptions = LEELA_TIERS
            .map(t => `<option value="${t.value}">${escapeHtml(t.label)}</option>`)
            .join('');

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
                        <option value="maia" data-needs="maia">Maia (humanlike)</option>
                        <option value="leela" data-needs="leela">Leela</option>
                    </select>
                </label>
                <div class="sgd-engine-hint" style="display:none; font-size:0.78rem; opacity:0.75; margin-top:-0.6rem;"></div>
                <label class="sgd-row sgd-stockfish-row">
                    <span>Stockfish strength</span>
                    <select class="sgd-stockfish">${stockfishOptions}</select>
                </label>
                <label class="sgd-row sgd-maia-row" style="display:none;">
                    <span>Maia level</span>
                    <select class="sgd-maia">${maiaOptions}</select>
                </label>
                <label class="sgd-row sgd-leela-row" style="display:none;">
                    <span>Leela network</span>
                    <select class="sgd-leela">${leelaOptions}</select>
                </label>
                <label class="sgd-row">
                    <span>Time control</span>
                    <select class="sgd-time">${
                        TIME_PRESETS.map(p =>
                            `<option value="${escapeHtml(p.value)}">${escapeHtml(p.label)}</option>`
                        ).join('')
                    }</select>
                </label>
                <div class="sgd-time-custom-row" style="display:none; grid-column: 1 / -1;">
                    <div style="display:flex; gap:0.5rem; align-items:center; padding-left: 9rem; font-size:0.85rem;">
                        <input class="sgd-time-init" type="number" min="0" step="5" placeholder="Initial (sec)" style="width:9rem;">
                        <span>+</span>
                        <input class="sgd-time-inc" type="number" min="0" step="1" placeholder="Increment (sec)" style="width:9rem;">
                    </div>
                </div>
                <div class="sgd-actions">
                    <button type="button" class="sgd-cancel">Cancel</button>
                    <button type="button" class="sgd-start">${escapeHtml(confirmLabel)}</button>
                </div>
            </div>
        `;
        document.body.appendChild(overlay);

        const $color = overlay.querySelector('.sgd-color');
        const $engine = overlay.querySelector('.sgd-engine');
        const $stockfish = overlay.querySelector('.sgd-stockfish');
        const $maia = overlay.querySelector('.sgd-maia');
        const $leela = overlay.querySelector('.sgd-leela');
        const $stockfishRow = overlay.querySelector('.sgd-stockfish-row');
        const $maiaRow = overlay.querySelector('.sgd-maia-row');
        const $leelaRow = overlay.querySelector('.sgd-leela-row');

        $color.value = defaultColor === 'b' ? 'b' : 'w';
        $engine.value = ['stockfish', 'maia', 'leela'].includes(defaultEngine) ? defaultEngine : 'stockfish';

        // Snap the inherited strength to the nearest level the engine actually
        // accepts. The source game may have been played at e.g. maia-1645
        // (legacy) or stockfish with arbitrary UCI elo — show the closest valid pick.
        if (defaultEngine === 'maia' && defaultStrength != null) {
            $maia.value = String(snapToNumeric(defaultStrength, MAIA_RATINGS));
        } else {
            $maia.value = '1500';
        }
        if (defaultEngine === 'stockfish') {
            $stockfish.value = snapToStockfishLevel(defaultStrength);
        } else {
            $stockfish.value = '';
        }
        $leela.value = LEELA_TIERS.some(t => t.value === defaultTier) ? defaultTier : 'medium';

        function updateEngineUI() {
            const eng = $engine.value;
            $stockfishRow.style.display = eng === 'stockfish' ? '' : 'none';
            $maiaRow.style.display = eng === 'maia' ? '' : 'none';
            $leelaRow.style.display = eng === 'leela' ? '' : 'none';
        }
        updateEngineUI();
        $engine.addEventListener('change', updateEngineUI);

        const $time = overlay.querySelector('.sgd-time');
        const $timeCustomRow = overlay.querySelector('.sgd-time-custom-row');
        const $timeInit = overlay.querySelector('.sgd-time-init');
        const $timeInc = overlay.querySelector('.sgd-time-inc');
        $time.value = TIME_PRESETS.some(p => p.value === defaultTimePreset)
            ? defaultTimePreset
            : '180,2';
        function updateTimeUI() {
            $timeCustomRow.style.display = $time.value === 'custom' ? '' : 'none';
        }
        updateTimeUI();
        $time.addEventListener('change', updateTimeUI);

        // Disable opponent options whose engine isn't installed in this
        // Mr Blunder instance (Maia/Leela are off in the lean Stockfish-only
        // Docker build until the user runs the engine-pack installer).
        const $hint = overlay.querySelector('.sgd-engine-hint');
        applyEngineGating($engine, $hint, () => {
            // If gating snapped us off an unavailable choice, refresh the row visibility.
            updateEngineUI();
        });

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
            if (eng === 'maia') {
                out.opponent_strength = parseInt($maia.value, 10);
            } else if (eng === 'leela') {
                out.opponent_tier = $leela.value;
            } else {
                // stockfish: empty value = full strength = leave opponent_strength unset
                const v = $stockfish.value;
                if (v) out.opponent_strength = parseInt(v, 10);
            }
            // Time control: serialise "initial,increment" presets or
            // pull from the custom inputs. Untimed leaves both fields
            // unset so the backend keeps the legacy untimed code path.
            const tv = $time.value;
            if (tv === 'custom') {
                const init = parseInt($timeInit.value, 10);
                const inc = parseInt($timeInc.value, 10);
                if (Number.isFinite(init) && init > 0) {
                    out.time_initial_seconds = init;
                    out.time_increment_seconds = Number.isFinite(inc) && inc >= 0 ? inc : 0;
                }
            } else if (tv && tv !== 'untimed') {
                const [initStr, incStr] = tv.split(',');
                out.time_initial_seconds = parseInt(initStr, 10);
                out.time_increment_seconds = parseInt(incStr, 10);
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
            min-width: 360px;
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
            min-width: 200px;
            padding: 0.4rem 0.55rem;
            background-color: #1c1f24;
            color: #f0f3f7;
            border: 1px solid #2a2d32;
            border-radius: 4px;
            font: inherit;
        }
        .sgd-row select option,
        .sgd-row select optgroup {
            background-color: #1c1f24;
            color: #f0f3f7;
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
