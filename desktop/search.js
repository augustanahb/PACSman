"use strict";

const byId = id => document.getElementById(id);
const startPage = window.parent === window ? undefined : window.parent.pacsmanStartPage;
if (startPage) {
  document.body.classList.add("start-page");
  for (const button of document.querySelectorAll("[data-choose]")) button.onclick = () => startPage.choose(button.dataset.choose);
  for (const type of ["dragover", "dragleave", "drop"]) {
    window.addEventListener(type, event => {
      if (event.dataTransfer?.types.includes("Files")) {
        event.preventDefault();
        startPage.drag(type, event.dataTransfer);
      }
    });
  }
  window.addEventListener("keydown", event => {
    if (event.key === "Escape" && !event.defaultPrevented && !(event.target.type === "search" && event.target.value) && !document.querySelector("dialog[open], .study-menu:not([hidden])")) startPage.leave();
  }, true);
}
const studies = byId("studies");
const status = byId("status");
const searchButton = byId("search").querySelector("button[type=submit]");
let refreshPending = false;
let searchRun = 0;
let risHandoff; // The newest study link from the RIS.
function refreshSearch() {
  if (searchButton.dataset.noServers || risHandoff?.searching) return;
  if (searchButton.disabled) refreshPending = true;
  else byId("search").requestSubmit();
}
window.addEventListener("pacs-search-refresh", refreshSearch);

async function json(url, options) {
  const response = await (window.pacsmanDesktop?.request || fetch)(url, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "The gateway returned an error.");
  return data;
}


let pacsTransferTimer;
let lastTransferReport = 0;
// What is being retrieved, and what waits for that: the action, the studies, and when they were asked for.
const retrievals = [];
const queuedTransfers = [];
// Studies on their way to this viewer stop when another one replaces them. These go on beside it.
const separate = task => ["new", "export", "download"].includes(task.action);

function pacsTransfer(message, details, dismiss = false, progress = {}) {
  clearTimeout(pacsTransferTimer);
  const panel = byId("pacs-transfer");
  const label = byId("pacs-transfer-label");
  const detail = byId("pacs-transfer-details");
  if (message !== undefined && label.textContent !== message) label.textContent = message;
  if (details !== undefined && detail.textContent !== details) detail.textContent = details;
  const bar = byId("pacs-transfer-progress");
  bar.hidden = dismiss;
  if (progress.total > 0 && progress.total >= progress.completed) {
    bar.max = progress.total;
    bar.value = progress.completed;
  } else bar.removeAttribute("value");
  panel.hidden = false;
  const now = performance.now();
  if (dismiss || now - lastTransferReport > 150 || message === "Starting PACS transfer…") {
    lastTransferReport = now;
    window.pacsmanDesktop?.reportTransferProgress?.({
      message: progress.study ?? message ?? "", detail: progress.date ?? details ?? "",
      patient: progress.patient, state: progress.state, completed: progress.completed ?? null,
      total: progress.total ?? null, finished: dismiss,
    }).catch(console.error);
  }
  if (dismiss) pacsTransferTimer = setTimeout(() => { panel.hidden = true; }, 2200);
}

function patientName(entry) {
  const name = studyField(entry, "00100010");
  const [family, ...given] = String(name.Alphabetic ?? name).split("^").map(part => part.trim());
  return [family, given.filter(Boolean).join(" ")].filter(Boolean).join(", ");
}


const chooseExport = createExportDialog((selected, options) => retrieveSelected("export", selected, options));
const searchStudyMenu = connectStudyMenu(byId("search-study-menu"), action => {
  if (action === "export") {
    chooseExport(searchResults.selection());
  } else if (action === "patient") {
    const [study] = searchResults.selection();
    if (!study?.patient) return;
    browsed();
    for (const input of listFilters) input.value = "";
    byId("worklist-patient").value = "id:" + study.patient;
    searchAllDates();
  } else retrieveSelected(action);
});
// The studies stored on this PC and on the cache PC, by study.
let onThisPc = {};
let onCachePc = {};
let cacheProblem = "";
let storedRun = 0;
// The search on screen: what the PACS listed, and which stored studies go with it (none for a study from the RIS).
// `waiting` holds the list back while the PACS is still being asked.
let search = { found: [], server: "" };
const SEARCH_LIMIT = 200;
const COUNT_SHOWN = 3000; // Milliseconds.
let countTimer;

function storedMark(entry) {
  const here = onThisPc[entry.study]?.instances ?? 0;
  const there = onCachePc[entry.study]?.instances ?? 0;
  const count = Math.max(here, there);
  if (!count) return;
  // The PACS also counts the reports that PACSman removes from its own copy.
  const reports = (here >= there ? onThisPc : onCachePc)[entry.study].reports ?? 0;
  const total = Math.max(0, (Number(studyField(entry, "00201208")) || 0) - reports);
  const place = here >= there ? "this PC" : "the cache PC";
  if (entry.stored) return { complete: true, text: `${count} images on ${place}. ${search.problem || search.running ? "Not checked with the PACS." : "The PACS did not list this study."}` };
  if (count < total) return { complete: false, text: `${count} of ${total} images on ${place}. The rest come from the PACS.` };
  return { complete: true, text: total ? `Ready on ${place}` : `${count} images on ${place}. The PACS gave no image count.` };
}

async function refreshStored(retry = false) {
  const run = ++storedRun;
  // The cache PC can take a moment to answer, so this PC's studies are shown first.
  await Promise.all([
    json("/api/stored-studies").then(listed => { if (run === storedRun) onThisPc = listed; }),
    json("/api/shared-cache/studies" + (retry ? "?retry=1" : "")).then(({ studies: listed, error }) => {
      if (run !== storedRun) return;
      cacheProblem = error ?? "";
      // Keep the last list while the cache PC cannot be reached. Its studies still open, from the PACS if needed.
      if (!error) onCachePc = Object.fromEntries(listed.map(item => [item.study, item]));
    }),
  ].map(request => request.then(showStudies).catch(console.warn)));
}

