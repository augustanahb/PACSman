(() => {
  "use strict";

  // A newer copy of this script replaces the one from before an extension update.
  globalThis.stopPacsmanRis?.();
  const stop = new AbortController();
  globalThis.stopPacsmanRis = () => stop.abort();

  const worklistImageLink = "a.img-check.img-synopse";
  const reportImageLink = 'a.img-report-check.img-synopse[title="View Image"]';
  const accessionPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
  let settings = { enabled: false, automatic: false, address: "" };
  let notice;

  function readAccession(row) {
    const table = row.closest("table.worklisttable");
    if (!table) return null;
    const header = table.querySelector("#cntr-AccessionNo")?.closest("th") ??
      Array.from(table.querySelectorAll("th"))
        .find(cell => /^(accession no\.?|accession number)$/i.test(cell.innerText.trim()));
    if (!header || header.colSpan !== 1) return null;

    const bounds = header.getBoundingClientRect();
    if (!bounds.width) return null;
    const matches = Array.from(row.cells).filter(cell => {
      const cellBounds = cell.getBoundingClientRect();
      return cellBounds.width > 0 &&
        Math.abs(cellBounds.left - bounds.left) < 2 &&
        Math.abs(cellBounds.right - bounds.right) < 2;
    });
    if (matches.length !== 1) return null;

    const cell = matches[0];
    const value = (cell.querySelector("span.underline")?.innerText ?? cell.innerText).trim();
    return accessionPattern.test(value) ? value : null;
  }

  function readReportAccession(link) {
    const header = link.closest(".info-header-strip");
    if (!header) return null;

    const labels = Array.from(header.querySelectorAll(".info-name"))
      .filter(label => /^accession (?:no\.?|number)$/i.test(label.innerText.trim()));
    if (labels.length !== 1) return null;

    const field = labels[0].parentElement;
    const value = field.querySelector(":scope > .info-value")?.innerText.trim();
    return value && accessionPattern.test(value) ? value : null;
  }

  function showNotice(text) {
    notice?.remove();
    notice = document.createElement("div");
    notice.setAttribute("role", "alert");
    notice.textContent = text;
    notice.style.cssText = "all: initial; position: fixed; right: 16px; bottom: 16px; z-index: 2147483647;" +
      "max-width: 340px; padding: 12px 16px; border-radius: 6px; background: #7f1d1d; color: #fff;" +
      "font: 14px/1.4 system-ui, sans-serif; box-shadow: 0 2px 12px rgb(0 0 0 / 40%);";
    const shown = notice;
    document.body.append(shown);
    setTimeout(() => shown.remove(), 10000);
  }

  async function openInPacsman(accession, automatic = false) {
    notice?.remove();
    let reply;
    try {
      reply = await chrome.runtime.sendMessage({ action: "openStudy", accession, automatic });
    } catch {
      showNotice("The PACSman extension did not answer. Refresh this page and try again.");
      return;
    }
    if (!reply?.ok) showNotice(reply?.message ?? "PACSman could not be opened.");
  }

  const loadSettings = async () => {
    settings = await chrome.storage.local.get({ enabled: true, automatic: true, address: "" });
  };
  chrome.storage.onChanged.addListener(() => void loadSettings());
  void loadSettings();

  // Without an ID, the extension was removed or replaced, so the regular Synapse action runs.
  const isActive = () => chrome.runtime?.id && settings.enabled && settings.address === window.location.origin;

  // The accession number of the report on screen. A row in the worklist does not count, nor do several reports.
  function readOpenReport() {
    if (document.visibilityState !== "visible") return null;
    const reports = Array.from(document.querySelectorAll(reportImageLink))
      .filter(link => link.checkVisibility({ visibilityProperty: true }));
    const accessions = new Set(reports.map(readReportAccession));
    return accessions.size === 1 ? [...accessions][0] : null;
  }

  // Opens the study of a report that stays on screen for a moment. background.js opens it only once.
  let lastSeen = null;
  let lastOpened = null;
  const watching = setInterval(() => {
    if (!isActive() || !settings.automatic) return;
    const accession = readOpenReport();
    const steady = accession && accession === lastSeen;
    lastSeen = accession;
    if (!steady || accession === lastOpened) return;
    lastOpened = accession;
    void openInPacsman(accession, true);
  }, 500);
  stop.signal.addEventListener("abort", () => clearInterval(watching));

  window.addEventListener("click", event => {
    if (!isActive()) return;
    if (!event.isTrusted || event.defaultPrevented || event.button !== 0 ||
        event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;

    if (!(event.target instanceof Element)) return;
    const reportLink = event.target.closest(reportImageLink);
    const row = event.target.closest(worklistImageLink)?.closest('tr[id^="workrowshow-"]');
    const accession = reportLink ? readReportAccession(reportLink) : row && readAccession(row);
    if (!accession) return;

    event.preventDefault();
    event.stopImmediatePropagation();

    lastOpened = accession;
    void openInPacsman(accession);
  }, { capture: true, signal: stop.signal });
})();
