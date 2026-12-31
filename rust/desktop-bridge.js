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

  window.pacsmanDesktop = Object.freeze({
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
    showCompanionStudies: /Windows|Linux/.test(navigator.userAgent)
      ? () => invoke("pacs_show_tool", { tool: "companion" }) : undefined,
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
    openCachedStudies: (entries, target, progressive = false) => invoke("pacs_open_studies", { entries, target, progressive }),
    onOpenedFiles: callback => listen("pacsman-opened-files", callback).then(callback),
    takeOpenedFiles: () => invoke("pacs_take_files"),
    filesBeside: () => invoke("pacs_files_beside"),
    readOpenedFile: (id, limit) => invoke("pacs_read_file", { id, limit }),
    defaultApp: (show = false) => invoke("pacs_default_app", { show }),
    risExtension: (show = false) => invoke("pacs_ris_extension", { show }),
    takeHandoff: () => invoke("pacs_take_handoff"),
    reportRisStatus: (text, choose = false) => invoke("pacs_handoff_status", { text, choose }),
    onRisStatus: callback => listen("pacsman-ris-status", event => callback(event.payload)),
    closeCachedStudies: () => invoke("pacs_close_studies"),
    exportStudies: (entries, zip, format) => invoke("pacs_export", { entries, zip, format }),
    onCachedStudies(callback) {
      const receive = ({ entries, append, progressive }) => callback(entries, append, progressive);
      listen("pacsman-cached-studies", event => receive(event.payload))
        .then(() => invoke("pacs_take_studies"))
        .then(payload => { if (payload) receive(payload); })
        .catch(error => { document.querySelector("#image-status").textContent = String(error); });
    },
  });
})();
