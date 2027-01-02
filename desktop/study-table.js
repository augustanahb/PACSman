"use strict";

function studyField(study, tag) {
  return study[tag]?.Value?.[0] ?? "";
}

function studyDate(study) {
  return String(studyField(study, "00080020")).replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");
}

function studyDateTime(study) {
  const date = studyDate(study);
  const time = String(studyField(study, "00080030"));
  const match = /^(\d{2})(?:(\d{2})(?:(\d{2})(\.\d+)?)?)?$/.exec(time);
  return date && match ? date + " " + match.slice(1, 4).filter(Boolean).join(":") + (match[4] || "") : date;
}

// The patient's age when the study was made, in days for sorting and as text such as "54 / F".
// Below two years the text is in months, and below two months in days.
function studyAgeSex(study) {
  const read = tag => /^(\d{4})(\d{2})(\d{2})$/.exec(String(studyField(study, tag)))?.slice(1).map(Number);
  const born = read("00100030");
  const made = read("00080020");
  let days = "";
  let age = "";
  if (born && made) {
    const count = Math.round((Date.UTC(made[0], made[1] - 1, made[2]) - Date.UTC(born[0], born[1] - 1, born[2])) / 86400000);
    const months = (made[0] - born[0]) * 12 + made[1] - born[1] - (made[2] < born[2] ? 1 : 0);
    if (count >= 0) {
      days = count;
      age = months < 2 ? count + " d" : months < 24 ? months + " mo" : String(Math.floor(months / 12));
    }
  }
  return [days, [age, String(studyField(study, "00100040")).trim()].filter(Boolean).join(" / ")];
}

function studyColumns(includeDownloadDetails = false) {
  const columns = [
    ["date", "Study date", studyDateTime],
    ["patient", "Patient name", study => {
      const name = studyField(study, "00100010");
      return String(name.Alphabetic ?? name).replaceAll("^", " ").trim();
    }],
    ["id", "Patient ID", study => studyField(study, "00100020")],
    ["description", "Study description", study => studyField(study, "00081030")],
    ["modality", "Modality", study => (study.modalities ?? study["00080061"]?.Value ?? []).join(", ")],
    ["images", "Images", study => study.instances ?? studyField(study, "00201208")],
  ];
  if (!includeDownloadDetails) {
    columns.splice(4, 0, ["age", "Age / Sex", studyAgeSex, ([, text]) => text]);
    columns.splice(6, 0, ["accession", "Accession no.", study => String(studyField(study, "00080050")).trim()]);
  } else columns.push(
    ["size", "Size", study => study.size ?? 0, bytes => bytes >= 1024 ** 2
      ? (bytes / 1024 ** 2).toFixed(1) + " MB" : (bytes / 1024).toFixed(1) + " KB"],
  );
  return columns;
}

// Names are typed with a comma or spaces between their parts, and a PACS separates them in its own ways. So the words
// of `query` must be in `name` in the same order, and other names may stand between them.
function nameMatches(name, query) {
  const plain = text => text.toLocaleLowerCase().replace(/[\s,^]+/g, " ").trim();
  const text = plain(name);
  const [first, ...others] = plain(query).split(" ");
  let at = text.indexOf(first);
  for (const word of others) at = at < 0 ? at : text.indexOf(" " + word, at);
  return at >= 0;
}

// The studies of one visit: the same patient, study date and time. Without all of these a study stands alone.
// The name counts too, because the rows of a visit do not repeat it and a PACS may reuse an ID.
function studyVisit(study) {
  const name = studyField(study, "00100010");
  const parts = [studyField(study, "00100020"), String(name.Alphabetic ?? name).replace(/[\s,^]+/g, " ").trim().toUpperCase(),
    studyField(study, "00080020"), String(studyField(study, "00080030")).replace(/\.\d*$/, "")].map(part => String(part).trim());
  return parts.every(Boolean) ? JSON.stringify(parts) : "";
}

// Reports and notes stored beside the images do not make two studies alike.
function imageModalities(study) {
  return (study.modalities ?? study["00080061"]?.Value ?? []).filter(type => !["SR", "PR", "KO"].includes(type));
}

