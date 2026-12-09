"use strict";

const { app, BrowserWindow, dialog, session } = require("electron");
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { existsSync } = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

app.setName("PACSman");
let window;
let gateway;
const token = randomBytes(32).toString("hex");

function launchGateway() {
  const desktop = __dirname;
  const localPython = path.resolve(desktop, "..", ".venv", "Scripts", "python.exe");
  const python = process.env.PACSMAN_PYTHON || (existsSync(localPython) ? localPython : "python");
  gateway = spawn(python, ["-u", path.join(desktop, "gateway.py")], {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PACSMAN_GATEWAY_TOKEN: token, PACSMAN_DATA: app.getPath("userData") },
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
  const origin = await launchGateway();
  const viewerSession = session.fromPartition("persist:pacsman-desktop", { cache: false });
  await viewerSession.clearStorageData({ storages: ["filesystem"] });
  viewerSession.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
  viewerSession.setPermissionCheckHandler(() => false);
  viewerSession.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, (details, done) => {
    done({ cancel: new URL(details.url).origin !== origin });
  });
  viewerSession.webRequest.onBeforeSendHeaders({ urls: [origin + "/*"] }, (details, done) => {
    done({ requestHeaders: { ...details.requestHeaders, "X-PACSman-Session": token } });
  });

  window = new BrowserWindow({
    title: "PACSman",
    width: 1440,
    height: 900,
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
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", event => event.preventDefault());
  window.webContents.on("will-redirect", event => event.preventDefault());
  window.once("ready-to-show", () => window.show());
  await window.loadURL(origin);
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.on("window-all-closed", () => app.quit());
  app.on("before-quit", () => gateway?.kill());
  app.whenReady().then(openDesktop).catch(error => {
    dialog.showErrorBox("PACSman could not start",
      error.message + "\n\nInstall Python and the gateway requirements, or set PACSMAN_PYTHON to the configured interpreter.");
    app.quit();
  });
}
