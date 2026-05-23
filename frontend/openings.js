// Openings picker: typeahead search → list of variations → click to spawn
// a game already in that variation. No board on this page — the goal is
// just to get the user from "I want to play the Caro-Kann Panov" to a
// live game in two clicks.

const SEARCH_URL = "/api/openings/search";
const NEW_GAME_URL = "/api/games";

const $query = document.getElementById("opening-query");
const $status = document.getElementById("opening-status");
const $results = document.getElementById("opening-results");
const $userColor = document.getElementById("user-color");
const $engine = document.getElementById("opponent-engine");
const $strength = document.getElementById("opponent-strength");

let searchTimer = null;
let lastQueryToken = 0;

$query.addEventListener("input", () => {
    clearTimeout(searchTimer);
    const q = $query.value.trim();
    if (q.length < 2) {
        $results.innerHTML = "";
        $status.textContent = q.length === 0 ? "" : "Keep typing…";
        return;
    }
    $status.textContent = "Searching…";
    searchTimer = setTimeout(() => runSearch(q), 200);
});

async function runSearch(q) {
    const token = ++lastQueryToken;
    try {
        const res = await fetch(`${SEARCH_URL}?q=${encodeURIComponent(q)}&limit=40`);
        if (token !== lastQueryToken) return; // a newer search overtook us
        if (res.status === 404) {
            $results.innerHTML = "";
            $status.textContent = `No openings match "${q}".`;
            return;
        }
        if (!res.ok) {
            $status.textContent = `Search failed (HTTP ${res.status}).`;
            return;
        }
        const hits = await res.json();
        renderResults(hits);
        $status.textContent = `${hits.length} variation${hits.length === 1 ? "" : "s"}.`;
    } catch (err) {
        $status.textContent = `Search error: ${err.message}`;
    }
}

function renderResults(hits) {
    $results.innerHTML = "";
    for (const hit of hits) {
        const li = document.createElement("li");
        li.className = "opening-row";

        const meta = document.createElement("div");
        meta.className = "opening-meta";
        const eco = document.createElement("span");
        eco.className = "opening-eco";
        eco.textContent = hit.eco;
        const name = document.createElement("span");
        name.className = "opening-name";
        name.textContent = hit.name;
        const ply = document.createElement("span");
        ply.className = "opening-ply muted";
        ply.textContent = `${hit.ply} ply`;
        meta.append(eco, name, ply);

        const pgn = document.createElement("div");
        pgn.className = "opening-pgn muted";
        pgn.textContent = hit.pgn;

        const playBtn = document.createElement("button");
        playBtn.className = "opening-play";
        playBtn.textContent = "Play this →";
        playBtn.addEventListener("click", () => spawnGame(hit));

        li.append(meta, pgn, playBtn);
        $results.append(li);
    }
}

async function spawnGame(hit) {
    const body = {
        user_color: $userColor.value,
        opponent_engine: $engine.value,
        start_moves: hit.moves_uci,
    };
    const strength = parseInt($strength.value, 10);
    if (!Number.isNaN(strength)) {
        body.opponent_strength = strength;
    }
    $status.textContent = `Starting "${hit.name}"…`;
    try {
        const res = await fetch(NEW_GAME_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });
        if (!res.ok) {
            const text = await res.text();
            $status.textContent = `Could not start game (${res.status}): ${text}`;
            return;
        }
        const game = await res.json();
        // Land on the live play page so the user can start moving immediately.
        // (Same surface as a regular new game — the only difference is the
        // board is already in the chosen variation.)
        window.location.href = `/?game=${encodeURIComponent(game.id)}`;
    } catch (err) {
        $status.textContent = `Network error: ${err.message}`;
    }
}
