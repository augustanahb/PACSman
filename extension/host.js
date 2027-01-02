"use strict";

const hostName = "io.github.augustanahb.pacsman";

const hostMessages = {
  not_linked: "PACSman is not linked. Install or update it with its Windows installer, then try again.",
  forbidden: "PACSman is not linked. Install or update it with its Windows installer, then try again.",
  invalid_request: "PACSman did not accept this accession number.",
  companion_off: "Companion is off. Turn it on in PACSman under Settings > Companion, or open studies in the app instead.",
  companion_failed: "Companion did not show the study. Try again.",
  launch_failed: "PACSman could not be started. Try reinstalling it.",
  no_reply: "PACSman did not answer. Try again."
};

// Brave starts the PACSman host for this one message, with no page navigation and no prompt.
// With `newTab` set, the study opens in the browser instead of the app. The reply has a `url` if that needs a new window.
async function askPacsman(accession, automatic = false, newTab = undefined) {
  let error;
  try {
    const reply = await chrome.runtime.sendNativeMessage(hostName, newTab === undefined
      ? { action: "openStudy", accession, automatic } : { action: "openInBrowser", accession, automatic, newTab });
    if (reply?.ok === true) return { ok: true, url: reply.url };
    error = reply?.error;
  } catch (failure) {
    // Brave says "not found" when nothing is registered and "forbidden" for another extension's ID.
    error = /not found|forbidden/i.test(failure?.message) ? "not_linked" : "no_reply";
  }
  if (!Object.hasOwn(hostMessages, error)) error = "no_reply";
  return { ok: false, error, message: hostMessages[error] };
}
