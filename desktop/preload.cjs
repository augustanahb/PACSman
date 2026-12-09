"use strict";

const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("pacsmanDesktop", Object.freeze({
  diskBackedZip: true,
  showDownloads: () => ipcRenderer.invoke("pacsman:downloads"),
  openCachedStudies: (studies, target) => ipcRenderer.invoke("pacsman:open-cached", studies, target),
  exportStudies: (studies, zip) => ipcRenderer.invoke("pacsman:export", studies, zip),
  onCachedStudies: callback => { ipcRenderer.on("pacsman:cached-studies", (_event, studies) => callback(studies)); },
}));