const STUDY_ARROW = '<svg class="symbol" viewBox="0 -960 960 960" aria-hidden="true"><path d="M536.92-480.62 342.77-675.15l32.61-32.62 226.77 227.15-226.77 226.77-32.61-32.61 194.15-194.16Z"/></svg>';
const OTHERS_ICON = '<svg class="symbol" viewBox="0 -960 960 960" aria-hidden="true"><path d="M477-140q-137.85 0-235.5-95.69T140-469.85h45.39Q190-351 273.69-268.19q83.7 82.8 203.31 82.8 124.31 0 210.58-87.07 86.27-87.08 86.27-211.39 0-122.07-86.89-206.42-86.88-84.34-209.96-84.34-64.54 0-121.73 28.3-57.19 28.31-100.42 75.85h100.77v45.38H175.46V-805h45.39v103.69q49.31-55.23 115.8-86.96Q403.15-820 477-820q70.77 0 132.92 26.46 62.16 26.46 108.77 72.46 46.62 46 73.58 107.54 26.96 61.54 26.96 131.92 0 70.77-26.96 133.12-26.96 62.35-73.58 108.46-46.61 46.12-108.77 73.08Q547.77-140 477-140Zm131.85-182.77L458.31-471.69v-210.54h45.38v191.69l137.77 135.16-32.61 32.61Z"/></svg>';
const OTHERS_LISTED = 10;
// The same pictures as beside the Patient ID of an open study.
const COPY_ICONS = '<svg class="copy-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg><svg class="copied-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';

