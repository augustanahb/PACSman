"use strict";

importScripts("host.js");

const { host_permissions: manifestOrigins } = chrome.runtime.getManifest();
const risPattern = address => {
  const { protocol, hostname } = new URL(address);
  return `${protocol}//${hostname}/*`;
};

// Runs content.js on the RIS the user entered, and nowhere else.
async function connectRis() {
  const { address } = await chrome.storage.local.get("address");
  const pattern = address && risPattern(address);
  const { origins = [] } = await chrome.permissions.getAll();
  const unused = origins.filter(origin => origin !== pattern && !manifestOrigins.includes(origin));
  if (unused.length) await chrome.permissions.remove({ origins: unused });
  if ((await chrome.scripting.getRegisteredContentScripts()).length) await chrome.scripting.unregisterContentScripts();
  if (!pattern || !origins.includes(pattern)) return;
  await chrome.scripting.registerContentScripts([
    { id: "ris", matches: [pattern], js: ["content.js"], runAt: "document_start" },
  ]);
  // Pages that are already open keep working without a refresh.
  for (const tab of await chrome.tabs.query({ url: pattern })) {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] }).catch(() => {});
  }
}

let connecting = Promise.resolve();
const connect = () => { connecting = connecting.then(connectRis).catch(console.error); };

chrome.runtime.onInstalled.addListener(async ({ previousVersion }) => {
  connect();
  const { address, target } = await chrome.storage.local.get(["address", "target"]);
  // 0.5.0 had only the tab. The window without an address bar takes its place, and the tab can be chosen again.
  if (previousVersion === "0.5.0" && target === "tab") await chrome.storage.local.set({ target: "window" });
  if (!address) await chrome.tabs.create({ url: "popup.html" });
});
chrome.runtime.onStartup.addListener(connect);
chrome.permissions.onAdded.addListener(connect);
chrome.storage.onChanged.addListener(changes => { if (changes.address) connect(); });

// PACSman updates replace the files in this folder. The browser keeps the old version until a reload.
async function reloadIfUpdated() {
  const manifest = await (await fetch("manifest.json", { cache: "no-store" })).json();
  if (manifest.version !== chrome.runtime.getManifest().version) chrome.runtime.reload();
}

// Whether the study of a report should open by itself. A refresh, or another tab with the same report, does not
// open it again. This also notes the studies opened with View Image.
async function isNewStudy(tab, accession) {
  const { last, tabs = {} } = await chrome.storage.session.get(["last", "tabs"]);
  const isNew = accession !== last && accession !== tabs[tab];
  await chrome.storage.session.set({ last: accession, tabs: { ...tabs, [tab]: accession } });
  return isNew;
}
let noting = Promise.resolve();
const noteStudy = (tab, accession) => noting = noting.catch(() => {}).then(() => isNewStudy(tab, accession));

async function openStudy(tab, accession, automatic) {
  const isNew = await noteStudy(tab, accession);
  if (automatic && !isNew) return { ok: true };
  const { target } = await chrome.storage.local.get({ target: "app" });
  return target !== "app" ? openInBrowser(accession, automatic, target) : askPacsman(accession, automatic);
}

// The window opens where it was last, and fills the screen the first time. "popup" has a title bar but no address bar.
async function createWindow(url) {
  const { place: { state, ...bounds } } = await chrome.storage.local.get({ place: { state: "maximized" } });
  // The browser refuses a place on a screen that is no longer there.
  const created = await chrome.windows.create({ type: "popup", url, ...bounds })
    .catch(() => chrome.windows.create({ type: "popup", url }));
  await chrome.storage.session.set({ viewerWindow: created.id });
  if (state === "maximized") await chrome.windows.update(created.id, { state });
  return created.tabs[0];
}

chrome.windows.onBoundsChanged.addListener(async ({ id, state, left, top, width, height }) => {
  const { viewerWindow } = await chrome.storage.session.get("viewerWindow");
  if (id !== viewerWindow || (state !== "normal" && state !== "maximized")) return;
  await chrome.storage.local.set({ place: { state, left, top, width, height } });
});

// One window or tab shows the studies, like the app's window, and stays where it is until it is closed.
// Companion gives the address, which works once.
async function openInBrowser(accession, automatic, target) {
  const { viewer } = await chrome.storage.session.get("viewer");
  const tab = viewer && await chrome.tabs.get(viewer).catch(() => null);
  const open = /^http:\/\/127\.0\.0\.1:\d+\//.test(tab?.url);
  const reply = await askPacsman(accession, automatic, !open);
  if (!reply.ok) return reply;
  let shown = tab;
  if (reply.url) {
    if (!/^http:\/\/127\.0\.0\.1:\d+\/#[a-f0-9]{32}$/.test(reply.url)) return { ok: false, message: hostMessages.no_reply };
    shown = target === "tab" ? await chrome.tabs.create({ url: reply.url }) : await createWindow(reply.url);
    await chrome.storage.session.set({ viewer: shown.id });
  } else await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(shown.windowId, { focused: true });
  return { ok: true };
}

// Only the content script on the RIS page sends messages.
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !sender.tab || request?.action !== "openStudy") return;
  void openStudy(sender.tab.id, String(request.accession), request.automatic === true).then(reply => {
    sendResponse(reply);
    // Later, so that the page gets its reply first.
    setTimeout(() => reloadIfUpdated().catch(console.error), 1000);
  });
  return true;
});
