"use strict";

const byId = id => document.getElementById(id);
const studies = byId("studies");
const status = byId("status");
const searchButton = byId("search").querySelector("button[type=submit]");

async function json(url, options) {
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "The gateway returned an error.");
  return data;
}


let pacsTransferTimer;

function pacsTransfer(message, details, dismiss = false) {
  clearTimeout(pacsTransferTimer);
  const panel = byId("pacs-transfer");
  if (message !== undefined) byId("pacs-transfer-label").textContent = message;
  if (details !== undefined) byId("pacs-transfer-details").textContent = details;
  panel.hidden = false;
  if (dismiss) pacsTransferTimer = setTimeout(() => { panel.hidden = true; }, 2200);
}

function formatTransferBytes(bytes) {
  const units = ["B", "KiB", "MiB", "GiB"];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return bytes.toFixed(unit ? 1 : 0) + " " + units[unit];
}


const searchStudyMenu = byId("search-study-menu");
const searchResults = createStudyTable(studies, studyColumns(), {
  onOpen: selected => retrieveSelected("open", selected),
  onContext(event, row) {
    if (searchButton.disabled) return;
    const bounds = row.getBoundingClientRect();
    searchStudyMenu.hidden = false;
    const x = event?.clientX ?? bounds.left, y = event?.clientY ?? bounds.bottom;
    searchStudyMenu.style.left = Math.max(0, Math.min(x, innerWidth - searchStudyMenu.offsetWidth - 5)) + "px";
    searchStudyMenu.style.top = Math.max(0, Math.min(y, innerHeight - searchStudyMenu.offsetHeight - 5)) + "px";
    searchStudyMenu.querySelector("button").focus();
  },
});
searchStudyMenu.addEventListener("click", event => {
  const action = event.target.closest("[data-action]")?.dataset.action;
  if (!action) return;
  searchStudyMenu.hidden = true;
  retrieveSelected(action);
});
searchStudyMenu.addEventListener("keydown", event => {
  if (!["ArrowDown", "ArrowUp", "Escape"].includes(event.key)) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.key === "Escape") {
    searchStudyMenu.hidden = true;
    studies.querySelector('[aria-selected="true"]')?.focus();
    return;
  }
  const buttons = [...searchStudyMenu.querySelectorAll("button")];
  const index = buttons.indexOf(document.activeElement);
  buttons[(index + (event.key === "ArrowDown" ? 1 : buttons.length - 1)) % buttons.length].focus();
});
document.addEventListener("pointerdown", event => {
  if (!searchStudyMenu.contains(event.target)) searchStudyMenu.hidden = true;
});

function setBusy(busy) {
  searchButton.disabled = busy || Boolean(searchButton.dataset.noServers);
  studies.setAttribute("aria-busy", String(busy));
  if (busy) searchStudyMenu.hidden = true;
}

const dateMode = byId("study-date-mode");
dateMode.onchange = () => {
  byId("specific-date-field").hidden = dateMode.value !== "specific";
};

function dateQuery() {
  const compact = date => date.replaceAll("-", "");
  const day = offset => {
    const date = new Date();
    date.setDate(date.getDate() + offset);
    return String(date.getFullYear()) + String(date.getMonth() + 1).padStart(2, "0") + String(date.getDate()).padStart(2, "0");
  };
  const mode = dateMode.value;
  if (mode === "all") return "";
  if (mode === "specific") {
    const date = byId("study-date-specific").value;
    if (!date) throw Error("Choose a study date.");
    return compact(date);
  }
  return mode === "last-two" ? day(-1) + "-" + day(0) : day(0);
}

byId("search").addEventListener("submit", async (event) => {
  event.preventDefault();
  const query = new URLSearchParams({ limit: "30", order: "newest" });
  for (const [key, input] of new FormData(event.currentTarget)) {
    const text = input.trim();
    if (text) query.append(key, text);
  }
  try {
    const date = dateQuery();
    if (date) query.set("StudyDate", date);
    const patient = byId("worklist-patient").value.trim();
    if (patient) {
      const explicitId = /^id\s*:/i.test(patient);
      const looksLikeId = /^(?=.*\d)[\w.-]+$/.test(patient);
      if (explicitId || looksLikeId) query.set("PatientID", patient.replace(/^id\s*:\s*/i, ""));
      else query.set("PatientName", /[?*^]/.test(patient) ? patient : (patient.toUpperCase().slice(0, 63) + "*"));
    }
  } catch (error) { status.textContent = error.message; return; }
  setBusy(true);
  searchResults.setItems([]);
  status.textContent = "Searching PACS…";
  try {
    const result = await json("/dicomweb/studies?" + query);
    status.textContent = result.length ? result.length + " matching studies" : "No matching studies.";
    const server = query.get("server") || "";
    searchResults.setItems(result.flatMap(item => {
      const study = studyField(item, "0020000D");
      return study ? [{ ...item, study, patient: studyField(item, "00100020"), server }] : [];
    }));
  } catch (error) {
    status.textContent = error.message;
  } finally {
    setBusy(false);
  }
});

async function retrieveSelected(action, selected = searchResults.selection()) {
  if (!selected.length || searchButton.disabled) return;
  const pending = new Set(selected);
  const ready = [];
  let lastError;
  setBusy(true);
  status.textContent = "Downloading selected studies…";
  pacsTransfer("Starting PACS downloads…", "");
  try {
    const response = await fetch("/api/retrieve", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/x-ndjson" },
      body: JSON.stringify({
        server: selected[0].server,
        studies: selected.map(({ study, patient }) => ({ study, patient })),
      }),
    });
    if (!response.ok) throw Error((await response.json()).error || "PACS download failed.");
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffered = "";
    let finished = false;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const lines = (buffered + value).split("\n");
        buffered = lines.pop();
        for (const line of lines.filter(Boolean)) {
          const event = JSON.parse(line);
          if (event.finished) finished = true;
          const entry = selected[event.index];
          if (!entry) continue;
          const label = `Study ${event.index + 1} / ${selected.length}`;
          if (event.started) {
            pacsTransfer(label + " · Contacting PACS…", "");
          }
          if (Number.isFinite(event.received_bytes)) {
            const speed = Number.isFinite(event.bytes_per_second) ? formatTransferBytes(event.bytes_per_second) + "/s" : "—";
            pacsTransfer(label + " · Downloading", formatTransferBytes(event.received_bytes) + " received · " + speed);
          }
          if (event.error) {
            lastError = event.error;
            pending.delete(entry);
          } else if (Number.isInteger(event.instances)) {
            pending.delete(entry);
            ready.push({ study: entry.study, cache: event.cache });
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
    if (!finished || pending.size) throw Error("The download connection ended before all studies reported a result.");
    const completed = ready.length;
    if (completed && action !== "download") {
      await window.pacsmanDesktop.openCachedStudies(ready, action === "open" ? "parent" : action);
    }
    const result = action === "download" ? "downloaded" : action === "add" ? "added" : "opened";
    const summary = completed + " of " + selected.length + " studies " + result + "." +
      (lastError ? " " + lastError : "");
    status.textContent = summary;
    pacsTransfer("PACS transfer complete", summary, true);
  } catch (error) {
    status.textContent = error.message;
    pacsTransfer("PACS transfer interrupted", error.message, true);
  } finally {
    setBusy(false);
  }
}