function createStudyTable(table, columns, { reorder = false, reorderColumns = reorder, columnsKey, sortable = reorder, defaultSort, filters = false, dragSelection = false, onSelection = () => {}, onOpen, onContext, openSelection = false, mark, visits = false, others, onCopy } = {}) {
  const header = table.tHead.rows[0];
  const body = table.tBodies[0];
  const selected = new Set();
  const key = item => item.study + "|" + (item.cache ?? item.server ?? "");
  let items = [];
  let rows = []; // What each table row stands for: its studies, and its visit if it has more than one study on screen.
  const openVisits = new Set();
  let anchor;
  let sort = defaultSort;
  let dragged;
  let selectionDrag;
  let suppressDragClick = false;
  if (columnsKey) {
    // The columns stay in the order they were dragged into. One that is newer than that order keeps its usual place.
    let saved;
    try { saved = JSON.parse(localStorage.getItem(columnsKey)); } catch { /* Start with the usual order. */ }
    if (Array.isArray(saved)) {
      const known = columns.filter(([id]) => saved.includes(id)).sort((a, b) => saved.indexOf(a[0]) - saved.indexOf(b[0]));
      columns = columns.map(column => saved.includes(column[0]) ? known.shift() : column);
    }
  }
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  function sortItems() {
    const read = columns.find(([id]) => id === sort.id)[2];
    const compare = sort.id === "date"
      ? (a, b) => (a > b) - (a < b)
      : (a, b) => collator.compare(a, b);
    items.sort((a, b) => sort.direction * compare(read(a), read(b)));
  }
  const filterRow = filters ? table.tHead.insertRow() : null;
  const filterCells = new Map();
  if (filterRow) {
    filterRow.className = "study-filters";
    for (const [id, label] of columns) {
      const cell = filterRow.insertCell();
      const input = document.createElement("input");
      input.type = "search";
      input.placeholder = "Filter";
      input.setAttribute("aria-label", "Filter " + label);
      input.oninput = () => {
        anchor = undefined;
        renderRows();
      };
      cell.append(input);
      filterCells.set(id, cell);
    }
  }

  function visibleItems() {
    // Several spaces in a row look like one in the list.
    const plain = text => text.replace(/\s+/g, " ").trim().toLocaleLowerCase();
    const active = columns.flatMap(([id, , read, format]) => {
      const query = plain(filterCells.get(id)?.firstElementChild.value ?? "");
      return query ? [{ id, query, read, format }] : [];
    });
    return active.length ? items.filter(item => active.every(({ id, query, read, format }) => {
      const value = read(item);
      const text = String(format ? format(value) : value ?? "");
      return id === "patient" ? nameMatches(text, query) : plain(text).includes(query);
    })) : items;
  }

  function selection() {
    return rows.flatMap(row => row.parent ? [] : row.items).filter(item => selected.has(key(item)));
  }

  const isSelected = row => row.items.every(item => selected.has(key(item)));

  function paintSelection() {
    [...body.rows].forEach((row, index) => row.setAttribute("aria-selected", String(isSelected(rows[index]))));
    onSelection(selection());
  }

  // Puts the studies of a visit in one row, and below it each of them if the visit is open.
  function listRows() {
    const listed = visibleItems();
    if (!visits) return listed.map(item => ({ key: key(item), items: [item] }));
    const groups = new Map();
    for (const item of listed) {
      const visit = studyVisit(item);
      const id = visit ? "visit:" + visit + "|" + (item.server ?? "") : key(item);
      if (groups.has(id)) groups.get(id).push(item);
      else groups.set(id, [item]);
    }
    const all = [...groups];
    if (sort?.id === "images") {
      const total = group => group.reduce((sum, item) => sum + imageCount(item), 0);
      all.sort(([, a], [, b]) => sort.direction * (total(a) - total(b)));
    }
    return all.flatMap(([id, group]) => {
      if (group.length === 1) return [{ key: key(group[0]), items: group }];
      if (sort?.id === "date") { // The time is the same, so the accession numbers keep them in a steady order.
        group.sort((a, b) => collator.compare(studyField(a, "00080050"), studyField(b, "00080050")) || collator.compare(a.study, b.study));
      }
      // A selected study must never be out of sight, so a visit that is only partly selected is open.
      const some = group.filter(item => selected.has(key(item))).length;
      if (some && some < group.length) openVisits.add(id);
      const open = openVisits.has(id);
      return [{ key: id, items: group, visit: true, open },
        ...(open ? group.map((item, index) => ({ key: key(item), items: [item], parent: id, group, last: index === group.length - 1 })) : [])];
    });
  }

  function toggleVisit({ key: id, items: group }, open = !openVisits.has(id)) {
    if (open === openVisits.has(id)) return;
    if (open) openVisits.add(id);
    else {
      openVisits.delete(id);
      if (!group.every(item => selected.has(key(item)))) for (const item of group) selected.delete(key(item));
    }
    renderRows();
  }

  function select(index, event) {
    const { key: id, items: group } = rows[index];
    const start = event.shiftKey ? rows.findIndex(row => row.key === anchor) : -1;
    if (start >= 0) {
      if (!event.ctrlKey && !event.metaKey) selected.clear();
      for (const row of rows.slice(Math.min(start, index), Math.max(start, index) + 1)) {
        for (const item of row.items) selected.add(key(item));
      }
    } else {
      const remove = isSelected(rows[index]) && (event.ctrlKey || event.metaKey);
      if (!event.ctrlKey && !event.metaKey) selected.clear();
      for (const item of group) selected[remove ? "delete" : "add"](key(item));
      anchor = id;
    }
    paintSelection();
  }

  const imageCount = item => Number(item.instances ?? studyField(item, "00201208")) || 0;

  // The text of one cell. A visit sums up its studies, and the rows below it do not repeat what they share.
  function cellText([id, , read, format], { items: group, visit, parent, group: siblings }) {
    const texts = entries => [...new Set(entries.map(item => {
      const data = read(item);
      return String((format ? format(data) : data) ?? "");
    }).filter(Boolean))];
    const own = texts(group);
    if (parent && ["date", "patient", "id", "age"].includes(id)) return ["", own[0]];
    if (parent && id === "modality" && texts(siblings).length === 1) return ["", own[0]];
    if (!visit) return [own[0] ?? "—"];
    if (id === "date") return [own[0].replace(/\.\d+$/, "")];
    if (id === "description") return [String(read(group[0]) || "—"), group.map(item => String(read(item) || "—")).join("\n")];
    if (id === "images") return [String(group.reduce((sum, item) => sum + imageCount(item), 0) || "—")];
    if (id === "modality") return [[...new Set(own.flatMap(text => text.split(", ")))].join(", ") || "—"];
    if (id === "accession" && own.length > 1) return [`${own[0]} +${own.length - 1}`, own.join("\n")];
    return [own[0] ?? "—"];
  }

  function drag(source, event) {
    dragged = source;
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", source.id);
  }

  function canDrop(kind, id) {
    return dragged?.kind === kind && dragged.id !== id;
  }

  function allowDrop(kind, id, event) {
    if (!canDrop(kind, id)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
  }

  function move(list, from, to) {
    const [item] = list.splice(from, 1);
    list.splice(to, 0, item);
  }

  function moveColumn(from, to) {
    move(columns, from, to);
    if (!columnsKey) return;
    try { localStorage.setItem(columnsKey, JSON.stringify(columns.map(([id]) => id))); }
    catch { /* The order lasts until the window closes. */ }
  }

  // A line shows on which side of the column the dragged one lands.
  function markDrop(cell, side) {
    for (const other of header.cells) if (other !== cell) delete other.dataset.drop;
    if (cell && cell.dataset.drop !== side) cell.dataset.drop = side;
  }

  function render() {
    header.replaceChildren();
    columns.forEach(([id, label], index) => {
      const cell = document.createElement("th");
      cell.scope = "col";
      cell.dataset.column = id;
      if (!sortable) { cell.textContent = label; header.append(cell); return; }
      cell.draggable = reorderColumns;
      if (sort?.id === id) cell.setAttribute("aria-sort", sort.direction > 0 ? "ascending" : "descending");
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      button.onclick = () => {
        sort = { id, direction: sort?.id === id ? -sort.direction : 1 };
        sortItems();
        render();
        header.cells[index].querySelector("button").focus();
      };
      cell.ondragstart = event => drag({ kind: "column", id }, event);
      cell.ondragover = event => {
        allowDrop("column", id, event);
        if (canDrop("column", id)) markDrop(cell, columns.findIndex(column => column[0] === dragged.id) < index ? "after" : "before");
        else markDrop();
      };
      cell.ondragleave = event => { if (!cell.contains(event.relatedTarget)) markDrop(); };
      cell.ondrop = event => {
        if (!canDrop("column", id)) return;
        event.preventDefault();
        moveColumn(columns.findIndex(column => column[0] === dragged.id), index);
        dragged = undefined; // The dragged heading is replaced, so it does not report the end.
        render();
      };
      cell.append(button);
      header.append(cell);
    });
    if (filterRow) {
      columns.forEach(([id], index) => {
        const cell = filterCells.get(id);
        if (filterRow.cells[index] !== cell) filterRow.insertBefore(cell, filterRow.cells[index]);
      });
    }
    renderRows();
  }

  // `mark` describes a dot in front of the first column: { complete, text }, or nothing for no dot.
  function visitMark(group) {
    const marks = group.map(item => mark(item));
    if (group.length === 1) return marks[0];
    const complete = marks.filter(found => found?.complete).length;
    if (!marks.some(found => found?.text)) return;
    return complete === group.length ? { complete: true, text: `All ${group.length} studies are stored` }
      : { complete: false, text: `${complete} of ${group.length} studies are stored completely` };
  }

  function paintMarks() {
    if (!mark) return;
    [...body.rows].forEach((row, index) => {
      const dot = row.querySelector(".study-mark");
      const { complete, text = "" } = visitMark(rows[index].items) ?? {};
      dot.className = "study-mark" + (text ? complete ? " complete" : " incomplete" : "");
      dot.title = text;
      if (text) { dot.setAttribute("role", "img"); dot.setAttribute("aria-label", text); }
      else { dot.removeAttribute("role"); dot.removeAttribute("aria-label"); }
    });
  }

  // `others` finds the studies that the sign behind a patient's name counts. Pointing at the sign lists them.
  const othersList = document.createElement("div");
  othersList.className = "study-others-list";
  othersList.hidden = true;
  if (others) {
    document.body.append(othersList);
    table.parentElement.addEventListener("scroll", () => { othersList.hidden = true; }, { passive: true });
  }

  function showOthers(sign, { studies, modalities }, patient) {
    const readName = columns.find(([id]) => id === "patient")[2];
    const plain = text => text.replace(/[\s,]+/g, " ").toUpperCase();
    const title = document.createElement("strong");
    title.textContent = `Other ${modalities.join(", ")} ${studies.length === 1 ? "study" : "studies"}`;
    const lines = studies.slice(0, OTHERS_LISTED).flatMap(study => {
      const date = document.createElement("span");
      date.textContent = studyDate(study);
      const name = document.createElement("div");
      name.textContent = String(studyField(study, "00081030")).trim() || "DICOM study";
      // A patient ID can be used for somebody else, or the name was written in another way.
      const other = readName(study);
      if (other && plain(other) !== plain(patient)) name.textContent += " · " + other;
      return [date, name];
    });
    if (studies.length > OTHERS_LISTED) {
      const more = document.createElement("span");
      more.className = "more";
      more.textContent = `and ${studies.length - OTHERS_LISTED} older`;
      lines.push(more);
    }
    othersList.replaceChildren(title, ...lines);
    othersList.hidden = false;
    const bounds = sign.getBoundingClientRect();
    const below = bounds.bottom + 6;
    othersList.style.left = Math.max(5, Math.min(bounds.left, innerWidth - othersList.offsetWidth - 5)) + "px";
    othersList.style.top = (below + othersList.offsetHeight > innerHeight - 5
      ? Math.max(5, bounds.top - othersList.offsetHeight - 6) : below) + "px";
  }

  function paintOthers() {
    if (!others) return;
    [...body.rows].forEach((row, index) => {
      const sign = row.querySelector(".study-others");
      if (!sign) return;
      const found = others(rows[index].items);
      const count = found?.studies.length ?? 0;
      if (sign.hidden === !count && sign.lastChild.textContent === String(count)) return;
      sign.hidden = !count;
      sign.lastChild.textContent = count;
      sign.setAttribute("aria-label", `${count} other ${found?.modalities.join(", ")} ${count === 1 ? "study" : "studies"} on other dates`);
    });
  }

  // Shown while pointing at the text. Only this sign copies, so a click on the text still selects or opens the row.
  function copySign(text, label) {
    const sign = document.createElement("button");
    sign.type = "button";
    sign.className = "cell-copy";
    sign.tabIndex = -1; // For the keyboard there is the toolbar.
    sign.title = "Copy " + label;
    sign.setAttribute("aria-label", sign.title);
    sign.innerHTML = COPY_ICONS;
    let timer;
    sign.onclick = async event => {
      event.stopPropagation();
      if (!await onCopy(text)) return;
      clearTimeout(timer);
      sign.classList.add("is-copied");
      sign.title = "Copied";
      timer = setTimeout(() => {
        sign.classList.remove("is-copied");
        sign.title = "Copy " + label;
      }, 1400);
    };
    return sign;
  }

  function renderRows() {
    const focused = body.contains(document.activeElement) ? document.activeElement.closest("tr")?.dataset.key : undefined;
    body.replaceChildren();
    othersList.hidden = true;
    rows = listRows();
    rows.forEach((entry, index) => {
      const item = entry.items[0];
      const row = body.insertRow();
      const id = row.dataset.key = entry.key;
      row.tabIndex = 0;
      if (entry.open) row.className = "visit-open";
      if (entry.parent) row.className = "visit-study" + (entry.last ? " visit-end" : "");
      for (const column of columns) {
        const cell = row.insertCell();
        cell.dataset.column = column[0];
        const [text, title = text] = cellText(column, entry);
        cell.textContent = text;
        cell.title = title;
        if (entry.visit && column[0] === "description") {
          const toggle = document.createElement("button");
          toggle.type = "button";
          toggle.className = "visit-toggle";
          toggle.tabIndex = -1; // The arrow keys open and close a visit.
          toggle.innerHTML = STUDY_ARROW;
          toggle.setAttribute("aria-expanded", String(entry.open));
          toggle.setAttribute("aria-label", `Show the ${entry.items.length} studies`);
          toggle.onclick = event => { event.stopPropagation(); toggleVisit(entry); };
          const name = document.createElement("span");
          name.textContent = text;
          const more = document.createElement("b");
          more.textContent = "+" + (entry.items.length - 1);
          const line = document.createElement("div");
          line.className = "visit-name";
          line.append(name, more, toggle);
          cell.replaceChildren(line);
        }
        const copied = onCopy && !entry.parent && text !== "—" && { patient: "name", id: "patient ID" }[column[0]];
        if (!entry.parent && (copied || (others && column[0] === "patient"))) {
          const name = document.createElement("span");
          name.textContent = name.title = text;
          const line = document.createElement("div");
          line.className = "study-patient";
          line.append(name);
          if (copied) line.append(copySign(text, copied));
          cell.removeAttribute("title"); // It would cover the signs.
          cell.replaceChildren(line);
          if (column[0] !== "patient" || !others) continue;
          const sign = document.createElement("span");
          sign.className = "study-others";
          sign.hidden = true;
          sign.setAttribute("role", "img");
          sign.innerHTML = OTHERS_ICON + "<b></b>";
          sign.onpointerenter = () => { const found = others(entry.items); if (found?.studies.length) showOthers(sign, found, text); };
          sign.onpointerleave = () => { othersList.hidden = true; };
          line.append(sign);
        }
      }
      if (mark) {
        const dot = document.createElement("span");
        dot.className = "study-mark";
        (row.cells[0].querySelector(".study-patient") ?? row.cells[0]).prepend(dot);
      }
      row.onclick = event => {
        if (openSelection && event.detail === 2 && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
          onOpen?.(selection());
        } else if (openSelection && event.detail === 1 && !event.ctrlKey && !event.metaKey &&
                   !event.shiftKey && isSelected(entry) && onOpen && selected.size > 1 &&
                   !(entry.parent && !rows.some(row => row.parent && row.key === anchor))) {
          // Keep a batch selected when double-clicking one of its rows. A study of a visit that was selected as a
          // whole is chosen by itself.
          anchor = id;
        } else if (!openSelection || event.detail < 2) {
          select(index, event);
        }
      };
      if (!openSelection) row.ondblclick = () => onOpen?.(selection());
      row.oncontextmenu = event => {
        if (!onContext) return;
        event.preventDefault();
        if (!isSelected(entry)) select(index, {});
        onContext(event, row);
      };
      row.onkeydown = event => {
        if (event.key === " " || event.key === "Enter") {
          event.preventDefault();
          if (event.key === "Enter" && isSelected(entry)) onOpen?.(selection());
          else select(index, event);
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          const next = index + (event.key === "ArrowDown" ? 1 : -1);
          if (body.rows[next]) {
            body.rows[next].focus();
            if (event.shiftKey) select(next, event);
          }
        } else if (["ArrowRight", "ArrowLeft"].includes(event.key) && (entry.visit || entry.parent)) {
          event.preventDefault();
          const visit = entry.visit ? index : rows.findIndex(row => row.key === entry.parent);
          if (entry.parent && event.key === "ArrowLeft") body.rows[visit].focus();
          else if (entry.visit) toggleVisit(entry, event.key === "ArrowRight");
        } else if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
          if (!onContext) return;
          event.preventDefault();
          if (!isSelected(entry)) select(index, {});
          onContext(null, row);
        }
      };
      if (!reorder) return;
      let handle = row;
      if (dragSelection) {
        handle = document.createElement("span");
        handle.className = "study-row-grip";
        handle.title = "Drag to reorder this study";
        handle.setAttribute("aria-hidden", "true");
        row.cells[0].prepend(handle);
      }
      handle.draggable = true;
      handle.ondragstart = event => drag({ kind: "row", id }, event);
      row.ondragover = event => allowDrop("row", id, event);
      row.ondrop = event => {
        if (!canDrop("row", id)) return;
        event.preventDefault();
        move(items, items.findIndex(entry => key(entry) === dragged.id), items.indexOf(item));
        sort = undefined;
        render();
      };
    });
    paintMarks();
    paintOthers();
    paintSelection();
    if (focused) [...body.rows].find(row => row.dataset.key === focused)?.focus({ preventScroll: true });
  }

  table.addEventListener("dragend", () => { dragged = undefined; markDrop(); });
  if (dragSelection) {
    body.classList.add("study-drag-selection");
    body.addEventListener("pointerdown", event => {
      suppressDragClick = false;
      if (event.pointerType !== "mouse" || event.button !== 0 || event.target.closest(".study-row-grip")) return;
      const row = event.target.closest("tr");
      if (!row || row.parentElement !== body) return;
      selectionDrag = {
        pointer: event.pointerId, start: row.dataset.key, current: row.dataset.key,
        selected: event.ctrlKey || event.metaKey ? [...selected] : [],
      };
    });
    document.addEventListener("pointermove", event => {
      if (selectionDrag?.pointer !== event.pointerId || !(event.buttons & 1)) return;
      const row = document.elementFromPoint(event.clientX, event.clientY)?.closest("tr");
      if (!row || row.parentElement !== body || row.dataset.key === selectionDrag.current) return;
      const items = visibleItems();
      const start = items.findIndex(item => key(item) === selectionDrag.start);
      const end = items.findIndex(item => key(item) === row.dataset.key);
      if (start < 0 || end < 0) return;
      selectionDrag.current = row.dataset.key;
      anchor = selectionDrag.start;
      suppressDragClick = true;
      selected.clear();
      for (const id of selectionDrag.selected) selected.add(id);
      for (const item of items.slice(Math.min(start, end), Math.max(start, end) + 1)) selected.add(key(item));
      paintSelection();
    });
    const endSelectionDrag = () => { selectionDrag = undefined; };
    document.addEventListener("pointerup", endSelectionDrag);
    document.addEventListener("pointercancel", endSelectionDrag);
    window.addEventListener("blur", endSelectionDrag);
    body.addEventListener("click", event => {
      if (!suppressDragClick) return;
      suppressDragClick = false;
      event.stopImmediatePropagation();
    }, true);
  }
  return {
    selection,
    paintMarks,
    paintOthers,
    count: () => visibleItems().length,
    // The studies of each row that is on screen.
    onScreen() {
      const { top, bottom } = table.parentElement.getBoundingClientRect();
      return [...body.rows].flatMap((row, index) => {
        const bounds = row.getBoundingClientRect();
        return bounds.bottom > top && bounds.top < bottom && !rows[index].parent ? [rows[index].items] : [];
      });
    },
    setItems(next, preserve = false, keepOrder = preserve) {
      if (preserve) {
        const remaining = new Map(next.map(item => [key(item), item]));
        items = items.flatMap(item => {
          const id = key(item), newest = remaining.get(id);
          remaining.delete(id);
          if (!newest) selected.delete(id);
          return newest ? [newest] : [];
        }).concat([...remaining.values()]);
        if (!keepOrder) items = [...next];
      } else {
        items = [...next];
        selected.clear();
        openVisits.clear();
        anchor = undefined;
        sort = defaultSort;
      }
      if (sort) sortItems();
      render();
    },
    deselect(item) {
      selected.delete(key(item));
      paintSelection();
    },
  };
}

