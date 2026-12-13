"use strict";

(() => {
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
      headers.set("X-PACSman-Session", gateway.token);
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
          await directory.removeEntry(entry.name, { recursive: true });
        }
      }
      return directory;
    })();
    return zipStorage;
  }

  window.pacsmanDesktop = Object.freeze({
    diskBackedZip: typeof navigator.storage?.getDirectory === "function",
    prepareZipStorage,
    memoryBudget: () => invoke("viewer_memory_budget"),
    request,
    dicomUrl: path => new URL(path, connection.origin).href,
    dicomHeaders: imageId => {
      if (connection && imageId.startsWith("wadouri:" + connection.origin + "/dicomweb/")) {
        return { "X-PACSman-Session": connection.token };
      }
    },
    showSearch: () => invoke("pacs_show_tool", { tool: "search" }),
    showDownloads: () => invoke("pacs_show_tool", { tool: "downloads" }),
    progressivePacs: true,
    managedDownloads: true,
    reportTransferProgress: progress => invoke("pacs_transfer_progress", { progress }),
    onTransferProgress: callback => listen("pacsman-transfer-progress", event => callback(event.payload)),
    openCachedStudies: (entries, target, progressive = false) => invoke("pacs_open_studies", { entries, target, progressive }),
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
