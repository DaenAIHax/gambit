// Openings picker — three-level drill-down:
//   groups (1.e4 / 1.d4 / 1.c4 / 1.Nf3 / other)
//     -> families (Caro-Kann, Sicilian, ...)
//       -> variations (specific lines)
//         -> spawn a game with that variation as start_moves
//
// A search box short-circuits the drill-down for users who already
// know the line they want.

import { Chessground } from 'https://esm.sh/chessground@9.0.4';
import { Chess } from 'https://esm.sh/chess.js@1.0.0';
import { openStartGameDialog } from '/static/start-game-dialog.js';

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

function ensureMiniBoardStyle() {
    if (document.getElementById('mini-board-style')) return;
    const style = document.createElement('style');
    style.id = 'mini-board-style';
    style.textContent = `
        .mini-board {
            width: 120px;
            height: 120px;
            flex: 0 0 120px;
            border-radius: 4px;
            overflow: hidden;
        }
        .opening-row {
            display: flex;
            gap: 0.85rem;
            align-items: center;
        }
        .opening-row > .opening-body {
            flex: 1;
            display: flex;
            flex-direction: column;
            gap: 0.3rem;
            min-width: 0;
        }
    `;
    document.head.appendChild(style);
}

const API = {
    groups:    "/api/openings/groups",
    families:  (group) => `/api/openings/families?group=${encodeURIComponent(group)}`,
    variations: (family) => `/api/openings/variations?family=${encodeURIComponent(family)}&limit=200`,
    search:    (q) => `/api/openings/search?q=${encodeURIComponent(q)}&limit=80`,
    newGame:   "/api/games",
};

const $query = document.getElementById("opening-query");
const $status = document.getElementById("opening-status");
const $crumb = document.getElementById("opening-breadcrumb");
const $groups = document.getElementById("opening-groups");
const $families = document.getElementById("opening-families");
const $results = document.getElementById("opening-results");
const $userColor = document.getElementById("user-color");
const $engine = document.getElementById("opponent-engine");
const $strength = document.getElementById("opponent-strength");

// Current navigation: 'groups' | { group: 'e4' } | { group, family: 'Caro-Kann Defense' } | { search: 'caro' }
let view = "groups";
let searchTimer = null;
let searchToken = 0;

function show(...elements) {
    for (const el of [$groups, $families, $results]) {
        el.classList.toggle("hidden", !elements.includes(el));
    }
}

function renderBreadcrumb() {
    $crumb.innerHTML = "";
    const make = (label, onclick) => {
        const a = document.createElement("a");
        a.href = "#";
        a.className = "crumb";
        a.textContent = label;
        a.addEventListener("click", (e) => { e.preventDefault(); onclick(); });
        return a;
    };
    if (view === "groups" || (typeof view === "object" && view.search)) {
        return;  // no crumb on root or search
    }
    $crumb.append(make("All groups", openGroups));
    if (view.group) {
        const groupLabel = window._groupLabels?.[view.group] || view.group;
        if (view.family) {
            $crumb.append(document.createTextNode(" / "));
            $crumb.append(make(groupLabel, () => openGroup(view.group)));
            $crumb.append(document.createTextNode(" / "));
            const span = document.createElement("span");
            span.className = "crumb-current";
            span.textContent = view.family;
            $crumb.append(span);
        } else {
            $crumb.append(document.createTextNode(" / "));
            const span = document.createElement("span");
            span.className = "crumb-current";
            span.textContent = groupLabel;
            $crumb.append(span);
        }
    }
}

async function openGroups() {
    view = "groups";
    show($groups);
    renderBreadcrumb();
    $status.textContent = "Loading groups…";
    try {
        const res = await fetch(API.groups);
        const groups = await res.json();
        window._groupLabels = Object.fromEntries(groups.map(g => [g.key, g.label]));
        $groups.innerHTML = "";
        for (const g of groups) {
            const li = document.createElement("li");
            li.className = "opening-group";
            li.innerHTML = `
                <button class="group-btn">
                    <span class="group-label">${g.label}</span>
                    <span class="group-count muted">${g.n_families} families</span>
                </button>`;
            li.querySelector("button").addEventListener("click", () => openGroup(g.key));
            $groups.append(li);
        }
        $status.textContent = "Pick a first move to see opening families.";
    } catch (err) {
        $status.textContent = `Failed to load groups: ${err.message}`;
    }
}

