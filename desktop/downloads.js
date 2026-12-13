"use strict";

const byId = id => document.getElementById(id);
const status = byId("status");
let busy = false;
let all = [];
let revision = 0;
const studyMenu = connectStudyMenu(byId("downloads-study-menu"), action => {
  if (action === "export") showExport();
  else if (action === "delete") deleteStudies(false);
  else openStudies(table.selection(), action === "open" ? "parent" : action);
});
const table = createStudyTable(byId("downloads"), studyColumns(true), {
  reorder: true,
  onSelection: updateActions,
  onOpen: openStudies,
  onContext(event, row) {
    if (!busy) studyMenu.show(event, row);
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

async function refresh(message) {
  const ticket = ++revision;
  try {
    const items = await request("/api/downloads");
    if (ticket !== revision) return;
    all = items;
    table.setItems(items, true);
    status.textContent = message || (items.length ? items.length + " downloaded studies" : "No downloaded studies.");
  } catch (error) {
    if (ticket === revision) status.textContent = error.message;
  }
}

async function openStudies(selected, target = "parent") {
  if (busy || !selected.length) return;
  try { await window.pacsmanDesktop.openCachedStudies(selected, target); }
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
refresh();

if (window.pacsmanDesktop?.managedDownloads) {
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
  let finished = null;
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

  function renderJob(job) {
    let row = rows.get(job.id);
    if (!row) {
      const element = transferBody.insertRow();
      const cells = Array.from({length: 6}, () => element.insertCell());
      const label = document.createElement("span");
      const progress = document.createElement("progress");
      progress.setAttribute("aria-label", "Download progress");
      cells[1].append(label, progress);
      const buttons = {};
      for (const action of ["pause", "resume", "cancel"]) {
        const button = document.createElement("button");
        button.textContent = action[0].toUpperCase() + action.slice(1);
        button.addEventListener("click", async () => {
          pendingActions.add(job.id);
          Object.values(buttons).forEach(button => { button.disabled = true; });
          showTransferError();
          try {
            await request("/api/download-jobs/control", {id: job.id, action});
            if (action === "resume") {
              await window.pacsmanDesktop.reportTransferProgress({
                message: "Download queued", detail: "", finished: false, managed: true,
              });
            }
          } catch (error) {
            showTransferError(error.message);
          } finally {
            pendingActions.delete(job.id);
            await pollTransfers();
          }
        });
        buttons[action] = button;
        cells[5].append(button);
      }
      row = {element, cells, label, progress, buttons};
      rows.set(job.id, row);
    }
    const {cells, label, progress, buttons} = row;
    cells[0].textContent = [job.name, job.date].filter(Boolean).join(" · ");
    const count = job.total ? (job.completed ?? 0) + " / " + job.total : job.completed;
    label.textContent = stateLabels[job.state] + (count ? " · " + count : "");
    label.title = job.error || "";
    progress.hidden = !["running", "paused", "pausing"].includes(job.state);
    if (job.total > 0) {
      progress.max = job.total;
      progress.value = job.completed || 0;
    } else {
      progress.removeAttribute("value");
    }
    cells[2].textContent = Math.floor(job.seconds / 60) + ":" + String(job.seconds % 60).padStart(2, "0");
    cells[3].textContent = formatBytes(job.received_bytes);
    cells[4].textContent = job.state === "running" && job.bytes_per_second != null
      ? formatBytes(job.bytes_per_second) + "/s" : "—";
    const pending = pendingActions.has(job.id);
    buttons.pause.disabled = pending || !["queued", "running"].includes(job.state);
    buttons.resume.disabled = pending || !["paused", "failed"].includes(job.state);
    buttons.cancel.disabled = pending || !["queued", "running", "paused", "failed"].includes(job.state);
  }

  async function pollTransfers() {
    if (document.hidden || polling) return;
    polling = true;
    try {
      const jobs = await request("/api/download-jobs");
      const ids = new Set(jobs.map(job => job.id));
      for (const [id, row] of rows) {
        if (ids.has(id)) continue;
        row.element.remove();
        rows.delete(id);
      }
      jobs.forEach(renderJob);
      clearQueue.disabled = clearing || !jobs.some(job => job.state === "queued");
      transferTable.hidden = !jobs.length;
      byId("transfers-empty").hidden = !!jobs.length;
      const completed = new Set(jobs.filter(job => job.state === "finished").map(job => job.id));
      if (finished && [...completed].some(id => !finished.has(id))) refresh();
      finished = completed;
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
