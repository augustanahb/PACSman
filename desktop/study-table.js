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

function createStudyTable(table, columns, { reorder = false, reorderColumns = reorder, columnsKey, sortable = reorder, defaultSort, filters = false, dragSelection = false, onSelection = () => {}, onOpen, onContext, openSelection = false, mark } = {}) {
  const header = table.tHead.rows[0];
  const body = table.tBodies[0];
  const selected = new Set();
  const key = item => item.study + "|" + (item.cache ?? item.server ?? "");
  let items = [];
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
    return visibleItems().filter(item => selected.has(key(item)));
  }

  function paintSelection() {
    for (const row of body.rows) row.setAttribute("aria-selected", String(selected.has(row.dataset.key)));
    onSelection(selection());
  }

  function select(index, event) {
    const items = visibleItems();
    const id = key(items[index]);
    if (event.shiftKey && items.some(item => key(item) === anchor)) {
      const start = items.findIndex(item => key(item) === anchor);
      if (!event.ctrlKey && !event.metaKey) selected.clear();
      for (const item of items.slice(Math.min(start, index), Math.max(start, index) + 1)) selected.add(key(item));
    } else {
      if (!event.ctrlKey && !event.metaKey) selected.clear();
      if (selected.has(id)) selected.delete(id);
      else selected.add(id);
      anchor = id;
    }
    paintSelection();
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
  function paintMarks() {
    if (!mark) return;
    const items = visibleItems();
    [...body.rows].forEach((row, index) => {
      const dot = row.querySelector(".study-mark");
      const { complete, text = "" } = mark(items[index]) ?? {};
      dot.className = "study-mark" + (text ? complete ? " complete" : " incomplete" : "");
      dot.title = text;
      if (text) { dot.setAttribute("role", "img"); dot.setAttribute("aria-label", text); }
      else { dot.removeAttribute("role"); dot.removeAttribute("aria-label"); }
    });
  }

  function renderRows() {
    const focused = body.contains(document.activeElement) ? document.activeElement.closest("tr")?.dataset.key : undefined;
    body.replaceChildren();
    visibleItems().forEach((item, index) => {
      const row = body.insertRow();
      const id = row.dataset.key = key(item);
      row.tabIndex = 0;
      for (const [column, , read, format] of columns) {
        const data = read(item);
        const cell = row.insertCell();
        cell.dataset.column = column;
        const display = format ? format(data) : data;
        cell.textContent = display === "" ? "—" : (display ?? "—");
        cell.title = cell.textContent;
      }
      if (mark) {
        const dot = document.createElement("span");
        dot.className = "study-mark";
        row.cells[0].prepend(dot);
      }
      row.onclick = event => {
        if (openSelection && event.detail === 2 && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
          onOpen?.(selection());
        } else if (openSelection && event.detail === 1 && !event.ctrlKey && !event.metaKey &&
                   !event.shiftKey && selected.has(id) && onOpen && selected.size > 1) {
          // Keep a batch selected when double-clicking one of its rows.
          anchor = id;
        } else if (!openSelection || event.detail < 2) {
          select(index, event);
        }
      };
      if (!openSelection) row.ondblclick = () => onOpen?.(selection());
      row.oncontextmenu = event => {
        if (!onContext) return;
        event.preventDefault();
        if (!selected.has(id)) select(index, {});
        onContext(event, row);
      };
      row.onkeydown = event => {
        if (event.key === " " || event.key === "Enter") {
          event.preventDefault();
          if (event.key === "Enter" && selected.has(id)) onOpen?.(selection());
          else select(index, event);
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          const next = index + (event.key === "ArrowDown" ? 1 : -1);
          if (body.rows[next]) {
            body.rows[next].focus();
            if (event.shiftKey) select(next, event);
          }
        } else if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
          if (!onContext) return;
          event.preventDefault();
          if (!selected.has(id)) select(index, {});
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
