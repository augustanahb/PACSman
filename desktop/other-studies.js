"use strict";

function createOtherStudies(desktop, onStatus) {
  const panel = document.getElementById("other-studies");
  const list = panel.querySelector("ul");
  const menu = document.getElementById("other-studies-menu");
  let selected;
  let patientId;
  let opened = new Set();
  let entries = [];
  let revision = 0;
  let busy = false;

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
      patientId = undefined;
      void show(id, opened);
    }
    else void run(action, selected);
  });

  async function run(action, entry, options) {
    if (!entry || busy) return;
    busy = true;
    const { study, patient, server } = entry;
    try {
      if (action === "download") {
        await jsonRequest("/api/download-jobs", post({ server, studies: [{
          study, patient, name: entry.title, patient_name: entry.name, date: entry.date,
        }] }));
        onStatus("Study queued for download.");
        return;
      }
      onStatus("Opening study…");
      const response = await desktop.request("/api/retrieve", post({ server, temporary: true, studies: [{ study, patient }] }));
      if (!response.ok) throw Error((await response.json()).error || "Could not retrieve the study.");
      const events = (await response.text()).trim().split("\n").map(line => JSON.parse(line));
      const result = events.find(event => Number.isInteger(event.instances) && event.cache);
      if (!result || !events.some(event => event.finished)) {
        throw Error(events.find(event => event.error)?.error || "The study transfer did not finish.");
      }
      const ready = [{ study, cache: result.cache }];
      if (action === "export") {
        onStatus(exportStatus(await desktop.exportStudies(ready, options.zip, options.format), options.format));
      } else {
        await desktop.openCachedStudies(ready, action);
        onStatus("");
      }
    } catch (error) {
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
      const title = document.createElement("strong");
      const detail = document.createElement("small");
      title.textContent = entry.title;
      detail.textContent = [entry.when, entry.modality].filter(Boolean).join(" · ");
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
      button.append(title, detail);
      row.append(button);
      return row;
    }));
    panel.hidden = !visible.length;
  }

  async function show(id, studyIds) {
    opened = new Set(studyIds);
    if (id === patientId) {
      paint();
      return;
    }
    patientId = id;
    const ticket = ++revision;
    entries = [];
    context.hide();
    paint();
    if (!id || id.length > 64 || /[*?\\]/.test(id)) return;
    try {
      const settings = await jsonRequest("/api/settings");
      let preferred;
      try { preferred = localStorage.getItem("pacs-server"); } catch { /* Use the configured server. */ }
      const server = [preferred, settings.selected, settings.servers[0]?.id]
        .find(id => id && settings.servers.some(server => server.id === id));
      if (!server || ticket !== revision) return;
      const query = new URLSearchParams({ PatientID: id, server, limit: "200", order: "newest" });
      const result = await jsonRequest("/dicomweb/studies?" + query);
      if (ticket !== revision) return;
      entries = result.filter(item => studyField(item, "00100020") === id && studyField(item, "0020000D"))
        .map(item => ({ study: studyField(item, "0020000D"), patient: id, server, when: studyDateTime(item),
          date: studyDate(item), modality: (item["00080061"]?.Value || []).join(", "),
          title: studyField(item, "00081030") || "DICOM study",
          name: studyField(item, "00100010")?.Alphabetic?.replaceAll("^", " ").trim() || "" }));
      paint();
    } catch {
      if (ticket === revision) patientId = undefined;
    }
  }
  return { show };
}