// One list of what the PACS found and the matching stored studies that it did not list.
function showStudies() {
  if (search.waiting) return;
  // The search for the filter boxes finds older studies that the first answer had no room for.
  const extra = search.extra?.found ?? [];
  const added = new Set(extra.map(({ study }) => study));
  const found = [...extra, ...search.found.filter(({ study }) => !added.has(study))];
  const known = new Set(found.map(({ study }) => study));
  const stored = !search.matches ? [] : Object.keys({ ...onThisPc, ...onCachePc }).flatMap(study => {
    const [here, there] = [onThisPc[study], onCachePc[study]];
    const { cache, size, shared, ...item } = (here?.instances ?? 0) >= (there?.instances ?? 0) ? here : there;
    return known.has(study) || !search.matches(item) ? []
      : [{ ...item, study, patient: String(studyField(item, "00100020")), server: search.server, stored: true }];
  });
  const items = [...found, ...stored];
  const shown = JSON.stringify(items.toSorted((a, b) => (a.study > b.study) - (a.study < b.study)));
  // The rows are only replaced when they change, so that they do not move under the pointer for nothing.
  if (shown === search.shown) searchResults.paintMarks();
  else {
    search.shown = shown;
    search.total = items.length;
    keepPlace(() => searchResults.setItems(items, true));
  }
  showCount();
  if (!search.matches) return;
  const missing = byId("pacs-missing");
  const text = search.problem && (search.answered
    ? `The list could not be updated, so newer studies may be missing. It was last updated at ${
      search.answered.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}. ${search.problem}`
    : `The PACS search failed, so this list has only the studies stored on this PC${
      Object.keys(onCachePc).length ? " and the cache PC" : ""}. ${[search.problem, cacheProblem].filter(Boolean).join(" ")}`) ||
    search.filterProblem && `The PACS search for your filters failed, so some studies may be missing. ${search.filterProblem}`;
  if (missing.textContent !== (text || "")) missing.textContent = text || "";
  missing.hidden = !text;
}

// Rows that are added above do not push away the ones being read, unless the top of the list is on screen.
function keepPlace(change) {
  const list = studies.parentElement;
  const top = studies.tHead.getBoundingClientRect().bottom;
  const row = list.scrollTop > 0 ? [...studies.tBodies[0].rows].find(row => row.getBoundingClientRect().bottom > top) : undefined;
  const before = row?.getBoundingClientRect().top;
  change();
  const same = row && [...studies.tBodies[0].rows].find(({ dataset }) => dataset.key === row.dataset.key);
  if (same) list.scrollTop += same.getBoundingClientRect().top - before;
}

// The gateway sends no more than SEARCH_LIMIT, so older studies can be missing. This is shown for a moment, and again
// only with another search, or once more for the filter boxes. Updates of the list do not bring it back.
let cutTimer;
let cutText = ""; // What is on screen.
function showCut() {
  const cut = search.matches && (search.extra ? search.extra.cut : search.found.length >= SEARCH_LIMIT);
  const text = cut ? `Only the newest ${SEARCH_LIMIT} studies from the PACS are listed. ${
    search.extra ? "Type more in the filters" : "Narrow the search"} to see older ones.` : "";
  const notice = byId("cut-notice");
  if (notice.firstElementChild.textContent !== text) notice.firstElementChild.textContent = text;
  notice.hidden = !text || Boolean(search.cutClosed || search.cutSeen?.has(text));
  const shown = notice.hidden ? "" : text;
  if (shown === cutText) return;
  clearTimeout(cutTimer);
  cutText = shown;
  if (shown) cutTimer = setTimeout(() => {
    search.cutSeen = new Set(search.cutSeen).add(shown);
    showCut();
  }, COUNT_SHOWN);
}
byId("cut-notice").querySelector("button").onclick = () => { search.cutClosed = true; showCut(); };

function showCount() {
  showCut();
  paintListState();
  if (!search.matches) return;
  const count = searchResults.count();
  if (!search.running || search.listed) {
    showNote(search.narrowing && !count ? "searching" : search.total || search.problem ? "" : "empty");
  }
  if (search.running && !search.narrowing && !search.extra) return;
  const kind = search.problem && !search.answered ? "stored" : "matching";
  const filtered = listFilters.some(input => input.value.trim());
  const text = search.narrowing ? `${count || "None"} found so far. Searching PACS…`
    : search.extra ? `${count || "No"} ${count === 1 ? "study matches" : "studies match"} the filters`
    : !search.total ? `No ${kind} studies${kind === "stored" ? " match" : ""}.` : filtered
    ? `${count} of ${search.total} studies match the filters`
    : search.found.length >= SEARCH_LIMIT ? `${search.total} studies listed`
    : `${search.total} ${kind} ${search.total === 1 ? "study" : "studies"}`;
  // A transfer reports in the same place, so only a changed count is written there.
  if (search.count === text) return;
  status.textContent = search.count = text;
  // The list speaks for itself after a moment, unless it is empty.
  clearTimeout(countTimer);
  if (count && !search.narrowing) countTimer = setTimeout(() => { if (status.textContent === text) status.textContent = ""; }, COUNT_SHOWN);
}

