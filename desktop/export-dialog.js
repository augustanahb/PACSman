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

function exportStatus(result, format) {
  if (!result) return "Export canceled.";
  const unit = { dicom: "DICOM file", jpeg: "JPEG image", mp4: "MP4 video" }[format];
  return "Exported " + result.instances + " " + unit + (result.instances === 1 ? "" : "s") + " to " + result.path;
}
