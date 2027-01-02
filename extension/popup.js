"use strict";

const byId = id => document.getElementById(id);
const address = byId("address");
const enabled = byId("enabled");
const automatic = byId("automatic");
const targets = document.getElementsByName("target");
const risStatus = byId("ris-status");

// Same form as in background.js. A match pattern without a port covers every port.
const risPattern = ({ protocol, hostname }) => `${protocol}//${hostname}/*`;

async function showRis() {
  const saved = await chrome.storage.local.get({ enabled: true, automatic: true, target: "app", address: "" });
  enabled.checked = saved.enabled;
  enabled.disabled = false;
  automatic.checked = saved.automatic;
  automatic.disabled = !saved.enabled;
  for (const target of targets) {
    target.checked = target.value === saved.target;
    target.disabled = false;
  }
  if (saved.address) {
    address.value = saved.address;
    const allowed = await chrome.permissions.contains({ origins: [risPattern(new URL(saved.address))] });
    risStatus.textContent = allowed ? "Connected to your RIS."
      : "Not connected yet. Click Connect and allow access to your RIS.";
    return;
  }
  // The popup can read the address of the tab it was opened on.
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (/^https?:/.test(tab?.url)) address.value = new URL(tab.url).origin;
  risStatus.textContent = address.value ? "If this is your RIS, click Connect."
    : "Paste the address of your RIS, or open the RIS and click this extension's icon there.";
}

byId("ris").addEventListener("submit", async event => {
  event.preventDefault();
  const ris = new URL(address.value);
  if (!/^https?:$/.test(ris.protocol)) {
    risStatus.textContent = "The address must start with http:// or https://.";
    return;
  }
  // The browser can close this popup when it asks for permission, so save first. background.js does the rest.
  void chrome.storage.local.set({ address: ris.origin });
  await chrome.permissions.request({ origins: [risPattern(ris)] });
  await showRis();
});

enabled.addEventListener("change", () => {
  automatic.disabled = !enabled.checked;
  void chrome.storage.local.set({ enabled: enabled.checked });
});
automatic.addEventListener("change", () => chrome.storage.local.set({ automatic: automatic.checked }));

for (const target of targets) target.addEventListener("change", () => chrome.storage.local.set({ target: target.value }));

async function checkLink() {
  // The host refuses an empty accession and starts nothing, so this only shows whether it answers.
  const reply = await askPacsman("");
  byId("pacsman-status").textContent = reply.error === "invalid_request" ? "Linked to PACSman." : reply.message;
}

void showRis();
void checkLink();
