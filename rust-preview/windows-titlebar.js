"use strict";

if (window.pacsmanWindowsTitlebar) {
  const viewer = window.__TAURI__.window.getCurrentWindow();
  const header = document.querySelector("header");
  const studyMenus = header.querySelector(".study-menus");
  const references = header.querySelector(".header-actions");
  const settings = references.querySelector("#open-viewer-settings");
  const brand = studyMenus.querySelector(".app-brand");
  brand.replaceChildren();
  brand.setAttribute("data-tauri-drag-region", "");
  brand.setAttribute("aria-hidden", "true");
  studyMenus.append(brand, settings);
  header.append(references);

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
  document.documentElement.classList.add("windows-titlebar");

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
