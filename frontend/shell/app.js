// Mr Blunder SPA shell.
//
// Single-page application built on Preact + signals. Hosts an arbitrary
// number of tabs, each tab is one of the registered view types. Sidebar
// on the left launches new tabs; tab bar on top switches between them.
//
// State (openTabs, activeTabId) lives in signals so any descendant
// component re-renders only when its slice changes. Persisted in
// localStorage so a reload keeps the workspace.
//
// Legacy per-page routes (/games, /profile, ...) still serve their
// original vanilla pages — this shell lives at /app and is the new
// canonical entry point.

import { h, render, Fragment } from "preact";
import { useEffect } from "preact/hooks";
import { signal, effect } from "@preact/signals";

import { SettingsView } from "./views/settings.js";
import { ProfileView } from "./views/profile.js";
import { SearchView } from "./views/search.js";
import { GamesView } from "./views/games.js";
import { OpeningsView } from "./views/openings.js";
import { TrainView } from "./views/train.js";
import { PuzzlesView } from "./views/puzzles.js";
import { ExploreView } from "./views/explore.js";
import { PlayView } from "./views/play.js";
import { EnginesView } from "./views/engines.js";
import { ReviewView } from "./views/review.js";
import { RepertoireView } from "./views/repertoire.js";

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const STORAGE_KEY_TABS = "mrblunder.openTabs";
const STORAGE_KEY_ACTIVE = "mrblunder.activeTabId";

function loadInitialTabs() {
    try {
        const raw = localStorage.getItem(STORAGE_KEY_TABS);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return null;
        // Sanitize: drop entries that don't look like tabs.
        const tabs = parsed.filter(t => t && typeof t.id === "string"
                                  && typeof t.type === "string"
                                  && typeof t.title === "string");
        // Backfill per-tab navigation history for tabs persisted before
        // the history feature existed: start with a single entry equal
        // to the current state so back/forward begin disabled.
        return tabs.map(t => Array.isArray(t.history) && t.history.length > 0
            ? t
            : { ...t, history: [historyEntry(t)], historyIndex: 0 });
    } catch {
        return null;
    }
}

// One history entry mirrors the navigable surface of a tab: type, title,
// and (for review/play tabs spawned around a specific gameId) the seed.
// Anything else on the tab object (id, closable) is stable and lives
// outside the history.
function historyEntry(tab) {
    const e = { type: tab.type, title: tab.title };
    if (tab.gameId) e.gameId = tab.gameId;
    return e;
}

// Push `entry` onto the tab's history at the current cursor position,
// truncating any "forward" entries beyond it — same model as a browser.
// No-op if the head already matches (avoid stacking duplicates when the
// user re-clicks the launcher they're already on).
function pushedHistory(tab, entry) {
    const base = Array.isArray(tab.history) && tab.history.length > 0
        ? tab.history
        : [historyEntry(tab)];
    const idx = Math.min(tab.historyIndex ?? 0, base.length - 1);
    const truncated = base.slice(0, idx + 1);
    const head = truncated[truncated.length - 1];
    if (head
        && head.type === entry.type
        && (head.gameId || null) === (entry.gameId || null)) {
        return { history: truncated, historyIndex: truncated.length - 1 };
    }
    const next = [...truncated, entry];
    return { history: next, historyIndex: next.length - 1 };
}

const restored = loadInitialTabs();
const restoredActive = (() => {
    try { return localStorage.getItem(STORAGE_KEY_ACTIVE) || null; }
    catch { return null; }
})();

function freshHomeTab() {
    const tab = { id: "home", type: "home", title: "Home", closable: false };
    return { ...tab, history: [historyEntry(tab)], historyIndex: 0 };
}

export const openTabs = signal(
    restored && restored.length > 0 ? restored : [freshHomeTab()]
);
export const activeTabId = signal(
    openTabs.value.some(t => t.id === restoredActive)
        ? restoredActive
        : openTabs.value[0].id
);