async function openGroup(groupKey) {
    view = { group: groupKey };
    show($families);
    renderBreadcrumb();
    $status.textContent = "Loading families…";
    try {
        const res = await fetch(API.families(groupKey));
        if (!res.ok) {
            $status.textContent = `No families under ${groupKey}.`;
            return;
        }
        const families = await res.json();
        $families.innerHTML = "";
        for (const f of families) {
            const li = document.createElement("li");
            li.className = "opening-family";
            li.innerHTML = `
                <button class="family-btn">
                    <span class="opening-eco">${f.eco}</span>
                    <span class="family-name">${f.name}</span>
                    <span class="family-count muted">${f.n_variations} variations</span>
                </button>`;
            li.querySelector("button").addEventListener("click", () => openFamily(groupKey, f.name));
            $families.append(li);
        }
        $status.textContent = `${families.length} families.`;
    } catch (err) {
        $status.textContent = `Failed to load families: ${err.message}`;
    }
}

async function openFamily(groupKey, familyName) {
    view = { group: groupKey, family: familyName };
    show($results);
    renderBreadcrumb();
    $status.textContent = "Loading variations…";
    try {
        const res = await fetch(API.variations(familyName));
        if (!res.ok) {
            $status.textContent = `No variations under ${familyName}.`;
            $results.innerHTML = "";
            return;
        }
        const hits = await res.json();
        renderHits(hits);
        $status.textContent = `${hits.length} variation${hits.length === 1 ? "" : "s"}.`;
    } catch (err) {
        $status.textContent = `Failed to load variations: ${err.message}`;
    }
}

function renderHits(hits) {
    ensureMiniBoardStyle();
    $results.innerHTML = "";
    const orientation = $userColor.value === "b" ? "black" : "white";
    for (const hit of hits) {
        const li = document.createElement("li");
        li.className = "opening-row";
        li.innerHTML = `
            <div class="mini-board-host"></div>
            <div class="opening-body">
                <div class="opening-meta">
                    <span class="opening-eco">${hit.eco}</span>
                    <span class="opening-name">${hit.name}</span>
                    <span class="opening-ply muted">${hit.ply} ply</span>
                </div>
                <div class="opening-pgn muted">${hit.pgn}</div>
                <button class="opening-play">Play this →</button>
            </div>`;
        li.querySelector("button").addEventListener("click", () => spawnGame(hit));
        const host = li.querySelector(".mini-board-host");
        createMiniBoard(host, fenAfterUci(hit.moves_uci), orientation);
        $results.append(li);
    }
}

async function spawnGame(hit) {
    const topStrength = parseInt($strength.value, 10);
    const config = await openStartGameDialog({
        title: `Play ${hit.name}`,
        defaultColor: $userColor.value,
        defaultEngine: $engine.value,
        defaultStrength: Number.isNaN(topStrength) ? null : topStrength,
        confirmLabel: 'Play this →',
    });
    if (!config) return;

    const body = { ...config, start_moves: hit.moves_uci };
    $status.textContent = `Starting "${hit.name}"…`;
    try {
        const res = await fetch(API.newGame, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });
        if (!res.ok) {
            $status.textContent = `Could not start (${res.status}): ${await res.text()}`;
            return;
        }
        const game = await res.json();
        window.location.href = `/?game=${encodeURIComponent(game.id)}`;
    } catch (err) {
        $status.textContent = `Network error: ${err.message}`;
    }
}

// Search overrides the drill-down view: results land directly in the
// variations list (same shape as openFamily would render).
$query.addEventListener("input", () => {
    clearTimeout(searchTimer);
    const q = $query.value.trim();
    if (q.length < 2) {
        // empty search → fall back to current drill-down view
        if (q.length === 0 && typeof view === "object" && view.search) {
            openGroups();
        }
        return;
    }
    $status.textContent = "Searching…";
    searchTimer = setTimeout(() => runSearch(q), 200);
});

async function runSearch(q) {
    const token = ++searchToken;
    view = { search: q };
    show($results);
    renderBreadcrumb();
    try {
        const res = await fetch(API.search(q));
        if (token !== searchToken) return;
        if (res.status === 404) {
            $results.innerHTML = "";
            $status.textContent = `No openings match "${q}".`;
            return;
        }
        const hits = await res.json();
        renderHits(hits);
        $status.textContent = `${hits.length} hit${hits.length === 1 ? "" : "s"} for "${q}".`;
    } catch (err) {
        $status.textContent = `Search error: ${err.message}`;
    }
}

openGroups();
