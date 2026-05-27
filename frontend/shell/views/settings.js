// Settings view — full port of the legacy /settings page to the new shell.
//
// Four sections, all driven by the same backends/localStorage the legacy
// page used so nothing rebuilds. window.gambitPieceSets and
// window.gambitAnalysisPreset come from /static/settings.js, which is
// loaded by app-shell.html.

import { h, Fragment } from "preact";
import { useEffect, useState } from "preact/hooks";

export function SettingsView() {
    return h("div", { class: "settings-view" },
        h(PieceSetCard),
        h(CoachLLMCard),
        h(ConnectAccountsCard),
        h(AnalysisPresetCard),
    );
}

function describeProgress(p) {
    const skipped = (p.games_skipped_bot || 0)
                  + (p.games_skipped_dup || 0)
                  + (p.games_skipped_other || 0);
    return `${p.games_imported || 0} imported, ${skipped} skipped`
         + (p.warnings && p.warnings.length ? ` (${p.warnings.length} warnings)` : "")
         + (p.error ? ` — ${p.error}` : "");
}

function ConnectAccountsCard() {
    const [loaded, setLoaded] = useState(false);
    const [showBrowse, setShowBrowse] = useState(false);
    const [chesscom, setChesscom] = useState("");
    const [lichess, setLichess] = useState("");
    const [tokenInput, setTokenInput] = useState("");
    const [tokenSet, setTokenSet] = useState(false);
    const [lastChesscom, setLastChesscom] = useState(null);
    const [lastLichess, setLastLichess] = useState(null);
    const [status, setStatus] = useState("Loading…");
    const [busy, setBusy] = useState(null); // "save" | "chesscom" | "lichess" | null

    async function reload() {
        try {
            const res = await fetch("/api/settings/ingest-accounts");
            const cfg = await res.json();
            setChesscom(cfg.chesscom_username || "");
            setLichess(cfg.lichess_username || "");
            setTokenSet(!!cfg.lichess_token_set);
            setLastChesscom(cfg.chesscom_last_synced || null);
            setLastLichess(cfg.lichess_last_synced || null);
            const bits = [];
            if (cfg.chesscom_last_synced)
                bits.push(`chess.com: ${new Date(cfg.chesscom_last_synced).toLocaleString()}`);
            if (cfg.lichess_last_synced)
                bits.push(`lichess: ${new Date(cfg.lichess_last_synced).toLocaleString()}`);
            setStatus(bits.length ? `Last synced — ${bits.join(" · ")}` : "No sync yet.");
            setLoaded(true);
        } catch (err) {
            setStatus(`Load failed: ${err.message}`);
        }
    }

    useEffect(() => { reload(); }, []);

    async function save() {
        setBusy("save");
        setStatus("Saving…");
        try {
            const body = {
                chesscom_username: chesscom,
                lichess_username: lichess,
                lichess_token: tokenInput || null,
            };
            const res = await fetch("/api/settings/ingest-accounts", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
            });
            if (!res.ok) {
                setStatus(`Save failed: ${await res.text()}`);
                return;
            }
            setTokenInput("");
            await reload();
            setStatus("Saved.");
        } catch (err) {
            setStatus(`Save error: ${err.message}`);
        } finally {
            setBusy(null);
        }
    }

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
                if (p.status === "completed" || p.status === "failed") {
                    if (p.status === "completed") await reload();
                    return;
                }
            } catch (err) {
                setStatus(`${provider}: polling error ${err.message}`);
                return;
            }
        }
    }

    async function startSync(provider) {
        const username = (provider === "chesscom" ? chesscom : lichess).trim();
        if (!username) {
            setStatus(`Enter your ${provider} username first.`);
            return;
        }
        setBusy(provider);
        setStatus(`${provider} sync starting…`);
        try {
            const body = { username };
            if (provider === "lichess") {
                body.max_games = 200;
                if (tokenInput) body.token = tokenInput;
            }
            const res = await fetch(`/api/ingest/${provider}`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
            });
            if (!res.ok) {
                setStatus(`${provider} sync rejected: ${await res.text()}`);
                return;
            }
            await pollSync(provider, username);
        } catch (err) {
            setStatus(`${provider} sync error: ${err.message}`);
        } finally {
            setBusy(null);
        }
    }

    return h("section", { class: "table-card" },
        h("div", { class: "table-card-header" },
            h("h2", null, "Connect accounts"),
            h("div", { class: "table-card-meta" },
                "Sync your games from Chess.com and Lichess. Public games only; ",
                "no OAuth required. Lichess API token is optional — needed only to ",
                "bypass the shared rate limit on big syncs. Tokens stay local and ",
                "are never sent to Lichess for write actions.",
            ),
        ),
        h("div", { class: "llm-settings" },
            h("label", { class: "llm-row" },
                h("span", null, "Chess.com username"),
                h("input", {
                    type: "text",
                    autocomplete: "off",
                    placeholder: "your-chesscom-handle",
                    value: chesscom,
                    onInput: (e) => setChesscom(e.target.value),
                    disabled: !loaded,
                }),
            ),
            h("label", { class: "llm-row" },
                h("span", null, "Lichess username"),
                h("input", {
                    type: "text",
                    autocomplete: "off",
                    placeholder: "your-lichess-handle",
                    value: lichess,
                    onInput: (e) => setLichess(e.target.value),
                    disabled: !loaded,
                }),
            ),
            h("label", { class: "llm-row" },
                h("span", null, "Lichess API token ",
                    h("em", { class: "muted" }, "(optional)")),
                h("input", {
                    type: "password",
                    autocomplete: "off",
                    placeholder: tokenSet
                        ? "token stored — leave empty to keep"
                        : "optional, for rate-limit bypass",
                    value: tokenInput,
                    onInput: (e) => setTokenInput(e.target.value),
                    disabled: !loaded,
                }),
            ),
            h("div", { class: "llm-actions" },
                h("button", {
                    type: "button",
                    onClick: save,
                    disabled: busy !== null || !loaded,
                }, "Save"),
                h("button", {
                    type: "button",
                    onClick: () => startSync("chesscom"),
                    disabled: busy !== null || !loaded,
                }, "Sync Chess.com"),
                h("button", {
                    type: "button",
                    onClick: () => setShowBrowse(true),
                    disabled: busy !== null || !loaded || !chesscom.trim(),
                    title: chesscom.trim()
                        ? "Pick which Chess.com games to import"
                        : "Enter your Chess.com username first",
                }, "Browse Chess.com…"),
                h("button", {
                    type: "button",
                    onClick: () => startSync("lichess"),
                    disabled: busy !== null || !loaded,
                }, "Sync Lichess"),
            ),
            h("div", { class: "llm-status muted" }, status),
        ),
        showBrowse
            ? h(ChesscomBrowseDialog, {
                username: chesscom.trim(),
                onClose: () => setShowBrowse(false),
                onDone: (msg) => {
                    setShowBrowse(false);
                    if (msg) setStatus(msg);
                },
            })
            : null,
    );
}


