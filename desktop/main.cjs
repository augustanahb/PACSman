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
const childWindows = new WeakMap();
const token = randomBytes(32).toString("hex");
const exportToken = randomBytes(32).toString("hex");

function launchGateway() {
  const desktop = __dirname;
  const windows = process.platform === "win32";
  const localPython = path.resolve(desktop, "..", ".venv", windows ? "Scripts/python.exe" : "bin/python");
  const python = process.env.PACSMAN_PYTHON || (existsSync(localPython) ? localPython : windows ? "python" : "python3");
  const executable = app.isPackaged
    ? path.join(process.resourcesPath, "gateway", windows ? "pacsman-gateway.exe" : "pacsman-gateway")
    : python;
  const args = app.isPackaged ? [] : ["-u", path.join(desktop, "gateway.py")];
  gateway = spawn(executable, args, {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      PACSMAN_GATEWAY_TOKEN: token,
      PACSMAN_EXPORT_TOKEN: exportToken,
      PACSMAN_DATA: app.getPath("userData"),
      PACSMAN_ASSETS: app.isPackaged ? path.join(process.resourcesPath, "viewer") : path.dirname(desktop),
    },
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
  const search = route === "/desktop/search.html";
  const toolWindow = Boolean(parent);
  const view = new BrowserWindow({
    parent,
    title: search ? "PACSman Search" : toolWindow ? "PACSman Downloads" : "PACSman",
    width: search ? 1000 : toolWindow ? 1050 : 1440,
    height: toolWindow ? 600 : 900,
    minWidth: toolWindow ? 650 : undefined,
    backgroundColor: "#101010",
    icon: path.join(__dirname, "icons", "pacsman.png"),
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

async function showToolWindow(event, route) {
  const parent = authorizedWindow(event, "/");
  if (!childWindows.has(parent)) childWindows.set(parent, new Map());
  const windows = childWindows.get(parent);
  if (!windows.has(route)) {
    const opening = createWindow(route, parent);
    windows.set(route, opening);
    opening.then(child => child.once("closed", () => windows.delete(route)), () => {});
  }
  const existing = windows.get(route);
  let child;
  try { child = await existing; }
  catch (error) {
    if (windows.get(route) === existing) windows.delete(route);
    throw error;
  }
  if (!child.isDestroyed()) {
    if (child.isMinimized()) child.restore();
    child.show();
    child.focus();
  }
}

ipcMain.handle("pacsman:downloads", event => showToolWindow(event, "/desktop/downloads.html"));
ipcMain.handle("pacsman:search", event => showToolWindow(event, "/desktop/search.html"));

ipcMain.handle("pacsman:open-cached", async (event, entries, target) => {
  entries = validatedEntries(entries);
  const route = new URL(event.senderFrame.url).pathname;
  if (!["/desktop/search.html", "/desktop/downloads.html"].includes(route)) throw Error("Unknown study action.");
  if (!["parent", "add", "new"].includes(target)) throw Error("Unknown study action.");
  const sender = authorizedWindow(event, route);
  const view = target === "new" ? await createWindow("/") : sender.getParentWindow();
  if (!view || view.isDestroyed()) throw Error("The viewer window is unavailable.");
  if (!sender.isDestroyed()) sender.hide();
  view.webContents.send("pacsman:cached-studies", entries, target === "add");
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
    const help = app.isPackaged
      ? "Open a fresh copy of the PACSman package and try again."
      : "Install Python and the gateway requirements, or set PACSMAN_PYTHON to the configured interpreter.";
    dialog.showErrorBox("PACSman could not start", error.message + "\n\n" + help);
    app.quit();
  });
}
