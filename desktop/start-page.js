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
  // The window title names the study on screen, and only the app while the list is there.
  let studyTitle;
  function showTitle() {
    if (document.title !== "PACSman") studyTitle = document.title;
    const wanted = root.classList.contains("show-study-list") ? "PACSman" : studyTitle;
    if (document.title !== wanted) document.title = wanted;
  }
  showTitle();
  new MutationObserver(showTitle).observe(document.querySelector("title"), { childList: true });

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
    const row = addNote((name || "The study") + (entries.length > 1 ? " are ready" : " is ready"), async () => {
      if (!await mayReplace(row.studies, name || "the study that is ready")) return;
      row.remove();
      desktop.openCachedStudies(entries, "parent").catch(error => { byId("image-status").textContent = String(error); });
    });
    row.studies = entries.map(entry => entry.study);
    setTimeout(() => row.remove(), 15000);
  }

  function addNote(words, onOpen) {
    const row = document.createElement("p");
    const text = document.createElement("span");
    const open = document.createElement("button");
    const close = document.createElement("button");
    row.studies = [];
    text.textContent = words;
    open.type = close.type = "button";
    open.textContent = "Open";
    close.textContent = "×";
    close.className = "close-button";
    close.setAttribute("aria-label", "Close message");
    open.onclick = onOpen;
    close.onclick = () => row.remove();
    row.append(text, open, close);
    readyStudies.append(row);
    while (readyStudies.children.length > 3) readyStudies.firstChild.remove();
    return row;
  }

  // A report was opened in the RIS. Its study opens by itself, unless that would remove measurements.
  let heldReport;
  async function openReport() {
    const accession = await desktop.takeRisReport();
    if (!accession) return;
    heldReport?.remove();
    const open = () => desktop.openRisReport(accession).catch(error => { byId("image-status").textContent = String(error); });
    if (noStudy.hidden && window.pacsmanViewer.accessions().includes(accession)) {
      browsed(); // Another study that is still on its way must not replace it.
      if (overStudy) show(false);
      return;
    }
    if (!noStudy.hidden || !window.pacsmanViewer.hasMeasurements()) return open();
    heldReport = addNote(`Accession number ${accession} is open in the RIS. Opening it here removes your measurements.`, () => {
      heldReport.remove();
      void open();
    });
    heldReport.className = "held-report";
  }
  desktop.onRisReport(() => openReport().catch(console.error)).catch(console.error);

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

  // What is on screen: the name of each study, after its patient if the sidebar lists several.
  function openStudies() {
    let patient = byId("patient-name").textContent;
    return [...seriesList.children].flatMap(row => {
      if (row.matches(".series-patient-heading")) patient = row.querySelector("h2").textContent;
      if (!row.dataset.study) return [];
      const [title, date] = ["strong", "small"].map(tag => row.querySelector(tag).textContent);
      return [{ study: row.dataset.study, patient, detail: `${title}, ${date}` }];
    });
  }

  const warning = document.createElement("dialog");
  warning.id = "replace-warning";
  warning.className = "export-dialog";
  warning.setAttribute("aria-labelledby", "replace-title");
  warning.innerHTML = `
    <form method="dialog">
      <h2 id="replace-title"></h2>
      <ul></ul>
      <p></p>
      <div class="export-actions">
        <button value="cancel">Cancel</button>
        <button value="open" autofocus>Close and open</button>
      </div>
    </form>`;
  document.body.append(warning);

  // Asks before these studies take the place of others that are on screen. Resolves to false to leave those open.
  function mayReplace(studies, name) {
    const closing = noStudy.hidden ? openStudies().filter(({ study }) => !studies.includes(study)) : [];
    if (!closing.length) return Promise.resolve(true);
    if (warning.open) return Promise.resolve(false);
    browsed(); // A study that is still on its way must not change the screen behind the question.
    warning.querySelector("h2").textContent = closing.length > 1 ? `Close the ${closing.length} open studies?` : "Close the open study?";
    warning.querySelector("ul").replaceChildren(...closing.map(({ patient, detail }) => {
      const row = document.createElement("li");
      const who = document.createElement("strong");
      who.textContent = patient;
      row.append(who, detail);
      return row;
    }));
    warning.querySelector("p").textContent = `To open: ${name}`;
    warning.returnValue = "cancel";
    warning.showModal();
    return new Promise(resolve => {
      warning.addEventListener("close", () => {
        if (isShown()) frame.contentWindow.focus(); // The arrow keys go on in the list.
        resolve(warning.returnValue === "open");
      }, { once: true });
    });
  }

  // The Search page uses the viewer's own connection. In the app, links from the RIS go to the separate Search window.
  // A browser tab has no such window, so the list finds those studies, also while it is out of sight.
  const handoffs = window.pacsmanBrowserTab ? {} : { takeHandoff: async () => null, reportRisStatus: async () => {} };
  window.addEventListener("pacsman-ris-search", () => {
    if (!frame) createFrame(); // It takes the link once it has loaded.
    else frame.contentWindow.dispatchEvent(new frame.contentWindow.Event("pacs-ris-handoff"));
  });
  window.addEventListener("pacsman-ris-choose", () => { if (noStudy.hidden) show(true); });
  window.pacsmanStartPage = Object.freeze({
    desktop: Object.freeze({ ...desktop, ...handoffs }),
    mayReplace,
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
    showTitle();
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
    if (warning.open) warning.close("cancel"); // What it asks about is changing.
    for (const row of [...readyStudies.children]) if (row.studies.some(study => event.detail.includes(study))) row.remove();
    heldReport?.remove(); // The measurements it protects are going away.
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