// Whether a stored study is one that the PACS would list for this search.
function storedMatch(query) {
  const value = (item, tag) => String(studyField(item, tag)?.Alphabetic ?? studyField(item, tag)).trim();
  const pattern = text => new RegExp("^" + text.trim().replace(/[.+${}()|[\]\\]/g, "\\$&")
    .replace(/[\^\s,]+/g, "[\\^\\s,]+").replaceAll("*", ".*").replaceAll("?", ".") + "$", "i");
  const modalities = query.getAll("modality");
  const [from, to = from] = (query.get("StudyDate") ?? "").split("-");
  const checks = [["PatientID", "00100020"], ["PatientName", "00100010"]]
    .flatMap(([key, tag]) => query.has(key) ? [[tag, pattern(query.get(key))]] : []);
  return item => {
    const date = value(item, "00080020");
    return (!modalities.length || modalities.some(modality => item.modalities?.includes(modality))) &&
      (!from || (date >= from && date <= to)) && checks.every(([tag, wanted]) => wanted.test(value(item, tag)));
  };
}

// Which patients have studies on other dates. The PACS can only be asked about one patient at a time, so it is asked
// one question after another, for the rows on screen, and the answers are kept for a while.
const patientStudies = new Map(); // By server and patient ID: when it was asked, and the studies.
const PATIENT_ASK_AGAIN = 60 * 60000; // Milliseconds.
const PATIENT_RETRY = 60000;
const patientKey = ({ server, patient }) => JSON.stringify([server || "", String(patient ?? "")]);
let patientsPaused = 0; // After a failure, no patient is asked about until this time.
let askingPatients = false;

// The patient's studies on other dates than these, with at least one of their modalities.
function otherDates(entries) {
  const known = patientStudies.get(patientKey(entries[0]))?.studies;
  const date = studyDate(entries[0]);
  const modalities = [...new Set(entries.flatMap(imageModalities))];
  if (!known || !date || !modalities.length) return;
  return { modalities, studies: known.filter(study => studyDate(study) && studyDate(study) !== date &&
    imageModalities(study).some(modality => modalities.includes(modality))) };
}

async function askPatients() {
  if (askingPatients) return;
  askingPatients = true;
  try {
    while (!document.hidden && !window.frameElement?.inert && !searching && !search.running && !search.narrowing &&
           performance.now() >= patientsPaused) {
      // The rows can change or move while the PACS answers, so the next patient is chosen each time.
      const next = searchResults.onScreen().map(([entry]) => entry).find(entry => {
        const id = String(entry.patient ?? "");
        const asked = patientStudies.get(patientKey(entry))?.asked;
        return id && id.length <= 64 && !/[*?\\]/.test(id) && (asked === undefined || performance.now() - asked > PATIENT_ASK_AGAIN);
      });
      if (!next) return;
      const id = String(next.patient);
      const query = new URLSearchParams({ PatientID: id, limit: SEARCH_LIMIT });
      if (next.server) query.set("server", next.server);
      try {
        const found = await json("/dicomweb/studies?" + query);
        patientStudies.set(patientKey(next), { asked: performance.now(), studies: found
          .filter(study => String(studyField(study, "00100020")) === id && String(studyField(study, "00201208")) !== "0")
          .sort((a, b) => studyDateTime(a) < studyDateTime(b) ? 1 : -1) });
        searchResults.paintOthers();
      } catch (error) {
        console.warn(error);
        patientsPaused = performance.now() + PATIENT_RETRY;
      }
    }
  } finally { askingPatients = false; }
}
if (startPage) setInterval(askPatients, 700);

const searchResults = createStudyTable(studies, studyColumns(), {
  sortable: true,
  reorderColumns: true,
  columnsKey: "patient-list-columns",
  visits: true,
  others: otherDates,
  async onCopy(text) {
    try { await navigator.clipboard.writeText(text); } catch {
      status.textContent = "Could not copy. Try again.";
      return false;
    }
    return true;
  },
  filters: Boolean(startPage),
  defaultSort: { id: "date", direction: -1 },
  openSelection: true,
  mark: storedMark,
  onSelection: paintToolbar,
  onOpen: selected => retrieveSelected("open", selected),
  onContext(event, row) {
    const selected = searchResults.selection();
    byId("search-study-menu").querySelector('[data-action="patient"]').disabled =
      !selected[0]?.patient || selected.some(({ patient }) => patient !== selected[0].patient);
    searchStudyMenu.show(event, row);
  },
});

// The toolbar above the list, in the viewer window only.
function paintToolbar(selected) {
  for (const id of ["open-study", "open-more", "download-study", "export-study"]) byId(id).disabled = !selected.length;
  // The studies of one visit share their patient, so it can be copied from all of them together.
  byId("copy-study").disabled = !selected.length || selected.some(study => study !== selected[0] && !(studyVisit(study) && studyVisit(study) === studyVisit(selected[0])));
}
// Clear filters is there while a box is in use. The time is that of the PACS answer that is listed.
function paintListState() {
  byId("clear-filters").hidden = !listFilters.some(input => input.value.trim());
  const time = (search.extra ?? search).answered?.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  byId("list-updated").textContent = time ? "Updated " + time : "";
  byId("refresh-list").classList.toggle("is-running", Boolean(search.running || search.narrowing));
}
byId("open-study").onclick = () => retrieveSelected("open");
byId("download-study").onclick = () => retrieveSelected("download");
byId("export-study").onclick = () => chooseExport(searchResults.selection());
byId("refresh-list").onclick = refreshSearch;
byId("clear-filters").onclick = () => {
  for (const input of listFilters) input.value = "";
  listFilters[0].dispatchEvent(new Event("input")); // Lists the rows again and drops the search for the boxes.
  byId("refresh-list").focus(); // The button that was pressed is gone.
};
connectMenuButton(byId("open-more"), connectStudyMenu(byId("open-menu"), action => retrieveSelected(action)));

