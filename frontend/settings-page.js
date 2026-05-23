// Settings page — builds the piece-set grid using the data exposed by
// settings.js on `window.gambitPieceSets`. Clicking a card persists the
// choice and updates the highlight.

function build() {
  const api = window.gambitPieceSets;
  if (!api) return;

  const grid = document.getElementById('piece-set-grid');
  const toggle = document.getElementById('piece-set-toggle');
  if (!grid || !toggle) return;

  let current = api.getCurrent();

  function setById(id) {
    return api.PIECE_SETS.find(s => s.id === id) || api.PIECE_SETS[0];
  }

  function renderToggle() {
    const s = setById(current);
    toggle.innerHTML = `
      <div class="piece-thumb">
        <div class="piece-sq light"><img src="/static/pieces/${s.id}/wK.${s.ext}" alt=""></div>
        <div class="piece-sq dark"><img src="/static/pieces/${s.id}/bK.${s.ext}" alt=""></div>
      </div>
      <div class="piece-current-meta">
        <div class="piece-current-label">${s.label}</div>
        <div class="piece-current-hint">click to change</div>
      </div>
      <div class="piece-current-chevron" aria-hidden="true">▾</div>
    `;
  }

  function renderGrid() {
    grid.innerHTML = '';
    for (const s of api.PIECE_SETS) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'piece-card' + (s.id === current ? ' is-active' : '');
      card.dataset.setId = s.id;
      card.innerHTML = `
        <div class="piece-thumb">
          <div class="piece-sq light"><img src="/static/pieces/${s.id}/wK.${s.ext}" alt=""></div>
          <div class="piece-sq dark"><img src="/static/pieces/${s.id}/bK.${s.ext}" alt=""></div>
        </div>
        <div class="piece-name">${s.label}</div>
      `;
      card.addEventListener('click', () => {
        api.setCurrent(s.id);
        current = s.id;
        renderToggle();
        renderGrid();
        closeGrid();
      });
      grid.appendChild(card);
    }
  }

  function openGrid() {
    grid.classList.remove('hidden');
    toggle.setAttribute('aria-expanded', 'true');
  }
  function closeGrid() {
    grid.classList.add('hidden');
    toggle.setAttribute('aria-expanded', 'false');
  }

  toggle.addEventListener('click', () => {
    if (grid.classList.contains('hidden')) openGrid();
    else closeGrid();
  });

  renderToggle();
  renderGrid();
}

function buildPresetPicker() {
  const api = window.gambitAnalysisPreset;
  if (!api) return;
  const grid = document.getElementById('analysis-preset-grid');
  if (!grid) return;

  const current = api.getAnalysisPreset();
  grid.querySelectorAll('input[name="analysis-preset"]').forEach(input => {
    input.checked = input.value === current;
    input.addEventListener('change', () => {
      if (input.checked) api.setAnalysisPreset(input.value);
    });
  });
}

async function buildLLMSettings() {
  const root = document.getElementById('llm-settings');
  if (!root) return;
  const providerSel = document.getElementById('llm-provider');
  const modelInput = document.getElementById('llm-model');
  const keyInput = document.getElementById('llm-key');
  const keyHint = document.getElementById('llm-key-hint');
  const keyRow = document.getElementById('llm-key-row');
  const languageSel = document.getElementById('llm-language');
  const status = document.getElementById('llm-status');
  const btnSave = document.getElementById('llm-save');
  const btnTest = document.getElementById('llm-test');

  let cfg = null;
  let defaults = {};
  let modelsByProvider = {};

  function refreshKeyHint() {
    const isOllama = providerSel.value === 'ollama';
    keyRow.style.display = isOllama ? 'none' : '';
    if (cfg && providerSel.value === cfg.provider && cfg.api_key_set) {
      keyHint.textContent = `(saved: ${cfg.api_key_preview})`;
    } else {
      keyHint.textContent = isOllama ? '' : '(required)';
    }
  }

  function refreshModelOptions(preferred) {
    // Rebuild the <option> list for the current provider. If `preferred`
    // is supplied and isn't in the known list, prepend it so we don't
    // silently drop a model the user previously saved.
    const opts = [...(modelsByProvider[providerSel.value] || [])];
    if (preferred && !opts.includes(preferred)) {
      opts.unshift(preferred);
    }
    modelInput.innerHTML = '';
    for (const m of opts) {
      const o = document.createElement('option');
      o.value = m;
      o.textContent = m;
      modelInput.appendChild(o);
    }
    const fallback = defaults[providerSel.value] || opts[0] || '';
    modelInput.value = preferred || fallback;
  }

  async function reload() {
    status.textContent = 'Loading…';
    try {
      const res = await fetch('/api/settings/llm');
      cfg = await res.json();
      defaults = cfg.default_models || {};
      modelsByProvider = cfg.models_by_provider || {};
      providerSel.value = cfg.provider;
      refreshModelOptions(cfg.model || defaults[cfg.provider]);
      keyInput.value = '';
      if (languageSel) languageSel.value = cfg.coach_language || 'en';
      refreshKeyHint();
      status.textContent = `Active: ${cfg.active_model}`;
    } catch (err) {
      status.textContent = `Load failed: ${err.message}`;
    }
  }

  providerSel.addEventListener('change', () => {
    refreshModelOptions(defaults[providerSel.value]);
    refreshKeyHint();
  });
  modelInput.addEventListener('change', refreshKeyHint);

  btnSave.addEventListener('click', async () => {
    btnSave.disabled = true;
    status.textContent = 'Saving…';
    try {
      const body = {
        provider: providerSel.value,
        model: modelInput.value || null,
        api_key: keyInput.value || null,
        coach_language: languageSel ? languageSel.value : null,
      };
      const res = await fetch('/api/settings/llm', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const t = await res.text();
        status.textContent = `Save failed: ${t}`;
        return;
      }
      cfg = await res.json();
      keyInput.value = '';
      refreshKeyHint();
      status.textContent = `Saved. Active: ${cfg.active_model}`;
    } catch (err) {
      status.textContent = `Save error: ${err.message}`;
    } finally {
      btnSave.disabled = false;
    }
  });

  btnTest.addEventListener('click', async () => {
    btnTest.disabled = true;
    status.textContent = 'Testing…';
    try {
      // Test what's CURRENTLY in the form (not the saved/active config) so
      // the user can validate a key before saving.
      const body = {
        provider: providerSel.value,
        model: modelInput.value || null,
        api_key: keyInput.value || null,
      };
      const res = await fetch('/api/settings/llm/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (data.ok) {
        status.textContent = `OK (${data.model}): "${(data.sample || '').replace(/\s+/g, ' ')}"`;
      } else {
        status.textContent = `Test failed (${data.model}): ${data.error}`;
      }
    } catch (err) {
      status.textContent = `Test error: ${err.message}`;
    } finally {
      btnTest.disabled = false;
    }
  });

  await reload();
}

function buildAll() {
  build();
  buildPresetPicker();
  buildLLMSettings();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', buildAll, { once: true });
} else {
  buildAll();
}
