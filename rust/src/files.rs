//! Opens the DICOM files that Windows passes to PACSman, for example after a double-click in File Explorer.

use crate::{gateway::message, viewer_label};
use serde::Serialize;
use std::{collections::{HashMap, HashSet}, fs::File, io::{self, Read}, path::{Path, PathBuf}, sync::Mutex};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow, ipc::Response};

const EVENT: &str = "pacsman-opened-files";

#[derive(Default)]
struct Files {
    /// Files that the viewer has not taken yet.
    pending: Vec<PathBuf>,
    /// Files that the viewer may read. It names them by their position here, never by path.
    readable: Vec<PathBuf>,
}

#[derive(Default)]
pub struct OpenedFiles(Mutex<HashMap<String, Files>>);

#[derive(Serialize)]
pub struct OpenedFile {
    id: usize,
    name: String,
    /// `None` when the file could not be read.
    dicom: Option<bool>,
}

impl OpenedFile {
    fn new(id: usize, path: &Path) -> Self {
        let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
        Self { id, name, dicom: is_dicom(path).ok() }
    }
}

/// The file name says little, because many DICOM files have no extension. The preamble is what counts.
fn is_dicom(path: &Path) -> io::Result<bool> {
    let mut start = Vec::with_capacity(132);
    File::open(path)?.take(132).read_to_end(&mut start)?;
    Ok(start.get(128..) == Some(b"DICM"))
}

/// Reads the arguments that follow the program name. A RIS link never opens files, whatever else comes with it.
fn from_arguments(arguments: &[String], folder: &Path) -> Vec<PathBuf> {
    if arguments.iter().any(|argument| crate::handoff::is_link(argument)) {
        return Vec::new();
    }
    arguments.iter().map(|argument| folder.join(argument)).filter(|path| path.is_file()).collect()
}

/// The other files in the folders of the opened files. A DICOM study is usually one file per slice.
fn siblings(opened: &[PathBuf]) -> io::Result<Vec<PathBuf>> {
    let folders: HashSet<_> = opened.iter().filter_map(|path| path.parent()).collect();
    let mut files = Vec::new();
    for folder in folders {
        for entry in folder.read_dir()? {
            let path = entry?.path();
            if path.is_file() && !opened.contains(&path) {
                files.push(path);
            }
        }
    }
    files.sort();
    Ok(files)
}

/// Call after the viewer window exists. A viewer that is still loading takes the files when it is ready.
pub fn receive(app: &AppHandle, arguments: &[String], folder: &Path) {
    let files = from_arguments(arguments, folder);
    if files.is_empty() {
        return;
    }
    let windows = app.webview_windows();
    let Some((label, viewer)) = windows.iter().filter(|(label, _)| viewer_label(label))
        .min_by_key(|(label, _)| (label.len(), label.as_str())) else { return };
    if let Ok(mut state) = app.state::<OpenedFiles>().0.lock() {
        state.entry(label.clone()).or_default().pending.extend(files);
    }
    if viewer.is_minimized().unwrap_or(false) {
        let _ = viewer.unminimize();
    }
    let _ = viewer.set_focus();
    let _ = app.emit_to(label, EVENT, ());
}

pub fn viewer_closed(app: &AppHandle, viewer: &str) {
    if let Ok(mut state) = app.state::<OpenedFiles>().0.lock() {
        state.remove(viewer);
    }
}

fn known_viewer(window: &WebviewWindow) -> Result<String, String> {
    let label = window.label();
    if viewer_label(label) { Ok(label.to_owned()) } else { Err("Unknown PACSman viewer.".into()) }
}

#[tauri::command]
pub async fn pacs_take_files(window: WebviewWindow, app: AppHandle) -> Result<Vec<OpenedFile>, String> {
    let viewer = known_viewer(&window)?;
    let files = {
        let opened = app.state::<OpenedFiles>();
        let mut state = opened.0.lock().map_err(message)?;
        let Some(state) = state.get_mut(&viewer).filter(|state| !state.pending.is_empty()) else { return Ok(Vec::new()) };
        state.readable = std::mem::take(&mut state.pending);
        state.readable.clone()
    };
    tauri::async_runtime::spawn_blocking(move || {
        files.iter().enumerate().map(|(id, path)| OpenedFile::new(id, path)).collect()
    }).await.map_err(message)
}

