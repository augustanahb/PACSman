"use strict";

function createOtherStudies(desktop, onStatus, showTransfer, monitorDownloads) {
  const panel = document.getElementById("other-studies");
  const list = panel.querySelector("ul");
  const menu = document.getElementById("other-studies-menu");
  let selected;
  let patientId;
  let modalities = [];
  let opened = new Set();
  let entries = [];
  let revision = 0;
  let busy = false;
  const sliceCounts = new Intl.NumberFormat();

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

  async function run(action, entry, options) {
    if (!entry || busy) return;
    busy = true;
    const { study, patient, server } = entry;
    const progress = { message: entry.title, patient: entry.name, detail: entry.date, state: "Opening" };
    try {
      if (action === "download") {
        await jsonRequest("/api/download-jobs", post({ server, studies: [{
          study, patient, name: entry.title, patient_name: entry.name, date: entry.date,
        }] }));
        void monitorDownloads();
        onStatus("Study queued for download.");
        return;
      }
      onStatus("Opening study…");
      showTransfer(progress);
      const response = await desktop.request("/api/retrieve", post({ server, temporary: true, studies: [{ study, patient }] }));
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
            if (event.started) progress.state = "Downloading";
            if (event.phase === "cached") progress.state = "Opening cached study";
            if (Number.isInteger(event.completed)) progress.completed = event.completed;
            if (Number.isInteger(event.received_instances)) progress.completed = event.received_instances;
            if (event.total > 0) progress.total = event.total;
            if (Number.isInteger(event.instances) && event.cache) result = event;
            if (event.error) failure = event.error;
            if (event.warning) window.alert(event.warning);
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
        onStatus(exportStatus(await desktop.exportStudies(ready, options.zip, options.format), options.format));
      } else {
        await desktop.openCachedStudies(ready, action);
        onStatus("");
      }
    } catch (error) {
      if (action !== "download") showTransfer({ ...progress, state: "Failed", finished: true });
      onStatus(error.message);
    } finally {
      busy = false;
    }
  }

  function paint() {
    const visible = entries.filter(entry => !opened.has(entry.study));
    if (!visible.includes(selected)) selected = undefined;
    list.replaceChildren(...visible.map(entry => {
      const row = document.createElement("li");
      const button = document.createElement("button");
      const caption = document.createElement("span");
      const title = document.createElement("strong");
      const detail = document.createElement("small");
      caption.className = "other-study-caption";
      title.textContent = entry.title;
      detail.textContent = [entry.when, entry.modality].filter(Boolean).join(" · ");
      caption.append(title, detail);
      button.title = entry.title;
      button.type = "button";
      button.setAttribute("aria-pressed", String(entry === selected));
      const select = () => {
        selected = entry;
        for (const item of list.querySelectorAll("button")) item.setAttribute("aria-pressed", String(item === button));
      };
      button.onclick = select;
      button.ondblclick = () => run("add", entry);
      button.oncontextmenu = event => {
        event.preventDefault();
        select();
        context.show(event, button);
      };
      button.onkeydown = event => {
        if (event.key === "Enter") {
          event.preventDefault();
          select();
          void run("add", entry);
        } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
          event.preventDefault();
          select();
          context.show(null, button);
        }
      };
      button.append(caption);
      if (Number.isSafeInteger(entry.instances) && entry.instances > 0) {
        const count = document.createElement("small");
        count.className = "other-study-count";
        count.textContent = sliceCounts.format(entry.instances) + (entry.instances === 1 ? " slice" : " slices");
        button.append(count);
      }
      row.append(button);
      return row;
    }));
    panel.hidden = !visible.length;
  }

  async function show(id, studyIds, studyModalities = []) {
    opened = new Set(studyIds);
    const requested = [...new Set(studyModalities.filter(modality => /^[A-Z0-9_]{1,16}$/.test(modality)))].sort();
    if (id === patientId && requested.join(",") === modalities.join(",")) {
      paint();
      return;
    }
    patientId = id;
    modalities = requested;
    const ticket = ++revision;
    entries = [];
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
        .map(item => ({ study: studyField(item, "0020000D"), patient: id, server, when: studyDateTime(item),
          date: studyDate(item), modality: (item["00080061"]?.Value || []).join(", "),
          title: studyField(item, "00081030") || "DICOM study",
          instances: Number(String(item.instances ?? studyField(item, "00201208")) || NaN),
          name: studyField(item, "00100010")?.Alphabetic?.replaceAll("^", " ").trim() || "" }))
        .sort((a, b) => (b.when > a.when) - (b.when < a.when));
      // Hide studies the PACS reports as empty. A missing count is unknown, so those stay.
      entries = entries.filter(entry => entry.instances !== 0);
      paint();
    } catch {
      if (ticket === revision) patientId = undefined;
    }
  }
  return { show };
}
