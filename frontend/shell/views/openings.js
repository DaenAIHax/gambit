// Openings view — migrated to Preact for the new shell.
//
// Mirrors the legacy /openings page: three-level drill-down (groups →
// families → variations with miniboards) plus a search short-circuit
// for users who already know the line they want. Reuses the same
// /api/openings/* endpoints as openings.js so behaviour stays in lockstep.
//
// Click "Open in review" → POST /api/games with the variation as
// start_moves, then openReviewTab(game.id). The Review tab is the
// branching point: from there the user can drag pieces to explore,
// hit "Replay from here" to play vs the engine, or just read the eval.
// Click "Save to rep" instead to push the variation's mainline into a
// repertoire as cards (shared SaveToRepertoireDialog, same bulk endpoint
// used by Explore and Review).
//
// Differences vs legacy openings.js:
//   - No opponent setup controls: Review picks up the user's default
//     engine when they hit "Replay from here", so the upfront picker is
//     wasted clicks for users who actually wanted to analyze.
//   - Miniboards go through the shared MiniBoard wrapper, not raw
//     Chessground.

import { h, Fragment } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { Chess } from "chess.js";

import { MiniBoard } from "../components/board.js";
import { SaveToRepertoireDialog } from "../components/save-to-rep-dialog.js";
import { openReviewTab } from "../app.js";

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

// Build a bulk-cards payload from a UCI list. Each card's `fen` is the
// position *before* the move was played — the same shape the bulk
// endpoint expects. Stops at the first illegal ply (defensive: catalog
// rows are loader-verified, but a future TSV drift shouldn't crash the
// dialog).
function cardsFromUcis(ucis) {
    const chess = new Chess();
    const cards = [];
    for (const uci of ucis || []) {
        const fenBefore = chess.fen();
        try {
            chess.move({
                from: uci.slice(0, 2),
                to: uci.slice(2, 4),
                promotion: uci.slice(4) || undefined,
            });
        } catch {
            break;
        }
        cards.push({ fen: fenBefore, expected_move_uci: uci });
    }
    return cards;
}

// ---------------------------------------------------------------------------
// Top-level view
// ---------------------------------------------------------------------------

export function OpeningsView({ tab }) { // eslint-disable-line no-unused-vars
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

    // Save-to-repertoire flow: { cards, defaultName } when open, null when closed.
    const [saveToRepDialog, setSaveToRepDialog] = useState(null);
    const [saveStatus, setSaveStatus] = useState("");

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
    // Open a variation as a fresh Review tab
    //
    // We still POST /api/games because Review keys off a real gameId — but
    // we don't seed user_color or opponent options here. Review's
    // "Replay from here" reads the user's default engine when the time
    // comes, so the upfront picker would just be wasted clicks. The
    // backend defaults (user_color="w", opponent_engine="stockfish") are
    // fine for an unplayed analysis seed.
    // -----------------------------------------------------------------------

    async function openInReview(hit) {
        setStatus(`Opening "${hit.name}" in review…`);
        try {
            const res = await fetch(API.newGame, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    start_moves: hit.moves_uci,
                    // Review reads from the DB (/full, /pgn-tree); without
                    // immediate persistence the new game's row only lands
                    // after the first user move, so Review would 404.
                    persist_immediately: true,
                }),
            });
            if (!res.ok) {
                setStatus(`Could not open (${res.status}): ${await res.text()}`);
                return;
            }
            const game = await res.json();
            openReviewTab(game.id, `${hit.eco} ${hit.name}`);
            setStatus(`Opened "${hit.name}" in review.`);
        } catch (err) {
            setStatus(`Network error: ${err.message}`);
        }
    }

    // -----------------------------------------------------------------------
    // Save a variation as repertoire cards
    // -----------------------------------------------------------------------

    function openSaveToRep(hit) {
        const cards = cardsFromUcis(hit.moves_uci);
        if (cards.length === 0) {
            setSaveStatus(`"${hit.name}" has no playable moves — nothing to save.`);
            return;
        }
        setSaveToRepDialog({ cards, defaultName: hit.name });
    }

    // -----------------------------------------------------------------------
    // Render
    // -----------------------------------------------------------------------

    return h("div", { class: "openings-view" },
        saveToRepDialog
            ? h(SaveToRepertoireDialog, {
                cards: saveToRepDialog.cards,
                title: `Save "${saveToRepDialog.defaultName}" (${saveToRepDialog.cards.length} moves) to repertoire`,
                onClose: () => setSaveToRepDialog(null),
                onDone: ({ created, skipped, repName }) => {
                    const tail = skipped
                        ? `, skipped ${skipped} existing`
                        : "";
                    setSaveStatus(
                        `Saved ${created} card${created === 1 ? "" : "s"} into "${repName || "repertoire"}"${tail}.`,
                    );
                },
            })
            : null,
        saveStatus
            ? h("div", { class: "explore-save-banner muted" }, saveStatus)
            : null,
        h("section", { class: "openings-search" },
            h("input", {
                type: "search",
                placeholder: "Search by name or ECO — e.g. Caro-Kann, B02",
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
            ? h(VariationsList, { hits, onOpen: openInReview, onSave: openSaveToRep })
            : null,
    );
}

// ---------------------------------------------------------------------------
// Subcomponents
// ---------------------------------------------------------------------------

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

function VariationsList({ hits, onOpen, onSave }) {
    if (!hits.length) return h("ul", { class: "opening-results" });
    return h("ul", { class: "opening-results" },
        hits.map((hit, i) => h(VariationRow, {
            key: `${hit.eco}-${hit.name}-${i}`,
            hit, onOpen, onSave,
        })),
    );
}

function VariationRow({ hit, onOpen, onSave }) {
    // FEN derived once per hit; chess.js replay is cheap (a few plies).
    const fen = fenAfterUci(hit.moves_uci);
    return h("li", { class: "opening-row" },
        h(MiniBoard, { fen, orientation: "white", size: 120 }),
        h("div", { class: "opening-body" },
            h("div", { class: "opening-meta" },
                h("span", { class: "opening-eco" }, hit.eco),
                h("span", { class: "opening-name" }, hit.name),
                h("span", { class: "opening-ply muted" }, `${hit.ply} ply`),
            ),
            h("div", { class: "opening-pgn muted" }, hit.pgn),
        ),
        h("div", { class: "opening-actions" },
            h("button", {
                class: "opening-save",
                type: "button",
                onClick: () => onSave(hit),
                title: "Save this variation as a repertoire line",
            }, "💾 Save to rep"),
            h("button", {
                class: "opening-play",
                type: "button",
                onClick: () => onOpen(hit),
                title: "Open in a Review tab — explore branches or replay vs engine from there",
            }, "Open in review →"),
        ),
    );
}
