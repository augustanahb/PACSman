"use strict";

// PACSman in a browser tab. Companion on this PC serves the page and the studies (desktop/browser_viewer.py).
// This stands in for what the Windows app does for its viewer window, for the one viewer in this tab. The tab only
// shows the studies that the RIS opens and the patient's other studies, and Companion gives it no others.
if (window.parent === window) (() => {
  const label = "viewer-1";
  const page = crypto.randomUUID();
  const listeners = new Map();
  const emit = (name, payload) => { for (const callback of listeners.get(name) ?? []) callback({ payload }); };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const LOST = "Companion was restarted. Open the study from the RIS again.";

  // The ticket works once, so it is no use to anyone who finds it in the browser's history.
  const ticket = location.hash.slice(1);
  history.replaceState(null, "", location.pathname);
  let first;
  const connecting = (async () => {
    let token = sessionStorage.getItem("pacsman-session");
    if (ticket) {
      const response = await fetch("/api/browser/session", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ticket }),
      });
      const session = await response.json();
      if (response.ok) {
        ({ token, study: first } = session);
        sessionStorage.setItem("pacsman-session", token);
      }
    }
    // After a refresh, the last study comes back.
    const last = sessionStorage.getItem("pacsman-accession");
    if (token && !first && last) first = { accession: last, automatic: false };
    if (!token) throw Error("Open a study from the RIS to use PACSman in this tab.");
    return { origin: location.origin, token };
  })();
  connecting.catch(() => {});

  async function request(path, body) {
    const { token } = await connecting;
    return fetch(path, body === undefined ? { headers: { Accept: "application/dicom;session=" + token } } : {
      method: "POST", headers: { "Content-Type": "application/json", "X-PACSman-Session": token }, body: JSON.stringify(body),
    });
  }

  // The same rules as in rust/src/main.rs: a study that the person has moved on from is only offered as ready.
  let browsed = 0;
  let changed = 0;
  let open = [];
  let ready = [];
  const same = (one, other) => one.study === other.study && one.cache === other.cache;
  const merge = (list, entries) => [...list, ...entries.filter(entry => !list.some(other => same(entry, other)))];
  const reportStudies = () => request("/api/browser/studies", { page, studies: open }).catch(console.error);

  function openStudies({ entries, target, progressive, requested, name }) {
    if (target === "update") {
      open = merge(open, entries);
      void reportStudies();
      return true;
    }
    if (target !== "parent" && target !== "add") throw Error("This is not available in a browser tab.");
    if (requested < (target === "add" ? changed : Math.max(browsed, changed))) {
      if (name && !progressive) {
        open = merge(open, entries);
        ready = merge(ready, entries);
        void reportStudies();
        emit("pacsman-study-ready", { entries, name });
      }
      return false;
    }
    if (target === "parent") changed = requested;
    ready = ready.filter(entry => !entries.some(other => same(entry, other)));
    open = merge(open, entries);
    void reportStudies();
    emit("pacsman-cached-studies", { entries, append: target === "add", progressive, requested, name });
    return true;
  }

  // Studies from the RIS, as in rust/src/handoff.rs.
  let report = null;
  let searches = 0;
  let choice;
  async function json(path) {
    const response = await request(path);
    const data = await response.json();
    if (!response.ok) throw Error(data.error || "Companion did not answer.");
    return data;
  }

  // Finds the study with this accession number and opens it. It never picks one of several by itself.
  async function search(accession) {
    const turn = ++searches;
    const say = text => { if (turn === searches) emit("pacsman-ris-status", text); };
    const requested = Date.now();
    browsed = Math.max(browsed, requested);
    choice?.close();
    sessionStorage.setItem("pacsman-accession", accession);
    try {
      say(`Searching PACS for accession number ${accession}…`);
      const settings = await json("/api/settings");
      const server = settings.servers.find(({ id }) => id === settings.selected);
      if (!server) throw Error("Companion has no PACS server. Choose one in PACSman under Settings > Companion.");
      const found = await json("/dicomweb/studies?" +
        new URLSearchParams({ limit: 200, order: "newest", server: server.id, AccessionNumber: accession }));
      if (turn !== searches) return;
      const studies = found.map(item => otherStudyEntry(item, server.id));
      if (!studies.length) throw Error(`No study with accession number ${accession} was found on ${server.description}.`);
      say("");
      const entry = studies.length === 1 ? studies[0] : await choose(studies, accession);
      if (!entry || turn !== searches) return;
      if (document.querySelector(`#series-list [data-study="${CSS.escape(entry.study)}"]`)) return; // It is on screen.
      await window.pacsmanViewer.open({ ...entry, requested: studies.length === 1 ? requested : Date.now(),
        onStatus: (text, failed) => say(failed ? `The study with accession number ${accession} was not opened. ${text}` : text) });
    } catch (error) {
      say(`The study from the RIS was not opened. ${error.message}`);
    }
  }

  function choose(studies, accession) {
    choice = document.createElement("dialog");
    const dialog = choice;
    dialog.id = "study-choice";
    dialog.className = "export-dialog";
    dialog.setAttribute("aria-labelledby", "study-choice-title");
    dialog.innerHTML = '<h2 id="study-choice-title">Which study?</h2><p></p><div></div>' +
      '<form method="dialog" class="export-actions"><button>Cancel</button></form>';
    dialog.querySelector("p").textContent =
      `${studies.length} studies have accession number ${accession}. Check the patient and the date.`;
    return new Promise(resolve => {
      dialog.querySelector("div").append(...studies.map(entry => {
        const button = document.createElement("button");
        const name = document.createElement("strong");
        button.type = "button";
        name.textContent = [entry.name, entry.patient].filter(Boolean).join(" · ");
        button.append(name, [entry.title, entry.when, entry.modality].filter(Boolean).join(" · "));
        button.onclick = () => { resolve(entry); dialog.close(); };
        return button;
      }));
      dialog.onclose = () => { resolve(); dialog.remove(); };
      document.body.append(dialog);
      dialog.showModal();
    });
  }

  function receive({ accession, automatic }) {
    report = automatic ? accession : null;
    if (automatic) emit("pacsman-ris-report");
    else void search(accession);
  }

  // Files from this PC don't open here either. Without this, the browser would leave the page to show a dropped file.
  for (const type of ["dragover", "drop"]) {
    window.addEventListener(type, event => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      event.dataTransfer.dropEffect = "none";
    }, true);
  }
  document.addEventListener("DOMContentLoaded", () => {
    document.querySelector(".empty-viewport strong").textContent = "Open a study from the RIS to see it here";
  });

  // Companion sends the next study here, and knows from this connection which studies are still on screen.
  async function follow() {
    try { await connecting; }
    catch (error) {
      emit("pacsman-ris-status", error.message);
      return;
    }
    if (first) receive(first);
    for (let lost = 0; lost < 5; lost++) {
      try {
        const response = await request("/api/browser/events?page=" + page);
        if (response.status === 403) break;
        if (!response.ok) throw Error("Companion did not answer.");
        void reportStudies();
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        for (let buffered = "", part; !(part = await reader.read()).done;) {
          lost = 0;
          const lines = (buffered + part.value).split("\n");
          buffered = lines.pop();
          for (const line of lines) {
            const { study } = JSON.parse(line);
            if (study) receive(study);
          }
        }
      } catch (error) { console.warn(error); }
      await wait(1000);
    }
    sessionStorage.removeItem("pacsman-session");
    sessionStorage.removeItem("pacsman-accession");
    searches++;
    emit("pacsman-ris-status", LOST);
  }

  const commands = {
    pacs_connection: () => connecting,
    pacs_take_studies() {
      void follow(); // The viewer asks for this once it can receive studies.
      return null;
    },
    pacs_open_studies: openStudies,
    pacs_browsed({ at, changed: gone }) {
      browsed = Math.max(browsed, at);
      if (gone) changed = Math.max(changed, at);
    },
    pacs_moved_on: ({ requested }) => requested < Math.max(browsed, changed),
    pacs_close_studies() {
      open = [...ready];
      if (!open.length) sessionStorage.removeItem("pacsman-accession"); // A refresh must not bring it back.
      return reportStudies();
    },
    pacs_transfer_progress: ({ progress }) => emit("pacsman-transfer-progress", progress),
    pacs_take_report() {
      const accession = report;
      report = null;
      return accession;
    },
    pacs_open_report: ({ accession }) => void search(accession),
    async viewer_hardware() {
      const response = await request("/api/browser/hardware");
      if (!response.ok) throw Error("System memory information is unavailable.");
      return { ...await response.json(), viewers: 1 };
    },
  };

  window.pacsmanBrowserTab = true;
  window.__TAURI_INTERNALS__ = { metadata: { currentWindow: { label } } };
  window.__TAURI__ = {
    core: {
      async invoke(command, args) {
        if (!Object.hasOwn(commands, command)) throw Error("This is not available in a browser tab.");
        return commands[command](args);
      },
    },
    event: {
      async listen(name, callback) {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name).add(callback);
        return () => listeners.get(name).delete(callback);
      },
    },
  };
})();
