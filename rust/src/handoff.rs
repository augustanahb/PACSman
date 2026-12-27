//! Opens the study named by a `pacsman-ris://open/<accession>` link from the RIS.

use crate::{gateway::message, owner_label, show_tool, viewer_label};
use serde::Serialize;
use std::{collections::{HashMap, HashSet}, sync::Mutex};
use tauri::{AppHandle, Manager, WebviewWindow};

const SCHEME: &str = "pacsman-ris:";

/// `accession` is `None` when the link was not valid. The search window reports that.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct Handoff {
    accession: Option<String>,
}

#[derive(Default)]
struct State {
    /// Viewers that can already receive a study.
    ready: HashSet<String>,
    /// The newest link for each viewer, until its search window takes it.
    pending: HashMap<String, Handoff>,
}

#[derive(Default)]
pub struct Handoffs(Mutex<State>);

/// The link is compared as text, not parsed as a URL, so nothing is decoded or normalized first.
fn accession(link: &str) -> Option<&str> {
    let accession = link.get(SCHEME.len()..)?.strip_prefix("//open/")?;
    let valid = accession.len() <= 64
        && accession.starts_with(|first: char| first.is_ascii_alphanumeric())
        && accession.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte));
    valid.then_some(accession)
}

/// Reads the arguments that follow the program name.
fn from_arguments(arguments: &[String]) -> Option<Handoff> {
    let link = arguments.iter().find(|argument| {
        argument.get(..SCHEME.len()).is_some_and(|scheme| scheme.eq_ignore_ascii_case(SCHEME))
    })?;
    let accession = if arguments.len() == 1 { accession(link) } else { None };
    Some(Handoff { accession: accession.map(str::to_owned) })
}

/// Call after the viewer window exists. A viewer that is still loading gets the link when it is ready.
pub fn receive(app: &AppHandle, arguments: &[String]) {
    let Some(handoff) = from_arguments(arguments) else { return };
    let windows = app.webview_windows();
    let Some(viewer) = windows.keys().filter(|label| viewer_label(label))
        .min_by_key(|label| (label.len(), label.as_str())) else { return };
    let handoffs = app.state::<Handoffs>();
    let Ok(mut state) = handoffs.0.lock() else { return };
    state.pending.insert(viewer.clone(), handoff);
    if state.ready.contains(viewer) {
        show_search(app, viewer.clone());
    }
}

pub fn viewer_ready(app: &AppHandle, viewer: &str) {
    let handoffs = app.state::<Handoffs>();
    let Ok(mut state) = handoffs.0.lock() else { return };
    state.ready.insert(viewer.to_owned());
    if state.pending.contains_key(viewer) {
        show_search(app, viewer.to_owned());
    }
}

pub fn viewer_closed(app: &AppHandle, viewer: &str) {
    if let Ok(mut state) = app.state::<Handoffs>().0.lock() {
        state.ready.remove(viewer);
        state.pending.remove(viewer);
    }
}

/// Windows can deadlock when a window is created from an event handler, so this runs as a task.
fn show_search(app: &AppHandle, viewer: String) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(window) = app.get_webview_window(&viewer) else { return };
        if window.is_minimized().unwrap_or(false) {
            let _ = window.unminimize();
        }
        // A search window that is still loading takes the link itself when it is ready.
        if let Err(error) = show_tool(&app, &window, "search", "pacs-ris-handoff") {
            rfd::AsyncMessageDialog::new().set_level(rfd::MessageLevel::Error).set_title("PACSman")
                .set_description(format!("PACSman could not open the study from the RIS. {error}"))
                .show().await;
        }
    });
}

#[tauri::command]
pub fn pacs_take_handoff(window: WebviewWindow, app: AppHandle) -> Result<Option<Handoff>, String> {
    let viewer = owner_label(&window)?;
    Ok(app.state::<Handoffs>().0.lock().map_err(message)?.pending.remove(viewer))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(arguments: &[&str]) -> Option<Option<String>> {
        let arguments: Vec<_> = arguments.iter().map(|argument| argument.to_string()).collect();
        from_arguments(&arguments).map(|handoff| handoff.accession)
    }

    #[test]
    fn accepts_one_accession() {
        let longest = "A".repeat(64);
        for accession in ["TEST123", "1", "a.b_c-9", longest.as_str()] {
            assert_eq!(read(&[&format!("pacsman-ris://open/{accession}")]), Some(Some(accession.into())));
        }
        assert_eq!(read(&["PACSMAN-RIS://open/TEST123"]), Some(Some("TEST123".into())));
    }

    #[test]
    fn rejects_other_links() {
        let too_long = format!("pacsman-ris://open/{}", "A".repeat(65));
        for link in [
            too_long.as_str(), "pacsman-ris:", "pacsman-ris://", "pacsman-ris://open", "pacsman-ris://open/",
            "pacsman-ris:open/TEST123", "pacsman-ris:///open/TEST123", "pacsman-ris://close/TEST123",
            "pacsman-ris://OPEN/TEST123", "pacsman-ris://open/TEST123/", "pacsman-ris://open/TEST123/1",
            "pacsman-ris://open//TEST123", "pacsman-ris://open/../TEST123", "pacsman-ris://open/TEST123?a=1",
            "pacsman-ris://open/TEST123?", "pacsman-ris://open/TEST123#a", "pacsman-ris://open/TEST123#",
            "pacsman-ris://user@open/TEST123", "pacsman-ris://user:secret@open/TEST123",
            "pacsman-ris://open:80/TEST123", "pacsman-ris://open:/TEST123", "pacsman-ris://open/.TEST",
            "pacsman-ris://open/-TEST", "pacsman-ris://open/_TEST", "pacsman-ris://open/TEST*",
            "pacsman-ris://open/TEST?23", "pacsman-ris://open/TEST%31", "pacsman-ris://open/TEST 1",
            "pacsman-ris://open/TEST\\1", "pacsman-ris://open/TEST123\n", "pacsman-ris://open/TÉST",
        ] {
            assert_eq!(read(&[link]), Some(None), "{link}");
        }
        assert_eq!(read(&["pacsman-ris://open/A", "pacsman-ris://open/B"]), Some(None));
        assert_eq!(read(&["pacsman-ris://open/A", "--flag"]), Some(None));
    }

    #[test]
    fn ignores_ordinary_starts() {
        for arguments in [&[][..], &["--flag"], &["https://open/TEST123"], &["é"]] {
            assert_eq!(read(arguments), None);
        }
    }
}
