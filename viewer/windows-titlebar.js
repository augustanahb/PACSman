"use strict";

if (window.pacsmanWindowsTitlebar || document.documentElement.classList.contains("linux-toolbar")) {
  const header = document.querySelector("header");
  const studyMenus = header.querySelector(".study-menus");
  const references = header.querySelector(".header-actions");
  const settings = references.querySelector("#open-viewer-settings");
  studyMenus.querySelector(".app-brand").remove();
  for (const id of ["pacs-menu", "downloads-menu"]) {
    const button = studyMenus.querySelector("#" + id);
    if (id === "downloads-menu") {
      button.setAttribute("aria-label", "Download");
      button.title = "Download";
    }
  }
  references.append(settings);
  header.append(references);

  setupToolOverflow(header);
  setupSidebar();
  document.documentElement.classList.add("windows-titlebar");

  if (window.pacsmanWindowsTitlebar) {
    const viewer = window.__TAURI__.window.getCurrentWindow();
    const controls = document.createElement("div");
    controls.className = "window-controls";
    controls.setAttribute("role", "group");
    controls.setAttribute("aria-label", "Window controls");
    controls.innerHTML = `
      <button type="button" data-action="minimize" aria-label="Minimize" title="Minimize">
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h10"/></svg>
      </button>
      <button type="button" data-action="maximize" aria-label="Maximize" title="Maximize">
        <svg class="maximize-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 3.5h9v9h-9z"/></svg>
        <svg class="restore-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 5.5h8v8h-8zM5.5 5.5v-3h8v8h-3"/></svg>
      </button>
      <button type="button" data-action="close" aria-label="Close window" title="Close window">
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3.5 3.5 9 9m0-9-9 9"/></svg>
      </button>
    `;
    header.append(controls);
    header.setAttribute("data-tauri-drag-region", "");
    header.querySelector(".toolbar").setAttribute("data-tauri-drag-region", "");
    const maximize = controls.querySelector('[data-action="maximize"]');
    async function updateMaximize() {
      const maximized = await viewer.isMaximized();
      const label = maximized ? "Restore down" : "Maximize";
      maximize.classList.toggle("is-maximized", maximized);
      maximize.setAttribute("aria-label", label);
      maximize.title = label;
    }
    const report = error => console.error("Window controls:", error);
    controls.querySelector('[data-action="minimize"]').onclick = () => viewer.minimize().catch(report);
    maximize.onclick = () => viewer.toggleMaximize().then(updateMaximize).catch(report);
    controls.querySelector('[data-action="close"]').onclick = () => viewer.close().catch(report);
    window.addEventListener("resize", () => updateMaximize().catch(report));
    updateMaximize().catch(report);
  }
}