const copyMenu = byId("copy-menu");
const copyText = byId("copy-study").querySelector("span");
let copyTimer;
function copyValue(id) {
  const [, , read] = studyColumns().find(([column]) => column === id);
  return [...new Set(searchResults.selection().map(study => String(read(study)).trim()).filter(Boolean))].join(", ");
}
byId("copy-study").addEventListener("click", () => {
  for (const button of copyMenu.children) {
    const value = copyValue(button.dataset.action);
    button.lastElementChild.textContent = value || "—";
    button.disabled = !value;
  }
});
connectMenuButton(byId("copy-study"), connectStudyMenu(copyMenu, async id => {
  clearTimeout(copyTimer);
  try {
    await navigator.clipboard.writeText(copyValue(id));
    copyText.textContent = "Copied";
    copyTimer = setTimeout(() => { copyText.textContent = "Copy"; }, 1400);
  } catch { status.textContent = "Could not copy. Try again."; }
}));

// The boxes under the column names narrow the listed studies at once. Then the PACS is searched for the same text.
const listFilters = [...studies.querySelectorAll(".study-filters input")];
// Looking for another study means that one still on its way must not open by itself.
function browsed(at) { window.pacsmanDesktop?.browsed?.(at).catch(console.error); }
for (const area of [byId("search"), studies.tHead]) {
  for (const type of ["pointerdown", "keydown"]) area.addEventListener(type, () => browsed());
}
studies.tBodies[0].addEventListener("click", () => {
  const waiting = [...retrievals, ...queuedTransfers].findLast(task => task.action === "open");
  if (waiting && !searchResults.selection().some(entry => waiting.selected.some(({ study }) => study === entry.study))) browsed();
});
for (const input of listFilters) {
  input.addEventListener("input", () => filtersChanged());
}

const FILTER_AFTER = 500; // Milliseconds without typing before the PACS is asked.
const filterSource = Math.random().toString(36).slice(2); // Tells this window's searches from those of other windows.
let filterTimer;
let filterRun = 0;
let filterKey = ""; // The search that is waiting, running or answered for the boxes.

// The search on screen, narrowed by the boxes, or nothing when the boxes hold nothing that a PACS can search for.
// The list is still filtered by the boxes, so an answer that is too wide does no harm.
function filteredQuery() {
  const query = search.renew?.();
  if (!query) return;
  const before = String(query);
  const typed = Object.fromEntries(studyColumns().map(([id, label]) =>
    [id, listFilters.find(input => input.getAttribute("aria-label") === "Filter " + label)?.value.trim() ?? ""]));
  for (const [id, key] of [["patient", "PatientName"], ["id", "PatientID"], ["description", "StudyDescription"], ["accession", "AccessionNumber"]]) {
    if (typed[id].length < 2 || query.has(key)) continue;
    // The list may show a space for a caret, a comma or several spaces, and not every PACS reads letters such as Ñ alike.
    const text = (id === "patient" ? typed[id].replace(/[\s,^]+/g, " ").trim() : typed[id]).toUpperCase().replace(/[\\*?^=]/g, "?").replace(/[^\x21-\x7e]+/g, "*").slice(0, 62);
    if (/[^*?]/.test(text)) query.set(key, `*${text}*`);
  }
  const modality = typed.modality.toUpperCase();
  if (query.has("modality") ? query.getAll("modality").includes(modality) : /^[A-Z]{2,16}$/.test(modality)) query.set("modality", modality);
  const [, year, month, day] = /^((?:19|20)\d\d)(?:-(0[1-9]|1[0-2])(?:-(\d\d))?)?(?!\d)/.exec(typed.date) ?? [];
  if (year) {
    const end = String(new Date(Number(year), Number(month ?? 12), 0).getDate());
    const [from, to = from] = (query.get("StudyDate") || "19000101-20991231").split("-");
    const first = [year + (month ?? "01") + (day ?? "01"), from].toSorted()[1];
    const last = [year + (month ?? "12") + (day ?? end), to].toSorted()[0];
    if (first <= last && Number(day ?? 1) >= 1 && Number(day ?? 1) <= Number(end)) query.set("StudyDate", first + "-" + last);
  }
  return String(query) === before ? undefined : query;
}

function filtersChanged(delay = FILTER_AFTER) {
  const query = filteredQuery();
  const key = String(query ?? "");
  if (key !== filterKey || !key) {
    clearTimeout(filterTimer);
    filterKey = key;
    const run = ++filterRun; // An answer for what was typed before no longer counts.
    search.narrowing = Boolean(query);
    search.filterProblem = "";
    if (query) filterTimer = setTimeout(() => searchFilters(query, run), delay);
    else if (search.extra) {
      search.extra = undefined;
      showStudies();
    }
  }
  showCount();
}

// Ways to ask a PACS for a name of several words, the exact one first. Not every PACS finds a name by words with `*`
// between them, so the next ones are the whole name as the Search box sends it, the way DICOM writes it, and each word.
function nameForms(exact) {
  const typed = listFilters.find(input => input.getAttribute("aria-label") === "Filter Patient name").value
    .toUpperCase().replace(/[\\*?=]/g, "").trim();
  const [family, ...given] = (typed.includes(",") ? typed.split(",") : typed.split(/[\s^]+/)).map(part => part.trim()).filter(Boolean);
  const words = typed.split(/[\s,^]+/).filter(word => /^[\x21-\x7e]{3,62}$/.test(word));
  return [...new Set([exact, typed.slice(0, 63) + "*", [family, ...given].join("^").slice(0, 63) + "*", ...words.map(word => `*${word}*`)])];
}

