// Openings view — migrated to Preact for the new shell.
//
// Mirrors the legacy /openings page: three-level drill-down (groups →
// families → variations with miniboards) plus a search short-circuit
// for users who already know the line they want. Reuses the same
// /api/openings/* endpoints as openings.js so behaviour stays in lockstep.
//
// Click a variation → POST /api/games with that variation as start_moves,
// then redirect to /?game=<id> (the legacy play screen still owns the
// live game UI).
//
// Differences vs legacy openings.js:
//   - No <start-game-dialog>: the top controls (color/engine/strength)
//     are used inline; we don't pop a modal before spawning. The legacy
//     dialog isn't ported to the shell yet, and the inline controls
//     already cover the same fields it asked for.
//   - Miniboards go through the shared MiniBoard wrapper, not raw
//     Chessground.

import { h, Fragment } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { Chess } from "chess.js";

import { MiniBoard } from "../components/board.js";

// ---------------------------------------------------------------------------
// Endpoints — keep in sync with src/mrblunder/api/openings.py
// ---------------------------------------------------------------------------

const API = {
    groups:     "/api/openings/groups",
    families:   (group)  => `/api/openings/families?group=${encodeURIComponent(group)}`,
    variations: (family) => `/api/openings/variations?family=${encodeURIComponent(family)}&limit=200`,
    search:     (q)      => `/api/openings/search?q=${encodeURIComponent(q)}&limit=80`,
    newGame:    "/api/games",
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Top-level view
// ---------------------------------------------------------------------------

export function OpeningsView({ tab }) { // eslint-disable-line no-unused-vars
    // Inline opponent controls (replace legacy <section class="openings-controls">).
    const [userColor, setUserColor] = useState("w");
    const [engine, setEngine] = useState("stockfish");
    const [strength, setStrength] = useState("");

    // Navigation state:
    //   { kind: "groups" }
    //   { kind: "group",  group }
    //   { kind: "family", group, family }
    //   { kind: "search", q }
    const [view, setView] = useState({ kind: "groups" });

    const [groups, setGroups] = useState([]);          // [{ key, label, n_families }]
    const [families, setFamilies] = useState([]);      // [{ name, eco, n_variations }]
    const [hits, setHits] = useState([]);              // [{ name, eco, pgn, ply, moves_uci, ... }]
    const [status, setStatus] = useState("Loading groups…");

    // Search box — debounced. The debounce + token guards race conditions
    // when the user keeps typing while a previous request is in flight.
    const [query, setQuery] = useState("");
    const searchTimer = useRef(null);
    const searchToken = useRef(0);

    // Labels are looked up while rendering the breadcrumb; keep them
    // around as soon as we've fetched the groups list once.
    const groupLabels = Object.fromEntries(groups.map(g => [g.key, g.label]));

    // -----------------------------------------------------------------------
    // Drill-down loaders
    // -----------------------------------------------------------------------

    async function openGroups() {
        setView({ kind: "groups" });
        setStatus("Loading groups…");
        try {
            const res = await fetch(API.groups);
            if (!res.ok) throw new Error(await res.text());
            const data = await res.json();
            setGroups(data);
            setStatus("Pick a first move to see opening families.");
        } catch (err) {
            setStatus(`Failed to load groups: ${err.message}`);
        }
    }

    async function openGroup(groupKey) {
        setView({ kind: "group", group: groupKey });
        setFamilies([]);
        setStatus("Loading families…");
        try {
            const res = await fetch(API.families(groupKey));
            if (!res.ok) {
                setStatus(`No families under ${groupKey}.`);
                return;
            }
            const data = await res.json();
            setFamilies(data);
            setStatus(`${data.length} families.`);
        } catch (err) {
            setStatus(`Failed to load families: ${err.message}`);
        }
    }

    async function openFamily(groupKey, familyName) {
        setView({ kind: "family", group: groupKey, family: familyName });
        setHits([]);
        setStatus("Loading variations…");
        try {
            const res = await fetch(API.variations(familyName));
            if (!res.ok) {
                setStatus(`No variations under ${familyName}.`);
                return;
            }
            const data = await res.json();
            setHits(data);
            setStatus(`${data.length} variation${data.length === 1 ? "" : "s"}.`);
        } catch (err) {
            setStatus(`Failed to load variations: ${err.message}`);
        }
    }

    // Initial load
    useEffect(() => { openGroups(); }, []);

    // -----------------------------------------------------------------------
    // Search
    // -----------------------------------------------------------------------

    function onQueryInput(e) {
        const q = e.target.value;
        setQuery(q);
        if (searchTimer.current) clearTimeout(searchTimer.current);
        const trimmed = q.trim();
        if (trimmed.length < 2) {
            // Empty search → fall back to groups view if we were in search.
            if (trimmed.length === 0 && view.kind === "search") {
                openGroups();
            }
            return;
        }
        setStatus("Searching…");
        searchTimer.current = setTimeout(() => runSearch(trimmed), 200);
    }

    async function runSearch(q) {
        const token = ++searchToken.current;
        setView({ kind: "search", q });
        setHits([]);
        try {
            const res = await fetch(API.search(q));
            if (token !== searchToken.current) return;
            if (res.status === 404) {
                setStatus(`No openings match "${q}".`);
                return;
            }
            if (!res.ok) throw new Error(await res.text());
            const data = await res.json();
            setHits(data);
            setStatus(`${data.length} hit${data.length === 1 ? "" : "s"} for "${q}".`);
        } catch (err) {
            if (token !== searchToken.current) return;
            setStatus(`Search error: ${err.message}`);
        }
    }

    // -----------------------------------------------------------------------
    // Spawn a new game from a variation
    // -----------------------------------------------------------------------

    async function spawnGame(hit) {
        const strengthInt = parseInt(strength, 10);
        const body = {
            user_color: userColor,
            opponent_type: engine,
            opponent_strength: Number.isNaN(strengthInt) ? null : strengthInt,
            start_moves: hit.moves_uci,
        };
        setStatus(`Starting "${hit.name}"…`);
        try {
            const res = await fetch(API.newGame, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
            });
            if (!res.ok) {
                setStatus(`Could not start (${res.status}): ${await res.text()}`);
                return;
            }
            const game = await res.json();
            // Spawned games open in the legacy play screen at /?game=<id>
            // (same convention as legacy openings.js/train.js/explore.js).
            window.location.href = `/?game=${encodeURIComponent(game.id)}`;
        } catch (err) {
            setStatus(`Network error: ${err.message}`);
        }
    }

    // -----------------------------------------------------------------------
    // Render
    // -----------------------------------------------------------------------

    const orientation = userColor === "b" ? "black" : "white";

    return h("div", { class: "openings-view" },
        h(ControlsCard, {
            userColor, setUserColor,
            engine, setEngine,
            strength, setStrength,
        }),
        h("section", { class: "openings-search" },
            h("input", {
                type: "search",
                placeholder: "Search by name — e.g. Caro-Kann, Sicilian Najdorf",
                autocomplete: "off",
                value: query,
                onInput: onQueryInput,
            }),
        ),
        h(Breadcrumb, {
            view, groupLabels,
            onAll: openGroups,
            onGroup: (g) => openGroup(g),
        }),
        h("div", { class: "muted", style: "padding: 4px 24px 12px;" }, status),

        view.kind === "groups"
            ? h(GroupsList, { groups, onPick: openGroup })
            : null,
        view.kind === "group"
            ? h(FamiliesList, { families, onPick: (name) => openFamily(view.group, name) })
            : null,
        (view.kind === "family" || view.kind === "search")
            ? h(VariationsList, { hits, orientation, onPlay: spawnGame })
            : null,
    );
}

