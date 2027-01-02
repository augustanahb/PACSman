"use strict";

function createExportDialog(onChoose) {
  const dialog = document.createElement("dialog");
  dialog.className = "export-dialog";
  dialog.setAttribute("aria-labelledby", "export-title");
  dialog.innerHTML = `
    <form method="dialog">
      <h2 id="export-title">Export images</h2>
      <p>Selected studies</p>
      <fieldset>
        <legend>Format</legend>
        <label><input name="format" type="radio" value="dicom" checked> DICOM</label>
        <label><input name="format" type="radio" value="jpeg"> JPEG</label>
        <label><input name="format" type="radio" value="mp4"> MP4</label>
      </fieldset>
      <label class="export-fps" hidden>Frames per second
        <select name="fps">${[5, 10, 12, 15, 20, 24, 30, 60].map(fps => `<option${fps === 12 ? " selected" : ""}>${fps}</option>`).join("")}</select>
      </label>
      <label class="export-zip"><input name="zip" type="checkbox"> Create a ZIP per patient</label>
      <div class="export-actions">
        <button value="cancel">Cancel</button>
        <button value="export">Choose folder…</button>
      </div>
    </form>`;
  document.body.append(dialog);
  const form = dialog.querySelector("form");
  const showFps = () => { form.querySelector(".export-fps").hidden = form.elements.format.value !== "mp4"; };
  form.addEventListener("change", showFps);
  let studies;
  dialog.addEventListener("close", () => {
    const selected = studies;
    studies = undefined;
    if (dialog.returnValue === "export" && selected?.length) {
      const fields = new FormData(form);
      onChoose(selected, { format: fields.get("format"), zip: fields.has("zip"), fps: Number(fields.get("fps")) });
    }
  });
  return selected => {
    if (!selected.length || dialog.open) return;
    studies = selected;
    form.reset();
    form.elements.format.value = viewerPreferences.read().exportFormat;
    showFps();
    dialog.returnValue = "";
    dialog.showModal();
  };
}

/* Progress of the exports that this window started, as cards in its sidebar, or along the bottom of Downloads.
   The patient list is a page inside the viewer. The viewer keeps its exports, and both pages show them, so that
   they stay in sight when a study opens. */
const exportPage = window.parent !== window && window.parent.exportStudies ? window.parent : window;
const exportFormats = { dicom: ["DICOM", "DICOM file"], jpeg: ["JPEG", "JPEG image"], mp4: ["MP4", "MP4 video"] };

async function exportStudies(entries, options) {
  if (exportPage !== window) return exportPage.exportStudies(entries, options);
  const desktop = window.pacsmanDesktop;
  const id = crypto.randomUUID();
  const [format, unit] = exportFormats[options.format];
  const show = job => { exportStudies.jobs.set(id, job); for (const view of exportStudies.views) view(); };
  const close = () => { exportStudies.jobs.delete(id); for (const view of exportStudies.views) view(); };
  let running = true, canceled = false;
  const cancel = () => {
    canceled = true;
    show({ ...exportStudies.jobs.get(id), detail: "Canceling…", cancel: undefined });
    desktop.request("/api/downloads/export/cancel", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }) }).catch(console.error);
  };
  // Until a folder is chosen there is no export, so nothing is shown.
  const follow = async () => {
    while (running) {
      try {
        const { stage, done, total } = await (await desktop.request("/api/downloads/export?id=" + id)).json();
        if (running && !canceled && stage) {
          const counted = stage === "exporting" && total > 0;
          show({ title: "Exporting to " + format, cancel,
            detail: counted ? Math.floor(done).toLocaleString("en-US") + " of " + total.toLocaleString("en-US")
              : stage === "zipping" ? "Creating the ZIP…" : "Preparing…",
            done: counted ? done : undefined, total });
        }
      } catch { /* The export itself reports what went wrong. */ }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  };
  void follow();
  try {
    const result = await desktop.exportStudies(entries, options, id);
    running = false;
    if (!result || result.canceled) return close();
    show({ title: "Exported " + result.instances.toLocaleString("en-US") + " " + unit + (result.instances === 1 ? "" : "s"),
      detail: result.path, close });
    setTimeout(close, 6000);
  } catch (error) {
    running = false;
    show({ title: "Export failed", detail: error.message, failed: true, close });
  }
}
exportStudies.jobs = new Map();
exportStudies.views = new Set();

(() => {
  const list = document.createElement("div");
  const sidebar = document.getElementById("notices");
  const transfers = document.getElementById("sidebar-transfers");
  list.className = "export-jobs";
  if (sidebar) sidebar.after(list);
  else if (transfers) transfers.before(list);
  else document.body.append(list);
  const { jobs, views } = exportPage.exportStudies;
  const cards = new Map();

  function makeCard() {
    const card = document.createElement("div");
    card.className = "export-job";
    card.setAttribute("role", "group");
    card.innerHTML = `<strong role="status"></strong><span class="export-percent"></span>
      <progress-bar aria-label="Export progress"></progress-bar><span class="export-detail"></span><button type="button"></button>`;
    return card;
  }

  function view() {
    for (const [id, card] of cards) if (!jobs.has(id)) { card.remove(); cards.delete(id); }
    for (const [id, job] of jobs) {
      if (!cards.has(id)) { cards.set(id, makeCard()); list.append(cards.get(id)); }
      const card = cards.get(id);
      const [title, percent, bar, detail, button] = card.children;
      const set = (element, text) => { if (element.textContent !== text) element.textContent = text; };
      card.classList.toggle("is-finished", !!job.close);
      card.classList.toggle("is-failed", !!job.failed);
      card.setAttribute("aria-label", job.title);
      set(title, job.title);
      set(percent, job.done === undefined ? "" : Math.floor(100 * job.done / job.total) + "%");
      bar.hidden = !!job.close;
      if (job.done === undefined) bar.removeAttribute("value");
      else { bar.max = job.total; bar.value = job.done; }
      set(detail, job.detail);
      detail.title = job.close ? job.detail : "";
      set(button, job.close ? "×" : "Cancel");
      button.className = job.close ? "close-button" : "";
      button.setAttribute("aria-label", job.close ? "Close message" : "Cancel export");
      button.disabled = !(job.close || job.cancel);
      button.onclick = job.close || job.cancel;
    }
  }
  views.add(view);
  window.addEventListener("pagehide", () => views.delete(view));
  view();
})();