function setupToolOverflow(header) {
  const toolbar = header.querySelector(".toolbar");

  const more = document.createElement("details");
  more.className = "menu more-tools";
  more.hidden = true;
  more.innerHTML = `
    <summary aria-label="More tools" title="More tools">
      <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/></svg>
    </summary>
    <div class="menu-panel more-tools-panel" role="group" aria-label="More tools"></div>
  `;
  toolbar.append(more);
  const panel = more.lastElementChild;
  const groups = [...toolbar.querySelectorAll(":scope > .tool-group")];
  const tools = [
    "#delete-measurement", "#invert", "#enhance", "#toggle-volume-rendering",
    "#toggle-annotations", "#ellipse", "#crosshair", "#rotate-image",
    ".ruler-control", "#pan", "#zoom", "#level", "#scroll", ".window-preset-control",
  ].map(selector => {
    const tool = toolbar.querySelector(selector);
    const slot = document.createComment("Toolbar position");
    tool.before(slot);
    return {tool, slot};
  });
  const ordered = [...tools].sort((a, b) => a.tool.compareDocumentPosition(b.tool) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
  function updateGroups() {
    for (const group of groups) {
      group.classList.toggle("empty-tool-group", !group.querySelector(":scope > :is(button, .ruler-control, .window-preset-control)"));
    }
  }

  // When the active tool changes, its button opens up and the others glide to their new places.
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const spring = getComputedStyle(document.documentElement);
  let places = new Map();
  let motions = [];
  function measureTools() {
    const items = [...toolbar.children].flatMap(child => child.matches(".tool-group") ? [...child.children] : child);
    return new Map(items.map(item => [item, item.getBoundingClientRect()]));
  }
  function animateTools() {
    const before = places;
    fit();
    if (reducedMotion.matches) return;
    const timing = { duration: parseFloat(spring.getPropertyValue("--spring-fast-time")) || 0,
      easing: spring.getPropertyValue("--spring-fast").trim() || "ease-out" };
    for (const [item, now] of places) {
      const old = before.get(item);
      if (!old?.width || !now.width) continue;
      const moved = old.left - now.left;
      const grown = now.width - old.width;
      if (Math.abs(moved) > 0.5) motions.push(item.animate({ translate: [moved + "px", "0px"] }, timing));
      if (grown > 0.5) {
        motions.push(item.animate({ clipPath: ["inset(0 " + grown + "px 0 0 round 16px)", "inset(0 0 0 0 round 16px)"] }, timing));
      }
    }
  }

  function fit() {
    for (const motion of motions) motion.cancel();
    motions = [];
    const focused = document.activeElement;
    const open = more.open;
    for (const {tool, slot} of tools) {
      if (tool.parentElement === panel) slot.after(tool);
    }
    more.hidden = true;
    toolbar.classList.remove("compact-tools");
    updateGroups();
    const fits = () => {
      const right = toolbar.getBoundingClientRect().right - parseFloat(getComputedStyle(toolbar).paddingRight);
      return [...toolbar.children].every(child => child.getBoundingClientRect().right <= right + 0.5);
    };
    if (!fits()) toolbar.classList.add("compact-tools");
    if (!fits()) {
      more.hidden = false;
      for (const {tool} of tools) {
        panel.append(tool);
        updateGroups();
        if (fits()) break;
      }
      for (const {tool} of ordered) {
        if (tool.parentElement === panel) panel.append(tool);
      }
    }
    more.open = !more.hidden && open;
    if (focused instanceof HTMLElement && toolbar.contains(focused) && focused !== document.activeElement) {
      if (!more.open && panel.contains(focused)) more.querySelector("summary").focus();
      else focused.focus({preventScroll: true});
    }
    places = measureTools();
  }

  document.addEventListener("pointerdown", event => {
    if (more.open && !more.contains(event.target)) more.open = false;
  });
  more.addEventListener("keydown", event => {
    if (event.key === "Escape" && more.open) {
      more.open = false;
      more.querySelector("summary").focus();
    }
  });
  new ResizeObserver(fit).observe(toolbar);
  // The active tool shows its name, so choosing another one changes the toolbar's width.
  const toolChanges = new MutationObserver(animateTools);
  for (const tool of toolbar.querySelectorAll('[aria-label="Interaction tools"] .shortcut-tool')) {
    toolChanges.observe(tool, { attributeFilter: ["aria-pressed"] });
  }
  for (const part of toolbar.querySelectorAll("#ruler-menu, #volume-count")) {
    toolChanges.observe(part, { attributeFilter: ["hidden"] });
  }
}

function setupSidebar() {
  const sidebar = document.querySelector(".worklist");
  const main = sidebar.parentElement;
  sidebar.id = "study-sidebar";
  const pin = document.createElement("button");
  pin.type = "button";
  pin.className = "sidebar-pin";
  pin.setAttribute("aria-label", "Pin sidebar");
  pin.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 3h8l-1 6 3 4v2H6v-2l3-4-1-6zm4 12v6"/></svg>';
  sidebar.prepend(pin);

  const edge = document.createElement("button");
  edge.type = "button";
  edge.className = "sidebar-edge";
  edge.setAttribute("aria-label", "Show studies sidebar");
  edge.setAttribute("aria-controls", sidebar.id);
  sidebar.after(edge);

  const storageKey = "pacsman.sidebar-unpinned";
  let pinned = true;
  try { pinned = localStorage.getItem(storageKey) !== "true"; } catch {}
  function render(reveal) {
    main.classList.toggle("sidebar-unpinned", !pinned);
    main.classList.toggle("sidebar-revealed", !pinned && reveal);
    edge.hidden = pinned;
    sidebar.inert = !pinned && !reveal;
    edge.setAttribute("aria-expanded", String(!pinned && reveal));
    pin.setAttribute("aria-pressed", String(pinned));
    pin.title = pinned ? "Unpin sidebar" : "Pin sidebar";
  }
  function conceal() {
    if (!sidebar.matches(":hover") && !sidebar.querySelector(":focus-visible")) render(false);
  }
  pin.onclick = () => {
    pinned = !pinned;
    try { localStorage.setItem(storageKey, String(!pinned)); } catch {}
    if (!pinned) pin.blur();
    render(sidebar.matches(":hover"));
  };
  main.addEventListener("pointermove", event => {
    if (pinned || event.buttons || event.pointerType !== "mouse") return;
    const x = event.clientX - main.getBoundingClientRect().left;
    if (sidebar.inert && x < sidebar.offsetWidth / 3) render(true);
    if (!sidebar.inert && x >= sidebar.offsetWidth) conceal();
  });
  main.addEventListener("pointerleave", conceal);
  edge.onclick = () => { render(true); pin.focus(); };
  sidebar.addEventListener("pointerleave", conceal);
  sidebar.addEventListener("focusout", () => queueMicrotask(conceal));
  sidebar.addEventListener("keydown", event => {
    if (event.key === "Escape" && !pinned) {
      edge.focus();
      render(false);
    }
  });
  render(false);
}