function monthLabel(year, month) {
    const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
                   "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return `${names[month - 1]} ${year}`;
}

function formatDate(epochSec) {
    if (!epochSec) return "—";
    const d = new Date(epochSec * 1000);
    return d.toLocaleDateString(undefined,
        { month: "short", day: "numeric", year: "numeric" });
}

function ChesscomBrowseDialog({ username, onClose, onDone }) {
    const [months, setMonths] = useState(null);   // [{year, month}, ...]
    const [picked, setPicked] = useState(null);   // {year, month}
    const [games, setGames] = useState(null);     // [{url, ...}]
    const [loadingMonths, setLoadingMonths] = useState(false);
    const [loadingGames, setLoadingGames] = useState(false);
    const [error, setError] = useState(null);
    const [selectedUrls, setSelectedUrls] = useState(() => new Set());
    const [importing, setImporting] = useState(false);
    const [importStatus, setImportStatus] = useState(null);

    useEffect(() => {
        let cancelled = false;
        (async () => {
            setLoadingMonths(true);
            setError(null);
            try {
                const r = await fetch(
                    `/api/ingest/chesscom/archives?username=${encodeURIComponent(username)}`);
                if (!r.ok) throw new Error(await r.text());
                const data = await r.json();
                if (cancelled) return;
                setMonths(data.months || []);
                if (data.months && data.months.length) {
                    setPicked(data.months[0]);
                }
            } catch (e) {
                if (!cancelled) setError(`Could not list months: ${e.message}`);
            } finally {
                if (!cancelled) setLoadingMonths(false);
            }
        })();
        return () => { cancelled = true; };
    }, [username]);

    useEffect(() => {
        if (!picked) return;
        let cancelled = false;
        (async () => {
            setLoadingGames(true);
            setError(null);
            setGames(null);
            setSelectedUrls(new Set());
            try {
                const url = `/api/ingest/chesscom/preview?`
                    + `username=${encodeURIComponent(username)}`
                    + `&year=${picked.year}&month=${picked.month}`;
                const r = await fetch(url);
                if (!r.ok) throw new Error(await r.text());
                const data = await r.json();
                if (cancelled) return;
                setGames(data.games || []);
            } catch (e) {
                if (!cancelled) setError(`Could not load games: ${e.message}`);
            } finally {
                if (!cancelled) setLoadingGames(false);
            }
        })();
        return () => { cancelled = true; };
    }, [picked, username]);

    function toggleAll() {
        if (!games) return;
        setSelectedUrls(prev => {
            if (prev.size === games.length) return new Set();
            return new Set(games.map(g => g.url));
        });
    }

    function toggleOne(url) {
        setSelectedUrls(prev => {
            const next = new Set(prev);
            if (next.has(url)) next.delete(url); else next.add(url);
            return next;
        });
    }

    async function startImport() {
        if (!picked || selectedUrls.size === 0) return;
        setImporting(true);
        setImportStatus(`Importing ${selectedUrls.size}…`);
        try {
            const r = await fetch("/api/ingest/chesscom/import-selected", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    username,
                    year: picked.year,
                    month: picked.month,
                    urls: [...selectedUrls],
                }),
            });
            if (!r.ok) {
                setImportStatus(`Rejected: ${await r.text()}`);
                setImporting(false);
                return;
            }
            // Poll status until done.
            while (true) {
                await new Promise(res => setTimeout(res, 1200));
                const sr = await fetch(
                    `/api/ingest/chesscom/status?username=${encodeURIComponent(username)}`);
                if (!sr.ok) {
                    setImportStatus(`status check failed (${sr.status})`);
                    break;
                }
                const p = await sr.json();
                setImportStatus(`${p.status}: ${describeProgress(p)}`);
                if (p.status === "completed" || p.status === "failed") {
                    if (p.status === "completed") {
                        onDone(`Imported ${p.games_imported} of `
                            + `${selectedUrls.size} selected.`);
                    }
                    break;
                }
            }
        } catch (e) {
            setImportStatus(`error: ${e.message}`);
        } finally {
            setImporting(false);
        }
    }

    const allChecked = games && games.length > 0
        && selectedUrls.size === games.length;
    const selectAllLabel = allChecked ? "Deselect all" : "Select all";

    return h("div", {
        class: "modal-overlay",
        onClick: (e) => { if (e.target === e.currentTarget) onClose(); },
    },
        h("div", { class: "modal-card chesscom-browse-modal" },
            h("header", { class: "modal-head" },
                h("h2", null, "Browse Chess.com — ", username),
                h("button", {
                    type: "button",
                    class: "modal-close",
                    onClick: onClose,
                    "aria-label": "Close",
                }, "×"),
            ),
            h("section", { class: "modal-section browse-controls" },
                h("label", null,
                    h("span", { class: "muted small" }, "Month: "),
                    h("select", {
                        disabled: !months || loadingMonths,
                        value: picked
                            ? `${picked.year}-${picked.month}`
                            : "",
                        onChange: (e) => {
                            const [y, m] = e.target.value.split("-").map(Number);
                            setPicked({ year: y, month: m });
                        },
                    },
                        loadingMonths
                            ? h("option", null, "loading…")
                            : (months || []).map(mm => h("option", {
                                key: `${mm.year}-${mm.month}`,
                                value: `${mm.year}-${mm.month}`,
                            }, monthLabel(mm.year, mm.month))),
                    ),
                ),
                games && games.length > 0
                    ? h("button", {
                        type: "button",
                        class: "browse-select-all",
                        onClick: toggleAll,
                    }, selectAllLabel)
                    : null,
                h("span", { class: "muted small browse-count" },
                    games
                        ? `${games.length} games · ${selectedUrls.size} selected`
                        : ""),
            ),
            h("section", { class: "modal-section browse-list" },
                error
                    ? h("p", { class: "muted" }, error)
                    : loadingGames
                        ? h("p", { class: "muted" }, "Loading games…")
                        : games == null
                            ? h("p", { class: "muted" }, "Pick a month.")
                            : games.length === 0
                                ? h("p", { class: "muted" }, "No games this month.")
                                : h("table", { class: "browse-games" },
                                    h("thead", null,
                                        h("tr", null,
                                            h("th"),
                                            h("th", null, "Date"),
                                            h("th", null, "Color"),
                                            h("th", null, "Opponent"),
                                            h("th", null, "Rating"),
                                            h("th", null, "TC"),
                                            h("th", null, "Result"),
                                            h("th", null, "ECO"),
                                        ),
                                    ),
                                    h("tbody", null,
                                        ...games.map(g => h("tr", {
                                            key: g.url,
                                            class: selectedUrls.has(g.url)
                                                ? "selected" : "",
                                            onClick: () => toggleOne(g.url),
                                        },
                                            h("td", null,
                                                h("input", {
                                                    type: "checkbox",
                                                    checked: selectedUrls.has(g.url),
                                                    onChange: () => toggleOne(g.url),
                                                    onClick: (e) => e.stopPropagation(),
                                                }),
                                            ),
                                            h("td", null, formatDate(g.end_time)),
                                            h("td", null,
                                                g.user_color === "w" ? "White" : "Black"),
                                            h("td", null, g.opponent || "—"),
                                            h("td", null,
                                                g.opponent_rating != null
                                                    ? g.opponent_rating : "—"),
                                            h("td", null,
                                                g.time_class || g.time_control || "—"),
                                            h("td", null, g.result || "—"),
                                            h("td", null, g.eco || "—"),
                                        )),
                                    ),
                                ),
            ),
            h("footer", { class: "modal-foot browse-foot" },
                h("span", { class: "muted small" }, importStatus || ""),
                h("div", { class: "browse-foot-actions" },
                    h("button", {
                        type: "button",
                        class: "bulk-btn-ghost",
                        onClick: onClose,
                        disabled: importing,
                    }, "Close"),
                    h("button", {
                        type: "button",
                        onClick: startImport,
                        disabled: importing || selectedUrls.size === 0,
                    }, importing
                        ? "Importing…"
                        : `Import ${selectedUrls.size} selected`),
                ),
            ),
        ),
    );
}

