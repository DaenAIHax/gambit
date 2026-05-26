// Settings view — migrated to Preact for the new shell.
//
// First port: focuses on the "Connect accounts" card (the newest piece of
// the legacy /settings page). The full legacy settings — LLM provider,
// piece set, analysis preset — stay on /settings for now and will move
// here view-by-view as we go.

import { h, Fragment } from "preact";
import { useEffect, useState } from "preact/hooks";

export function SettingsView() {
    return h("div", { class: "settings-view" },
        h(ConnectAccountsCard),
        h(LegacyLinkCard),
    );
}

function describeProgress(p) {
    const skipped = (p.games_skipped_bot || 0)
                  + (p.games_skipped_dup || 0)
                  + (p.games_skipped_other || 0);
    return `${p.games_imported || 0} imported, ${skipped} skipped`
         + (p.warnings && p.warnings.length ? ` (${p.warnings.length} warnings)` : "");
}

function ConnectAccountsCard() {
    const [loaded, setLoaded] = useState(false);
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
                    onClick: () => startSync("lichess"),
                    disabled: busy !== null || !loaded,
                }, "Sync Lichess"),
            ),
            h("div", { class: "llm-status muted" }, status),
        ),
    );
}

function LegacyLinkCard() {
    return h("section", { class: "table-card" },
        h("div", { class: "table-card-header" },
            h("h2", null, "Other settings"),
            h("div", { class: "table-card-meta" },
                "Coach LLM provider, piece set, and analysis quality preset ",
                "still live on the legacy settings page while we migrate ",
                "them view-by-view.",
            ),
        ),
        h("div", { class: "llm-actions" },
            h("a", {
                href: "/settings",
                class: "shell-launcher-btn",
                style: "display:inline-block;padding:0.55rem 1rem;",
            }, "Open legacy settings →"),
        ),
    );
}
