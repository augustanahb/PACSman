"use strict";

const byId = id => document.getElementById(id);
const status = byId("status");
const companion = document.body.hasAttribute("data-companion");
if (companion) {
  byId("delete").hidden = true;
  byId("delete-all").hidden = true;
  byId("downloads-study-menu").querySelector('[data-action="delete"]').hidden = true;
}
let busy = false;
let all = [];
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
      byId("downloads-study-menu").querySelector('[data-action="open-folder"]').disabled = table.selection().length !== 1;
      studyMenu.show(event, row);
    }
  },
});

function updateActions(selected = table.selection()) {
  for (const id of ["open", "export", "delete"]) byId(id).disabled = busy || !selected.length;
  byId("delete-all").disabled = busy || !all.length;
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

async function refresh(message, preserveStatus = false) {
  const ticket = ++revision;
  try {
    const items = await request(companion ? "/api/companion/studies" : "/api/downloads");
    if (ticket !== revision) return;
    const changed = JSON.stringify(all) !== JSON.stringify(items);
    all = items;
    if (changed) table.setItems(items, true, !companion);
    if (!preserveStatus || (changed && !busy)) {
      status.textContent = message || (companion
        ? (items.length ? items.length + " cached studies" : "No Companion studies are cached yet.")
        : (items.length ? items.length + " downloaded studies" : "No downloaded studies."));
    }
    return true;
  } catch (error) {
    if (ticket === revision) status.textContent = error.message;
  }
}

async function openStudies(selected, target = "parent") {
  if (busy || !selected.length) return;
  busy = true;
  updateActions();
  status.textContent = "Checking the PACS for new images…";
  try {
    // Never blocks opening: an unreachable PACS leaves the saved copy as it is.
    const { warnings, replacements } = await request("/api/downloads/refresh",
      { entries: selected.map(({ study, cache }) => ({ study, cache })) });
    // A complete copy from the PACS opens in place of a cached study that misses images.
    selected = selected.map(entry => {
      const newer = replacements.find(({ study, cache }) => study === entry.study && cache === entry.cache);
      return newer ? { ...entry, cache: newer.replacement } : entry;
    });
    if (warnings.length) window.alert(warnings.join("\n"));
  } catch (error) { console.warn(error); }
  status.textContent = selected.length === 1 ? "Opening study…" : `Opening ${selected.length} studies…`;
  try { await window.pacsmanDesktop.openCachedStudies(selected, target); }
  catch (error) { status.textContent = error.message; }
  finally { busy = false; updateActions(); }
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
    status.textContent = "Exporting selected studiesâ€¦";
    const result = await window.pacsmanDesktop.exportStudies(selected, options.zip, options.format);
    status.textContent = exportStatus(result, options.format);
  } catch (error) { status.textContent = error.message; }
  finally { busy = false; updateActions(); }
});
function showExport() {
  if (!busy) chooseExport(table.selection());
}
byId("export").onclick = showExport;
byId("refresh").onclick = () => refresh();
byId("delete").onclick = () => deleteStudies(false);
byId("delete-all").onclick = () => deleteStudies(true);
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
  const clearQueue = byId("clear-transfer-queue");
  const rows = new Map();
  const pendingActions = new Set();
  const stateLabels = {
    queued: "Queued", running: "Downloading", pausing: "Pausing", paused: "Paused",
    canceling: "Canceling", canceled: "Canceled", failed: "Failed", finished: "Finished",
  };
  let finished = new Set();
  let polling = false;
  let clearing = false;
  section.hidden = false;

  function showTransferError(message = "") {
    errorMessage.textContent = message;
    errorMessage.hidden = !message;
  }

  function formatBytes(value) {
    if (value == null) return "—";
    if (value < 1024) return value + " B";
    if (value < 1024 ** 2) return (value / 1024).toFixed(1) + " KB";
    return (value / 1024 ** 2).toFixed(1) + " MB";
  }

  let menuJob;
  const menuElement = byId("transfer-menu");
  const transferMenu = connectStudyMenu(menuElement, async action => {
    const id = menuJob;
    const entry = rows.get(id)?.entry;
    if (action === "open" || action === "open-folder" || action === "export") {
      if (entry && !busy) {
        if (action === "open") await openStudies([entry]);
        else if (action === "open-folder") await openStudyFolder(entry);
        else chooseExport([entry]);
      }
      return;
    }
    pendingActions.add(id);
    showTransferError();
    try {
      await request("/api/download-jobs/control", {id, action});
      if (action === "resume") {
        await window.pacsmanDesktop.reportTransferProgress({
          message: "Download queued", detail: "", finished: false, managed: true,
        });
      }
    } catch (error) {
      showTransferError(error.message);
    } finally {
      pendingActions.delete(id);
      await pollTransfers();
    }
  });

  function showJobMenu(event, row, id) {
    event.preventDefault();
    transferMenu.hide();
    const allowed = {
      pause: ["queued", "running"],
      resume: ["paused", "failed"],
      cancel: ["queued", "running", "paused", "failed"],
    };
    const state = rows.get(id)?.state;
    const completed = state === "finished" && !!rows.get(id)?.entry && !busy;
    if (pendingActions.has(id) || (!completed && !Object.values(allowed).some(states => states.includes(state)))) return;
    for (const button of menuElement.querySelectorAll("button")) {
      const states = allowed[button.dataset.action];
      button.hidden = completed === !!states;
      button.disabled = states ? !states.includes(state) : !completed;
    }
    menuJob = id;
    transferMenu.show(event.type === "contextmenu" ? event : null, row);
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
      const progress = document.createElement("progress");
      progress.setAttribute("aria-label", "Download progress");
      cells[4].append(progress, summary);
      element.tabIndex = 0;
      const openFinished = () => {
        if (row.entry) void openStudies([row.entry]);
      };
      element.addEventListener("dblclick", openFinished);
      element.addEventListener("contextmenu", event => showJobMenu(event, element, job.id));
      element.addEventListener("keydown", event => {
        if (event.key === "Enter" && row.entry) {
          event.preventDefault();
          openFinished();
        }
        if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
          showJobMenu(event, element, job.id);
        }
      });
      row = {element, cells, label, received, progress};
      rows.set(job.id, row);
    }
    if (row.state !== job.state && menuJob === job.id && !menuElement.hidden) transferMenu.hide();
    row.state = job.state;
    row.entry = job.state === "finished" && job.cache && job.study ? {study: job.study, cache: job.cache} : null;
    const {cells, label, received, progress} = row;
    for (const [index, value] of [job.date, job.patient_name, job.patient_id, job.name].entries()) {
      cells[index].textContent = value || "—";
      cells[index].title = value || "";
    }
    const count = job.completed ?? 0;
    const knownTotal = job.total > 0 && job.total >= count;
    label.textContent = job.state === "running" && job.retrying ? "Retrying…" : job.activity || stateLabels[job.state];
    received.textContent = knownTotal ? `${count}/${job.total}` : `${count} received`;
    received.title = knownTotal ? `${count} of ${job.total} slices received` : `${count} slices received`;
    label.title = job.error || "";
    progress.hidden = !["running", "paused", "pausing"].includes(job.state);
    if (knownTotal) {
      progress.max = job.total;
      progress.value = job.completed || 0;
    } else {
      progress.removeAttribute("value");
    }
    cells[5].textContent = job.state === "running" && job.bytes_per_second != null
      ? formatBytes(job.bytes_per_second) + "/s" : "—";
  }

  async function pollTransfers() {
    if (document.hidden || polling) return;
    polling = true;
    try {
      const jobs = await request("/api/download-jobs");
      const visible = jobs.filter(job => job.state !== "finished");
      const ids = new Set(visible.map(job => job.id));
      for (const [id, row] of rows) {
        if (ids.has(id)) continue;
        if (menuJob === id) transferMenu.hide();
        row.element.remove();
        rows.delete(id);
      }
      visible.forEach(renderJob);
      clearQueue.disabled = clearing || !visible.some(job => ["queued", "paused", "failed", "canceled"].includes(job.state));
      transferTable.hidden = !visible.length;
      byId("transfers-empty").hidden = !!visible.length;
      const completed = new Set(jobs.filter(job => job.state === "finished" && job.cache).map(job => job.id));
      if (![...completed].some(id => !finished.has(id)) || await refresh(undefined, true)) finished = completed;
    } catch (error) {
      showTransferError(error.message);
    } finally {
      polling = false;
    }
  }
  clearQueue.addEventListener("click", async () => {
    clearing = true;
    clearQueue.disabled = true;
    showTransferError();
    try {
      await request("/api/download-jobs/control", {action: "clear-queue"});
    } catch (error) {
      showTransferError(error.message);
    } finally {
      clearing = false;
      await pollTransfers();
    }
  });
  window.addEventListener("focus", pollTransfers);
  document.addEventListener("visibilitychange", pollTransfers);
  setInterval(pollTransfers, 750);
  pollTransfers();
}
