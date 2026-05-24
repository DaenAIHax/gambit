// Global piece-set applicator. Reads the chosen set from localStorage and
// sets `data-piece-set` on <body> so the piece sprites (driven by
// pieces.css) pick up the right SVGs. The full picker UI lives in
// /settings (settings.html + settings-page.js) — this file is loaded by
// every page just to apply the saved choice.

const PIECE_SETS = [
  { id: 'maestro',     label: 'Maestro',     ext: 'svg' },
  { id: 'merida',      label: 'Merida',      ext: 'svg' },
  { id: 'cburnett',    label: 'Cburnett',    ext: 'svg' },
  { id: 'alpha',       label: 'Alpha',       ext: 'svg' },
  { id: 'anarcandy',   label: 'Anarcandy',   ext: 'svg' },
  { id: 'caliente',    label: 'Caliente',    ext: 'svg' },
  { id: 'california',  label: 'California',  ext: 'svg' },
  { id: 'cardinal',    label: 'Cardinal',    ext: 'svg' },
  { id: 'celtic',      label: 'Celtic',      ext: 'svg' },
  { id: 'chess7',      label: 'Chess7',      ext: 'svg' },
  { id: 'chessnut',    label: 'Chessnut',    ext: 'svg' },
  { id: 'companion',   label: 'Companion',   ext: 'svg' },
  { id: 'cooke',       label: 'Cooke',       ext: 'svg' },
  { id: 'disguised',   label: 'Disguised',   ext: 'svg' },
  { id: 'dubrovny',    label: 'Dubrovny',    ext: 'svg' },
  { id: 'fantasy',     label: 'Fantasy',     ext: 'svg' },
  { id: 'firi',        label: 'Firi',        ext: 'svg' },
  { id: 'fresca',      label: 'Fresca',      ext: 'svg' },
  { id: 'gioco',       label: 'Gioco',       ext: 'svg' },
  { id: 'governor',    label: 'Governor',    ext: 'svg' },
  { id: 'horsey',      label: 'Horsey',      ext: 'svg' },
  { id: 'icpieces',    label: 'IC Pieces',   ext: 'svg' },
  { id: 'kiwen-suwi',  label: 'Kiwen Suwi',  ext: 'svg' },
  { id: 'kosal',       label: 'Kosal',       ext: 'svg' },
  { id: 'leipzig',     label: 'Leipzig',     ext: 'svg' },
  { id: 'letter',      label: 'Letter',      ext: 'svg' },
  { id: 'monarchy',    label: 'Monarchy',    ext: 'webp' },
  { id: 'mpchess',     label: 'MPChess',     ext: 'svg' },
  { id: 'pirouetti',   label: 'Pirouetti',   ext: 'svg' },
  { id: 'pixel',       label: 'Pixel',       ext: 'svg' },
  { id: 'reillycraig', label: 'Reillycraig', ext: 'svg' },
  { id: 'rhosgfx',     label: 'Rhosgfx',     ext: 'svg' },
  { id: 'riohacha',    label: 'Riohacha',    ext: 'svg' },
  { id: 'shahi-ivory-brown', label: 'Shahi Ivory', ext: 'svg' },
  { id: 'shapes',      label: 'Shapes',      ext: 'svg' },
  { id: 'spatial',     label: 'Spatial',     ext: 'svg' },
  { id: 'staunty',     label: 'Staunty',     ext: 'svg' },
  { id: 'tatiana',     label: 'Tatiana',     ext: 'svg' },
  { id: 'xkcd',        label: 'xkcd',        ext: 'svg' },
];

const DEFAULT_SET = 'maestro';
const LS_KEY = 'mrblunder.pieceSet';

function getCurrent() {
  return localStorage.getItem(LS_KEY) || DEFAULT_SET;
}

function setCurrent(id) {
  localStorage.setItem(LS_KEY, id);
  document.body.dataset.pieceSet = id;
}

function apply() {
  document.body.dataset.pieceSet = getCurrent();
}

// expose to the settings page (settings-page.js reads these)
window.gambitPieceSets = { PIECE_SETS, getCurrent, setCurrent, DEFAULT_SET };

// --- Analysis preset (Quick / Balanced / Deep) ---
// Persisted in localStorage; read by app.js when triggering /api/games/:id/analyze.
// Server falls back to its own default when the value is missing or unknown,
// so we keep this list loose.
const ANALYSIS_PRESETS = ['quick', 'balanced', 'deep'];
const DEFAULT_PRESET = 'balanced';
const PRESET_LS_KEY = 'mrblunder.analysisPreset';

function getAnalysisPreset() {
  const v = localStorage.getItem(PRESET_LS_KEY);
  return ANALYSIS_PRESETS.includes(v) ? v : DEFAULT_PRESET;
}
function setAnalysisPreset(p) {
  if (!ANALYSIS_PRESETS.includes(p)) return;
  localStorage.setItem(PRESET_LS_KEY, p);
}
window.gambitAnalysisPreset = { ANALYSIS_PRESETS, DEFAULT_PRESET, getAnalysisPreset, setAnalysisPreset };

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', apply, { once: true });
} else {
  apply();
}
