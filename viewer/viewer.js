"use strict";

const byId = (id) => document.getElementById(id);
const viewport = byId("viewport");
const series = byId("series");
const imageStatus = byId("image-status");
const interactionTools = ["scroll", "level", "rotate-image", "zoom", "pan", "measure", "ellipse", "enhance"];
const controls = [...interactionTools, "invert", "reset"];
const windowPresets = new Map([
  ["1", { name: "Default" }],
  ["2", { name: "Brain", center: 35, width: 70 }],
  ["3", { name: "IAC", center: 600, width: 4095 }],
  ["4", { name: "Spine", center: 60, width: 300 }],
  ["5", { name: "Bone", center: 800, width: 2000 }],
  ["6", { name: "Lung", center: -600, width: 1600 }],
  ["7", { name: "Abdomen", center: 60, width: 360 }],
  ["8", { name: "Liver", center: 100, width: 200 }],
  ["9", { name: "Cardiac", center: 90, width: 750 }],
  ["0", { name: "Colon", center: 0, width: 2000 }],
  ["brain-cta", { name: "Brain CTA", center: 150, width: 350 }],
  ["cta", { name: "CTA", center: 370, width: 1400 }],
  ["subdural", { name: "Subdural", center: 50, width: 350 }],
]);

const loader = window.cornerstoneWADOImageLoader;

function paintThumbnail(canvas, image) {
  const graphics = canvas.getContext("2d");
  const width = image.columns;
  const height = image.rows;
  const aspect = width * (image.columnPixelSpacing || 1) / (height * (image.rowPixelSpacing || 1));
  const w = Math.max(1, Math.round(Math.min(canvas.width, canvas.height * aspect)));
  const h = Math.max(1, Math.round(Math.min(canvas.height, canvas.width / aspect)));
  const left = Math.floor((canvas.width - w) / 2);
  const top = Math.floor((canvas.height - h) / 2);
  if (image.color && image.getCanvas) {
    graphics.drawImage(image.getCanvas(), left, top, w, h);
    return;
  }
  const data = image.getPixelData();
  const stride = image.color ? data.length / (width * height) : 1;
  if (image.color && stride !== 3 && stride !== 4) return;
  const thumbnail = graphics.createImageData(w, h);
  const slope = image.slope ?? 1;
  const intercept = image.intercept ?? 0;
  const range = image.windowWidth > 1 ? image.windowWidth : Math.max(1, (image.maxPixelValue - image.minPixelValue) * slope);
  const baseline = image.windowWidth > 1 ? image.windowCenter - range / 2 : image.minPixelValue * slope + intercept;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const pixel = (Math.floor(y * height / h) * width + Math.floor(x * width / w)) * stride;
      const offset = (y * w + x) * 4;
      const luminance = (data[pixel] * slope + intercept - baseline) * 255 / range;
      for (let channel = 0; channel < 3; channel++) {
        thumbnail.data[offset + channel] = image.color ? data[pixel + channel] : image.invert ? 255 - luminance : luminance;
      }
      thumbnail.data[offset + 3] = 255;
    }
  }
  graphics.putImageData(thumbnail, left, top);
}
if (!window.cornerstone || !window.dicomParser || !loader) {
  status.textContent = "Viewer libraries are missing. Run npm install and reload this page.";
  byId("search").querySelector("button[type=submit]").disabled = true;
} else {
  start();
}

function start() {
  const core = window.cornerstone;
  const desktopMemory = window.pacsmanDesktop?.hardware;
  const archivedItems = new Map();
  const archiveIds = new WeakMap();
  const releaseArchiveId = new FinalizationRegistry(id => archivedItems.delete(id));

  function nativeMonochromeImage(data, imageId) {
    const found = sliceReader.samples(data);
    if (!found) return;
    const { values, rows, columns } = found;
    return {
      data, imageId, rows, columns, width: columns, height: rows,
      rowPixelSpacing: data.floatString("x00280030", 0) || 1,
      columnPixelSpacing: data.floatString("x00280030", 1) || 1,
      ...sliceReader.scales(data, found),
      color: false, rgba: false,
      getPixelData: () => values,
      sizeInBytes: data.byteArray.byteLength + (values.buffer === data.byteArray.buffer ? 0 : values.byteLength),
      render: core.rendering.grayscaleImage,
    };
  }

  // Uncompressed grayscale, which is how PACS studies are stored, needs no decoder. Sending it through
  // the decoder threads would copy each slice several times.
  function loadWadoSlice(id, read) {
    const options = read ? { loader: read } : undefined;
    if (!desktopMemory) return loader.wadouri.loadImage(id, options);
    const files = loader.wadouri.dataSetCacheManager;
    const { url, frame } = loader.wadouri.parseImageId(id);
    let held = false, released = false;
    const promise = (async () => {
      const data = await files.load(url, read ?? loader.internal.xhrRequest, id);
      if (released) files.unload(url);
      else held = true;
      // The loader finds the file already open, and leaves releasing it to decache below.
      return (!frame && nativeMonochromeImage(data, id)) || loader.wadouri.loadImage(id, options).promise;
    })();
    return { promise, decache() {
      released = true;
      if (held) files.unload(url);
      held = false;
    } };
  }

  function loadSliceImage(id) {
    const readCachedDicom = window.pacsmanDesktop?.readCachedDicom;
    if (!id.startsWith("pacsman-zip:")) {
      return loadWadoSlice(id, readCachedDicom && window.pacsmanDesktop.dicomHeaders?.(id) ? readCachedDicom : undefined);
    }
    const item = archivedItems.get(id)?.deref();
    return { promise: (async () => {
      if (!item) throw new Error("The ZIP study is closed.");
      const url = URL.createObjectURL(await item.archiveRead());
      let load;
      try {
        load = loadWadoSlice("wadouri:" + url);
        const image = await load.promise;
        image.imageId = id;
        return image;
      } finally {
        load?.decache?.();
        URL.revokeObjectURL(url);
      }
    })() };
  }
  core.registerImageLoader("pacsman-zip", loadSliceImage);
  let preferences = viewerPreferences.read();
  const mib = 1024 * 1024;
  loader.external.cornerstone = core;
  loader.external.dicomParser = window.dicomParser;
  loader.configure({ useWebWorkers: true, beforeSend: (xhr, imageId) => window.pacsmanDesktop?.dicomHeaders?.(imageId) });
  if (desktopMemory) core.registerImageLoader("wadouri", loadSliceImage);
  const logicalCores = navigator.hardwareConcurrency || 2;
  let mprConcurrency = 1;
  loader.webWorkerManager.initialize({
    maxWebWorkers: Math.max(1, Math.min(desktopMemory ? 6 : 4, desktopMemory ? logicalCores - 2 : logicalCores)),
    startWebWorkersOnDemand: true,
    webWorkerTaskPaths: [],
    taskConfiguration: { decodeTask: { initializeCodecsOnStartup: false, strict: false } },
  });
  core.imageCache.setMaximumSizeBytes((desktopMemory ? 64 : 128) * mib);
  core.enable(viewport);
  const maxRows = 5;
  const maxColumns = 6;
  const layoutGrid = byId("layout-cells");
  layoutGrid.style.setProperty("--picker-columns", maxColumns);
  const seriesDragType = "application/x-local-dicom-series";
  const gridViewMenu = byId("grid-view-menu");
  const paneToolsMenu = byId("pane-tools-menu");
  for (let row = 1; row <= maxRows; row++) {
    for (let column = 1; column <= maxColumns; column++) {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.layout = row + "x" + column;
      button.setAttribute("aria-label", row + " rows by " + column + " columns");
      button.setAttribute("aria-pressed", "false");
      button.tabIndex = row === 1 && column === 1 ? 0 : -1;
      layoutGrid.append(button);
    }
  }
  const mprSurfaces = [viewport, byId("coronal"), byId("sagittal")];
  const windowPresetMenu = byId("window-preset");
  const presetOptions = byId("window-preset-options");
  let displayedPreset = "";
  const syncScroll = byId("sync-scroll");
  const autoAlign = byId("auto-align");
  const alignmentStatus = byId("alignment-status");
  const volumeButton = byId("toggle-volume-rendering");
  const volumePanel = byId("volume-rendering");
  let volumeRenderJob;
  let performanceLogging = new URLSearchParams(location.search).get("perf") === "1";
  const volumeLogKey = "pacsman-3d-diagnostics-v1";
  const volumeLogButton = byId("download-3d-log");
  let volumeLog = [];
  try {
    const saved = JSON.parse(localStorage.getItem(volumeLogKey));
    if (Array.isArray(saved)) volumeLog = saved.slice(-150);
  } catch {
    // The current session can still capture a log if storage is unavailable.
  }
  volumeLogButton.hidden = !performanceLogging || !volumeLog.length;
  function recordVolumeEvent(event, details = {}) {
    volumeLog.push({ time: new Date().toISOString(), event, ...details });
    if (volumeLog.length > 150) volumeLog.shift();
    try { localStorage.setItem(volumeLogKey, JSON.stringify(volumeLog)); } catch {}
    volumeLogButton.hidden = !performanceLogging;
  }
  volumeLogButton.onclick = () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify({ version: 1, events: volumeLog }, null, 2)],
      { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "pacsman-3d-log.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  function exitVolumeRendering() {
    if (volumeRenderJob) recordVolumeEvent("3d-exit");
    volumeRenderJob?.dispose?.();
    volumeRenderJob = null;
    volumePanel.hidden = true;
    volumeButton.setAttribute("aria-pressed", "false");
    volumeButton.closest(".toolbar").classList.remove("volume-open");
    volumeButton.disabled = true;
  }

  byId("exit-volume-rendering").onclick = () => {
    exitVolumeRendering();
    updateControls(!!core.getImage(activeSurface));
    volumeButton.focus();
  };
  function volumeRenderingSeries() {
    if (!gridLayout) return volume?.complete ? { source: volume } : null;
    const state = gridPanes.get(activeSurface.id);
    if (!state?.geometry || !core.getImage(state.surface)) return null;
    const column = comparison?.byPane.get(state);
    const source = column?.volume ?? (gridVolume?.group === state.group ? gridVolume.data : null)
      ?? completedVolumes.get(groups[state.group])?.volume;
    return { source, geometry: state.geometry, group: state.group };
  }

  async function openOrCloseVolumeRendering(reuse) {
    if (volumeRenderJob) {
      exitVolumeRendering();
      updateControls(!!core.getImage(activeSurface));
      return;
    }
    const series = reuse?.source ? reuse : volumeRenderingSeries();
    if (!series) return;
    const job = { native: byId("volume-quality").value === "native", series };
    volumeRenderJob = job;
    recordVolumeEvent("3d-open", { build: "native-3d", native: job.native });
    volumePanel.hidden = false;
    volumeButton.setAttribute("aria-pressed", "true");
    volumeButton.closest(".toolbar").classList.add("volume-open");
    const status = volumePanel.querySelector(".volume-status");
    status.textContent = "Preparing 3D volume…";
    updateControls(true);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    if (volumeRenderJob !== job) return;
    try {
      if (!series.source) {
        const current = () => volumeRenderJob === job;
        if (gridVolumeRequest?.group === series.group) {
          series.source = await gridVolumeRequest.promise.catch(() => null);
        }
        if (!current()) return;
        if (!series.source) {
          const resources = series.geometry.items.map(openImage);
          try {
            series.source = await readMprVolume(loadSliceImage, series.geometry,
              resources.map(resource => resource.id), current, (done, total) => {
                if (current()) status.textContent = "Preparing 3D volume… " + done + " / " + total;
              }, volumeBudget);
          } finally {
            resources.forEach(resource => { if (resource.url) URL.revokeObjectURL(resource.url); });
          }
        }
        if (!current() || !series.source) return;
      }
      job.dispose = createVolumeRenderer(volumePanel, series.source, (event, fields) => {
        if (event === "texture-ready") job.textureBytes = fields.textureBytes;
        recordVolumeEvent(event, fields);
        if (performanceLogging) recordPerformance(event, fields);
      }, effectiveProfile ? effectiveProfile.gpu - sliceTextureBudget : undefined, () => effectiveProfile?.tier);
      status.textContent = "";
    } catch (error) {
      if (volumeRenderJob !== job) return;
      recordVolumeEvent("3d-init-failed");
      status.textContent = error.message || "Could not open the 3D volume.";
    }
  }
  volumeButton.onclick = () => openOrCloseVolumeRendering();
  const volumeQuality = byId("volume-quality");
  volumeQuality.addEventListener("change", () => {
    if (!volumeRenderJob || volumeRenderJob.native === (volumeQuality.value === "native")) return;
    const { series } = volumeRenderJob;
    exitVolumeRendering();
    openOrCloseVolumeRendering(series);
  });
  // The Preset and Quality menus show the choices of the hidden select before them, which holds the value.
  for (const menu of volumePanel.querySelectorAll(".volume-choice")) {
    const select = byId(menu.dataset.choice);
    const summary = menu.querySelector("summary");
    const buttons = [...select.options].map(option => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = option.text;
      button.title = option.title;
      button.onclick = () => {
        menu.open = false;
        summary.focus();
        if (option.selected) return;
        select.value = option.value;
        select.dispatchEvent(new Event("change"));
      };
      return button;
    });
    menu.lastElementChild.append(...buttons);
    const showChoice = () => {
      summary.querySelector("b").textContent = select.selectedOptions[0].text;
      buttons.forEach((button, i) => button.setAttribute("aria-pressed", String(i === select.selectedIndex)));
    };
    select.addEventListener("change", showChoice);
    showChoice();
  }
  for (const menu of volumePanel.querySelectorAll(".menu")) {
    menu.addEventListener("keydown", event => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      menu.open = true;
      const buttons = [...menu.querySelectorAll("button:enabled")];
      const current = buttons.indexOf(document.activeElement);
      const step = event.key === "ArrowDown" ? 1 : -1;
      buttons.at(current < 0 ? (step > 0 ? 0 : -1) : (current + step) % buttons.length)?.focus();
    });
  }
  const performanceLog = [];
  const performanceLogLimit = 5000;
  let performanceEventCount = 0;
  const ms = value => Math.round(value * 10) / 10;
  const scrollTrace = new WeakMap();

  function performanceEvents() {
    const start = performanceEventCount % performanceLogLimit;
    return performanceEventCount > performanceLogLimit
      ? [...performanceLog.slice(start), ...performanceLog.slice(0, start)] : performanceLog;
  }

  function performanceReport() {
    const events = performanceEvents();
    return JSON.stringify({ version: 2, droppedEvents: performanceEventCount - events.length, events }, null, 2);
  }

  function traceScrollPaint(surface, image) {
    const input = scrollTrace.get(surface);
    if (!input || !image || image === input.previous) return;
    scrollTrace.delete(surface);
    const grid = gridPanes.get(surface.id);
    recordPerformance("scroll-paint", { pane: surface.id, plane: grid?.view ?? surface.closest(".pane").dataset.plane,
      elapsedMs: ms(performance.now() - input.at), inputsCoalesced: input.count,
      comparison: comparison?.columns.length ?? 0 });
  }
  for (const surface of mprSurfaces) surface.addEventListener("cornerstoneimagerendered",
    event => traceScrollPaint(surface, event.detail.image));

  function recordPerformance(event, fields) {
    performanceLog[performanceEventCount++ % performanceLogLimit] = {
      atMs: ms(performance.now()), event, ...fields,
    };
  }

  function scrollSlices(surface, event) {
    event.preventDefault();
    surface.dispatchEvent(new WheelEvent("wheel", event));
  }

  let performanceLogInitialized = false;
  function enablePerformanceLogging() {
    performanceLogging = true;
    if (performanceLogInitialized) return;
    performanceLogInitialized = true;
    const download = byId("download-performance-log");
    download.hidden = false;
    download.onclick = () => {
      const url = URL.createObjectURL(new Blob([performanceReport()], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "pacsman-performance.json";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    };
    setInterval(() => {
      const consolePanel = byId("performance-console");
      if (!consolePanel.open || !byId("viewer-settings").open) return;
      const lines = byId("performance-console-lines");
      const text = performanceEvents().slice(-18).map(({atMs, event, ...fields}) =>
        `${atMs.toFixed(1)}  ${event}  ${JSON.stringify(fields)}`).join("\n");
      if (lines.textContent !== text) lines.textContent = text;
    }, 500);
    if (window.PerformanceObserver?.supportedEntryTypes.includes("longtask")) {
      new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          recordPerformance("long-task", { startMs: ms(entry.startTime), durationMs: ms(entry.duration) });
        }
      }).observe({ type: "longtask" });
    }
  }
  if (performanceLogging) enablePerformanceLogging();
  for (const [key, { name }] of windowPresets) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.preset = key;
    button.setAttribute("aria-pressed", "false");
    const label = document.createElement("span");
    label.textContent = name;
    button.append(label);
    if (/^[0-9]$/.test(key)) {
      const shortcut = document.createElement("kbd");
      shortcut.textContent = key;
      button.setAttribute("aria-keyshortcuts", key);
      button.append(shortcut);
    }
    presetOptions.append(button);
  }
  function setPresetMenuOpen(open) {
    presetOptions.hidden = !open;
    windowPresetMenu.setAttribute("aria-expanded", String(open));
  }
  windowPresetMenu.addEventListener("click", () => setPresetMenuOpen(presetOptions.hidden));
  presetOptions.addEventListener("click", event => {
    const choice = event.target.closest("button[data-preset]");
    if (!choice) return;
    applyWindowPreset(choice.dataset.preset);
    setPresetMenuOpen(false);
    activeSurface.focus({ preventScroll: true });
  });
  windowPresetMenu.parentElement.addEventListener("keydown", event => {
    if (event.key === "Escape" && !presetOptions.hidden) {
      event.preventDefault();
      setPresetMenuOpen(false);
      windowPresetMenu.focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setPresetMenuOpen(true);
      const choices = [...presetOptions.querySelectorAll("button")];
      const current = choices.indexOf(document.activeElement);
      const offset = event.key === "ArrowDown" ? 1 : -1;
      const next = current < 0 ? (offset > 0 ? 0 : choices.length - 1) : (current + offset + choices.length) % choices.length;
      choices[next].focus();
    }
  });
  document.addEventListener("click", event => {
    if (!presetOptions.hidden && !windowPresetMenu.parentElement.contains(event.target)) setPresetMenuOpen(false);
  });
  windowPresetMenu.parentElement.addEventListener("focusout", event => {
    if (!windowPresetMenu.parentElement.contains(event.relatedTarget)) setPresetMenuOpen(false);
  });
  const gridSurfaces = Array.from({ length: maxRows * maxColumns }, (_, i) => {
    const pane = document.createElement("section");
    const surface = document.createElement("div");
    const label = document.createElement("span");
    const measurement = document.createElement("canvas");
    const indicator = document.createElement("div");
    const loadingLabel = document.createElement("span");
    const progress = document.createElement("progress-bar");
    pane.dataset.plane = "grid" + (i + 1);
    pane.className = "pane grid-pane";
    pane.hidden = true;
    surface.id = pane.dataset.plane;
    surface.setAttribute("aria-label", "Series pane " + (i + 1));
    surface.className = "imaging-surface";
    surface.tabIndex = 0;
    label.className = "plane-label";
    label.textContent = "Drop a series here";
    measurement.className = "measurement";
    indicator.className = "grid-loading";
    indicator.hidden = true;
    loadingLabel.id = surface.id + "-loading-label";
    loadingLabel.setAttribute("role", "status");
    progress.setAttribute("aria-labelledby", loadingLabel.id);
    indicator.append(loadingLabel, progress);
    pane.append(surface, label, measurement, indicator);
    byId("drop-zone").insertBefore(pane, byId("dicom-loading"));
    return surface;
  });
  const surfaces = [...mprSurfaces, ...gridSurfaces];
  const panes = surfaces.map(surface => surface.closest(".pane"));
  const gridPanes = new Map(gridSurfaces.map(surface => [surface.id, {
    surface, group: null, items: [], index: 0, urls: new Map(), revision: 0, view: "axial", geometry: null,
  }]));
  let gridLayout = "";
  let comparison = null;
  let paneMenu = null;
  let gridVolume = null;
  let gridVolumeRequest = null;
  // The first click selects the whole number, so typing replaces it. A second click places the cursor. Enter applies.
  // After a click the wheel changes it, anywhere on its row. Until then the wheel scrolls slices there as well.
  function prepareNumberField(surface, field, input, step) {
    let entered = false;
    input.addEventListener("focus", () => {
      entered = true;
      input.select();
    });
    input.addEventListener("click", () => {
      if (entered) input.select();
      entered = false;
    });
    input.addEventListener("keydown", event => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      input.blur();
    });
    field.addEventListener("wheel", event => {
      if (document.activeElement !== input) return scrollSlices(surface, event);
      if (input.readOnly || !event.deltaY) return;
      event.preventDefault();
      if (input.value === "") return;
      const next = Number((input.valueAsNumber - Math.sign(event.deltaY) * step).toFixed(2));
      input.value = input.min === "" ? next : Math.max(input.min, next);
      input.dispatchEvent(new Event("change"));
    }, { passive: false });
  }

  const overlay = panes.map((pane, i) => {
    const surface = surfaces[i];
    const patient = document.createElement("div");
    const study = document.createElement("div");
    const count = document.createElement("div");
    patient.className = "viewport-caption viewport-patient";
    study.className = "viewport-caption viewport-study";
    count.className = "viewport-caption viewport-count";
    const plane = pane.dataset.plane;
    count.setAttribute("aria-label", plane + " slice number");
    const upperRight = document.createElement("div");
    upperRight.className = "viewport-upper-right";
    const thicknessLabel = document.createElement("label");
    thicknessLabel.hidden = true;
    const thickness = document.createElement("input");
    thickness.type = "number";
    thickness.step = "any";
    thickness.setAttribute("aria-label", plane + " thickness in millimeters");
    thicknessLabel.className = "viewport-field viewport-thickness";
    thicknessLabel.append("Thickness ", thickness, " mm");
    const slabNote = document.createElement("div");
    slabNote.className = "viewport-enhancement viewport-slab";
    const windowNote = document.createElement("div");
    windowNote.className = "viewport-enhancement viewport-slab";
    const enhancement = document.createElement("div");
    enhancement.className = "viewport-enhancement";
    enhancement.textContent = "IE 0.00";
    upperRight.append(study, enhancement, thicknessLabel, slabNote, windowNote);
    thickness.addEventListener("change", () => setThickness(surface, thickness.valueAsNumber));
    prepareNumberField(surface, thicknessLabel, thickness, .5);
    const display = document.createElement("div");
    display.className = "viewport-display";
    display.hidden = true;
    const projection = document.createElement("select");
    projection.setAttribute("aria-label", plane + " projection mode");
    projection.title = "Projection mode";
    projection.className = "viewport-field";
    for (const [value, text] of [["slice", "Average"], ["mip", "MIP"], ["minip", "MinIP"]]) {
      projection.add(new Option(text, value));
    }
    projection.addEventListener("wheel", event => scrollSlices(surface, event), { passive: false });
    projection.addEventListener("change", () => {
      const state = gridPanes.get(surface.id);
      const column = comparison?.byPane.get(state);
      if (column?.volume) {
        state.projectionMode = projection.value;
        selectSurface(surface);
        if (column.oblique) renderComparisonOblique(column);
        else if (state.view === "axial") void showGridSlice(state, state.index);
        else {
          state.cutIndex = null;
          scheduleComparisonCuts(column, 0);
        }
        return;
      }
      if (!volume) return;
      projectionMode = projection.value;
      selectSurface(surface);
      if (oblique) {
        renderOblique();
        return;
      }
      show(index);
      showReformat("coronal");
      showReformat("sagittal");
    });
    const fields = [["WL", "windowCenter", "Window level"], ["WW", "windowWidth", "Window width"]].map(([text, property, label]) => {
      const field = document.createElement("label");
      field.className = "viewport-field";
      const input = document.createElement("input");
      input.type = "number";
      input.step = "any";
      input.setAttribute("aria-label", plane + " " + label);
      if (property === "windowWidth") input.min = 1;
      prepareNumberField(surface, field, input, 5);
      // What the image really uses, once typing or turning the wheel is over.
      input.addEventListener("blur", () => updateDisplayReadout(surface));
      input.addEventListener("change", () => {
        if (input.value !== "" && Number.isFinite(input.valueAsNumber)) {
          selectSurface(surface);
          changeViewport(settings => {
            settings.voi[property] = property === "windowWidth" ? Math.max(1, input.valueAsNumber) : input.valueAsNumber;
            settings.voiLUT = undefined;
          }, surface);
        }
        updateWindowPresetLabel();
        updateDisplayReadout(surface);
      });
      field.append(text + " ", input);
      display.append(field);
      return input;
    });
    display.prepend(projection);
    pane.append(patient, upperRight, count, display);
    return { pane, plane, patient, study, count, display, projection, fields, thicknessLabel, thickness, slabNote, windowNote, enhancement };
  });
  const displayBySurface = new Map(surfaces.map((surface, i) => [surface, overlay[i]]));
  let studyMetadata = null;
  const positions = { coronal: 0, sagittal: 0 };
  const measurements = new Map();
  let selectedMeasurement;
  const calculateVolume = byId("calculate-volume");
  const volumeCount = byId("volume-count");
  const rulerMenu = byId("ruler-menu");
  const rulerOptions = byId("ruler-options");
  let calculatingVolume = false;
  let volumeRulers = [];
  let volumeStudy;

  function updateVolumeCount() {
    calculateVolume.setAttribute("aria-pressed", calculatingVolume);
    volumeCount.hidden = !calculatingVolume;
    volumeCount.textContent = volumeRulers.length + "/3";
    volumeCount.setAttribute("aria-label", volumeRulers.length + " of 3 measurements");
    updateRulerMenu();
  }

  function clearVolumeSession() {
    calculatingVolume = false;
    volumeRulers = [];
    volumeStudy = undefined;
    updateVolumeCount();
  }

  function rulerLengthCm({ start, end, spacing }) {
    return Math.hypot((end.x - start.x) * spacing[1], (end.y - start.y) * spacing[0]) / 10;
  }

  function setRulerMenuOpen(open) {
    rulerOptions.hidden = !open;
    rulerMenu.setAttribute("aria-expanded", open);
  }
  function updateRulerMenu() {
    rulerMenu.hidden = activeTool !== "measure" && !calculatingVolume;
    if (rulerMenu.hidden) setRulerMenuOpen(false);
  }
  rulerMenu.onclick = () => setRulerMenuOpen(rulerOptions.hidden);
  calculateVolume.onclick = () => {
    calculatingVolume = !calculatingVolume;
    if (calculatingVolume) {
      updateVolumeCount();
      setTool("measure");
    } else clearVolumeSession();
    setRulerMenuOpen(false);
    activeSurface.focus({ preventScroll: true });
  };
  rulerMenu.parentElement.addEventListener("keydown", event => {
    if (event.key === "Escape" && !rulerOptions.hidden) {
      event.preventDefault();
      setRulerMenuOpen(false);
      rulerMenu.focus();
    } else if (event.key === "ArrowDown" && event.target === rulerMenu) {
      event.preventDefault();
      setRulerMenuOpen(true);
      calculateVolume.focus();
    }
  });
  document.addEventListener("click", event => {
    if (!rulerOptions.hidden && !rulerMenu.contains(event.target) && !rulerOptions.contains(event.target)) setRulerMenuOpen(false);
  });
  const obliqueScrollJobs = new Map();
  let prefetchTimer;
  let prefetching = false;
  let activeSurface = viewport;
  let preferMpr = false;
  let manualSingleLayout;
  let selectedSeriesWindow;
  let volume;
  const completedVolumes = new Map();
  const mprJobs = new Map();
  let runningMprJob;
  let volumeBudget = (desktopMemory ? 256 : 768) * mib;
  let comparisonBudget = desktopMemory ? volumeBudget : 0;
  let maxRetainedVolumes = desktopMemory ? 2 : 3;
  let installedBytes = 0;
  // The first study needs this for its startup layout, before the cache budget is worked out.
  desktopMemory?.().then(hardware => { installedBytes = hardware.totalBytes; }).catch(() => {});
  let appliedMemoryBudget;
  let decodedBudget = (desktopMemory ? 64 : 128) * mib;
  let budgetRequest;
  let effectiveProfile;
  let graphicsProbe;
  let grayscaleRenderer;
  let sliceTextureBudget = 0;
  let lastProfileLog = "";
  async function refreshCacheBudget() {
    if (!desktopMemory) return;
    budgetRequest ??= (async () => {
      try {
        const hardware = await desktopMemory();
        installedBytes = hardware.totalBytes;
        graphicsProbe ??= viewerPerformance.probeGraphics();
        const previous = effectiveProfile;
        effectiveProfile = viewerPerformance.choose(hardware, graphicsProbe, preferences.performanceTier, previous, preferences.fasterMpr);
        const { tier, requested, workers, retained, ram, mpr, gpu, pressure, adapter } = effectiveProfile;
        appliedMemoryBudget = ram;
        decodedBudget = Math.max(16 * mib, Math.floor(ram / (4 * mib)) * mib);
        const borrowed = borrowedCacheBytes();
        const cacheLimit = Math.max(16 * mib, decodedBudget - borrowed);
        if (core.imageCache.getCacheInfo().maximumSizeInBytes !== cacheLimit) core.imageCache.setMaximumSizeBytes(cacheLimit);
        volumeBudget = ram - decodedBudget;
        comparisonBudget = Math.max(volumeBudget, mpr);
        // When memory is short keep only the series on screen.
        maxRetainedVolumes = effectiveProfile.spare < 0 ? 1 : retained;
        mprConcurrency = Math.min(workers, logicalCores, hardware.logicalCores);
        // Use Cornerstone's direct canvas path on low-tier desktops, as on the web.
        sliceTextureBudget = tier === "low" ? 0 : Math.floor(gpu * .35);
        grayscaleRenderer?.setBudget(sliceTextureBudget);
        // The graphics chip holds a copy of the series only while its planes are rotated. Most PCs share their RAM with it.
        const chipLimit = pressure || !graphicsProbe.available ? 0 : Math.min(768 * mib, hardware.availableBytes * .3);
        if (!mprGpu.ready || !chipLimit) mprGpu.setLimit(chipLimit);
        trimRetainedVolumes();
        if (previous && (previous.ram > ram || previous.tier !== tier)) preloadEpoch++;
        if (previous && pressure > previous.pressure && comparison) {
          const perColumn = Math.floor(comparisonBudget / comparison.columns.length);
          for (const column of comparison.columns) {
            if (column.oblique || (column.reservedBytes ?? 0) <= perColumn) continue;
            column.revision++;
            column.reservedBytes = 0;
            column.volume = null;
            column.previewVolume = null;
            column.building = false;
            column.cuts.clear();
            for (const state of column.states) state.cutIndex = null;
            void prepareComparisonVolume(column);
          }
        }
        const profileLabel = tier[0].toUpperCase() + tier.slice(1);
        byId("performance-tier-status").textContent = profileLabel + (pressure ? " · memory pressure" : "");
        byId("performance-in-use").hidden = false;
        showFasterMpr();
        byId("performance-hardware").textContent = [adapter?.name || graphicsProbe.renderer, Math.round(hardware.totalBytes / (1024 * mib)) + " GB RAM",
          hardware.logicalCores + " logical cores", adapter?.dedicatedBytes ? Math.round(adapter.dedicatedBytes / mib) + " MiB dedicated VRAM" : ""]
          .filter(Boolean).join(" · ");
        const profileKey = [tier, requested, ram, gpu, pressure].join("/");
        if (performanceLogging && profileKey !== lastProfileLog) {
          lastProfileLog = profileKey;
          recordPerformance("profile", { tier, requested, pressure, ramBudgetBytes: ram, gpuBudgetBytes: gpu,
            mprBudgetBytes: comparisonBudget, availableBytes: hardware.availableBytes,
            commitAvailableBytes: hardware.commitAvailableBytes, totalBytes: hardware.totalBytes,
            logicalCores: hardware.logicalCores, adapter, renderer: graphicsProbe.renderer });
        }
        return true;
      } catch {
        // The initial conservative limits also cover unavailable hardware data.
        return false;
      }
    })().finally(() => { budgetRequest = undefined; });
    return budgetRequest;
  }

  // A closed study otherwise stays in memory until the browser engine decides to clean up. The next study then
  // finds too little free memory, and its MPR falls back to reading slices again for every cut.
  async function reclaimMemory() {
    volumesDropped = false;
    if (!desktopMemory || typeof window.gc !== "function") return refreshCacheBudget();
    await new Promise(resolve => setTimeout(resolve, 0));
    await window.gc({ type: "major", execution: "async" });
    await refreshCacheBudget();
  }

  // Panes whose image is still behind the crosshair. Nothing may be measured on them.
  const pendingDraws = new Map();
  const drawNowLimit = 3e6; // voxel samples; larger slabs would noticeably stall input

  function setPendingDraw(surface, job) {
    if (job) pendingDraws.set(surface, job);
    else if (!pendingDraws.delete(surface)) return;
    surface.closest(".pane").classList.toggle("is-drawing", !!job);
  }

  function shownImage(surface) {
    return core.getEnabledElements().find(entry => entry.element === surface)?.image;
  }

  // The graphics chip only draws while a view moves. Its rounding is not exactly the processor's, so once
  // the view rests, every image it drew is replaced by the processor's.
  const chipDraws = new Map();
  let chipSettle;
  function settleChipDraw(surface, request) {
    chipDraws.set(surface, request);
    clearTimeout(chipSettle);
    chipSettle = setTimeout(() => {
      const waiting = [...chipDraws];
      chipDraws.clear();
      for (const [surface, request] of waiting) {
        if (shownImage(surface)?.fromChip && request.current()) drawRotated(surface, request, true);
      }
    }, 200);
  }

  // request: plan(still) builds the drawing, current() says it is still wanted, show(image) presents it.
  function drawRotated(surface, request, still = false) {
    const plan = request.plan(still);
    if (plan.cost <= drawNowLimit) {
      setPendingDraw(surface);
      for (let step = 0; step < plan.steps; step++) plan.run(step);
      const image = plan.image();
      request.show(image);
      if (image.fromChip) settleChipDraw(surface, request);
      return;
    }
    const running = pendingDraws.get(surface);
    // Let the running drawing finish so a long drag still updates; only the newest waits.
    if (running) running.next = { request, plan };
    else startDraw(surface, request, plan);
  }

  function startDraw(surface, request, plan) {
    const job = { step: 0, shown: shownImage(surface) };
    setPendingDraw(surface, job);
    drawMeasurements(surface);
    const tick = () => {
      if (pendingDraws.get(surface) !== job) return;
      if (!request.current() || shownImage(surface) !== job.shown) {
        plan.stop?.();
        finishDraw();
        return;
      }
      const until = performance.now() + 25;
      do plan.run(job.step++);
      while (job.step < plan.steps && performance.now() < until);
      if (job.step < plan.steps) {
        setTimeout(tick, 0);
        return;
      }
      finishDraw(() => request.show(plan.image()));
    };
    function finishDraw(show) {
      setPendingDraw(surface);
      show?.();
      // A newer drawing that was waiting starts now, on top of whatever is shown.
      if (job.next?.request.current()) startDraw(surface, job.next.request, job.next.plan);
      else if (shownImage(surface)) drawMeasurements(surface);
    }
    setTimeout(tick, 0);
  }

  function presentImage(surface, image, settings) {
    setPendingDraw(surface);
    if (sliceTextureBudget && !image.color) {
      if (grayscaleRenderer === undefined) {
        grayscaleRenderer = createSliceRenderer(core, (event, fields) => {
          if (performanceLogging) recordPerformance(event, fields);
        });
        grayscaleRenderer?.setBudget(sliceTextureBudget);
      }
      if (grayscaleRenderer) {
        const fallback = image.render || core.rendering.grayscaleImage;
        image = { ...image, render: (enabled, invalidated) => grayscaleRenderer.render(enabled, invalidated, fallback) };
      }
    }
    core.displayImage(surface, image, settings);
  }

  if (desktopMemory) {
    setTimeout(refreshCacheBudget, 0);
    setInterval(refreshCacheBudget, 5000);
    setInterval(() => {
      if (!performanceLogging) return;
      recordPerformance("cache", { tier: effectiveProfile?.tier, decodedBytes: core.imageCache.getCacheInfo().cacheSizeInBytes,
        decodedLimitBytes: decodedBudget, gpuTextureBytes: grayscaleRenderer?.bytes ?? 0, gpuTextureLimitBytes: sliceTextureBudget,
        volumeTextureBytes: volumeRenderJob?.textureBytes ?? 0, gpuBudgetBytes: effectiveProfile?.gpu ?? 0,
        mprBytes: (comparison?.columns.reduce((total, column) => total + (column.reservedBytes ?? 0), 0) ?? 0) +
          keptVolumeBytes() + reservedMprBytes(),
      });
    }, 3000);
  }
  let projectionMode = "slice";
  const thicknessOverrides = new Map();
  let previewVolume;
  // Full-resolution cuts read as needed when the whole series does not fit in memory.
  let mprCuts;
  let lastAxialRequest = -Infinity;
  let axialLoads = 0;
  let currentGeometry;
  let volumeLoading = false;
  let mprMessage = "";
  let crosshair = null;
  let oblique = null;
  let obliqueRevision = 0;
  let crosshairEnabled = preferences.crosshair;
  let thumbnailGeneration = 0;

  let groups = [];
  const inferredSurviews = new Set();
  let layoutHistory = [];
  let restoredPlanes;
  // Where each series was left: the image on screen and, for MPR, the other two planes.
  const seriesPlaces = new Map();
  let lastViewedItem;
  let stack = [];
  let stackItems = [];
  let index = 0;
  let generation = 0;
  let dragging;
  let activeTool = "scroll";
  let toolBeforeRuler = "scroll";
  const value = dicomValue;
  const name = (item) => {
    const person = value(item, "00100010");
    return (typeof person === "string" ? person.split("=")[0] : person?.Alphabetic || "")
      .replaceAll("^", " ").trim();
  };
  const studyUrl = (uid, cacheKey) => "/dicomweb" + (cacheKey ? "/cache/" + encodeURIComponent(cacheKey) : "") +
    "/studies/" + encodeURIComponent(uid);
  const cachedImageSources = new WeakMap();
  let localUrls = [];
  const desktopStackUrls = new Map();
  const warmedSeriesImages = new Map();
  let importing = false;
  const dropZone = byId("drop-zone");
  const importStatus = byId("import-status");
  importStatus.onclick = () => importStatus.replaceChildren();
  importStatus.onkeydown = event => {
    if (!["Enter", " ", "Escape"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    importStatus.replaceChildren();
  };
  const searchMenu = byId("pacs-menu");
  const downloadsMenu = byId("downloads-menu");

  const seriesList = byId("series-list");
  const seriesPanel = byId("series-panel");
  const seriesListView = byId("series-view-list");
  const seriesThumbnailsView = byId("series-view-thumbnails");
  const seriesDisclosure = byId("series-disclosure");
  const seriesViewPreference = "pacsman.series-sidebar-view";

  function setSeriesView(view) {
    const list = view !== "thumbnails";
    seriesPanel.dataset.seriesView = list ? "list" : "thumbnails";
    seriesListView.setAttribute("aria-pressed", String(list));
    seriesThumbnailsView.setAttribute("aria-pressed", String(!list));
  }

  try { setSeriesView(localStorage.getItem(seriesViewPreference)); } catch {}
  seriesListView.onclick = () => chooseSeriesView("list");
  seriesThumbnailsView.onclick = () => chooseSeriesView("thumbnails");
  function chooseSeriesView(view) {
    setSeriesView(view);
    try { localStorage.setItem(seriesViewPreference, view); } catch {}
  }
  seriesDisclosure.onclick = () => {
    seriesPanel.hidden = !seriesPanel.hidden;
    seriesDisclosure.setAttribute("aria-expanded", String(!seriesPanel.hidden));
    const label = seriesPanel.hidden ? "Expand series" : "Collapse series";
    seriesDisclosure.setAttribute("aria-label", label);
    seriesDisclosure.title = label;
  };
  const otherStudies = window.pacsmanDesktop?.managedDownloads && typeof createOtherStudies === "function"
    ? createOtherStudies(window.pacsmanDesktop, text => { imageStatus.textContent = text; },
      showSidebarTransfer, monitorDownloads, placeStudy) : null;
  const seriesSidebar = seriesList.parentElement;
  const compareSeries = byId("compare-series");
  const comparisonSelection = new Set();
  let seriesRangeAnchor;
  let liveComparison = false;

  function updateComparisonSelection() {
    const count = comparisonSelection.size;
    compareSeries.disabled = !liveComparison && count < 2;
    compareSeries.setAttribute("aria-pressed", String(liveComparison));
    for (const button of seriesSidebar.querySelectorAll("[data-series-group]")) {
      const picked = comparisonSelection.has(Number(button.dataset.seriesGroup));
      button.classList.toggle("is-compare-selected", picked);
      if (picked) button.setAttribute("aria-description", "Selected for comparison");
      else button.removeAttribute("aria-description");
    }
  }

  compareSeries.onclick = () => {
    liveComparison = !liveComparison;
    updateComparisonSelection();
    if (liveComparison) applyComparisonSelection();
    else showSingleSeries(Number(series.value));
  };

  function showSingleSeries(group) {
    if (!groups[group]) return;
    generation++;
    clearGrid();
    resetMpr();
    gridLayout = "";
    activeSurface = viewport;
    updateLayoutChoice();
    series.value = String(group);
    selectSeries();
  }

  function applyComparisonSelection() {
    const picked = [...comparisonSelection].sort((a, b) => a - b);
    if (picked.length < 2) {
      if (gridLayout || (picked.length && Number(series.value) !== picked[0])) {
        showSingleSeries(picked[0] ?? Number(series.value));
      }
      return;
    }
    const activeGroup = Number(series.value);
    const focused = Math.max(0, picked.indexOf(activeGroup));
    generation++;
    startComparison(picked.length, picked, focused);
  }

  // Of the added study's series, the one most like the series on screen: same kind of images, same plane, similar name.
  function similarSeries(items, study) {
    const words = group => new Set(String(value(group[0], "0008103E")).toLowerCase().split(/[^a-z0-9.]+/).filter(Boolean));
    const normal = group => {
      const axes = group[0]["00200037"]?.Value?.map(Number);
      return axes?.length === 6 ? mprCross(axes.slice(0, 3), axes.slice(3)) : null;
    };
    const [wanted, plane, thickness] = [words(items), normal(items), Number(value(items[0], "00180050"))];
    const modality = value(items[0], "00080060");
    const geometry = !!ctGeometry(items);
    const score = group => {
      const named = words(group);
      const shared = [...named].filter(word => wanted.has(word)).length;
      const other = normal(group);
      const otherThickness = Number(value(group[0], "00180050"));
      return (value(group[0], "00080060") === modality ? 1000 : 0) +
        (plane && other && Math.abs(mprDot(plane, other)) > .9 ? 50 : 0) +
        (shared ? 40 * shared / (named.size + wanted.size - shared) : 0) +
        ((group.length > 1) === (items.length > 1) ? 30 : 0) + (!!ctGeometry(group) === geometry ? 10 : 0) +
        (thickness > 0 && otherThickness > 0
          ? 20 * Math.min(thickness, otherThickness) / Math.max(thickness, otherThickness) : 0) +
        10 * Math.min(group.length, items.length) / Math.max(group.length, items.length);
    };
    return groups.map((group, number) => ({ group, number }))
      .filter(({ group }) => value(group[0], "0020000D") === study && visibleSeries(group))
      .map(({ group, number }) => ({ number, score: score(group) }))
      .sort((a, b) => b.score - a.score)[0]?.number;
  }

  // The study to open in the window that was active when it was chosen, once all of its images are here.
  let awaitedStudy;
  function placeStudy(study) {
    awaitedStudy = study && { study, window: gridPanes.get(activeSurface.id), shown: shownIn(gridPanes.get(activeSurface.id)) };
    showAwaitedStudy();
  }

  // The series that a window shows. Without a layout there is only one window.
  function shownIn(window) {
    const group = groups[gridLayout ? window?.group : Number(series.value)];
    return group && displayedSeriesKey(group[0]);
  }

  function showAwaitedStudy() {
    if (!awaitedStudy || pacsLoadingStudies.has(awaitedStudy.study)) return;
    const { study, window, shown } = awaitedStudy;
    const current = groups.find(group => displayedSeriesKey(group[0]) === shown) ??
      groups.find(group => value(group[0], "0020000D") !== study && visibleSeries(group)) ?? groups[0];
    const number = current && similarSeries(current, study);
    if (number === undefined) return;
    awaitedStudy = undefined;
    // Someone who opened another series there in the meantime keeps that one.
    if (Boolean(gridLayout) !== Boolean(window) || shownIn(window) !== shown || displayedSeriesKey(groups[number][0]) === shown) return;
    if (window) {
      selectSurface(window.surface);
      assignGridSeries(window, number, true);
      if (liveComparison && comparison) {
        comparisonSelection.clear();
        for (const { states: [{ group }] } of comparison.columns) if (groups[group]) comparisonSelection.add(group);
        updateComparisonSelection();
      }
    } else {
      if (comparisonSelection.size) stopLiveComparison();
      series.value = String(number);
      selectSeries();
    }
  }

  function stopLiveComparison() {
    liveComparison = false;
    comparisonSelection.clear();
    updateComparisonSelection();
  }

  const examSummaryToggle = byId("toggle-exam-summaries");
  const openedLocalStudies = new Map();
  const loading = new Map();
  const loadingPanes = new Set();
  // Opening an image shows no progress box, but background preloading still waits for it.
  let firstImagePending = false;
  const firstImagePanes = new Set();
  const loadingPanel = byId("dicom-loading");
  let pacsMprPlaceholder = false;
  let mprProgressAt = -Infinity;
  const mprLoadingIndicators = mprSurfaces.map(surface => {
    const indicator = document.createElement("div");
    indicator.className = "grid-loading mpr-loading";
    indicator.hidden = true;
    const label = document.createElement("span");
    label.textContent = "Preparing MPR…";
    const progress = document.createElement("progress-bar");
    progress.setAttribute("aria-label", "MPR loading progress");
    indicator.append(label, progress);
    surface.closest(".pane").append(indicator);
    return { indicator, progress, label };
  });
  function setLoading(task, text, completed, total) {
    if (task === "mpr" && loading.get(task)?.completed !== completed) mprProgressAt = performance.now();
    if (text) loading.set(task, { text, completed, total });
    else loading.delete(task);
    updateLoadingPanel();
  }

  function updateLoadingPanel() {
    const paneCount = loadingPanes.size;
    const current = loading.get("import") || loading.get("cached-study") || loading.get("mpr") ||
      (paneCount ? { text: paneCount === 1 ? "Preparing images in 1 pane…" : "Preparing images in " + paneCount + " panes…" } : null);
    const reconstruction = loading.get("mpr");
    const mprLoading = reconstruction || (pacsMprPlaceholder ? {} : null);
    for (const { indicator, progress, label } of mprLoadingIndicators) {
      indicator.hidden = !mprLoading;
      const text = pacsMprPlaceholder && !reconstruction ? "Receiving PACS images…" : "Preparing MPR…";
      if (label.textContent !== text) label.textContent = text;
      if (mprLoading?.total) {
        progress.max = mprLoading.total;
        progress.value = mprLoading.completed;
      } else progress.removeAttribute("value");
    }
    loadingPanel.hidden = !current;
    if (current) {
      const host = (!gridLayout && dropZone.querySelector(".pane-main")) || dropZone;
      if (loadingPanel.parentElement !== host) host.append(loadingPanel);
    }
    if (!current) return;
    const label = byId("loading-label");
    if (label.textContent !== current.text) label.textContent = current.text;
    const progress = byId("loading-progress");
    if (current.total) {
      progress.max = current.total;
      progress.value = current.completed;
    } else progress.removeAttribute("value");
  }
  const formatDate = (date) => /^\d{8}$/.test(date)
    ? date.slice(0, 4) + "-" + date.slice(4, 6) + "-" + date.slice(6) : date;

  const menus = Array.from(document.querySelectorAll(".menu"));
  for (const menu of menus) {
    menu.querySelector("summary").addEventListener("click", () => {
      menus.filter(other => other !== menu).forEach(other => { other.open = false; });
    });
  }
  document.addEventListener("click", event => {
    menus.filter(menu => !menu.contains(event.target)).forEach(menu => { menu.open = false; });
  });
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    const openMenu = menus.find(menu => menu.open);
    if (openMenu) {
      openMenu.open = false;
      openMenu.querySelector("summary").focus();
    }
  });
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    for (const menu of menus.filter(menu => menu.open)) {
      menu.open = false;
      menu.querySelector("summary").focus();
    }
  });

  for (const kind of ["folder", "zip"]) {
    const picker = byId("local-" + kind);
    byId("choose-" + kind).onclick = () => {
      picker.click();
      picker.closest(".menu").open = false;
    };
    picker.addEventListener("change", () => {
      const files = Array.from(picker.files);
      picker.value = "";
      if (files.length) importFiles(files);
    });
  }
  for (const button of document.querySelectorAll("[data-choose]")) {
    button.onclick = () => byId("choose-" + button.dataset.choose).click();
  }
  const isFileDrop = (transfer) => transfer && (Array.from(transfer.types || []).includes("Files") ||
    transfer.files?.length || Array.from(transfer.items || []).some((item) => item.kind === "file"));
  window.addEventListener("dragover", (event) => {
    if (!isFileDrop(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = importing ? "none" : "copy";
    dropZone.classList.toggle("drag-over", !importing);
  });
  window.addEventListener("dragleave", (event) => {
    if (!event.relatedTarget) dropZone.classList.remove("drag-over");
  });
  window.addEventListener("drop", (event) => {
    dropZone.classList.remove("drag-over");
    if (!isFileDrop(event.dataTransfer)) return;
    event.preventDefault();
    importFiles(droppedFiles(event.dataTransfer), true);
  });

  // Windows starts PACSman once for every selected file, so wait until no more arrive.
  let openedFilesTimer;
  function openFilesFromWindows() {
    clearTimeout(openedFilesTimer);
    openedFilesTimer = setTimeout(() => {
      if (importing) openFilesFromWindows();
      else takeOpenedFiles().catch(error => { importStatus.textContent = "Could not open the file. " + error.message; });
    }, 500);
  }
  async function takeOpenedFiles() {
    const opened = await window.pacsmanDesktop.takeOpenedFiles();
    if (!opened.length) return;
    const usable = opened.filter(file => file.dicom);
    const refused = opened.filter(file => !file.dicom).map(file =>
      file.name + (file.dicom === null ? " could not be read." : " is not a DICOM file.")).slice(0, 3);
    if (!usable.length) {
      importStatus.textContent = refused.join(" ");
      return;
    }
    let unreadable = 0;
    await importFiles(readOpenedFiles(usable, window.pacsmanDesktop, () => { unreadable++; }), true);
    if (unreadable) {
      refused.push(unreadable + (unreadable === 1 ? " other file" : " other files") +
        " in the folder could not be read. The study may be incomplete.");
    }
    if (refused.length) importStatus.append(" " + refused.join(" "));
  }
  window.pacsmanDesktop?.onOpenedFiles?.(openFilesFromWindows).catch(console.error);

  const seriesDateFormat = new Intl.DateTimeFormat("en-US", {
    month: "short", day: "numeric", year: "numeric", timeZone: "UTC",
  });

  const seriesTreeIconPaths = {
    folder: '<path d="M2 4.5a1 1 0 0 1 1-1h3.2l1.4 1.6H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z"/>',
    series: '<rect x="2.5" y="4.5" width="8" height="8" rx="1.2"/><path d="M4.5 2.5H13v8.5"/>',
  };
  function seriesTreeIcon(kind) {
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("viewBox", "0 0 16 16");
    icon.setAttribute("aria-hidden", "true");
    icon.setAttribute("class", "series-tree-icon series-tree-icon-" + kind);
    icon.innerHTML = seriesTreeIconPaths[kind];
    return icon;
  }
  function fillSeriesStudyHeading(heading, item) {
    heading.className = "series-study-heading";
    const isoDate = formatDate(value(item, "00080020"));
    const date = new Date(isoDate + "T00:00:00Z");
    const dateLabel = Number.isFinite(date.getTime()) && date.toISOString().startsWith(isoDate + "T")
      ? seriesDateFormat.format(date) : "Unknown date";
    const title = value(item, "00081030") || "Untitled study";
    const text = document.createElement("div");
    const name = document.createElement("strong");
    const day = document.createElement("small");
    name.textContent = title;
    day.textContent = dateLabel;
    text.append(name, day);
    heading.replaceChildren(seriesTreeIcon("folder"), text);
    heading.title = title + "\n" + dateLabel;
    heading.dataset.study = value(item, "0020000D");
    markIncompleteHeading(heading);
  }

  async function importFiles(files, fresh = false) {
    if (importing) return;
    cancelCachedOpen();
    importing = true;
    window.dispatchEvent(new CustomEvent("pacsman-opening-studies", { detail: [] }));
    if (fresh) {
      openedLocalStudies.clear();
      gridLayout = "";

      clearViewer();
      updateLayoutChoice();
    }
    importStatus.textContent = "Reading local files…";
    const total = Array.isArray(files) && files.every(file => !/\.zip$/i.test(file.name)) ? files.length : undefined;
    setLoading("import", "Reading local files…", 0, total);
    const pending = document.createElement("ul");
    pending.className = "series-import-list";
    pending.setAttribute("aria-label", "Series being imported");
    const sidebar = seriesList.parentElement;
    seriesList.before(pending);
    const loadingSeries = new Map();
    const possibleScouts = new Map();
    const pendingSeries = new Set();
    const completedThumbnails = new Map();
    let currentSeriesKey;
    const loadingPatients = new Map();
    const existingPatient = studyMetadata;
    let provisionalPatient;
    let browsingImport = false;
    let updateFrame = 0;

    function patientRows(item) {
      const key = patientIdentity(item);
      let list = loadingPatients.get(key);
      if (list) return studyRows(list, item);
      const group = document.createElement("li");
      list = document.createElement("ul");
      list.className = "series-import-list";
      if (key !== patientIdentity(existingPatient || provisionalPatient) ||
          seriesList.classList.contains("has-patient-groups")) {
        const summary = byId("patient-summary").cloneNode(true);
        summary.removeAttribute("id");
        summary.querySelectorAll("[id]").forEach(node => node.removeAttribute("id"));
        summary.hidden = false;
        fillPatientSummary(summary, item);
        group.append(summary);
      }
      group.append(list);
      pending.append(group);
      const patient = { list, studies: new Map() };
      loadingPatients.set(key, patient);
      return studyRows(patient, item);
    }

    function studyRows(patient, item) {
      const uid = value(item, "0020000D");
      const existingRows = patient.studies.get(uid);
      if (existingRows) return existingRows;
      const group = document.createElement("li");
      const heading = document.createElement("div");
      fillSeriesStudyHeading(heading, item);
      const rows = document.createElement("ul");
      rows.className = "series-import-list";
      group.append(heading, rows);
      patient.list.append(group);
      patient.studies.set(uid, rows);
      return rows;
    }

    function updateSeriesProgress(item) {
      const key = displayedSeriesKey(item);
      if (currentSeriesKey !== key) {
        const previous = loadingSeries.get(currentSeriesKey);
        if (previous && !previous.complete && (!previous.total || previous.items.length >= previous.total)) {
          completeSeries(currentSeriesKey, previous);
        }
        currentSeriesKey = key;
      }
      scheduleSeriesProgress();
      let entry = loadingSeries.get(key);
      if (!entry) {
        if (!visibleSeries([item])) return;
        if (!existingPatient && !provisionalPatient) {
          provisionalPatient = item;
          const summary = byId("patient-summary");
          fillPatientSummary(summary, item);
          summary.hidden = false;
          byId("study-empty").hidden = true;
        }
        const items = [item];
        if (isGrayscaleImage(item) && value(item, "00080060") === "CT") {
          // The first CT series may turn out to be an unlabeled single-image scout.
          if (!possibleScouts.has(key)) {
            possibleScouts.set(key, item);
            return;
          }
          items.unshift(possibleScouts.get(key));
          possibleScouts.delete(key);
        }
        const row = document.createElement("li");
        const title = document.createElement("strong");
        const count = document.createElement("span");
        const bar = document.createElement("progress-bar");
        const number = value(item, "00200011");
        title.textContent = value(item, "0008103E") || value(item, "00181030") ||
          "Series " + (number || loadingSeries.size + 1);
        bar.toggleAttribute("flat", true);
        bar.setAttribute("aria-label", "Reading " + title.textContent);
        const preview = document.createElement("canvas");
        preview.width = preview.height = 112;
        preview.className = "series-thumb";
        preview.setAttribute("aria-hidden", "true");
        const caption = document.createElement("div");
        count.textContent = "1 image read";
        caption.append(title, count, bar);
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.seriesNumber = number;
        button.disabled = true;
        button.append(preview, seriesTreeIcon("series"), caption);
        button.onclick = event => browseImportedSeries(key, event);
        row.append(button);
        row.className = "series-import-row series-row";
        patientRows(item).append(row);
        entry = { count, items, bar, preview, button, total: 0, complete: false };
        loadingSeries.set(key, entry);
        pendingSeries.add(key);
      } else {
        entry.items.push(item);
        if (entry.complete) {
          entry.complete = false;
          entry.button.disabled = true;
          entry.button.removeAttribute("title");
          entry.bar.hidden = false;
          completedThumbnails.delete(key);
          entry.preview.getContext("2d").clearRect(0, 0, entry.preview.width, entry.preview.height);
        }
      }
      const declaredTotal = Number(value(item, "00201209"));
      if (Number.isInteger(declaredTotal) && declaredTotal > 0) entry.total = Math.max(entry.total, declaredTotal);
      if (entry.items.length === entry.total) completeSeries(key, entry);
    }

    function scheduleSeriesProgress() {
      if (!updateFrame) updateFrame = requestAnimationFrame(() => {
        updateFrame = 0;
        for (const { count, items, bar, total, complete } of loadingSeries.values()) {
          count.textContent = total > items.length ? `${items.length} / ${total} images` :
            items.length + (items.length === 1 ? (complete ? " image" : " image read") :
              (complete ? " images" : " images read"));
          if (complete || total >= items.length) {
            bar.max = complete ? items.length : total;
            bar.value = items.length;
          } else {
            bar.removeAttribute("value");
          }
        }
      });
    }

    async function completeSeries(key, entry) {
      entry.complete = true;
      entry.button.disabled = false;
      entry.button.title = "Open series";
      entry.bar.hidden = true;
      const { items, preview } = entry;
      const completedCount = items.length;
      const ordered = orderSeries(items).items;
      const resource = openImage(ordered[Math.floor(ordered.length / 2)]);
      try {
        const image = await core.loadImage(resource.id);
        if (!preview.isConnected || !entry.complete || items.length !== completedCount) return;
        paintThumbnail(preview, image);
        completedThumbnails.set(key, preview);
      } catch {
        // The normal thumbnail loader can retry after import.
      } finally {
        URL.revokeObjectURL(resource.url);
      }
    }

    function browseImportedSeries(key, event) {
      const entry = loadingSeries.get(key);
      if (!entry?.complete) return;
      if (!browsingImport) {
        if (!openedLocalStudies.size) clearViewer();
        browsingImport = true;
      }
      let number = groups.findIndex(items => displayedSeriesKey(items[0]) === key);
      if (number < 0) {
        number = groups.length;
        displaySeries(entry.items, [], {
          append: Boolean(number), compare: false, preferMultiImage: true, completedThumbnails, pendingSeries,
        });
      }
      entry.button.dataset.seriesGroup = number;
      if (gridLayout || number !== Number(series.value) || event.ctrlKey || event.metaKey || event.shiftKey) pickSeries(number, event);
      markSeries(Number(series.value));
    }

    try {
      const result = await readLocalStudies(files, count => {
        setLoading("import", "Reading local files · " + count + (total ? " / " + total : ""), count, total);
      }, updateSeriesProgress, desktopMemory ? Math.min(4, effectiveProfile?.workers ?? 2) : 0);
      if (!result.studies.size) {
        importStatus.textContent = result.count
          ? "No supported images found. The viewer accepts single-frame grayscale or RGB DICOM in uncompressed or JPEG Lossless SV1 format."
          : "The browser did not provide any files. Try Choose folder or Choose ZIP.";
        return;
      }
      const count = [...result.studies.values()].reduce((sum, images) => sum + images.size, 0);
      // The count goes away by itself. What was left out stays.
      const imported = document.createElement("span");
      imported.textContent = count + " local images imported.";
      importStatus.replaceChildren(imported,
        ...(result.skipped ? [" Skipped " + result.skipped + " unsupported or duplicate files."] : []));
      setTimeout(() => imported.remove(), 2000);
      for (const [uid, images] of result.studies) {
        const combined = openedLocalStudies.get(uid) ?? new Map();
        for (const [sop, item] of images) combined.set(sop, item);
        openedLocalStudies.set(uid, combined);
      }
      const studyOrder = [...new Set([...result.studies.keys(), ...openedLocalStudies.keys()])];
      const items = studyOrder.flatMap(uid => [...openedLocalStudies.get(uid).values()]);
      const order = studyOrder.length > 1 ? studyOrder : [];
      if (browsingImport) {
        const selected = Number(series.value);
        const oldGroup = groups[selected];
        const saved = !gridLayout && stackItems.length
          ? { views: { ...restoredPlanes, axial: saveView(viewport, index, stackItems[index]) } }
          : undefined;
        displaySeries(items, order, { append: true, reconcile: true, completedThumbnails });
        if (saved && oldGroup !== groups[selected]) {
          const sop = value(saved.views.axial.item ?? {}, "00080018");
          saved.views.axial.item = groups[selected]?.find(item => value(item, "00080018") === sop);
          selectSeries(saved);
        }
      } else openLocalStudy(items, order, completedThumbnails);
      provisionalPatient = undefined;
    } catch (error) {
      importStatus.textContent = "Could not import files. " + (error.message || "The files could not be read.");
    } finally {
      cancelAnimationFrame(updateFrame);
      const sidebarScroll = sidebar.scrollTop;
      pending.remove();
      for (const row of seriesList.querySelectorAll(".series-import-duplicate")) row.classList.remove("series-import-duplicate");
      sidebar.scrollTop = sidebarScroll;
      if (provisionalPatient && !studyMetadata) {
        byId("patient-summary").hidden = true;
        byId("study-empty").hidden = false;
      }
      importing = false;
      setLoading("import");
    }
  }

  function openLocalStudy(items, studyOrder = [], completedThumbnails) {
    clearViewer();
    displaySeries(items, studyOrder, { compare: false, preferMultiImage: true, completedThumbnails });
  }

  async function json(url, options) {
    const response = await (window.pacsmanDesktop?.request || fetch)(url, options);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "The gateway returned an error.");
    return data;
  }

  if (window.pacsmanDesktop) {
    downloadsMenu.onclick = () => openDesktopPanel(window.pacsmanDesktop.showDownloads);
  } else {
    searchMenu.hidden = true;
    downloadsMenu.hidden = true;
    searchMenu.closest(".study-menus").classList.add("local-only");
  }

  async function openDesktopPanel(open) {
    try { await open(); }
    catch (error) { imageStatus.textContent = error.message; }
  }

  let cachedOpen;
  let openingSession = 0; // Changes when the viewer is closed or opens another study instead.
  function cancelCachedOpen() {
    cachedOpen?.abort();
    cachedOpen = undefined;
    setLoading("cached-study");
  }

  async function readCachedMetadata(study, cache, signal, progress) {
    const request = window.pacsmanDesktop?.request || fetch;
    const response = await request(studyUrl(study, cache) + "/metadata?viewer=stream", {signal});
    if (!response.ok) throw new Error((await response.json()).error || "Could not open the downloaded study.");
    if (!response.headers.get("Content-Type")?.includes("application/x-ndjson")) return response.json();
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let pending = "";
    try {
      for (;;) {
        const {value, done} = await reader.read();
        if (done) break;
        pending += value;
        let boundary;
        while ((boundary = pending.indexOf("\n")) >= 0) {
          const event = JSON.parse(pending.slice(0, boundary));
          pending = pending.slice(boundary + 1);
          if (event.error) throw new Error(event.error);
          if (event.items) return event.items;
          progress(event.completed, event.total);
        }
      }
      throw new Error("The study index did not finish loading.");
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  function studiesOnScreen() {
    return new Set(groups.map(items => value(items[0], "0020000D")));
  }

  // What desktop/start-page.js needs to know before a study from the RIS takes the place of the ones on screen.
  window.pacsmanViewer = Object.freeze({
    accessions: () => groups.map(items => String(value(items[0], "00080050") ?? "").trim()),
    hasMeasurements: () => measurements.size > 0 || volumeRulers.length > 0,
    // Opens a study in place of the ones on screen, for desktop/browser-tab.js.
    open: entry => otherStudies.open(entry),
  });

  // Whether the person went on with something else after they asked for these studies. They then stay off the screen.
  async function movedOn(request) {
    return Boolean(request?.requested && await window.pacsmanDesktop.movedOn?.(request.requested));
  }

  // Tells the person when studies that stayed off the screen have arrived.
  async function announceStudies(entries, name) {
    try {
      for (const { study, cache } of entries) {
        // Reading it from the end leaves out the images.
        let state;
        while (!(state = await json(studyUrl(study, cache) + "/progress?offset=999999999")).finished) {
          await new Promise(resolve => setTimeout(resolve, 1000));
        }
        if (state.error) return;
      }
      window.dispatchEvent(new CustomEvent("pacsman-study-ready", { detail: { entries, name } }));
    } catch (error) { console.warn(error); }
  }

  async function displayCachedStudies(entries, append, signal, request) {
    const loaded = [];
    const imageItems = [];
    const existing = append ? studiesOnScreen() : new Set();
    const seen = new Set(existing);
    const requests = [];
    for (const { study, cache } of entries) {
      if (seen.has(study)) continue;
      seen.add(study);
      requests.push({ study, cache });
    }
    for (let offset = 0; offset < requests.length; offset += 3) {
      const batch = await Promise.all(requests.slice(offset, offset + 3).map(async ({ study, cache }) => ({
        study, cache, instances: await readCachedMetadata(study, cache, signal, (completed, total) => {
          if (requests.length === 1 && !signal.aborted) setLoading("cached-study", "Indexing downloaded images…", completed, total);
        }),
      })));
      if (signal.aborted) return 0;
      for (const { study, cache, instances } of batch) {
        if (!instances.some(isDisplayImage)) continue;
        for (const item of instances) cachedImageSources.set(item, cache);
        imageItems.push(...instances);
        loaded.push(study);
      }
    }
    if (loaded.length) {
      if (!append && await movedOn(request)) {
        window.dispatchEvent(new CustomEvent("pacsman-study-ready", { detail: { entries, name: request.name } }));
        return loaded.length;
      }
      if (signal.aborted) return 0;
      if (!append) {
        gridLayout = "";

        openedLocalStudies.clear();
        clearViewer();
        updateLayoutChoice();
      }
      // Studies already on screen stay above the new ones, also while one of them is still arriving.
      const order = append ? [...studiesOnScreen(), ...loaded] : loaded;
      if (append) pacsTransfer?.order.push(...loaded);
      displaySeries(imageItems, order, { append: append && groups.length > 0, compare: false });
      showAwaitedStudy();
    }
    return loaded.length;
  }

  let pacsTransfer;
  const pacsLoadingStudies = new Set();
  // When each series last received an image, so its bar can stop once images stop arriving.
  const seriesArrivals = new Map();
  // Image count of each series according to the PACS, when it tells.
  const seriesTotals = new Map();

  // Images of each series that are listed but still on their way from the cache PC.
  const seriesAwaited = new Map();

  function seriesListed(items) {
    const total = seriesTotals.get(value(items[0], "0020000E"));
    return total > 0 && items.length >= total;
  }

  function seriesReceived(items) {
    return seriesListed(items) && !seriesAwaited.get(value(items[0], "0020000E"));
  }

  function updateSeriesProgress(checked) {
    for (const bar of seriesList.querySelectorAll(".pacs-series-progress")) {
      const awaited = seriesAwaited.get(bar.dataset.uid) ?? 0;
      if (bar.dataset.expected) {
        bar.value = bar.dataset.listed - awaited;
        if (bar.value >= bar.max) bar.remove();
      }
      const arrived = Math.max(seriesArrivals.get(bar.dataset.series) ?? -Infinity,
        seriesArrivals.get(bar.dataset.uid) ?? -Infinity);
      bar.hidden = checked - arrived >= 1000;
    }
  }

  // Studies whose transfer failed after some images arrived. The gateway keeps those images.
  const incompleteStudies = new Map();

  function markIncompleteHeading(heading) {
    heading.querySelector(".series-incomplete")?.remove();
    if (!incompleteStudies.has(heading.dataset.study)) return;
    const tag = document.createElement("small");
    tag.className = "series-incomplete";
    tag.textContent = "Incomplete";
    heading.append(tag);
  }

  function showIncompleteStudies() {
    const banner = byId("incomplete-studies");
    banner.replaceChildren(...[...incompleteStudies].map(([study, details]) => {
      const row = document.createElement("div");
      const text = document.createElement("div");
      const title = document.createElement("strong");
      const reason = document.createElement("p");
      const retry = document.createElement("button");
      row.className = "incomplete-study";
      const item = groups.find(items => value(items[0], "0020000D") === study)?.[0];
      const label = incompleteStudies.size > 1 && item
        ? [formatDate(value(item, "00080020")), value(item, "00081030")].filter(Boolean).join(" ") : "";
      const amount = details.images
        ? `${details.images} newer ${details.images === 1 ? "image is" : "images are"} on the PACS` : details.total > details.received
        ? `${details.received} of ${details.total} images received` : "some images may be missing";
      title.textContent = "Incomplete study" + (label ? " (" + label + ")" : "") + ": " + amount;
      reason.textContent = details.retrying ? "Retrying the transfer…" : details.error;
      retry.type = "button";
      retry.textContent = "Retry";
      // A second transfer would stop this window from following the first one.
      retry.disabled = [...incompleteStudies.values()].some(other => other.retrying);
      retry.onclick = () => retryIncompleteStudy(study);
      text.append(title, reason);
      row.append(text, retry);
      return row;
    }));
    banner.hidden = !incompleteStudies.size;
    seriesList.querySelectorAll(".series-study-heading").forEach(markIncompleteHeading);
  }

  async function retryIncompleteStudy(study) {
    const details = incompleteStudies.get(study);
    const item = groups.find(items => value(items[0], "0020000D") === study)?.[0];
    if (!details || !item) return;
    if (pacsTransfer) {
      imageStatus.textContent = "Wait for the current transfer to finish, then retry.";
      return;
    }
    details.retrying = true;
    showIncompleteStudies();
    if (details.images) {
      await updateSavedStudy({ study, ...details });
      return;
    }
    try {
      const response = await window.pacsmanDesktop.request("/api/retrieve", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ server: details.server, temporary: true, progressive: true, viewer: window.pacsmanDesktop.viewer,
          studies: [{ study, patient: String(value(item, "00100020") || "") }] }),
      });
      if (!response.ok) throw new Error((await response.json()).error || "The PACS transfer could not be retried.");
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let pending = "";
      let following;
      let failure;
      for (;;) {
        const { value: chunk, done } = await reader.read();
        if (done) break;
        const lines = (pending + chunk).split("\n");
        pending = lines.pop();
        for (const line of lines.filter(Boolean)) {
          const event = JSON.parse(line);
          if (event.error) failure = event.error;
          if (event.preview && !following && !pacsTransfer && incompleteStudies.get(study) === details) {
            following = browsePacsTransfer(event.preview, true, true);
            following.catch(() => {}); // Reported below, once the transfer has ended.
          }
        }
      }
      await following;
      if (incompleteStudies.get(study) === details) {
        throw new Error(failure || "The retry did not finish. Try again.");
      }
    } catch (error) {
      if (incompleteStudies.get(study) !== details) return;
      details.error = error.message;
      details.retrying = false;
      showIncompleteStudies();
    }
  }

  // Adds images to the studies on screen. The slice and view stay as they are.
  function addToStudiesOnScreen(additions, order, settled) {
    const selected = series.value === "" ? -1 : Number(series.value);
    const active = groups[selected];
    const saved = !gridLayout && stackItems.length
      ? { views: { axial: saveView(viewport, index, stackItems[index]) } } : undefined;
    const all = groups.flat();
    for (const item of all) additions.delete(value(item, "00080018"));
    const thumbnails = new Map([...seriesList.querySelectorAll("button[data-series-group] canvas[data-ready]")].map(canvas => {
      const group = groups[Number(canvas.closest("button").dataset.seriesGroup)];
      return [displayedSeriesKey(group[0]), canvas];
    }));
    const paneSnapshots = gridLayout && !comparison ? [...gridPanes.values()]
      .filter(state => state.group != null && state.view === "axial")
      .map(state => ({ state, group: groups[state.group],
        saved: { views: { axial: saveView(state.surface, state.index, state.items[state.index]) } } })) : [];
    displaySeries([...all, ...additions.values()], order,
      { append: true, reconcile: true, completedThumbnails: thumbnails });
    for (const { state, group, saved } of paneSnapshots) {
      if (groups[state.group] !== group) assignGridSeries(state, state.group, true, saved, true);
    }
    const stackChanged = saved && active !== groups[selected];
    if (stackChanged && !extendReceivingStack(groups[selected])) {
      const oldJob = mprJobs.get(active);
      mprJobs.delete(active);
      oldJob?.resume?.();
      completedVolumes.delete(active);
      selectSeries(saved, true);
    } else if (settled) {
      prepareMpr();
    }
  }

  // Saved studies open at once. The PACS is asked afterwards, and the images it received since then are added.
  async function updateSavedStudies(entries) {
    let newer;
    try {
      newer = await json("/api/downloads/newer", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ entries: entries.map(({ study, cache }) => ({ study, cache })) }) });
    } catch (error) {
      console.warn(error); // The saved copy stays as it is.
      return;
    }
    for (const details of newer) await updateSavedStudy(details);
  }

  let updateNotice;
  function showUpdateNotice(text) {
    updateNotice?.remove();
    updateNotice = undefined;
    if (!text) return;
    updateNotice = document.createElement("span");
    updateNotice.textContent = text;
    importStatus.replaceChildren(updateNotice);
  }

  async function updateSavedStudy({ study, server, images }) {
    const session = openingSession;
    // Another study can have replaced this one by the time the PACS answers.
    const current = () => session === openingSession && studiesOnScreen().has(study);
    if (!current()) return;
    const amount = count => count + (count === 1 ? " new image" : " new images");
    const shown = incompleteStudies.get(study);
    showUpdateNotice(`Getting ${amount(images)} from the PACS…`);
    try {
      const item = groups.find(items => value(items[0], "0020000D") === study)[0];
      const response = await window.pacsmanDesktop.request("/api/retrieve", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ server, temporary: true, viewer: window.pacsmanDesktop.viewer, studies: [{ study, patient: String(value(item, "00100020") || "") }] }),
      });
      if (!response.ok) throw new Error((await response.json()).error || "The PACS transfer could not be started.");
      const events = (await response.text()).split("\n").filter(Boolean).map(line => JSON.parse(line));
      const failure = events.findLast(event => event.error || event.warning);
      const cache = events.findLast(event => event.cache)?.cache;
      if (failure || !cache) throw new Error(failure?.error || failure?.warning || "The PACS transfer did not finish.");
      if (!current()) return;
      const instances = await readCachedMetadata(study, cache, undefined, () => {});
      // Adding images rebuilds the series list, so wait for a pause in scrolling, up to 3 seconds.
      for (const held = performance.now(); performance.now() - lastSliceRequest < 400 && performance.now() - held < 3000;) {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      if (!current()) return;
      await window.pacsmanDesktop.openCachedStudies([{ study, cache }], "update");
      if (!current()) return;
      const known = new Set(groups.flat().map(item => value(item, "00080018")));
      const arrived = instances.filter(item => !known.has(value(item, "00080018")));
      const additions = new Map();
      noteUnshownImages(arrived);
      for (const item of arrived.filter(isDisplayImage)) {
        cachedImageSources.set(item, cache);
        additions.set(value(item, "00080018"), item);
      }
      incompleteStudies.delete(study);
      if (additions.size) addToStudiesOnScreen(additions, [...studiesOnScreen()], true);
      showUpdateNotice(additions.size ? `${amount(additions.size)} added from the PACS.` : "");
    } catch (error) {
      if (!current()) return;
      showUpdateNotice("");
      incompleteStudies.set(study, { error: error.message, server, images });
    }
    if (shown || incompleteStudies.has(study)) showIncompleteStudies();
  }

  async function browsePacsTransfer(entries, append, retry = false, request) {
    if (append && pacsTransfer) {
      // Another study is still arriving. Follow both, or the first one would stay incomplete.
      const known = new Set([...studiesOnScreen(), ...pacsTransfer.states.map(state => state.study)]);
      for (const entry of entries) {
        if (known.has(entry.study)) continue;
        pacsTransfer.order.push(entry.study);
        pacsTransfer.states.push({ ...entry, offset: 0, finished: false });
        pacsLoadingStudies.add(entry.study);
      }
      return;
    }
    const interrupted = append ? undefined : pacsTransfer;
    const transfer = { states: [],
      order: [...new Set([...(append ? studiesOnScreen() : []), ...entries.map(entry => entry.study)])] };
    pacsTransfer = transfer;
    pacsLoadingStudies.clear();
    seriesArrivals.clear();
    seriesTotals.clear();
    seriesAwaited.clear();
    // A retry adds the missing images to the study already on screen.
    const existing = append && !retry ? studiesOnScreen() : new Set();
    const { order, states } = transfer;
    states.push(...entries.filter(({ study }) => !existing.has(study))
      .map(entry => ({ ...entry, offset: 0, finished: false })));
    for (const { study } of states) pacsLoadingStudies.add(study);
    let displayed = append && groups.length > 0;
    let transferError;
    if (!states.length) {
      pacsTransfer = undefined;
      return;
    }
    try {
      while (pacsTransfer === transfer && states.some(state => !state.finished)) {
        const pending = states.filter(state => !state.finished);
        const snapshots = await Promise.all(pending.map(async state => {
          const items = [];
          let data;
          // Catch up in one go. Each round below may wait for a pause in scrolling, and MPR starts after the last.
          do {
            data = await json(studyUrl(state.study, state.cache) + "/progress?offset=" + (state.offset + items.length));
            items.push(...data.items);
          } while (data.items.length >= 128 && !data.finished && pacsTransfer === transfer);
          return { state, ...data, items };
        }));
        if (pacsTransfer !== transfer) return;
        const checked = performance.now();
        const additions = new Map();
        let settled = false;
        const outcomes = [];
        for (const { state, items, finished, error, partial, received, total, server, series: totals, awaited = {} } of snapshots) {
          for (const [uid, count] of Object.entries(totals ?? {})) seriesTotals.set(uid, count);
          for (const uid of new Set([...(state.awaited ?? []), ...Object.keys(awaited)])) {
            const count = finished ? 0 : awaited[uid] ?? 0;
            if (seriesAwaited.get(uid) !== count) seriesArrivals.set(uid, checked);
            seriesAwaited.set(uid, count);
          }
          state.awaited = Object.keys(awaited);
          state.offset += items.length;
          state.finished = finished;
          if (finished) {
            settled = true;
            pacsLoadingStudies.delete(state.study);
          }
          if (finished) outcomes.push({ study: state.study, error, partial, received, total, server });
          noteUnshownImages(items);
          for (const item of items.filter(isDisplayImage)) {
            cachedImageSources.set(item, state.cache);
            additions.set(value(item, "00080018"), item);
            seriesArrivals.set(displayedSeriesKey(item), checked);
          }
        }
        const arrived = additions.size;
        updateSeriesProgress(checked);
        displayed ||= append && groups.length > 0;
        // A study that is not listed yet appears at once.
        const listed = studiesOnScreen();
        const unlisted = [...additions.values()].some(item => !listed.has(value(item, "0020000D")));
        // Adding images rebuilds the series list, so wait for a pause in scrolling, up to 3 seconds.
        // Once everything has arrived MPR can start, so don't wait then.
        const followed = states.length;
        for (const held = performance.now(); displayed && !unlisted && additions.size &&
             states.length === followed && states.some(state => !state.finished) && performance.now() - lastSliceRequest < 400 && performance.now() - held < 3000;) {
          await new Promise(resolve => setTimeout(resolve, 100));
          if (pacsTransfer !== transfer) return;
        }
        if (additions.size && !displayed && await movedOn(request)) {
          if (pacsTransfer !== transfer) return;
          pacsTransfer = undefined;
          void announceStudies(entries, request.name);
          // The study that stays on screen can have stopped halfway. Following it again says so and offers to retry.
          const left = interrupted?.states.filter(state => !state.finished) ?? [];
          if (left.length) await browsePacsTransfer(left.map(({ study, cache }) => ({ study, cache })), true, true);
          return;
        }
        if (pacsTransfer !== transfer) return;
        if (additions.size && !displayed) {
          gridLayout = "";

          openedLocalStudies.clear();
          clearViewer(transfer);
          updateLayoutChoice();
          displaySeries([...additions.values()], order, { compare: false });
          displayed = true;
        } else if (additions.size && series.value === "" && !gridLayout && !stackItems.length) {
          // A scout often arrives first, on its own. It is hidden, so nothing could be opened then.
          const items = new Map([...additions, ...groups.flat().map(item => [value(item, "00080018"), item])]);
          displaySeries([...items.values()], order, { compare: false });
        } else if (displayed && (additions.size || settled)) {
          addToStudiesOnScreen(additions, order, settled);
        }
        // The series on screen can be complete while others are still arriving.
        if (!settled && pacsMprPlaceholder && !receivingMprSeries()) prepareMpr();
        for (const { study, error, partial, received, total, server } of outcomes) {
          const previous = incompleteStudies.get(study);
          if (!error) incompleteStudies.delete(study);
          else if ((partial || previous) && groups.some(items => value(items[0], "0020000D") === study)) {
            incompleteStudies.set(study, { error, server, received: Math.max(received, previous?.received ?? 0),
              total: total ?? previous?.total });
          } else transferError = error;
        }
        if (outcomes.length) {
          showIncompleteStudies();
          showAwaitedStudy();
        }
        imageStatus.textContent = transferError || "";
        updateSeriesProgress(checked);
        // Until something is on screen, look for the first images more often. Also do so while MPR waits for the end of
        // its series, but not after new images: those rebuild the series list, which takes time.
        const pause = !displayed ? 100 : pacsMprPlaceholder && !arrived ? 200 : 1000;
        if (pacsLoadingStudies.size) await new Promise(resolve => setTimeout(resolve, pause));
      }
      if (!displayed && !transferError) imageStatus.textContent = "No supported images in the selected studies.";
    } finally {
      if (pacsTransfer === transfer) {
        pacsTransfer = undefined;
        pacsLoadingStudies.clear();
        if (pacsMprPlaceholder && !volumeLoading) {
          setPacsMprPlaceholder(false);
          if (!volume && !mprCuts) setMprLayout(false);
        }
        for (const bar of seriesList.querySelectorAll(".pacs-series-progress")) bar.remove();
      }
    }
  }

  const sidebarTransfers = byId("sidebar-transfers");
  const sidebarTransferRows = [byId("sidebar-transfer")];
  sidebarTransfers.onclick = event => {
    if (event.target.closest(".sidebar-transfer")) openDesktopPanel(window.pacsmanDesktop.showDownloads);
  };
  let sidebarTransferTimer;
  function showSidebarTransfers(transfers) {
    clearTimeout(sidebarTransferTimer);
    while (sidebarTransferRows.length < transfers.length) {
      const row = sidebarTransferRows[0].cloneNode(true);
      row.removeAttribute("id");
      for (const field of row.querySelectorAll("[id]")) field.removeAttribute("id");
      sidebarTransferRows.push(row);
      sidebarTransfers.append(row);
    }
    sidebarTransferRows.forEach((row, index) => {
      const transfer = transfers[index];
      row.hidden = !transfer;
      if (!transfer) return;
      const { message, detail, completed, total, finished, patient = "", state = "" } = transfer;
      const knownTotal = total > 0 && total >= (completed ?? 0);
      const count = completed == null || finished ? "" : knownTotal ? `${completed}/${total}` : `${completed} received`;
      for (const [field, value] of Object.entries({ message, detail, patient, state, count })) {
        const element = row.querySelector(`.sidebar-transfer-${field}`);
        if (element.textContent !== (value ?? "")) element.textContent = value ?? "";
        if (field === "message" || field === "detail" || field === "patient") element.title = value ?? "";
      }
      const bar = row.querySelector("progress-bar");
      bar.hidden = Boolean(finished);
      if (knownTotal && completed != null) {
        bar.max = total;
        bar.value = completed;
      } else bar.removeAttribute("value");
    });
    sidebarTransfers.hidden = false;
    if (transfers.every(transfer => transfer.finished)) {
      sidebarTransferTimer = setTimeout(() => { sidebarTransfers.hidden = true; }, 3500);
    }
  }
  function showSidebarTransfer(transfer) {
    showSidebarTransfers([transfer]);
  }
  let monitoringDownloads = false;
  async function monitorDownloads() {
    if (monitoringDownloads) return;
    monitoringDownloads = true;
    try {
      while (true) {
        const jobs = await json("/api/download-jobs");
        const active = jobs.filter(job => ["queued", "running", "pausing", "paused", "canceling"].includes(job.state));
        const running = active.filter(job => job.state === "running");
        const current = running[0] ?? active[0];
        if (!current) {
          const last = jobs.at(-1);
          showSidebarTransfer({
            message: last?.state === "failed" ? "PACS download failed" : "PACS download queue is idle",
            detail: last?.error ?? last?.name ?? "", finished: true,
          });
          break;
        }
        showSidebarTransfers((running.length ? running.slice(0, 4) : [current]).map(job => ({
          message: job.name,
          patient: [job.patient_name, job.patient_id].filter(Boolean).join(" "),
          state: job.state === "running" ? (job.retrying ? "Retrying" : job.activity || "Downloading") : job.state,
          detail: job.date,
          completed: job.completed, total: job.total, finished: false,
        })));
        await new Promise(resolve => setTimeout(resolve, 750));
      }
    } catch (error) {
      showSidebarTransfer({message: "Download status unavailable", detail: error.message, finished: true});
    } finally { monitoringDownloads = false; }
  }
  window.pacsmanDesktop?.onTransferProgress?.(progress => {
    if (progress.managed) void monitorDownloads();
    else if (!monitoringDownloads) showSidebarTransfer(progress);
  })?.catch(console.error);

  function showRisStatus(text) {
    byId("ris-status-text").textContent = text;
    byId("ris-status").hidden = !text;
  }
  byId("close-ris-status").onclick = () => showRisStatus("");
  window.pacsmanDesktop?.onRisStatus?.(showRisStatus)?.catch(console.error);

  window.pacsmanDesktop?.onCachedStudies(async (entries, append, progressive, request) => {
    window.dispatchEvent(new CustomEvent("pacsman-opening-studies", { detail: entries.map(entry => entry.study) }));
    const session = append ? openingSession : ++openingSession;
    if (!append) {
      showUpdateNotice("");
      // What was still on its way to this window is not wanted anymore.
      window.pacsmanDesktop.stopOpening?.(entries.map(entry => entry.study)).catch(console.error);
    }
    if (append) {
      // Let a study that is being indexed get on screen first. Closing the viewer cancels both.
      while (cachedOpen) await cachedOpen.settled;
      if (session !== openingSession) return;
    } else {
      cancelCachedOpen();
      // This study replaces what is on screen, so nothing may be added to that anymore.
      otherStudies?.show("", []);
    }
    try {
      if (progressive) await browsePacsTransfer(entries, append, false, request);
      else await openCached(entries, append, request);
    } catch (error) {
      imageStatus.textContent = error.message;
    }
    // If nothing could be opened, the previous study is still on screen.
    if (!append && session === openingSession && studyMetadata) showPatientDetails(studyMetadata);
    if (session === openingSession) void updateSavedStudies(entries);
  });

  async function openCached(entries, append, request) {
    const controller = new AbortController();
    cachedOpen = controller;
    let settle;
    controller.settled = new Promise(resolve => { settle = resolve; });
    setLoading("cached-study", entries.length === 1 ? "Opening downloaded study…" : `Opening ${entries.length} downloaded studies…`);
    try {
      // Adding a study leaves the ones that are still arriving alone.
      if (!append) {
        pacsTransfer = undefined;
        pacsLoadingStudies.clear();
      }
      if (!await displayCachedStudies(entries, append, controller.signal, request) && !append && !controller.signal.aborted) {
        imageStatus.textContent = "No supported images in the selected studies.";
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      if (cachedOpen === controller) cancelCachedOpen();
      settle();
    }
  }

  byId("close-study").onclick = () => {
    if (importing) return;
    openingSession++;
    cancelCachedOpen();
    openedLocalStudies.clear();
    gridLayout = "";

    clearViewer();
    activeSurface = viewport;
    importStatus.textContent = "";
    imageStatus.textContent = "";
    updateLayoutChoice();
    window.pacsmanDesktop?.stopOpening?.().catch(console.error);
    window.pacsmanDesktop?.closeCachedStudies?.().catch(error => {
      importStatus.textContent = error.message;
    });
  };

  function clearViewer(activeTransfer) {
    seriesRangeAnchor = undefined;
    awaitedStudy = undefined;
    manualSingleLayout = undefined;
    preferMpr = false;
    if (pacsTransfer !== activeTransfer || !activeTransfer) {
      pacsTransfer = undefined;
      pacsLoadingStudies.clear();
    }
    incompleteStudies.clear();
    showIncompleteStudies();
    clearMprCache();
    for (const surface of surfaces) setEnhancement(surface, 0);
    measurements.clear();
    clearVolumeSession();
    selectedMeasurement = undefined;
    thumbnailGeneration++;
    studyMetadata = null;
    document.title = defaultTitle;
    otherStudies?.show("", []);
    byId("study-empty").hidden = false;
    byId("patient-summary").hidden = true;
    byId("patient-name").textContent = "";
    byId("patient-id").hidden = true;
    byId("patient-id").querySelector(".copy-id > span").textContent = "";
    byId("patient-details").replaceChildren();
    generation++;
    keptSlices = undefined;
    clearGrid();
    resetMpr();
    localUrls.forEach((url) => URL.revokeObjectURL(url));
    localUrls = [];
    for (const url of desktopStackUrls.values()) URL.revokeObjectURL(url);
    desktopStackUrls.clear();
    if (desktopMemory) core.imageCache.purgeCache();
    clearWarmedSeries();
    stack = [];
    stackItems = [];
    groups = [];
    layoutHistory = [];
    seriesPlaces.clear();
    lastViewedItem = undefined;
    stopLiveComparison();
    inferredSurviews.clear();
    index = 0;
    series.replaceChildren();
    seriesList.replaceChildren();
    series.disabled = true;
    core.disable(viewport);
    core.enable(viewport);
    viewport.classList.remove("has-image");
    updateControls(false);
    void reclaimMemory();
  }

  function ctGeometry(items) {
    return items.every(item => value(item, "00080060") === "CT") ? axialGeometry(items) : null;
  }

  function isExamSummary(items) {
    const item = items[0];
    return ["0008103E", "00181030"].some(tag => /\bexam\s+summary\b/i.test(value(item, tag)));
  }

  function isAlwaysHiddenSeries(items) {
    if (inferredSurviews.has(items)) return true;
    const item = items[0];
    return (item["00080008"]?.Value ?? []).some(type => /^(?:localizer|scout)$/i.test(type)) ||
      [value(item, "0008103E"), value(item, "00181030")].some(text =>
        /^(?:(?:surview|survey|scout|topogram|localizer|locator)(?:$|[ _-])|(?:tracker(?:[ _-]+graph)?|dose[ _-]+info)$)/i
          .test(String(text).trim()));
  }

  function visibleSeries(items) {
    return !isAlwaysHiddenSeries(items) && (examSummaryToggle.getAttribute("aria-pressed") === "true" || !isExamSummary(items));
  }

  examSummaryToggle.addEventListener("click", () => {
    const show = examSummaryToggle.getAttribute("aria-pressed") !== "true";
    examSummaryToggle.setAttribute("aria-pressed", String(show));
    for (const row of seriesList.querySelectorAll("[data-exam-summary]")) row.hidden = !show;
    for (const group of comparisonSelection) {
      if (!visibleSeries(groups[group])) comparisonSelection.delete(group);
    }
    updateComparisonSelection();
  });

  function displayedSeriesKey(item) {
    const seriesKey = isGrayscaleImage(item) ? value(item, "0020000E") : value(item, "00080018");
    return value(item, "0020000D") + "/" + seriesKey;
  }

  // Keyed by instance UID and counted only for studies still on screen.
  const unshownImages = new Map();
  function noteUnshownImages(instances) {
    for (const item of instances) {
      if (value(item, "00280010") && !isDisplayImage(item)) {
        unshownImages.set(value(item, "00080018") || item, value(item, "0020000D"));
      }
    }
  }

  function displaySeries(instances, studyOrder = [], { compare = true, preferMultiImage = false, append = false, reconcile = false, completedThumbnails, pendingSeries } = {}) {
    const previousSelection = series.value;
    noteUnshownImages(instances);
    const bySeries = new Map();
    for (const item of instances.filter(isDisplayImage)) {
      const key = displayedSeriesKey(item);
      if (!bySeries.has(key)) bySeries.set(key, []);
      bySeries.get(key).push(item);
    }
    const rank = item => studyOrder.indexOf(value(item, "0020000D"));
    if (!append) layoutHistory = [];
    const compareSeriesOrder = (a, b) => rank(a[0]) - rank(b[0]) ||
      Number(value(a[0], "00200011")) - Number(value(b[0], "00200011")) ||
      Number(value(a[0], "00200013")) - Number(value(b[0], "00200013"));
    const newGroups = [...bySeries.values()].sort(compareSeriesOrder);
    if (reconcile) {
      const remaining = new Map(newGroups.map(items => [displayedSeriesKey(items[0]), items]));
      groups = groups.map(items => {
        const key = displayedSeriesKey(items[0]);
        const updated = remaining.get(key);
        remaining.delete(key);
        return updated && (updated.length !== items.length || updated.some((item, i) => item !== items[i]))
          ? updated : items;
      }).concat([...remaining.values()]);
    } else groups = append ? groups.concat(newGroups) : newGroups;
    inferredSurviews.clear();
    const studyGroups = new Map();
    for (const items of groups) {
      const study = value(items[0], "0020000D");
      const entries = studyGroups.get(study) ?? [];
      entries.push(items);
      studyGroups.set(study, entries);
    }
    for (const entries of studyGroups.values()) {
      const [first, ...rest] = entries.sort(compareSeriesOrder);
      if (first.length === 1 && value(first[0], "00080060") === "CT" &&
          rest.some(items => items.length > 1 && value(items[0], "00080060") === "CT" &&
            value(items[0], "0020000E") !== value(first[0], "0020000E")) &&
          !rest.some(items => value(items[0], "0020000E") === value(first[0], "0020000E"))) {
        inferredSurviews.add(first);
      }
    }
    if (!groups.length) {
      imageStatus.textContent = "This study has no supported single-frame images.";
      return;
    }
    series.replaceChildren();
    seriesList.replaceChildren();
    const previews = [];
    const patients = new Map();
    const rowsInOrder = groups.map((items, number) => ({ items, number }))
      .sort((a, b) => compareSeriesOrder(a.items, b.items));
    rowsInOrder.forEach(({ items, number }) => {
      const item = items[0];
      const uid = value(item, "0020000D");
      const patientKey = patientIdentity(item);
      if (!patients.has(patientKey)) patients.set(patientKey, { item, studies: new Map() });
      const { studies } = patients.get(patientKey);
      if (!studies.has(uid)) studies.set(uid, { item, rows: [] });
      const option = document.createElement("option");
      option.value = String(number);
      option.textContent = value(items[0], "0008103E") || value(items[0], "00181030") || "Series " + (number + 1);
      series.append(option);
      const row = document.createElement("li");
      row.classList.add("series-row");
      if (pendingSeries?.has(displayedSeriesKey(item))) row.classList.add("series-import-duplicate");
      if (isAlwaysHiddenSeries(items)) row.hidden = true;
      else if (isExamSummary(items)) {
        row.dataset.examSummary = "";
        row.hidden = !visibleSeries(items);
      }
      const button = document.createElement("button");
      const detail = document.createElement("span");
      button.type = "button";
      button.draggable = true;
      button.dataset.seriesGroup = number;
      button.addEventListener("dragstart", event => {
        event.dataTransfer.setData(seriesDragType, String(number));
        event.dataTransfer.effectAllowed = "copy";
      });
      button.addEventListener("dragend", () => {
        for (const pane of panes) pane.classList.remove("is-drop-target");
      });
      const caption = document.createElement("div");
      const title = document.createElement("strong");
      const thumb = document.createElement("canvas");
      thumb.width = thumb.height = 112;
      thumb.className = "series-thumb";
      thumb.setAttribute("aria-hidden", "true");
      title.textContent = option.textContent;
      const numberLabel = value(items[0], "00200011");
      button.dataset.seriesNumber = numberLabel;
      detail.textContent = [value(items[0], "00080060"), numberLabel === "" ? "" : "S" + numberLabel,
        items.length + (items.length === 1 ? " image" : " images")].filter(Boolean).join(" · ");
      caption.append(title, detail);
      button.title = [title.textContent, detail.textContent].filter(Boolean).join(" · ");
      const expected = Number(value(item, "00201209")) || seriesTotals.get(value(item, "0020000E"));
      if (pacsLoadingStudies.has(uid) && !(expected > 0 && items.length >= expected && !seriesAwaited.get(value(item, "0020000E")))) {
        const bar = document.createElement("progress-bar");
        bar.className = "pacs-series-progress";
        bar.toggleAttribute("flat", true);
        bar.dataset.series = displayedSeriesKey(item);
        bar.dataset.uid = value(item, "0020000E");
        bar.dataset.listed = items.length;
        bar.setAttribute("aria-label", "Receiving " + title.textContent);
        if (expected > 0) {
          bar.dataset.expected = expected;
          bar.max = expected;
          bar.value = items.length - (seriesAwaited.get(bar.dataset.uid) ?? 0);
        }
        caption.append(bar);
      }
      button.append(thumb, seriesTreeIcon("series"), caption);
      if (!isAlwaysHiddenSeries(items)) {
        const completed = completedThumbnails?.get(displayedSeriesKey(item));
        if (completed) {
          thumb.getContext("2d").drawImage(completed, 0, 0);
          thumb.dataset.ready = "";
        }
        if (!pacsLoadingStudies.has(uid)) previews.push({ canvas: thumb, items, group: number, completed });
      }
      button.onclick = event => pickSeries(number, event);
      row.append(button);
      studies.get(uid).rows.push(row);
    });
    const groupedPatients = patients.size > 1;
    seriesList.classList.toggle("has-patient-groups", groupedPatients);
    showPatientDetails((append && studyMetadata) || instances.find(isGrayscaleImage) || instances[0]);
    for (const patient of patients.values()) {
      if (groupedPatients) {
        const row = document.createElement("li");
        row.className = "series-patient-heading";
        const summary = byId("patient-summary").cloneNode(true);
        summary.removeAttribute("id");
        summary.querySelectorAll("[id]").forEach(node => node.removeAttribute("id"));
        fillPatientSummary(summary, patient.item);
        summary.hidden = false;
        row.append(summary);
        seriesList.append(row);
      }
      for (const { item, rows } of patient.studies.values()) {
        const heading = document.createElement("li");
        fillSeriesStudyHeading(heading, item);
        const unshown = [...unshownImages.values()].filter(study => study === heading.dataset.study).length;
        if (unshown) {
          heading.title += "\n" + unshown + (unshown === 1 ? " image" : " images") +
            " not shown (multiframe or unsupported format)";
        }
        seriesList.append(heading);
        const shown = rows.filter(row => !row.hidden);
        shown.forEach((row, index) => row.classList.toggle("is-last", index === shown.length - 1));
        seriesList.append(...rows);
      }
    }
    series.disabled = false;
    if (append) {
      series.value = previousSelection;
      markSeries(previousSelection === "" ? null : Number(previousSelection));
      updateComparisonSelection();
      loadThumbnails(previews, ++thumbnailGeneration);
      return;
    }
    stopLiveComparison();
    const first = groups.findIndex(visibleSeries);
    const best = usesMprByDefault(groups[first]) ? groups.findIndex(items =>
      visibleSeries(items) && (first < 0 || rank(items[0]) === rank(groups[first][0])) && ctGeometry(items)) : -1;
    const firstStack = preferMultiImage ? groups.findIndex(items => items.length > 1 && visibleSeries(items)) : -1;
    series.value = String(preferMultiImage ? (firstStack >= 0 ? firstStack : first) : (best >= 0 ? best : first));
    let firstImage;
    if (studyOrder.length && compare) {
      const picked = studyOrder.map(uid => {
        const candidates = groups.map((items, i) =>
          value(items[0], "0020000D") === uid && visibleSeries(items) ? i : -1).filter(i => i >= 0);
        return candidates.find(i => ctGeometry(groups[i])) ?? candidates[0];
      });
      if (picked.length <= 4 && picked.some(group => group !== undefined && ctGeometry(groups[group]))) {
        startComparison(picked.length, picked);
      } else {
        const columns = Math.min(maxColumns, Math.ceil(Math.sqrt(picked.length)));
        gridLayout = Math.ceil(picked.length / columns) + "x" + columns;
        preferMpr = false;
        updateLayoutChoice();
        showGridLayout();
        picked.forEach((group, i) => assignGridSeries(gridPanes.get(gridSurfaces[i].id), group, true));
        selectSurface(gridSurfaces[0]);
      }
    } else if (gridLayout.startsWith("compare")) {
      startComparison(Number(gridLayout.slice("compare".length)));
    } else if (gridLayout) {
      showGridLayout();
    } else if (first >= 0) {
      firstImage = selectSeries();
    } else {
      imageStatus.textContent = "Exam Summary series are hidden. Use the View menu to show them.";
    }
    loadThumbnails(previews, ++thumbnailGeneration, gridLayout ? -1 : Number(series.value), firstImage);
  }

  function selectSeriesRange(number, event) {
    const shown = [...seriesList.querySelectorAll("button[data-series-group]")]
      .filter(button => !button.closest("[hidden]"))
      .map(button => Number(button.dataset.seriesGroup));
    const target = shown.indexOf(number);
    let anchor = shown.findIndex(group => displayedSeriesKey(groups[group][0]) === seriesRangeAnchor);
    if (anchor < 0) anchor = series.value === "" ? target : shown.indexOf(Number(series.value));
    if (anchor < 0) anchor = target;
    if (anchor < 0) return;

    seriesRangeAnchor = displayedSeriesKey(groups[shown[anchor]][0]);
    if (!event.ctrlKey && !event.metaKey) comparisonSelection.clear();
    const step = anchor <= target ? 1 : -1;
    for (let i = anchor; i !== target + step; i += step) {
      if (comparisonSelection.size >= gridSurfaces.length) break;
      comparisonSelection.add(shown[i]);
    }
    updateComparisonSelection();
    if (liveComparison) applyComparisonSelection();
  }

  function pickSeries(number, event) {
    if (event.shiftKey) {
      selectSeriesRange(number, event);
      return;
    }
    seriesRangeAnchor = displayedSeriesKey(groups[number][0]);
    if (event.ctrlKey || event.metaKey) {
      const activeGroup = Number(series.value);
      if (!liveComparison && !comparisonSelection.size && number !== activeGroup &&
          series.value !== "" && visibleSeries(groups[activeGroup])) {
        comparisonSelection.add(activeGroup);
      }
      if (comparisonSelection.has(number)) comparisonSelection.delete(number);
      else if (comparisonSelection.size < gridSurfaces.length) comparisonSelection.add(number);
      updateComparisonSelection();
      if (liveComparison) applyComparisonSelection();
      return;
    }
    if (comparison) {
      const included = comparison.columns.find(column => column.states[0].group === number);
      if (included) {
        selectSurface(included.states[0].surface);
        return;
      }
      stopLiveComparison();
      showSingleSeries(number);
      return;
    }
    if (liveComparison || comparisonSelection.size) stopLiveComparison();
    series.value = String(number);
    selectSeries();
  }

  function patientIdentity(item) {
    const identity = [value(item, "00100020"), name(item), value(item, "00100030"), value(item, "00100040")]
      .map(part => String(part).trim().toUpperCase());
    if (!identity[0] && !identity[1]) identity.push(value(item, "0020000D"));
    return JSON.stringify(identity);
  }

  const defaultTitle = document.title;
  function showPatientDetails(item) {
    studyMetadata = item;
    document.title = [name(item), value(item, "00081030") || "Untitled study", "PACSman"]
      .map(part => String(part || "").trim()).filter(Boolean).join(" - ");
    const study = value(item, "0020000D");
    otherStudies?.show(String(value(item, "00100020") || ""),
      [study, ...groups.map(items => value(items[0], "0020000D"))],
      [value(item, "00080060"), ...groups.filter(items => value(items[0], "0020000D") === study)
        .map(items => value(items[0], "00080060"))]);
    byId("study-empty").hidden = true;
    const summary = byId("patient-summary");
    summary.hidden = seriesList.classList.contains("has-patient-groups");
    if (!summary.hidden) fillPatientSummary(summary, item);
  }

  // Each open patient has a summary of its own, so one listener on the sidebar serves them all.
  async function copyPatientId(event) {
    const target = event.target.closest(".copy-id");
    if (!target || (event.type === "keydown" && event.key !== "Enter" && event.key !== " ")) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    clearTimeout(target.copiedTimer);
    try {
      await navigator.clipboard.writeText(target.dataset.copy);
    } catch {
      imageStatus.textContent = "Could not copy the Patient ID.";
      return;
    }
    target.classList.add("is-copied");
    target.title = "Copied";
    target.copiedTimer = setTimeout(() => {
      target.classList.remove("is-copied");
      target.title = "Copy Patient ID";
    }, 1400);
  }
  const studySidebar = byId("patient-summary").parentElement;
  studySidebar.addEventListener("click", copyPatientId);
  studySidebar.addEventListener("keydown", copyPatientId);

  function fillPatientSummary(summary, item) {
    const details = [
      ["Birth date", formatDate(value(item, "00100030"))],
      ["Sex", value(item, "00100040")],
      ["Study date", formatDate(value(item, "00080020"))],
      ["Accession", value(item, "00080050")],
      ["Modality", value(item, "00080060")],
      ["Study", value(item, "00081030")],
    ];
    summary.querySelector("h2").textContent = name(item) || "Patient name unavailable";
    const patientId = summary.querySelector(".patient-id");
    const id = String(value(item, "00100020") || "").trim();
    const copy = patientId.querySelector(".copy-id");
    copy.classList.remove("is-copied");
    copy.dataset.copy = copy.firstElementChild.textContent = id;
    patientId.hidden = !id;
    const list = summary.querySelector("dl");
    list.replaceChildren();
    for (const [label, text] of details) {
      if (!text) continue;
      const row = document.createElement("div");
      const term = document.createElement("dt");
      const description = document.createElement("dd");
      term.textContent = label;
      description.textContent = text;
      row.append(term, description);
      list.append(row);
    }
  }

  const sourceImageRanksCache = new WeakMap();

  function sourceImageRanks(items) {
    if (sourceImageRanksCache.has(items)) return sourceImageRanksCache.get(items);
    const instances = items.map(item => {
      const raw = String(value(item, "00200013")).trim();
      return /^[+-]?\d+$/.test(raw) ? Number(raw) : NaN;
    });
    let ranks;
    if (instances.length && instances.every(Number.isSafeInteger) && new Set(instances).size === instances.length) {
      const sorted = instances.map((instance, index) => ({ instance, index }))
        .sort((a, b) => a.instance - b.instance);
      ranks = [];
      sorted.forEach(({ index }, rank) => { ranks[index] = rank + 1; });
    }
    sourceImageRanksCache.set(items, ranks);
    return ranks;
  }

  function sourceSliceLabel(items, position) {
    const item = items[position];
    const study = value(item, "0020000D");
    const seriesNumber = value(item, "00200011");
    const instance = value(item, "00200013");
    const reference = seriesNumber === "" ? [] : ["S" + seriesNumber];
    if (pacsLoadingStudies.has(study) && !seriesListed(items)) {
      if (instance !== "") reference.push("Instance " + instance);
      reference.push(items.length - (seriesAwaited.get(value(item, "0020000E")) ?? 0) + " received");
    } else {
      const rank = sourceImageRanks(items)?.[position];
      reference.push((rank ? "Slice " + rank : "Stack slice " + (position + 1)) + " / " + items.length);
      if (instance !== "" && Number(instance) !== rank) reference.push("Instance " + instance);
    }
    return reference.join(" · ");
  }

  function initialStackIndex(items, center = false) {
    const first = items[0] ?? {};
    const study = value(first, "0020000D");
    if (isJoinedSeries(items)) return 0;
    if (value(first, "00080060") === "CT" && isCranialSeries(first) && axialPositionOrder(items)) {
      return items.length - 1;
    }
    if (pacsLoadingStudies.has(study)) return 0;
    return center || value(first, "00080060") === "MR" ? Math.floor(items.length / 2) : 0;
  }

  function rememberPlace(item) {
    const key = displayedSeriesKey(item);
    seriesPlaces.set(key, { ...seriesPlaces.get(key), sop: value(item, "00080018") });
    lastViewedItem = item;
  }

  function rememberedIndex(items) {
    const place = seriesPlaces.get(displayedSeriesKey(items[0]));
    return place ? items.findIndex(item => value(item, "00080018") === place.sop) : -1;
  }

  // A series opens where it was left. The first time, it opens at the level of the image it replaces.
  function openingIndex(items, fallback, from = lastViewedItem) {
    const left = rememberedIndex(items);
    if (left >= 0) return left;
    return (isJoinedSeries(items) ? undefined : matchingSliceIndex(items, from)) ?? fallback;
  }

  // Browsers round the amount to a power of two. Those that report nothing count as having enough.
  function hasLittleMemory() {
    return (installedBytes || (navigator.deviceMemory ?? 8) * 1024 * mib) < 5 * 1024 * mib;
  }

  // Only CT has MPR. Building its volume costs hundreds of MB, so on PCs with 4 GB of memory
  // the automatic layout waits until MPR is chosen.
  function usesMprByDefault(items) {
    if (value(items?.[0] ?? {}, "00080060") !== "CT") return false;
    return preferences.layout === "mpr" || (preferences.layout === "auto" && !hasLittleMemory());
  }

  function extendReceivingStack(group) {
    if (volume || volumeLoading || previewVolume || mprCuts) return false;
    const { items, geometry } = orderSeries(group);
    const position = items.indexOf(stackItems[index]);
    if (position < 0) return false;
    const imageIds = new Map(stackItems.map((item, i) => [item, stack[i]]));
    stack.length = 0;
    for (const item of items) stack.push(imageIds.get(item) ?? openImage(item).id);
    index = position;
    stackItems = items;
    currentGeometry = geometry;
    if (crosshair) crosshair.z = index;
    updateControls(!!core.getImage(activeSurface));
    if (desktopMemory) queueAdjacentPrefetch();
    return true;
  }

  function selectSeries(saved, refreshingTransfer = false) {
    if (series.value === "" || !groups[Number(series.value)]) return;
    if (gridLayout) {
      const state = gridPanes.get(activeSurface.id) ?? gridPanes.get("grid1");
      assignGridSeries(state, Number(series.value));
      return;
    }
    const keepLoadingPanes = refreshingTransfer && pacsMprPlaceholder;
    const groupItems = groups[Number(series.value)];
    selectedSeriesWindow = seriesDicomWindow(groupItems);
    preferMpr = manualSingleLayout ?? usesMprByDefault(groupItems);
    updateLayoutChoice();
    const retained = preferMpr ? completedVolumes.get(groupItems)?.volume : null;
    const { items, geometry } = retained
      ? { items: retained.geometry.items, geometry: retained.geometry }
      : orderSeries(groupItems);
    resetMprState();
    seriesLayoutPending = true;
    if (value(studyMetadata ?? {}, "0020000D") !== value(items[0], "0020000D")) showPatientDetails(items[0]);
    currentGeometry = geometry;
    markSeries(Number(series.value));
    localUrls.forEach((url) => URL.revokeObjectURL(url));
    localUrls = [];
    stackItems = items;
    if (keptSlices && keptSlices.key !== displayedSeriesKey(items[0])) keptSlices = undefined;
    if (pacsLoadingStudies.has(value(items[0], "0020000D")) && !saved) {
      stackScrollDirection = isCranialSeries(items[0]) ? -1 : 1;
    }
    stack = items.map(item => {
      if (desktopMemory) return desktopImageId(item);
      const warmed = warmedSeriesImages.get(item);
      if (warmed) return warmed.id;
      const resource = openImage(item);
      if (resource.url) localUrls.push(resource.url);
      return resource.id;
    });
    restoredPlanes = saved?.views ?? seriesPlaces.get(displayedSeriesKey(items[0]))?.planes;
    const firstImage = show(savedIndex(restoredPlanes?.axial, items, items.length,
      openingIndex(items, initialStackIndex(items, preferMpr && currentGeometry))), false, restoredPlanes?.axial);
    const selection = generation;
    void firstImage.then(async displayed => {
      if (selection !== generation) return;
      if (displayed) {
        if (preferMpr) prepareMpr(keepLoadingPanes);
      } else {
        await recoverOriginalStack();
      }
    });
    return firstImage;
  }

  async function recoverOriginalStack() {
    const requested = index;
    for (const position of [requested - 1, requested + 1, requested - 2, requested + 2]) {
      if (position < 0 || position >= stack.length) continue;
      const pending = show(position, false);
      const ticket = generation;
      const displayed = await pending;
      if (ticket !== generation) return;
      if (displayed) {
        const instance = value(stackItems[position], "00200013");
        imageStatus.textContent = instance ? `Could not decode the requested image. Showing DICOM instance ${instance}.`
          : "Could not decode the requested image. Showing a nearby image.";
        return;
      }
    }
    imageStatus.textContent = "Could not decode the opening slice or its neighbors. Scroll to another slice or select another series.";
  }

  function markSeries(group) {
    seriesSidebar.querySelectorAll("[data-series-group]").forEach(button => {
      button.setAttribute("aria-pressed", Number(button.dataset.seriesGroup) === group);
    });
  }

  function setGridLoading(state, message, completed, total) {
    const indicator = state.surface.closest(".pane").querySelector(".grid-loading");
    const wasLoading = loadingPanes.has(state);
    if (message) loadingPanes.add(state);
    else loadingPanes.delete(state);
    if (wasLoading !== Boolean(message)) updateLoadingPanel();
    if (!message) {
      firstImagePanes.delete(state);
      indicator.hidden = true;
      return;
    }
    const label = indicator.querySelector("span");
    if (label.textContent !== message) label.textContent = message;
    const progress = indicator.querySelector("progress-bar");
    if (total) {
      progress.max = total;
      progress.value = completed;
    } else progress.removeAttribute("value");
    indicator.hidden = false;
  }

  function clearGrid() {
    setExpandedPane(null);
    closeGridViewMenu();
    comparison?.columns.forEach(column => {
      column.revision++;
      clearTimeout(column.timer);
      cancelAnimationFrame(column.renderFrame);
    });
    comparison = null;
    autoAlign.disabled = true;
    stopAutoAlignment();
    syncScroll.disabled = true;
    syncScroll.setAttribute("aria-pressed", "false");
    gridVolume = gridVolumeRequest = null;
    delete dropZone.dataset.layout;
    dropZone.classList.remove("has-comparison-reformats");
    for (const state of gridPanes.values()) {
      state.revision++;
      cancelAnimationFrame(state.wheelFrame);
      state.wheelFrame = null;
      state.pendingAxial = null;
      state.displayedAxial = null;
      state.axialWarmup = null;
      state.restoredView = undefined;
      setGridLoading(state);
      for (const url of state.urls.values()) URL.revokeObjectURL(url);
      state.urls.clear();
      state.group = null;
      state.view = "axial";
      state.geometry = null;
      state.items = [];
      state.index = 0;
      if (core.getEnabledElements().some(entry => entry.element === state.surface)) core.disable(state.surface);
      state.surface.classList.remove("has-image");
      const pane = state.surface.closest(".pane");
      pane.hidden = true;
      pane.classList.remove("is-selected");
      pane.classList.remove("compare-axial");
      pane.style.removeProperty("grid-area");
      pane.querySelector(".plane-label").textContent = "Drop a series here";
    }
  }

  function startComparison(count, picked = [], focused = 0, snapshots = []) {
    if (performanceLogging) recordPerformance("compare-start", { panes: count });
    const retained = new Map();
    if (count >= 3 && comparison?.columns.length >= 3) {
      for (const { states: [state], volume, cuts, reservedBytes } of comparison.columns) {
        if (!picked.includes(state.group)) {
          for (const url of state.urls.values()) {
            const id = "wadouri:" + url;
            if (core.imageCache.getImageLoadObject(id)) core.imageCache.removeImageLoadObject(id);
          }
          continue;
        }
        retained.set(state.group, { volume, cuts: new Map(cuts), reservedBytes: volume ? reservedBytes : 0,
          view: state.view, index: state.displayedAxial ?? state.index, urls: state.urls });
        state.urls = new Map();
      }
    }
    clearMprCache();
    clearGrid();
    resetMpr();
    if (count >= 3) {
      clearWarmedSeries();
      if (!retained.size) core.imageCache.purgeCache();
    }
    preferMpr = false;
    gridLayout = "compare" + count;
    updateLayoutChoice();
    dropZone.dataset.layout = gridLayout;
    const gridColumns = Math.max(Math.ceil(count / maxRows), Math.ceil(Math.sqrt(count)));
    dropZone.style.setProperty("--grid-columns", gridColumns);
    dropZone.style.setProperty("--grid-rows", Math.ceil(count / gridColumns));
    const byPane = new Map();
    const columns = Array.from({ length: count }, (_, i) => {
      const geometry = groups[picked[i]] ? ctGeometry(groups[picked[i]]) : null;
      const ids = count === 2 ? [i, 2 + i * 2, 3 + i * 2] : [i];
      const states = ids.map((id, index) => {
        const state = gridPanes.get(gridSurfaces[id].id);
        state.view = ["axial", "coronal", "sagittal"][index];
        state.geometry = geometry;
        const pane = state.surface.closest(".pane");
        pane.hidden = index !== 0;
        pane.classList.toggle("compare-axial", index === 0);
        pane.querySelector(".plane-label").textContent = "Drop a series here";
        core.enable(state.surface);
        return state;
      });
      const column = { states, revision: 0, timer: null, cuts: new Map(),
        reservedBytes: retained.get(picked[i])?.reservedBytes ?? 0 };
      states.forEach(state => byPane.set(state, column));
      return column;
    });
    comparison = { columns, byPane };
    columns.forEach((column, i) => {
      if (picked[i] !== undefined) assignComparisonSeries(column, picked[i], retained.get(picked[i]), snapshots[i]);
    });
    selectSurface(columns[focused].states[0].surface);
    reportTools();
  }

  function comparisonStartIndex(state) {
    const center = Math.floor(gridLength(state) / 2);
    if (state.view !== "axial" || !state.items[center] || !missingCtRescale(state.items[center])) return center;
    for (const neighbor of [center - 1, center + 1]) {
      if (state.items[neighbor] && !missingCtRescale(state.items[neighbor])) return neighbor;
    }
    return center;
  }

  function assignComparisonSeries(column, group, retained, saved, keepImage = false) {
    if (!groups[group]) return;
    column.revision++;
    clearTimeout(column.timer);
    cancelAnimationFrame(column.renderFrame);
    column.volume = retained?.volume ?? null;
    column.reservedBytes = retained?.reservedBytes ?? 0;
    column.previewVolume = null;
    column.cuts = retained?.cuts ?? new Map();
    column.oblique = null;
    column.building = false;
    const geometry = ctGeometry(groups[group]);
    const items = geometry?.items || orderSeries(groups[group]).items;
    column.axialWindow = seriesDicomWindow(items);
    column.frame = value(items[0], "00200052");
    // The rows of the layout depend on this, and the canvases below take the size their panes have now.
    column.states.forEach(state => { state.geometry = geometry; });
    dropZone.classList.toggle("has-comparison-reformats", comparison.columns.some(entry =>
      entry.states.length > 1 && entry.states[0].geometry));
    const [previous] = column.states;
    const from = (previous.view === "axial" && previous.items[previous.index]) || lastViewedItem;
    for (const state of column.states) {
      state.revision++;
      cancelAnimationFrame(state.wheelFrame);
      state.wheelFrame = null;
      state.pendingAxial = null;
      state.displayedAxial = null;
      state.axialWarmup = null;
      setGridLoading(state);
      state.urls.forEach(url => URL.revokeObjectURL(url));
      state.urls.clear();
      if (retained) state.urls = retained.urls;
      state.group = group;
      state.items = items;
      if (retained) state.view = retained.view;
      state.cutIndex = null;
      state.restoredView = saved?.views[state.view];
      state.index = savedIndex(saved?.views[state.view], items, gridLength(state), retained?.index ??
        (state.view === "axial" ? openingIndex(items, comparisonStartIndex(state), from) : comparisonStartIndex(state)));
      const surface = state.surface;
      surface.closest(".pane").hidden = state !== column.states[0] && !geometry;
      if (!keepImage || state !== column.states[0]) {
        core.disable(surface);
        core.enable(surface);
        surface.classList.remove("has-image");
      }
      if (state.view === "axial" || geometry) updateGridLabel(state);
      else surface.closest(".pane").querySelector(".plane-label").textContent = "";
      if (surface === activeSurface) { series.value = group; markSeries(group); }
    }
    const axial = column.states[0];
    if (axial.view === "axial") showGridSlice(axial, axial.index, false);
    if (geometry) {
      for (const state of column.states.slice(1)) {
        if (state.view === "axial") showGridSlice(state, state.index, false);
      }
    }
    if (column.volume) scheduleComparisonCuts(column, 0);
    else if (geometry && column.states.length > 1) prepareComparisonVolume(column);
    else if (geometry) scheduleComparisonCuts(column, 0);
    syncScroll.disabled = comparison.columns.filter(entry => entry.states[0].items.length > 1).length < 2;
    autoAlign.disabled = syncScroll.disabled;
    stopAutoAlignment();
    resetSyncPositions();
    reportTools();
  }

  async function prepareComparisonVolume(column) {
    if (desktopMemory && !effectiveProfile) {
      const revision = column.revision;
      await refreshCacheBudget();
      if (!comparison?.columns.includes(column) || revision !== column.revision) return;
    }
    const axial = column.states[0];
    const geometry = axial.geometry;
    const axialOnly = comparison.columns.length >= 3;
    const poolMiB = (navigator.deviceMemory ?? 4) >= 8 ? 768 : 384;
    const pool = comparisonBudget || poolMiB * mib;
    const reserved = comparison.columns.reduce((sum, entry) => sum + (entry.reservedBytes ?? 0), 0);
    const budget = axialOnly || comparisonBudget
      ? Math.max(0, Math.min(Math.floor(pool / comparison.columns.length), pool - reserved))
      : 384 * mib;
    const bits = Number(value(axial.items[0], "00280100")) || 16;
    const fullBytes = geometry.rows * geometry.cols * axial.items.length * Math.max(2, Math.ceil(bits / 8));
    if (fullBytes > budget) {
      scheduleComparisonCuts(column, 0);
      return;
    }
    const revision = column.revision;
    const current = () => comparison?.columns.includes(column) && column.revision === revision;
    const loadingPanes = axialOnly ? column.states : column.states.slice(1);
    const resources = axial.items.map(item => desktopMemory ? { id: desktopImageId(item) } : openImage(item));
    column.reservedBytes = fullBytes;
    column.building = true;
    const progress = (count, total, preview) => {
      if (axialOnly && preview) column.previewVolume = preview;
      loadingPanes.forEach(state => setGridLoading(state,
        axialOnly ? "Caching axial slices…" : "Preparing MPR…", count, total));
    };
    progress(0, resources.length);
    const load = id => {
      const cached = core.imageCache.getImageLoadObject(id);
      return cached ? { promise: cached.promise } : loadSliceImage(id);
    };
    async function waitForScroll() {
      while (current() && performance.now() - lastSliceRequest < 100) await new Promise(resolve => setTimeout(resolve, 40));
    }
    try {
      const ready = await readMprVolume(load, geometry, resources.map(resource => resource.id),
        current, progress, budget, axialOnly ? 1 : Math.max(1, Math.floor((mprConcurrency - 1) / comparison.columns.length)),
        desktopMemory ? waitForScroll : undefined);
      if (current() && ready) column.volume = ready;
    } catch {
      // Large or unsupported stacks can still use the individual-cut renderer.
    } finally {
      resources.forEach(resource => { if (resource.url) URL.revokeObjectURL(resource.url); });
      if (current()) {
        column.building = false;
        if (!column.volume) column.reservedBytes = 0;
        // The rotate dots appear once the whole series is in memory.
        else column.states.forEach(state => drawMeasurements(state.surface));
        column.previewVolume = null;
        if (axialOnly) {
          setGridLoading(axial);
          if (!column.volume && axial.view === "axial" && core.getImage(axial.surface)) {
            void warmComparisonAxial(axial, column, core.getImage(axial.surface), axial.index);
          }
        }
        scheduleComparisonCuts(column, 0);
      }
    }
  }

  function scheduleComparisonCuts(column, delay = 100) {
    if (column.building) return;
    clearTimeout(column.timer);
    cancelAnimationFrame(column.renderFrame);
    const revision = ++column.revision;
    const axial = column.states[0];
    let requested = column.states.filter(state => state.view !== "axial" &&
      state.geometry && state.cutIndex !== state.index)
      .map(state => ({ state, plane: state.view, index: state.index }));
    const current = () => comparison?.columns.includes(column) && column.revision === revision;
    const displayCut = (state, index, image) => {
      const settings = comparisonSliceViewport(state.surface, image);
      state.cutIndex = index;
      presentImage(state.surface, image, settings);
      if (!settings) core.reset(state.surface);
      restoreViewport(state.surface, state.restoredView);
      state.restoredView = undefined;
      state.surface.classList.add("has-image");
    };
    for (const state of column.states) {
      if (state.view !== "axial") setGridLoading(state);
    }
    if (!requested.length || !axial.geometry) return;
    const resident = column.volume;
    if (resident) {
      column.renderFrame = requestAnimationFrame(() => {
        if (!current()) return;
        for (const { state, plane, index } of requested) {
          const mode = state.projectionMode ?? "slice";
          const slab = comparisonSlab(state, column);
          displayCut(state, index, slab ? mprSlabImage(resident, plane, index, mode, slab) : mprImage(resident, plane, index));
        }
        refreshComparisonDisplay();
      });
      return;
    }
    const key = ({ plane, index }) => plane + ":" + index;
    requested = requested.filter(cut => {
      const cached = column.cuts.get(key(cut));
      if (!cached) return true;
      column.cuts.delete(key(cut));
      column.cuts.set(key(cut), cached);
      displayCut(cut.state, cut.index, cached);
      refreshComparisonDisplay();
      return false;
    });
    if (!requested.length) return;
    // Extract nearby cuts in the same pass through the source stack.
    const batch = new Map();
    for (const cut of requested) {
      const radius = Math.min(6, effectiveProfile?.lookahead ?? 6);
      for (let offset = -radius; offset <= radius; offset++) {
        const index = cut.index + offset;
        if (index < 0 || index >= gridLength(cut.state)) continue;
        const neighbor = { plane: cut.plane, index };
        if (!column.cuts.has(key(neighbor))) batch.set(key(neighbor), neighbor);
      }
    }
    const waiting = requested.filter(({ state }) => !core.getImage(state.surface));
    waiting.forEach(({ state }) => setGridLoading(state, "Preparing reformat…", 0, axial.items.length));
    column.timer = setTimeout(async () => {
      if (!current()) return;
      const resources = axial.items.map(openImage);
      try {
        const cuts = await readComparisonCuts(loadSliceImage, axial.geometry, resources.map(item => item.id),
          [...batch.values()], current, (done, total) => waiting.forEach(({ state }) =>
            setGridLoading(state, "Preparing reformat…", done, total)));
        if (!cuts || !current()) return;
        for (const cut of cuts) column.cuts.set(key(cut), cut.image);
        for (const cut of requested) displayCut(cut.state, cut.index, column.cuts.get(key(cut)));
        let bytes = [...column.cuts.values()].reduce((sum, image) => sum + image.sizeInBytes, 0);
        for (const [id, image] of column.cuts) {
          if (bytes <= 24 * 1024 * 1024) break;
          column.cuts.delete(id);
          bytes -= image.sizeInBytes;
        }
        refreshComparisonDisplay();
        reportTools();
      } catch (error) {
        if (current()) imageStatus.textContent = error.message || "Could not reconstruct this comparison series.";
      } finally {
        resources.forEach(resource => { if (resource.url) URL.revokeObjectURL(resource.url); });
        if (current()) requested.forEach(({ state }) => setGridLoading(state));
      }
    }, delay);
  }

  function resetSyncPositions() {
    for (const column of comparison.columns) {
      for (const state of column.states) state.syncPosition = state.index;
    }
  }

  let registrationJob;

  function stopAutoAlignment() {
    registrationJob?.worker?.terminate();
    registrationJob?.cancel?.();
    registrationJob = undefined;
    comparison?.registrations?.clear();
    if (autoAlign.getAttribute("aria-pressed") === "true") syncScroll.setAttribute("aria-pressed", "false");
    autoAlign.setAttribute("aria-pressed", "false");
    alignmentStatus.textContent = "";
  }

  function regionDescription(item) {
    return ["00180015", "00081030", "0008103E", "00181030"].map(tag => value(item, tag)).join(" ");
  }

  function isCranialSeries(item) {
    return /\b(head|brain|cranial|cranium|skull)\b/i.test(regionDescription(item));
  }

  function registrationRegions(state) {
    if (!state.geometry) return [];
    const item = state.items[0];
    if (isCranialSeries(item)) return ["head"];
    const description = regionDescription(item);
    return [
      ["chest", /\b(chest|thorax|thoracic|lung|chestabdomen|chestabdomenpelvis|cap)\b/i],
      ["abdomen", /\b(abd|abdomen|abdominal|lumbar|abdomenpelvis|chestabdomen|chestabdomenpelvis|cap)\b/i],
      ["pelvis", /\b(pelvis|pelvic|sacrum|abdomenpelvis|chestabdomenpelvis|cap)\b/i],
    ].filter(([, matches]) => matches.test(description)).map(([region]) => region);
  }

  async function boneMask(state, current, regional) {
    const geometry = state.geometry;
    const native = [geometry.spacing[1] * geometry.axes[0], geometry.spacing[0] * geometry.axes[4], geometry.dz];
    const dimensions = [geometry.cols, geometry.rows, state.items.length];
    const lower = [0, 0, 0];
    const upper = dimensions.slice();
    if (regional) {
      // Focus on central posterior bone near the level shown in each original stack.
      const centerX = (geometry.cols - 1) / 2, centerY = (geometry.rows - 1) / 2;
      const extent = [[centerX - 65 / Math.abs(native[0]), centerX + 65 / Math.abs(native[0])],
        [centerY - 25 / native[1], centerY + 100 / native[1]],
        [0, dimensions[2] - 1]];
      extent.forEach((bounds, axis) => {
        lower[axis] = Math.max(0, Math.floor(Math.min(...bounds)));
        upper[axis] = Math.min(dimensions[axis], Math.ceil(Math.max(...bounds)) + 1);
      });
    }
    const steps = native.map(distance => Math.max(1, Math.round(2.4 / Math.abs(distance))));
    const spacing = native.map((distance, i) => distance * steps[i]);
    const size = upper.map((end, i) => Math.ceil((end - lower[i]) / steps[i]));
    const origin = geometry.origin.map((coordinate, axis) => coordinate + native[axis] * lower[axis]);
    const [nx, ny, nz] = size;
    if (nx * ny * nz > 8000000) throw Error("CT is too large for browser registration.");
    const anchor = geometry.origin[2] + state.index * geometry.dz;
    const mask = new Uint8Array(nx * ny * nz);
    for (let z = 0; z < nz; z++) {
      if (!current()) return null;
      const resource = openImage(state.items[lower[2] + z * steps[2]]);
      const load = loadSliceImage(resource.id);
      try {
        const image = await load.promise;
        if (!current()) return null;
        const pixels = image.getPixelData();
        const slope = image.slope ?? 1, intercept = image.intercept ?? 0;
        for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
          const pixel = pixels[(lower[1] + y * steps[1]) * geometry.cols + lower[0] + x * steps[0]];
          mask[(z * ny + y) * nx + x] = pixel * slope + intercept >= 300;
        }
      } finally {
        load.decache?.();
        if (resource.url) URL.revokeObjectURL(resource.url);
      }
      if (z % 8 === 0) await new Promise(resolve => setTimeout(resolve, 0));
    }
    return { size, spacing, origin, mask, anchor };
  }

  async function registerFollowups(source, session, job) {
    session.vertebralAlignment = false;
    session.approximateAlignment = false;
    const sourceColumn = session.byPane.get(source);
    const fixed = sourceColumn.states[0];
    const regions = registrationRegions(fixed);
    if (!regions.length) return 0;
    const regional = !regions.includes("head");
    const patientId = value(fixed.items[0], "00100020");
    if (!patientId) return 0;
    const candidates = session.columns.filter(column => {
      const moving = column.states[0];
      return column !== sourceColumn && (!sourceColumn.frame || sourceColumn.frame !== column.frame) &&
        registrationRegions(moving).some(region => regions.includes(region)) &&
        value(moving.items[0], "00100020") === patientId &&
        name(moving.items[0]) === name(fixed.items[0]);
    });
    if (!candidates.length) return 0;
    const current = () => registrationJob === job && comparison === session;
    alignmentStatus.textContent = regional ? "Matching sagittal spine landmarks…" : "Registering follow-up head CT…";
    const fixedMask = await boneMask(fixed, current, regional);
    if (!current()) return 0;
    let registered = 0;
    session.registrationReference = sourceColumn;
    session.registrations = new Map();
    for (const column of candidates) {
      if (!current()) break;
      const moving = await boneMask(column.states[0], current, regional);
      if (!current()) break;
      const worker = new Worker(new URL("./viewer/registration-worker.js?v=align-position", document.baseURI));
      job.worker = worker;
      try {
        const transform = await new Promise((resolve, reject) => {
          job.cancel = () => resolve(null);
          worker.onmessage = ({ data }) => data.error ? reject(Error(data.error)) : resolve(data.transform);
          worker.onerror = () => reject(Error("The registration worker could not run."));
          worker.postMessage({ fixed: fixedMask, moving, regional }, [moving.mask.buffer]);
        });
        if (current() && transform) {
          session.registrations.set(column, transform);
          session.vertebralAlignment ||= !!transform.vertebral;
          session.approximateAlignment ||= !!transform.approximate;
          registered++;
        }
      } finally {
        worker.terminate();
        job.worker = job.cancel = undefined;
      }
    }
    return registered;
  }

  function mapRegistration(point, transform, inverse) {
    const { matrix, offset, fixedCenter, movingCenter } = transform;
    const from = inverse ? movingCenter : fixedCenter;
    const to = inverse ? fixedCenter : movingCenter;
    const local = point.map((coordinate, axis) => coordinate - from[axis] - (inverse ? offset[axis] : 0));
    return to.map((coordinate, axis) => coordinate + (inverse ? 0 : offset[axis]) +
      local.reduce((sum, sample, i) => sum + sample * matrix[inverse ? i * 3 + axis : axis * 3 + i], 0));
  }

  function planeCoordinate(state) {
    const { geometry, view } = state;
    if (view === "axial") return [geometry.origin[2], geometry.dz];
    if (view === "coronal") return [geometry.origin[1], geometry.spacing[0] * geometry.axes[4]];
    return [geometry.origin[0], geometry.spacing[1] * geometry.axes[0]];
  }

  function alignComparisonPane(source, target, column, crossDate = false) {
    if (column.oblique || !source.geometry || !target?.geometry || target === source || target.view !== source.view) return false;
    const [origin, spacing] = planeCoordinate(source);
    const [targetOrigin, targetSpacing] = planeCoordinate(target);
    let coordinate = origin + source.index * spacing;
    if (crossDate) {
      const sourceColumn = comparison.byPane.get(source);
      const { geometry } = source;
      const axis = source.view === "axial" ? 2 : source.view === "coronal" ? 1 : 0;
      const point = [
        geometry.origin[0] + (geometry.cols - 1) * geometry.spacing[1] * geometry.axes[0] / 2,
        geometry.origin[1] + (geometry.rows - 1) * geometry.spacing[0] * geometry.axes[4] / 2,
        geometry.origin[2] + (source.items.length - 1) * geometry.dz / 2,
      ];
      point[axis] = coordinate;
      const from = comparison.registrations?.get(sourceColumn);
      const to = comparison.registrations?.get(column);
      if ((from?.vertebral || to?.vertebral) && axis !== 2) return false;
      const reference = comparison.registrationReference;
      if ((!from && sourceColumn !== reference) || (!to && column !== reference)) return false;
      const fixed = from ? mapRegistration(point, from, true) : point;
      coordinate = (to ? mapRegistration(fixed, to, false) : fixed)[axis];
    }
    const position = Math.round((coordinate - targetOrigin) / targetSpacing);
    if (position < 0 || position >= gridLength(target)) return false;
    if (position !== target.index) {
      if (target.view === "axial") showGridSlice(target, position);
      else {
        target.index = position;
        scheduleComparisonCuts(column, 0);
      }
    }
    return true;
  }

  function alignFrom(source, allPlanes = false) {
    const sourceColumn = comparison?.byPane.get(source);
    if (!sourceColumn || !source.geometry) return 0;
    let aligned = 0;
    for (const column of comparison.columns) {
      if (column === sourceColumn) continue;
      const crossDate = !sourceColumn.frame || column.frame !== sourceColumn.frame;
      let matched = false;
      for (const state of allPlanes ? sourceColumn.states : [source]) {
        const target = column.states[sourceColumn.states.indexOf(state)];
        matched = alignComparisonPane(state, target, column, crossDate) || matched;
      }
      if (allPlanes) {
        for (const [slot, state] of sourceColumn.states.entries()) {
          const target = column.states[slot];
          if (target?.view === state.view) matchComparisonImageScale(state.surface, target.surface);
        }
      }
      if (matched) aligned++;
      column.states.forEach(state => drawMeasurements(state.surface));
    }
    return aligned;
  }

  function imageScaleSpacing(image) {
    // Cornerstone expands the larger pixel axis, so scale is based on the smaller spacing.
    const spacing = Math.min(image.rowPixelSpacing, image.columnPixelSpacing);
    return Number.isFinite(spacing) && spacing > 0 ? spacing : undefined;
  }

  function comparisonSliceViewport(surface, image) {
    const previous = core.getImage(surface);
    if (!previous) return undefined;
    const settings = core.getViewport(surface);
    const before = imageScaleSpacing(previous);
    const after = imageScaleSpacing(image);
    if (before && after) settings.scale *= after / before;
    return settings;
  }

  function matchComparisonImageScale(source, target) {
    if (!source.classList.contains("has-image") || !target.classList.contains("has-image")) return;
    const sourceSpacing = imageScaleSpacing(core.getImage(source));
    const targetSpacing = imageScaleSpacing(core.getImage(target));
    if (!sourceSpacing || !targetSpacing) return;
    const scale = core.getViewport(source).scale * targetSpacing / sourceSpacing;
    cancelAnimationFrame(zoomAnimations.get(target)?.frame);
    zoomAnimations.delete(target);
    changeViewport(settings => { settings.scale = scale; }, target);
  }

  autoAlign.onclick = async () => {
    if (!comparison) return;
    if (registrationJob || autoAlign.getAttribute("aria-pressed") === "true") {
      stopAutoAlignment();
      return;
    }
    const session = comparison;
    const source = gridPanes.get(activeSurface.id);
    if (!source || !session?.byPane.has(source)) return;
    session.columns.forEach(resetComparisonOblique);
    const job = {};
    registrationJob = job;
    const sameFrame = alignFrom(source, true);
    let registered = 0;
    let failed = false;
    try {
      registered = await registerFollowups(source, session, job);
    } catch {
      failed = true;
    }
    if (registrationJob !== job || comparison !== session) return;
    registrationJob = undefined;
    const matched = registered ? alignFrom(source, true) : sameFrame;
    if (matched) {
      autoAlign.setAttribute("aria-pressed", "true");
      syncScroll.setAttribute("aria-pressed", "true");
    }
    alignmentStatus.textContent = registered && matched
      ? (session.vertebralAlignment
        ? (session.approximateAlignment ? "Tentative sagittal match. Verify the vertebral level." : "Approximate sagittal match. Verify the vertebral level.")
        : "Rigid CT match. Verify matching anatomy across panes.")
      : sameFrame ? "Aligned by DICOM position. Unmatched series were skipped."
      : syncScroll.disabled ? "Select two scrollable series to link their slices."
      : failed ? "Align could not process these scans."
      : "No overlapping spine pattern could be measured.";
  };

  function syncComparison(source, delta) {
    if (autoAlign.getAttribute("aria-pressed") === "true") {
      alignFrom(source);
      return;
    }
    if (syncScroll.getAttribute("aria-pressed") !== "true") return;
    const sourceColumn = comparison.byPane.get(source);
    if (!sourceColumn || gridLength(source) < 2) return;
    source.syncPosition = source.index;
    for (const column of comparison.columns) {
      if (column.oblique) continue;
      const target = source.view === "axial"
        ? column.states[sourceColumn.states.indexOf(source)]
        : column.states.find(state => state.view === source.view);
      if (target?.view !== source.view) continue;
      if (!target || target === source || gridLength(target) < 2) continue;
      let travel = delta / (gridLength(source) - 1) * (gridLength(target) - 1);
      if (sourceColumn.frame && column.frame === sourceColumn.frame && source.geometry && target.geometry) {
        const axis = source.view === "axial" ? 2 : source.view === "coronal" ? 1 : 0;
        const spacing = geometry => axis === 2 ? geometry.dz : geometry.spacing[1 - axis] * geometry.axes[axis === 0 ? 0 : 4];
        travel = delta * spacing(source.geometry) / spacing(target.geometry);
      }
      target.syncPosition += travel;
      const next = Math.max(0, Math.min(gridLength(target) - 1, Math.round(target.syncPosition)));
      if (next === target.index) continue;
      if (target.view === "axial") showGridSlice(target, next);
      else {
        target.index = next;
        scheduleComparisonCuts(column);
      }
      refreshComparisonDisplay(column, target);
    }
  }

  syncScroll.addEventListener("click", () => {
    const enabled = syncScroll.getAttribute("aria-pressed") !== "true";
    stopAutoAlignment();
    if (enabled) resetSyncPositions();
    syncScroll.setAttribute("aria-pressed", String(enabled));
  });

  function stepComparison(state, delta) {
    const column = comparison.byPane.get(state);
    if (!column) return;
    if (performanceLogging) recordPerformance("scroll", { pane: state.surface.id, view: state.view,
      synced: syncScroll.getAttribute("aria-pressed") === "true" });
    if (column.oblique) {
      const spacing = Math.abs(planeCoordinate(state)[1]);
      moveComparisonOblique(column, column.oblique.views[state.view].n.map(value => value * spacing * delta), false, true);
      return;
    }
    const previous = state.index;
    const position = Math.max(0, Math.min(gridLength(state) - 1, previous + delta));
    if (position === previous) return;
    if (state.view === "axial") {
      showGridSlice(state, position);
      syncComparison(state, position - previous);
    } else {
      state.index = position;
      scheduleComparisonCuts(column);
      syncComparison(state, position - previous);
    }
    refreshComparisonDisplay(column, state);
  }

  let comparisonDisplayFrame = 0;
  const comparisonGuidesDirty = new Set();

  function refreshComparisonDisplay(column, scrolled) {
    if (column && crosshairEnabled) {
      for (const state of column.states) {
        if (state !== scrolled || state.view !== "axial") comparisonGuidesDirty.add(state);
      }
    }
    if (comparisonDisplayFrame) return;
    comparisonDisplayFrame = requestAnimationFrame(() => {
      comparisonDisplayFrame = 0;
      if (comparison) {
        updateControls(!!core.getImage(activeSurface));
        if (comparison.columns.length === 2) for (const state of comparisonGuidesDirty) {
          if (comparison.byPane.has(state) && !state.surface.closest(".pane").hidden &&
              state.surface.classList.contains("has-image")) drawMeasurements(state.surface);
        }
      }
      comparisonGuidesDirty.clear();
    });
  }

  function comparisonGuides(state, column) {
    const { axes, cols, rows } = state.geometry;
    return column.states.filter(peer => peer.view !== state.view && !peer.surface.closest(".pane").hidden).map(peer => {
      const horizontal = state.view === "axial" ? peer.view === "coronal" : peer.view === "axial";
      const flipped = peer.view === "axial" || (!horizontal && state.view !== "axial" &&
        (state.view === "coronal" ? axes[0] < 0 : axes[4] < 0));
      const last = peer.view === "axial" ? state.items.length - 1 : state.view === "coronal" ? cols - 1 : rows - 1;
      return { peer, horizontal, flipped, last, coordinate: flipped ? last - peer.index : peer.index };
    });
  }

  function comparisonCrosshairFrame(column) {
    const geometry = column.states[0].geometry;
    const index = (plane, fallback) => column.states.find(state => state.view === plane)?.index ?? fallback;
    return makeObliqueMpr(column.volume, {
      x: index("sagittal", Math.floor(geometry.cols / 2)),
      y: index("coronal", Math.floor(geometry.rows / 2)),
      z: index("axial", Math.floor(column.volume.depth / 2)),
    });
  }

  function comparisonGuideLine(frame, plane, guide) {
    if (!frame) return guide.horizontal
      ? [{ x: 0, y: guide.coordinate }, { x: 1, y: guide.coordinate }]
      : [{ x: guide.coordinate, y: 0 }, { x: guide.coordinate, y: 1 }];
    const view = frame.views[plane];
    const axis = mprCross(view.n, frame.views[guide.peer.view].n);
    return [view, { x: view.x + mprDot(axis, view.h) / view.sx,
      y: view.y + mprDot(axis, view.v) / view.sy }];
  }

  function renderComparisonOblique(column, preview = false, changedPlanes) {
    if (column.obliqueScroll) {
      if (changedPlanes) changedPlanes = new Set([...changedPlanes, ...column.obliqueScroll.planes]);
      cancelAnimationFrame(column.obliqueScroll.id);
      column.obliqueScroll = undefined;
    }
    const revision = ++obliqueRevision;
    for (const state of column.states) {
      if (state.surface.closest(".pane").hidden) continue;
      if (changedPlanes && !changedPlanes.has(state.view) && !core.getImage(state.surface)?.fromChip &&
          !pendingDraws.has(state.surface)) {
        drawMeasurements(state.surface);
        continue;
      }
      const { oblique: frame, volume: source } = column;
      const view = state.view;
      drawRotated(state.surface, {
        plan: still => mprThreads.plan(source, frame, view, revision, preview && !still,
          state.projectionMode ?? "slice", comparisonSlab(state, column)),
        current: () => column.oblique === frame && column.volume === source && state.view === view &&
          !!comparison?.columns.includes(column),
        show: image => {
          presentImage(state.surface, image, comparisonSliceViewport(state.surface, image));
          drawMeasurements(state.surface);
        },
      });
      drawMeasurements(state.surface);
    }
    updateViewportOverlays();
  }

  function resetComparisonOblique(column) {
    if (!column.oblique) return;
    column.oblique = null;
    for (const state of column.states) {
      state.cutIndex = null;
      if (state.view === "axial") showGridSlice(state, state.index);
    }
    scheduleComparisonCuts(column, 0);
  }

  function moveComparisonOblique(column, delta, preview = false, scrolling = false) {
    const frame = column.oblique;
    const { cols, rows, spacing, dz } = column.volume.geometry;
    const limits = [(cols - 1) * spacing[1], (rows - 1) * spacing[0], (column.volume.depth - 1) * dz];
    const next = frame.pivot.map((value, i) => Math.max(0, Math.min(limits[i], value + delta[i])));
    const shift = next.map((value, i) => value - frame.pivot[i]);
    if (scrolling && Math.hypot(...shift) < .001) return;
    frame.pivot = next;
    for (const view of Object.values(frame.views)) {
      view.x += mprDot(shift, view.h) / view.sx;
      view.y += mprDot(shift, view.v) / view.sy;
    }
    if (!scrolling) {
      renderComparisonOblique(column, preview, planesMovedBy(shift, frame));
      return;
    }
    if (!column.obliqueScroll) {
      const planes = new Set();
      const id = requestAnimationFrame(() => {
        column.obliqueScroll = undefined;
        if (column.oblique === frame && comparison?.columns.includes(column)) {
          renderComparisonOblique(column, false, planes);
        }
      });
      column.obliqueScroll = { id, planes };
    }
    for (const plane of planesMovedBy(shift, frame)) column.obliqueScroll.planes.add(plane);
  }

  function paneSize(surface) {
    return paneSizes.get(surface) ?? { width: surface.clientWidth, height: surface.clientHeight };
  }

  // Where short crosshair lines start and end, in screen pixels from the center.
  function shortCrosshairSpan(surface) {
    const { width, height } = paneSize(surface);
    const end = Math.min(90, Math.min(width, height) * .36);
    return { start: end * .45, end };
  }

  // Finds the short crosshair part at an offset from the center: "center", "rotate" or none.
  // As in Philips' viewers, the whole crosshair moves from the center out to most of the way along its lines,
  // and the planes rotate from a wide area around each line end, so neither needs exact aim.
  function hitShortCrosshair(surface, dx, dy, lines, canRotate, altKey) {
    const { end } = shortCrosshairSpan(surface);
    const distance = Math.hypot(dx, dy);
    const onLine = ({ direction: [x, y] }) => Math.abs(dx * y - dy * x) <= 8;
    if (canRotate && altKey && distance > 13 && distance <= end + 8 && lines.some(onLine)) return "rotate";
    if (distance <= end * .72) return "center";
    const nearEnd = ({ direction: [x, y] }) => Math.min(Math.hypot(dx - x * end, dy - y * end),
      Math.hypot(dx + x * end, dy + y * end)) <= end * .36;
    return canRotate && lines.some(nearEnd) ? "rotate" : null;
  }

  // The colors and line weight of Philips' viewers, measured on screen.
  const crosshairColors = { axial: "#ff0000", coronal: "#007e00", sagittal: "#0000ff" };

  // Moves a straight line onto whole pixels, so it keeps its full color instead of blending into the image.
  function crispLinePoint(x, y, dx, dy, width) {
    if (Math.abs(dx) > 1e-6 && Math.abs(dy) > 1e-6) return { x, y };
    return width % 2 ? { x: Math.floor(x) + .5, y: Math.floor(y) + .5 } : { x: Math.round(x), y: Math.round(y) };
  }

  function drawShortCrosshairLine(context, surface, { x, y }, [dx, dy], handles) {
    const { start, end } = shortCrosshairSpan(surface);
    context.lineWidth = 2;
    ({ x, y } = crispLinePoint(x, y, dx, dy, 2));
    for (const sign of [-1, 1]) {
      context.beginPath();
      context.moveTo(x + sign * dx * start, y + sign * dy * start);
      context.lineTo(x + sign * dx * end, y + sign * dy * end);
      context.stroke();
      if (!handles) continue;
      context.beginPath();
      context.arc(x + sign * dx * end, y + sign * dy * end, 2.5, 0, 2 * Math.PI);
      context.fill();
    }
  }

  // Where the lines of a compared view cross, in its image pixels.
  function comparisonPivot(state, column, guides = comparisonGuides(state, column)) {
    const horizontal = guides.find(guide => guide.horizontal);
    const vertical = guides.find(guide => !guide.horizontal);
    return column.oblique?.views[state.view] ??
      (horizontal && vertical ? { x: vertical.coordinate, y: horizontal.coordinate } : null);
  }

  function hitComparisonGuide(event, surface) {
    const state = gridPanes.get(surface.id);
    const column = comparison?.byPane.get(state);
    if (!crosshairEnabled || !state?.geometry || !column ||
        (!column.oblique && state.view !== "axial" && state.cutIndex !== state.index)) return;
    const pixel = imagePoint(event, surface);
    const pointer = nativeToCanvas(surface, pixel);
    const guides = comparisonGuides(state, column);
    const horizontal = guides.find(guide => guide.horizontal);
    const vertical = guides.find(guide => !guide.horizontal);
    const pivot = comparisonPivot(state, column, guides);
    const center = pivot && nativeToCanvas(surface, pivot);
    if (preferences.shortCrosshair && center) {
      const lines = guides.map(guide => {
        const [first, next] = comparisonGuideLine(column.oblique, state.view, guide).map(pos => nativeToCanvas(surface, pos));
        const size = Math.hypot(next.x - first.x, next.y - first.y) || 1;
        return { direction: [(next.x - first.x) / size, (next.y - first.y) / size] };
      });
      const hit = hitShortCrosshair(surface, pointer.x - center.x, pointer.y - center.y, lines, !!column.volume, event.altKey);
      return hit === "center" ? guides : hit || undefined;
    }
    if (center && horizontal && vertical) {
      if (Math.hypot(center.x - pointer.x, center.y - pointer.y) < 14) return [horizontal, vertical];
    }
    let nearest;
    let distance = 8;
    for (const guide of guides) {
      const [point, end] = comparisonGuideLine(column.oblique, state.view, guide)
        .map(pos => nativeToCanvas(surface, pos));
      const dx = end.x - point.x, dy = end.y - point.y;
      const offset = Math.abs((pointer.x - point.x) * dy - (pointer.y - point.y) * dx) / Math.hypot(dx, dy);
      if (offset < distance) {
        distance = offset;
        nearest = guide;
      }
    }
    if (nearest && column.volume && center &&
        (event.altKey || Math.hypot(center.x - pointer.x, center.y - pointer.y) >= 59)) return "rotate";
    return nearest && [nearest];
  }

  function dragComparisonGuide(event, gesture, final = false) {
    const { surface, handle: guides } = gesture;
    const state = gridPanes.get(surface.id);
    const column = comparison?.byPane.get(state);
    if (!column) return;
    if (guides === "rotate") {
      if (!gesture.rotation) {
        const frame = column.oblique ?? comparisonCrosshairFrame(column);
        const view = frame.views[state.view];
        gesture.rotation = {
          frame, axis: mprCross(view.h, view.v), angle: rotationAngle(gesture.startEvent, surface, view),
          views: Object.entries(frame.views).map(([plane, basis]) => [plane, { ...basis }]),
        };
        clearTimeout(column.timer);
        column.revision++;
        column.states.forEach(peer => { peer.revision++; });
      }
      const { frame, axis, angle, views } = gesture.rotation;
      const delta = rotationAngle(event, surface, frame.views[state.view]) - angle;
      if (!final && Math.abs(delta - (gesture.lastAngle ?? 0)) < .003) return;
      gesture.lastAngle = delta;
      column.oblique = frame;
      for (const [plane, basis] of views) {
        if (plane === state.view) continue;
        for (const key of ["h", "v", "n"]) frame.views[plane][key] = rotateMprVector(basis[key], axis, delta);
      }
      renderComparisonOblique(column, !final);
      return;
    }
    const pixel = gripPoint(event, gesture);
    if (column.oblique) {
      const view = column.oblique.views[state.view];
      const delta = view.h.map((value, i) => value * (pixel.x - view.x) * view.sx + view.v[i] * (pixel.y - view.y) * view.sy);
      const normal = column.oblique.views[guides[0].peer.view].n;
      moveComparisonOblique(column, guides.length === 2 ? delta : normal.map(value => value * mprDot(delta, normal)), !final);
      return;
    }
    for (const guide of guides) {
      if (!comparison?.byPane.has(guide.peer)) continue;
      const coordinate = Math.round(guide.horizontal ? pixel.y : pixel.x);
      const index = guide.flipped ? guide.last - coordinate : coordinate;
      stepComparison(guide.peer, index - guide.peer.index);
    }
  }

  function drawComparisonReference(context, surface, width, height) {
    const state = gridPanes.get(surface.id);
    const column = comparison?.byPane.get(state);
    if (!crosshairEnabled || !column || !state.geometry || !core.getImage(surface) ||
        (!column.oblique && state.view !== "axial" && state.cutIndex !== state.index)) return;
    const reach = Math.hypot(width, height);
    context.save();
    context.lineWidth = 1;
    const guides = comparisonGuides(state, column);
    const frame = column.oblique;
    const pivot = comparisonPivot(state, column, guides);
    const center = pivot && nativeToCanvas(surface, pivot);
    for (const guide of guides) {
      const [first, next] = comparisonGuideLine(frame, state.view, guide)
        .map(pos => nativeToCanvas(surface, pos));
      const scale = reach / (Math.hypot(next.x - first.x, next.y - first.y) || 1);
      const dx = (next.x - first.x) * scale, dy = (next.y - first.y) * scale;
      context.strokeStyle = context.fillStyle = crosshairColors[guide.peer.view];
      if (preferences.shortCrosshair && center) {
        drawShortCrosshairLine(context, surface, center, [dx / reach, dy / reach], column.volume);
        continue;
      }
      context.beginPath();
      const line = crispLinePoint(first.x, first.y, dx, dy, 1);
      context.moveTo(line.x - dx, line.y - dy);
      context.lineTo(line.x + dx, line.y + dy);
      context.stroke();
      if (column.volume && center) {
        for (const sign of [-1, 1]) {
          context.beginPath();
          context.arc(center.x + sign * dx * 65 / reach, center.y + sign * dy * 65 / reach, 3.2, 0, 2 * Math.PI);
          context.fill();
        }
      }
    }
    if (center && !preferences.shortCrosshair) {
      context.strokeStyle = "#f4c662";
      context.beginPath();
      context.arc(center.x, center.y, 4, 0, 2 * Math.PI);
      context.stroke();
    }
    context.restore();
  }

  function showGridLayout() {
    dropZone.dataset.layout = gridLayout;
    const [rows, columns] = gridLayout.split("x").map(Number);
    dropZone.style.setProperty("--grid-rows", rows);
    dropZone.style.setProperty("--grid-columns", columns);
    const visible = gridSurfaces.slice(0, rows * columns);
    for (const [i, surface] of gridSurfaces.entries()) {
      const pane = surface.closest(".pane");
      pane.hidden = !visible.includes(surface);
      if (pane.hidden) continue;
      if (!core.getEnabledElements().some(entry => entry.element === surface)) core.enable(surface);
    }
    selectSurface(visible.includes(activeSurface) ? activeSurface : visible[0]);
    requestAnimationFrame(() => visible.forEach(surface => {
      if (core.getEnabledElements().some(entry => entry.element === surface)) core.resize(surface);
    }));
  }

  function assignGridSeries(state, group, forceAxial = false, saved, refresh = false) {
    const column = comparison?.byPane.get(state);
    if (column) {
      assignComparisonSeries(column, group);
      return;
    }
    if (!groups[group] || (!refresh && state.group === group && (!forceAxial || state.view === "axial"))) return;
    state.revision++;
    for (const url of state.urls.values()) URL.revokeObjectURL(url);
    state.urls.clear();
    const from = (state.view === "axial" && state.items[state.index]) || lastViewedItem;
    state.group = group;
    state.view = "axial";
    state.geometry = ctGeometry(groups[group]);
    state.items = state.geometry?.items || orderSeries(groups[group]).items;
    if (saved?.primary && state.geometry) state.view = saved.primary;
    state.restoredView = saved?.views[state.view];
    state.index = savedIndex(saved?.views[state.view], state.items, gridLength(state),
      openingIndex(state.items, initialStackIndex(state.items), from));
    updateGridLabel(state);
    if (state.surface === activeSurface) {
      series.value = String(group);
      markSeries(group);
    }
    showGridSlice(state, state.index, refresh && Boolean(core.getImage(state.surface)));
  }

  async function showGridSlice(state, position, preserve = true) {
    lastSliceRequest = performance.now();
    if (!state.items.length) return;
    if (position !== state.index) state.scrollDirection = Math.sign(position - state.index);
    state.index = position;
    if (state.view === "axial") rememberPlace(state.items[position]);
    if (!preserve) firstImagePanes.add(state);
    const column = comparison?.byPane.get(state);
    const regularAxialScroll = !column && state.view === "axial" && preserve;
    if (regularAxialScroll || (column && state.view === "axial")) {
      const paced = Boolean(column && preserve);
      if (performanceLogging && state.pendingAxial) recordPerformance("slice-queue-replaced", { pane: state.surface.id });
      state.pendingAxial = { position, preserve, revision: paced || regularAxialScroll ? state.revision : ++state.revision, paced };
      if (state.loadingAxial) return;
      state.loadingAxial = true;
      try {
        while (state.pendingAxial) {
          const request = state.pendingAxial;
          state.pendingAxial = null;
          await renderGridSlice(state, request.position, request.preserve, request.revision, request.paced);
          if (request.paced && state.pendingAxial) {
            // A burst can replace the next request without forcing the first slice to
            // wait an additional animation frame after the wheel handler.
            await new Promise(resolve => requestAnimationFrame(resolve));
          }
        }
      } finally {
        state.loadingAxial = false;
      }
      return;
    }
    state.pendingAxial = null;
    await renderGridSlice(state, position, preserve, ++state.revision);
  }

  function gridAxialImageId(state, position) {
    if (desktopMemory) return desktopImageId(state.items[position]);
    const url = state.urls.get(position);
    if (url) return "wadouri:" + url;
    const resource = openImage(state.items[position]);
    if (resource.url) state.urls.set(position, resource.url);
    return resource.id;
  }

  async function warmComparisonAxial(state, column, image, position) {
    const existing = state.axialWarmup;
    const direction = Math.sign(position - (existing?.position ?? position)) || existing?.direction || 0;
    const job = existing ?? { done: false, running: false };
    Object.assign(job, { position, direction });
    state.axialWarmup = job;
    if (job.running) return;
    const capacity = Math.min(effectiveProfile ? effectiveProfile.lookahead * 2 : 24, Math.floor(12 * 1024 * 1024 /
      (image.rows * image.columns * (image.color ? 4 : 2))));
    const total = Math.min(capacity, state.items.length - 1);
    if (!total) { job.done = true; return; }
    const current = () => state.axialWarmup === job && state.view === "axial" && comparison?.byPane.get(state) === column;
    const initial = !job.done;
    job.running = true;
    const attempted = new Set();
    let completed = 0;
    if (initial) setGridLoading(state, "Preloading nearby slices…", completed, total);
    try {
      await new Promise(resolve => requestAnimationFrame(resolve));
      while (completed < total) {
        if (!current()) return;
        if (state.loadingAxial) {
          await new Promise(resolve => requestAnimationFrame(resolve));
          continue;
        }
        const center = state.index;
        const offsets = [];
        const forward = job.direction || 1;
        for (let distance = 1; distance <= total; distance++) {
          offsets.push(forward * distance);
          if (initial || distance <= 3) offsets.push(-forward * distance);
        }
        let imageId;
        let ready = 0;
        for (const offset of offsets) {
          const index = center + offset;
          if (index < 0 || index >= state.items.length) continue;
          const id = gridAxialImageId(state, index);
          if (attempted.has(id) || core.imageCache.getImageLoadObject(id)) {
            if (++ready === total) break;
          } else {
            imageId = id;
            break;
          }
        }
        if (!imageId) break;
        attempted.add(imageId);
        try {
          await core.loadAndCacheImage(imageId);
        } catch {
          // The foreground loader can retry a slice when requested.
        }
        completed++;
        if (initial && current()) setGridLoading(state, "Preloading nearby slices…", completed, total);
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    } finally {
      job.running = false;
      job.done = true;
      if (initial && current()) setGridLoading(state);
    }
  }

  async function renderGridSlice(state, position, preserve, revision, paced = false) {
    const profile = performanceLogging && comparison?.byPane.has(state);
    const scheduled = profile ? performance.now() : 0;
    if (!paced) await new Promise(resolve => requestAnimationFrame(resolve));
    if (revision !== state.revision) return;
    const column = comparison?.byPane.get(state);
    if (!core.getImage(state.surface) && !(paced && column?.building)) firstImagePanes.add(state);
    try {
      let image;
      let cacheLookup;
      const started = profile ? performance.now() : 0;
      const comparisonVolume = state.view === "axial" ? column?.volume ??
        (column?.previewVolume?.slices[position] ? column.previewVolume : null) : null;
      const slab = column?.volume && comparisonSlab(state, column);
      if (comparisonVolume) {
        image = slab ? mprSlabImage(comparisonVolume, "axial", position, state.projectionMode, slab)
          : mprAxialImage(comparisonVolume, position, "compare:" + state.group + ":axial:" + position);
      } else if (state.view === "axial") {
        const imageId = gridAxialImageId(state, position);
        if (profile) cacheLookup = Boolean(core.imageCache.getImageLoadObject(imageId));
        image = await measuredSliceLoad(imageId, "visible");
      } else {
        const ready = await getGridVolume(state, revision);
        if (!ready || revision !== state.revision) return;
        image = mprImage(ready, state.view, position);
      }
      const decoded = profile ? performance.now() : 0;
      if (profile) recordPerformance("slice-load", { pane: state.surface.id, view: state.view,
        source: comparisonVolume ? "volume" : cacheLookup === undefined ? "reformat" : cacheLookup ? "cache" : "decode",
        frameWaitMs: ms(started - scheduled), loadMs: ms(decoded - started), superseded: revision !== state.revision });
      if (revision !== state.revision) return;
      if (paced && state.pendingAxial && performance.now() - (state.lastAxialPaint ?? -Infinity) < 32) return;
      if (column && state.view === "axial" && !slab) {
        const item = state.items[position];
        image = applyCtRescale(image, item);
        if (missingCtRescale(item) && !image.modalityLUT) {
          const min = image.minPixelValue;
          const max = image.maxPixelValue;
          image = {
            ...image, slope: 1, intercept: 0, uncalibratedCt: true,
            windowCenter: (min + max) / 2, windowWidth: Math.max(1, max - min),
            cachedLut: undefined, voiLUT: undefined,
          };
        } else if (!image.voiLUT) {
          const voi = column.axialWindow ?? dicomWindow(item);
          if (voi) image = { ...image, ...voi };
        }
      }
      state.displayedAxial = paced ? position : null;
      const settings = preserve && (comparison?.byPane.has(state)
        ? comparisonSliceViewport(state.surface, image)
        : core.getImage(state.surface) && core.getViewport(state.surface)) || undefined;
      if (settings && Boolean(image.uncalibratedCt) !== Boolean(core.getImage(state.surface)?.uncalibratedCt)) {
        const initial = core.getDefaultViewportForImage(state.surface, image);
        settings.voi = initial.voi;
        settings.voiLUT = initial.voiLUT;
        settings.modalityLUT = initial.modalityLUT;
      }
      presentImage(state.surface, image, settings);
      if (state.view === "axial") {
        state.lastAxialPaint = performance.now();
        if (state.surface === activeSurface && !comparisonVolume) queueAdjacentPrefetch();
      }
      if (!settings) core.reset(state.surface);
      restoreViewport(state.surface, state.restoredView);
      state.restoredView = undefined;
      state.surface.classList.add("has-image");
      if (profile) recordPerformance("slice-display", { pane: state.surface.id, submitMs: ms(performance.now() - decoded) });
      if (column && !column.building && !column.volume && comparison.columns.length >= 3 &&
          state.view === "axial" && state.items.length > 1) {
        void warmComparisonAxial(state, column, image, position);
      }
      if (comparison?.byPane.has(state)) refreshComparisonDisplay();
      else if (!preserve || !settings) {
        updateControls(!!core.getImage(activeSurface));
        reportTools();
      } else updateViewportOverlays(state.surface.id);
    } catch {
      if (revision === state.revision) {
        core.disable(state.surface);
        core.enable(state.surface);
        state.surface.classList.remove("has-image");
        updateControls(!!core.getImage(activeSurface));
        imageStatus.textContent = "This slice could not be decoded.";
      }
    } finally {
      const column = comparison?.byPane.get(state);
      if (revision === state.revision && !(column?.building && comparison.columns.length >= 3) &&
          (!state.axialWarmup || state.axialWarmup.done)) setGridLoading(state);
    }
  }

  function updateGridLabel(state) {
    const title = series.options[state.group]?.textContent ?? "";
    const plane = state.view === "axial" ? (state.geometry ? "Axial" : "Original") : planeName(state.view);
    const pane = state.surface.closest(".pane");
    pane.querySelector(".plane-label").textContent = title + " · " + plane;
    const button = pane.querySelector(".pane-view");
    button.hidden = !hasViewChoices(state.surface);
    button.textContent = plane;
    button.setAttribute("aria-label", "View: " + plane);
  }

  function gridLength(state) {
    if (state.view === "coronal") return state.geometry?.rows ?? 0;
    if (state.view === "sagittal") return state.geometry?.cols ?? 0;
    return state.items.length;
  }

  function getGridVolume(state, revision) {
    const group = state.group;
    if (gridVolume?.group === group) return Promise.resolve(gridVolume.data);
    if (gridVolumeRequest?.group === group) {
      gridVolumeRequest.panes.set(state, revision);
      setGridLoading(state, "Preparing reformat…", gridVolumeRequest.count, state.items.length);
      return gridVolumeRequest.promise;
    }
    if (gridVolumeRequest) {
      return gridVolumeRequest.promise.catch(() => null).then(() =>
        state.revision === revision ? getGridVolume(state, revision) : null);
    }
    const request = { group, panes: new Map([[state, revision]]), count: 0 };
    gridVolume = null;
    gridVolumeRequest = request;
    const resources = state.items.map(openImage);
    const current = () => gridVolumeRequest === request;
    request.promise = (async () => {
      setGridLoading(state, "Preparing reformat…", 0, resources.length);
      try {
        const data = await readMprVolume(loadSliceImage, state.geometry, resources.map(resource => resource.id),
          current, (count, total) => {
            request.count = count;
            for (const [pane, pending] of request.panes) {
              if (pane.revision === pending) setGridLoading(pane, "Preparing reformat…", count, total);
            }
          }, desktopMemory ? comparisonBudget : Math.min(volumeBudget, 768 * mib), mprConcurrency);
        if (current() && data) gridVolume = { group, data };
        return current() ? data : null;
      } finally {
        resources.forEach(resource => { if (resource.url) URL.revokeObjectURL(resource.url); });
        if (current()) {
          gridVolumeRequest = null;
        }
      }
    })();
    return request.promise;
  }

  async function chooseGridView(state, view) {
    if (view === state.view) return;
    const column = comparison?.byPane.get(state);
    if (column) {
      if (!canChangeComparisonView(state) || !state.geometry) return;
      state.revision++;
      state.axialWarmup = null;
      state.pendingAxial = null;
      state.displayedAxial = null;
      cancelAnimationFrame(state.wheelFrame);
      state.wheelFrame = null;
      state.view = view;
      state.index = Math.floor(gridLength(state) / 2);
      state.cutIndex = null;
      state.syncPosition = state.index;
      core.disable(state.surface);
      core.enable(state.surface);
      state.surface.classList.remove("has-image");
      updateGridLabel(state);
      scheduleComparisonCuts(column, 0);
      if (view === "axial") showGridSlice(state, state.index, false);
      drawMeasurements(state.surface);
      return;
    }
    const revision = ++state.revision;
    try {
      if (view !== "axial" && !await getGridVolume(state, revision)) return;
      if (revision !== state.revision || !gridLayout) return;
      state.view = view;
      updateGridLabel(state);
      showGridSlice(state, Math.floor(gridLength(state) / 2), false);
    } catch (error) {
      if (revision === state.revision) imageStatus.textContent = error.message || "This plane could not be reconstructed.";
    } finally {
      if (revision === state.revision) setGridLoading(state);
    }
  }

  function closeGridViewMenu(restoreFocus = false) {
    if (!paneMenu) return;
    const { menu, trigger } = paneMenu;
    paneMenu = null;
    menu.hidden = true;
    if (trigger.classList.contains("pane-view")) trigger.setAttribute("aria-expanded", "false");
    if (restoreFocus) trigger.focus({ preventScroll: true });
  }

  function canChangeComparisonView(state) {
    const column = comparison?.byPane.get(state);
    return comparison?.columns.length >= 3 && !!column;
  }

  function openPaneMenu(menu, surface, trigger, x, y) {
    closeGridViewMenu();
    selectSurface(surface);
    paneMenu = { menu, surface, trigger };
    if (trigger.classList.contains("pane-view")) trigger.setAttribute("aria-expanded", "true");
    menu.hidden = false;
    menu.style.left = Math.max(0, Math.min(x, window.innerWidth - menu.offsetWidth - 4)) + "px";
    menu.style.top = Math.max(0, Math.min(y, window.innerHeight - menu.offsetHeight - 4)) + "px";
    (menu.querySelector('[aria-pressed="true"]:not(:disabled)') ?? menu.querySelector("button:not(:disabled)"))?.focus();
  }

  function paneView(surface) {
    const state = gridPanes.get(surface.id);
    return state?.view ?? surface.closest(".pane").dataset.plane;
  }

  // Planes and projections only make sense for CT and MR.
  function hasViewChoices(surface) {
    const items = gridPanes.get(surface.id)?.items ?? stackItems;
    return ["CT", "MR"].includes(value(items[0] ?? {}, "00080060"));
  }

  function updateOrientationChoices(menu, surface) {
    const state = gridPanes.get(surface.id);
    const available = hasViewChoices(surface);
    const separator = menu.querySelector("[data-view]").previousElementSibling;
    if (separator) separator.hidden = !available;
    for (const button of menu.querySelectorAll("[data-view]")) {
      button.hidden = !available;
      button.disabled = !available || button.dataset.view !== "axial" && !(state ? state.geometry : volume || mprCuts);
      button.setAttribute("aria-pressed", button.dataset.view === paneView(surface));
    }
  }

  function openGridViewMenu(surface, trigger) {
    updateOrientationChoices(gridViewMenu, surface);
    const { left, bottom } = trigger.getBoundingClientRect();
    openPaneMenu(gridViewMenu, surface, trigger, left, bottom + 4);
  }

  function openPaneTools(surface, x, y) {
    selectSurface(surface);
    for (const button of paneToolsMenu.querySelectorAll("[data-pane-tool]")) {
      const tool = button.dataset.paneTool;
      button.disabled = byId(tool).disabled;
      button.setAttribute("aria-pressed", tool === activeTool);
    }
    updateOrientationChoices(paneToolsMenu, surface);
    openPaneMenu(paneToolsMenu, surface, surface, x, y);
  }

  function selectPaneOrientation(surface, view) {
    if (view === paneView(surface)) return;
    const state = gridPanes.get(surface.id);
    const column = comparison?.byPane.get(state);
    if (!state || (column && !canChangeComparisonView(state))) {
      const target = (column ? column.states.map(peer => peer.surface) : mprSurfaces)
        .find(peer => paneView(peer) === view);
      if (!target) return;
      const from = surface.closest(".pane"), to = target.closest(".pane");
      if (column) swapGridPanes(from, to);
      else swapPanes(from, to);
      selectSurface(target);
      target.focus({ preventScroll: true });
    } else {
      chooseGridView(state, view);
    }
  }

  for (const menu of [gridViewMenu, paneToolsMenu]) {
    menu.addEventListener("click", event => {
      const button = event.target.closest("button");
      const surface = paneMenu?.surface;
      if (!surface || !button || button.disabled) return;
      closeGridViewMenu(true);
      if (button.dataset.view) selectPaneOrientation(surface, button.dataset.view);
      else setTool(button.dataset.paneTool);
    });
    menu.addEventListener("keydown", event => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeGridViewMenu(true);
      } else if (["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
        event.preventDefault();
        const choices = [...menu.querySelectorAll("button:not(:disabled)")];
        const index = choices.indexOf(document.activeElement);
        const delta = event.key === "ArrowUp" ? -1 : 1;
        const next = event.key === "Home" ? 0 : event.key === "End" ? choices.length - 1
          : (index + delta + choices.length) % choices.length;
        choices[next]?.focus();
      }
    });
  }
  document.addEventListener("pointerdown", event => {
    if (event.button !== 0 || !paneMenu || paneMenu.menu.contains(event.target)) return;
    const trigger = paneMenu.trigger;
    if (!trigger.classList.contains("pane-view") || !trigger.contains(event.target)) closeGridViewMenu();
  });

  function openImage(item) {
    if (item.archiveRead) {
      let id = archiveIds.get(item);
      if (!id) {
        id = "pacsman-zip:" + crypto.randomUUID();
        archiveIds.set(item, id);
        archivedItems.set(id, new WeakRef(item));
        releaseArchiveId.register(item, id);
      }
      return { id };
    }
    if (item.blob) {
      const url = URL.createObjectURL(item.blob);
      return { id: "wadouri:" + url, url };
    }
    const url = studyUrl(value(item, "0020000D"), cachedImageSources.get(item)) +
      "/series/" + value(item, "0020000E") + "/instances/" + value(item, "00080018") + "/file";
    return { id: "wadouri:" + (window.pacsmanDesktop?.dicomUrl?.(url) || url) };
  }

  function desktopImageId(item) {
    if (!item.blob) return openImage(item).id;
    let url = desktopStackUrls.get(item);
    if (!url) {
      url = URL.createObjectURL(item.blob);
      desktopStackUrls.set(item, url);
    }
    return "wadouri:" + url;
  }

  // Decode a slice at a time into the shared viewer cache. Foreground work can
  // take over at the next slice without discarding the background cursor.
  const seriesPreload = new WeakMap();
  let preloadingSeries = false;
  let backgroundDecode;
  let preloadEpoch = 0;
  let lastSliceRequest = 0;
  let adjacentPrefetchTimer;
  if (desktopMemory) setInterval(preloadSeries, 120);

  function queueAdjacentPrefetch() {
    if (!desktopMemory || !effectiveProfile) return;
    clearTimeout(adjacentPrefetchTimer);
    adjacentPrefetchTimer = setTimeout(preloadSeries, effectiveProfile.frameMs + 2);
  }

  async function preloadSeries() {
    if (preloadingSeries || !appliedMemoryBudget || !groups.length || !effectiveProfile) return;
    void keepReceivedSlices();
    const activeGrid = gridPanes.get(activeSurface.id);
    if (activeGrid && activeGrid.view !== "axial") return;
    let activeItems = activeGrid?.items.length ? activeGrid.items : stackItems;
    let activePosition = activeGrid?.index ?? index;
    const activeNumber = activeGrid?.group ?? Number(series.value);
    const activeGroup = groups[activeNumber];
    const epoch = preloadEpoch;
    const lastInput = lastSliceRequest;
    const { lookahead, pressure } = effectiveProfile;
    const mayWork = () => epoch === preloadEpoch && lastInput === lastSliceRequest && !document.hidden &&
      !importing && !volumeRenderJob && !loadingPanes.size && !firstImagePending && !firstImagePanes.size &&
      !runningMprJob && !mprCuts?.reading && !loading.size;
    if (!mayWork() || performance.now() - lastInput < effectiveProfile.frameMs) return;
    if (isJoinedSeries(activeGroup)) {
      const slices = joinedSlices(activeNumber);
      const current = slices.findIndex(slice => slice.group === activeNumber && slice.position === activePosition);
      if (current >= 0) {
        activeItems = slices.map(slice => slice.item);
        activePosition = current;
      }
    }
    preloadingSeries = true;
    try {
      const visible = activeGrid && comparison ? comparison.columns.flatMap(column =>
        column.states.filter(state => state !== activeGrid && state.view === "axial" && state.items.length)
          .map(state => ({ items: state.items, position: state.index, group: groups[state.group], direction: state.scrollDirection }))) : [];
      const candidates = [{ items: comparison?.byPane.get(activeGrid)?.volume ? [] : activeItems, position: activePosition, group: activeGroup,
        direction: activeGrid?.scrollDirection ?? stackScrollDirection, foreground: true }, ...visible];
      if (!pressure && !pacsLoadingStudies.size && performance.now() - lastInput >= 300) {
        const peer = groups.find(group => group !== activeGroup && group.length > 1 && visibleSeries(group) &&
          !candidates.some(candidate => candidate.group === group) && !seriesPreload.get(group)?.warmed);
        if (peer) {
          const { items } = orderSeries(peer);
          candidates.push({ items, position: openingIndex(items, initialStackIndex(items, usesMprByDefault(peer))), group: peer, inactive: true });
        }
      }
      for (const { items, position, group, inactive, foreground, direction = -1 } of candidates) {
        if (!group || items.length < 2 || completedVolumes.has(group)) continue;
        const job = seriesPreload.get(group) ?? { cached: new Set() };
        seriesPreload.set(group, job);
        const window = foreground && pressure ? Math.min(2, lookahead) : inactive ? Math.min(3, lookahead) : lookahead;
        for (let distance = 1; distance <= window; distance++) {
          const ahead = position + distance * direction;
          const targets = pressure && !inactive ? [ahead] : [ahead, position - distance * direction];
          for (const target of targets) {
            if (!mayWork()) return;
            const item = items[target];
            if (!item || keptSlices?.slices.has(item)) continue;
            const { maximumSizeInBytes, cacheSizeInBytes } = core.imageCache.getCacheInfo();
            const footprint = Number(value(item, "00280010")) * Number(value(item, "00280011")) * 4;
            // The foreground window may cycle the LRU when it is full. Peer and
            // inactive work still stops early so it cannot evict useful nearby slices.
            if (!footprint || footprint > maximumSizeInBytes / 4 ||
                (!foreground && cacheSizeInBytes + footprint > maximumSizeInBytes * (inactive ? .6 : .82))) break;
            const id = desktopImageId(item);
            if (core.imageCache.getImageLoadObject(id)) continue;
            job.cached.add(id);
            while (job.cached.size > 64) job.cached.delete(job.cached.values().next().value);
            backgroundDecode = measuredSliceLoad(id, "prefetch");
            try { await backgroundDecode; }
            catch { job.cached.delete(id); }
            finally { backgroundDecode = undefined; }
          }
        }
        if (inactive) job.warmed = true;
      }
    } finally {
      preloadingSeries = false;
    }
  }

  // Slices of the series on screen, kept in memory while its study arrives from the PACS. Scrolling then
  // does not read them from the gateway again, and MPR is built from them once the series is complete.
  let keptSlices;
  let keepingSlices = false;

  function keptSliceImage(item, slice, imageId) {
    const [row, column] = (item["00280030"]?.Value ?? []).map(Number);
    return mprAxialImage({ slices: [slice], geometry: { rows: Number(value(item, "00280010")),
      cols: Number(value(item, "00280011")), spacing: [row || 1, column || 1] } }, 0, imageId);
  }

  function receivingStack() {
    return !gridLayout && stackItems.length > 1 && !isJoinedSeries(stackItems) && isGrayscaleImage(stackItems[0]) &&
      pacsLoadingStudies.has(value(stackItems[0], "0020000D"));
  }

  // The missing slice that scrolling reaches first. The other direction counts as farther away.
  function nextSliceToKeep() {
    for (let distance = 0; distance < stackItems.length; distance++) {
      for (const position of [index + distance * stackScrollDirection, index - Math.floor(distance / 3) * stackScrollDirection]) {
        const item = stackItems[position];
        if (item && !keptSlices.slices.has(item) && !keptSlices.failed.has(item)) return position;
      }
    }
    return -1;
  }

  async function keepReceivedSlices() {
    if (keepingSlices || !receivingStack()) return;
    const key = displayedSeriesKey(stackItems[0]);
    if (keptSlices?.key !== key) keptSlices = { key, slices: new Map(), failed: new Set(), bytes: 0 };
    const kept = keptSlices;
    keepingSlices = true;
    try {
      const mayWork = () => keptSlices === kept && receivingStack() && !document.hidden && !importing && !volumeRenderJob &&
        !firstImagePending && !runningMprJob;
      let lastYield = performance.now();
      while (mayWork()) {
        const position = nextSliceToKeep();
        if (position < 0) return;
        const item = stackItems[position];
        const bytes = Number(value(item, "00280010")) * Number(value(item, "00280011")) * 2;
        // The budget is what is still free, so it does not count the slices already kept.
        if (bytes > comparisonBudget - 32 * mib || bytes > 32 * mib) return;
        const id = stack[position];
        const cached = core.imageCache.getImageLoadObject(id);
        const load = cached ?? loadSliceImage(id);
        try {
          const slice = keepMprSlice(applyCtRescale(await load.promise, item), item);
          if (keptSlices !== kept) return;
          if (slice) {
            kept.slices.set(item, slice);
            kept.bytes += slice.pixels.byteLength;
            comparisonBudget -= slice.pixels.byteLength;
          } else kept.failed.add(item);
        } catch {
          kept.failed.add(item);
        } finally {
          if (!cached) load.decache?.();
        }
        if (performance.now() - lastYield >= 8) {
          await new Promise(resolve => setTimeout(resolve, 0));
          lastYield = performance.now();
        }
      }
    } finally {
      keepingSlices = false;
    }
  }

  function releaseInactivePreloads(active) {
    const displayed = new Set(core.getEnabledElements()
      .filter(({ element }) => element.getClientRects().length)
      .map(({ image }) => image?.imageId));
    for (const group of groups) {
      if (group === active) continue;
      const preload = seriesPreload.get(group);
      const ids = new Set(preload?.cached);
      for (const item of group) {
        const url = desktopStackUrls.get(item);
        if (url) ids.add("wadouri:" + url);
      }
      for (const id of ids) {
        if (!displayed.has(id) && core.imageCache.getImageLoadObject(id)) {
          core.imageCache.removeImageLoadObject(id);
        }
      }
      seriesPreload.delete(group);
    }
  }

  function orderMrAxial(items) {
    if (value(items[0], "00080060") !== "MR") return items;
    const [rx, ry, , cx, cy] = (items[0]["00200037"]?.Value ?? []).map(Number);
    if (!(Math.abs(rx * cy - ry * cx) >= .5)) return items;
    const positions = items.map(item => Number(item["00200032"]?.Value?.[2]));
    if (!positions.every(Number.isFinite) || positions.every(z => z === positions[0])) return items;
    return items.map((item, i) => ({ item, z: positions[i] }))
      .sort((a, b) => a.z - b.z).map(({ item }) => item);
  }

  // Patient-space Z increases toward the head. Axial navigation can use it
  // even for stacks whose spacing or gantry tilt rules out regular MPR.
  function axialPositionOrder(items) {
    if (items.length < 2) return null;
    const orientation = items[0]["00200037"]?.Value?.map(Number) ?? [];
    if (orientation.length !== 6 || !orientation.every(Number.isFinite)) return null;
    const [rx, ry, , cx, cy] = orientation;
    if (Math.abs(rx * cy - ry * cx) < .5) return null;
    const slices = [];
    for (const item of items) {
      const axes = item["00200037"]?.Value;
      const position = item["00200032"]?.Value;
      if (axes?.length !== 6 || !orientation.every((axis, i) => Math.abs(axis - Number(axes[i])) < .001) ||
          position?.length !== 3 || !position.every(coordinate => coordinate != null &&
            String(coordinate).trim() && Number.isFinite(Number(coordinate)))) {
        return null;
      }
      slices.push({ item, z: Number(position[2]) });
    }
    slices.sort((a, b) => a.z - b.z);
    return slices.every(({ z }, i) => i === 0 || z - slices[i - 1].z > .001)
      ? slices.map(({ item }) => item) : null;
  }

  function orderSeries(group) {
    const source = axialGeometry(group);
    const spatial = source?.items ?? (value(group[0], "00080060") === "CT" ? axialPositionOrder(group) : null);
    const items = spatial ?? group.slice().sort((a, b) =>
      Number(value(a, "00200013")) - Number(value(b, "00200013")) ||
      value(a, "00080018").localeCompare(value(b, "00080018")));
    const geometry = source && group.every(item => value(item, "00080060") === "CT") ? source : null;
    return { items: orderMrAxial(items), geometry };
  }

  function clearWarmedSeries() {
    for (const resource of warmedSeriesImages.values()) {
      if (resource.url) URL.revokeObjectURL(resource.url);
      if (core.imageCache.getImageLoadObject(resource.id)) core.imageCache.removeImageLoadObject(resource.id);
    }
    warmedSeriesImages.clear();
  }

  async function loadThumbnails(previews, ticket, activeGroup, firstImage) {
    // Reuse the existing thumbnail decode for a few starting slices. All retained
    // images still count toward Cornerstone's existing decoded-image cache limit.
    const maxWarmSeries = desktopMemory ? 0 : 6;
    const warmGroups = new Set(activeGroup >= 0 ? previews.filter(({ items, group }) => {
      const pixels = Number(value(items[0], "00280010")) * Number(value(items[0], "00280011"));
      return group !== activeGroup && visibleSeries(items) && pixels > 0 && pixels <= 1024 * 1024;
    }).sort((a, b) => Math.abs(a.group - activeGroup) - Math.abs(b.group - activeGroup))
      .slice(0, maxWarmSeries).map(entry => entry.group) : []);
    const queue = [...previews].sort((a, b) => Number(warmGroups.has(b.group)) - Number(warmGroups.has(a.group)));
    if (firstImage) await firstImage;
    for (const { canvas, items, group, completed } of queue) {
      if (ticket !== thumbnailGeneration) return;
      const warm = warmGroups.has(group) && !gridLayout && !document.hidden;
      if (completed && !warm) continue;
      const ordered = warm ? orderSeries(items) : null;
      const item = ordered ? ordered.items[initialStackIndex(ordered.items, preferMpr && ordered.geometry)]
        : items[Math.floor(items.length / 2)];
      const resource = openImage(item);
      if (warm) warmedSeriesImages.set(item, resource);
      try {
        const image = warm ? await core.loadAndCacheImage(resource.id) : await core.loadImage(resource.id);
        if (ticket === thumbnailGeneration && !completed) {
          paintThumbnail(canvas, image);
          canvas.dataset.ready = "";
        }
      } catch {
        canvas.classList.add("thumbnail-unavailable");
      } finally {
        if (!warm && resource.url) URL.revokeObjectURL(resource.url);
      }
    }
  }

  function updateControls(displayed) {
    volumeButton.disabled = !volumeRenderJob && !volumeRenderingSeries();
    displayed &&= !volumeRenderJob;
    byId("close-study").disabled = !groups.length;
    for (const key of controls) byId(key).disabled = !displayed;
    const image = displayed ? core.getImage(activeSurface) : null;
    rulerMenu.disabled = byId("measure").disabled;
    byId("ellipse").disabled = !image || !!image.color || !isCtSurface(activeSurface);
    windowPresetMenu.disabled = !image || !!image.color;
    byId("toggle-mpr").disabled = !displayed ||
      !(gridLayout ? gridPanes.get(activeSurface.id)?.geometry : currentGeometry || dropZone.classList.contains("mpr"));
    updateWindowPresetLabel();
    const comparisonGuides = comparison?.columns.some(({ states }) =>
      states[0].geometry && states.some(state => state.view !== "axial"));
    byId("crosshair").disabled = !displayed || (!volume && !mprCuts && !comparisonGuides);
    byId("delete-measurement").disabled = !measurements.size;
    updateViewportOverlays();
  }

  function updateViewportOverlays(onlyPlane) {
    const setText = (element, text) => {
      if (element.textContent !== text) element.textContent = text;
    };
    const formatTime = (time) => /^\d{4}/.test(time) ? time.slice(0, 2) + ":" + time.slice(2, 4) : "";
    for (const { plane, patient, study, count } of overlay) {
      if (onlyPlane && plane !== onlyPlane) continue;
      const grid = gridPanes.get(plane);
      if (grid && grid.surface.closest(".pane").hidden) continue;
      const imageId = !grid && plane === "axial" ? core.getImage(viewport)?.imageId : undefined;
      const visibleAxial = imageId && (imageId === stack[index] ? index : stack.indexOf(imageId));
      const position = grid ? grid.displayedAxial ?? grid.index
        : plane === "axial" ? visibleAxial >= 0 ? visibleAxial : index : positions[plane];
      const length = grid ? gridLength(grid) : plane === "axial" ? stack.length : planeLength(plane);
      const seriesItem = grid ? grid.items[grid.view === "axial" ? position : 0] : stackItems[plane === "axial" ? position : index];
      const metadata = grid ? seriesItem ?? grid.items[0] : studyMetadata;
      const description = seriesItem && (value(seriesItem, "0008103E") || value(seriesItem, "00181030"));
      const comparisonColumn = comparison?.byPane.get(grid);
      const originalAxial = (grid ? grid.view === "axial" : plane === "axial") &&
        seriesItem && !(grid ? comparisonColumn?.volume && comparisonSlab(grid, comparisonColumn)
          : thicknessFor(viewport).slab);
      const sliceText = (grid ? comparisonColumn?.oblique : oblique) ? "Oblique"
        : !length ? "" : originalAxial ? (grid || visibleAxial >= 0) ? sourceSliceLabel(grid?.items ?? stackItems, position) : ""
        : "MPR slice " + (position + 1) + " / " + length;
      setText(count, sliceText + (grid && core.getImage(grid.surface)?.uncalibratedCt ? " · Uncalibrated" : ""));
      if (!metadata) {
        setText(patient, "");
        setText(study, "");
        continue;
      }
      const id = value(metadata, "00100020");
      const rawAge = String(value(metadata, "00101010"));
      const age = /^\d{3}Y$/i.test(rawAge) ? String(parseInt(rawAge, 10)) : rawAge;
      const demographics = [age, value(metadata, "00100040")].filter(Boolean).join("/");
      setText(patient, [name(metadata), id && "ID " + id, demographics].filter(Boolean).join("\n"));
      const dateTime = [formatDate(value(metadata, "00080020")), formatTime(value(metadata, "00080030"))].filter(Boolean).join(" ");
      const planeName = plane[0].toUpperCase() + plane.slice(1);
      setText(study, [
        value(metadata, "00080080"), value(metadata, "00081030"), dateTime,
        volume || mprCuts ? (oblique ? "Oblique MPR " : "MPR ") + planeName : description,
        grid && comparison?.byPane.has(grid) && grid.geometry && grid.view[0].toUpperCase() + grid.view.slice(1),
      ].filter(Boolean).join("\n"));
    }
  }

  function normalSpacing(geometry, plane) {
    return plane === "axial" ? geometry.dz : geometry.spacing[plane === "coronal" ? 0 : 1];
  }

  function comparisonSlab(state, column) {
    if (!state.projectionMode || state.projectionMode === "slice") return undefined;
    const geometry = column.volume.geometry;
    const normal = column.oblique?.views[state.view].n;
    const spacing = normal ? 1 / Math.hypot(normal[0] / geometry.spacing[1],
      normal[1] / geometry.spacing[0], normal[2] / geometry.dz) : normalSpacing(geometry, state.view);
    return spacing * 5;
  }

  function thicknessFor(surface) {
    const { plane } = displayBySurface.get(surface);
    const grid = gridPanes.get(surface.id);
    const sourcePlane = grid?.view ?? plane;
    const item = grid?.items[grid.displayedAxial ?? grid.index] ?? stackItems[index];
    const geometry = grid?.geometry ?? currentGeometry;
    const spacing = !geometry ? null : !grid && oblique
      ? 1 / Math.hypot(...oblique.views[plane].n.map((axis, i) =>
        axis / [geometry.spacing[1], geometry.spacing[0], geometry.dz][i]))
      : normalSpacing(geometry, sourcePlane);
    const nominal = sourcePlane === "axial" && (grid || !oblique) ? Number(value(item ?? {}, "00180050")) : 0;
    const native = nominal > 0 ? nominal : spacing;
    const column = comparison?.byPane.get(grid);
    if (column?.volume) return { value: comparisonSlab(grid, column) ?? native, editable: false };
    if (!volume || grid || !spacing) return { value: native, editable: false };
    const maximum = spacing * Math.min(31, plane === "axial" ? volume.depth : planeLength(plane));
    const override = thicknessOverrides.get(plane);
    const slab = override ?? (projectionMode === "slice" ? null : Math.min(maximum, spacing * 5));
    return { value: slab ?? native, slab, spacing, maximum, editable: true };
  }

  function setThickness(surface, requested) {
    const current = thicknessFor(surface);
    const { plane, thickness } = displayBySurface.get(surface);
    if (!current.editable) return;
    const next = Number.isFinite(requested) ? Math.max(current.spacing, Math.min(current.maximum, requested)) : null;
    if (next === null || (projectionMode === "slice" && next <= current.spacing)) thicknessOverrides.delete(plane);
    else thicknessOverrides.set(plane, next);
    thickness.value = Number(thicknessFor(surface).value.toFixed(2)).toString();
    selectSurface(surface);
    if (oblique) renderOblique();
    else if (plane === "axial") show(index);
    else showReformat(plane);
  }

  function updateDisplayReadout(surface) {
    const { display, projection, fields, thicknessLabel, thickness, slabNote } = displayBySurface.get(surface);
    const image = core.getImage(surface);
    display.hidden = !image || !!image.color;
    const slab = thicknessFor(surface);
    thicknessLabel.hidden = !image || !slab.value;
    thickness.readOnly = !slab.editable;
    if (!thicknessLabel.hidden && document.activeElement !== thickness) {
      const next = Number(slab.value.toFixed(2)).toString();
      if (thickness.value !== next) thickness.value = next;
    }
    if (display.hidden) return;
    const { windowCenter, windowWidth } = core.getViewport(surface).voi;
    for (const [i, value] of [windowCenter, windowWidth].entries()) {
      const next = Number.isFinite(value) ? String(Math.round(value * 10) / 10) : "";
      if (fields[i].value !== next && document.activeElement !== fields[i]) fields[i].value = next;
    }
    const grid = gridPanes.get(surface.id);
    const column = comparison?.byPane.get(grid);
    projection.hidden = !hasViewChoices(surface);
    projection.disabled = grid ? !column?.volume : !volume || !mprSurfaces.includes(surface);
    projection.title = column && !column.volume ? "Projection requires the full comparison volume"
      : !grid && mprCuts ? "Projection needs more free memory for this series" : "Projection mode";
    projection.value = projection.disabled ? "slice" : grid ? grid.projectionMode ?? "slice" : projectionMode;
    // Side views hide their fields, so a view that shows more than its plain slice says so in text.
    const note = projection.value !== "slice" || slab.slab ? projection.selectedOptions[0].text +
      (slab.value ? " " + Number(slab.value.toFixed(2)) + " mm" : "") : "";
    if (slabNote.textContent !== note) slabNote.textContent = note;
    updateWindowNotes(surface);
  }

  // A side view says its window in text while that window differs from the main view's.
  function updateWindowNotes(surface) {
    const column = comparison?.byPane.get(gridPanes.get(surface.id));
    const main = column ? column.states[0].surface : mprSurfaces.find(entry => entry.closest(".pane").classList.contains("pane-main"));
    const views = column ? column.states.map(state => state.surface) : mprSurfaces;
    if (!main || !views.includes(surface)) return;
    const enabled = new Set(core.getEnabledElements().map(entry => entry.element));
    const windowText = view => {
      const image = enabled.has(view) && core.getImage(view);
      if (!image || image.color) return "";
      const { windowCenter, windowWidth } = core.getViewport(view).voi;
      return "WL " + Math.round(windowCenter * 10) / 10 + " WW " + Math.round(windowWidth * 10) / 10;
    };
    const reference = windowText(main);
    for (const view of surface === main ? views : [surface]) {
      const text = windowText(view);
      const note = view !== main && reference && text !== reference ? text : "";
      const { windowNote } = displayBySurface.get(view);
      if (windowNote.textContent !== note) windowNote.textContent = note;
    }
  }

  let stackScrollDirection = -1;
  async function show(position, preserve = true, saved, immediate = false) {
    lastSliceRequest = performance.now();
    if (preserve) lastAxialRequest = lastSliceRequest;
    if (!stack.length || position < 0 || position >= stack.length) return;
    const ticket = ++generation;
    const item = stackItems[position];
    const imageId = stack[position];
    const slices = stack;
    const stride = Math.max(1, Math.abs(position - index));
    if (preserve && position !== index) stackScrollDirection = Math.sign(position - index);
    index = position;
    rememberPlace(item);
    if (!preserve || !core.getImage(viewport)) firstImagePending = true;
    if (!core.getImage(viewport)) {
      updateControls(false);
      imageStatus.textContent = "Loading slice…";
    }
    // Pointer moves can arrive faster than the browser paints. Only draw the newest request.
    try {
      if (!immediate) await new Promise(resolve => requestAnimationFrame(resolve));
      if (ticket !== generation) return;
      // A build that follows a transfer keeps its preview hidden, but its slices can be shown already.
      const building = mprJobs.get(activeMprGroup());
      const ready = volume || previewVolume || building?.preview;
      if (desktopMemory && preserve && !ready?.slices[index] && !building?.read?.has(item)) loadSlicesAhead(position, stride);
      const { slab } = thicknessFor(viewport);
      const kept = !ready?.slices[index] && (keptSlices?.slices.get(item) ?? building?.read?.get(item));
      let image = slab
        ? mprSlabImage(volume, "axial", index, projectionMode, slab)
        : ready?.slices[index] ? mprAxialImage(ready, index, imageId)
        : kept ? keptSliceImage(item, kept, imageId)
        : preserve ? await nextScrollSlice(imageId, ticket) : await visibleSliceLoad(imageId);
      if (!image) return;
      if (!slab) image = applyCtRescale(image, item);
      if (selectedSeriesWindow && !image.voiLUT && !missingCtRescale(item)) {
        image = { ...image, ...selectedSeriesWindow };
      }
      // Resizing a pane clears it. Leave the current frame first, so the next one draws every pane before it is painted.
      if (seriesLayoutPending) await new Promise(resolve => setTimeout(resolve));
      if (ticket !== generation) {
        // The scroll has moved on, but this slice is newer than the one on screen. Without it a flick shows nothing until it ends.
        if (preserve && !slab && !seriesLayoutPending && ticket > paintedSlice && stack === slices && core.getImage(viewport)) {
          paintedSlice = ticket;
          presentImage(viewport, image, core.getViewport(viewport));
        }
        return;
      }
      paintedSlice = ticket;
      applySeriesLayout();
      const settings = preserve && core.getImage(viewport) ? core.getViewport(viewport) : undefined;
      presentImage(viewport, image, settings);
      if (!settings) core.reset(viewport);
      restoreViewport(viewport, saved);
      viewport.classList.add("has-image");
      updateControls(!!core.getImage(activeSurface));
      reportTools();
      if (!desktopMemory && !volume && !volumeLoading) {
        schedulePrefetch(stack[index + stackScrollDirection] || stack[index - stackScrollDirection], () => ticket === generation);
      } else if (desktopMemory && !ready?.slices[index]) queueAdjacentPrefetch();
      return true;
    } catch (error) {
      if (ticket !== generation) return;
      applySeriesLayout();
      core.disable(viewport);
      core.enable(viewport);
      viewport.classList.remove("has-image");
      updateControls(true);
      for (const key of ["level", "zoom", "pan", "measure", "ruler-menu", "invert", "reset"]) byId(key).disabled = true;
      imageStatus.textContent = "This slice could not be decoded. Try another slice or series.";
      if (performanceLogging) recordPerformance("slice-error", { stage: "axial", ...imageErrorDetails(error) });
      return false;
    } finally {
      if (ticket === generation) firstImagePending = false;
    }
  }

  // Start decoding the slices that the current scroll will reach next, so that they are
  // ready or under way when needed. The idle preloader only runs between scroll steps.
  let slicesAhead = 0;
  function loadSlicesAhead(position, stride) {
    // When loading falls behind the scroll, the slice to show next comes first.
    if (!effectiveProfile || stride > 8 || scrollLoads.size) return;
    for (let step = 1; step <= effectiveProfile.lookahead && slicesAhead < effectiveProfile.workers; step++) {
      const ahead = position + step * stride * stackScrollDirection;
      const id = stack[ahead];
      if (!id || core.imageCache.getImageLoadObject(id) || keptSlices?.slices.has(stackItems[ahead])) continue;
      slicesAhead++;
      measuredSliceLoad(id, "ahead").catch(() => {}).finally(() => { slicesAhead--; });
    }
  }

  // A fast flick asks for slices faster than they can be loaded. Two load at a time, and the next is always the
  // newest one asked for, so the slices in between do not hold it up.
  const scrollLoads = new Set();
  let paintedSlice = 0;
  async function nextScrollSlice(id, ticket) {
    while (scrollLoads.size > 1 && !core.imageCache.getImageLoadObject(id)) {
      await Promise.race(scrollLoads);
      if (ticket !== generation) return;
    }
    const load = visibleSliceLoad(id);
    const settled = load.then(() => {}, () => {});
    scrollLoads.add(settled);
    settled.then(() => scrollLoads.delete(settled));
    return load;
  }

  async function visibleSliceLoad(id) {
    axialLoads++;
    try {
      return await measuredSliceLoad(id, "visible");
    } finally {
      axialLoads--;
    }
  }

  // On-demand MPR reads the whole series through the same decoders as the axial pane, so that pane's slice goes first.
  // The wait is short: if MPR waited for scrolling to end, it would never finish while someone scrolls.
  async function yieldToAxialScroll(isCurrent) {
    const deadline = performance.now() + 50;
    while (isCurrent() && axialLoads && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  }

  async function measuredSliceLoad(id, reason) {
    const cached = Boolean(core.imageCache.getImageLoadObject(id));
    const start = performanceLogging && !cached ? performance.now() : 0;
    const image = await core.loadAndCacheImage(id);
    if (start) recordPerformance("slice-decode", { reason, elapsedMs: ms(performance.now() - start), bytes: image.sizeInBytes });
    return image;
  }

  function imageErrorDetails(error) {
    const cause = error?.error ?? error;
    const status = cause?.request?.status ?? cause?.xhr?.status ?? cause?.target?.status ?? cause?.status;
    const message = typeof cause === "string" ? cause : cause?.message ?? "";
    const syntax = error?.dataSet?.string("x00020010");
    const kind = /transfer syntax|unsupported|codec/i.test(message) ? "codec"
      : /worker/i.test(message) ? "worker"
      : /memory|allocation/i.test(message) ? "memory"
      : /dimension|pixel/i.test(message) ? "pixel-data"
      : Number.isInteger(status) ? "image-request" : "unknown";
    return { kind, ...(Number.isInteger(status) && { status }),
      ...(/^1\.2\.840\.10008\.1\.2(?:\.\d+)*$/.test(syntax ?? "") && { transferSyntax: syntax }) };
  }

  function schedulePrefetch(imageId, isCurrent) {
    clearTimeout(prefetchTimer);
    if (!imageId) return;
    prefetchTimer = setTimeout(async () => {
      if (prefetching || !isCurrent() || core.imageCache.getImageLoadObject(imageId)) return;
      prefetching = true;
      try { await core.loadAndCacheImage(imageId); }
      catch { /* A failed prefetch can be retried when the image is requested. */ }
      finally { prefetching = false; }
    }, 140);
  }

  function enhancementFilter(step) {
    const id = "pacs-enhance-" + step;
    if (byId(id)) return id;
    const svg = "http://www.w3.org/2000/svg";
    const filter = document.createElementNS(svg, "filter");
    filter.id = id;
    filter.setAttribute("color-interpolation-filters", "sRGB");
    const magnitude = Math.abs(step) / 4;
    if (step > 0) {
      // Mix fine texture with a wider neighborhood to strengthen boundaries.
      // Subtract the weighted average only once so intermediate clipping cannot flatten details.
      for (const [radius, result] of [[.8, "fine-average"], [2.4, "wide-average"]]) {
        const blur = document.createElementNS(svg, "feGaussianBlur");
        blur.setAttribute("in", "SourceGraphic");
        blur.setAttribute("stdDeviation", String(radius));
        blur.setAttribute("edgeMode", "duplicate");
        blur.setAttribute("result", result);
        filter.append(blur);
      }
      const average = document.createElementNS(svg, "feComposite");
      average.setAttribute("in", "fine-average");
      average.setAttribute("in2", "wide-average");
      average.setAttribute("operator", "arithmetic");
      average.setAttribute("k2", ".32");
      average.setAttribute("k3", ".68");
      average.setAttribute("result", "local-average");
      const gain = magnitude * (.48 + .15 * magnitude);
      const detail = document.createElementNS(svg, "feComposite");
      detail.setAttribute("in", "SourceGraphic");
      detail.setAttribute("in2", "local-average");
      detail.setAttribute("operator", "arithmetic");
      detail.setAttribute("k2", String(1 + gain));
      detail.setAttribute("k3", String(-gain));
      filter.append(average, detail);
    } else {
      const weight = .22 * Math.min(magnitude, 1);
      const kernel = document.createElementNS(svg, "feConvolveMatrix");
      kernel.setAttribute("order", "3");
      kernel.setAttribute("kernelMatrix", [0, weight, 0, weight, 1 - 4 * weight, weight, 0, weight, 0].join(" "));
      kernel.setAttribute("edgeMode", "duplicate");
      kernel.setAttribute("preserveAlpha", "true");
      filter.append(kernel);
      if (magnitude > 1) {
        const blur = document.createElementNS(svg, "feGaussianBlur");
        blur.setAttribute("stdDeviation", String((magnitude - 1) * .45));
        blur.setAttribute("edgeMode", "duplicate");
        filter.append(blur);
      }
    }
    byId("enhance-filters").append(filter);
    return id;
  }

  function setEnhancement(surface, step) {
    if (Number(surface.dataset.enhance ?? 0) === step) return;
    if (step === 0) {
      delete surface.dataset.enhance;
      surface.style.removeProperty("--enhancement-filter");
    } else {
      const id = enhancementFilter(step);
      surface.dataset.enhance = String(step);
      surface.style.setProperty("--enhancement-filter", "url(#" + id + ")");
    }
    displayBySurface.get(surface).enhancement.textContent = "IE " + (step / 4).toFixed(2);
  }

  function changeViewport(change, surface = activeSurface) {
    if (!core.getImage(surface)) return;
    const settings = core.getViewport(surface);
    change(settings);
    core.setViewport(surface, settings);
  }

  function updateWindowPresetLabel() {
    const settings = windowPresetMenu.disabled ? null : core.getViewport(activeSurface);
    let selected = "";
    let inverted = false;
    if (settings) {
      const image = core.getImage(activeSurface);
      const initial = core.getDefaultViewportForImage(activeSurface, image);
      inverted = Boolean(settings.invert) !== Boolean(initial.invert);
      if (settings.voi.windowCenter === initial.voi.windowCenter &&
          settings.voi.windowWidth === initial.voi.windowWidth && settings.voiLUT === initial.voiLUT) {
        selected = "1";
      } else if (!settings.voiLUT) {
        for (const [key, { center, width }] of windowPresets) {
          if (settings.voi.windowCenter === center && settings.voi.windowWidth === width) {
            selected = key;
            break;
          }
        }
      }
    }
    byId("invert").setAttribute("aria-pressed", inverted);
    // Without an image the box already says what a study opens with.
    const label = windowPresets.get(selected || (settings ? "" : "1"))?.name ?? "Custom";
    if (label === windowPresetMenu.firstElementChild.textContent && selected === displayedPreset) return;
    displayedPreset = selected;
    windowPresetMenu.firstElementChild.textContent = label;
    for (const button of presetOptions.children) button.setAttribute("aria-pressed", String(button.dataset.preset === selected));
  }

  let windowDrag;
  let lastWindowDragAt = -Infinity;
  function dragWindowLevel(source, dx, dy) {
    if (!dx && !dy) return;
    if (windowDrag && windowDrag.source !== source) {
      cancelAnimationFrame(windowDrag.frame);
      if (core.getImage(windowDrag.source) === windowDrag.image) applyWindowDrag(windowDrag.source, windowDrag.dx, windowDrag.dy);
      windowDrag = undefined;
    }
    if (windowDrag) {
      windowDrag.dx += dx;
      windowDrag.dy += dy;
      return;
    }
    windowDrag = { source, dx, dy, image: core.getImage(source) };
    function flush(timestamp) {
      if (timestamp - lastWindowDragAt < (effectiveProfile?.frameMs ?? 16) - 1) {
        windowDrag.frame = requestAnimationFrame(flush);
        return;
      }
      const request = windowDrag;
      windowDrag = undefined;
      lastWindowDragAt = timestamp;
      if (core.getImage(request.source) === request.image) applyWindowDrag(request.source, request.dx, request.dy);
    }
    windowDrag.frame = requestAnimationFrame(flush);
  }

  function applyWindowDrag(source, dx, dy) {
    if (!dx && !dy) return;
    const image = core.getImage(source);
    if (!image) return;
    const { voi } = core.getViewport(source);
    const windowWidth = Math.max(1, voi.windowWidth + dx * 3);
    const windowCenter = voi.windowCenter + dy * 3;
    const visibleSurfaces = gridPanes.has(source.id) ? gridSurfaces : mprSurfaces;
    for (const surface of visibleSurfaces) {
      if (surface !== source && (image.color || surface.closest(".pane").hidden ||
          !surface.classList.contains("has-image") || core.getImage(surface)?.color ||
          Boolean(image.uncalibratedCt) !== Boolean(core.getImage(surface)?.uncalibratedCt))) continue;
      const target = core.getViewport(surface);
      if (target.voi.windowWidth === windowWidth && target.voi.windowCenter === windowCenter && !target.voiLUT) continue;
      changeViewport(settings => {
        settings.voi.windowWidth = windowWidth;
        settings.voi.windowCenter = windowCenter;
        settings.voiLUT = undefined;
      }, surface);
    }
    updateWindowPresetLabel();
  }

  function applyWindowPreset(key) {
    const preset = windowPresets.get(key);
    if (!preset || windowPresetMenu.disabled) return false;
    const image = core.getImage(activeSurface);
    if (!image || image.color) return false;
    for (const surface of volume || mprCuts ? mprSurfaces.filter(core.getImage) : [activeSurface]) {
      changeViewport(settings => {
        if (key === "1") {
          const initial = core.getDefaultViewportForImage(surface, core.getImage(surface));
          settings.voi = { ...initial.voi };
          settings.voiLUT = initial.voiLUT;
        } else {
          settings.voi.windowCenter = preset.center;
          settings.voi.windowWidth = preset.width;
          settings.voiLUT = undefined;
        }
      }, surface);
    }
    updateWindowPresetLabel();
    return true;
  }

  function comparisonTransformSurfaces(surface) {
    const targets = [surface];
    if (!comparison || syncScroll.getAttribute("aria-pressed") !== "true") return targets;
    const source = gridPanes.get(surface.id);
    const sourceColumn = comparison.byPane.get(source);
    if (!sourceColumn) return targets;
    const slot = sourceColumn.states.indexOf(source);
    for (const column of comparison.columns) {
      if (column === sourceColumn) continue;
      const target = column.states[slot];
      if (target?.view !== source.view || !target.surface.classList.contains("has-image") ||
          target.surface.closest(".pane").hidden) continue;
      targets.push(target.surface);
    }
    return targets;
  }

  function changeComparisonTransform(surface, change) {
    for (const target of comparisonTransformSurfaces(surface)) changeViewport(change, target);
  }

  const zoomAnimations = new WeakMap();
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

  function zoomViewport(surface, factor, animate = false) {
    const smooth = animate && !reducedMotion.matches;
    const layout = comparison;
    const started = performance.now();
    for (const target of comparisonTransformSurfaces(surface)) {
      const previous = zoomAnimations.get(target);
      cancelAnimationFrame(previous?.frame);
      zoomAnimations.delete(target);
      const image = core.getImage(target);
      if (!image) continue;
      const grid = gridPanes.get(target.id);
      const group = grid?.group;
      const start = core.getViewport(target).scale;
      const base = smooth && previous?.image === image ? previous.end : start;
      const end = Math.max(.05, Math.min(30, base * factor));
      if (!smooth || start === end) {
        changeViewport(settings => { settings.scale = end; }, target);
        continue;
      }
      const animation = { image, end, frame: null };
      function draw(now) {
        if (comparison !== layout || target.closest(".pane").hidden ||
            !core.getEnabledElements().some(entry => entry.element === target) ||
            (grid ? grid.group !== group : core.getImage(target) !== image) ||
            (target !== surface && syncScroll.getAttribute("aria-pressed") !== "true")) {
          zoomAnimations.delete(target);
          return;
        }
        const progress = Math.min(1, (now - started) / 160);
        const eased = 1 - (1 - progress) ** 3;
        changeViewport(settings => { settings.scale = progress === 1 ? end : start * (end / start) ** eased; }, target);
        if (progress < 1) animation.frame = requestAnimationFrame(draw);
        else zoomAnimations.delete(target);
      }
      zoomAnimations.set(target, animation);
      animation.frame = requestAnimationFrame(draw);
    }
  }

  function zoomByDrag(surface, dy, animate = false) {
    if (dy) zoomViewport(surface, Math.exp(-dy / 120), animate);
  }

  function queueDragZoom(gesture, dy) {
    gesture.zoomDelta = (gesture.zoomDelta || 0) + dy;
    if (gesture.zoomFrame) return;
    gesture.zoomFrame = requestAnimationFrame(() => flushDragZoom(gesture));
  }

  function flushDragZoom(gesture) {
    cancelAnimationFrame(gesture.zoomFrame);
    gesture.zoomFrame = null;
    zoomByDrag(gesture.surface, gesture.zoomDelta);
    gesture.zoomDelta = 0;
  }

  function resetMpr() {
    resetMprState();
    resetMprLayout();
  }

  // The old image stays on screen until the next series' first image is ready. Changing the
  // panes before then would stretch it, so the layout waits for that image.
  let seriesLayoutPending = false;
  function applySeriesLayout() {
    if (!seriesLayoutPending) return;
    resetMprLayout();
    if (receivingMprSeries() || activeMprGroup()) setMprLayout(true);
    core.resize(viewport);
  }

  function resetMprState() {
    const place = stackItems.length && seriesPlaces.get(displayedSeriesKey(stackItems[0]));
    if (place && (volume || previewVolume || mprCuts)) {
      place.planes = { coronal: { index: positions.coronal }, sagittal: { index: positions.sagittal } };
    }
    restoredPlanes = undefined;
    exitVolumeRendering();
    setLoading("mpr");
    firstImagePending = false;
    alignmentStatus.textContent = "";
    volume = null;
    mprThreads.release();
    mprGpu.release();
    projectionMode = "slice";
    thicknessOverrides.clear();
    previewVolume = null;
    stopMprCuts();
    currentGeometry = null;
    volumeLoading = false;
    mprMessage = "";
    crosshair = null;
    oblique = null;
    byId("reset-planes").disabled = true;
    if (dragging) dragging = undefined;
    activeSurface = viewport;
  }

  function resetMprLayout() {
    seriesLayoutPending = false;
    // The other planes stay usable until they are cleared here.
    if (dragging) dragging = undefined;
    activeSurface = viewport;
    setPacsMprPlaceholder(false);
    mprSurfaces.map(surface => surface.closest(".pane")).forEach((pane, i) => {
      pane.classList.toggle("pane-main", i === 0);
      pane.style.order = "";
      const label = pane.querySelector(".plane-label");
      label.textContent = planeName(pane.dataset.plane);
      label.hidden = true;
    });
    setMprLayout(false);
    mprSurfaces.slice(1).forEach(surface => {
      if (core.getEnabledElements().some(entry => entry.element === surface)) core.disable(surface);
    });
    mprSurfaces.forEach(drawMeasurements);
  }

  function setExpandedPane(target) {
    dropZone.querySelector(".is-expanded-pane")?.classList.remove("is-expanded-pane");
    dropZone.toggleAttribute("data-pane-expanded", Boolean(target));
    target?.classList.add("is-expanded-pane");
  }

  function setMprLayout(visible) {
    if (!visible) setExpandedPane(null);
    dropZone.classList.toggle("mpr", visible);
    byId("toggle-mpr").setAttribute("aria-pressed", String(visible));
    mprSurfaces.forEach(surface => { surface.closest(".pane").querySelector(".plane-label").hidden = !visible; });
  }

  function planeLength(plane) {
    const ready = volume || previewVolume || mprCuts;
    return ready ? (plane === "coronal" ? ready.geometry.rows : ready.geometry.cols) : 0;
  }

  function planeName(plane) {
    return plane[0].toUpperCase() + plane.slice(1);
  }

  function drawMprPanes(incomplete) {
    for (const surface of mprSurfaces.slice(1)) {
      const pane = surface.closest(".pane");
      const plane = pane.dataset.plane;
      const enabled = core.getEnabledElements().some(entry => entry.element === surface);
      if (!enabled) {
        core.enable(surface);
        positions[plane] = savedIndex(restoredPlanes?.[plane], [], planeLength(plane), Math.floor(planeLength(plane) / 2));
      }
      pane.querySelector(".plane-label").textContent = planeName(plane) + (incomplete ? " · Preview" : "");
      showReformat(plane, enabled);
      if (!enabled && core.getImage(surface)) restoreViewport(surface, restoredPlanes?.[plane]);
    }
    updateControls(!!core.getImage(activeSurface));
  }

  function clearMprCache() {
    const freed = keptVolumeBytes();
    completedVolumes.clear();
    if (desktopMemory && freed) {
      // A comparison may start before the memory is measured again. It gets the usual share of what this frees.
      comparisonBudget = Math.min(1280 * mib, comparisonBudget + freed * .4);
      volumesDropped = true;
    }
    for (const job of mprJobs.values()) job.resume?.();
    mprJobs.clear();
  }

  function activeMprGroup() {
    return preferMpr && !gridLayout && currentGeometry && series.value !== "" ? groups[Number(series.value)] : null;
  }

  function setPacsMprPlaceholder(visible) {
    if (pacsMprPlaceholder === visible) return;
    pacsMprPlaceholder = visible;
    dropZone.classList.toggle("pacs-mpr-placeholder", visible);
    updateLoadingPanel();
  }

  // Once MPR is on screen, the series after it is prepared too, and then the one before it, so that they open at once.
  // With memory to spare the others follow, nearest first.
  let nextMprGroup;
  let nextMprTimer;
  function scheduleNextMpr(delay = 300) {
    clearTimeout(nextMprTimer);
    if (desktopMemory) nextMprTimer = setTimeout(prepareNextMpr, delay);
  }

  async function prepareNextMpr() {
    const active = activeMprGroup();
    if (!active || !volume || volumeRenderJob || comparison) return;
    if (document.hidden || importing || dragging || mprJobs.size || performance.now() - lastSliceRequest < 300) return scheduleNextMpr(500);
    // Volumes that were dropped take up memory until the browser engine cleans up.
    await (volumesDropped ? reclaimMemory() : refreshCacheBudget());
    if (activeMprGroup() !== active || !volume || mprJobs.size) return scheduleNextMpr(500);
    const listed = [...seriesList.querySelectorAll("button[data-series-group]")]
      .map(button => groups[Number(button.dataset.seriesGroup)]).filter(group => group && visibleSeries(group));
    const position = listed.indexOf(active);
    const nearby = effectiveProfile.prepareAll ? listed.length - 1 : 1;
    const steps = Array.from({ length: nearby }, (_, i) => [i + 1, -i - 1]).flat();
    for (const step of steps) {
      const group = position < 0 ? undefined : listed[position + step];
      if (!group || completedVolumes.has(group) || isJoinedSeries(group) || !usesMprByDefault(group)) continue;
      // Only the next series is worth dropping another for.
      if (step !== 1 && completedVolumes.size >= maxRetainedVolumes) continue;
      if (pacsLoadingStudies.has(value(group[0], "0020000D")) && !seriesReceived(group)) return scheduleNextMpr(1000);
      const { geometry } = orderSeries(group);
      if (!geometry) continue;
      const bytes = estimatedMprBytes(geometry);
      // Series farther away only get as much memory as stays free for other programs.
      if (Math.abs(step) > 1 && keptVolumeBytes() + bytes > effectiveProfile.spare) continue;
      if (bytes > spareForVolumes()) {
        if (step !== 1 || !spareForVolumes() || completedVolumes.size < 2) continue;
        // Make room by dropping the series that was read longest ago, then look again.
        trimRetainedVolumes(bytes);
        return scheduleNextMpr(0);
      }
      nextMprGroup = step === 1 ? group : undefined;
      mprJobs.set(group, { group, geometry, count: 0, preview: null });
      void runNextMprJob();
      return scheduleNextMpr(500);
    }
  }

  function displayReadyMpr(ready) {
    stopMprCuts();
    scheduleNextMpr();
    volume = ready;
    previewVolume = null;
    mprMessage = "";
    setPacsMprPlaceholder(false);
    drawMprPanes(false);
    if (crosshairEnabled) centerCrosshair();
    core.resize(viewport);
    updateControls(!!core.getImage(activeSurface));
    reportTools();
  }

  function showMprJobProgress(job) {
    // On-demand views stay as they are until the full volume replaces them.
    if (mprCuts) return;
    mprMessage = runningMprJob === job
      ? "Building MPR · " + job.count + " / " + job.geometry.items.length : "MPR queued…";
    setLoading("mpr", mprMessage, job.count, job.geometry.items.length);
    if (!pacsMprPlaceholder && job.preview && previewVolume !== job.preview) {
      previewVolume = job.preview;
      drawMprPanes(true);
    }
    reportTools();
  }

  function receivingMprSeries() {
    const selected = series.value === "" ? null : groups[Number(series.value)];
    return preferMpr && !gridLayout && selected && !isJoinedSeries(selected) &&
      pacsLoadingStudies.has(value(selected[0], "0020000D")) && !seriesReceived(selected);
  }

  function prepareMpr(keepLoadingPanes = false) {
    if (receivingMprSeries()) {
      setMprLayout(true);
      setPacsMprPlaceholder(true);
      return;
    }
    const group = activeMprGroup();
    if (!group || volumeLoading || volume || mprCuts) {
      if (pacsMprPlaceholder && !volumeLoading) {
        setPacsMprPlaceholder(false);
        if (!volume && !mprCuts) setMprLayout(false);
      }
      return;
    }
    if (keepLoadingPanes) setPacsMprPlaceholder(true);
    setMprLayout(true);
    const retained = completedVolumes.get(group);
    if (retained) {
      completedVolumes.delete(group);
      completedVolumes.set(group, retained);
      displayReadyMpr(retained.volume);
      runNextMprJob();
      return;
    }
    const job = mprJobs.get(group) ?? { group, geometry: currentGeometry, count: 0, preview: null };
    mprJobs.set(group, job);
    volumeLoading = true;
    showMprJobProgress(job);
    runNextMprJob();
  }

  // The slices on screen next come first, so scrolling rarely has to wait for one while MPR is being built.
  function nextSlicesToRead(waiting, count) {
    const items = [...waiting];
    const from = new Map(stackItems.map((item, position) => [item, position]));
    if (!from.has(items[0])) return items.slice(0, count);
    const distance = item => {
      const ahead = (from.get(item) - index) * stackScrollDirection;
      return ahead < 0 ? ahead * -3 : ahead;
    };
    return items.sort((a, b) => distance(a) - distance(b)).slice(0, count);
  }

  // Requests for a series at once. A PC with few cores, or short of memory, has nothing to spare for more than one.
  function seriesReaders() {
    return effectiveProfile?.readers ?? 1;
  }

  // Slices of a series, read many at a time. The volume uses their memory as it is. Slices that need a decoder, or that
  // are not in PACSman's cache, are left out and then read one by one.
  async function readSeriesAtOnce(items, slices, isCurrent, checkpoint, progress) {
    const { readCachedSlices, dicomHeaders } = window.pacsmanDesktop ?? {};
    if (!readCachedSlices || !items.length || !dicomHeaders?.(desktopImageId(items[0]))) return slices;
    try {
      const waiting = new Set(items);
      // At most about 16 MB in one reply, as several can be in memory at once.
      const count = Math.max(1, Math.min(32, Math.floor(16 * mib / (Number(value(items[0], "00280010")) * Number(value(items[0], "00280011")) * 2))));
      const reading = new Set();
      let failed;
      while (waiting.size) {
        if (checkpoint) await checkpoint();
        if (failed || !isCurrent()) break;
        // The first few show whether the series needs a decoder.
        const first = waiting.size === items.length;
        const wanted = nextSlicesToRead(waiting, first ? Math.min(8, count) : count);
        wanted.forEach(item => waiting.delete(item));
        const request = readCachedSlices(wanted.map(item => desktopImageId(item).replace(/^wadouri:/, ""))).then(found => {
          wanted.forEach((item, i) => {
            const slice = keepReadSlice(found[i], item);
            if (slice) slices.set(item, slice);
          });
          progress(slices.size);
        }).catch(() => { failed = true; }).finally(() => reading.delete(request));
        reading.add(request);
        if (first || reading.size >= seriesReaders()) await Promise.race(reading);
        if (!slices.size) break;
      }
      if (isCurrent()) await Promise.all(reading);
    } catch { /* The slices that are missing are read one by one, which also reports what is wrong. */ }
    return slices;
  }

  async function runNextMprJob() {
    if (runningMprJob || !mprJobs.size) return;
    const active = activeMprGroup();
    const job = mprJobs.get(active) ?? [...mprJobs.values()].at(-1);
    // A series that is not on screen may not push out one that was. Only the next one in the list may.
    if (desktopMemory && job.group !== active && job.group !== nextMprGroup && completedVolumes.size >= maxRetainedVolumes) {
      mprJobs.delete(job.group);
      if (job.resume) job.resume();
      else runNextMprJob();
      return;
    }
    if (job.resume) {
      runningMprJob = job;
      const resume = job.resume;
      job.resume = null;
      if (job.group === active) showMprJobProgress(job);
      resume();
      return;
    }
    const { group, geometry } = job;
    const fullBytes = estimatedMprBytes(geometry);
    runningMprJob = job;
    if (desktopMemory && group === active) {
      // Finish the in-flight decode. The preloader sees runningMprJob and won't start another.
      await backgroundDecode?.catch(() => {});
      if (mprJobs.get(group) === job && activeMprGroup() === group) {
        releaseInactivePreloads(group);
        await refreshCacheBudget();
        trimRetainedVolumes(fullBytes + reservedMprBytes());
        if (fullBytes > comparisonBudget + (keptSlices?.bytes ?? 0)) await reclaimMemory();
      }
      if (mprJobs.get(group) !== job || activeMprGroup() !== group) {
        if (runningMprJob === job) runningMprJob = null;
        runNextMprJob();
        return;
      }
    }
    // Memory already holding this series' slices becomes part of the volume.
    const kept = group === active && keptSlices?.key === displayedSeriesKey(group[0]) ? keptSlices : undefined;
    const residentBudget = !desktopMemory ? volumeBudget
      : group === active ? comparisonBudget + (kept?.bytes ?? 0) : spareForVolumes();
    const budget = residentBudget + (desktopMemory && group === active
      ? Math.max(0, Math.min(fullBytes - residentBudget, decodedBudget - 16 * mib)) : 0);
    const estimate = Math.min(budget, fullBytes);
    const reserved = reservedMprBytes();
    if (desktopMemory && group !== active && fullBytes + reserved > budget) {
      mprJobs.delete(group);
      runningMprJob = null;
      runNextMprJob();
      return;
    }
    const retainedBytes = trimRetainedVolumes(estimate + reserved);
    if (!desktopMemory && group !== active && retainedBytes + reserved + estimate > budget) {
      runningMprJob = null;
      return;
    }

    // Without memory pressure the desktop budget already leaves out the volumes that are kept.
    const charged = spareForVolumes() ? 0 : retainedBytes;
    const allowedBytes = Math.max(0, budget - charged - reserved);
    if (group === active && fullBytes > allowedBytes) {
      mprJobs.delete(group);
      runningMprJob = null;
      if (!mprCuts) startMprCuts(geometry, allowedBytes);
      runNextMprJob();
      return;
    }
    job.reservedBytes = Math.min(allowedBytes, estimate);
    job.borrowedCache = budget - residentBudget;
    if (job.borrowedCache) core.imageCache.setMaximumSizeBytes(decodedBudget - job.borrowedCache);
    async function waitForPriority() {
      // A series prepared ahead waits while the one on screen is scrolled or dragged.
      while (current() && !visible() && !mprJobs.has(activeMprGroup()) && (dragging || performance.now() - lastSliceRequest < 300)) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      if (!current()) return;
      const next = mprJobs.get(activeMprGroup());
      if (!next || next === job) return;
      const required = reservedMprBytes() + (next.reservedBytes ?? estimatedMprBytes(next.geometry));
      if (required > Math.max(volumeBudget, spareForVolumes()) || job.borrowedCache) {
        // Resume from a fresh build if keeping both volumes would exceed the budget.
        mprJobs.set(group, { group, geometry, count: 0, preview: null });
        return;
      }
      await new Promise(resolve => {
        job.resume = resolve;
        runningMprJob = null;
        runNextMprJob();
      });
    }
    const current = () => mprJobs.get(group) === job;
    const visible = () => current() && activeMprGroup() === group;
    const resources = geometry.items.map(item => desktopMemory ? { id: desktopImageId(item) } : openImage(item));
    const loadSlice = id => {
      const cached = desktopMemory && core.imageCache.getImageLoadObject(id);
      if (!cached) return loadSliceImage(id);
      // The volume keeps its own copy, so give the cached slice back as soon as it is copied.
      return { promise: cached.promise, decache: () => {
        if (core.imageCache.getImageLoadObject(id) === cached) core.imageCache.removeImageLoadObject(id);
      } };
    };
    try {
      if (visible()) showMprJobProgress(job);
      const read = await readSeriesAtOnce(geometry.items.filter(item => !kept?.slices.has(item)), job.read = new Map(), current, waitForPriority, count => {
        job.count = count + (kept?.slices.size ?? 0);
        if (visible()) showMprJobProgress(job);
      });
      const ready = await readMprVolume(loadSlice, geometry, resources.map(item => item.id),
        current, (count, _, preview) => {
          job.count = Math.max(job.count, count);
          // Redrawing the other planes would delay the axial pane while it is scrolling.
          if (preview && (!job.preview || performance.now() - lastAxialRequest >= 1000)) {
            job.preview = preview;
            if (visible()) {
              previewVolume = null;
              showMprJobProgress(job);
            }
          } else if (visible() && performance.now() - mprProgressAt >= 100) showMprJobProgress(job);
        }, allowedBytes, mprConcurrency, waitForPriority, item => kept?.slices.get(item) ?? read.get(item));
      if (!current() || !ready) return;
      if (kept && keptSlices === kept) keptSlices = undefined;
      completedVolumes.set(group, {
        volume: ready,
        bytes: ready.slices.reduce((sum, slice) => sum + slice.pixels.byteLength, 0),
        borrowedCache: job.borrowedCache,
      });
      if (visible()) displayReadyMpr(ready);
    } catch (error) {
      if (visible() && !mprCuts) {
        if (imageErrorDetails(error).kind === "memory") startMprCuts(geometry, allowedBytes / 2);
        else showStackAfterMprError(geometry, error);
      }
    } finally {
      resources.forEach(resource => { if (resource.url) URL.revokeObjectURL(resource.url); });
      if (visible()) {
        volumeLoading = false;
        setLoading("mpr");
      }
      if (current()) mprJobs.delete(group);
      if (runningMprJob === job) runningMprJob = null;
      if (job.borrowedCache) core.imageCache.setMaximumSizeBytes(Math.max(16 * mib, decodedBudget - borrowedCacheBytes()));
      runNextMprJob();
    }
  }

  function showStackAfterMprError(geometry, error) {
    resetMpr();
    currentGeometry = geometry;
    if (performanceLogging) recordPerformance("slice-error", { stage: "mpr", ...imageErrorDetails(error) });
    if (core.getImage(viewport) && viewport.classList.contains("has-image")) {
      core.resize(viewport);
      mprMessage = imageErrorDetails(error).kind === "memory"
        ? "MPR reached the full-resolution memory limit. Showing the original stack."
        : "MPR could not be built. Showing the original stack.";
      reportTools();
    } else {
      void recoverOriginalStack();
    }
  }

  // Decoded-cache memory lent to a volume stays lent for as long as that volume is kept.
  function borrowedCacheBytes() {
    return Math.max(runningMprJob?.borrowedCache || 0,
      ...[...completedVolumes.values()].map(retained => retained.borrowedCache || 0));
  }

  let mprCutSerial = 0;

  function startMprCuts(geometry, budget) {
    stopMprCuts();
    mprCuts = {
      geometry, depth: geometry.items.length, cuts: new Map(), directions: {}, reading: null, timer: null,
      budget: Math.max(64 * mib, Math.min(512 * mib, budget)),
    };
    if (desktopMemory) mprCuts.upgradeTimer = setTimeout(replaceMprCuts, 5000, mprCuts);
    if (performanceLogging) recordPerformance("mpr-on-demand", { images: mprCuts.depth, cutBudgetBytes: mprCuts.budget });
    previewVolume = null;
    volumeLoading = false;
    mprMessage = "";
    setPacsMprPlaceholder(false);
    setLoading("mpr", "Preparing MPR…", 0, mprCuts.depth);
    drawMprPanes(false);
    labelMprCuts();
    if (crosshairEnabled) centerCrosshair();
    core.resize(viewport);
    updateControls(!!core.getImage(activeSurface));
    reportTools();
  }

  function labelMprCuts(percent) {
    for (const surface of mprSurfaces.slice(1)) {
      const pane = surface.closest(".pane");
      pane.querySelector(".plane-label").textContent = planeName(pane.dataset.plane) +
        (percent !== undefined && pendingDraws.has(surface) ? " · " + percent + "%" : " · On demand");
    }
  }

  // On-demand views read the series again and again. Once there is enough free memory, build the full volume instead.
  async function replaceMprCuts(source) {
    if (mprCuts !== source) return;
    const group = activeMprGroup();
    const busy = () => mprCuts !== source || activeMprGroup() !== group || source.reading || dragging || document.hidden ||
      importing || mprJobs.size || performance.now() - lastSliceRequest < 1000;
    if (group && !busy()) {
      await refreshCacheBudget();
      if (!busy() && estimatedMprBytes(source.geometry) <= spareForVolumes()) {
        mprJobs.set(group, { group, geometry: source.geometry, count: 0, preview: null });
        void runNextMprJob();
      }
    }
    if (mprCuts === source) source.upgradeTimer = setTimeout(replaceMprCuts, 5000, source);
  }

  function stopMprCuts() {
    if (!mprCuts) return;
    clearTimeout(mprCuts.timer);
    clearTimeout(mprCuts.upgradeTimer);
    mprCuts = null;
    mprSurfaces.slice(1).forEach(surface => setPendingDraw(surface));
  }

  function showMprCut(surface, plane) {
    const cut = mprCuts.cuts.get(plane + ":" + positions[plane]);
    if (cut) {
      const settings = core.getImage(surface) ? core.getViewport(surface) : undefined;
      presentImage(surface, cut, settings);
      if (!settings) {
        core.reset(surface);
        restoreViewport(surface, restoredPlanes?.[plane]);
      }
      surface.classList.add("has-image");
    } else {
      // The pane still shows the previous cut, so mark it and block measuring until the new one arrives.
      setPendingDraw(surface, { cut: true });
    }
    drawMeasurements(surface);
  }

  function planNextMprCuts(source) {
    const { rows, cols } = source.geometry;
    const views = ["coronal", "sagittal"].map(plane => ({
      plane, position: positions[plane], length: plane === "coronal" ? rows : cols,
      direction: source.directions[plane] ?? 0, cutBytes: (plane === "coronal" ? cols : rows) * source.depth * 2,
    }));
    return planMprCuts(views, source.cuts, source.budget / 2);
  }

  function scheduleMprCuts() {
    const source = mprCuts;
    const missing = ["coronal", "sagittal"].map(plane => plane + ":" + positions[plane])
      .filter(key => !source.cuts.has(key));
    if (source.reading) {
      if (missing.every(key => source.reading.keys.has(key))) return;
      source.reading.cancelled = true;
    }
    clearTimeout(source.timer);
    source.timer = setTimeout(readMprCuts, source.cuts.size ? 120 : 0, source);
  }

  async function readMprCuts(source) {
    // A cancelled pass schedules the next one when its last decode has finished.
    if (mprCuts !== source || source.reading) return;
    const batch = planNextMprCuts(source);
    if (!batch.length) return;
    const reading = source.reading = { keys: new Set(batch.map(({ plane, index }) => plane + ":" + index)), cancelled: false };
    const { urgent } = batch[0];
    const { rows, cols } = source.geometry;
    let bytes = batch.reduce((sum, { plane }) => sum + (plane === "coronal" ? cols : rows) * source.depth * 2, 0);
    // Free the cuts farthest from view first, so both sets together stay inside the budget.
    const distance = key => {
      const [plane, index] = key.split(":");
      return Math.abs(index - positions[plane]);
    };
    const kept = [...source.cuts].sort(([a], [b]) => distance(a) - distance(b));
    for (const [key, image] of kept) {
      bytes += image.sizeInBytes;
      if (bytes > source.budget && distance(key)) source.cuts.delete(key);
    }
    const current = () => mprCuts === source && !reading.cancelled;
    const resources = source.geometry.items.map(item => desktopMemory ? { id: desktopImageId(item) } : openImage(item));
    const itemsById = new Map(resources.map(({ id }, i) => [id, source.geometry.items[i]]));
    const load = id => {
      // Slices kept while the study arrived did not all fit, but those that did need no second read.
      const item = itemsById.get(id);
      const kept = keptSlices?.slices.get(item);
      if (kept) return { promise: Promise.resolve(keptSliceImage(item, kept, id)) };
      const cached = desktopMemory && core.imageCache.getImageLoadObject(id);
      return cached ? { promise: cached.promise } : loadSliceImage(id);
    };
    let failure;
    try {
      const cuts = await readComparisonCuts(load, source.geometry, resources.map(item => item.id), batch, current, (done, total) => {
        if (loading.has("mpr")) setLoading("mpr", "Preparing MPR…", done, total);
        else if (urgent) labelMprCuts(Math.round(done / total * 100));
      }, mprConcurrency, () => yieldToAxialScroll(current));
      if (cuts && current()) {
        const serial = ++mprCutSerial;
        for (const { plane, index, image } of cuts) {
          source.cuts.set(plane + ":" + index, { ...image, imageId: "mpr-cut:" + serial + ":" + plane + ":" + index });
        }
      }
    } catch (error) {
      failure = error;
    } finally {
      resources.forEach(resource => { if (resource.url) URL.revokeObjectURL(resource.url); });
      source.reading = null;
    }
    if (mprCuts !== source) return;
    if (failure && !reading.cancelled) {
      showStackAfterMprError(source.geometry, failure);
      return;
    }
    if (!reading.cancelled) {
      setLoading("mpr");
      for (const surface of mprSurfaces.slice(1)) {
        const plane = surface.closest(".pane").dataset.plane;
        if (pendingDraws.has(surface) && source.cuts.has(plane + ":" + positions[plane])) showMprCut(surface, plane);
      }
      labelMprCuts();
      updateControls(!!core.getImage(activeSurface));
      reportTools();
    }
    scheduleMprCuts();
  }

  function estimatedMprBytes(geometry) {
    const bits = Number(value(geometry.items[0], "00280100")) || 16;
    return geometry.rows * geometry.cols * geometry.items.length * Math.ceil(bits / 8);
  }

  function reservedMprBytes() {
    return [...mprJobs.values()].reduce((sum, job) => sum + (job.reservedBytes ?? 0), 0);
  }

  // Memory that more volumes can take before Windows runs short, when PACSman would drop them again. 0 if it is short now.
  function spareForVolumes() {
    if (!desktopMemory || !effectiveProfile) return 0;
    return Math.max(0, Math.min(comparisonBudget, effectiveProfile.spare - 128 * mib));
  }

  function keptVolumeBytes() {
    return [...completedVolumes.values()].reduce((sum, entry) => sum + entry.bytes, 0);
  }

  let volumesDropped = false;
  function trimRetainedVolumes(incomingBytes = 0) {
    let retainedBytes = keptVolumeBytes();
    // On the desktop this is what is free beside the volumes already kept, so dropping one adds to it.
    let free = spareForVolumes();
    for (const [key, retained] of completedVolumes) {
      if (completedVolumes.size + Number(incomingBytes > 0) <= maxRetainedVolumes &&
          (retainedBytes + incomingBytes <= volumeBudget || incomingBytes <= free)) break;
      if (retained.volume === volume) continue;
      retainedBytes -= retained.bytes;
      if (free) free += retained.bytes;
      volumesDropped = true;
      completedVolumes.delete(key);
    }
    return retainedBytes;
  }

  function showReformat(plane, preserve = true) {
    const surface = byId(plane);
    if (mprCuts) {
      showMprCut(surface, plane);
      scheduleMprCuts();
      return;
    }
    const ready = volume || previewVolume;
    if (!ready) return;
    const settings = preserve && core.getImage(surface) ? core.getViewport(surface) : undefined;
    const { slab } = thicknessFor(surface);
    const image = slab
      ? mprSlabImage(volume, plane, positions[plane], projectionMode, slab)
      : mprImage(ready, plane, positions[plane]);
    presentImage(surface, image, settings);
    if (!settings) core.reset(surface);
    surface.classList.add("has-image");
    drawMeasurements(surface);
  }

  function reportTools() {
    if (comparison) {
      imageStatus.textContent = "";
      return;
    }
    imageStatus.textContent = loading.has("mpr") && !volume ? "" : mprMessage;
  }

  function step(surface, delta, immediate = false) {
    // Before a series' first image is up, a scroll step would replace it and leave MPR unbuilt.
    if (!gridPanes.has(surface.id) && seriesLayoutPending && activeMprGroup()) return;
    lastSliceRequest = performance.now();
    if (performanceLogging) {
      const previous = core.getImage(surface);
      const pending = scrollTrace.get(surface);
      const current = pending && pending.previous === previous && lastSliceRequest - pending.at < 1000;
      scrollTrace.set(surface, { at: lastSliceRequest, previous, count: current ? pending.count + 1 : 1 });
    }
    const grid = gridPanes.get(surface.id);
    if (grid) {
      if (comparison) { stepComparison(grid, delta); return; }
      const target = Math.max(0, Math.min(gridLength(grid) - 1, grid.index + delta));
      if (target !== grid.index) showGridSlice(grid, target);
      return;
    }
    const plane = surface.closest(".pane").dataset.plane;
    if (oblique) {
      const spacing = Math.min(...volume.geometry.spacing, volume.geometry.dz);
      moveOblique(oblique.views[plane].n.map(value => value * spacing * delta), surface);
      return;
    }
    if (plane === "axial") {
      if (stack.length) show(Math.max(0, Math.min(stack.length - 1, index + delta)), true, undefined, immediate);
      if (crosshair) crosshair.z = index;
    } else if (volume || previewVolume || mprCuts) {
      if (mprCuts) mprCuts.directions[plane] = Math.sign(delta);
      positions[plane] = Math.max(0, Math.min(planeLength(plane) - 1, positions[plane] + delta));
      if (crosshair) crosshair[plane === "coronal" ? "y" : "x"] = positions[plane];
      showReformat(plane);
      updateControls(true);
    }
    if (crosshair) mprSurfaces.forEach(drawMeasurements);
  }

  // Space scrolls the active pane by itself: axial slices from head to toe, then again from the head.
  const autoScrollInterval = 100;
  const autoScrollEndPause = 600;
  let autoScroll = null;

  // Which way autoscroll goes, and how many steps are left that way and behind it.
  function autoScrollRange(surface) {
    const grid = gridPanes.get(surface.id);
    const column = comparison?.byPane.get(grid);
    const plane = grid ? grid.view : surface.closest(".pane").dataset.plane;
    const frame = grid ? column?.oblique : oblique;
    if (frame) {
      const { geometry, depth } = (grid ? column : { volume }).volume;
      const normal = frame.views[plane].n;
      const spacing = grid ? Math.abs(planeCoordinate(grid)[1]) : Math.min(...geometry.spacing, geometry.dz);
      const direction = plane === "axial" ? (normal[2] < 0 ? 1 : -1) : Math.sign(planeCoordinate({ geometry, view: plane })[1]) || 1;
      const extent = [(geometry.cols - 1) * geometry.spacing[1], (geometry.rows - 1) * geometry.spacing[0], (depth - 1) * geometry.dz];
      const steps = sign => Math.max(0, Math.floor(1e-6 + Math.min(...normal.map((axis, i) => {
        const travel = axis * spacing * sign;
        return Math.abs(travel) < 1e-9 ? Infinity : ((travel > 0 ? extent[i] : 0) - frame.pivot[i]) / travel;
      }))));
      return { direction, ahead: steps(direction), behind: steps(-direction) };
    }
    let position, length, direction = 1;
    if (plane === "axial") {
      const items = grid ? grid.items : stackItems;
      position = grid ? grid.index : index;
      length = items.length;
      // Patient-space Z increases toward the head.
      const [first, last] = [items[0], items.at(-1)].map(item => Number(item?.["00200032"]?.Value?.[2]));
      if (last > first) direction = -1;
    } else {
      const geometry = grid ? grid.geometry : (volume || previewVolume || mprCuts)?.geometry;
      if (!geometry) return null;
      position = grid ? grid.index : positions[plane];
      length = grid ? gridLength(grid) : planeLength(plane);
      // From front to back, or from the patient's right to left.
      direction = Math.sign(planeCoordinate({ geometry, view: plane })[1]) || 1;
    }
    const after = length - 1 - position;
    return direction > 0 ? { direction, ahead: after, behind: position } : { direction, ahead: position, behind: after };
  }

  function stopAutoScroll() {
    if (!autoScroll) return;
    cancelAnimationFrame(autoScroll.frame);
    autoScroll = null;
  }

  function startAutoScroll(surface) {
    stopAutoScroll();
    const grid = gridPanes.get(surface.id);
    const shown = () => core.getEnabledElements().some(entry => entry.element === surface) && core.getImage(surface);
    const source = () => grid ? grid.items : stack;
    const plane = () => grid ? grid.view : surface.closest(".pane").dataset.plane;
    if (volumeRenderJob || !shown() || isJoinedSeries(grid ? grid.items : stackItems)) return;
    const range = autoScrollRange(surface);
    if (!range || range.ahead + range.behind < 1) return;
    const started = { layout: gridLayout, source: source(), plane: plane() };
    const job = { shownAt: performance.now() - autoScrollInterval };
    autoScroll = job;
    const tick = now => {
      if (autoScroll !== job) return;
      const image = shown();
      // It also stops at a slice that could not be shown, so that none is missed unnoticed.
      if (!image || volumeRenderJob || gridLayout !== started.layout || source() !== started.source ||
          plane() !== started.plane || !surface.checkVisibility({ visibilityProperty: true }) || document.querySelector("dialog[open]")) {
        stopAutoScroll();
        return;
      }
      job.frame = requestAnimationFrame(tick);
      if (job.before) {
        // Each slice stays up for its full time, counted from when it appears. A slow PC shows fewer per second and skips none.
        const drawing = image === job.before || pendingDraws.has(surface) ||
          comparison?.columns.some(column => column.states.some(state => state.loadingAxial || pendingDraws.has(state.surface)));
        job.waited++;
        if (drawing) return;
        job.shownAt = job.waited > 2 ? now : job.steppedAt;
        job.before = null;
      }
      const { direction, ahead, behind } = autoScrollRange(surface) ?? {};
      if (!direction) return;
      // Frames arrive slightly early or late, so allow a few milliseconds.
      if (now - job.shownAt < (ahead ? autoScrollInterval : autoScrollEndPause) - 4) return;
      job.before = image;
      job.steppedAt = now;
      job.waited = 0;
      step(surface, ahead ? direction : -direction * behind, true);
    };
    job.frame = requestAnimationFrame(tick);
  }

  function isJoinedSeries(items) {
    return ["CR", "DX", "US"].includes(value(items?.[0] ?? {}, "00080060"));
  }

  // The wheel treats a study's CR, DX and US series as one stack, in the order of the series list.
  function joinedSlices(group) {
    if (!isJoinedSeries(groups[group])) return [];
    const study = value(groups[group][0], "0020000D");
    return [...series.options].map(option => Number(option.value))
      .filter(number => value(groups[number][0], "0020000D") === study &&
        isJoinedSeries(groups[number]) && visibleSeries(groups[number]))
      .flatMap(number => orderSeries(groups[number]).items.map((item, position) => ({ group: number, position, item })));
  }

  // Returns false when the target slice is in the series already open.
  function stepToJoinedSeries(surface, delta) {
    // Linked panes keep their series, so that they stay matched.
    if (comparison && [syncScroll, autoAlign].some(button => button.getAttribute("aria-pressed") === "true")) return false;
    const grid = gridPanes.get(surface.id);
    const group = grid ? grid.group : Number(series.value);
    const slices = joinedSlices(group);
    const current = slices.findIndex(slice => slice.group === group && slice.position === (grid ? grid.index : index));
    if (current < 0) return false;
    const target = slices[Math.max(0, Math.min(slices.length - 1, current + delta))];
    if (target.group === group) return false;
    const image = core.getImage(surface);
    const carried = image && { width: image.width, height: image.height, viewport: core.getViewport(surface) };
    const saved = { views: { axial: { index: target.position, carried } } };
    seriesRangeAnchor = undefined;
    if (grid) {
      grid.scrollDirection = Math.sign(delta);
      const column = comparison?.byPane.get(grid);
      if (column) assignComparisonSeries(column, target.group, undefined, saved, true);
      else assignGridSeries(grid, target.group, false, saved);
    } else {
      stackScrollDirection = Math.sign(delta);
      series.value = String(target.group);
      selectSeries(saved);
    }
    seriesList.querySelector(`[data-series-group="${target.group}"]`)?.scrollIntoView({ block: "nearest" });
    return true;
  }

  function selectSurface(surface) {
    activeSurface = surface;
    if (gridLayout) {
      gridSurfaces.forEach(candidate => candidate.closest(".pane").classList.toggle("is-selected", candidate === surface));
      const group = gridPanes.get(surface.id)?.group;
      series.value = group ?? "";
      markSeries(group);
    }
    updateControls(!!core.getImage(surface));
  }

  function imagePoint(event, surface) {
    return core.pageToPixel(surface, event.pageX, event.pageY);
  }

  // The image point a dragged crosshair center moves to. The center keeps its distance from the pointer.
  function gripPoint(event, { surface, grip }) {
    const point = imagePoint(event, surface);
    return grip ? { x: point.x - grip.x, y: point.y - grip.y } : point;
  }

  // Whether a crosshair handle moves the whole crosshair.
  function movesCrosshair(handle) {
    return handle === "center" || (Array.isArray(handle) && handle.length === 2);
  }

  function nativeToCanvas(surface, point) {
    return core.pixelToCanvas(surface, point);
  }

  function centerCrosshair() {
    crosshair = { x: positions.sagittal, y: positions.coronal, z: index };
    mprSurfaces.forEach(drawMeasurements);
  }

  function locateCrosshair(event, gesture) {
    const { surface, handle } = gesture;
    const source = volume || mprCuts;
    if (!source) return;
    const plane = surface.closest(".pane").dataset.plane;
    const image = core.getImage(surface);
    const point = gripPoint(event, gesture);
    if (oblique) {
      const view = oblique.views[plane];
      const d = view.h.map((component, i) => component * (point.x - view.x) * view.sx +
        view.v[i] * (point.y - view.y) * view.sy);
      if (handle === "center") moveOblique(d);
      else {
        const axis = oblique.views[crosshairAxes(plane)[handle]].n;
        moveOblique(axis.map(value => value * mprDot(d, axis)));
      }
      return;
    }
    if (handle !== "horizontal" && (point.x < 0 || point.x >= image.columns)) return;
    if (handle !== "vertical" && (point.y < 0 || point.y >= image.rows)) return;
    const x = Math.min(image.columns - 1, Math.round(point.x));
    const y = Math.min(image.rows - 1, Math.round(point.y));
    const { cols, rows, axes } = source.geometry;
    const z = source.depth - 1 - y;
    const previous = crosshair;
    if (plane === "axial") crosshair = { x, y, z: index };
    if (plane === "coronal") crosshair = { x: axes[0] > 0 ? x : cols - 1 - x, y: positions.coronal, z };
    if (plane === "sagittal") crosshair = { x: positions.sagittal, y: axes[4] > 0 ? x : rows - 1 - x, z };
    if (previous && handle === "horizontal") {
      const axis = plane === "sagittal" ? "y" : "x";
      crosshair[axis] = previous[axis];
    }
    if (previous && handle === "vertical") {
      const axis = plane === "axial" ? "y" : "z";
      crosshair[axis] = previous[axis];
    }
    const coronalChanged = positions.coronal !== crosshair.y;
    const sagittalChanged = positions.sagittal !== crosshair.x;
    if (!coronalChanged && !sagittalChanged && index === crosshair.z && previous) return;
    positions.coronal = crosshair.y;
    positions.sagittal = crosshair.x;
    if (index !== crosshair.z) show(crosshair.z);
    if (coronalChanged) showReformat("coronal");
    if (sagittalChanged) showReformat("sagittal");
    updateViewportOverlays();
    mprSurfaces.forEach(drawMeasurements);
  }

  function crosshairImagePoint(surface) {
    const source = volume || mprCuts;
    if (!crosshair || !source || gridPanes.has(surface.id) || !core.getImage(surface)) return null;
    const plane = surface.closest(".pane").dataset.plane;
    if (oblique) return oblique.views[plane];
    const { cols, rows, axes } = source.geometry;
    const z = source.depth - 1 - crosshair.z;
    return plane === "axial" ? { x: crosshair.x, y: crosshair.y } :
      plane === "coronal" ? { x: axes[0] > 0 ? crosshair.x : cols - 1 - crosshair.x, y: z } :
        { x: axes[4] > 0 ? crosshair.y : rows - 1 - crosshair.y, y: z };
  }

  function crosshairCanvasPoint(surface) {
    const point = crosshairImagePoint(surface);
    return point && nativeToCanvas(surface, point);
  }

  function crosshairAxes(plane) {
    return {
      horizontal: plane === "axial" ? "coronal" : "axial",
      vertical: plane === "sagittal" ? "coronal" : "sagittal",
    };
  }

  function crosshairLines(surface, center) {
    const plane = surface.closest(".pane").dataset.plane;
    const point = crosshairImagePoint(surface);
    return Object.entries(crosshairAxes(plane)).map(([handle, other]) => {
      let [x, y] = handle === "horizontal" ? [1, 0] : [0, 1];
      if (oblique) {
        const view = oblique.views[plane];
        const axis = mprCross(view.n, oblique.views[other].n);
        x = mprDot(axis, view.h) / view.sx;
        y = mprDot(axis, view.v) / view.sy;
      }
      const end = nativeToCanvas(surface, { x: point.x + x, y: point.y + y });
      const dx = end.x - center.x, dy = end.y - center.y;
      const size = Math.hypot(dx, dy);
      const direction = size ? [dx / size, dy / size] : [x, y];
      return { handle, other, direction };
    });
  }

  function hitCrosshair(event, surface) {
    const center = crosshairCanvasPoint(surface);
    if (!center) return null;
    const rect = surface.getBoundingClientRect();
    const dx = event.clientX - rect.left - center.x;
    const dy = event.clientY - rect.top - center.y;
    if (preferences.shortCrosshair) {
      return hitShortCrosshair(surface, dx, dy, crosshairLines(surface, center), !!volume, event.altKey);
    }
    const distance = Math.hypot(dx, dy);
    if (distance <= 13) return "center";
    for (const { handle, direction: [x, y] } of crosshairLines(surface, center)) {
      if (Math.abs(dx * y - dy * x) <= 6) return volume && (event.altKey || distance >= 59) ? "rotate" : handle;
    }
    return null;
  }

  function drawCrosshair(context, surface, { x, y }, guides, width, height) {
    const radius = Math.hypot(width, height) * 2;
    context.save();
    context.lineWidth = 1;
    for (const { other, direction: [dx, dy] } of guides) {
      context.fillStyle = context.strokeStyle = crosshairColors[other];
      if (preferences.shortCrosshair) {
        drawShortCrosshairLine(context, surface, { x, y }, [dx, dy], volume);
        continue;
      }
      context.beginPath();
      const line = crispLinePoint(x, y, dx, dy, 1);
      context.moveTo(line.x - dx * radius, line.y - dy * radius);
      context.lineTo(line.x - dx * 7, line.y - dy * 7);
      context.moveTo(line.x + dx * 7, line.y + dy * 7);
      context.lineTo(line.x + dx * radius, line.y + dy * radius);
      context.stroke();
      // Rotated planes need the whole series in memory.
      if (volume) for (const sign of [-1, 1]) {
        context.beginPath();
        context.arc(x + sign * dx * 65, y + sign * dy * 65, 3.2, 0, 2 * Math.PI);
        context.fill();
      }
    }
    if (!preferences.shortCrosshair) {
      context.strokeStyle = "#f4c662";
      context.beginPath();
      context.arc(x, y, 4, 0, 2 * Math.PI);
      context.stroke();
    }
    context.restore();
  }

  function displayOblique(surface, frame, plane, revision, preview) {
    const source = volume, mode = projectionMode;
    drawRotated(surface, {
      plan: still => mprThreads.plan(source, frame, plane, revision, preview && !still, mode, thicknessFor(surface).slab),
      current: () => volume === source && oblique === frame && projectionMode === mode &&
        surface.closest(".pane").dataset.plane === plane,
      show: image => {
        const view = core.getViewport(surface);
        view.pixelReplication = false;
        presentImage(surface, image, view);
      },
    });
  }

  // With changedPlanes, a plane outside it keeps its image if that is already final, so its measurements stay visible.
  function renderOblique(except = "", preview = false, changedPlanes) {
    const unscrolled = new Set();
    for (const [surface, job] of obliqueScrollJobs) {
      if (surface.closest(".pane").dataset.plane === except) continue;
      cancelAnimationFrame(job.frame);
      obliqueScrollJobs.delete(surface);
      unscrolled.add(surface);
    }
    obliqueRevision++;
    for (const surface of mprSurfaces) {
      const plane = surface.closest(".pane").dataset.plane;
      const image = core.getImage(surface);
      const kept = changedPlanes && !changedPlanes.has(plane) && !unscrolled.has(surface) && !pendingDraws.has(surface) &&
        image?.imageId.startsWith("oblique:") && !image.fromChip;
      if (plane !== except && !kept) {
        displayOblique(surface, oblique, plane, obliqueRevision, preview);
      }
      drawMeasurements(surface);
    }
    updateViewportOverlays();
  }

  // Moving the crosshair along a plane leaves that plane's image as it is.
  function planesMovedBy(delta, frame) {
    return new Set(Object.keys(frame.views).filter(plane => Math.abs(mprDot(delta, frame.views[plane].n)) > 1e-6));
  }

  function moveOblique(delta, scrollSurface) {
    if (Math.hypot(...delta) < .001) return;
    const next = oblique.pivot.map((value, i) => value + delta[i]);
    const { geometry, depth } = volume;
    const extent = [(geometry.cols - 1) * geometry.spacing[1], (geometry.rows - 1) * geometry.spacing[0], (depth - 1) * geometry.dz];
    // Rounding must not keep the first or last slice out of reach.
    if (next.some((value, i) => value < -1e-6 || value > extent[i] + 1e-6)) return;
    oblique.pivot = next.map((value, i) => Math.max(0, Math.min(extent[i], value)));
    for (const view of Object.values(oblique.views)) {
      view.x += mprDot(delta, view.h) / view.sx;
      view.y += mprDot(delta, view.v) / view.sy;
    }
    if (scrollSurface) scheduleObliqueScroll(scrollSurface);
    else renderOblique("", dragging?.mode === "crosshair", planesMovedBy(delta, oblique));
  }

  function scheduleObliqueScroll(surface) {
    const old = obliqueScrollJobs.get(surface);
    if (old) return;
    const frame = oblique;
    const plane = surface.closest(".pane").dataset.plane;
    const revision = ++obliqueRevision;
    const job = {};
    obliqueScrollJobs.set(surface, job);
    // Moving along this plane's normal only changes its cut. The other planes keep their pixels.
    job.frame = requestAnimationFrame(() => {
      if (obliqueScrollJobs.get(surface) !== job) return;
      obliqueScrollJobs.delete(surface);
      if (oblique !== frame || !volume) return;
      // The chip can draw full-size images while this scroll lasts. Otherwise each one is drawn as a still image.
      displayOblique(surface, frame, plane, revision, mprGpu.quick(volume));
      mprSurfaces.forEach(drawMeasurements);
    });
  }

  function rotationAngle(event, surface, view) {
    const point = imagePoint(event, surface);
    return Math.atan2((point.y - view.y) * view.sy, (point.x - view.x) * view.sx);
  }

  function startRotation(event, surface) {
    const frame = oblique || makeObliqueMpr(volume, crosshair);
    const plane = surface.closest(".pane").dataset.plane;
    const view = frame.views[plane];
    return {
      plane, frame,
      axis: mprCross(view.h, view.v),
      angle: rotationAngle(event, surface, view),
      views: Object.fromEntries(Object.entries(frame.views).map(([key, basis]) => [key, { ...basis }])),
    };
  }

  function rotateCrosshair(event, gesture, final = false) {
    const { plane, frame, axis, angle, views } = gesture.rotation;
    const delta = rotationAngle(event, gesture.surface, views[plane]) - angle;
    if (Math.abs(delta - (gesture.lastAngle ?? 0)) < .003 && !(final && gesture.lastAngle !== undefined)) return;
    gesture.lastAngle = delta;
    oblique = frame;
    for (const [key, basis] of Object.entries(views)) {
      if (key !== plane) {
        Object.assign(oblique.views[key], {
          h: rotateMprVector(basis.h, axis, delta),
          v: rotateMprVector(basis.v, axis, delta),
          n: rotateMprVector(basis.n, axis, delta),
        });
      }
    }
    byId("reset-planes").disabled = false;
    renderOblique(plane, !final);
  }

  function resetPlanes() {
    if (!oblique || !volume) return;
    const { geometry } = volume;
    const [x, y, z] = oblique.pivot.map((mm, i) => Math.round(mm / [geometry.spacing[1], geometry.spacing[0], geometry.dz][i]));
    oblique = null;
    byId("reset-planes").disabled = true;
    positions.sagittal = x;
    positions.coronal = y;
    if (crosshairEnabled) crosshair = { x, y, z };
    show(z, false);
    showReformat("coronal", false);
    showReformat("sagittal", false);
    surfaces.forEach(drawMeasurements);
  }
  byId("reset-planes").onclick = resetPlanes;

  function spacingFor(surface) {
    const grid = gridPanes.get(surface.id);
    if (grid?.view === "coronal") return [grid.geometry.dz, grid.geometry.spacing[1]];
    if (grid?.view === "sagittal") return [grid.geometry.dz, grid.geometry.spacing[0]];
    if (grid) return grid.items[grid.displayedAxial ?? grid.index]?.["00280030"]?.Value?.map(Number);
    const plane = surface.closest(".pane").dataset.plane;
    if (plane === "axial") return stackItems[index]?.["00280030"]?.Value?.map(Number);
    const geometry = (volume || mprCuts)?.geometry;
    return geometry ? [geometry.dz, geometry.spacing[plane === "coronal" ? 1 : 0]] : null;
  }

  function isCtSurface(surface) {
    const grid = gridPanes.get(surface.id);
    const item = grid ? grid.items[0] : stackItems[index];
    return !!item && value(item, "00080060") === "CT";
  }

  function measureKey(surface) {
    const grid = gridPanes.get(surface.id);
    const plane = grid?.view ?? surface.closest(".pane").dataset.plane;
    const group = grid ? surface.id + ":" + grid.group : stackItems.length ? Number(series.value) : -1;
    const column = grid && comparison?.byPane.get(grid);
    const frame = grid ? column?.oblique : oblique;
    if (frame) {
      // Rotating the other planes leaves this one on its slice, and so its measurements.
      const slice = unrotatedMprSlice(grid ? column.volume : volume, frame, plane);
      if (slice !== undefined) return group + ":" + plane + ":" + slice;
      // Otherwise a plane is identified by its position in the volume, not by the crosshair or its render revision.
      const prefix = group + ":" + plane + ":oblique:";
      const position = mprPlanePosition(frame, plane);
      for (const key of measurements.keys()) {
        if (key.startsWith(prefix) && sameMprPlane(key.slice(prefix.length).split(":").map(Number), position)) return key;
      }
      return prefix + position.join(":");
    }
    return group + ":" + plane + ":" + (grid ? grid.displayedAxial ?? grid.index : plane === "axial" ? index : positions[plane]);
  }

  const measurementLabels = new WeakMap();

  function measurementLabelAt(event, surface) {
    const layout = measurementLabels.get(surface);
    if (!layout || layout.key !== measureKey(surface)) return;
    const rect = surface.getBoundingClientRect();
    const x = event.clientX - rect.left, y = event.clientY - rect.top;
    return layout.labels.findLast(label =>
      x >= label.x && x <= label.x + label.width && y >= label.y && y <= label.y + 18);
  }

  function selectMeasurementAt(event, surface) {
    if (pendingDraws.has(surface)) return;
    const label = measurementLabelAt(event, surface);
    if (label) {
      selectedMeasurement = label.line;
      drawMeasurements(surface);
      return true;
    }
    const key = measureKey(surface);
    const lines = measurements.get(key) || [];
    const box = surface.getBoundingClientRect();
    const x = event.clientX - box.left, y = event.clientY - box.top;
    const hits = [];
    const currentSelection = selectedMeasurement;
    selectedMeasurement = undefined;
    for (const line of lines) {
      const a = nativeToCanvas(surface, line.start), b = nativeToCanvas(surface, line.end);
      if (line.kind === "ellipse") {
        const pt = imagePoint(event, surface);
        const { x: cx, y: cy, rx, ry } = ellipseBounds(line);
        const inside = Math.hypot((pt.x - cx) / rx, (pt.y - cy) / ry) <= 1.12;
        if (inside) hits.push({ line, distance: 5 });
        continue;
      }
      const dx = b.x - a.x, dy = b.y - a.y;
      const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy || 1)));
      const distance = Math.hypot(x - a.x - dx * t, y - a.y - dy * t);
      if (distance <= 8) hits.push({ line, distance });
    }
    hits.sort((a, b) => a.distance - b.distance);
    const closest = hits[0];
    const overlapping = hits.filter(hit => closest && hit.distance - closest.distance <= 2);
    const current = overlapping.findIndex(hit => hit.line === currentSelection);
    selectedMeasurement = overlapping[(current + 1) % overlapping.length]?.line;
    drawMeasurements(surface);
    return !!selectedMeasurement;
  }

  function rulerHandleAt(event, surface, selectedOnly = false) {
    const { left, top } = surface.getBoundingClientRect();
    let nearest = 10;
    let handle;
    if (pendingDraws.has(surface)) return handle;
    for (const line of measurements.get(measureKey(surface)) || []) {
      if (line.kind === "ellipse" || (selectedOnly && line !== selectedMeasurement)) continue;
      for (const end of ["start", "end"]) {
        const point = nativeToCanvas(surface, line[end]);
        const distance = Math.hypot(point.x - (event.clientX - left), point.y - (event.clientY - top));
        if (distance < nearest) {
          nearest = distance;
          handle = { line, end };
        }
      }
    }
    return handle;
  }

  function ellipseBounds({ start, end }) {
    return { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2,
      rx: Math.abs(start.x - end.x) / 2, ry: Math.abs(start.y - end.y) / 2 };
  }

  function ellipseHu(surface, ellipse) {
    const image = core.getImage(surface);
    if (!image || image.color || image.uncalibratedCt) return null;
    const { x, y, rx, ry } = ellipseBounds(ellipse);
    if (!rx || !ry) return null;
    const pixels = image.getPixelData();
    let sum = 0, count = 0, min = Infinity, max = -Infinity;
    for (let row = Math.max(0, Math.ceil(y - ry)); row <= Math.min(image.rows - 1, Math.floor(y + ry)); row++) {
      for (let column = Math.max(0, Math.ceil(x - rx)); column <= Math.min(image.columns - 1, Math.floor(x + rx)); column++) {
        if (((column - x) / rx) ** 2 + ((row - y) / ry) ** 2 > 1) continue;
        const hu = pixels[row * image.columns + column] * (image.slope ?? 1) + (image.intercept ?? 0);
        if (!Number.isFinite(hu)) continue;
        sum += hu;
        count++;
        min = Math.min(min, hu);
        max = Math.max(max, hu);
      }
    }
    return count ? { mean: sum / count, max, min } : null;
  }

  function deleteMeasurement() {
    const key = measureKey(activeSurface);
    const lines = measurements.get(key);
    if (!lines?.length) return;
    const selected = lines.indexOf(selectedMeasurement);
    if (selected < 0) return;
    const removed = lines[selected];
    lines.splice(selected, 1);
    volumeRulers = volumeRulers.filter(line => line !== removed);
    updateVolumeCount();
    if (removed.volumeGroup) {
      for (const line of removed.volumeGroup) delete line.volumeGroup;
      surfaces.filter(surface => !surface.closest(".pane").hidden).forEach(drawMeasurements);
    }
    if (!lines.length) measurements.delete(key);
    selectedMeasurement = undefined;
    drawMeasurements(activeSurface);
    updateControls(true);
  }
  byId("delete-measurement").onclick = () => {
    measurements.clear();
    clearVolumeSession();
    selectedMeasurement = undefined;
    surfaces.filter(surface => !surface.closest(".pane").hidden).forEach(drawMeasurements);
    updateControls(!!core.getImage(activeSurface));
  };

  function viewportScale(surface) {
    if (!surface.classList.contains("has-image")) return;
    const image = shownImage(surface);
    if (!image) return;
    const grid = gridPanes.get(surface.id);
    const resliced = grid ? comparison?.byPane.get(grid)?.oblique : oblique;
    const spacing = resliced ? [image.rowPixelSpacing, image.columnPixelSpacing] : spacingFor(surface);
    if (!spacing || spacing.length !== 2 || !spacing.every(value => Number.isFinite(value) && value > 0)) return;
    const a = core.canvasToPixel(surface, { x: 0, y: 0 });
    const b = core.canvasToPixel(surface, { x: 0, y: 100 });
    return Math.hypot((b.x - a.x) * spacing[1], (b.y - a.y) * spacing[0]) / 100;
  }

  function drawViewportScale(context, mmPerPixel, width, height) {
    if (width < 100 || height < 115 || !Number.isFinite(mmPerPixel) || mmPerPixel <= 0) return;
    const maxLength = height * .48 * mmPerPixel;
    const cm = [.1, .2, .3, .5, 1, 2, 3, 5, 10, 15, 20, 30, 50, 100, 150, 200]
      .findLast(length => length * 10 <= maxLength);
    if (!cm) return;
    const length = cm * 10 / mmPerPixel;
    const edge = width - 9.5, top = (height - length) / 2;
    const ticks = length > 125 ? 20 : length > 75 ? 10 : 5;
    context.save();
    context.strokeStyle = context.fillStyle = "#ffd18a";
    context.shadowColor = "#000";
    context.shadowBlur = 3;
    context.lineWidth = 1;
    context.beginPath();
    context.moveTo(edge, top);
    context.lineTo(edge, top + length);
    for (let i = 0; i <= ticks; i++) {
      const offset = top + i * length / ticks;
      context.moveTo(edge, offset);
      context.lineTo(edge - (i === 0 || i === ticks || i % 5 === 0 ? 10 : 5), offset);
    }
    context.stroke();
    context.font = "11px system-ui";
    context.textAlign = "right";
    context.fillText(cm + " cm", edge, top + length + 15);
    context.restore();
  }

  function drawMeasurementLeader(context, anchor, x, y, width, color) {
    const endX = Math.max(x, Math.min(anchor.x, x + width));
    const endY = Math.max(y, Math.min(anchor.y, y + 18));
    if (Math.hypot(endX - anchor.x, endY - anchor.y) < 5) return;
    context.save();
    context.strokeStyle = color;
    context.lineWidth = 1.25;
    context.setLineDash([4, 3]);
    context.beginPath();
    context.moveTo(anchor.x, anchor.y);
    context.lineTo(endX, endY);
    context.stroke();
    context.restore();
  }

  // What an overlay without measurements shows. Scrolling usually changes none of it, so it is not drawn again.
  const overlayStates = new WeakMap();
  const drawnScales = new WeakMap();
  // Pane sizes from the last layout change. Measuring a pane makes the browser lay out the page again.
  const paneSizes = new WeakMap();

  function drawMeasurements(surface) {
    const overlay = surface.closest(".pane").querySelector(".measurement");
    const { width, height } = paneSize(surface);
    const pending = pendingDraws.has(surface);
    const key = measureKey(surface);
    const lines = measurements.get(key) || [];
    const draft = dragging?.surface === surface && dragging.measure;
    const labels = [];
    if (pending) measurementLabels.delete(surface);
    else measurementLabels.set(surface, { key, labels });
    const center = crosshairCanvasPoint(surface);
    const guides = center && crosshairLines(surface, center);
    const mmPerPixel = viewportScale(surface);
    const measured = !pending && (draft || lines.length);
    const state = measured || comparison?.byPane.has(gridPanes.get(surface.id)) ? undefined
      : JSON.stringify([width, height, mmPerPixel, center && [center.x, center.y], guides, !!volume, preferences.shortCrosshair]);
    if (state && state === overlayStates.get(overlay)) return;
    overlayStates.set(overlay, state);
    if (overlay.width !== width) overlay.width = width;
    if (overlay.height !== height) overlay.height = height;
    const context = overlay.getContext("2d");
    context.clearRect(0, 0, width, height);
    if (center) drawCrosshair(context, surface, center, guides, width, height);
    drawComparisonReference(context, surface, width, height);
    // The crosshair moves with every slice of another pane, but the scale stays, so it is kept as a picture.
    const scaleKey = [width, height, mmPerPixel].join();
    let scale = drawnScales.get(overlay);
    if (scale?.key !== scaleKey) {
      scale = { key: scaleKey, canvas: scale?.canvas ?? document.createElement("canvas") };
      scale.canvas.width = Math.min(width, 120);
      scale.canvas.height = height;
      const picture = scale.canvas.getContext("2d");
      picture.translate(scale.canvas.width - width, 0);
      drawViewportScale(picture, mmPerPixel, width, height);
      drawnScales.set(overlay, scale);
    }
    if (width && height) context.drawImage(scale.canvas, width - scale.canvas.width, 0);
    if (!measured) return;
    const green = "#64d971";
    context.lineWidth = 2;
    context.font = "bold 13px system-ui";
    for (const line of draft && !lines.includes(draft) ? [...lines, draft] : lines) {
      const selected = line === selectedMeasurement;
      context.strokeStyle = green;
      const a = nativeToCanvas(surface, line.start);
      const b = nativeToCanvas(surface, line.end);
      let anchor = b;
      context.beginPath();
      let text;
      if (line.kind === "ellipse") {
        const { x, y, rx, ry } = ellipseBounds(line);
        anchor = nativeToCanvas(surface, { x: x + rx, y });
        for (let i = 0; i <= 48; i++) {
          const angle = i * Math.PI / 24;
          const p = nativeToCanvas(surface, { x: x + rx * Math.cos(angle), y: y + ry * Math.sin(angle) });
          if (i === 0) context.moveTo(p.x, p.y);
          else context.lineTo(p.x, p.y);
        }
        const hu = line.hu;
        text = hu ? "Mean " + hu.mean.toFixed(1) + "  Max " + hu.max.toFixed(0) + "  Min " + hu.min.toFixed(0) + " HU" : "Ellipse";
      } else {
        context.moveTo(a.x, a.y);
        context.lineTo(b.x, b.y);
        const cm = rulerLengthCm(line);
        text = cm.toFixed(2) + " cm";
      }
      context.stroke();
      if (selected && line.kind !== "ellipse") {
        context.fillStyle = "#f4c662";
        for (const point of [a, b]) context.fillRect(point.x - 3, point.y - 3, 6, 6);
      }
      if (line === draft) imageStatus.textContent = text;
      context.fillStyle = selected ? "#f4c662" : "#111720";
      const labelWidth = context.measureText(text).width + 8;
      const baseX = b.x + 4, baseY = b.y - 17;
      const labelX = Math.max(0, Math.min(baseX + (line.labelOffset?.x ?? 0), width - labelWidth));
      const labelY = Math.max(0, Math.min(baseY + (line.labelOffset?.y ?? 0), height - 18));
      if (line !== draft) labels.push({ line, field: "labelOffset", x: labelX, y: labelY, width: labelWidth, baseX, baseY });
      if (line.labelOffset) drawMeasurementLeader(context, anchor, labelX, labelY, labelWidth, selected ? "#f4c662" : green);
      context.fillRect(labelX, labelY, labelWidth, 18);
      context.fillStyle = selected ? "#17120a" : green;
      context.fillText(text, labelX + 4, labelY + 13);
      if (line.volumeGroup?.[2] === line) {
        const cc = line.volumeGroup.reduce((product, ruler) => product * rulerLengthCm(ruler), 0.52);
        const volumeText = "Volume: " + cc.toFixed(1) + " cc";
        const volumeWidth = context.measureText(volumeText).width + 8;
        const volumeBaseY = labelY + 38 <= height ? labelY + 20 : labelY - 20;
        const volumeX = Math.max(0, Math.min(labelX + (line.volumeOffset?.x ?? 0), width - volumeWidth));
        const volumeY = Math.max(0, Math.min(volumeBaseY + (line.volumeOffset?.y ?? 0), height - 18));
        labels.push({ line, field: "volumeOffset", x: volumeX, y: volumeY, width: volumeWidth,
          baseX: labelX, baseY: volumeBaseY });
        if (line.volumeOffset) drawMeasurementLeader(context, anchor, volumeX, volumeY, volumeWidth, green);
        context.fillStyle = "#111720";
        context.fillRect(volumeX, volumeY, volumeWidth, 18);
        context.fillStyle = green;
        context.fillText(volumeText, volumeX + 4, volumeY + 13);
      }
    }
  }

  function swapPanes(sourcePane, targetPane) {
    const sourceLarge = sourcePane.classList.contains("pane-main");
    const targetLarge = targetPane.classList.contains("pane-main");
    if (sourceLarge || targetLarge) {
      sourcePane.classList.toggle("pane-main", targetLarge);
      targetPane.classList.toggle("pane-main", sourceLarge);
    } else {
      const order = sourcePane.style.order || String(panes.indexOf(sourcePane));
      sourcePane.style.order = targetPane.style.order || String(panes.indexOf(targetPane));
      targetPane.style.order = order;
    }
    requestAnimationFrame(() => core.getEnabledElements().forEach(({ element }) => core.resize(element, true)));
  }

  series.addEventListener("change", selectSeries);

  function savedIndex(saved, items, length, fallback) {
    const matching = saved?.item ? items.indexOf(saved.item) : -1;
    return Math.max(0, Math.min(length - 1, matching >= 0 ? matching : saved?.index ?? fallback));
  }

  function saveView(surface, index, item) {
    const image = core.getImage(surface);
    const settings = image && core.getViewport(surface);
    if (!settings) return { index, item };
    const fit = core.getDefaultViewportForImage(surface, image).scale;
    return { index, item, settings, zoom: fit > 0 ? settings.scale / fit : 1 };
  }

  function restoreViewport(surface, saved) {
    if (saved?.carried) {
      // Joined series keep the zoom and position, but not the window, between images of the same size.
      const image = core.getImage(surface);
      const { width, height, viewport: { scale, translation, rotation, hflip, vflip } } = saved.carried;
      if (image.width === width && image.height === height) {
        core.setViewport(surface, { ...core.getViewport(surface), scale, translation: { ...translation }, rotation, hflip, vflip });
      }
      return;
    }
    if (!saved?.settings) return;
    const fit = core.getDefaultViewportForImage(surface, core.getImage(surface)).scale;
    core.setViewport(surface, { ...saved.settings, scale: fit * saved.zoom });
  }

  function rememberLayout() {
    const entries = [];
    let selected;
    if (gridLayout) {
      const visible = gridSurfaces.filter(surface => !surface.closest(".pane").hidden);
      visible.sort((a, b) => {
        const first = a.getBoundingClientRect(), second = b.getBoundingClientRect();
        return first.top - second.top || first.left - second.left;
      });
      const byColumn = new Map();
      for (const surface of visible) {
        const state = gridPanes.get(surface.id);
        if (state.group == null) continue;
        const column = comparison?.byPane.get(state);
        let entry = byColumn.get(column);
        if (!entry) {
          entry = { group: state.group, primary: state.view, views: {} };
          entries.push(entry);
          if (column) byColumn.set(column, entry);
        }
        entry.views[state.view] = saveView(surface, state.index, state.view === "axial" ? state.items[state.index] : undefined);
        if (surface === activeSurface) selected = entry;
      }
    } else if (series.value !== "" && stackItems.length) {
      const views = { ...restoredPlanes, axial: saveView(viewport, index, stackItems[index]) };
      if (volume || previewVolume || mprCuts) {
        for (const plane of ["coronal", "sagittal"]) views[plane] = saveView(byId(plane), positions[plane]);
      }
      selected = { group: Number(series.value), primary: "axial", views };
      entries.push(selected);
    }
    for (const entry of entries) {
      const previous = layoutHistory.find(saved => saved.group === entry.group);
      entry.views = { ...previous?.views, ...entry.views };
    }
    if (entries.length > 1) {
      layoutHistory = [...entries, ...layoutHistory.filter(saved => !entries.some(entry => entry.group === saved.group))];
    } else if (entries.length) {
      const [entry] = entries;
      const slot = layoutHistory.findIndex(saved => saved.group === entry.group);
      if (slot < 0) layoutHistory.unshift(entry);
      else layoutHistory[slot] = entry;
    }
    // Series no longer on screen may have been scrolled since they were saved here.
    for (const saved of layoutHistory) {
      if (entries.includes(saved) || !saved.views.axial) continue;
      const items = orderSeries(groups[saved.group]).items;
      const left = rememberedIndex(items);
      if (left >= 0) saved.views.axial = { ...saved.views.axial, index: left, item: items[left] };
    }
    return selected ?? entries[0];
  }

  function changeLayout(layout) {
    if (layout === gridLayout || (layout === "1x1" && !gridLayout && preferMpr)) return;
    const selected = rememberLayout();
    stopLiveComparison();
    generation++;
    if (layout === "1x2" || layout.startsWith("compare")) {
      const count = layout === "1x2" ? 2 : Number(layout.slice("compare".length));
      const entries = layoutHistory.slice(0, count);
      if (selected && !entries.includes(selected)) entries[count - 1] = selected;
      startComparison(count, entries.map(entry => entry.group), Math.max(0, entries.indexOf(selected)), entries);
      return;
    }
    clearGrid();
    if (layout === "1x1") {
      gridLayout = "";
      manualSingleLayout = true;
      preferMpr = true;
      updateLayoutChoice();
      if (selected) {
        series.value = String(selected.group);
        selectSeries(selected);
      } else {
        resetMpr();
        series.value = "";
        updateControls(false);
      }
      return;
    }
    resetMpr();
    gridLayout = layout;
    preferMpr = false;
    updateLayoutChoice();
    showGridLayout();
    const [rows, columns] = layout.split("x").map(Number);
    const entries = layoutHistory.slice(0, rows * columns);
    if (selected && !entries.includes(selected)) entries[entries.length - 1] = selected;
    entries.forEach((entry, i) => assignGridSeries(gridPanes.get(gridSurfaces[i].id), entry.group, false, entry));
    selectSurface(gridSurfaces[Math.max(0, entries.indexOf(selected))]);
    reportTools();
  }

  function updateLayoutChoice() {
    const choice = gridLayout || (preferMpr ? "" : "1x1");
    for (const button of byId("layout-menu").querySelectorAll("[data-layout]")) {
      button.setAttribute("aria-pressed", button.dataset.layout === choice);
    }
    previewLayout(gridLayout.startsWith("compare") ? "1x1" : choice || "1x1");
    for (const button of document.querySelectorAll("[data-compare]")) {
      button.setAttribute("aria-pressed", gridLayout === "compare" + button.dataset.compare);
    }
  }
  for (const button of document.querySelectorAll("[data-compare]")) {
    button.onclick = () => {
      button.closest(".menu").open = false;
      changeLayout("compare" + button.dataset.compare);
    };
  }
  function previewLayout(value) {
    const [rows, cols] = value.split("x").map(Number);
    for (const button of layoutGrid.querySelectorAll("button")) {
      const [row, column] = button.dataset.layout.split("x").map(Number);
      button.classList.toggle("is-highlighted", row <= rows && column <= cols);
    }
  }
  layoutGrid.addEventListener("pointerleave", () => previewLayout(gridLayout.startsWith("compare") ? "1x1" : gridLayout || "1x1"));
  layoutGrid.addEventListener("keydown", event => {
    const bit = event.target.closest("[data-layout]");
    const move = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[event.key];
    if (!bit || !move) return;
    event.preventDefault();
    const limits = [maxRows, maxColumns];
    const axes = bit.dataset.layout.split("x").map((value, i) => Math.min(limits[i], Math.max(1, Number(value) + move[i])));
    const next = layoutGrid.querySelector('[data-layout="' + axes.join("x") + '"]');
    bit.tabIndex = -1;
    next.tabIndex = 0;
    next.focus();
  });
  previewLayout("1x1");
  for (const button of byId("layout-menu").querySelectorAll("[data-layout]")) {
    button.addEventListener("pointerenter", () => previewLayout(button.dataset.layout));
    button.addEventListener("focus", () => previewLayout(button.dataset.layout));
    button.onclick = () => {
      byId("layout-menu").open = false;
      byId("layout-menu").querySelector("summary").focus();
      changeLayout(button.dataset.layout);
    };
  }
  byId("toggle-mpr").onclick = () => {
    stopLiveComparison();
    if (gridLayout) {
      changeLayout("1x1");
      return;
    }
    // After a failed build MPR is still preferred but not on screen, and the button then tries again.
    manualSingleLayout = preferMpr = !dropZone.classList.contains("mpr");
    updateLayoutChoice();
    if (stack.length) {
      if (!preferMpr) {
        const geometry = currentGeometry;
        resetMpr();
        currentGeometry = geometry;
        updateControls(!!core.getImage(viewport));
        reportTools();
      } else prepareMpr();
    }
  };
  const annotationToggle = byId("toggle-annotations");
  async function snapshot(copy = false) {
    // Grid and comparison layouts have no main pane, so the selected one is saved.
    const pane = gridLayout ? null : dropZone.querySelector(".pane-main:not([hidden])");
    const surface = pane?.contains(viewport) ? viewport
      : mprSurfaces.find(surface => pane?.contains(surface)) ?? activeSurface;
    if (!core.getImage(surface)) return;
    if (pendingDraws.has(surface)) {
      imageStatus.textContent = "Wait for the image to finish drawing before taking a snapshot.";
      return;
    }
    const canvas = core.getEnabledElement(surface).canvas;
    if (!canvas?.width || !canvas.height) return;
    // The crosshair is drawn above the image on screen, so it is added to a copy. Both draw nothing when it is off.
    const picture = document.createElement("canvas");
    picture.width = canvas.width;
    picture.height = canvas.height;
    const context = picture.getContext("2d");
    context.drawImage(canvas, 0, 0);
    const center = crosshairCanvasPoint(surface);
    if (center) drawCrosshair(context, surface, center, crosshairLines(surface, center), picture.width, picture.height);
    drawComparisonReference(context, surface, picture.width, picture.height);
    const png = new Promise((resolve, reject) => picture.toBlob(blob => {
      if (blob) resolve(blob);
      else reject(Error("Could not capture the main pane."));
    }, "image/png"));
    try {
      if (copy) {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
        imageStatus.textContent = "Snapshot copied.";
      } else if (window.pacsmanDesktop?.saveSnapshot) {
        const path = await window.pacsmanDesktop.saveSnapshot(new Uint8Array(await (await png).arrayBuffer()));
        if (path) imageStatus.textContent = "Snapshot saved.";
      } else if (window.showDirectoryPicker) {
        const directory = await window.showDirectoryPicker({ mode: "readwrite" });
        const file = await directory.getFileHandle("PACSman-snapshot-" + Date.now() + ".png", { create: true });
        const output = await file.createWritable();
        await output.write(await png);
        await output.close();
      } else {
        const url = URL.createObjectURL(await png);
        const link = Object.assign(document.createElement("a"), { href: url, download: "PACSman-snapshot.png" });
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (error) {
      if (error.name !== "AbortError") imageStatus.textContent = error.message;
    }
  }
  byId("snapshot").onclick = () => void snapshot();
  document.addEventListener("keydown", event => {
    if (event.defaultPrevented || event.repeat || !(event.ctrlKey || event.metaKey)
        || event.altKey || event.shiftKey || document.querySelector("dialog[open]")
        || event.target.closest?.("input, textarea, select, [contenteditable], #viewer-settings")) return;
    const key = event.key.toLowerCase();
    if (key !== "s" && (key !== "c" || window.getSelection()?.toString())) return;
    if (!core.getImage(activeSurface)) return;
    event.preventDefault();
    void snapshot(key === "c");
  });
  const crosshairToggle = byId("crosshair");
  annotationToggle.setAttribute("aria-pressed", preferences.annotations);
  crosshairToggle.setAttribute("aria-pressed", crosshairEnabled);
  annotationToggle.onclick = () => {
    annotationToggle.setAttribute("aria-pressed", annotationToggle.getAttribute("aria-pressed") !== "true");
  };
  crosshairToggle.onclick = () => setCrosshairEnabled(!crosshairEnabled);

  function setCrosshairEnabled(enabled) {
    crosshairEnabled = enabled;
    crosshairToggle.setAttribute("aria-pressed", enabled);
    if (enabled && (volume || mprCuts)) centerCrosshair();
    else {
      crosshair = null;
      surfaces.forEach(drawMeasurements);
    }
    reportTools();
  }

  const settings = byId("viewer-settings");
  const settingsButton = byId("open-viewer-settings");
  const settingsError = settings.querySelector(".settings-error");
  const version = document.querySelector('meta[name="pacsman-version"]')?.content;
  const settingsNav = settings.querySelector(".settings-nav");
  const preferenceFields = [...settings.querySelectorAll("[name]")].filter(field => field.name in preferences);
  const settingsSection = name => settingsNav.querySelector(`[data-section="${name}"]`);

  function showSettingsError(error) {
    settingsError.textContent = error?.message ?? "";
    settingsError.hidden = !error;
  }

  function showSettingsSection(name) {
    showSettingsError();
    for (const button of settingsNav.querySelectorAll("button")) {
      if (button.dataset.section === name) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
    }
    for (const section of settings.querySelectorAll(".settings-content > section")) {
      section.hidden = section.dataset.section !== name;
    }
    if (name === "downloads") void updateDownloadLocation();
    if (name === "pacs") void window.pacsSettings.show();
    if (name === "companion") void window.companionSettings.show();
  }

  if (version) {
    byId("settings-version").textContent = version;
    settingsSection("updates").hidden = false;
  }
  if (window.pacsSettings) settingsSection("pacs").hidden = false;
  window.companionSettings?.available.then(available => { settingsSection("companion").hidden = !available; }).catch(console.error);
  if (window.pacsmanDesktop?.portableUpdate) {
    settingsSection("updates").hidden = false;
    byId("update-buttons").hidden = byId("full-download").hidden = false;
    const status = byId("portable-update-status");
    const notice = byId("update-notice");
    const noticeStatus = byId("update-notice-status");
    const noticeActions = notice.querySelector(".update-notice-actions");
    const now = byId("settings-update-now");
    const check = byId("check-update");
    const noticeNow = byId("update-now");
    const updateBars = [notice, settings.querySelector('section[data-section="updates"]')].map(place => place.querySelector("progress-bar"));
    let updating = false;
    let ready = false;
    function setReady(value) {
      ready = value;
      check.hidden = value;
      now.textContent = noticeNow.textContent = value ? "Relaunch" : "Update now";
      byId("update-later").textContent = value ? "Later" : "Update later";
    }
    async function applyUpdate(quiet = false) {
      if (updating) return;
      updating = now.disabled = check.disabled = noticeActions.hidden = true;
      for (const bar of updateBars) bar.hidden = false;
      now.hidden = false;
      status.textContent = noticeStatus.textContent = ready ? "Relaunching..." : "Downloading update...";
      try {
        if (ready) {
          // PACSman closes here, so keep the buttons off until it does.
          await window.pacsmanDesktop.relaunchUpdate();
          return;
        }
        await window.pacsmanDesktop.portableUpdate(false);
        setReady(true);
        status.textContent = noticeStatus.textContent = "Update ready. Relaunch PACSman to finish. Open studies will close.";
        notice.hidden = settings.open;
      } catch (error) {
        // The verified download is kept, so updating again after a failed relaunch is quick.
        setReady(false);
        status.textContent = noticeStatus.textContent = error.message;
        // Report the failure even if the notice was closed during the download. One that nobody asked for can wait.
        notice.hidden = settings.open || quiet;
      }
      updating = now.disabled = check.disabled = noticeActions.hidden = false;
      for (const bar of updateBars) bar.hidden = true;
    }
    async function checkForUpdate(manual = false) {
      if (check.disabled || updating || ready) return;
      check.disabled = true;
      if (manual) status.textContent = "Checking for updates…";
      try {
        const available = await window.pacsmanDesktop.checkUpdate();
        if (updating) return;
        if (available) {
          noticeStatus.textContent = status.textContent = `PACSman ${available.version} is available.`;
          for (const button of [settingsButton, settingsSection("updates")]) button.setAttribute("data-update-available", "");
          settingsButton.setAttribute("aria-label", "Settings, update available");
          now.hidden = false;
          // An installed copy downloads the update in the background and only says when it is ready.
          if (available.automatic) void applyUpdate(!manual);
          else if (!manual) notice.hidden = false;
        } else if (manual) {
          status.textContent = "PACSman is up to date.";
        }
      } catch (error) {
        if (manual) status.textContent = error.message;
      } finally {
        check.disabled = updating;
      }
    }
    noticeNow.onclick = now.onclick = () => applyUpdate();
    byId("update-later").onclick = byId("update-notice-close").onclick = () => { notice.hidden = true; };
    check.onclick = () => checkForUpdate(true);
    // The first study opens without a download beside it, and a viewer that stays open for days finds updates too.
    setTimeout(checkForUpdate, 60 * 1000);
    setInterval(checkForUpdate, 3 * 60 * 60 * 1000);
    byId("download-full-exe").onclick = () => window.pacsmanDesktop.portableUpdate(true).catch(showSettingsError);
  }
  const downloadLocationPath = byId("download-location-path");
  const chooseDownloadLocation = byId("choose-download-location");
  const resetDownloadLocation = byId("reset-download-location");
  const downloadLimit = byId("download-limit");
  let downloadLocationBusy = false;
  let downloadLocationCustom = false;

  async function updateDownloadLocation(change) {
    if (downloadLocationBusy) return;
    downloadLocationBusy = true;
    chooseDownloadLocation.disabled = resetDownloadLocation.disabled = true;
    showSettingsError();
    try {
      const location = change === undefined ? await json("/api/download-location")
        : typeof change === "number" ? await json("/api/download-limit", { method: "POST",
          headers: { "Content-Type": "application/json" }, body: JSON.stringify({ gigabytes: change }) })
        : await window.pacsmanDesktop.setDownloadLocation(change === "reset");
      if (location) {
        downloadLocationPath.textContent = location.path;
        downloadLocationCustom = location.custom;
        if (document.activeElement !== downloadLimit) downloadLimit.value = location.limit;
        byId("download-used").textContent = `In use now: ${(location.used / 2 ** 30).toFixed(1)} GB.`;
      }
    } catch (error) {
      showSettingsError(error);
    } finally {
      downloadLocationBusy = false;
      chooseDownloadLocation.disabled = false;
      resetDownloadLocation.disabled = !downloadLocationCustom;
    }
  }

  if (window.pacsmanDesktop?.setDownloadLocation) {
    settingsSection("downloads").hidden = false;
    chooseDownloadLocation.onclick = () => updateDownloadLocation("choose");
    downloadLimit.onchange = () => {
      if (downloadLimit.reportValidity()) void updateDownloadLocation(downloadLimit.valueAsNumber);
    };
    resetDownloadLocation.onclick = () => updateDownloadLocation("reset");
  }
  window.pacsmanDesktop?.defaultApp?.().then(registered => {
    byId("default-app").hidden = !registered;
    byId("choose-default-app").onclick = () => window.pacsmanDesktop.defaultApp(true).catch(showSettingsError);
  }).catch(console.error);
  window.pacsmanDesktop?.risExtension?.().then(folder => {
    if (!folder) return;
    settingsSection("ris").hidden = false;
    byId("ris-extension-path").textContent = folder;
    const act = action => action().catch(showSettingsError);
    byId("copy-ris-extension").onclick = event => act(async () => {
      await navigator.clipboard.writeText(folder);
      event.target.textContent = "Copied";
    });
    byId("show-ris-extension").onclick = () => act(() => window.pacsmanDesktop.risExtension(true));
  }).catch(console.error);
  const detectPerformance = byId("auto-detect-performance");
  detectPerformance.onclick = async () => {
    detectPerformance.disabled = true;
    showSettingsError();
    try {
      await budgetRequest;
      graphicsProbe = undefined;
      const previous = preferences;
      preferences = { ...preferences, performanceTier: "auto" };
      try {
        if (!await refreshCacheBudget()) throw new Error("Hardware detection is unavailable.");
        viewerPreferences.save(preferences);
        fillPreferences();
      } catch (error) {
        preferences = previous;
        await refreshCacheBudget();
        throw error;
      }
    } catch (error) {
      showSettingsError(error);
    } finally {
      detectPerformance.disabled = false;
    }
  };

  function fillPreferences() {
    for (const field of preferenceFields) {
      if (field.type === "checkbox") field.checked = preferences[field.name];
      else field.value = preferences[field.name];
    }
    showFasterMpr();
  }

  // Stronger PCs already work this way, so there the switch has nothing to change.
  function showFasterMpr() {
    if (!effectiveProfile) return;
    const automatic = effectiveProfile.requested !== "low";
    const row = byId("faster-mpr"), field = row.querySelector("input");
    row.hidden = false;
    field.disabled = automatic;
    field.checked = automatic || preferences.fasterMpr;
    byId("faster-mpr-automatic").hidden = !automatic;
    byId("faster-mpr-warning").hidden = automatic;
  }

  // Unsaved PACS changes keep the screen open. Every other setting applies as it is changed.
  function closeSettings() {
    if (window.pacsSettings?.unsaved()) {
      showSettingsSection("pacs");
      window.pacsSettings.remind();
    } else settings.close();
  }

  settingsButton.onclick = () => {
    fillPreferences();
    showSettingsSection(settingsNav.querySelector("[aria-current]").dataset.section);
    settings.showModal();
    if (settingsNav.querySelector("[aria-current]").dataset.section === "companion") void window.companionSettings.show();
    settingsNav.querySelector("[aria-current]").focus();
  };
  settingsNav.onclick = event => {
    const button = event.target.closest("button");
    if (button) showSettingsSection(button.dataset.section);
  };
  byId("enable-performance-log").onclick = event => {
    enablePerformanceLogging();
    event.currentTarget.textContent = "Recording";
    event.currentTarget.disabled = true;
    void refreshCacheBudget();
  };
  byId("performance-console").addEventListener("toggle", event => {
    if (event.currentTarget.open) byId("enable-performance-log").click();
  });
  byId("export-performance-log").onclick = () => {
    enablePerformanceLogging();
    byId("download-performance-log").click();
  };
  byId("copy-performance-log").onclick = async event => {
    const button = event.currentTarget;
    try {
      await navigator.clipboard.writeText(performanceReport());
      button.textContent = "Copied";
    } catch {
      button.textContent = "Use Export log";
    }
    setTimeout(() => { button.textContent = "Copy log"; }, 2000);
  };
  byId("viewer-settings-close").onclick = closeSettings;
  settings.addEventListener("keydown", event => {
    // An open list closes first, and Settings stays.
    if (event.key !== "Escape" || (CSS.supports("selector(:open)") && settings.querySelector("select:open"))) return;
    event.preventDefault();
    event.stopPropagation();
    closeSettings();
  });
  settings.addEventListener("cancel", event => {
    event.preventDefault();
    closeSettings();
  });
  // Says what is wrong with a value beside it, instead of in the browser's own bubble.
  settings.addEventListener("invalid", event => {
    event.preventDefault();
    const field = event.target;
    const place = field.closest(".settings-row")?.querySelector("span") ?? field.parentElement;
    const text = place.querySelector(".field-problem") ?? document.createElement("small");
    text.className = "field-problem";
    text.setAttribute("role", "alert");
    text.textContent = field.validationMessage;
    place.append(text);
    field.setAttribute("aria-invalid", "true");
    field.addEventListener("input", () => {
      text.remove();
      field.removeAttribute("aria-invalid");
    }, { once: true });
  }, true);
  settings.addEventListener("pointerdown", event => {
    if (event.target === settings) closeSettings();
  });
  settings.addEventListener("change", event => {
    const field = event.target;
    if (!preferenceFields.includes(field)) return;
    const next = { ...preferences, [field.name]: field.type === "checkbox" ? field.checked : field.value };
    showSettingsError();
    try {
      viewerPreferences.save(next);
    } catch {
      fillPreferences();
      showSettingsError(new Error("Could not save settings on this device."));
      return;
    }
    preferences = next;
    if (field.name === "performanceTier" || field.name === "fasterMpr") void refreshCacheBudget().then(() => scheduleNextMpr());
    if (field.name === "annotations") annotationToggle.setAttribute("aria-pressed", next.annotations);
    if (field.name === "crosshair" && crosshairEnabled !== next.crosshair) setCrosshairEnabled(next.crosshair);
    if (field.name === "shortCrosshair") surfaces.forEach(drawMeasurements);
  });
  function setTool(tool) {
    if (tool === "measure" && activeTool !== "measure") toolBeforeRuler = activeTool;
    activeTool = tool;
    for (const name of interactionTools) byId(name).setAttribute("aria-pressed", name === tool);
    updateRulerMenu();
    reportTools();
  }
  for (const tool of interactionTools) {
    byId(tool).onclick = () => setTool(activeTool === tool ? "scroll" : tool);
  }
  byId("invert").onclick = () => {
    changeViewport(v => { v.invert = !v.invert; });
    updateWindowPresetLabel();
  };
  byId("reset").onclick = () => {
    for (const surface of surfaces) {
      cancelAnimationFrame(zoomAnimations.get(surface)?.frame);
      zoomAnimations.delete(surface);
    }
    stopAutoAlignment();
    comparison?.columns.forEach(resetComparisonOblique);
    const resetSurfaces = volume || mprCuts ? mprSurfaces.filter(core.getImage) : [activeSurface];
    for (const surface of resetSurfaces) setEnhancement(surface, 0);
    if (oblique && volume) resetPlanes();
    if (volume || mprCuts) {
      for (const surface of resetSurfaces) core.reset(surface);
    } else core.reset(activeSurface);
    updateWindowPresetLabel();
  };
  document.addEventListener("keydown", event => {
    if (event.defaultPrevented || event.repeat || event.ctrlKey || event.altKey || event.metaKey ||
        event.target.closest?.("input, textarea, select, [contenteditable], dialog, #viewer-settings")) return;
    const key = event.key.toLowerCase();
    const orientation = { a: "axial", c: "coronal", s: "sagittal" }[key];
    const target = paneMenu?.surface ?? activeSurface;
    if (!event.shiftKey && orientation && core.getImage(target) && (gridPanes.get(target.id)?.geometry || volume || mprCuts)) {
      event.preventDefault();
      closeGridViewMenu(true);
      selectPaneOrientation(target, orientation);
      return;
    }
    if (!event.shiftKey && /^[0-9]$/.test(key) && applyWindowPreset(key)) {
      event.preventDefault();
      return;
    }
    const tool = event.shiftKey ? ({ r: "reset", backspace: "delete-measurement" })[key]
      : { m: "pan", d: "measure", e: "ellipse", b: "scroll", x: "level", r: "rotate-image", z: "zoom", h: "enhance", f3: "crosshair" }[key];
    if (!tool || byId(tool).disabled) return;
    event.preventDefault();
    if (tool === "reset" || tool === "crosshair" || tool === "delete-measurement") byId(tool).click();
    else setTool(tool);
  });

  // A button or list that was clicked keeps the focus, and Space would press it again. It only does that for one reached with the keyboard.
  let focusFromKeyboard = false;
  let lastInputKey = false;
  window.addEventListener("keydown", event => { lastInputKey = event.key !== " "; }, { capture: true });
  window.addEventListener("pointerdown", () => { lastInputKey = false; }, { capture: true });
  window.addEventListener("focusin", () => { focusFromKeyboard = lastInputKey; }, { capture: true });
  document.addEventListener("keydown", event => {
    if (event.key !== " " || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey ||
        document.querySelector("dialog[open]") || event.target.closest?.("input, textarea, [contenteditable]")) return;
    if (event.target.matches?.("select") && CSS.supports("selector(:open)") && event.target.matches(":open")) return;
    if (focusFromKeyboard && event.target.closest?.("button, select, summary, a, [role=button]")) return;
    if (!autoScroll && !activeSurface.checkVisibility({ visibilityProperty: true })) return;
    event.preventDefault();
    if (event.repeat) return;
    if (autoScroll) stopAutoScroll();
    else startAutoScroll(activeSurface);
  });

  const acceptsSeries = event => Array.from(event.dataTransfer?.types || []).includes(seriesDragType);
  for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "auxclick"]) {
    window.addEventListener(type, event => {
      if (event.button === 3 || event.button === 4) event.preventDefault();
    }, { capture: true, passive: false });
  }
  window.addEventListener("keydown", event => {
    if (event.key !== "BrowserForward" || byId("measure").disabled ||
        document.querySelector("dialog[open]")) return;
    event.preventDefault();
    if (!event.repeat) setTool("measure");
  }, { capture: true });
  window.addEventListener("mousedown", event => {
    if (event.button === 1 && event.target.closest?.(".imaging-surface")) event.preventDefault();
  }, { capture: true });
  window.addEventListener("pointermove", event => {
    if (event.pointerType === "mouse" && event.buttons === 0) dragging?.cancel();
    else dragging?.move(event);
  });
  window.addEventListener("pointercancel", event => {
    if (dragging?.startEvent.pointerId === event.pointerId) dragging.cancel();
  });
  window.addEventListener("blur", () => dragging?.cancel());
  window.addEventListener("pointerup", event => dragging?.finish(event));

  function viewDropTarget(event, source) {
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest(".pane");
    if (!target || target === source || target.hidden) return null;
    if (gridLayout) return target.classList.contains("grid-pane") ? target : null;
    return (volume || mprCuts) && mprSurfaces.some(surface => surface.closest(".pane") === target) ? target : null;
  }

  function comparisonViewSlot(pane) {
    const state = gridPanes.get(pane.querySelector(".imaging-surface")?.id);
    const column = comparison?.byPane.get(state);
    return column?.states.length > 1 && column.states[0].geometry ? column.states.indexOf(state) : -1;
  }

  function swapGridPanes(source, target) {
    const first = gridPanes.get(source.dataset.plane);
    const second = gridPanes.get(target.dataset.plane);
    const column = comparison?.byPane.get(first);
    const otherColumn = comparison?.byPane.get(second);
    if (column?.states.length > 1 && column === comparison.byPane.get(second) &&
        comparisonViewSlot(source) >= 0 && comparisonViewSlot(target) >= 0) {
      swapComparisonViews(source, target);
      return;
    }
    const width = Number(dropZone.style.getPropertyValue("--grid-columns"));
    const visible = gridSurfaces.map(surface => surface.closest(".pane")).filter(pane => !pane.hidden);
    // Pin the auto-placed cells so the remaining panes keep their positions.
    const areas = visible.map((pane, i) => {
      const area = getComputedStyle(pane).gridArea;
      return area !== "auto" ? area : (Math.floor(i / width) + 1) + " / " + (i % width + 1);
    });
    visible.forEach((pane, i) => { pane.style.gridArea = areas[i]; });
    const pairs = column && otherColumn && column !== otherColumn &&
      column.states.length === otherColumn.states.length
      ? column.states.map((state, index) => [state.surface.closest(".pane"), otherColumn.states[index].surface.closest(".pane")])
      : [[source, target]];
    for (const [a, b] of pairs) {
      if (a.hidden || b.hidden) continue;
      [a.style.gridArea, b.style.gridArea] = [b.style.gridArea, a.style.gridArea];
    }
    requestAnimationFrame(() => pairs.flat().forEach(pane => {
      if (!pane.hidden) core.resize(gridPanes.get(pane.dataset.plane).surface, true);
    }));
  }

  function swapComparisonViews(source, target) {
    const first = comparisonViewSlot(source), second = comparisonViewSlot(target);
    for (const { states } of comparison.columns) {
      const a = states[first]?.surface.closest(".pane");
      const b = states[second]?.surface.closest(".pane");
      if (!a || !b || a.hidden || b.hidden) continue;
      const area = getComputedStyle(a).gridArea;
      a.style.gridArea = getComputedStyle(b).gridArea;
      b.style.gridArea = area;
    }
    requestAnimationFrame(() => core.getEnabledElements().forEach(({ element }) => core.resize(element, true)));
  }

  function startRollRotate(gesture) {
    const { left, top, width, height } = gesture.surface.getBoundingClientRect();
    gesture.rotationCenter = { x: left + width / 2, y: top + height / 2 };
    gesture.rotationStart = core.getViewport(gesture.surface).rotation || 0;
    gesture.rotationAngle = Math.atan2(gesture.point.y - gesture.rotationCenter.y, gesture.point.x - gesture.rotationCenter.x);
    const state = gridPanes.get(gesture.surface.id);
    const column = comparison?.byPane.get(state);
    const ready = state ? column?.volume : volume;
    if (gesture.point.y >= top + height * .8 || !ready) return;
    const frame = state ? column.oblique ?? comparisonCrosshairFrame(column)
      : oblique ?? makeObliqueMpr(ready, crosshair ?? { x: positions.sagittal, y: positions.coronal, z: index });
    const { h, v } = frame.views[paneView(gesture.surface)];
    gesture.roll = {
      frame, column, h, v, start: { ...gesture.point },
      views: Object.entries(frame.views).map(([plane, basis]) => [plane, { ...basis }]),
    };
  }

  function rollVolume(gesture, x, y, preview) {
    const { frame, column, h, v, start, views } = gesture.roll;
    if (column ? !comparison?.columns.includes(column) : !volume) return;
    const yaw = (x - start.x) * .004;
    const pitch = (y - start.y) * .004;
    for (const [plane, basis] of views) {
      for (const key of ["h", "v", "n"]) {
        frame.views[plane][key] = rotateMprVector(rotateMprVector(basis[key], v, yaw), h, -pitch);
      }
    }
    if (column) {
      if (column.oblique !== frame) {
        clearTimeout(column.timer);
        column.revision++;
        column.states.forEach(state => { state.revision++; });
      }
      column.oblique = frame;
      renderComparisonOblique(column, preview);
    } else {
      oblique = frame;
      byId("reset-planes").disabled = false;
      renderOblique("", preview);
    }
  }

  function startChord(event, gesture) {
    const mode = { 3: "rotate-image", 5: "pan", 6: "zoom" }[event.buttons];
    if (!mode || gesture.chord) return;
    cancelAnimationFrame(gesture.frame);
    cancelAnimationFrame(gesture.zoomFrame);
    gesture.zoomFrame = null;
    gesture.zoomDelta = 0;
    gesture.swapTarget?.classList.remove("is-drop-target");
    gesture.measure = undefined;
    gesture.label = undefined;
    gesture.mode = mode;
    gesture.chord = true;
    if (mode === "rotate-image") startRollRotate(gesture);
  }

  for (const surface of surfaces) {
    const pane = surface.closest(".pane");
    const viewButton = document.createElement("button");
    viewButton.className = "pane-view";
    viewButton.type = "button";
    viewButton.textContent = "View";
    viewButton.setAttribute("aria-label", "View");
    viewButton.setAttribute("aria-controls", "grid-view-menu");
    viewButton.setAttribute("aria-expanded", "false");
    viewButton.onclick = () => {
      if (paneMenu?.trigger === viewButton) closeGridViewMenu(true);
      else openGridViewMenu(surface, viewButton);
    };
    pane.append(viewButton);
    surface.addEventListener("cornerstoneimagerendered", event => {
      traceScrollPaint(surface, event.detail.image);
      const profile = performanceLogging && comparison?.byPane.has(gridPanes.get(surface.id));
      const started = profile ? performance.now() : 0;
      drawMeasurements(surface);
      updateDisplayReadout(surface);
      if (profile) recordPerformance("render-callback", { pane: surface.id, durationMs: ms(performance.now() - started) });
    });
    // Windows can take a canvas back, for example after sleep. It returns empty.
    pane.querySelector(".measurement").addEventListener("contextrestored", event => {
      overlayStates.delete(event.target);
      drawnScales.delete(event.target);
      drawMeasurements(surface);
    });
    const grid = gridPanes.get(surface.id);
    pane.addEventListener("dragover", event => {
      if (!acceptsSeries(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      pane.classList.add("is-drop-target");
    });
    pane.addEventListener("dragleave", event => {
      if (!pane.contains(event.relatedTarget)) pane.classList.remove("is-drop-target");
    });
    pane.addEventListener("drop", event => {
      pane.classList.remove("is-drop-target");
      if (!acceptsSeries(event)) return;
      const text = event.dataTransfer.getData(seriesDragType);
      if (!/^\d+$/.test(text) || !groups[Number(text)]) return;
      event.preventDefault();
      if (grid) {
        selectSurface(surface);
        assignGridSeries(grid, Number(text), true);
      } else if (series.value !== text) {
        series.value = text;
        selectSeries();
      }
    });
    surface.addEventListener("contextmenu", event => {
      event.preventDefault();
      if (event.button !== 2 && core.getImage(surface)) {
        const rect = surface.getBoundingClientRect();
        openPaneTools(surface, rect.left + 12, rect.top + 24);
      }
    });
    surface.addEventListener("dblclick", event => {
      if (event.button !== 0 || pane.hidden || (!gridLayout &&
          (!dropZone.classList.contains("mpr") || !core.getImage(surface)))) return;
      event.preventDefault();
      selectSurface(surface);
      setExpandedPane(pane.classList.contains("is-expanded-pane") ? null : pane);
    });
    surface.addEventListener("auxclick", event => event.preventDefault());
    const wheel = grid ?? {};
    surface.addEventListener("wheel", event => {
      stopAutoScroll();
      const joined = isJoinedSeries(grid ? grid.items : surface === viewport ? stackItems : []);
      // An image that failed to decode must not stop the scroll through joined series.
      if ((!core.getImage(surface) && !joined) || !event.deltaY) return;
      event.preventDefault();
      // Joined series open on their first image, so wheel down moves forward, down the series list.
      const direction = joined ? Math.sign(event.deltaY) : -Math.sign(event.deltaY);
      const paced = grid && comparison?.columns.length >= 3 && comparison.byPane.has(grid);
      wheel.wheelDelta = paced || !wheel.wheelFrame ? direction : wheel.wheelDelta + direction;
      if (wheel.wheelFrame) return;
      const layout = gridLayout;
      const seriesAtInput = grid ? grid.items : stack;
      wheel.wheelFrame = requestAnimationFrame(() => {
        wheel.wheelFrame = null;
        if (layout !== gridLayout || seriesAtInput !== (grid ? grid.items : stack) ||
            (!core.getImage(surface) && !joined) || !wheel.wheelDelta) return;
        if (surface !== activeSurface) selectSurface(surface);
        if (joined && stepToJoinedSeries(surface, wheel.wheelDelta)) return;
        // Already in an animation frame, so the image can be drawn in this one.
        step(surface, wheel.wheelDelta, true);
      });
    }, { passive: false });
    surface.addEventListener("keydown", event => {
      if (event.key === "Delete" && core.getImage(surface)) {
        event.preventDefault();
        selectSurface(surface);
        deleteMeasurement();
        return;
      }
      if (!core.getImage(surface) || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
      event.preventDefault();
      stopAutoScroll();
      selectSurface(surface);
      step(surface, ["ArrowLeft", "ArrowDown"].includes(event.key) ? -1 : 1);
    });
    surface.addEventListener("pointerdown", event => {
      if (gridPanes.has(surface.id) && event.button === 0 && activeSurface !== surface) {
        surface.focus({ preventScroll: true });
        selectSurface(surface);
      }
      if (event.pointerType === "mouse" && dragging?.startEvent.pointerId === event.pointerId) {
        dragging.cancel();
      }
      if (!core.getImage(surface) || dragging) return;
      const label = event.button === 0 && measurementLabelAt(event, surface);
      const resize = !label && event.button === 0 ? rulerHandleAt(event, surface, activeTool !== "measure") : null;
      const handle = !label && !resize && event.button === 0 && activeTool === "scroll"
        ? (grid ? hitComparisonGuide(event, surface) : hitCrosshair(event, surface)) : null;
      const rightDrag = grid || volume || mprCuts ? "swap-view" : "none";
      const mode = label ? "measurement-label" : resize ? "measure" : handle ? (grid ? "comparison-guide" : "crosshair") : [activeTool, "level", rightDrag, "pan", "measure"][event.button];
      if (!mode || (mode === "ellipse" && byId("ellipse").disabled)) return;
      event.preventDefault();
      // Brightness, zoom and position can be changed while the images scroll. Anything else takes over.
      if (!["level", "zoom", "pan"].includes(mode)) stopAutoScroll();
      if ((mode === "measure" || mode === "ellipse") && pendingDraws.has(surface)) {
        imageStatus.textContent = "Wait for the image to finish drawing before measuring.";
        return;
      }
      surface.focus({ preventScroll: true });
      selectSurface(surface);
      const point = { x: event.clientX, y: event.clientY };
      dragging = { surface, mode, handle, startEvent: event, start: point, point, moved: false, remainder: 0, move, finish, cancel: cancelDrag };
      if (mode === "rotate-image") startRollRotate(dragging);
      if (movesCrosshair(handle) || (Array.isArray(handle) && preferences.shortCrosshair)) {
        const state = grid && gridPanes.get(surface.id);
        const center = grid ? comparisonPivot(state, comparison.byPane.get(state)) : crosshairImagePoint(surface);
        const pressed = imagePoint(event, surface);
        if (center) dragging.grip = { x: pressed.x - center.x, y: pressed.y - center.y };
      }
      if (label) {
        dragging.label = label;
        selectedMeasurement = label.line;
        drawMeasurements(surface);
      }
      if (mode === "measure" || mode === "ellipse") {
        if (resize) {
          selectedMeasurement = resize.line;
          dragging.measure = resize.line;
          dragging.resizeEnd = resize.end;
          drawMeasurements(surface);
        } else {
          const spacing = spacingFor(surface);
          if (mode === "measure" && (!spacing || spacing.length !== 2 || !spacing.every(value => Number.isFinite(value) && value > 0))) {
            imageStatus.textContent = "This image has no pixel spacing for measurement.";
            dragging = undefined;
            return;
          }
          const start = imagePoint(event, surface);
          dragging.measure = { start, end: start, spacing, kind: mode };
        }
      }
      surface.setPointerCapture(event.pointerId);
    });
    surface.addEventListener("pointermove", event => {
      if (!dragging && core.getImage(surface)) {
        const resize = rulerHandleAt(event, surface, activeTool !== "measure");
        const label = !!measurementLabelAt(event, surface) || !!resize;
        const handle = !label && activeTool === "scroll" &&
          (grid ? hitComparisonGuide(event, surface) : hitCrosshair(event, surface));
        surface.classList.toggle("crosshair-handle", label || !!handle);
        surface.classList.toggle("crosshair-rotate", handle === "rotate");
        surface.classList.toggle("crosshair-move", movesCrosshair(handle));
      }
    });
    function move(event) {
      startChord(event, dragging);
      if (dragging.chord && event.cancelable) event.preventDefault();
      if (dragging.label) {
        const { line, field, x, y, baseX, baseY } = dragging.label;
        const dx = event.clientX - dragging.start.x, dy = event.clientY - dragging.start.y;
        if (!dragging.moved && Math.hypot(dx, dy) < 4) return;
        dragging.moved = true;
        line[field] = { x: x - baseX + dx, y: y - baseY + dy };
        drawMeasurements(surface);
        return;
      }
      if (dragging.mode === "comparison-guide") {
        if (!dragging.moved && Math.hypot(event.clientX - dragging.start.x, event.clientY - dragging.start.y) < 4) return;
        dragging.moved = true;
        const gesture = dragging;
        gesture.latest = event;
        if (!gesture.frame) gesture.frame = requestAnimationFrame(() => {
          gesture.frame = null;
          if (dragging === gesture) dragComparisonGuide(gesture.latest, gesture);
        });
        return;
      }
      if (dragging.mode === "crosshair") {
        if (!dragging.moved && Math.hypot(event.clientX - dragging.start.x, event.clientY - dragging.start.y) < 4) return;
        dragging.moved = true;
        dragging.latest = event;
        if (dragging.frame) return;
        const gesture = dragging;
        gesture.frame = requestAnimationFrame(() => {
          gesture.frame = null;
          if (dragging !== gesture) return;
          if (gesture.handle === "rotate") {
            gesture.rotation ??= startRotation(gesture.startEvent, surface);
            rotateCrosshair(gesture.latest, gesture);
          } else locateCrosshair(gesture.latest, gesture);
        });
        return;
      }
      const dx = event.clientX - dragging.point.x;
      const dy = event.clientY - dragging.point.y;
      dragging.point = { x: event.clientX, y: event.clientY };
      if (Math.hypot(event.clientX - dragging.start.x, event.clientY - dragging.start.y) >= 4) dragging.moved = true;
      if (dragging.mode === "swap-view") {
        const target = viewDropTarget(event, pane);
        if (target !== dragging.swapTarget) {
          dragging.swapTarget?.classList.remove("is-drop-target");
          target?.classList.add("is-drop-target");
          dragging.swapTarget = target;
        }
      } else if (dragging.mode === "zoom") {
        queueDragZoom(dragging, dy);
      } else if (dragging.mode === "enhance") {
        dragging.enhanceStart ??= Number(surface.dataset.enhance ?? 0);
        const delta = Math.trunc((dragging.start.y - event.clientY) / 6);
        setEnhancement(surface, Math.max(-20, Math.min(20, dragging.enhanceStart + delta)));
      } else if (dragging.mode === "rotate-image") {
        const center = dragging.rotationCenter;
        const angle = Math.atan2(event.clientY - center.y, event.clientX - center.x);
        if (dragging.roll) {
          const gesture = dragging;
          if (gesture.moved && !gesture.frame) gesture.frame = requestAnimationFrame(() => {
            gesture.frame = null;
            if (dragging === gesture) rollVolume(gesture, gesture.point.x, gesture.point.y, true);
          });
        } else {
          const degrees = (angle - dragging.rotationAngle) * 180 / Math.PI;
          changeViewport(settings => { settings.rotation = (dragging.rotationStart + degrees + 720) % 360; }, surface);
        }
      } else if (dragging.mode === "scroll") {
        dragging.remainder -= dy;
        const slices = Math.trunc(dragging.remainder / 8);
        if (slices) {
          dragging.remainder -= slices * 8;
          step(surface, slices);
        }
      } else if (dragging.measure) {
        if (pendingDraws.has(surface)) return;
        dragging.measure[dragging.resizeEnd || "end"] = imagePoint(event, surface);
        drawMeasurements(surface);
      } else if (dragging.mode === "level") {
        dragWindowLevel(surface, dx, dy);
      } else if (dragging.mode === "pan") {
        changeComparisonTransform(surface, v => {
          v.translation.x += dx / v.scale;
          v.translation.y += dy / v.scale;
        });
      }
    }
    function finish(event) {
      if (dragging.mode === "comparison-guide") {
        cancelAnimationFrame(dragging.frame);
        if (dragging.moved) dragComparisonGuide(event, dragging, true);
        else selectMeasurementAt(event, surface);
      }
      if (dragging.mode === "crosshair" &&
          Math.hypot(event.clientX - dragging.start.x, event.clientY - dragging.start.y) < 4) {
        selectMeasurementAt(event, surface);
        dragging = undefined;
        return;
      }
      if (event.button === 2 && ["none", "swap-view"].includes(dragging.mode) &&
          !dragging.moved && !dragging.chord) openPaneTools(surface, event.clientX, event.clientY);
      if (dragging.mode === "crosshair" && dragging.handle === "rotate") {
        if (dragging.rotation) rotateCrosshair(event, dragging, true);
        else if (Math.hypot(event.clientX - dragging.start.x, event.clientY - dragging.start.y) > 4) {
          dragging.rotation = startRotation(dragging.startEvent, surface);
          rotateCrosshair(event, dragging, true);
        }
      } else if (dragging.mode === "crosshair") {
        locateCrosshair(event, dragging);
        if (oblique) renderOblique("", false, new Set());
      }
      if (dragging.mode === "scroll" && !dragging.moved) selectMeasurementAt(event, surface);
      if (dragging.mode === "swap-view") {
        dragging.swapTarget?.classList.remove("is-drop-target");
        const target = viewDropTarget(event, pane);
        if (dragging.moved && target) {
          if (grid) swapGridPanes(pane, target);
          else swapPanes(pane, target);
        }
      }
      if (dragging.mode === "zoom") flushDragZoom(dragging);
      if (dragging.roll && dragging.moved) {
        cancelAnimationFrame(dragging.frame);
        rollVolume(dragging, event.clientX, event.clientY, false);
      }
      // A redraw that began during the gesture makes a new measurement meaningless.
      if (dragging.measure && pendingDraws.has(surface)) {
        if (!dragging.resizeEnd) imageStatus.textContent = "Measurement not added: the image was still drawing.";
        dragging.measure = undefined;
      }
      if (dragging.measure) {
        const { start, end, kind } = dragging.measure;
        const volumeMeasurement = kind === "measure" && calculatingVolume;
        const sufficient = kind === "ellipse" ? Math.abs(start.x - end.x) >= 1 && Math.abs(start.y - end.y) >= 1
          : Math.hypot(start.x - end.x, start.y - end.y) >= .5;
        if (!dragging.resizeEnd && sufficient) {
          if (kind === "ellipse") dragging.measure.hu = ellipseHu(surface, dragging.measure);
          const key = measureKey(surface);
          measurements.set(key, [...(measurements.get(key) || []), dragging.measure]);
          selectedMeasurement = dragging.measure;
          if (volumeMeasurement) {
            const items = gridPanes.get(surface.id)?.items ?? stackItems;
            const study = value(items[0] ?? {}, "0020000D");
            if (volumeStudy !== study) volumeRulers = [];
            volumeStudy = study;
            volumeRulers.push(dragging.measure);
            if (volumeRulers.length === 3) {
              for (const ruler of volumeRulers) ruler.volumeGroup = volumeRulers;
              clearVolumeSession();
            } else updateVolumeCount();
            if (activeTool === "measure") setTool(toolBeforeRuler);
          }
        }
        if (!volumeMeasurement && !calculatingVolume && (!dragging.resizeEnd || activeTool === "measure")) setTool("scroll");
        if (dragging.resizeEnd && dragging.measure.volumeGroup) {
          surfaces.filter(item => item !== surface && !item.closest(".pane").hidden).forEach(drawMeasurements);
        }
        updateControls(true);
      }
      dragging = undefined;
      drawMeasurements(surface);
    }
    function cancelDrag() {
      const gesture = dragging;
      const roll = gesture.roll && gesture.moved;
      const refine = oblique && gesture.mode === "crosshair";
      const column = gesture.mode === "comparison-guide" && comparison?.byPane.get(grid);
      cancelAnimationFrame(gesture.frame);
      cancelAnimationFrame(gesture.zoomFrame);
      gesture.swapTarget?.classList.remove("is-drop-target");
      dragging = undefined;
      if (roll) rollVolume(gesture, gesture.point.x, gesture.point.y, false);
      else if (refine) renderOblique();
      else if (column?.oblique) renderComparisonOblique(column);
      else drawMeasurements(surface);
    }
    surface.addEventListener("lostpointercapture", event => {
      if (dragging?.surface === surface && !(dragging.chord && event.buttons)) cancelDrag();
    });
    surface.addEventListener("pointerleave", () => surface.classList.remove("crosshair-handle", "crosshair-rotate", "crosshair-move"));
    new ResizeObserver(() => {
      if (dropZone.hasAttribute("data-pane-expanded") && !surface.clientWidth) return;
      paneSizes.set(surface, { width: surface.clientWidth, height: surface.clientHeight });
      if (core.getEnabledElements().some(entry => entry.element === surface)) core.resize(surface);
      drawMeasurements(surface);
    }).observe(surface);
  }
  updateLayoutChoice();
}