// Persist on any change. effect() re-runs whenever its dependencies
// (openTabs.value or activeTabId.value) change.
effect(() => {
    try {
        localStorage.setItem(STORAGE_KEY_TABS, JSON.stringify(openTabs.value));
    } catch { /* quota / privacy mode — non-fatal */ }
});
effect(() => {
    try {
        if (activeTabId.value) {
            localStorage.setItem(STORAGE_KEY_ACTIVE, activeTabId.value);
        }
    } catch { /* same */ }
});

// ---------------------------------------------------------------------------
// View registry
// ---------------------------------------------------------------------------
//
// Map from tab type to the component that renders it. As we migrate
// view-by-view, each new view drops itself in here.

const VIEWS = {
    home: HomeView,
    settings: SettingsView,
    profile: ProfileView,
    search: SearchView,
    games: GamesView,
    openings: OpeningsView,
    train: TrainView,
    puzzles: PuzzlesView,
    explore: ExploreView,
    play: PlayView,
    engines: EnginesView,
    review: ReviewView,
    repertoire: RepertoireView,
};

// Tabs that should only ever exist once. Opening a second tab of these
// types focuses the existing one instead of duplicating.
//
// "home" is intentionally NOT a singleton: each "+" click creates a new
// blank home tab, so the user can fan out multiple workspaces and pick
// what to put in each from the sidebar.
const SINGLETON_TYPES = new Set([
    "settings", "profile", "games", "search",
    "openings", "train", "puzzles", "explore", "play", "engines",
    "repertoire",
]);

// Sidebar launchers: what the user can click to open a new tab. Icons
// are inlined SVG (Lucide-style) so we don't pull a font/icon library.
// Each path uses stroke="currentColor" so theming follows CSS color.

const ICON = {
    home: 'M3 11.5 12 4l9 7.5V20a1 1 0 0 1-1 1h-5v-7h-6v7H4a1 1 0 0 1-1-1z',
    settings: [
        'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
        'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
    ],
    user: [
        'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2',
        'M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z',
    ],
    list: [
        'M8 6h13M8 12h13M8 18h13',
        'M3 6h.01M3 12h.01M3 18h.01',
    ],
    compass: [
        'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z',
        'M16.24 7.76 13.41 16.24 4.93 19.07 7.76 10.59 16.24 7.76z',
    ],
    search: [
        'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14z',
        'M21 21l-4.35-4.35',
    ],
    target: [
        'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z',
        'M12 18a6 6 0 1 0 0-12 6 6 0 0 0 0 12z',
        'M12 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
    ],
    puzzle: 'M19 11h2a2 2 0 0 1 0 4h-2v4a2 2 0 0 1-2 2h-4v-2a2 2 0 0 0-4 0v2H5a2 2 0 0 1-2-2v-4H1a2 2 0 0 1 0-4h2V7a2 2 0 0 1 2-2h4V3a2 2 0 1 1 4 0v2h4a2 2 0 0 1 2 2v4z',
    play: 'M6 4l14 8-14 8z',
    download: [
        'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4',
        'M7 10l5 5 5-5',
        'M12 15V3',
    ],
    book: [
        'M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z',
        'M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z',
    ],
    layers: [
        'M12 2 2 7l10 5 10-5z',
        'M2 17l10 5 10-5',
        'M2 12l10 5 10-5',
    ],
};

const LAUNCHERS = [
    { type: "home", title: "Home", icon: ICON.home },
    { type: "play", title: "Play", icon: ICON.play },
    { type: "profile", title: "Profile", icon: ICON.user },
    { type: "games", title: "Games", icon: ICON.list },
    { type: "openings", title: "Openings", icon: ICON.book },
    { type: "explore", title: "Explore", icon: ICON.compass },
    { type: "train", title: "Train", icon: ICON.target },
    { type: "repertoire", title: "Repertoire", icon: ICON.layers },
    { type: "puzzles", title: "Puzzles", icon: ICON.puzzle },
    { type: "search", title: "Search", icon: ICON.search },
    { type: "settings", title: "Settings", icon: ICON.settings },
    { type: "engines", title: "Engines", icon: ICON.download },
];

