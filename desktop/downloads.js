"use strict";

const byId = id => document.getElementById(id);
const status = byId("status");
const dialog = byId("export-dialog");
let busy = false;
let all = [];
let revision = 0;
const studyMenu = connectStudyMenu(byId("downloads-study-menu"), action => {
  if (action === "download") showExport();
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
function showExport() {
  if (busy || !table.selection().length) return;
  byId("zip").checked = false;
  dialog.returnValue = "";
  dialog.showModal();
}
byId("export").onclick = showExport;
dialog.addEventListener("close", async () => {
  const selected = table.selection();
  if (dialog.returnValue !== "export" || !selected.length) return;
  busy = true;
  updateActions();
  try {
    status.textContent = "Exporting selected studies…";
    const result = await window.pacsmanDesktop.exportStudies(selected, byId("zip").checked);
    status.textContent = result ? "Exported " + result.instances + " DICOM files to " + result.path : "Export canceled.";
  } catch (error) { status.textContent = error.message; }
  finally { busy = false; updateActions(); }
});
byId("refresh").onclick = () => refresh();
byId("delete").onclick = () => deleteStudies(false);
byId("delete-all").onclick = () => deleteStudies(true);
window.addEventListener("focus", () => { if (!busy) refresh(); });
refresh();
