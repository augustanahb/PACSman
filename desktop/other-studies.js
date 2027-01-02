"use strict";

// A study as the PACS lists it, with what opening it needs.
function otherStudyEntry(item, server) {
  return { study: studyField(item, "0020000D"), patient: studyField(item, "00100020"), server, when: studyDateTime(item),
    date: studyDate(item), modality: (item["00080061"]?.Value || []).join(", "),
    title: studyField(item, "00081030") || "DICOM study",
    instances: Number(String(item.instances ?? studyField(item, "00201208")) || NaN),
    name: studyField(item, "00100010")?.Alphabetic?.replaceAll("^", " ").trim() || "" };
}

function createOtherStudies(desktop, onStatus, showTransfer, monitorDownloads, placeStudy) {
  const panel = document.getElementById("other-studies");
  const list = panel.querySelector("ul");
  const menu = document.getElementById("other-studies-menu");
  const toggleAdded = document.getElementById("toggle-added-studies");
  let showAdded = false;
  let selected;
  let patientId;
  let modalities = [];
  let opened = new Set();
  // The studies this patient was opened with. The list is about the others, also after they are added.
  let first = new Set();
  let listedPatient;
  let entries = [];
  let revision = 0;
  let running;
  // The study that opens in the active window as soon as it has loaded.
  let placing;
  // Studies chosen with that button stay listed with their check. Others that were added can be hidden.
  const placed = new Set();
  const waiting = [];
  // Changes when the viewer is closed or shows something else, so that a late study is not added to it.
  let session = 0;
  const sliceCounts = new Intl.NumberFormat();
  const dates = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

  // Reports and notes stored beside the images are only named when a study has nothing else.
  function details({ date, when, modality, instances }) {
    const day = new Date(date + "T00:00:00Z");
    const types = modality.split(", ").filter(Boolean);
    const images = types.filter(type => !["SR", "PR", "KO"].includes(type));
    return [Number.isNaN(day.getTime()) ? when : dates.format(day), (images.length ? images : types).join(", "),
      (images.length || !types.length) && Number.isSafeInteger(instances) && instances > 0 &&
        (instances === 1 ? "1 image" : sliceCounts.format(instances) + " slices")].filter(Boolean);
  }

  async function jsonRequest(url, options) {
    const response = await desktop.request(url, options);
    const data = await response.json();
    if (!response.ok) throw Error(data.error || "The PACS request failed.");
    return data;
  }

  const post = data => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
  const exportDialog = createExportDialog((studies, options) => run("export", studies[0], options));
  const context = connectStudyMenu(menu, action => {
    if (action === "export" && selected) exportDialog([selected]);
    else if (action === "patient") {
      const id = patientId;
      const currentModalities = modalities;
      patientId = undefined;
      void show(id, opened, currentModalities);
    }
    else void run(action, selected);
  });

  // Like Search, retrieves one selection at a time and keeps the others in line.
  async function run(action, entry, options) {
    if (!entry || (action === "add" && opened.has(entry.study))) return;
    if (action === "download") {
      await download(entry);
      return;
    }
    // A study that was still loading when the viewer was closed can be asked for again.
    const requested = entry.requested ?? Date.now();
    const repeated = [running, ...waiting].find(task => !task?.stopped &&
      task?.action === action && task.entry.study === entry.study && task.session === session);
    if (repeated && action !== "export") {
      if (action === "parent") repeated.requested = requested; // It is wanted again, whatever happened in between.
      return;
    }
    // An added study stays on this PC for as long as the ones it was added to.
    const task = { action, entry, options, session, requested, main: action === "add" ? [...first] : [] };
    if (action === "parent") {
      // It replaces the studies in this window, so what was still on its way to them is not wanted anymore.
      desktop.browsed(requested).catch(console.error);
      const kept = waiting.filter(other => ["new", "export"].includes(other.action));
      waiting.splice(0, waiting.length, task, ...kept);
      if (running && !["new", "export"].includes(running.action)) {
        desktop.stopOpening([entry.study]).catch(console.error);
      } else if (running) {
        await retrieve(waiting.shift());
        return;
      }
    } else waiting.push(task);
    paint();
    if (running) return;
    while ((running = waiting.shift())) {
      paint();
      await retrieve(running);
    }
    paint();
  }

  function place(entry) {
    selected = entry;
    // A second click while the study loads only adds it.
    placing = placing === entry.study && stateOf(entry) ? undefined : entry.study;
    if (placing) placed.add(entry.study);
    else placed.delete(entry.study);
    placeStudy(placing);
    paint();
    if (placing) void run("add", entry);
  }

  async function download({ study, patient, server, title, name, date }) {
    try {
      await jsonRequest("/api/download-jobs", post({ server, studies: [{
        study, patient, name: title, patient_name: name, date,
      }] }));
      void monitorDownloads();
      onStatus("Study queued for download.");
    } catch (error) {
      onStatus(error.message);
    }
  }

  // An entry can have an onStatus of its own. Its second argument tells that the study did not open.
  async function retrieve(task) {
    const { action, entry, options, main, session: asked } = task;
    const say = entry.onStatus ?? onStatus;
    const { study, patient, server } = entry;
    const progress = { message: entry.title, patient: entry.name, detail: entry.date, state: "Opening",
      total: entry.instances > 0 ? entry.instances : undefined };
    const progressive = Boolean(desktop.progressivePacs) && action !== "export";
    const unwanted = () => action === "add" && session !== asked;
    const request = () => ({ requested: task.requested, name: [entry.name, entry.title].filter(Boolean).join(" · ") });
    let note = "";
    let previewOpened = false;
    let stopped = false; // Another study was opened instead.
    try {
      say("Opening study…");
      showTransfer(progress);
      const response = await desktop.request("/api/retrieve", post({ server, temporary: true, progressive, with: main,
        // Without an id nothing stops it: it does not belong to what this viewer shows.
        ...(action !== "export" && { viewer: action === "new" ? "" : desktop.viewer, replace: action === "parent" }), studies: [{ study, patient }] }));
      if (!response.ok) throw Error((await response.json()).error || "Could not retrieve the study.");
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffered = "", result, finished = false, failure;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const lines = (buffered + value).split("\n");
          buffered = lines.pop();
          for (const line of lines) {
            if (!line) continue;
            const event = JSON.parse(line);
            if (event.preview && !previewOpened && !unwanted()) {
              // The viewer follows the transfer from here and shows each image as it arrives.
              previewOpened = await desktop.openCachedStudies(event.preview, action, true, request()) !== false;
              if (previewOpened) say(note);
            }
            if (event.started) progress.state = "Contacting PACS…";
            if (event.phase === "downloading") progress.state = "Downloading";
            if (event.phase === "finalizing") progress.state = "Finalizing";
            if (event.phase === "cached") progress.state = "Opening cached study";
            if (Number.isInteger(event.completed)) progress.completed = event.completed;
            if (Number.isInteger(event.received_instances)) progress.completed = event.received_instances;
            if (event.total > 0 && !progress.total) progress.total = event.total;
            if (Number.isInteger(event.instances) && event.cache) result = event;
            if (event.error) failure = event.error;
            if (event.stopped) stopped = task.stopped = true;
            if (event.warning && entry.onStatus) {
              note = event.warning;
              if (previewOpened) say(note);
            } else if (event.warning) window.alert(event.warning);
            if (event.finished) finished = true;
            showTransfer(progress);
          }
        }
      } finally {
        reader.releaseLock();
      }
      if (!result || !finished) {
        throw Error(failure || "The study transfer did not finish.");
      }
      showTransfer({ ...progress, state: "Ready", finished: true });
      const ready = [{ study, cache: result.cache }];
      if (action === "export") {
        onStatus("");
        void exportStudies(ready, options); // It reports for itself.
      } else if (!previewOpened && !unwanted()) {
        await desktop.openCachedStudies(ready, action, false, request());
        say(note);
      }
    } catch (error) {
      showTransfer({ ...progress, state: stopped ? "Stopped" : "Failed", finished: true });
      if (!previewOpened) placed.delete(study);
      if (placing === study && !previewOpened) placeStudy(placing = undefined);
      // Once a study is on screen, the viewer reports what is missing and offers to retry.
      if (!previewOpened) say(stopped ? "" : error.message, !stopped);
    }
  }

  function showMenu(event, button) {
    menu.querySelector('[data-action="add"]').hidden = opened.has(selected.study);
    context.show(event, button);
  }

  toggleAdded.onclick = event => {
    // The heading around the button folds the list.
    event.preventDefault();
    showAdded = !showAdded;
    paint();
  };

  function stateOf({ study }) {
    return running?.entry.study === study ? "Loading…" : waiting.some(task => task.entry.study === study) ? "Queued" : "";
  }

  function paint() {
    const others = entries.filter(entry => !first.has(entry.study) || !opened.has(entry.study));
    const isAdded = entry => opened.has(entry.study) && !stateOf(entry);
    const visible = others.filter(entry => showAdded || placed.has(entry.study) || !isAdded(entry));
    toggleAdded.hidden = !others.some(entry => isAdded(entry) && !placed.has(entry.study));
    toggleAdded.title = showAdded ? "Hide added studies" : "Show added studies";
    toggleAdded.setAttribute("aria-label", toggleAdded.title);
    toggleAdded.classList.toggle("is-showing", showAdded);
    if (!visible.includes(selected)) selected = undefined;
    list.replaceChildren(...visible.map(entry => {
      const row = document.createElement("li");
      const button = document.createElement("button");
      const title = document.createElement("strong");
      const detail = document.createElement("small");
      const state = stateOf(entry);
      title.textContent = entry.title;
      detail.textContent = [state, ...details(entry)].filter(Boolean).join(" · ");
      const added = isAdded(entry);
      button.title = [entry.title, [entry.when, entry.modality].filter(Boolean).join(" · "), added && "Added to this window"]
        .filter(Boolean).join("\n");
      button.type = "button";
      const select = () => { selected = entry; };
      button.onclick = select;
      button.ondblclick = () => run("add", entry);
      button.oncontextmenu = event => {
        event.preventDefault();
        select();
        showMenu(event, button);
      };
      button.onkeydown = event => {
        if (event.key === "Enter") {
          event.preventDefault();
          select();
          void run("add", entry);
        } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
          event.preventDefault();
          select();
          showMenu(null, button);
        }
      };
      button.append(title, detail);
      const toWindow = document.createElement("button");
      const awaited = placing === entry.study && Boolean(state);
      toWindow.type = "button";
      toWindow.className = "place-study";
      toWindow.title = awaited ? "Opens in the active window once loaded" : "Add to active window";
      toWindow.setAttribute("aria-label", "Add " + entry.title + " to active window");
      toWindow.setAttribute("aria-pressed", String(awaited));
      toWindow.classList.toggle("is-added", added);
      // An added study shows the check, and pointing at it brings its icon back.
      toWindow.innerHTML = '<svg class="place-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M12 9v6M9 12h6"/></svg>' +
        (added ? '<svg class="added-icon" viewBox="0 0 24 24" role="img" aria-label="Added"><path d="m5 13 4 4L19 7"/></svg>' : "");
      toWindow.onclick = () => place(entry);
      row.append(button, toWindow);
      return row;
    }));
    panel.hidden = !others.length;
  }

  async function show(id, studyIds, studyModalities = []) {
    opened = new Set(studyIds);
    if (!id) {
      session++;
      placed.clear();
      waiting.splice(0, waiting.length, ...waiting.filter(({ action }) => action !== "add"));
    }
    const requested = [...new Set(studyModalities.filter(modality => /^[A-Z0-9_]{1,16}$/.test(modality)))].sort();
    if (id === patientId && requested.join(",") === modalities.join(",")) {
      paint();
      return;
    }
    patientId = id;
    modalities = requested;
    const ticket = ++revision;
    if (id !== listedPatient) {
      listedPatient = id;
      first = opened;
      entries = [];
    }
    // Another kind of study can be active now. What was added stays in the list.
    const added = entries.filter(entry => opened.has(entry.study));
    entries = added;
    context.hide();
    paint();
    if (!id || id.length > 64 || /[*?\\]/.test(id) || !requested.length) return;
    try {
      const settings = await jsonRequest("/api/settings");
      let preferred;
      try { preferred = localStorage.getItem("pacs-server"); } catch { /* Use the configured server. */ }
      const server = [preferred, settings.selected, settings.servers[0]?.id]
        .find(id => id && settings.servers.some(server => server.id === id));
      if (!server || ticket !== revision) return;
      const query = new URLSearchParams({ PatientID: id, server, limit: "200", order: "newest" });
      requested.slice(0, 8).forEach(modality => query.append("modality", modality));
      const result = await jsonRequest("/dicomweb/studies?" + query);
      if (ticket !== revision) return;
      entries = result.filter(item => {
        const values = item["00080061"]?.Value || [];
        return studyField(item, "00100020") === id && studyField(item, "0020000D")
          && (!values.length || values.some(modality => requested.includes(modality)));
      })
        .map(item => otherStudyEntry(item, server))
        .concat(added)
        .filter((entry, i, all) => all.findIndex(other => other.study === entry.study) === i)
        .sort((a, b) => (b.when > a.when) - (b.when < a.when));
      // Hide studies the PACS reports as empty. A missing count is unknown, so those stay.
      entries = entries.filter(entry => entry.instances !== 0);
      paint();
    } catch {
      if (ticket === revision) patientId = undefined;
    }
  }
  return { show, open: entry => run("parent", entry) };
}