// ---------------------------------------------------------------------------
// Piece set picker — uses window.gambitPieceSets (settings.js) so the
// localStorage shape and `data-piece-set` body attribute stay in sync with
// the legacy page. The list of 40+ sets is the source of truth there;
// we never duplicate it.
// ---------------------------------------------------------------------------

function PieceSetCard() {
    const api = typeof window !== "undefined" ? window.gambitPieceSets : null;
    const [current, setCurrent] = useState(api ? api.getCurrent() : null);
    const [open, setOpen] = useState(false);

    if (!api) {
        return h("section", { class: "table-card" },
            h("div", { class: "table-card-header" },
                h("h2", null, "Piece set"),
                h("div", { class: "muted" },
                    "settings.js not loaded; piece picker unavailable."),
            ),
        );
    }

    const setById = (id) => api.PIECE_SETS.find((s) => s.id === id)
        || api.PIECE_SETS[0];
    const cur = setById(current);

    function pick(id) {
        api.setCurrent(id);
        setCurrent(id);
        setOpen(false);
    }

    return h("section", { class: "table-card" },
        h("div", { class: "table-card-header" },
            h("h2", null, "Piece set"),
            h("div", { class: "table-card-meta" },
                "Choose how the pieces look. Stored in your browser; applies on every page."),
        ),
        h("div", { class: "piece-set-picker" },
            h("button", {
                type: "button",
                class: "piece-set-current",
                "aria-expanded": open ? "true" : "false",
                onClick: () => setOpen((v) => !v),
            },
                h("div", { class: "piece-thumb" },
                    h("div", { class: "piece-sq light" },
                        h("img", { src: `/static/pieces/${cur.id}/wK.${cur.ext}`, alt: "" }),
                    ),
                    h("div", { class: "piece-sq dark" },
                        h("img", { src: `/static/pieces/${cur.id}/bK.${cur.ext}`, alt: "" }),
                    ),
                ),
                h("div", { class: "piece-current-meta" },
                    h("div", { class: "piece-current-label" }, cur.label),
                    h("div", { class: "piece-current-hint" }, "click to change"),
                ),
                h("div", { class: "piece-current-chevron", "aria-hidden": "true" }, "▾"),
            ),
            open
                ? h("div", { class: "piece-set-grid" },
                    ...api.PIECE_SETS.map((s) => h("button", {
                        key: s.id,
                        type: "button",
                        class: "piece-card" + (s.id === current ? " is-active" : ""),
                        onClick: () => pick(s.id),
                    },
                        h("div", { class: "piece-thumb" },
                            h("div", { class: "piece-sq light" },
                                h("img", { src: `/static/pieces/${s.id}/wK.${s.ext}`, alt: "" }),
                            ),
                            h("div", { class: "piece-sq dark" },
                                h("img", { src: `/static/pieces/${s.id}/bK.${s.ext}`, alt: "" }),
                            ),
                        ),
                        h("div", { class: "piece-name" }, s.label),
                    )),
                )
                : null,
        ),
    );
}


