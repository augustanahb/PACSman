"use strict";

const byId = id => document.getElementById(id);
const status = byId("status");
const companion = document.body.hasAttribute("data-companion");
if (companion) {
  byId("delete-actions").hidden = true;
  byId("refresh").title = "Refresh, and try the cache PC again";
  byId("downloads-study-menu").querySelector('[data-action="delete"]').hidden = true;
}
let busy = false;
let openingRun = 0; // The newest study being opened, while busy with only that.
let all = [];
let shared = { configured: false, studies: [], error: null };
let revision = 0;
const studyMenu = connectStudyMenu(byId("downloads-study-menu"), action => {
  if (action === "export") showExport();
  else if (action === "open-folder") openStudyFolder(table.selection()[0]);
  else if (action === "delete") deleteStudies(false);
  else openStudies(table.selection(), action === "open" ? "parent" : action);
});
const table = createStudyTable(byId("downloads"), studyColumns(true), {
  reorder: true,
  filters: companion,
  dragSelection: true,
  openSelection: true,
  onSelection: updateActions,
  onOpen: openStudies,
  onContext(event, row) {
    if (!busy) {
      byId("downloads-study-menu").querySelector('[data-action="open-folder"]').disabled =
        table.selection().length !== 1 || Boolean(table.selection()[0].shared);
      studyMenu.show(event, row);
    }
  },
});

function updateActions(selected = table.selection()) {
  for (const id of ["open", "open-more", "export", "delete"]) byId(id).disabled = (busy && !(openingRun && id.startsWith("open"))) || !selected.length;
  byId("delete-more").disabled = busy || !all.length;
  byId("refresh").disabled = busy;
}

async function request(url, data) {
  const response = await (window.pacsmanDesktop?.request || fetch)(url, data && {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error || "The PACS gateway returned an error.");
  return result;
}

// Studies on the cache PC are listed with the ones that Companion keeps on this PC.
async function worklist(retry) {
  const [own, listed] = await Promise.all([
    request("/api/companion/studies"), request("/api/shared-cache/studies" + (retry ? "?retry=1" : "")),
  ]);
  // Keep the last list while the cache PC cannot be reached. Its studies still open, from the PACS if needed.
  shared = listed.error ? { ...listed, studies: shared.studies } : listed;
  const known = new Set(own.map(({ study }) => study));
  const order = item => ["00080020", "00080030"].map(tag => String(studyField(item, tag)).padEnd(8, "0")).join(" ");
  return [...own, ...shared.studies.filter(({ study }) => !known.has(study))]
    .sort((a, b) => (order(a) < order(b)) - (order(a) > order(b)));
}

function worklistStatus(items) {
  const remote = items.filter(item => item.shared).length;
  const count = items.length + (items.length === 1 ? " cached study" : " cached studies");
  const text = !items.length ? (shared.configured ? "No cached studies yet." : "No cached studies. To list the studies of a cache PC, " +
      "set it up in Settings > PACS connection. Or turn on background downloads in Settings > Companion.")
    : remote === items.length ? count + " on the cache PC" : count + (remote ? ` · ${remote} on the cache PC` : "");
  return shared.error ? (items.length ? count + " · " : "") + shared.error : text;
}

async function refresh(message, preserveStatus = false, retry = false) {
  const ticket = ++revision;
  try {
    const problem = shared.error;
    const items = await (companion ? worklist(retry) : request("/api/downloads"));
    if (ticket !== revision) return;
    const changed = JSON.stringify(all) !== JSON.stringify(items);
    all = items;
    if (changed) table.setItems(items, true, !companion);
    if (!preserveStatus || ((changed || problem !== shared.error) && !busy)) {
      status.textContent = message || (companion
        ? worklistStatus(items)
        : (items.length ? items.length + " downloaded studies" : "No downloaded studies."));
    }
    return true;
  } catch (error) {
    if (ticket === revision) status.textContent = error.message;
  }
}

// Copies studies from the cache PC, and anything missing from the PACS. Returns the studies that can be opened.
// With onPreview, they open while they arrive.
async function fetchShared(selected, onPreview, target) {
  const wanted = selected.filter(entry => entry.shared);
  if (!wanted.length) return { ready: selected, errors: [] };
  const response = await (window.pacsmanDesktop?.request || fetch)("/api/retrieve", {
    method: "POST", headers: { "Content-Type": "application/json", Accept: "application/x-ndjson" },
    body: JSON.stringify({ temporary: true, progressive: Boolean(onPreview),
      ...(target && { viewer: target === "new" ? "" : window.pacsmanDesktop.viewer, replace: target === "parent" }),
      studies: wanted.map(entry => ({ study: entry.study, patient: String(studyField(entry, "00100020")) })) }),
  });
  if (!response.ok) throw Error((await response.json()).error || "The studies could not be copied.");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const caches = new Map();
  const errors = [];
  let pending = "";
  let finished = false;
  let source = "";
  let previewed = false;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const lines = (pending + value).split("\n");
    pending = lines.pop();
    for (const line of lines.filter(Boolean)) {
      const event = JSON.parse(line);
      if (event.finished) finished = true;
      if (event.preview && onPreview) {
        previewed = await onPreview(event.preview) !== false || previewed;
      }
      if (event.phase === "downloading") source = event.source === "cache" ? "Copying from the cache PC" : "Downloading from the PACS";
      if (Number.isInteger(event.received_instances)) status.textContent = `${source} · ${event.received_instances} images received`;
      if (event.warning) window.alert(event.warning);
      if (event.error && !event.stopped) errors.push(event.error); // Another study was opened instead of a stopped one.
      else if (Number.isInteger(event.instances)) caches.set(wanted[event.index].study, event.cache);
    }
  }
  if (!finished) throw Error("The connection ended before all studies arrived.");
  const ready = selected.map(entry => entry.shared ? caches.has(entry.study) && { study: entry.study, cache: caches.get(entry.study) } : entry)
    .filter(Boolean);
  return { ready, errors, previewed };
}