async function searchFilters(query, run) {
  const current = search;
  current.filtersAsked = performance.now();
  const exact = query.get("PatientName") ?? "";
  const typed = listFilters.find(input => input.getAttribute("aria-label") === "Filter Patient name").value;
  const several = !search.renew().has("PatientName") && /[^*]\*[^*]/.test(exact);
  const readName = studyColumns().find(([id]) => id === "patient")[2];
  const found = new Map();
  let cut = false;
  let answered = false;
  let problem = "";
  for (const name of several ? nameForms(exact) : [exact]) {
    if (name) query.set("PatientName", name);
    try {
      // The gateway stops this window's earlier search for the boxes when a newer one arrives.
      const result = await json(`/dicomweb/studies?${query}&turn=${filterSource}.${run}`);
      const entries = searchEntries(result, current.server);
      for (const entry of entries) found.set(entry.study, entry);
      cut = entries.length >= SEARCH_LIMIT;
      answered = true;
      problem = "";
      if (entries.some(entry => nameMatches(readName(entry), typed))) break;
    } catch (error) {
      problem = error.message;
      if (!problem.startsWith("PACS C-FIND failed (status 0x")) break; // It cannot be reached, so the next one would fail too.
    }
    if (run !== filterRun) return;
  }
  if (run === filterRun && studies.tBodies[0].rows.length) await pointerAtRest();
  if (run !== filterRun) return;
  if (answered) {
    // What an earlier search found stays until the boxes are empty. The list still shows only what the boxes match, and
    // a PACS that does not understand the longer text then takes nothing away.
    for (const entry of current.extra?.found ?? []) if (!found.has(entry.study)) found.set(entry.study, entry);
    current.extra = { cut, found: [...found.values()], answered: new Date() };
  }
  if (problem) filterKey = ""; // Typing on tries again.
  current.filterProblem = problem;
  current.narrowing = current.waiting = false;
  showStudies();
}

const refreshShown = () => { if (!document.hidden && !window.frameElement?.inert && (search.matches || studies.tBodies[0].rows.length)) void refreshStored(); };
window.addEventListener("focus", refreshShown);
setInterval(refreshShown, 15000);

let searching = false;
function setBusy(busy) {
  searching = busy;
  showBusy();
}

function showBusy() {
  // The list can be searched while a study is on its way to a viewer.
  const busy = searching || retrievals.some(({ action }) => ["export", "download"].includes(action));
  searchButton.disabled = busy || Boolean(searchButton.dataset.noServers);
  studies.setAttribute("aria-busy", String(busy));
  if (busy) searchStudyMenu.hide();
  else if (refreshPending) {
    refreshPending = false;
    queueMicrotask(refreshSearch);
  }
}

const dateMode = byId("search").elements["study-date"];
function showDateFields() {
  byId("specific-date-field").hidden = dateMode.value !== "specific";
  byId("date-range-field").hidden = dateMode.value !== "range";
}
for (const input of dateMode) input.addEventListener("change", showDateFields);
function searchAllDates() {
  dateMode.value = "all";
  showDateFields();
  refreshSearch();
}
byId("search-all-dates").onclick = searchAllDates;
const allModalities = byId("modality-all");
const modalityFilters = [...document.querySelectorAll("[name=modality]")];
allModalities.onchange = () => {
  for (const input of modalityFilters) input.checked = false;
  allModalities.checked = true;
};
for (const input of modalityFilters) {
  input.onchange = () => { allModalities.checked = !modalityFilters.some(option => option.checked); };
}

// The study date and modality chosen last are there again the next time. "Show all studies of the patient" sets the
// date by itself, so only changes made by hand are kept.
const dateInputs = ["specific", "from", "to"].map(name => byId("study-date-" + name));
function rememberFilters() {
  try {
    localStorage.setItem("pacs-search-filters", JSON.stringify({
      date: dateMode.value, dates: dateInputs.map(input => input.value),
      modalities: modalityFilters.filter(input => input.checked).map(input => input.value),
    }));
  } catch { /* The next search window starts with the usual choices. */ }
}
function recallFilters() {
  let saved;
  try { saved = JSON.parse(localStorage.getItem("pacs-search-filters")); } catch { /* Start with the usual choices. */ }
  if (Array.isArray(saved?.modalities)) {
    for (const input of modalityFilters) input.checked = saved.modalities.includes(input.value);
    allModalities.checked = !modalityFilters.some(input => input.checked);
  }
  if (Array.isArray(saved?.dates)) dateInputs.forEach((input, i) => { input.value = saved.dates[i] ?? ""; });
  const [specific, from, to] = dateInputs.map(input => input.value);
  const complete = { specific, range: from && to && from <= to }[saved?.date] ?? true;
  if (complete && [...dateMode].some(option => option.value === saved?.date)) dateMode.value = saved.date;
  showDateFields();
}
recallFilters();
for (const input of [...dateMode, ...dateInputs, allModalities, ...modalityFilters]) input.addEventListener("change", rememberFilters);

function dateQuery(mode = dateMode.value) {
  const compact = date => date.replaceAll("-", "");
  const day = offset => {
    const date = new Date();
    date.setDate(date.getDate() + offset);
    return String(date.getFullYear()) + String(date.getMonth() + 1).padStart(2, "0") + String(date.getDate()).padStart(2, "0");
  };
  if (mode === "all") return "";
  if (mode === "last-week") return day(-6) + "-" + day(0);
  if (mode === "specific") {
    const date = byId("study-date-specific").value;
    if (!date) throw Error("Choose a study date.");
    return compact(date);
  }
  if (mode === "range") {
    const from = byId("study-date-from").value;
    const to = byId("study-date-to").value;
    if (!from || !to) throw Error("Choose both dates.");
    if (from > to) throw Error("The start date must be on or before the end date.");
    return compact(from) + "-" + compact(to);
  }
  return mode === "last-two" ? day(-1) + "-" + day(0) : day(0);
}

// Below the column names: a bar during a search, or what was searched for when nothing matches.
function showNote(note) {
  byId("search-progress").hidden = note !== "searching";
  byId("no-studies").hidden = note !== "empty";
  byId("no-pacs").hidden = true;
}
function searchedFor() {
  const chosen = modalityFilters.filter(input => input.checked).map(input => input.value);
  const dates = dateInputs.map(input => input.value);
  return [
    byId("worklist-patient").value.trim(),
    chosen.length ? new Intl.ListFormat("en").format(chosen) : "All modalities",
    { today: "today", "last-two": "last 2 days", "last-week": "last week", specific: dates[0],
      range: dates[1] + " to " + dates[2], all: "all dates" }[dateMode.value],
  ].filter(Boolean).join(", ");
}

