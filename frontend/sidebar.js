// Inject the global app sidebar into pages that don't already render it
// (everywhere except index.html, which has it hardcoded). Also highlights
// the nav-item matching the current URL.
//
// Why inject instead of duplicating the HTML in all 9 pages: the sidebar
// will change as the app grows (icons, badges, account avatar, …). A
// single source of truth here means every page picks up the change on
// the next reload without touching their HTML.
//
// Injection happens *before* DOMContentLoaded fires (script is loaded
// with `defer` from <head>) so users don't see the page jump.

(function () {
  const NAV_ITEMS = [
    { href: "/", label: "Play" },
    { href: "/profile", label: "Profile" },
    { href: "/games", label: "Games" },
    { href: "/explore", label: "Explore" },
    { href: "/search", label: "Search" },
    { href: "/train", label: "Train" },
    { href: "/puzzles", label: "Puzzles" },
    { href: "/openings", label: "Openings" },
    { href: "/settings", label: "Settings" },
  ];

  function activeHref() {
    const path = window.location.pathname || "/";
    // /games/<id> still belongs to "Games"; same idea for any sub-route.
    const exact = NAV_ITEMS.find((n) => n.href === path);
    if (exact) return exact.href;
    const longest = NAV_ITEMS
      .filter((n) => n.href !== "/" && path.startsWith(n.href + "/"))
      .sort((a, b) => b.href.length - a.href.length)[0];
    if (longest) return longest.href;
    return "/";
  }

  function buildSidebar() {
    const aside = document.createElement("aside");
    aside.className = "sidebar";

    const h1 = document.createElement("h1");
    h1.textContent = "Mr Blunder";
    aside.appendChild(h1);

    const nav = document.createElement("nav");
    nav.className = "sidebar-nav";

    const active = activeHref();
    for (const item of NAV_ITEMS) {
      const link = document.createElement("a");
      link.href = item.href;
      link.className = "nav-item" + (item.href === active ? " is-active" : "");
      link.textContent = item.label.toLowerCase();
      nav.appendChild(link);
    }
    aside.appendChild(nav);
    return aside;
  }

  function highlightExisting(sidebar) {
    // index.html already renders a hardcoded sidebar; just toggle the
    // active class on the right anchor so its highlight matches.
    const active = activeHref();
    sidebar.querySelectorAll(".nav-item").forEach((el) => {
      const href = el.getAttribute("href");
      if (href === active) el.classList.add("is-active");
      else el.classList.remove("is-active");
    });
  }

  function inject() {
    if (document.querySelector(".sidebar")) {
      // already there (index.html) — just sync the highlight.
      highlightExisting(document.querySelector(".sidebar"));
      return;
    }

    // Wrap whatever is currently inside <body> in a flex container, then
    // prepend the sidebar. We move the existing children rather than
    // setting innerHTML so any event listeners attached by other inline
    // scripts survive.
    const body = document.body;
    if (!body) return;
    const wrapper = document.createElement("div");
    wrapper.className = "app";
    while (body.firstChild) {
      wrapper.appendChild(body.firstChild);
    }
    body.appendChild(wrapper);
    wrapper.insertBefore(buildSidebar(), wrapper.firstChild);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", inject, { once: true });
  } else {
    inject();
  }
})();