async function openStudies(selected, target = "parent") {
  // Another study can be chosen while one is still on its way.
  if ((busy && !openingRun) || !selected.length) return;
  busy = true;
  const requested = Date.now();
  const run = openingRun = Math.max(requested, openingRun + 1);
  const newest = () => run === openingRun;
  const done = () => { if (newest()) { busy = false; openingRun = 0; updateActions(); } };
  updateActions();
  const name = selected.length > 1 ? selected.length + " studies"
    : ["patient", "description"].map(id => studyColumns().find(([column]) => column === id)[2](selected[0])).filter(Boolean).join(" · ") || "The study";
  if (target === "parent") window.pacsmanDesktop.browsed(requested).catch(console.error);
  if (selected.some(entry => entry.shared)) {
    status.textContent = "Contacting the cache PC…";
    try {
      const alone = selected.every(entry => entry.shared);
      const { ready, errors, previewed } = await fetchShared(selected, alone && window.pacsmanDesktop.progressivePacs
        ? preview => window.pacsmanDesktop.openCachedStudies(preview, target, true, { requested, name }) : undefined, target);
      if (!newest() && target === "parent") return;
      selected = previewed ? [] : ready;
      status.textContent = errors.length ? errors.join(" ") : worklistStatus(all);
      if (errors.length && !previewed) window.alert(errors.join("\n"));
    } catch (error) {
      if (newest()) status.textContent = error.message;
      selected = [];
    }
    if (!selected.length) {
      done();
      return;
    }
  }
  // The viewer asks the PACS for newer images once the saved ones are on screen.
  status.textContent = selected.length === 1 ? "Opening study…" : `Opening ${selected.length} studies…`;
  try {
    if (await window.pacsmanDesktop.openCachedStudies(selected, target, false, { requested, name }) === false) {
      status.textContent = worklistStatus(all);
    }
  }
  catch (error) { status.textContent = error.message; }
  finally { done(); }
}

async function openStudyFolder(entry) {
  if (!entry) return;
  try { await request("/api/downloads/open-folder", {study: entry.study, cache: entry.cache}); }
  catch (error) { status.textContent = error.message; }
}

async function deleteStudies(everything) {
  const selected = table.selection();
  if (busy || (!everything && !selected.length)) return;
  if (!confirm(everything ? "Delete all downloaded studies from this computer?" : "Delete the selected cached studies?")) return;
  busy = true;
  updateActions();
  try {
    let deleted = 0, failed = 0;
    for (const entry of everything ? [{ all: true }] : selected.map(({study,cache}) => ({study,cache}))) {
      const result = await request("/api/downloads/delete", entry);
      deleted += result.deleted.length;
      failed += result.failed;
    }
    await refresh(deleted + " deleted" + (failed ? " · " + failed + " could not be deleted" : ""));
  } catch (error) { await refresh(error.message); }
  finally { busy = false; updateActions(); }
}