function renderIcon(paths) {
    const list = Array.isArray(paths) ? paths : [paths];
    return h("svg", {
        class: "shell-icon",
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.75",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
        "aria-hidden": "true",
    }, ...list.map((d, i) => h("path", { key: i, d })));
}

// ---------------------------------------------------------------------------
// Tab API
// ---------------------------------------------------------------------------

let _tabCounter = openTabs.value
    .map(t => Number(t.id.split("-")[1] || 0))
    .reduce((a, b) => Math.max(a, b), 0);

function nextTabId() {
    _tabCounter += 1;
    return `tab-${_tabCounter}`;
}

export function openTab(type, title, opts = {}) {
    if (SINGLETON_TYPES.has(type)) {
        // Singleton rule applies only to the "unseeded" instance of the
        // type — a Play tab spawned from Review carries a gameId and
        // lives independently of the main Play setup tab. Without this
        // filter, clicking sidebar Play while a replay tab is open
        // would focus the replay instead of the user's main session.
        const existing = openTabs.value.find(
            t => t.type === type && !t.gameId
        );
        if (existing) {
            activeTabId.value = existing.id;
            return existing.id;
        }
    }
    const tab = {
        id: nextTabId(),
        type,
        title,
        closable: opts.closable !== false,
    };
    tab.history = [historyEntry(tab)];
    tab.historyIndex = 0;
    openTabs.value = [...openTabs.value, tab];
    activeTabId.value = tab.id;
    return tab.id;
}

export function closeTab(id) {
    const tabs = openTabs.value;
    const idx = tabs.findIndex(t => t.id === id);
    if (idx === -1) return;
    if (tabs[idx].closable === false) return;
    const next = tabs.filter(t => t.id !== id);
    openTabs.value = next.length > 0 ? next : [freshHomeTab()];
    // If we just closed the active one, focus a neighbor (prefer left).
    if (activeTabId.value === id) {
        const neighborIdx = Math.max(0, idx - 1);
        activeTabId.value = openTabs.value[neighborIdx]?.id || openTabs.value[0].id;
    }
}

export function focusTab(id) {
    if (openTabs.value.some(t => t.id === id)) {
        activeTabId.value = id;
    }
}

// Replace the *active* tab's type and title in place. This is what
// sidebar clicks call: clicking a launcher swaps the current tab's
// content rather than spawning a new tab. To open a new tab the user
// uses the "+" in the tab bar — the browser-tab model people already
// know.
//
// Singleton rule still applies: if the requested type is already open
// in *some other* tab, focus that one instead of forking content.
export function setActiveTabType(type, title) {
    const activeId = activeTabId.value;
    if (!activeId) {
        openTab(type, title);
        return;
    }
    if (SINGLETON_TYPES.has(type)) {
        // Same as openTab: only the unseeded instance qualifies as the
        // singleton; gameId-seeded tabs are independent.
        const existing = openTabs.value.find(
            t => t.type === type && t.id !== activeId && !t.gameId
        );
        if (existing) {
            activeTabId.value = existing.id;
            return;
        }
    }
    // Replacing into a launcher type drops any gameId payload from the
    // outgoing tab — the new content shouldn't be seeded by stale state.
    openTabs.value = openTabs.value.map(t => {
        if (t.id !== activeId) return t;
        const replaced = { id: t.id, type, title, closable: t.closable };
        const { history, historyIndex } = pushedHistory(t, { type, title });
        return { ...replaced, history, historyIndex };
    });
}

// Back/forward inside a single tab. Browser-style: mutate the tab in
// place along its own history without spawning a new tab. The singleton
// rule is intentionally bypassed here — internal navigation is not the
// same act as "the user asked to open Games", so we don't pull focus to
// another tab that happens to share the type.
export function goBack(id) {
    const tabs = openTabs.value;
    const tab = tabs.find(t => t.id === id);
    if (!tab || !Array.isArray(tab.history)) return;
    const idx = tab.historyIndex ?? 0;
    if (idx <= 0) return;
    const entry = tab.history[idx - 1];
    openTabs.value = tabs.map(t => t.id === id
        ? applyHistoryEntry(t, entry, idx - 1)
        : t);
}

