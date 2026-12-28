"use strict";

// PACS settings: local AE Title / listener port plus a list of PACS servers.
// Changes stay in a draft until Save. The gateway validates everything again.
// The Search window shows them in a dialog and the viewer shows them as a section of its settings screen.
(() => {
  const byId = (id) => document.getElementById(id);
  byId("pacs-settings-fields").innerHTML = `
  <fieldset>
    <legend>This workstation</legend>
    <div class="field-row">
      <label>AE Title <input id="local-ae" maxlength="16" autocomplete="off" spellcheck="false"></label>
      <label>Listener port <input id="listener-port" inputmode="numeric" maxlength="5" autocomplete="off"></label>
    </div>
    <p id="listener-status" class="hint" role="status"></p>
  </fieldset>
  <fieldset>
    <legend>PACS servers</legend>
    <p class="hint">PACSman searches the server selected here.</p>
    <div class="server-manager">
      <ul id="server-list" aria-label="Configured PACS servers"></ul>
      <div class="server-buttons">
        <button id="server-add" type="button">Add</button>
        <button id="server-remove" type="button">Remove</button>
      </div>
    </div>
    <div id="server-editor" class="server-editor">
      <label>Description <input id="srv-description" maxlength="64" autocomplete="off"></label>
      <div class="field-row">
        <label class="grow">PACS IP address <input id="srv-host" maxlength="253" autocomplete="off" spellcheck="false"></label>
        <label>PACS port <input id="srv-port" inputmode="numeric" maxlength="5" autocomplete="off"></label>
      </div>
      <label>PACS AE Title <input id="srv-ae" maxlength="16" autocomplete="off" spellcheck="false"></label>
      <label>Retrieve protocol
        <select id="srv-retrieve"><option value="C-GET">C-GET</option><option value="C-MOVE">C-MOVE</option></select>
      </label>
      <p id="retrieve-hint" class="hint"></p>
      <label><input id="srv-last-slices-first" type="checkbox"> Last slices first when opening from PACS</label>
      <div class="verify-row">
        <button id="server-verify" type="button">Verify (C-ECHO)</button>
        <span id="verify-result" role="status"></span>
      </div>
    </div>
    <p id="no-server" class="hint" hidden>No PACS servers yet. Click Add to create one.</p>
  </fieldset>
  <fieldset>
    <legend>Cache PC</legend>
    <p class="hint">Optional. PACSman copies studies from this computer when it has them, and gets everything else from the PACS. Turn on sharing in PACSman Companion's settings there, and copy its name and pairing code.</p>
    <div class="server-editor">
      <div class="field-row">
        <label class="grow">Computer name or IP address <input id="cache-host" maxlength="253" autocomplete="off" spellcheck="false"></label>
        <label>Port <input id="cache-port" inputmode="numeric" maxlength="5" autocomplete="off"></label>
      </div>
      <label>Pairing code <input id="cache-code" maxlength="60" autocomplete="off" spellcheck="false"></label>
      <div class="verify-row">
        <button id="cache-verify" type="button">Verify</button>
        <span id="cache-verify-result" role="status"></span>
      </div>
    </div>
  </fieldset>`;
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
  const cacheField = { host: byId("cache-host"), port: byId("cache-port"), code: byId("cache-code") };
  const cacheResult = byId("cache-verify-result");
  const STORAGE_KEY = "pacs-server";
  const HINTS = {
    "C-GET": "The PACS sends images back over the connection this computer opens. No inbound firewall rule is needed.",
    "C-MOVE": "The PACS opens a new connection to this computer's listener. Register this AE Title, this computer's IP address and the listener port in the PACS, and allow the port through the firewall.",
  };

  let saved = { local: { ae_title: "", listener_port: "" }, servers: [], selected: "", listener: {},
    shared_cache: { host: "", port: 11114, code: "" } };
  let draft = null;
  let current = null; // id of the server shown in the editor
  let baseline = null; // the draft as it was opened
  const changes = "BroadcastChannel" in window ? new BroadcastChannel("pacsman-pacs-settings") : null;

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

  function preferredServer(selectedId) {
    let remembered;
    try { remembered = localStorage.getItem(STORAGE_KEY); } catch { /* storage may be blocked */ }
    return [selectedId, remembered, saved.selected]
      .find((id) => id && saved.servers.some((server) => server.id === id));
  }

  // ---- server picker in the Search window -----------------------------------

  function fillPicker(selectedId) {
    if (!select) return;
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
    const wanted = preferredServer(selectedId);
    if (wanted) select.value = wanted;
    select.disabled = !saved.servers.length;
    if (!saved.servers.length) {
      search.disabled = true;
      search.dataset.noServers = "1";
      byId("status").textContent = "No PACS server is configured. Click the gear to add one.";
    }
    window.dispatchEvent(new Event("pacs-search-refresh"));
  }

  select?.addEventListener("change", () => {
    try { localStorage.setItem(STORAGE_KEY, select.value); } catch { /* storage may be blocked */ }
  });

  async function loadSettings() {
    try {
      saved = await api("/api/settings");
      fillPicker();
    } catch (error) {
      if (select) byId("status").textContent = error.message;
      return error;
    }
  }

  // ---- form --------------------------------------------------------------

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
    updateActions();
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

  // Ports arrive as numbers and are edited as text.
  const snapshot = () => JSON.stringify([draft, current], (key, value) => typeof value === "number" ? String(value) : value);
  const unsaved = () => draft !== null && snapshot() !== baseline;

  // The dialog in the Search window always offers Save. The settings screen offers it once something changed.
  function updateActions() {
    if (dialog) return;
    const changed = unsaved();
    byId("settings-save").disabled = byId("settings-cancel").disabled = !changed;
    if (changed) byId("settings-saved").textContent = "";
    else message.textContent = "";
  }

  function showCacheResult(kind, text) {
    cacheResult.className = kind;
    cacheResult.textContent = text;
  }

  for (const [key, input] of Object.entries(cacheField)) {
    input.addEventListener("input", () => {
      draft.shared_cache[key] = input.value;
      showCacheResult("", "");
    });
  }

  function startDraft() {
    draft = copy(saved);
    draft.selected = preferredServer(select?.value) ?? "";
    current = draft.selected || (draft.servers[0]?.id ?? null);
    baseline = snapshot();
    byId("local-ae").value = draft.local.ae_title;
    byId("listener-port").value = draft.local.listener_port;
    for (const [key, input] of Object.entries(cacheField)) input.value = draft.shared_cache[key];
    showCacheResult("", "");
    message.textContent = "";
    renderListenerStatus();
    renderList();
    renderEditor();
  }

  if (dialog) {
    byId("open-pacs-settings").addEventListener("click", () => { startDraft(); dialog.showModal(); });
    byId("settings-close").addEventListener("click", () => dialog.close());
    byId("settings-cancel").addEventListener("click", () => dialog.close());
  } else {
    byId("settings-cancel").addEventListener("click", startDraft);
    form.addEventListener("input", updateActions);
  }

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

  function cacheProblem() {
    const { host, port, code } = draft.shared_cache;
    if (!host.trim()) return null;
    if (!validHost(host)) return { text: "Cache PC: enter its name or IP address.", input: cacheField.host };
    if (!validPort(port)) return { text: "Cache PC: port must be a number from 1 to 65535.", input: cacheField.port };
    if (!/^[A-Za-z0-9]{32}$/.test(code.replace(/[\s-]/g, ""))) {
      return { text: "Cache PC: enter the 32-character pairing code shown in Companion's settings.", input: cacheField.code };
    }
    return null;
  }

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
    return cacheProblem();
  }

  function showProblem(found) {
    message.textContent = found.text;
    if (found.server) {
      current = found.server.id;
      renderList();
      renderEditor();
    }
    found.input?.focus();
  }

  byId("local-ae").addEventListener("input", (event) => { draft.local.ae_title = event.target.value; });
  byId("listener-port").addEventListener("input", (event) => { draft.local.listener_port = event.target.value; });

  // ---- verify and save -------------------------------------------------------

  byId("server-verify").addEventListener("click", async () => {
    const server = currentServer();
    if (!server) return;
    const found = problem();
    if (found && (found.server ? found.server.id === server.id : !Object.values(cacheField).includes(found.input))) {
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

  byId("cache-verify").addEventListener("click", async () => {
    const found = draft.shared_cache.host.trim() ? cacheProblem() : { text: "Enter the cache PC's name or IP address." };
    if (found) { showCacheResult("bad", found.text); return; }
    const button = byId("cache-verify");
    button.disabled = true;
    showCacheResult("", "Contacting the cache PC…");
    try {
      const result = await api("/api/shared-cache/check", draft.shared_cache);
      showCacheResult(result.ok ? "good" : "bad", result.message);
    } catch (error) {
      showCacheResult("bad", error.message);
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
        shared_cache: draft.shared_cache,
        selected: current || draft.selected,
      });
      try { localStorage.setItem(STORAGE_KEY, current || saved.selected); } catch { /* ignore */ }
      changes?.postMessage("saved");
      fillPicker(current);
      if (dialog) {
        dialog.close();
        byId("status").textContent = saved.listener.state === "error" ? saved.listener.message : "PACS settings saved.";
      } else {
        startDraft();
        byId("settings-saved").textContent = "Saved";
      }
    } catch (error) {
      message.textContent = error.message;
    } finally {
      save.disabled = false;
      updateActions();
    }
  });

  if (!dialog) {
    const fields = byId("pacs-settings-fields");
    const show = async () => {
      if (unsaved()) return;
      byId("settings-saved").textContent = "";
      const error = await loadSettings();
      if (unsaved()) return;
      for (const fieldset of fields.querySelectorAll("fieldset")) fieldset.hidden = Boolean(error);
      if (error) message.textContent = error.message;
      else startDraft();
    };
    changes?.addEventListener("message", () => { if (draft) void show(); });
    const remind = () => { message.textContent = "Save or discard your PACS changes first."; };
    window.pacsSettings = { show, unsaved, remind };
    return;
  }

  // Another PACSman window saved new settings.
  changes?.addEventListener("message", () => { loading = loadSettings(); });
  let loading = loadSettings();
  // Resolves once the server list is ready. Tries again if the gateway could not be reached before.
  window.pacsSettingsReady = async () => {
    if (await loading) loading = loadSettings();
    const error = await loading;
    if (error) throw error;
  };
})();