byId("open").onclick = () => openStudies(table.selection());
const chooseExport = createExportDialog(async (selected, options) => {
  if (busy) return;
  busy = true;
  updateActions();
  try {
    status.textContent = "Exporting selected studies…";
    const { ready, errors } = await fetchShared(selected);
    if (errors.length) throw Error(errors.join(" "));
    const result = await window.pacsmanDesktop.exportStudies(ready, options.zip, options.format);
    status.textContent = exportStatus(result, options.format);
  } catch (error) { status.textContent = error.message; }
  finally { busy = false; updateActions(); }
});
function showExport() {
  if (!busy) chooseExport(table.selection());
}
byId("export").onclick = showExport;
byId("refresh").onclick = () => refresh(undefined, false, true);
byId("delete").onclick = () => deleteStudies(false);
connectMenuButton(byId("open-more"), connectStudyMenu(byId("open-menu"), action => openStudies(table.selection(), action)));
connectMenuButton(byId("delete-more"), connectStudyMenu(byId("delete-menu"), () => deleteStudies(true)));
function connectMenuButton(button, menu) {
  // Pressing the arrow while its menu is open closes the menu, like pressing anywhere else.
  let wasOpen = false;
  button.addEventListener("pointerdown", () => { wasOpen = button.getAttribute("aria-expanded") === "true"; });
  button.addEventListener("click", () => {
    if (!wasOpen) menu.show(null, button, button.parentElement);
    wasOpen = false;
  });
}
window.addEventListener("focus", () => { if (!busy) refresh(); });
if (companion) setInterval(() => {
  if (!busy && !document.hidden) refresh(undefined, true);
}, 15000);
refresh();