/// Lists the files beside the ones that were taken last, without those that are not DICOM.
#[tauri::command]
pub async fn pacs_files_beside(window: WebviewWindow, app: AppHandle) -> Result<Vec<OpenedFile>, String> {
    let viewer = known_viewer(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let opened = app.state::<OpenedFiles>();
        let taken = opened.0.lock().map_err(message)?.get(&viewer).map(|state| state.readable.clone()).unwrap_or_default();
        let beside = siblings(&taken).map_err(|error| format!("The folder could not be read. {error}"))?;
        let files = beside.iter().enumerate().map(|(index, path)| OpenedFile::new(taken.len() + index, path))
            .filter(|file| file.dicom != Some(false)).collect();
        if let Some(state) = opened.0.lock().map_err(message)?.get_mut(&viewer) {
            state.readable.extend(beside);
        }
        Ok(files)
    }).await.map_err(message)?
}

/// Reads a listed file, or only its first `limit` bytes.
#[tauri::command]
pub async fn pacs_read_file(window: WebviewWindow, app: AppHandle, id: usize, limit: Option<u64>) -> Result<Response, String> {
    let viewer = known_viewer(&window)?;
    let path = app.state::<OpenedFiles>().0.lock().map_err(message)?
        .get(&viewer).and_then(|state| state.readable.get(id)).cloned().ok_or("Unknown DICOM file.")?;
    tauri::async_runtime::spawn_blocking(move || {
        let read = || {
            let file = File::open(&path)?;
            let mut bytes = Vec::with_capacity(limit.unwrap_or(u64::MAX).min(file.metadata()?.len()) as usize);
            file.take(limit.unwrap_or(u64::MAX)).read_to_end(&mut bytes)?;
            io::Result::Ok(bytes)
        };
        read().map(Response::new).map_err(message)
    }).await.map_err(message)?
}

/// Tells whether the installer registered this copy for DICOM files. `show` opens the page in Windows Settings
/// where PACSman can be made the default app. Windows does not let a program make that choice itself.
#[tauri::command]
pub fn pacs_default_app(window: WebviewWindow, show: bool) -> Result<bool, String> {
    known_viewer(&window)?;
    #[cfg(windows)]
    {
        let program = std::env::current_exe().map_err(message)?;
        let registered = windows_registry::CURRENT_USER.open(r"Software\Classes\PACSman.dcm\shell\open\command")
            .and_then(|key| key.get_string(""))
            .is_ok_and(|command| command.eq_ignore_ascii_case(&format!("\"{}\" \"%1\"", program.display())));
        if registered && show {
            std::process::Command::new("explorer.exe").arg("ms-settings:defaultapps?registeredAppUser=PACSman")
                .spawn().map_err(message)?;
        }
        Ok(registered)
    }
    #[cfg(not(windows))]
    {
        let _ = show;
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dicom() -> Vec<u8> {
        [vec![0; 128], b"DICM".to_vec(), vec![1; 10]].concat()
    }

    #[test]
    fn takes_only_existing_files() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("scan 1.dcm");
        std::fs::write(&file, dicom()).unwrap();
        let read = |arguments: &[&str]| from_arguments(
            &arguments.iter().map(|argument| argument.to_string()).collect::<Vec<_>>(), folder.path());
        assert_eq!(read(&[file.to_str().unwrap()]), [file.clone()]);
        assert_eq!(read(&["scan 1.dcm"]), [file.clone()]);
        assert_eq!(read(&["missing.dcm", folder.path().to_str().unwrap(), "--flag"]), [] as [PathBuf; 0]);
        assert_eq!(read(&["pacsman-ris://open/TEST123", file.to_str().unwrap()]), [] as [PathBuf; 0]);
    }

    #[test]
    fn recognizes_dicom_without_an_extension() {
        let folder = tempfile::tempdir().unwrap();
        for (name, bytes, expected) in [("IM0001", dicom(), true), ("notes.dcm", b"text".to_vec(), false),
            ("empty", Vec::new(), false), ("photo.jpg", vec![7; 500], false)] {
            let path = folder.path().join(name);
            std::fs::write(&path, bytes).unwrap();
            assert_eq!(is_dicom(&path).unwrap(), expected, "{name}");
        }
        assert!(is_dicom(&folder.path().join("missing")).is_err());
    }

    #[test]
    fn lists_the_folder_once_and_not_its_subfolders() {
        let folder = tempfile::tempdir().unwrap();
        let path = |name: &str| folder.path().join(name);
        std::fs::create_dir(path("other")).unwrap();
        for name in ["1", "2", "3", "other/4"] {
            std::fs::write(path(name), dicom()).unwrap();
        }
        assert_eq!(siblings(&[path("1"), path("3")]).unwrap(), [path("2")]);
    }
}