// ---------------------------------------------------------------------------
// Subcomponents
// ---------------------------------------------------------------------------

function ControlsCard({ userColor, setUserColor, engine, setEngine, strength, setStrength }) {
    return h("section", { class: "openings-controls" },
        h("label", null,
            "Play as: ",
            h("select", {
                value: userColor,
                onChange: (e) => setUserColor(e.target.value),
            },
                h("option", { value: "w" }, "White"),
                h("option", { value: "b" }, "Black"),
            ),
        ),
        h("label", null,
            "vs: ",
            h("select", {
                value: engine,
                onChange: (e) => setEngine(e.target.value),
            },
                h("option", { value: "stockfish" }, "Stockfish"),
                h("option", { value: "maia" }, "Maia (humanlike)"),
                h("option", { value: "leela" }, "Leela"),
            ),
        ),
        h("label", null,
            "Strength / rating: ",
            h("input", {
                type: "number",
                placeholder: "e.g. 1500",
                min: "800",
                max: "3200",
                value: strength,
                onInput: (e) => setStrength(e.target.value),
            }),
        ),
    );
}

function Breadcrumb({ view, groupLabels, onAll, onGroup }) {
    // No crumb on root or search.
    if (view.kind === "groups" || view.kind === "search") {
        return h("nav", { class: "opening-breadcrumb" });
    }
    const groupLabel = groupLabels[view.group] || view.group;
    const children = [
        h("a", {
            href: "#",
            class: "crumb",
            onClick: (e) => { e.preventDefault(); onAll(); },
        }, "All groups"),
    ];
    if (view.kind === "group") {
        children.push(" / ");
        children.push(h("span", { class: "crumb-current" }, groupLabel));
    } else if (view.kind === "family") {
        children.push(" / ");
        children.push(h("a", {
            href: "#",
            class: "crumb",
            onClick: (e) => { e.preventDefault(); onGroup(view.group); },
        }, groupLabel));
        children.push(" / ");
        children.push(h("span", { class: "crumb-current" }, view.family));
    }
    return h("nav", { class: "opening-breadcrumb" }, ...children);
}

