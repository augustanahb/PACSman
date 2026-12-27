"use strict";

importScripts("host.js");

const risPattern = address => {
  const { protocol, hostname } = new URL(address);
  return `${protocol}//${hostname}/*`;
};

// Runs content.js on the RIS the user entered, and nowhere else.
async function connectRis() {
  const { address } = await chrome.storage.local.get("address");
  const pattern = address && risPattern(address);
  const { origins = [] } = await chrome.permissions.getAll();
  const unused = origins.filter(origin => origin !== pattern);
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

chrome.runtime.onInstalled.addListener(async () => {
  connect();
  const { address } = await chrome.storage.local.get("address");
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

// Only the content script on the RIS page sends messages.
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !sender.tab || request?.action !== "openStudy") return;
  void askPacsman(String(request.accession)).then(reply => {
    sendResponse(reply);
    // Later, so that the page gets its reply first.
    setTimeout(() => reloadIfUpdated().catch(console.error), 1000);
  });
  return true;
});
