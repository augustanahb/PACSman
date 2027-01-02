"use strict";

// PACSman in a browser tab. Companion on this PC serves the page and the studies (desktop/browser_viewer.py).
// This stands in for what the Windows app does for its viewer window, for the one viewer in this tab.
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
  let handoff = null;
  function search(accession, automatic) {
    handoff = { accession, automatic };
    emit("pacsman-ris-status", "Opening the study from the RIS…");
    window.dispatchEvent(new Event("pacsman-ris-search"));
  }
  function receive({ accession, automatic }) {
    report = automatic ? accession : null;
    if (automatic) emit("pacsman-ris-report");
    else search(accession, false);
  }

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
      return reportStudies();
    },
    pacs_transfer_progress: ({ progress }) => emit("pacsman-transfer-progress", progress),
    pacs_take_report() {
      const accession = report;
      report = null;
      return accession;
    },
    pacs_open_report: ({ accession }) => search(accession, true),
    pacs_take_handoff() {
      const taken = handoff;
      handoff = null;
      return taken;
    },
    pacs_handoff_status({ text, choose }) {
      emit("pacsman-ris-status", text);
      if (choose) window.dispatchEvent(new Event("pacsman-ris-choose"));
    },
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