function GroupsList({ groups, onPick }) {
    return h("ul", { class: "opening-groups" },
        groups.map(g => h("li", { key: g.key, class: "opening-group" },
            h("button", {
                class: "group-btn",
                type: "button",
                onClick: () => onPick(g.key),
            },
                h("span", { class: "group-label" }, g.label),
                h("span", { class: "group-count muted" }, `${g.n_families} families`),
            ),
        )),
    );
}

function FamiliesList({ families, onPick }) {
    return h("ul", { class: "opening-families" },
        families.map(f => h("li", { key: f.name, class: "opening-family" },
            h("button", {
                class: "family-btn",
                type: "button",
                onClick: () => onPick(f.name),
            },
                h("span", { class: "opening-eco" }, f.eco),
                h("span", { class: "family-name" }, f.name),
                h("span", { class: "family-count muted" }, `${f.n_variations} variations`),
            ),
        )),
    );
}

function VariationsList({ hits, orientation, onPlay }) {
    if (!hits.length) return h("ul", { class: "opening-results" });
    return h("ul", { class: "opening-results" },
        hits.map((hit, i) => h(VariationRow, {
            key: `${hit.eco}-${hit.name}-${i}`,
            hit, orientation, onPlay,
        })),
    );
}

function VariationRow({ hit, orientation, onPlay }) {
    // FEN derived once per hit; chess.js replay is cheap (a few plies).
    const fen = fenAfterUci(hit.moves_uci);
    return h("li", { class: "opening-row" },
        h(MiniBoard, { fen, orientation, size: 120 }),
        h("div", { class: "opening-body" },
            h("div", { class: "opening-meta" },
                h("span", { class: "opening-eco" }, hit.eco),
                h("span", { class: "opening-name" }, hit.name),
                h("span", { class: "opening-ply muted" }, `${hit.ply} ply`),
            ),
            h("div", { class: "opening-pgn muted" }, hit.pgn),
            h("button", {
                class: "opening-play",
                type: "button",
                onClick: () => onPlay(hit),
            }, "Play this →"),
        ),
    );
}