// ---------------------------------------------------------------------------
// Coach LLM — provider/model/key/language editor + test connection.
// Backed by /api/settings/llm (GET/PUT) + /api/settings/llm/test (POST).
// ---------------------------------------------------------------------------

function CoachLLMCard() {
    const [cfg, setCfg] = useState(null);
    const [provider, setProvider] = useState("");
    const [model, setModel] = useState("");
    const [apiKey, setApiKey] = useState("");
    const [language, setLanguage] = useState("en");
    const [status, setStatus] = useState("Loading…");
    const [busy, setBusy] = useState(false);

    async function reload() {
        setStatus("Loading…");
        try {
            const res = await fetch("/api/settings/llm");
            if (!res.ok) throw new Error(await res.text());
            const data = await res.json();
            setCfg(data);
            setProvider(data.provider);
            setModel(data.model || data.default_models[data.provider] || "");
            setApiKey("");
            setLanguage(data.coach_language || "en");
            setStatus(`Active model: ${data.active_model || "(none)"}`);
        } catch (err) {
            setStatus(`Load failed: ${err.message || err}`);
        }
    }

    useEffect(() => { reload(); }, []);

    if (!cfg) {
        return h("section", { class: "table-card" },
            h("div", { class: "table-card-header" }, h("h2", null, "Coach LLM")),
            h("div", { class: "llm-status muted" }, status),
        );
    }

    const isOllama = provider === "ollama";
    const savedKeyHint =
        provider === cfg.provider && cfg.api_key_set
            ? `(saved: ${cfg.api_key_preview})`
            : (isOllama ? "" : "(required)");

    // Models for the selected provider, plus the currently-saved one if
    // it's outside the canonical list (so we don't silently drop it).
    const modelOptions = (() => {
        const opts = [...(cfg.models_by_provider[provider] || [])];
        if (model && !opts.includes(model)) opts.unshift(model);
        return opts;
    })();

    function onProviderChange(p) {
        setProvider(p);
        setModel(cfg.default_models[p] || "");
    }

    async function save() {
        if (busy) return;
        setBusy(true);
        setStatus("Saving…");
        try {
            const res = await fetch("/api/settings/llm", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    provider,
                    model,
                    api_key: apiKey || null,
                    coach_language: language,
                }),
            });
            if (!res.ok) throw new Error(await res.text());
            const data = await res.json();
            setCfg(data);
            setApiKey("");
            setStatus(`Saved. Active model: ${data.active_model || "(none)"}`);
        } catch (err) {
            setStatus(`Save failed: ${err.message || err}`);
        } finally { setBusy(false); }
    }

    async function test() {
        if (busy) return;
        setBusy(true);
        setStatus("Testing…");
        try {
            const res = await fetch("/api/settings/llm/test", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    provider,
                    model,
                    api_key: apiKey || null,
                }),
            });
            const data = await res.json();
            if (data.ok) {
                setStatus(`OK — ${data.model} replied: ${(data.sample || "").trim().slice(0, 80)}`);
            } else {
                setStatus(`Test failed: ${data.error || "unknown"}`);
            }
        } catch (err) {
            setStatus(`Test failed: ${err.message || err}`);
        } finally { setBusy(false); }
    }

    return h("section", { class: "table-card" },
        h("div", { class: "table-card-header" },
            h("h2", null, "Coach LLM"),
            h("div", { class: "table-card-meta" },
                "Which model writes the in-game hints and post-game reviews. ",
                "Anthropic Claude Haiku and Gemini 2.5 Flash answer in ~1-3s; ",
                "Ollama is local but slower (good for offline play).",
            ),
        ),
        h("div", { class: "llm-settings" },
            h("label", { class: "llm-row" },
                h("span", null, "Provider"),
                h("select", {
                    value: provider,
                    onChange: (e) => onProviderChange(e.target.value),
                },
                    ...cfg.providers.map((p) => h("option", { key: p, value: p },
                        ({
                            anthropic: "Anthropic Claude",
                            gemini: "Google Gemini",
                            openai: "OpenAI",
                            ollama: "Ollama (local)",
                        })[p] || p,
                    )),
                ),
            ),
            h("label", { class: "llm-row" },
                h("span", null, "Model"),
                h("select", {
                    value: model,
                    onChange: (e) => setModel(e.target.value),
                },
                    ...modelOptions.map((m) => h("option", { key: m, value: m }, m)),
                ),
            ),
            isOllama ? null : h("label", { class: "llm-row" },
                h("span", null,
                    "API key ",
                    h("em", { class: "muted" }, savedKeyHint),
                ),
                h("input", {
                    type: "password",
                    placeholder: "leave empty to keep existing",
                    value: apiKey,
                    onInput: (e) => setApiKey(e.target.value),
                }),
            ),
            h("label", { class: "llm-row" },
                h("span", null,
                    "Coach language ",
                    h("em", { class: "muted" }, "(LLM output)"),
                ),
                h("select", {
                    value: language,
                    onChange: (e) => setLanguage(e.target.value),
                },
                    ...cfg.languages.map((l) => h("option", { key: l, value: l },
                        l === "en" ? "English" : l === "it" ? "Italiano" : l,
                    )),
                ),
            ),
            h("div", { class: "llm-actions" },
                h("button", {
                    type: "button",
                    disabled: busy,
                    onClick: save,
                }, "Save"),
                h("button", {
                    type: "button",
                    disabled: busy,
                    onClick: test,
                }, "Test connection"),
            ),
            h("div", { class: "llm-status muted" }, status),
        ),
    );
}


