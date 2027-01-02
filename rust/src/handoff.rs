//! Opens the study named by a `pacsman-ris://open/<accession>` link from the RIS.

use crate::{gateway::message, owner_label, show_tool, tool_window, viewer_label};
use serde::Serialize;
use std::{collections::{HashMap, HashSet}, sync::Mutex};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

const SCHEME: &str = "pacsman-ris:";
const STATUS_EVENT: &str = "pacsman-ris-status";
const REPORT_EVENT: &str = "pacsman-ris-report";
/// Comes before the link when a report was opened in the RIS, without a click on View Image. A web page cannot add it.
const AUTOMATIC: &str = "--automatic";

/// `accession` is `None` when the link was not valid. The search window reports that.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct Handoff {
    accession: Option<String>,
    automatic: bool,
}

#[derive(Default)]
struct State {
    /// Viewers that can already receive a study.
    ready: HashSet<String>,
    /// The newest link for each viewer, until its search window takes it.
    pending: HashMap<String, Handoff>,
    /// The study of the newest report for each viewer, until the viewer takes it and decides whether it may open.
    reports: HashMap<String, String>,
}

#[derive(Default)]
pub struct Handoffs(Mutex<State>);

/// The link is compared as text, not parsed as a URL, so nothing is decoded or normalized first.
fn accession(link: &str) -> Option<&str> {
    let accession = link.get(SCHEME.len()..)?.strip_prefix("//open/")?;
    crate::accession::is_valid(accession).then_some(accession)
}

pub fn is_link(argument: &str) -> bool {
    argument.get(..SCHEME.len()).is_some_and(|scheme| scheme.eq_ignore_ascii_case(SCHEME))
}

/// Reads the arguments that follow the program name.
fn from_arguments(arguments: &[String]) -> Option<Handoff> {
    let link = arguments.iter().find(|argument| is_link(argument))?;
    let automatic = arguments[0] == AUTOMATIC;
    let accession = if arguments.len() == 1 + usize::from(automatic) { accession(link) } else { None };
    Some(Handoff { accession: accession.map(str::to_owned), automatic })
}

/// Call after the viewer window exists. A viewer that is still loading gets the link when it is ready.
pub fn receive(app: &AppHandle, arguments: &[String]) {
    let Some(handoff) = from_arguments(arguments) else { return };
    let windows = app.webview_windows();
    let Some(viewer) = windows.keys().filter(|label| viewer_label(label))
        .min_by_key(|label| (label.len(), label.as_str())) else { return };
    let handoffs = app.state::<Handoffs>();
    let Ok(mut state) = handoffs.0.lock() else { return };
    if let Handoff { accession: Some(accession), automatic: true } = handoff {
        state.reports.insert(viewer.clone(), accession);
        if let Some(window) = windows.get(viewer) {
            show_viewer(window);
        }
        let _ = app.emit_to(viewer, REPORT_EVENT, ());
        return;
    }
    state.reports.remove(viewer);
    state.pending.insert(viewer.clone(), handoff);
    if state.ready.contains(viewer) {
        start_search(app, viewer.clone());
    }
}

pub fn viewer_ready(app: &AppHandle, viewer: &str) {
    let handoffs = app.state::<Handoffs>();
    let Ok(mut state) = handoffs.0.lock() else { return };
    state.ready.insert(viewer.to_owned());
    if state.pending.contains_key(viewer) {
        start_search(app, viewer.to_owned());
    }
}

pub fn viewer_closed(app: &AppHandle, viewer: &str) {
    if let Ok(mut state) = app.state::<Handoffs>().0.lock() {
        state.ready.remove(viewer);
        state.pending.remove(viewer);
        state.reports.remove(viewer);
    }
}

fn show_viewer(window: &WebviewWindow) {
    if window.is_minimized().unwrap_or(false) {
        let _ = window.unminimize();
    }
    let _ = window.set_focus();
}

/// The search window finds and opens the study while hidden. The viewer comes to the front and shows progress.
/// Windows can deadlock when a window is created from an event handler, so this runs as a task.
fn start_search(app: &AppHandle, viewer: String) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(window) = app.get_webview_window(&viewer) else { return };
        show_viewer(&window);
        let _ = app.emit_to(&viewer, STATUS_EVENT, "Opening the study from the RIS…");
        // A search window that is still loading takes the link itself when it is ready.
        if let Err(error) = tool_window(&app, &window, "search", "pacs-ris-handoff") {
            let _ = app.emit_to(&viewer, STATUS_EVENT, "");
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

/// The study of the report that was opened in the RIS.
#[tauri::command]
pub fn pacs_take_report(window: WebviewWindow, app: AppHandle) -> Result<Option<String>, String> {
    Ok(app.state::<Handoffs>().0.lock().map_err(message)?.reports.remove(window.label()))
}

/// Opens that study, now that the viewer or the person allowed it.
#[tauri::command]
pub fn pacs_open_report(window: WebviewWindow, app: AppHandle, accession: String) -> Result<(), String> {
    if !viewer_label(window.label()) || !crate::accession::is_valid(&accession) {
        return Err("Invalid RIS study.".into());
    }
    let viewer = window.label().to_owned();
    app.state::<Handoffs>().0.lock().map_err(message)?
        .pending.insert(viewer.clone(), Handoff { accession: Some(accession), automatic: true });
    start_search(&app, viewer);
    Ok(())
}

/// Shows the progress of a RIS study in the viewer. `choose` shows the search window to pick a study there.
#[tauri::command]
pub async fn pacs_handoff_status(window: WebviewWindow, app: AppHandle, text: String, choose: bool) -> Result<(), String> {
    let owner = owner_label(&window)?;
    if text.len() > 2048 {
        return Err("Invalid RIS status.".into());
    }
    app.emit_to(owner, STATUS_EVENT, text).map_err(message)?;
    if choose {
        let viewer = app.get_webview_window(owner).ok_or("The viewer window is unavailable.")?;
        show_tool(&viewer, &window)?;
    }
    Ok(())
}

/// The folder of the browser extension. Only the Windows installer puts it there.
#[tauri::command]
pub fn pacs_ris_extension(window: WebviewWindow, show: bool) -> Result<Option<String>, String> {
    if !viewer_label(window.label()) {
        return Err("Unknown PACSman viewer.".into());
    }
    let program = std::env::current_exe().map_err(message)?;
    let Some(folder) = program.parent().map(|folder| folder.join("extension"))
        .filter(|folder| folder.join("manifest.json").is_file()) else { return Ok(None) };
    #[cfg(windows)]
    if show {
        std::process::Command::new("explorer.exe").arg(&folder).spawn().map_err(message)?;
    }
    #[cfg(not(windows))]
    let _ = show;
    Ok(Some(folder.to_string_lossy().into_owned()))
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
    fn tells_reports_from_clicks() {
        let read = |arguments: &[&str]| {
            let arguments: Vec<_> = arguments.iter().map(|argument| argument.to_string()).collect();
            from_arguments(&arguments).map(|handoff| (handoff.accession, handoff.automatic))
        };
        let link = "pacsman-ris://open/TEST123";
        assert_eq!(read(&[link]), Some((Some("TEST123".into()), false)));
        assert_eq!(read(&["--automatic", link]), Some((Some("TEST123".into()), true)));
        assert_eq!(read(&[link, "--automatic"]), Some((None, false)));
        assert_eq!(read(&["--automatic", link, link]), Some((None, true)));
        assert_eq!(read(&["--automatic"]), None);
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
