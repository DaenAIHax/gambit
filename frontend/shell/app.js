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
import { signal, effect } from "@preact/signals";

import { SettingsView } from "./views/settings.js";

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
        return parsed.filter(t => t && typeof t.id === "string"
                                  && typeof t.type === "string"
                                  && typeof t.title === "string");
    } catch {
        return null;
    }
}

const restored = loadInitialTabs();
const restoredActive = (() => {
    try { return localStorage.getItem(STORAGE_KEY_ACTIVE) || null; }
    catch { return null; }
})();

export const openTabs = signal(
    restored && restored.length > 0
        ? restored
        : [{ id: "home", type: "home", title: "Home", closable: false }]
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
    // games:    GamesView,    // pending
    // profile:  ProfileView,  // pending
    // review:   ReviewView,   // pending
    // ...
};

// Tabs that should only ever exist once. Opening a second tab of these
// types focuses the existing one instead of duplicating.
const SINGLETON_TYPES = new Set(["home", "settings", "profile"]);

// Sidebar launchers: what the user can click to open a new tab.
const LAUNCHERS = [
    { type: "home", title: "Home" },
    { type: "settings", title: "Settings" },
    // The rest stay as legacy deep-links until their view is migrated.
    { type: "legacy", title: "Profile", href: "/profile" },
    { type: "legacy", title: "Games", href: "/games" },
    { type: "legacy", title: "Explore", href: "/explore" },
    { type: "legacy", title: "Search", href: "/search" },
    { type: "legacy", title: "Train", href: "/train" },
    { type: "legacy", title: "Puzzles", href: "/puzzles" },
    { type: "legacy", title: "Openings", href: "/openings" },
];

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
        const existing = openTabs.value.find(t => t.type === type);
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
    openTabs.value = next.length > 0
        ? next
        : [{ id: "home", type: "home", title: "Home", closable: false }];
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

// ---------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------

function Sidebar() {
    return h("aside", { class: "shell-sidebar" },
        h("div", { class: "shell-brand" },
            h("h1", null, "Mr Blunder"),
        ),
        h("nav", { class: "shell-launcher" },
            ...LAUNCHERS.map(l => h(LauncherButton, { launcher: l, key: l.type + (l.href || "") }))
        ),
    );
}

function LauncherButton({ launcher }) {
    if (launcher.type === "legacy") {
        return h("a", {
            class: "shell-launcher-btn",
            href: launcher.href,
        }, launcher.title);
    }
    return h("button", {
        type: "button",
        class: "shell-launcher-btn",
        onClick: () => openTab(launcher.type, launcher.title),
    }, launcher.title);
}

function TabBar() {
    const tabs = openTabs.value;
    const activeId = activeTabId.value;
    return h("div", { class: "shell-tabbar" },
        ...tabs.map(t => h("div", {
                key: t.id,
                class: "shell-tab" + (t.id === activeId ? " is-active" : ""),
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

function HomeView() {
    return h("div", { class: "shell-home" },
        h("h2", null, "Mr Blunder"),
        h("p", { class: "muted" },
            "Open a tab from the sidebar to get started."),
        h("p", { class: "shell-home-hint" },
            "Tip: tabs persist across reloads. Tabs marked with × can be closed."));
}

function App() {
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