export function goForward(id) {
    const tabs = openTabs.value;
    const tab = tabs.find(t => t.id === id);
    if (!tab || !Array.isArray(tab.history)) return;
    const idx = tab.historyIndex ?? 0;
    if (idx >= tab.history.length - 1) return;
    const entry = tab.history[idx + 1];
    openTabs.value = tabs.map(t => t.id === id
        ? applyHistoryEntry(t, entry, idx + 1)
        : t);
}

// Reorder the tab strip by dragging one tab onto another. `position`
// is "before" / "after" relative to `targetId` so the drop lands where
// the cursor visually fell. No-op when source === target or when
// dropping next to its own position (would be the same order).
export function reorderTab(sourceId, targetId, position) {
    if (!sourceId || !targetId || sourceId === targetId) return;
    const tabs = openTabs.value;
    const srcIdx = tabs.findIndex(t => t.id === sourceId);
    const tgtIdx = tabs.findIndex(t => t.id === targetId);
    if (srcIdx < 0 || tgtIdx < 0) return;
    const without = tabs.filter((_, i) => i !== srcIdx);
    let insertAt = without.findIndex(t => t.id === targetId);
    if (insertAt < 0) return;
    if (position === "after") insertAt += 1;
    const reordered = [
        ...without.slice(0, insertAt),
        tabs[srcIdx],
        ...without.slice(insertAt),
    ];
    openTabs.value = reordered;
}


function applyHistoryEntry(tab, entry, newIndex) {
    const next = {
        id: tab.id,
        closable: tab.closable,
        type: entry.type,
        title: entry.title,
        history: tab.history,
        historyIndex: newIndex,
    };
    if (entry.gameId) next.gameId = entry.gameId;
    return next;
}

// "+" in the tab bar. Always creates a fresh closable home tab; user
// fills it via the sidebar.
export function newTab() {
    openTab("home", "Home");
}

// Open (or focus) a Review tab for a specific game. Review tabs key
// off gameId — the same game opened twice focuses the existing tab
// rather than spawning a duplicate. Distinct games get distinct tabs
// so the user can compare side-by-side. Made global on window so
// legacy pages that link out to /games/{id} can route into the SPA
// when running inside it.
export function openReviewTab(gameId, title) {
    if (!gameId) return;
    const existing = openTabs.value.find(
        t => t.type === "review" && t.gameId === gameId
    );
    if (existing) {
        activeTabId.value = existing.id;
        return existing.id;
    }
    const tab = {
        id: nextTabId(),
        type: "review",
        title: title || "Review",
        closable: true,
        gameId,
    };
    tab.history = [historyEntry(tab)];
    tab.historyIndex = 0;
    openTabs.value = [...openTabs.value, tab];
    activeTabId.value = tab.id;
    return tab.id;
}

// Open (or focus) a Play tab seeded with an existing gameId — used by
// the Review view's "Replay from this position" launcher to pick up a
// freshly-spawned game inside the SPA instead of redirecting to the
// legacy /?game= URL. Each gameId gets its own tab; opening the same
// game twice focuses the existing one. This bypasses the singleton
// rule on "play" type because the setup tab (no gameId) lives
// independently from any seeded-game tabs.
export function openPlayTab(gameId, title) {
    if (!gameId) return;
    const existing = openTabs.value.find(
        t => t.type === "play" && t.gameId === gameId
    );
    if (existing) {
        activeTabId.value = existing.id;
        return existing.id;
    }
    const tab = {
        id: nextTabId(),
        type: "play",
        title: title || "Play",
        closable: true,
        gameId,
    };
    tab.history = [historyEntry(tab)];
    tab.historyIndex = 0;
    openTabs.value = [...openTabs.value, tab];
    activeTabId.value = tab.id;
    return tab.id;
}

if (typeof window !== "undefined") {
    window.openReviewTab = openReviewTab;
    window.openPlayTab = openPlayTab;
}


