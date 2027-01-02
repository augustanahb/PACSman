"use strict";

// Settings > Companion: the Windows service that downloads recent studies while PACSman is closed, and shares them.
// Every change is saved at once. The service reads the same settings and follows them by itself.
(() => {
  const desktop = window.pacsmanDesktop;
  const section = document.querySelector('#viewer-settings section[data-section="companion"]');
  if (!section || !desktop?.companionService) return;
  const byId = id => document.getElementById("companion-" + id);
  const enabled = byId("enabled");
  const status = byId("status");
  const problem = byId("problem");
  const fields = { download: byId("download"), server: byId("server"), storage: byId("storage"), interval: byId("interval"), speed: byId("speed"),
    local_ae: byId("local-ae"), listener_port: byId("listener-port"), share: byId("share"), share_port: byId("share-port") };
  const POLL = 3000;
  let current;
  let bundled = false;
  let busy = false;
  let timer;
  let revision = 0;

  async function api(path = "", body) {
    const response = await desktop.request("/api/companion" + path, body && {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await response.json();
    if (!response.ok) throw Error(data.error || "The gateway returned an error.");
    return data;
  }

  function showProblem(error) {
    problem.textContent = error?.message ?? "";
    problem.hidden = !error;
  }

  function statusText() {
    if (current.service === "on") return current.status || "Starting…";
    if (current.service === "other") return "Another Windows account on this PC already uses Companion.";
    if (current.tray) return "The older Companion with the tray icon is running. Turn this on to replace it. Its settings and studies stay.";
    if (!bundled) return "This needs the installed version of PACSman. The portable version does not include it.";
    return "";
  }

  function paint() {
    const on = current.service === "on";
    if (!busy) {
      enabled.checked = on;
      status.textContent = statusText();
    }
    status.hidden = !status.textContent;
    enabled.disabled = busy || current.service === "other" || (!on && !bundled);
    byId("check").hidden = !on || busy || !current.download;
    byId("interval-row").hidden = byId("speed-row").hidden = !current.download;
    const servers = current.servers.map(({ id, name }) => new Option(name, id));
    // A server that is only in Companion's own settings stays selected until another one is chosen.
    if (!current.server) servers.unshift(new Option(current.address || "Add one under Server", ""));
    if (document.activeElement !== fields.server) fields.server.replaceChildren(...servers);
    for (const [key, field] of Object.entries(fields)) {
      if (field === document.activeElement && field.type !== "checkbox") continue;
      if (field.type === "checkbox") field.checked = current[key];
      else field.value = current[key];
    }
    byId("listener-row").hidden = current.retrieve !== "C-MOVE";
    byId("folder").textContent = current.folder;
    byId("default-folder").disabled = !current.custom_folder;
    byId("computer").textContent = current.computer;
    byId("code").textContent = current.code || (current.share && on ? "Being made…" : "Appears once Companion is on and sharing.");
    byId("copy-code").disabled = byId("new-code").disabled = !current.code;
  }

  // An answer that was asked for before a change must not undo that change on screen.
  async function run(action) {
    const ticket = ++revision;
    showProblem();
    try {
      const data = await action();
      if (data && ticket === revision) current = data;
      return true;
    } catch (error) {
      showProblem(error);
      return false;
    } finally {
      if (current) paint();
    }
  }

  async function refresh() {
    clearTimeout(timer);
    if (section.hidden || !section.closest("dialog").open) return;
    const ticket = revision;
    try {
      const data = await api();
      if (ticket === revision) {
        current = data;
        paint();
      }
    } catch (error) {
      if (!current) showProblem(error);
    }
    clearTimeout(timer);
    timer = setTimeout(refresh, POLL);
  }

  enabled.onchange = async () => {
    const turnOn = enabled.checked;
    busy = true;
    status.textContent = turnOn ? "Turning on. Windows asks for an administrator…" : "Turning off. Windows asks for an administrator…";
    // The service needs complete settings from its first moment.
    if (!turnOn || await run(() => api("", {}))) {
      await run(async () => {
        await desktop.companionService(turnOn);
        return api();
      });
    }
    busy = false;
    paint();
  };
  for (const [key, field] of Object.entries(fields)) {
    field.onchange = async () => {
      const value = field.type === "checkbox" ? field.checked : field.value;
      if (!field.reportValidity()) return;
      if (!await run(() => api("", { [key]: value })) && current) {
        // Show again what is really in use.
        if (field.type === "checkbox") field.checked = current[key];
        else field.value = current[key];
      }
    };
  }
  byId("check").onclick = () => run(() => api("/check", {}).then(() => undefined));
  byId("change-folder").onclick = () => run(() => desktop.setCompanionFolder(false));
  byId("default-folder").onclick = () => run(() => desktop.setCompanionFolder(true));
  // The first click says what a new code means, and the second one makes it.
  const newCode = byId("new-code");
  const codeWarning = byId("code-warning");
  function askNewCode(asking) {
    clearTimeout(askNewCode.timer);
    codeWarning.hidden = !asking;
    newCode.textContent = asking ? "Replace code" : "New code";
    if (asking) askNewCode.timer = setTimeout(askNewCode, 8000, false);
  }
  newCode.onclick = () => {
    const sure = !codeWarning.hidden;
    askNewCode(!sure);
    if (sure) void run(() => api("/new-code", {}));
  };
  byId("copy-code").onclick = async event => {
    const button = event.currentTarget;
    await run(() => navigator.clipboard.writeText(current.code));
    if (!problem.hidden) return;
    button.textContent = "Copied";
    setTimeout(() => { button.textContent = "Copy code"; }, 2000);
  };

  window.companionSettings = {
    show: refresh,
    // Only Windows has the service.
    available: desktop.companionService().then(found => {
      bundled = found === true;
      return found !== null;
    }),
  };
})();
