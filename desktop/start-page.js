"use strict";

// The patient list. It is the Search page inside the viewer window: the first thing PACSman shows, and the
// Patient list button brings it back while a study is open.
(() => {
  const byId = id => document.getElementById(id);
  const root = document.documentElement;
  const button = byId("pacs-menu");
  const noStudy = byId("study-empty");
  const loading = byId("dicom-loading");
  const seriesList = byId("series-list");
  const desktop = window.pacsmanDesktop;
  let frame;
  let overStudy = false; // The list was asked for while a study is open.
  let expected; // The studies that were on screen then. Any other one takes the list away.
  // Another viewer window opens for a study, so it starts with that and not with the list.
  let waiting = window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label !== "viewer-1";

  const message = document.createElement("p");
  message.id = "study-list-message";
  message.setAttribute("role", "status");

  // The name of the app, where the image tools are while a study is open.
  const title = document.createElement("div");
  title.id = "app-title";
  title.innerHTML = '<img src="/desktop/icons/pacsman.png" width="20" height="20" alt="">PACSman';
  document.querySelector("header").append(title);

  // A study that arrived after the person moved on does not open by itself. It is offered here for a while.
  const readyStudies = document.createElement("div");
  readyStudies.id = "ready-studies";
  readyStudies.setAttribute("role", "status");
  document.querySelector("main").append(readyStudies);

  // The viewer's message about a study from the RIS, repeated in the sidebar of the list.
  const risStatus = byId("ris-status");
  const risNotice = document.createElement("div");
  const risText = document.createElement("span");
  const risClose = document.createElement("button");
  risNotice.className = "notice";
  risNotice.setAttribute("role", "alert");
  risClose.type = "button";
  risClose.className = "close-button";
  risClose.textContent = "×";
  risClose.setAttribute("aria-label", "Close message");
  risClose.onclick = () => byId("close-ris-status").click();
  risNotice.append(risText, risClose);
  function showRisNotice() {
    risNotice.hidden = risStatus.hidden;
    risText.textContent = byId("ris-status-text").textContent;
  }
  showRisNotice();
  new MutationObserver(showRisNotice).observe(risStatus, { attributeFilter: ["hidden"], childList: true, characterData: true, subtree: true });

  // Notices belong in the empty part of the list's sidebar, never above or over the list.
  function placeNotices() {
    const sidebar = frame?.contentDocument?.getElementById("notices");
    if (sidebar && message.parentElement !== sidebar) sidebar.append(message, risNotice);
    const place = isShown() && sidebar || document.querySelector("main");
    if (readyStudies.parentElement !== place) place.append(readyStudies);
  }
  desktop.onStudyReady(offer).catch(console.error);
  window.addEventListener("pacsman-study-ready", event => offer(event.detail));

  function offer({ entries, name }) {
    if (entries.every(entry => studiesOnScreen().has(entry.study))) return;
    for (const row of [...readyStudies.children]) if (row.studies.some(study => entries.some(entry => entry.study === study))) row.remove();
    const row = document.createElement("p");
    const text = document.createElement("span");
    const open = document.createElement("button");
    const close = document.createElement("button");
    text.textContent = (name || "The study") + (entries.length > 1 ? " are ready" : " is ready");
    open.type = close.type = "button";
    open.textContent = "Open";
    close.textContent = "×";
    close.className = "close-button";
    close.setAttribute("aria-label", "Close message");
    row.studies = entries.map(entry => entry.study);
    open.onclick = () => {
      row.remove();
      desktop.openCachedStudies(entries, "parent").catch(error => { byId("image-status").textContent = String(error); });
    };
    close.onclick = () => row.remove();
    row.append(text, open, close);
    readyStudies.append(row);
    while (readyStudies.children.length > 3) readyStudies.firstChild.remove();
    setTimeout(() => row.remove(), 15000);
  }

  const browsed = (at, changed) => desktop.browsed(at, changed).catch(console.error);
  // Working on the study on screen. The first second after asking for another one does not count.
  let lastViewing = 0;
  for (const area of [document.querySelector(".viewer"), seriesList]) {
    for (const type of ["wheel", "pointerdown"]) {
      area.addEventListener(type, () => {
        const now = Date.now();
        if (now - lastViewing < 1000 || !noStudy.hidden) return;
        lastViewing = now;
        browsed(now - 1000);
      }, { capture: true, passive: true });
    }
  }
  byId("close-study").addEventListener("click", () => browsed(Date.now(), true));

  const studiesOnScreen = () => new Set([...seriesList.querySelectorAll("[data-study]")].map(heading => heading.dataset.study));
  const refresh = () => frame?.contentWindow.dispatchEvent(new frame.contentWindow.Event("pacs-search-refresh"));
  const isShown = () => root.classList.contains("show-study-list");

  // The Search page uses the viewer's own connection. Links from the RIS still go to the separate Search window.
  window.pacsmanStartPage = Object.freeze({
    desktop: Object.freeze({ ...desktop, takeHandoff: async () => null, reportRisStatus: async () => {} }),
    choose: kind => byId("choose-" + kind).click(),
    drag(type, dataTransfer) {
      window.dispatchEvent(new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true }));
    },
    leave() { if (overStudy) { browsed(); show(false); } },
  });

  function createFrame() {
    frame = document.createElement("iframe");
    frame.id = "study-list";
    frame.title = "Patient list";
    frame.src = "/desktop/search.html";
    frame.addEventListener("load", placeNotices);
    document.querySelector("main").append(frame);
  }

  function update() {
    if (!noStudy.hidden) overStudy = false;
    else waiting = false;
    const shown = overStudy || (!noStudy.hidden && loading.hidden && !waiting);
    const changed = shown !== isShown() || (shown && !frame);
    root.classList.toggle("show-study-list", shown);
    button.setAttribute("aria-pressed", String(shown));
    button.setAttribute("aria-label", overStudy ? "Back to the study" : "Patient list");
    if (!changed) return;
    placeNotices();
    message.textContent = "";
    if (shown && !frame) createFrame(); // It searches by itself once it has loaded.
    else if (shown) refresh();
    if (frame) frame.inert = !shown;
  }

  function show(wanted) {
    overStudy = wanted && noStudy.hidden;
    expected = studiesOnScreen();
    update();
    if (overStudy) frame.contentWindow.focus();
    else if (noStudy.hidden) button.blur();
  }

  button.onclick = () => {
    if (noStudy.hidden) { browsed(); show(!overStudy); }
    else { waiting = false; if (isShown()) refresh(); else update(); }
  };

  new MutationObserver(update).observe(noStudy, { attributeFilter: ["hidden"] });
  new MutationObserver(update).observe(loading, { attributeFilter: ["hidden"] });
  // The list stays until the chosen study is on screen, so the previous patient's images don't come back in between.
  new MutationObserver(() => {
    if (overStudy && [...studiesOnScreen()].some(study => !expected.has(study))) show(false);
  }).observe(seriesList, { childList: true });
  window.addEventListener("pacsman-opening-studies", event => {
    if (!event.detail.length) browsed(Date.now(), true); // Files from this PC.
    for (const row of [...readyStudies.children]) if (row.studies.some(study => event.detail.includes(study))) row.remove();
    const open = studiesOnScreen();
    if (overStudy && event.detail.every(study => open.has(study))) show(false);
  });

  // A click in the list does not reach this page, so its menus close when the list gets the focus.
  window.addEventListener("blur", () => setTimeout(() => {
    if (document.activeElement !== frame) return;
    for (const menu of document.querySelectorAll("header .menu[open]")) menu.open = false;
  }));

  // What the viewer reports would be out of sight behind the list.
  for (const status of [byId("image-status"), byId("import-status")]) {
    new MutationObserver(() => {
      if (status.textContent) waiting = false;
      update();
      if (isShown()) message.textContent = status.textContent;
    }).observe(status, { childList: true, characterData: true, subtree: true });
  }

  // The viewer's shortcuts must not change a study that cannot be seen.
  window.addEventListener("keydown", event => {
    if (!isShown() || event.target.closest?.("dialog, input, select")) return;
    if (event.key === "Escape" && overStudy && !event.target.closest?.(".menu[open]")) { browsed(); show(false); }
    else if (["Escape", "Enter", " ", "Tab"].includes(event.key) || event.key.startsWith("Arrow") || event.ctrlKey || event.altKey) return;
    event.stopImmediatePropagation();
  }, true);

  update();
})();