// ---------------------------------------------------------------------------
// Game analysis preset — picks Stockfish depth + multipv for "Analyze game".
// Persisted in localStorage via window.gambitAnalysisPreset (settings.js)
// so app.js reads the same value when posting to /api/games/:id/analyze.
// ---------------------------------------------------------------------------

const PRESET_INFO = [
    { value: "quick",    label: "Quick",    meta: "depth 15 · multipv 2 · ~5-10 s per 40-move game" },
    { value: "balanced", label: "Balanced", meta: "depth 18 · multipv 3 · ~15-30 s per 40-move game",
      defaultBadge: true },
    { value: "deep",     label: "Deep",     meta: "depth 25 · multipv 3 · several minutes per game" },
];

function AnalysisPresetCard() {
    const api = typeof window !== "undefined" ? window.gambitAnalysisPreset : null;
    const [current, setCurrent] = useState(api ? api.getAnalysisPreset() : "balanced");

    function pick(value) {
        if (api) api.setAnalysisPreset(value);
        setCurrent(value);
    }

    return h("section", { class: "table-card" },
        h("div", { class: "table-card-header" },
            h("h2", null, "Game analysis quality"),
            h("div", { class: "table-card-meta" },
                "Controls Stockfish depth + parallelism for \"Analyze game\". ",
                "Higher quality = slower.",
            ),
        ),
        h("div", { class: "analysis-preset-grid" },
            ...PRESET_INFO.map((p) => h("label", {
                key: p.value,
                class: "preset-card" + (current === p.value ? " is-active" : ""),
            },
                h("input", {
                    type: "radio",
                    name: "shell-analysis-preset",
                    value: p.value,
                    checked: current === p.value,
                    onChange: () => pick(p.value),
                }),
                h("div", { class: "preset-name" },
                    p.label,
                    p.defaultBadge
                        ? h("span", { class: "muted" }, " (default)")
                        : null,
                ),
                h("div", { class: "preset-meta" }, p.meta),
            )),
        ),
    );
}