function connectStudyMenu(menu, onAction) {
  const enabledButtons = () => [...menu.querySelectorAll("button:enabled:not([hidden])")];
  let sourceRow;
  function hide() {
    menu.hidden = true;
    if (sourceRow?.hasAttribute("aria-expanded")) sourceRow.setAttribute("aria-expanded", "false");
  }

  menu.addEventListener("click", event => {
    const action = event.target.closest("[data-action]")?.dataset.action;
    if (!action) return;
    hide();
    sourceRow?.focus();
    onAction(action);
  });
  menu.addEventListener("keydown", event => {
    if (!["ArrowDown", "ArrowUp", "Escape"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") {
      hide();
      sourceRow?.focus();
      return;
    }
    const buttons = enabledButtons();
    const index = buttons.indexOf(document.activeElement);
    buttons[(index + (event.key === "ArrowDown" ? 1 : buttons.length - 1)) % buttons.length]?.focus();
  });
  document.addEventListener("pointerdown", event => {
    if (!menu.contains(event.target)) hide();
  });
  window.addEventListener("blur", hide);

  return {
    hide,
    // Below a button, the menu lines up with `anchor`, the group that the button is in.
    show(event, row, anchor = row) {
      sourceRow = row;
      const bounds = anchor.getBoundingClientRect();
      menu.hidden = false;
      if (row.hasAttribute("aria-expanded")) row.setAttribute("aria-expanded", "true");
      const x = event?.clientX ?? bounds.left;
      const y = event?.clientY ?? bounds.bottom + (anchor === row ? 0 : 4);
      menu.style.left = Math.max(0, Math.min(x, innerWidth - menu.offsetWidth - 5)) + "px";
      menu.style.top = Math.max(0, Math.min(y, innerHeight - menu.offsetHeight - 5)) + "px";
      enabledButtons()[0]?.focus();
    },
  };
}

// Opens the menu below its button.
function connectMenuButton(button, menu) {
  // Pressing the arrow while its menu is open closes the menu, like pressing anywhere else.
  let wasOpen = false;
  button.addEventListener("pointerdown", () => { wasOpen = button.getAttribute("aria-expanded") === "true"; });
  button.addEventListener("click", () => {
    if (!wasOpen) menu.show(null, button, button.parentElement);
    wasOpen = false;
  });
}
