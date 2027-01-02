"use strict";

(() => {
  // The patient list is the Search page inside the viewer window, and works through the viewer.
  if (window.parent !== window) {
    window.pacsmanDesktop = window.parent.pacsmanStartPage.desktop;
    return;
  }
  const invoke = (command, args) => window.__TAURI__.core.invoke(command, args)
    .catch(error => { throw new Error(String(error)); });
  const { listen } = window.__TAURI__.event;
  let connection;
  let starting;
  let zipStorage;

  async function connect() {
    if (connection) return connection;
    starting ||= invoke("pacs_connection").then(value => (connection = value))
      .finally(() => { starting = undefined; });
    return starting;
  }

  async function request(path, options) {
    if (!/^\/(?:api|dicomweb)\//.test(path)) throw Error("Unknown PACS request.");
    const send = async () => {
      const gateway = await connect();
      const url = new URL(path, gateway.origin);
      if (url.origin !== gateway.origin) throw Error("Unknown PACS server.");
      const headers = new Headers(options?.headers);
      // WebView2 asks the gateway for permission before each new address that has a custom header. That doubles
      // the requests for a study. A read can carry the token in Accept, which needs no permission.
      if (options?.method && options.method.toUpperCase() !== "GET") headers.set("X-PACSman-Session", gateway.token);
      else headers.set("Accept", "application/dicom;session=" + gateway.token);
      return fetch(url, { ...options, headers, redirect: "error" });
    };
    try {
      return await send();
    } catch (error) {
      if (options?.signal?.aborted) throw error;
      // Retry only reads after losing a gateway. A retrieval or delete may already have run.
      connection = undefined;
      if (options?.method && options.method.toUpperCase() !== "GET") throw error;
      return send();
    }
  }

  async function prepareZipStorage() {
    zipStorage ||= (async () => {
      const root = await navigator.storage.getDirectory();
      const directory = await root.getDirectoryHandle("pacsman-imports", { create: true });
      for await (const entry of directory.values()) {
        if (entry.kind === "directory" && /^[a-f\d-]{36}$/i.test(entry.name)) {
          const remove = () => directory.removeEntry(entry.name, { recursive: true }).catch(() => {});
          if (!navigator.locks) await remove();
          else await navigator.locks.request("pacsman-import-" + entry.name, { ifAvailable: true },
            lock => lock && remove());
        }
      }
      return directory;
    })();
    return zipStorage;
  }

  // A browser tab has no windows, files or updates of its own. The viewer leaves out what is not here.
  const appOnly = window.pacsmanBrowserTab ? ["saveSnapshot", "setDownloadLocation", "setCompanionFolder", "companionService",
    "portableUpdate", "checkUpdate", "onOpenedFiles", "defaultApp", "risExtension"] : [];
  const windowLabel = window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label ?? "";
  const desktop = {
    diskBackedZip: typeof navigator.storage?.getDirectory === "function",
    prepareZipStorage,
    hardware: () => invoke("viewer_hardware"),
    request,
    dicomUrl: path => new URL(path, connection.origin).href,
    async readCachedDicom(url) {
      const resource = new URL(url);
      if (resource.origin !== connection?.origin || !resource.pathname.startsWith("/dicomweb/")) {
        throw Error("Unknown cached DICOM image.");
      }
      const refuse = status => Object.assign(new Error(`Could not read the cached DICOM image (HTTP ${status}).`), { status });
      const read = await sliceReader.read(url, "application/dicom;session=" + connection.token).catch(() => undefined);
      if (read?.buffer) return read.buffer;
      if (read) throw refuse(read.status);
      // The gateway or the reading thread stopped. A plain request also connects to a restarted gateway.
      const response = await request(resource.pathname + resource.search);
      if (!response.ok) throw refuse(response.status);
      return response.arrayBuffer();
    },
    // Read many images of one series. An image that needs a decoder, or could not be read, is undefined.
    async readCachedSlices(urls) {
      const paths = urls.map(url => /^(.+\/series\/[^/]+)\/instances\/([^/]+)\/file$/.exec(url));
      const series = paths[0]?.[1];
      if (!connection || !series?.startsWith(connection.origin + "/dicomweb/") || paths.some(path => path?.[1] !== series)) {
        throw Error("Unknown cached DICOM series.");
      }
      return sliceReader.readMany(series + "/files?instances=" + paths.map(path => path[2]).join(","),
        "application/dicom;session=" + connection.token);
    },
    dicomHeaders: requestUrl => {
      if (connection && requestUrl?.replace(/^wadouri:/, "").startsWith(connection.origin + "/dicomweb/")) {
        return { "X-PACSman-Session": connection.token };
      }
    },
    showDownloads: () => invoke("pacs_show_tool", { tool: "downloads" }),
    saveSnapshot: png => invoke("save_snapshot", png),
    setDownloadLocation: reset => invoke("pacs_set_download_location", { reset }),
    setCompanionFolder: reset => invoke("pacs_set_companion_folder", { reset }),
    companionService: enable => invoke("pacs_companion_service", { enable }),
    portableUpdate: navigator.userAgent.includes("Windows") ? full => invoke("pacs_portable_update", { full }) : undefined,
    relaunchUpdate: () => invoke("pacs_relaunch_update"),
    checkUpdate: navigator.userAgent.includes("Windows") ? () => invoke("pacs_check_update") : undefined,
    progressivePacs: true,
    managedDownloads: true,
    reportTransferProgress: progress => invoke("pacs_transfer_progress", { progress }),
    onTransferProgress: callback => listen("pacsman-transfer-progress", event => callback(event.payload)),
    // Resolves to false if the person moved on after they asked for the studies, at `requested`. Once they
    // have arrived, the viewer then says that they are ready, by this `name`. Without `focus`, the window in front stays there.
    openCachedStudies: (entries, target, progressive = false, { requested = Date.now(), name, focus } = {}) =>
      invoke("pacs_open_studies", { entries, target, progressive, requested, name: name?.slice(0, 250), focus }),
    // The person looked at something else at this time. `changed` if the study on screen went away too.
    browsed: (at = Date.now(), changed = false) => invoke("pacs_browsed", { at, changed }),
    // Whether they did so after they asked for a study at this time.
    movedOn: requested => invoke("pacs_moved_on", { requested }),
    // The viewer window that this page belongs to. Studies on their way to it stop when another one replaces them.
    viewer: windowLabel.slice(Math.max(0, windowLabel.indexOf("viewer-"))),
    async stopOpening(studies = []) {
      const response = await window.pacsmanDesktop.request("/api/retrieve/stop", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ viewer: window.pacsmanDesktop.viewer, studies }),
      });
      if (!response.ok) throw Error((await response.json()).error);
    },
    onStudyReady: callback => listen("pacsman-study-ready", event => callback(event.payload)),
    onOpenedFiles: callback => listen("pacsman-opened-files", callback).then(callback),
    takeOpenedFiles: () => invoke("pacs_take_files"),
    filesBeside: () => invoke("pacs_files_beside"),
    readOpenedFile: (id, limit) => invoke("pacs_read_file", { id, limit }),
    defaultApp: (show = false) => invoke("pacs_default_app", { show }),
    risExtension: (show = false) => invoke("pacs_ris_extension", { show }),
    onRisReport: callback => listen("pacsman-ris-report", callback).then(callback),
    takeRisReport: () => invoke("pacs_take_report"),
    openRisReport: accession => invoke("pacs_open_report", { accession }),
    takeHandoff: () => invoke("pacs_take_handoff"),
    reportRisStatus: (text, choose = false) => invoke("pacs_handoff_status", { text, choose }),
    onRisStatus: callback => listen("pacsman-ris-status", event => callback(event.payload)),
    closeCachedStudies: () => invoke("pacs_close_studies"),
    exportStudies: (entries, { zip, format, fps }, id) => invoke("pacs_export", { entries, zip, format, fps, id }),
    onCachedStudies(callback) {
      const receive = ({ entries, append, progressive, requested, name }) => callback(entries, append, progressive, { requested, name });
      listen("pacsman-cached-studies", event => receive(event.payload))
        .then(() => invoke("pacs_take_studies"))
        .then(payload => { if (payload) receive(payload); })
        .catch(error => { document.querySelector("#image-status").textContent = String(error); });
    },
  };
  for (const name of appOnly) delete desktop[name];
  window.pacsmanDesktop = Object.freeze(desktop);
})();