byId("search").addEventListener("submit", async (event) => {
  event.preventDefault();
  const query = new URLSearchParams({ limit: SEARCH_LIMIT, order: "newest" });
  for (const [key, input] of new FormData(event.currentTarget)) {
    const text = input.trim();
    if (text && key !== "study-date") query.append(key, text);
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
  const run = ++searchRun;
  showRisMessage("");
  const key = String(query);
  // The same search again, such as on coming back to the list: what is listed stays while the PACS is asked.
  const again = search.key === key && search.listed;
  if (again) {
    search = { ...search, running: true, count: undefined };
    setBusy(false);
    status.textContent = "Updating the list…";
  } else {
    search = { key, found: [], server: query.get("server") || "", matches: storedMatch(query), running: true, waiting: true };
    setBusy(true);
    searchResults.setItems([]);
    status.textContent = "Searching PACS…";
    byId("pacs-missing").hidden = true;
  }
  const current = search;
  current.asked = performance.now();
  // Later updates ask for the same, but "today" moves along with the date.
  const mode = dateMode.value;
  current.renew = () => {
    const next = new URLSearchParams(query);
    if (["today", "last-two", "last-week"].includes(mode)) next.set("StudyDate", dateQuery(mode));
    return next;
  };
  filterKey = "";
  filtersChanged(0);
  void refreshStored(true);
  // Rows that are added later can move the others, so the stored studies only go first when the PACS is slow.
  const slow = setTimeout(() => { current.waiting = false; showStudies(); }, 1500);
  if (!again) showNote("searching");
  byId("no-studies-filters").textContent = searchedFor();
  byId("search-all-dates").hidden = dateMode.value === "all";
  try {
    const result = await json("/dicomweb/studies?" + query);
    if (run === searchRun && again) await pointerAtRest();
    if (run !== searchRun) return;
    search.found = searchEntries(result, search.server);
    search.answered = new Date();
    search.problem = "";
  } catch (error) {
    if (run !== searchRun) return;
    search.problem = error.message;
  } finally {
    clearTimeout(slow);
    if (run === searchRun) {
      search.running = search.waiting = false;
      search.listed = true;
      showNote("");
      showStudies();
      setBusy(false);
    }
  }
});

// New rows move the others, so they wait until the pointer has stopped over the list, for 3 seconds at most.
let pointerMoved = 0;
studies.tBodies[0].addEventListener("pointermove", () => { pointerMoved = performance.now(); }, { passive: true });
async function pointerAtRest() {
  const start = performance.now();
  while (performance.now() - pointerMoved < 500 && performance.now() - start < 3000) await new Promise(done => setTimeout(done, 100));
}

// While the list is on screen, it asks the PACS for new studies every minute, without saying so.
const UPDATE_AFTER = 60000;
let updating = false;
async function updateList() {
  const current = search;
  if (updating || !current.listed || current.running || document.hidden || window.frameElement?.inert || searchButton.disabled) return;
  const filtered = filteredQuery();
  if (filtered) { // The rest of the list follows once the boxes are empty.
    if (current.narrowing || performance.now() - current.filtersAsked < UPDATE_AFTER) return;
    filterKey = String(filtered);
    clearTimeout(filterTimer);
    void searchFilters(filtered, ++filterRun);
    return;
  }
  if (performance.now() - current.asked < UPDATE_AFTER) return;
  updating = true;
  current.asked = performance.now();
  const run = searchRun;
  try {
    const query = current.renew();
    let result;
    let problem = "";
    try { result = await json("/dicomweb/studies?" + query); } catch (error) { problem = error.message; }
    if (run === searchRun) await pointerAtRest();
    if (run !== searchRun) return; // Another search has started.
    if (result) {
      current.found = searchEntries(result, current.server);
      current.answered = new Date();
      current.key = String(query);
      current.matches = storedMatch(query);
    }
    current.problem = problem;
    showStudies();
  } finally { updating = false; }
}
setInterval(updateList, 5000);

function searchEntries(result, server) {
  return result.flatMap(item => {
    const study = studyField(item, "0020000D");
    return study ? [{ ...item, study, patient: studyField(item, "00100020"), server }] : [];
  });
}

// This window can be hidden while a study from the RIS opens, so the viewer shows the message too.
// With `choose`, this window is shown instead, because the user must pick a study here.
function showRisMessage(text, choose = false) {
  const message = byId("ris-message");
  message.textContent = text;
  message.hidden = !text || (Boolean(startPage) && !choose); // The viewer's own message is next to it there.
  window.pacsmanDesktop?.reportRisStatus?.(choose ? "" : text, choose).catch(console.error);
}

// Finds the one study with this accession number. Otherwise explains why nothing opens and returns nothing.
async function findRisStudy(accession, current) {
  await window.pacsSettingsReady();
  if (searchButton.dataset.noServers) {
    throw Error("No PACS server is configured. " +
      "Open the patient list and click the gear to add a server, then open the study from the RIS again.");
  }
  const picker = byId("pacs-server");
  const server = picker.value;
  const serverName = picker.selectedOptions[0].textContent;
  const limit = 200;
  const result = await json("/dicomweb/studies?" +
    new URLSearchParams({ limit, order: "newest", server, AccessionNumber: accession }));
  if (!current()) return;
  // A PACS may ignore the accession number or match it loosely, so compare it here too.
  const matches = searchEntries(result, server)
    .filter(item => String(studyField(item, "00080050")).trim() === accession);
  search = { found: matches, server };
  showStudies();
  void refreshStored();
  if (result.length >= limit) {
    throw Error(`${serverName} returned too many studies to be sure which one has accession number ${accession}.`);
  }
  if (!matches.length) {
    throw Error(`No study with accession number ${accession} was found on ${serverName}.`);
  }
  if (matches.length > 1) {
    throw Object.assign(Error(`${matches.length} studies on ${serverName} have accession number ${accession}. ` +
      "Check the patient and date in the list, then double-click the right study."), { choose: true });
  }
  return matches[0];
}

async function openFromRis() {
  const handoff = await window.pacsmanDesktop?.takeHandoff?.();
  if (!handoff) return;
  const { accession } = handoff;
  const requested = Date.now();
  browsed(requested);
  if (accession && risHandoff?.running && risHandoff.accession === accession) {
    risHandoff.requested = requested;
    const task = [...retrievals, ...queuedTransfers].find(task => task.selected[0] === risHandoff.study);
    if (task) task.requested = requested;
    // The same study was clicked twice. Return to it if it is already on screen.
    if (risHandoff.preview) {
      await window.pacsmanDesktop.openCachedStudies(risHandoff.preview, "parent", true);
      showRisMessage(risHandoff.warning ?? "");
    }
    return;
  }
  risHandoff = handoff;
  handoff.requested = requested;
  const run = ++searchRun;
  const current = () => run === searchRun;
  // The newest study link replaces any study still waiting to open in the same viewer.
  queuedTransfers.splice(0, queuedTransfers.length, ...queuedTransfers.filter(({ action }) => action !== "open"));
  refreshPending = false;
  handoff.running = handoff.searching = true;
  setBusy(true);
  search = { found: [], server: "" };
  filtersChanged(); // Drops a search for the boxes that is still on its way.
  byId("pacs-missing").hidden = true;
  searchResults.setItems([]);
  status.textContent = "";
  showNote("searching");
  let study;
  try {
    if (!accession) {
      // The first search starts once the server list is ready, and it would clear this message.
      await window.pacsSettingsReady().catch(() => {});
      throw Error("The link is not valid.");
    }
    showRisMessage(`Searching PACS for accession number ${accession}…`);
    study = await findRisStudy(accession, current);
  } catch (error) {
    if (current()) {
      showRisMessage(`The study from the RIS was not opened. ${error.message}`, error.choose);
      status.textContent = "";
    }
  } finally {
    handoff.searching = false;
    if (current()) {
      showNote("");
      setBusy(false);
    }
  }
  if (study && current()) {
    handoff.study = study;
    await retrieveSelected("open", [study], {}, handoff.requested);
  }
  handoff.running = false;
}
const receiveRisHandoff = () => openFromRis().catch(error => showRisMessage(error.message));
window.addEventListener("pacs-ris-handoff", receiveRisHandoff);

async function queueManagedDownload(selected) {
  if (!selected.length) return;
  const columns = studyColumns();
  try {
    const result = await json("/api/download-jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        server: selected[0].server,
        studies: selected.map(entry => ({
          study: entry.study, patient: entry.patient,
          name: String(studyField(entry, "00081030")).trim() || "DICOM study",
          patient_name: patientName(entry),
          date: studyDate(entry),
          total: Number(entry.instances ?? studyField(entry, "00201208")) || undefined,
        })),
      }),
    });
    status.textContent = result.queued + (result.queued === 1 ? " study queued." : " studies queued.");
    await window.pacsmanDesktop.reportTransferProgress({
      message: "Downloads queued", detail: "", finished: false, managed: true,
    });
  } catch (error) { status.textContent = error.message; }
}