// ---------------------------------------------------------------------------
// Deep-link routing — `/app#tab=review&game=abc123` jumps to (or opens) a
// Review tab seeded with that game. The hash is also kept in sync with the
// active tab so the URL is shareable / bookmarkable, and back/forward in
// the browser doesn't desync from the in-app tab state.
//
// The state of record is still openTabs/localStorage; the hash is a
// projection. We only spawn/focus a tab from the hash; closing or
// reordering doesn't write a hash event.
// ---------------------------------------------------------------------------

const SEEDED_TAB_TYPES = new Set(["review", "play"]);

function parseHashRoute() {
    const raw = window.location.hash.replace(/^#/, "");
    if (!raw) return null;
    let params;
    try {
        params = new URLSearchParams(raw);
    } catch {
        return null;
    }
    const type = params.get("tab");
    if (!type) return null;
    return { type, gameId: params.get("game") || null };
}

function applyHashRoute(route) {
    if (!route) return;
    // Don't spawn a duplicate when the active tab already matches.
    const activeId = activeTabId.value;
    const active = openTabs.value.find(t => t.id === activeId);
    if (active && active.type === route.type
        && (active.gameId || null) === (route.gameId || null)) {
        return;
    }
    if (SEEDED_TAB_TYPES.has(route.type) && route.gameId) {
        const title = route.type === "review" ? "Review" : "Play";
        if (route.type === "review") openReviewTab(route.gameId, title);
        else openPlayTab(route.gameId, title);
    } else {
        // Unseeded: behave like a sidebar click — replace the active
        // tab's content if any, else open one. Keeps the singleton
        // semantics that the rest of the shell relies on.
        const launcher = LAUNCHERS.find(l => l.type === route.type);
        const title = launcher ? launcher.title : route.type;
        setActiveTabType(route.type, title);
    }
}

function writeHashForActiveTab() {
    const activeId = activeTabId.value;
    const tab = openTabs.value.find(t => t.id === activeId);
    if (!tab) return;
    const params = new URLSearchParams();
    params.set("tab", tab.type);
    if (tab.gameId) params.set("game", tab.gameId);
    const next = "#" + params.toString();
    if (window.location.hash === next) return;
    // replaceState avoids stacking a new history entry every tab click —
    // back/forward only moves between distinct routes the user actually
    // navigated to (e.g. deep-link arrival).
    try {
        history.replaceState(null, "", next);
    } catch {
        window.location.hash = next;
    }
}

if (typeof window !== "undefined") {
    // Initial route — fire once after the module loads but BEFORE mount
    // so the rendered TabBar already reflects the resolved tab.
    const initialRoute = parseHashRoute();
    if (initialRoute) applyHashRoute(initialRoute);
    // Subsequent hash changes (user typing in URL bar, back/forward,
    // another tab calling location.hash = "...").
    window.addEventListener("hashchange", () => {
        applyHashRoute(parseHashRoute());
    });
    // Keep the URL in step as the user moves between tabs.
    effect(() => {
        // Read both signals so the effect re-runs on either change.
        void openTabs.value;
        void activeTabId.value;
        writeHashForActiveTab();
    });
}

// ---------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------

function Sidebar() {
    return h("aside", { class: "shell-sidebar" },
        h("a", {
            class: "shell-brand",
            href: "/app",
            title: "Mr Blunder",
            "aria-label": "Mr Blunder home",
        }, "♔"),  // ♔ — fits the project, no extra asset
        h("nav", { class: "shell-launcher" },
            ...LAUNCHERS.map(l => h(LauncherButton, { launcher: l, key: l.type + (l.href || "") }))
        ),
    );
}

function LauncherButton({ launcher }) {
    const isLegacy = launcher.type === "legacy";
    // Highlight when the active tab's type matches this launcher's. Lets
    // the user see "I'm on Settings" without parsing the tab bar.
    const activeId = activeTabId.value;
    const activeTab = openTabs.value.find(t => t.id === activeId);
    const isCurrent = !isLegacy && activeTab && activeTab.type === launcher.type;
    const common = {
        class: "shell-launcher-btn"
            + (isLegacy ? " is-legacy" : "")
            + (isCurrent ? " is-active" : ""),
        title: launcher.title,
        "aria-label": launcher.title,
    };
    const children = [
        renderIcon(launcher.icon),
        // Tiny corner badge so legacy items read as "leaves the SPA".
        isLegacy
            ? h("span", { class: "shell-legacy-mark", "aria-hidden": "true" }, "↗")
            : null,
    ];
    if (isLegacy) {
        return h("a", { ...common, href: launcher.href }, ...children);
    }
    return h("button", {
        type: "button",
        ...common,
        // Sidebar click swaps the active tab's content (browser-style),
        // it does NOT spawn a new tab. Use the "+" button for that.
        onClick: () => setActiveTabType(launcher.type, launcher.title),
    }, ...children);
}

function TabBar() {
    const tabs = openTabs.value;
    const activeId = activeTabId.value;
    const activeTab = tabs.find(t => t.id === activeId);
    const hist = activeTab && Array.isArray(activeTab.history) ? activeTab.history : null;
    const histIdx = activeTab ? (activeTab.historyIndex ?? 0) : 0;
    const canBack = !!hist && histIdx > 0;
    const canForward = !!hist && histIdx < hist.length - 1;
    return h("div", { class: "shell-tabbar" },
        h("div", { class: "shell-nav-buttons" },
            h("button", {
                type: "button",
                class: "shell-nav-btn",
                title: "Indietro",
                "aria-label": "Indietro",
                disabled: !canBack,
                onClick: () => activeId && goBack(activeId),
            }, "‹"),
            h("button", {
                type: "button",
                class: "shell-nav-btn",
                title: "Avanti",
                "aria-label": "Avanti",
                disabled: !canForward,
                onClick: () => activeId && goForward(activeId),
            }, "›"),
        ),
        ...tabs.map(t => h("div", {
                key: t.id,
                class: "shell-tab" + (t.id === activeId ? " is-active" : ""),
                draggable: true,
                onDragStart: (e) => {
                    // Custom mime so other drop targets (collection sidebar,
                    // game rows) don't react to a tab drag. setData on text
                    // is the cross-browser fallback for Safari/Firefox.
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("application/x-mrblunder-tab", t.id);
                    e.dataTransfer.setData("text/plain", t.id);
                },
                onDragOver: (e) => {
                    if (!e.dataTransfer.types.includes("application/x-mrblunder-tab")) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    // Compute drop side from cursor position so the user
                    // sees the indicator land where the tab will go. Class
                    // is toggled via plain DOM since rerenders during drag
                    // would tank the perceived smoothness.
                    const rect = e.currentTarget.getBoundingClientRect();
                    const isAfter = (e.clientX - rect.left) > rect.width / 2;
                    e.currentTarget.classList.toggle("drop-before", !isAfter);
                    e.currentTarget.classList.toggle("drop-after", isAfter);
                },
                onDragLeave: (e) => {
                    e.currentTarget.classList.remove("drop-before", "drop-after");
                },
                onDrop: (e) => {
                    const sourceId = e.dataTransfer.getData("application/x-mrblunder-tab");
                    if (!sourceId) return;
                    e.preventDefault();
                    const rect = e.currentTarget.getBoundingClientRect();
                    const position = (e.clientX - rect.left) > rect.width / 2
                        ? "after" : "before";
                    e.currentTarget.classList.remove("drop-before", "drop-after");
                    reorderTab(sourceId, t.id, position);
                },
                onClick: () => focusTab(t.id),
            },
            h("span", { class: "shell-tab-title" }, t.title),
            t.closable === false ? null : h("button", {
                type: "button",
                class: "shell-tab-close",
                title: "Close tab",
                onClick: (e) => {
                    e.stopPropagation();
                    closeTab(t.id);
                },
            }, "×"),
        )),
        h("button", {
            type: "button",
            class: "shell-tab-new",
            title: "New tab",
            "aria-label": "New tab",
            onClick: newTab,
        }, "+"),
    );
}

function ContentArea() {
    const activeId = activeTabId.value;
    const tab = openTabs.value.find(t => t.id === activeId);
    if (!tab) {
        return h("div", { class: "shell-content" },
            h("p", { class: "muted" }, "No tab open."));
    }
    const View = VIEWS[tab.type];
    if (!View) {
        return h("div", { class: "shell-content" },
            h(PendingView, { tab }));
    }
    return h("div", { class: "shell-content" },
        h(View, { tab }));
}

function PendingView({ tab }) {
    return h("div", { class: "shell-pending" },
        h("h2", null, tab.title),
        h("p", { class: "muted" },
            "This view hasn't been migrated to the new shell yet."));
}

const HOME_CARD_DESCRIPTIONS = {
    play: "Gioca contro il motore",
    profile: "Statistiche e progressi",
    games: "Cronologia partite",
    openings: "Studia le aperture",
    explore: "Esplora posizioni",
    train: "Allenamento mirato",
    repertoire: "Il tuo repertoire",
    puzzles: "Tattica",
    search: "Cerca posizioni",
    settings: "Impostazioni",
    engines: "Motori scacchistici",
};

function HomeView() {
    const cards = LAUNCHERS.filter(l => l.type !== "home" && l.type !== "legacy");
    return h("div", { class: "shell-home" },
        h("h2", null, "Mr Blunder"),
        h("p", { class: "muted" }, "Scegli da dove iniziare."),
        h("div", { class: "shell-home-grid" },
            ...cards.map(l => h("button", {
                    key: l.type,
                    type: "button",
                    class: "shell-home-card",
                    onClick: () => setActiveTabType(l.type, l.title),
                },
                h("span", { class: "shell-home-card-icon" }, renderIcon(l.icon)),
                h("span", { class: "shell-home-card-title" }, l.title),
                h("span", { class: "shell-home-card-desc" },
                    HOME_CARD_DESCRIPTIONS[l.type] || ""),
            )),
        ),
        h("p", { class: "shell-home-hint" },
            "Tip: le tab persistono al reload. Quelle con × sono chiudibili."));
}

function App() {
    useEffect(() => {
        // Tab keyboard shortcuts. Ctrl+T / Ctrl+W / Ctrl+Tab / Ctrl+1..9
        // are intercepted by the browser before they reach the page, so
        // we bind on Alt instead — universally available in browser and
        // any future desktop wrapper. INPUT/TEXTAREA bail keeps the
        // shortcut from stealing keystrokes while the user is typing
        // a search query or annotation.
        function onKey(e) {
            if (!e.altKey || e.ctrlKey || e.metaKey) return;
            const tag = (e.target && e.target.tagName) || "";
            const isEditable = tag === "INPUT" || tag === "TEXTAREA"
                || (e.target && e.target.isContentEditable);
            if (isEditable) return;
            const key = e.key;
            const tabs = openTabs.value;
            const activeId = activeTabId.value;
            const activeIdx = tabs.findIndex(t => t.id === activeId);
            if (key === "t" || key === "T") {
                e.preventDefault();
                newTab();
            } else if (key === "w" || key === "W") {
                if (activeId) {
                    e.preventDefault();
                    closeTab(activeId);
                }
            } else if (key === "ArrowRight") {
                if (tabs.length > 1) {
                    e.preventDefault();
                    const next = tabs[(activeIdx + 1) % tabs.length];
                    if (next) focusTab(next.id);
                }
            } else if (key === "ArrowLeft") {
                if (tabs.length > 1) {
                    e.preventDefault();
                    const prev = tabs[(activeIdx - 1 + tabs.length) % tabs.length];
                    if (prev) focusTab(prev.id);
                }
            } else if (key >= "1" && key <= "9") {
                const idx = parseInt(key, 10) - 1;
                if (idx < tabs.length) {
                    e.preventDefault();
                    focusTab(tabs[idx].id);
                }
            }
        }
        document.addEventListener("keydown", onKey);
        return () => document.removeEventListener("keydown", onKey);
    }, []);

    return h(Fragment, null,
        h("div", { class: "shell" },
            h(Sidebar),
            h("div", { class: "shell-main" },
                h(TabBar),
                h(ContentArea),
            ),
        ),
    );
}

// ---------------------------------------------------------------------------
// Mount
// ---------------------------------------------------------------------------

const mountPoint = document.getElementById("app-root");
if (mountPoint) {
    render(h(App), mountPoint);
}
