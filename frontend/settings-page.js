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

async function buildIngestAccounts() {
  const chesscomInput = document.getElementById('chesscom-username');
  const lichessInput = document.getElementById('lichess-username');
  const tokenInput = document.getElementById('lichess-token');
  const btnSave = document.getElementById('ingest-save');
  const btnSyncCC = document.getElementById('sync-chesscom');
  const btnSyncLI = document.getElementById('sync-lichess');
  const status = document.getElementById('ingest-status');
  if (!chesscomInput || !lichessInput || !btnSave || !status) return;

  let tokenSet = false;

  function setStatus(msg) { status.textContent = msg; }

  function describeProgress(p) {
    const skipped = (p.games_skipped_bot || 0) + (p.games_skipped_dup || 0)
                  + (p.games_skipped_other || 0);
    return `${p.games_imported || 0} imported, ${skipped} skipped`
         + (p.warnings && p.warnings.length ? ` (${p.warnings.length} warnings)` : '');
  }

  async function reload() {
    setStatus('Loading…');
    try {
      const res = await fetch('/api/settings/ingest-accounts');
      const cfg = await res.json();
      chesscomInput.value = cfg.chesscom_username || '';
      lichessInput.value = cfg.lichess_username || '';
      tokenSet = !!cfg.lichess_token_set;
      tokenInput.placeholder = tokenSet
        ? 'token stored — leave empty to keep'
        : 'optional, for rate-limit bypass';
      const lastBits = [];
      if (cfg.chesscom_last_synced)
        lastBits.push(`chess.com: ${new Date(cfg.chesscom_last_synced).toLocaleString()}`);
      if (cfg.lichess_last_synced)
        lastBits.push(`lichess: ${new Date(cfg.lichess_last_synced).toLocaleString()}`);
      setStatus(lastBits.length ? `Last synced — ${lastBits.join(' · ')}` : 'No sync yet.');
    } catch (err) {
      setStatus(`Load failed: ${err.message}`);
    }
  }

  btnSave.addEventListener('click', async () => {
    btnSave.disabled = true;
    setStatus('Saving…');
    try {
      const body = {
        chesscom_username: chesscomInput.value,
        lichess_username: lichessInput.value,
        // null = keep existing; user typed something = overwrite
        lichess_token: tokenInput.value || null,
      };
      const res = await fetch('/api/settings/ingest-accounts', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        setStatus(`Save failed: ${await res.text()}`);
        return;
      }
      tokenInput.value = '';
      await reload();
      setStatus('Saved.');
    } catch (err) {
      setStatus(`Save error: ${err.message}`);
    } finally {
      btnSave.disabled = false;
    }
  });

  // Polling-based progress so the user sees imported counts live while
  // the background task runs. Stops once status leaves 'running'.
  async function pollSync(provider, username) {
    const url = `/api/ingest/${provider}/status?username=${encodeURIComponent(username)}`;
    while (true) {
      await new Promise(r => setTimeout(r, 1500));
      try {
        const res = await fetch(url);
        if (!res.ok) {
          setStatus(`${provider}: status check failed (${res.status})`);
          return;
        }
        const p = await res.json();
        setStatus(`${provider} sync (${p.status}): ${describeProgress(p)}`);
        if (p.status === 'completed' || p.status === 'failed') {
          if (p.status === 'completed') await reload();
          return;
        }
      } catch (err) {
        setStatus(`${provider}: polling error ${err.message}`);
        return;
      }
    }
  }

  async function startSync(provider, btn, usernameInput) {
    const username = usernameInput.value.trim();
    if (!username) {
      setStatus(`Enter your ${provider} username first.`);
      return;
    }
    btn.disabled = true;
    setStatus(`${provider} sync starting…`);
    try {
      const body = { username };
      if (provider === 'lichess') {
        // Limit recent imports for the "Sync" button so first-time users
        // don't accidentally pull years of games at 5 req/s.
        body.max_games = 200;
        // Token: form value if typed, otherwise let the server fall back
        // to the saved one.
        if (tokenInput.value) body.token = tokenInput.value;
      }
      const res = await fetch(`/api/ingest/${provider}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const t = await res.text();
        setStatus(`${provider} sync rejected: ${t}`);
        return;
      }
      await pollSync(provider, username);
    } catch (err) {
      setStatus(`${provider} sync error: ${err.message}`);
    } finally {
      btn.disabled = false;
    }
  }

  btnSyncCC.addEventListener('click', () => startSync('chesscom', btnSyncCC, chesscomInput));
  btnSyncLI.addEventListener('click', () => startSync('lichess', btnSyncLI, lichessInput));

  await reload();
}


function buildAll() {
  build();
  buildPresetPicker();
  buildLLMSettings();
  buildIngestAccounts();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', buildAll, { once: true });
} else {
  buildAll();
}
