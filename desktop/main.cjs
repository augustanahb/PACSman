"use strict";

const { app, BrowserWindow, dialog, ipcMain, session } = require("electron");
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { existsSync } = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

app.setName("PACSman");
let window;
let gateway;
let origin;
let viewerSession;
const downloadsWindows = new Map();
const token = randomBytes(32).toString("hex");
const exportToken = randomBytes(32).toString("hex");

function launchGateway() {
  const desktop = __dirname;
  const localPython = path.resolve(desktop, "..", ".venv", "Scripts", "python.exe");
  const python = process.env.PACSMAN_PYTHON || (existsSync(localPython) ? localPython : "python");
  gateway = spawn(python, ["-u", path.join(desktop, "gateway.py")], {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PACSMAN_GATEWAY_TOKEN: token, PACSMAN_EXPORT_TOKEN: exportToken, PACSMAN_DATA: app.getPath("userData") },
  });
  gateway.stderr.pipe(process.stderr);
  const lines = readline.createInterface({ input: gateway.stdout });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("The local PACS gateway did not start.")), 12000);
    const rejectStart = error => { clearTimeout(timer); reject(error); };
    gateway.once("error", rejectStart);
    gateway.once("exit", code => rejectStart(new Error("The PACS gateway exited with code " + code + ".")));
    lines.on("line", line => {
      const match = /^Viewer: (http:\/\/127\.0\.0\.1:\d+)$/.exec(line);
      if (!match) return;
      clearTimeout(timer);
      resolve(match[1]);
    });
  });
}

async function openDesktop() {
  origin = await launchGateway();
  viewerSession = session.fromPartition("persist:pacsman-desktop", { cache: false });
  await viewerSession.clearStorageData({ storages: ["filesystem"] });
  viewerSession.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
  viewerSession.setPermissionCheckHandler(() => false);
  viewerSession.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, (details, done) => {
    done({ cancel: new URL(details.url).origin !== origin });
  });
  viewerSession.webRequest.onBeforeSendHeaders({ urls: [origin + "/*"] }, (details, done) => {
    done({ requestHeaders: { ...details.requestHeaders, "X-PACSman-Session": token } });
  });

  window = await createWindow("/");
}

async function createWindow(route, parent) {
  const downloads = Boolean(parent);
  const view = new BrowserWindow({
    parent,
    title: downloads ? "PACSman Downloads" : "PACSman",
    width: downloads ? 1050 : 1440,
    height: downloads ? 600 : 900,
    minWidth: downloads ? 650 : undefined,
    backgroundColor: "#101010",
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      session: viewerSession,
      preload: path.join(__dirname, "preload.cjs"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  view.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  view.webContents.on("will-navigate", event => event.preventDefault());
  view.webContents.on("will-redirect", event => event.preventDefault());
  view.once("ready-to-show", () => view.show());
  try {
    await view.loadURL(origin + route);
    return view;
  } catch (error) {
    view.destroy();
    throw error;
  }
}

function authorizedWindow(event, route) {
  if (event.senderFrame !== event.sender.mainFrame ||
      new URL(event.senderFrame.url).origin !== origin ||
      new URL(event.senderFrame.url).pathname !== route) throw Error("Unknown PACSman window.");
  return BrowserWindow.fromWebContents(event.sender);
}

function validatedEntries(entries) {
  if (!Array.isArray(entries) || !entries.length || entries.length > 3000) throw Error("Select up to 3,000 studies.");
  return entries.map(entry => {
    if (typeof entry?.study !== "string" || entry.study.length > 64 ||
        !/^\d+(\.\d+)+$/.test(entry.study) || typeof entry.cache !== "string" ||
        !/^[a-f0-9]{16}$/.test(entry.cache)) throw Error("Invalid cached study.");
    return { study: entry.study, cache: entry.cache };
  });
}

ipcMain.handle("pacsman:downloads", async event => {
  const parent = authorizedWindow(event, "/");
  let existing = downloadsWindows.get(parent);
  if (!existing) {
    existing = createWindow("/desktop/downloads.html", parent);
    downloadsWindows.set(parent, existing);
    try {
      const child = await existing;
      child.once("closed", () => downloadsWindows.delete(parent));
    } catch (error) {
      downloadsWindows.delete(parent);
      throw error;
    }
  }
  const child = await existing;
  if (child.isMinimized()) child.restore();
  child.focus();
});

ipcMain.handle("pacsman:open-cached", async (event, entries, target) => {
  entries = validatedEntries(entries);
  const route = target === "parent" ? "/desktop/downloads.html" : "/";
  const sender = authorizedWindow(event, route);
  const view = target === "parent" ? sender.getParentWindow()
    : target === "new" ? await createWindow("/") : null;
  if (!view || view.isDestroyed()) throw Error("The viewer window is unavailable.");
  view.webContents.send("pacsman:cached-studies", entries);
  view.focus();
});

ipcMain.handle("pacsman:export", async (event, entries, zip) => {
  const sender = authorizedWindow(event, "/desktop/downloads.html");
  entries = validatedEntries(entries);
  if (typeof zip !== "boolean") throw Error("Invalid export format.");
  const { canceled, filePaths } = await dialog.showOpenDialog(sender, {
    title: "Choose a folder for the DICOM export",
    properties: ["openDirectory", "createDirectory"],
  });
  if (canceled || !filePaths.length) return null;
  const response = await fetch(origin + "/api/downloads/export", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin,
      "X-PACSman-Session": token, "X-PACSman-Export": exportToken },
    body: JSON.stringify({ entries, zip, folder: filePaths[0] }),
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error || "DICOM export failed.");
  return result;
});

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => {
    const view = window && !window.isDestroyed() ? window : BrowserWindow.getAllWindows()[0];
    if (view?.isMinimized()) view.restore();
    view?.focus();
  });
  app.on("window-all-closed", () => app.quit());
  app.on("before-quit", () => gateway?.kill());
  app.whenReady().then(openDesktop).catch(error => {
    dialog.showErrorBox("PACSman could not start",
      error.message + "\n\nInstall Python and the gateway requirements, or set PACSMAN_PYTHON to the configured interpreter.");
    app.quit();
  });
}
