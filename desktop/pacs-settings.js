"use strict";

// PACS settings: local AE Title / listener port plus a list of PACS servers.
// Changes stay in a draft until Save. The gateway validates everything again.
(() => {
  const byId = (id) => document.getElementById(id);
  const select = byId("pacs-server");
  const dialog = byId("pacs-settings");
  const form = byId("pacs-settings-form");
  const serverList = byId("server-list");
  const editor = byId("server-editor");
  const message = byId("settings-message");
  const verifyResult = byId("verify-result");
  const field = {
    description: byId("srv-description"), host: byId("srv-host"), port: byId("srv-port"),
    ae_title: byId("srv-ae"), retrieve: byId("srv-retrieve"),
  };
  const STORAGE_KEY = "pacs-server";
  const HINTS = {
    "C-GET": "The PACS sends images back over the connection this computer opens. No inbound firewall rule is needed.",
    "C-MOVE": "The PACS opens a new connection to this computer's listener. Register this AE Title, this computer's IP address and the listener port in the PACS, and allow the port through the firewall.",
  };

  let saved = { local: { ae_title: "", listener_port: "" }, servers: [], selected: "", listener: {} };
  let draft = null;
  let current = null; // id of the server shown in the editor

  async function api(url, body) {
    const response = await (window.pacsmanDesktop?.request || fetch)(url, body === undefined ? undefined : {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "The gateway returned an error.");
    return data;
  }

  const label = (server) => server.description.trim() || `${server.ae_title || "New server"}`;

  // ---- server picker in the PACS menu -------------------------------------

  function fillPicker(selectedId) {
    const search = byId("search").querySelector("button[type=submit]");
    if (saved.servers.length && search.dataset.noServers) { search.disabled = false; delete search.dataset.noServers; }
    select.replaceChildren();
    for (const server of saved.servers) {
      const option = document.createElement("option");
      option.value = server.id;
      option.textContent = label(server);
      option.title = `${server.ae_title} @ ${server.host}:${server.port} (${server.retrieve})`;
      select.append(option);
    }
    const wanted = [selectedId, localStorage.getItem(STORAGE_KEY), saved.selected]
      .find((id) => id && saved.servers.some((server) => server.id === id));
    if (wanted) select.value = wanted;
    select.disabled = !saved.servers.length;
    if (!saved.servers.length) {
      search.disabled = true;
      search.dataset.noServers = "1";
      byId("status").textContent = "No PACS server is configured. Click the gear to add one.";
    }
    window.dispatchEvent(new Event("pacs-search-refresh"));
  }

  select.addEventListener("change", () => {
    try { localStorage.setItem(STORAGE_KEY, select.value); } catch { /* storage may be blocked */ }
  });

  async function loadSettings() {
    try {
      saved = await api("/api/settings");
      fillPicker();
    } catch (error) {
      byId("status").textContent = error.message;
      return error;
    }
  }

  // ---- dialog ------------------------------------------------------------

  const copy = (value) => JSON.parse(JSON.stringify(value));
  const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, "0")).join("");
  const currentServer = () => draft.servers.find((server) => server.id === current);

  function renderListenerStatus() {
    const listener = saved.listener || {};
    const text = byId("listener-status");
    text.textContent = listener.message ? `Listener: ${listener.message}` : "";
    text.classList.toggle("bad", listener.state === "error");
  }

  function renderList() {
    serverList.replaceChildren();
    for (const server of draft.servers) {
      const li = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.setAttribute("aria-pressed", String(server.id === current));
      button.textContent = label(server);
      const detail = document.createElement("span");
      detail.textContent = `${server.ae_title || "—"} @ ${server.host || "—"}:${server.port || "—"} · ${server.retrieve}`;
      button.append(detail);
      button.addEventListener("click", () => { current = server.id; renderList(); renderEditor(); });
      li.append(button);
      serverList.append(li);
    }
    byId("server-remove").disabled = !current;
  }

  function renderEditor() {
    const server = currentServer();
    editor.hidden = !server;
    byId("no-server").hidden = Boolean(server);
    verifyResult.textContent = "";
    verifyResult.className = "";
    if (!server) return;
    for (const [key, input] of Object.entries(field)) input.value = server[key];
    byId("retrieve-hint").textContent = HINTS[server.retrieve];
    byId("srv-last-slices-first").checked = server.last_slices_first === true;
    byId("srv-last-slices-first").disabled = server.retrieve !== "C-GET";
  }

  byId("srv-last-slices-first").addEventListener("change", event => {
    const server = currentServer();
    if (server) server.last_slices_first = event.target.checked;
  });

  for (const [key, input] of Object.entries(field)) {
    input.addEventListener("input", () => {
      const server = currentServer();
      if (!server) return;
      server[key] = input.value;
      if (key === "retrieve") {
        byId("retrieve-hint").textContent = HINTS[server.retrieve];
        byId("srv-last-slices-first").disabled = server.retrieve !== "C-GET";
      }
      renderList();
    });
  }

  function openDialog() {
    draft = copy(saved);
    draft.selected = select.value || saved.selected;
    current = draft.servers.some((server) => server.id === draft.selected) ? draft.selected : draft.servers[0]?.id ?? null;
    byId("local-ae").value = draft.local.ae_title;
    byId("listener-port").value = draft.local.listener_port;
    message.textContent = "";
    renderListenerStatus();
    renderList();
    renderEditor();
    dialog.showModal();
  }

  byId("open-pacs-settings").addEventListener("click", openDialog);
  byId("settings-close").addEventListener("click", () => dialog.close());
  byId("settings-cancel").addEventListener("click", () => dialog.close());

  byId("server-add").addEventListener("click", () => {
    const server = { id: newId(), description: "", host: "", port: "104", ae_title: "", retrieve: "C-GET" };
    draft.servers.push(server);
    current = server.id;
    renderList();
    renderEditor();
    field.description.focus();
  });

  byId("server-remove").addEventListener("click", () => {
    const index = draft.servers.findIndex((server) => server.id === current);
    if (index < 0) return;
    draft.servers.splice(index, 1);
    current = draft.servers[Math.min(index, draft.servers.length - 1)]?.id ?? null;
    renderList();
    renderEditor();
  });

  // ---- validation (mirrors the gateway) ------------------------------------

  const validAe = (value) => /^[\x20-\x5b\x5d-\x7e]{1,16}$/.test(value.trim());
  const validPort = (value) => /^\d{1,5}$/.test(String(value).trim()) && Number(value) >= 1 && Number(value) <= 65535;
  const validHost = (value) => {
    const host = value.trim();
    return /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(host) || /^[0-9A-Fa-f:]+$/.test(host) && host.includes(":");
  };

  function problem() {
    if (!validAe(draft.local.ae_title)) return { text: "This workstation's AE Title must be 1–16 printable characters." };
    if (!validPort(draft.local.listener_port)) return { text: "Listener port must be a number from 1 to 65535." };
    for (const server of draft.servers) {
      const name = server.description.trim() || "PACS server";
      const check = [
        [validHost(server.host), `${name}: enter the PACS IP address or host name.`, field.host],
        [validPort(server.port), `${name}: PACS port must be a number from 1 to 65535.`, field.port],
        [validAe(server.ae_title), `${name}: PACS AE Title must be 1–16 printable characters.`, field.ae_title],
      ].find(([ok]) => !ok);
      if (check) return { text: check[1], server, input: check[2] };
    }
    return null;
  }

  function showProblem(found) {
    message.textContent = found.text;
    if (found.server) {
      current = found.server.id;
      renderList();
      renderEditor();
      found.input.focus();
    }
  }

  byId("local-ae").addEventListener("input", (event) => { draft.local.ae_title = event.target.value; });
  byId("listener-port").addEventListener("input", (event) => { draft.local.listener_port = event.target.value; });

  // ---- verify and save -------------------------------------------------------

  byId("server-verify").addEventListener("click", async () => {
    const server = currentServer();
    if (!server) return;
    const found = problem();
    if (found && (!found.server || found.server.id === server.id)) {
      verifyResult.className = "bad";
      verifyResult.textContent = found.text;
      return;
    }
    const button = byId("server-verify");
    button.disabled = true;
    verifyResult.className = "";
    verifyResult.textContent = "Contacting PACS…";
    try {
      const result = await api("/api/echo", {
        host: server.host, port: server.port, ae_title: server.ae_title, local_ae: draft.local.ae_title,
      });
      verifyResult.className = result.ok ? "good" : "bad";
      verifyResult.textContent = result.message;
    } catch (error) {
      verifyResult.className = "bad";
      verifyResult.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    message.textContent = "";
    const found = problem();
    if (found) { showProblem(found); return; }
    const save = byId("settings-save");
    save.disabled = true;
    try {
      saved = await api("/api/settings", {
        local: { ae_title: draft.local.ae_title.trim(), listener_port: draft.local.listener_port },
        servers: draft.servers,
        selected: current || draft.selected,
      });
      try { localStorage.setItem(STORAGE_KEY, current || saved.selected); } catch { /* ignore */ }
      fillPicker(current);
      dialog.close();
      byId("status").textContent = saved.listener.state === "error" ? saved.listener.message : "PACS settings saved.";
    } catch (error) {
      message.textContent = error.message;
    } finally {
      save.disabled = false;
    }
  });

  let loading = loadSettings();
  // Resolves once the server list is ready. Tries again if the gateway could not be reached before.
  window.pacsSettingsReady = async () => {
    if (await loading) loading = loadSettings();
    const error = await loading;
    if (error) throw error;
  };
})();
