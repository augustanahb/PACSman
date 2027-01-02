"use strict";

const hostName = "io.github.augustanahb.pacsman";

const hostMessages = {
  not_linked: "PACSman is not linked. Install or update it with its Windows installer, then try again.",
  forbidden: "PACSman is not linked. Install or update it with its Windows installer, then try again.",
  invalid_request: "PACSman did not accept this accession number.",
  launch_failed: "PACSman could not be started. Try reinstalling it.",
  no_reply: "PACSman did not answer. Try again."
};

// Brave starts the PACSman host for this one message, with no page navigation and no prompt.
async function askPacsman(accession, automatic = false) {
  let error;
  try {
    const reply = await chrome.runtime.sendNativeMessage(hostName, { action: "openStudy", accession, automatic });
    if (reply?.ok === true) return { ok: true };
    error = reply?.error;
  } catch (failure) {
    // Brave says "not found" when nothing is registered and "forbidden" for another extension's ID.
    error = /not found|forbidden/i.test(failure?.message) ? "not_linked" : "no_reply";
  }
  if (!Object.hasOwn(hostMessages, error)) error = "no_reply";
  return { ok: false, error, message: hostMessages[error] };
}