if (!companion && window.pacsmanDesktop?.managedDownloads) {
  const section = byId("transfers");
  const transferTable = byId("transfer-table");
  const transferBody = transferTable.tBodies[0];
  const errorMessage = byId("transfer-error");
  const clearFailed = byId("clear-failed");
  const pauseAll = byId("pause-all");
  const resumeAll = byId("resume-all");
  const rows = new Map();
  const pendingActions = new Set();
  const stateLabels = {
    queued: "Queued", running: "Downloading", pausing: "Pausing", paused: "Paused",
    canceling: "Canceling", canceled: "Canceled", failed: "Failed", finished: "Finished",
  };
  let finished = new Set();
  let polling = false;
  let pollFailed = false;
  let changingAll = false;
  let jobs = [];

  function showTransferError(message = "") {
    errorMessage.textContent = message;
    errorMessage.hidden = !message;
    section.hidden = !message && !rows.size;
  }

  function formatBytes(value) {
    if (value < 1024) return value + " B";
    if (value < 1024 ** 2) return (value / 1024).toFixed(1) + " KB";
    return (value / 1024 ** 2).toFixed(1) + " MB";
  }

  const allowed = {
    pause: ["queued", "running"],
    resume: ["paused"],
    retry: ["failed"],
    cancel: ["running"],
    remove: ["queued", "paused", "failed", "canceled"],
  };

  async function control(id, action) {
    if (action === "retry") action = "resume";
    await request("/api/download-jobs/control", {id, action});
    if (action === "resume") {
      await window.pacsmanDesktop.reportTransferProgress({
        message: "Download queued", detail: "", finished: false, managed: true,
      });
    }
  }

  async function controlJob(id, action) {
    if (pendingActions.has(id)) return;
    pendingActions.add(id);
    showTransferError();
    showButtons(rows.get(id));
    try {
      await control(id, action);
    } catch (error) {
      showTransferError(error.message);
    } finally {
      pendingActions.delete(id);
      await pollTransfers();
    }
  }

  let menuJob;
  const menuElement = byId("transfer-menu");
  const transferMenu = connectStudyMenu(menuElement, action => controlJob(menuJob, action));

  function showJobMenu(event, row, id) {
    event.preventDefault();
    transferMenu.hide();
    const state = rows.get(id)?.state;
    if (pendingActions.has(id) || !Object.values(allowed).some(states => states.includes(state))) return;
    for (const button of menuElement.querySelectorAll("button")) button.hidden = !allowed[button.dataset.action].includes(state);
    menuJob = id;
    transferMenu.show(event.type === "contextmenu" ? event : null, row);
  }

  function showButtons(row) {
    if (!row) return;
    for (const button of row.buttons) {
      button.hidden = !allowed[button.dataset.action].includes(row.state);
      button.disabled = changingAll || pendingActions.has(row.id);
    }
  }

  function renderJob(job) {
    let row = rows.get(job.id);
    if (!row) {
      const element = transferBody.insertRow();
      const cells = Array.from({length: 6}, () => element.insertCell());
      const label = document.createElement("span");
      const received = document.createElement("span");
      const summary = document.createElement("div");
      summary.className = "transfer-progress-summary";
      summary.append(label, received);
      const progress = document.createElement("progress-bar");
      progress.setAttribute("aria-label", "Download progress");
      cells[4].append(progress, summary);
      const actions = document.createElement("div");
      actions.className = "transfer-buttons";
      actions.append(byId("transfer-buttons").content.cloneNode(true));
      actions.addEventListener("click", event => {
        const action = event.target.closest("button")?.dataset.action;
        if (action) void controlJob(job.id, action);
      });
      cells[5].append(actions);
      element.tabIndex = 0;
      element.addEventListener("contextmenu", event => showJobMenu(event, element, job.id));
      element.addEventListener("keydown", event => {
        if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
          showJobMenu(event, element, job.id);
        }
      });
      row = {id: job.id, element, cells, label, received, progress, buttons: actions.querySelectorAll("button")};
      rows.set(job.id, row);
    }
    if (row.state !== job.state && menuJob === job.id && !menuElement.hidden) transferMenu.hide();
    row.state = job.state;
    row.element.dataset.state = job.state;
    showButtons(row);
    const {cells, label, received, progress} = row;
    for (const [index, value] of [job.date, job.patient_name, job.patient_id, job.name].entries()) {
      cells[index].textContent = value || "—";
      cells[index].title = value || "";
    }
    const count = job.completed ?? 0;
    const knownTotal = job.total > 0 && job.total >= count;
    label.textContent = (job.state === "running" && job.retrying ? "Retrying…" : job.activity || stateLabels[job.state]) +
      (job.state === "running" && job.bytes_per_second ? " · " + formatBytes(job.bytes_per_second) + "/s" : "");
    received.textContent = knownTotal ? `${count}/${job.total}` : `${count} received`;
    received.title = knownTotal ? `${count} of ${job.total} slices received` : `${count} slices received`;
    label.title = job.error || "";
    progress.hidden = !["running", "paused", "pausing"].includes(job.state);
    progress.toggleAttribute("flat", job.state !== "running");
    if (knownTotal) {
      progress.max = job.total;
      progress.value = job.completed || 0;
    } else {
      progress.removeAttribute("value");
    }
  }

  async function pollTransfers() {
    if (document.hidden || polling) return;
    polling = true;
    try {
      jobs = await request("/api/download-jobs");
      if (pollFailed) showTransferError();
      pollFailed = false;
      const visible = jobs.filter(job => job.state !== "finished");
      const ids = new Set(visible.map(job => job.id));
      for (const [id, row] of rows) {
        if (ids.has(id)) continue;
        if (menuJob === id) transferMenu.hide();
        row.element.remove();
        rows.delete(id);
      }
      visible.forEach(renderJob);
      showBulkButtons();
      const completed = new Set(jobs.filter(job => job.state === "finished" && job.cache).map(job => job.id));
      if (![...completed].some(id => !finished.has(id)) || await refresh(undefined, true)) finished = completed;
    } catch (error) {
      pollFailed = true;
      showTransferError(error.message);
    } finally {
      polling = false;
    }
  }

  const inState = (...states) => jobs.filter(job => states.includes(job.state));

  function showBulkButtons() {
    section.hidden = errorMessage.hidden && !rows.size;
    transferTable.hidden = !rows.size;
    clearFailed.hidden = !inState("failed", "canceled").length;
    pauseAll.hidden = !inState("queued", "running", "pausing").length;
    resumeAll.hidden = !pauseAll.hidden || !inState("paused").length;
    clearFailed.disabled = resumeAll.disabled = changingAll;
    pauseAll.disabled = changingAll || !inState("queued", "running").length;
  }

  async function changeAll(change) {
    changingAll = true;
    showTransferError();
    showBulkButtons();
    rows.forEach(showButtons);
    try {
      await change();
    } catch (error) {
      showTransferError(error.message);
    } finally {
      changingAll = false;
      await pollTransfers();
    }
  }
  // One download that finishes or fails in the meantime must not keep the others from changing.
  async function controlAll(chosen, action) {
    const errors = [];
    for (const { id } of chosen) await control(id, action).catch(error => errors.push(error));
    if (chosen.length && errors.length === chosen.length) throw errors[0];
  }
  clearFailed.onclick = () => changeAll(() => request("/api/download-jobs/control", {action: "clear-failed"}));
  // The waiting downloads come first, so that none of them starts when a running one stops.
  pauseAll.onclick = () => changeAll(() => controlAll([...inState("queued"), ...inState("running")], "pause"));
  resumeAll.onclick = () => changeAll(() => controlAll(inState("paused"), "resume"));

  window.addEventListener("focus", pollTransfers);
  document.addEventListener("visibilitychange", pollTransfers);
  setInterval(pollTransfers, 750);
  pollTransfers();
}