async function retrieveSelected(action, selected = searchResults.selection(), exportOptions = {}, requested = Date.now()) {
  if (!selected.length) return;
  const name = selected.length > 1 ? selected.length + " studies"
    : [patientName(selected[0]), String(studyField(selected[0], "00081030")).trim() || "DICOM study"].filter(Boolean).join(" · ");
  if (action === "open") {
    const same = task => task.action === "open" && task.selected.length === selected.length &&
      task.selected.every((entry, index) => entry.study === selected[index].study && entry.server === selected[index].server);
    const findTask = () => [...retrievals, ...queuedTransfers].find(task => same(task) && !task.stopped);
    if (startPage && !findTask() && risHandoff?.study !== selected[0]) {
      if (!await startPage.mayReplace(selected.map(({ study }) => study), name.replace(", ", " "))) return;
      requested = Date.now();
    }
    browsed(requested); // An earlier study that is still on its way does not open anymore.
    const task = findTask();
    if (task) {
      task.requested = Math.max(task.requested, requested);
      if (task.preview) {
        try { await window.pacsmanDesktop.openCachedStudies(task.preview, "parent", true, { requested }); }
        catch (error) { status.textContent = error.message; }
      }
      return;
    }
    // The newest study goes first. What was still on its way to this viewer is not wanted anymore.
    queuedTransfers.splice(0, queuedTransfers.length, ...queuedTransfers.filter(separate));
    for (const other of retrievals) if (!separate(other)) other.stopped = true;
  }
  if (action === "download" && window.pacsmanDesktop?.managedDownloads) return queueManagedDownload(selected);
  if (retrievals.length && !(action === "open" && retrievals.every(task => separate(task) || task.stopped))) {
    queuedTransfers.push({ action, selected: [...selected], exportOptions, requested });
    status.textContent = "Queued " + queuedTransfers.length + (queuedTransfers.length === 1 ? " action" : " actions") +
      " for after the current transfer.";
    return;
  }
  const task = { action, selected: [...selected], requested };
  const searchAtStart = searchRun;
  retrievals.push(task);
  const ris = action === "open" && risHandoff?.study === selected[0] ? risHandoff : undefined;
  showRisMessage(ris ? `Opening the study with accession number ${ris.accession}…` : "");
  const progressive = window.pacsmanDesktop?.progressivePacs && ["open", "add", "new"].includes(action);
  const target = action === "open" ? "parent" : action;
  const handoffAtStart = risHandoff;
  // A newer study link from the RIS takes over the viewer, so this study must not open after it.
  const replaced = () => action === "open" && risHandoff !== handoffAtStart;
  // The viewer still shows the study that was open before, so say when this one does not replace it.
  const reportRisResult = error => {
    if (!ris || replaced()) return;
    showRisMessage(error ? `The study with accession number ${ris.accession} was not opened. ${error}` : ris.warning ?? "");
  };
  // The study that replaced this one reports from here on, so only a transfer without one is ended here.
  const endStopped = () => {
    if (contactedPacs && !retrievals.some(other => other !== task)) pacsTransfer("PACS transfer stopped", "", true);
  };
  let previewOpened = false;
  let contactedPacs = false;
  const pending = new Set(selected);
  const results = new Map();
  let lastError;
  const activeTransfers = new Map();
  function reportActiveTransfer() {
    const next = activeTransfers.entries().next().value;
    if (!next) return;
    const [position, progress] = next;
    const { completed, total, state } = progress;
    const detail = total >= completed && total > 0 ? `${completed} / ${total} images` : `${completed} images received`;
    pacsTransfer(`Study ${position + 1} / ${selected.length} · ${state}`, detail, false, progress);
  }
  showBusy();
  status.textContent = "Checking for cached studies…";
  try {
    const response = await (window.pacsmanDesktop?.request || fetch)("/api/retrieve", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/x-ndjson" },
      body: JSON.stringify({
        server: selected[0].server,
        temporary: action !== "download",
        progressive: Boolean(progressive),
        ...(["open", "add", "new"].includes(action) &&
          { viewer: action === "new" ? "" : window.pacsmanDesktop?.viewer ?? "", replace: action === "open" }),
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
          if (progressive && event.preview && !previewOpened && !replaced() && !task.stopped) {
            try {
              task.preview = event.preview;
              previewOpened = await window.pacsmanDesktop.openCachedStudies(event.preview, target, true,
                { requested: task.requested, name, focus: !ris?.automatic }) !== false;
              if (previewOpened) reportRisResult();
              if (action === "open" && risHandoff?.running) risHandoff.preview = event.preview;
            } catch (error) {
              status.textContent = error.message;
            }
          }
          const entry = selected[event.index];
          if (!entry) continue;
          if (event.started) {
            contactedPacs = true;
            activeTransfers.set(event.index, {
              study: String(studyField(entry, "00081030")).trim() || "DICOM study",
              date: studyDate(entry),
              patient: [patientName(entry), entry.patient].filter(Boolean).join(" "),
              completed: 0, total: Number(entry.instances ?? studyField(entry, "00201208")) || undefined,
              state: "Contacting PACS…",
            });
          }
          const progress = activeTransfers.get(event.index);
          if (progress) {
            if (event.phase === "downloading") {
              progress.state = event.source === "cache" ? "Copying from the cache PC" : "Downloading";
            }
            if (event.phase === "finalizing") progress.state = "Finalizing";
            if (event.total > 0 && !progress.total) progress.total = event.total;
            if (Number.isInteger(event.received_instances)) {
              progress.completed = Math.max(progress.completed, event.received_instances);
            }
          }
          if (event.warning && ris) {
            ris.warning = event.warning;
            if (previewOpened) reportRisResult();
          } else if (event.warning) window.alert(event.warning);
          if (event.error) {
            lastError = event.error;
            pending.delete(entry);
            activeTransfers.delete(event.index);
          } else if (Number.isInteger(event.instances)) {
            pending.delete(entry);
            results.set(entry, { study: entry.study, cache: event.cache });
            activeTransfers.delete(event.index);
          }
          if (event.stopped) task.stopped = true;
          if (!task.stopped) reportActiveTransfer();
        }
      }
    } finally {
      reader.releaseLock();
    }
    if (!finished || pending.size) throw Error("The download connection ended before all studies reported a result.");
    if (task.stopped) {
      endStopped();
      return;
    }
    const ready = selected.map(entry => results.get(entry)).filter(Boolean);
    const completed = ready.length;
    if (completed && action === "export") {
      status.textContent = lastError || "";
      if (contactedPacs) pacsTransfer("PACS transfer complete", status.textContent, true);
      void exportStudies(ready, exportOptions); // It reports for itself, so that searching and opening go on.
      return;
    }
    let movedOn = false;
    if (completed && action !== "download" && !previewOpened) {
      movedOn = await window.pacsmanDesktop.openCachedStudies(ready, target, false,
        { requested: task.requested, name, focus: !ris?.automatic }) === false;
      reportRisResult();
    } else if (!completed) reportRisResult(lastError);
    const result = movedOn ? "ready" : { download: "downloaded", add: "added", export: "exported" }[action] || (previewOpened ? "received" : "opened");
    const summary = completed + " of " + selected.length + " studies " + result + "." +
      (lastError ? " " + lastError : "");
    if (searchAtStart === searchRun) status.textContent = summary; // Otherwise it tells about a newer search.
    if (contactedPacs) pacsTransfer("PACS transfer complete", summary, true);
  } catch (error) {
    if (task.stopped) {
      endStopped();
      return;
    }
    status.textContent = error.message;
    if (!previewOpened) reportRisResult(error.message);
    if (contactedPacs) pacsTransfer("PACS transfer interrupted", error.message, true);
  } finally {
    retrievals.splice(retrievals.indexOf(task), 1);
    showBusy();
    const queued = retrievals.length ? undefined : queuedTransfers.shift();
    if (queued) void retrieveSelected(queued.action, queued.selected, queued.exportOptions, queued.requested);
  }
}

receiveRisHandoff();
