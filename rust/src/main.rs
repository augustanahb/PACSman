#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod accession;
mod companion;
mod files;
mod gateway;
mod handoff;
#[cfg(windows)]
mod updates;
mod performance;

use gateway::{Connection, GatewayState, message};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::{BTreeSet, HashMap}, sync::{Mutex, atomic::{AtomicU32, Ordering}}, time::Duration};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

static NEXT_VIEWER: AtomicU32 = AtomicU32::new(2);
const PACS_TOOLS: [&str; 3] = ["search", "downloads", "companion"];

#[derive(Default)]
struct PendingStudies(Mutex<HashMap<String, Value>>);

#[derive(Default)]
struct OpenStudies(Mutex<HashMap<String, Vec<Study>>>);

#[derive(Default)]
struct TransferViewers(Mutex<HashMap<String, String>>);

/// What the person did last in each viewer, so that a study that arrives late does not take over from it.
/// Times are milliseconds from the pages' own clock.
#[derive(Default)]
struct Browsing {
    /// They looked at something else, or asked for another study.
    browsed: f64,
    /// Another study came on screen, or the viewer was closed.
    changed: f64,
    /// Studies that arrived late. They are kept when the viewer closes a study, until they are opened.
    ready: Vec<Study>,
}

#[derive(Default)]
struct ViewerBrowsing(Mutex<HashMap<String, Browsing>>);

fn window_builder<'a>(app: &'a AppHandle, label: &str, page: &str) -> WebviewWindowBuilder<'a, tauri::Wry, AppHandle> {
    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::App(page.into()));
    // The first flag is what Tauri passes itself. The second lets the viewer free a closed study's memory at once.
    #[cfg(windows)]
    let builder = builder.additional_browser_args(
        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --js-flags=--expose-gc");
    builder
        .disable_drag_drop_handler()
        .use_https_scheme(true)
        .on_navigation(|url| url.host_str().is_some_and(|host| {
            (host == "tauri.localhost" && url.scheme() == "https") ||
                (host == "localhost" && url.scheme() == "tauri")
        }))
}

#[derive(Clone, Copy, Deserialize, Serialize)]
struct ViewerPosition {
    x: i32,
    y: i32,
    #[serde(default)]
    width: u32,
    #[serde(default)]
    height: u32,
    #[serde(default)]
    maximized: bool,
}

#[derive(Default)]
struct LastViewerPosition(Mutex<Option<ViewerPosition>>);

fn viewer_position_path(app: &AppHandle) -> Option<std::path::PathBuf> {
    Some(app.path().app_local_data_dir().ok()?.join("viewer-position.json"))
}

fn restore_viewer_position(window: &WebviewWindow) -> bool {
    let saved = viewer_position_path(window.app_handle())
        .and_then(|path| std::fs::read(path).ok())
        .and_then(|bytes| serde_json::from_slice::<ViewerPosition>(&bytes).ok());
    let monitor = saved.and_then(|saved| window.monitor_from_point(f64::from(saved.x), f64::from(saved.y)).ok().flatten());
    let on_saved_monitor = monitor.is_some();
    let monitor = monitor.or_else(|| {
        let cursor = window.cursor_position().ok()?;
        window.monitor_from_point(cursor.x, cursor.y).ok().flatten()
    }).or_else(|| window.primary_monitor().ok().flatten());
    if let (Some(monitor), Ok(default)) = (monitor, window.inner_size()) {
        let area = monitor.work_area();
        let width = saved.filter(|state| state.width > 0).map_or(default.width, |state| state.width).min(area.size.width);
        let height = saved.filter(|state| state.height > 0).map_or(default.height, |state| state.height).min(area.size.height);
        let x_room = (area.size.width - width) as i32;
        let y_room = (area.size.height - height) as i32;
        let origin = area.position;
        let (x, y) = match saved.filter(|_| on_saved_monitor) {
            Some(state) => (state.x.clamp(origin.x, origin.x + x_room), state.y.clamp(origin.y, origin.y + y_room)),
            None => (origin.x + x_room / 2, origin.y + y_room / 2),
        };
        let _ = window.set_size(tauri::PhysicalSize::new(width, height));
        let _ = window.set_position(PhysicalPosition::new(x, y));
        if let Ok(mut state) = window.app_handle().state::<LastViewerPosition>().0.lock() {
            *state = Some(ViewerPosition { x, y, width, height, maximized: false });
        }
    }
    saved.is_some_and(|position| position.maximized)
}

fn remember_viewer_position(window: &WebviewWindow, persist: bool) {
    let maximized = window.is_maximized().unwrap_or(false);
    let minimized = window.is_minimized().unwrap_or(false);
    let mut normal = if !maximized && !minimized {
        window.outer_position().ok().zip(window.inner_size().ok()).map(|(point, size)| ViewerPosition {
            x: point.x, y: point.y, width: size.width, height: size.height, maximized,
        })
    } else {
        None
    };
    #[cfg(windows)]
    if maximized {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{GetWindowPlacement, WINDOWPLACEMENT};
        if let (Ok(handle), Ok(Some(monitor))) = (window.hwnd(), window.current_monitor()) {
            let mut placement = WINDOWPLACEMENT::default();
            placement.length = std::mem::size_of::<WINDOWPLACEMENT>() as u32;
            if unsafe { GetWindowPlacement(HWND(handle.0), &mut placement) }.is_ok() {
                // Windows reports the restored bounds in workspace coordinates.
                let rectangle = placement.rcNormalPosition;
                let work = monitor.work_area().position;
                let screen = monitor.position();
                normal = Some(ViewerPosition {
                    x: rectangle.left + (work.x - screen.x),
                    y: rectangle.top + (work.y - screen.y),
                    width: (rectangle.right - rectangle.left).max(1) as u32,
                    height: (rectangle.bottom - rectangle.top).max(1) as u32,
                    maximized,
                });
            }
        }
    }
    let state = window.app_handle().state::<LastViewerPosition>();
    let Ok(mut position) = state.0.lock() else { return };
    if let Some(normal) = normal {
        *position = Some(normal);
    } else if !minimized && let Some(position) = position.as_mut() {
        position.maximized = maximized;
    }
    if persist && let (Some(saved), Some(path)) = (*position, viewer_position_path(window.app_handle()))
        && let (Some(parent), Ok(bytes)) = (path.parent(), serde_json::to_vec(&saved))
        && std::fs::create_dir_all(parent).is_ok()
    {
        let _ = std::fs::write(path, bytes);
    }
}

fn viewer(app: &AppHandle, label: &str, visible: bool) -> tauri::Result<WebviewWindow> {
    let builder = window_builder(app, label, "index.html");
    #[cfg(windows)]
    let builder = builder
        .decorations(false)
        .min_inner_size(500.0, 350.0)
        .initialization_script("window.pacsmanWindowsTitlebar = true;");
    let window = builder
        .title(concat!("PACSman - DICOM Viewer ", env!("CARGO_PKG_VERSION")))
        .inner_size(1440.0, 900.0)
        .visible(visible && label != "viewer-1")
        .build()?;
    if label == "viewer-1" {
        let maximized = restore_viewer_position(&window);
        if visible {
            window.show()?;
        }
        if maximized {
            let _ = window.maximize();
        }
    }
    Ok(window)
}

fn viewer_label(label: &str) -> bool {
    label.strip_prefix("viewer-").is_some_and(|id| !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_digit()))
}

#[tauri::command]
async fn viewer_hardware(window: WebviewWindow, app: AppHandle) -> Result<performance::HardwareSnapshot, String> {
    if !viewer_label(window.label()) {
        return Err("Unknown PACSman viewer.".into());
    }
    let viewers = app.webview_windows().keys().filter(|label| viewer_label(label)).count().max(1);
    tauri::async_runtime::spawn_blocking(move || performance::snapshot(viewers)).await.map_err(message)?
}

fn owner_label(window: &WebviewWindow) -> Result<&str, String> {
    let label = window.label();
    label.split_once('-').filter(|(tool, _)| PACS_TOOLS.contains(tool)).map(|(_, owner)| owner)
        .filter(|owner| viewer_label(owner)).ok_or_else(|| "Unknown PACSman tool window.".into())
}

#[tauri::command]
async fn pacs_connection(window: WebviewWindow, app: AppHandle) -> Result<Connection, String> {
    if !viewer_label(window.label()) {
        owner_label(&window)?;
    }
    tauri::async_runtime::spawn_blocking(move || app.state::<GatewayState>().connection(&app))
        .await.map_err(message)?
}

#[tauri::command]
async fn pacs_show_tool(window: WebviewWindow, app: AppHandle, tool: String) -> Result<(), String> {
    if !viewer_label(window.label()) {
        return Err("Open the tool from a PACSman viewer.".into());
    }
    let tool_window = tool_window(&app, &window, &tool, "pacs-search-refresh")?;
    show_tool(&window, &tool_window)
}

/// Finds the tool window or creates it hidden. `search_event` tells a search window that is already loaded what to do.
fn tool_window(app: &AppHandle, window: &WebviewWindow, tool: &str, search_event: &str) -> Result<WebviewWindow, String> {
    let (page, title) = match tool {
        "search" => ("desktop/search.html", "PACSman Search"),
        "downloads" => ("desktop/downloads.html", "PACSman Downloads"),
        #[cfg(any(windows, target_os = "linux"))]
        "companion" => ("desktop/companion.html", "PACSman Worklist"),
        _ => return Err("Unknown PACSman tool.".into()),
    };
    let label = format!("{tool}-{}", window.label());
    match app.get_webview_window(&label) {
        Some(tool_window) => {
            if tool == "search" {
                tool_window.eval(format!("window.dispatchEvent(new Event('{search_event}'))")).map_err(message)?;
            }
            Ok(tool_window)
        },
        None => {
            let width = if tool == "search" {
                window.current_monitor().map_err(message)?.map_or(1280.0, |monitor| {
                    (f64::from(monitor.work_area().size.width) / monitor.scale_factor() - 24.0)
                        .clamp(650.0, 1280.0)
                })
            } else { 1020.0 };
            let builder = window_builder(app, &label, page)
                .title(title)
                .inner_size(width, 615.0)
                .min_inner_size(650.0, 400.0)
                .visible(false);
            // Win32 owned windows are grouped under their owner in Alt+Tab.
            #[cfg(not(windows))]
            let builder = builder.parent(window).map_err(message)?;
            builder.build().map_err(message)
        }
    }
}

fn show_tool(window: &WebviewWindow, tool_window: &WebviewWindow) -> Result<(), String> {
    let origin = window.outer_position().map_err(message)?;
    let owner_size = window.outer_size().map_err(message)?;
    let tool_size = tool_window.outer_size().map_err(message)?;
    let mut x = origin.x + (owner_size.width as i32 - tool_size.width as i32) / 2;
    let mut y = origin.y + (owner_size.height as i32 - tool_size.height as i32) / 2;
    if let Some(monitor) = window.current_monitor().map_err(message)? {
        let area = monitor.work_area();
        x = x.clamp(area.position.x, area.position.x + area.size.width.saturating_sub(tool_size.width) as i32);
        y = y.clamp(area.position.y, area.position.y + area.size.height.saturating_sub(tool_size.height) as i32);
    }
    tool_window.set_position(PhysicalPosition::new(x, y)).map_err(message)?;
    CLOSING_TOOLS.lock().map_err(message)?.remove(tool_window.label());
    tool_window.show().map_err(message)?;
    // After the window is visible, so its contents are seen coming in.
    tool_window.eval("document.documentElement.classList.remove('is-closed')").map_err(message)?;
    tool_window.set_focus().map_err(message)
}

/// Tool windows whose contents are fading out. Opening one again in that moment keeps it open.
static CLOSING_TOOLS: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

/// Hides a tool window once its contents have faded out (viewer/motion.css, 75 ms).
fn close_tool(window: &WebviewWindow) {
    let _ = window.eval("document.documentElement.classList.add('is-closed')");
    if let Ok(mut closing) = CLOSING_TOOLS.lock() {
        closing.insert(window.label().into());
    }
    let window = window.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(100));
        if CLOSING_TOOLS.lock().is_ok_and(|mut closing| closing.remove(window.label())) {
            let _ = window.hide();
        }
    });
}

#[derive(Clone, Deserialize, Eq, PartialEq, serde::Serialize)]
struct Study {
    study: String,
    cache: String,
}

fn validate_entries(entries: &[Study]) -> Result<(), String> {
    if entries.is_empty() || entries.len() > 3000 {
        return Err("Select up to 3,000 studies.".into());
    }
    if entries.iter().any(|entry| {
        entry.study.len() > 64 || !entry.study.contains('.') ||
            entry.study.split('.').any(|part| part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit())) ||
            entry.cache.len() != 16 ||
            !entry.cache.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    }) {
        return Err("Invalid cached study.".into());
    }
    Ok(())
}

#[tauri::command]
fn pacs_take_studies(window: WebviewWindow, app: AppHandle) -> Result<Option<Value>, String> {
    if !viewer_label(window.label()) {
        return Err("Unknown PACSman viewer.".into());
    }
    // The viewer asks once its own listener is in place, so it can now receive studies.
    handoff::viewer_ready(&app, window.label());
    Ok(app.state::<PendingStudies>().0.lock().map_err(message)?.remove(window.label()))
}

#[derive(Clone, Deserialize, Serialize)]
struct TransferProgress {
    message: String,
    detail: String,
    patient: Option<String>,
    state: Option<String>,
    completed: Option<u64>,
    total: Option<u64>,
    finished: bool,
    managed: Option<bool>,
}

#[tauri::command]
fn pacs_transfer_progress(window: WebviewWindow, app: AppHandle, progress: TransferProgress) -> Result<(), String> {
    // The patient list runs in the viewer window itself.
    let owner = if viewer_label(window.label()) { window.label() } else { owner_label(&window)? };
    if progress.message.len() > 256 || progress.detail.len() > 1024 {
        return Err("Invalid transfer status.".into());
    }
    let target = app.state::<TransferViewers>().0.lock().map_err(message)?
        .get(window.label()).cloned();
    if let Some(target) = target.as_deref().filter(|target| *target != owner) {
        let _ = app.emit_to(target, "pacsman-transfer-progress", &progress);
    }
    if progress.finished {
        app.state::<TransferViewers>().0.lock().map_err(message)?.remove(window.label());
    }
    app.emit_to(owner, "pacsman-transfer-progress", &progress).map_err(message)
}

#[tauri::command]
fn pacs_browsed(window: WebviewWindow, app: AppHandle, at: f64, changed: bool) -> Result<(), String> {
    let owner = if viewer_label(window.label()) { window.label() } else { owner_label(&window)? };
    let browsing = app.state::<ViewerBrowsing>();
    let mut browsing = browsing.0.lock().map_err(message)?;
    let viewer = browsing.entry(owner.into()).or_default();
    viewer.browsed = viewer.browsed.max(at);
    if changed {
        viewer.changed = viewer.changed.max(at);
    }
    Ok(())
}

/// Whether the person looked at something else after they asked for a study at `requested`.
#[tauri::command]
fn pacs_moved_on(window: WebviewWindow, app: AppHandle, requested: f64) -> Result<bool, String> {
    let browsing = app.state::<ViewerBrowsing>();
    let browsing = browsing.0.lock().map_err(message)?;
    Ok(browsing.get(window.label()).is_some_and(|viewer| requested < viewer.browsed.max(viewer.changed)))
}

/// Returns false, and opens nothing, if the person moved on after they asked for these studies at `requested`.
/// If they have a `name` and are not still arriving, the viewer then says that they are ready.
#[tauri::command]
async fn pacs_open_studies(
    window: WebviewWindow, app: AppHandle, entries: Vec<Study>, target: String, progressive: Option<bool>,
    requested: Option<f64>, name: Option<String>,
) -> Result<bool, String> {
    let from_viewer = viewer_label(window.label());
    let owner = if from_viewer { window.label() } else { owner_label(&window)? };
    validate_entries(&entries)?;
    let progressive = progressive.unwrap_or(false);
    if let Some(requested) = requested.filter(|_| target != "update") {
        let browsing = app.state::<ViewerBrowsing>();
        let mut browsing = browsing.0.lock().map_err(message)?;
        let viewer = browsing.entry(owner.into()).or_default();
        // Adding a study replaces nothing, so it only waits for the same study to still be on screen.
        let moved = if target == "add" { viewer.changed } else { viewer.browsed.max(viewer.changed) };
        if requested < moved {
            if let Some(name) = name.as_ref().filter(|name| !progressive && name.len() <= 1024) {
                let studies = app.state::<OpenStudies>();
                let mut studies = studies.0.lock().map_err(message)?;
                let open = studies.entry(owner.into()).or_default();
                for entry in &entries {
                    if !open.contains(entry) {
                        open.push(entry.clone());
                    }
                    if !viewer.ready.contains(entry) {
                        viewer.ready.push(entry.clone());
                    }
                }
                app.emit_to(owner, "pacsman-study-ready", json!({ "entries": entries, "name": name })).map_err(message)?;
            }
            return Ok(false);
        }
        if target == "parent" {
            viewer.changed = requested;
        }
        viewer.ready.retain(|entry| !entries.contains(entry));
    }
    let destination = match target.as_str() {
        // A newer copy of a study that this viewer already shows. It is only kept until the viewer closes it.
        "update" if from_viewer => {
            let studies = app.state::<OpenStudies>();
            let mut studies = studies.0.lock().map_err(message)?;
            let open = studies.entry(owner.into()).or_default();
            for entry in entries {
                if !open.contains(&entry) {
                    open.push(entry);
                }
            }
            return Ok(true);
        }
        "new" => {
            let label = format!("viewer-{}", NEXT_VIEWER.fetch_add(1, Ordering::Relaxed));
            let pending = app.state::<PendingStudies>();
            pending.0.lock().map_err(message)?.insert(label.clone(), json!({ "entries": entries, "append": false, "progressive": progressive }));
            match viewer(&app, &label, false) {
                Ok(destination) => destination,
                Err(error) => {
                    pending.0.lock().map_err(message)?.remove(&label);
                    return Err(message(error));
                }
            }
        }
        "parent" | "add" => {
            app.get_webview_window(owner).ok_or("The viewer window is unavailable.")?
        }
        _ => return Err("Unknown PACSman view action.".into()),
    };
    {
        let studies = app.state::<OpenStudies>();
        let mut studies = studies.0.lock().map_err(message)?;
        let open = studies.entry(destination.label().into()).or_default();
        for entry in &entries {
            if !open.contains(entry) {
                open.push(entry.clone());
            }
        }
    }
    if target != "new" {
        app.emit_to(destination.label(), "pacsman-cached-studies", json!({
            "entries": entries, "append": target == "add", "progressive": progressive, "requested": requested, "name": name,
        })).map_err(message)?;
    }
    if target != "new" {
        app.state::<TransferViewers>().0.lock().map_err(message)?.remove(window.label());
    }
    if progressive && target == "new" {
        app.state::<TransferViewers>().0.lock().map_err(message)?
            .insert(window.label().into(), destination.label().into());
    }
    if !from_viewer {
        close_tool(&window);
    }
    destination.show().map_err(message)?;
    destination.set_focus().map_err(message)?;
    Ok(true)
}

fn release_viewer_studies(app: &AppHandle, label: &str, keep: Vec<Study>) -> Result<(), String> {
    let studies = app.state::<OpenStudies>();
    let mut studies = studies.0.lock().map_err(message)?;
    let Some(closed) = studies.remove(label) else { return Ok(()) };
    if !keep.is_empty() {
        studies.insert(label.into(), keep);
    }
    let unused: Vec<_> = closed.into_iter()
        .filter(|entry| !studies.values().any(|other| other.contains(entry))).collect();
    app.state::<GatewayState>().release_studies(&unused)
}

#[tauri::command]
async fn pacs_close_studies(window: WebviewWindow, app: AppHandle) -> Result<(), String> {
    if !viewer_label(window.label()) {
        return Err("Unknown PACSman viewer.".into());
    }
    let label = window.label().to_owned();
    let ready = app.state::<ViewerBrowsing>().0.lock().map_err(message)?
        .get(&label).map(|viewer| viewer.ready.clone()).unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || release_viewer_studies(&app, &label, ready))
        .await.map_err(message)?
}

/// Saves a folder that the person chose here, not one that a page names. `None` means the dialog was closed.
async fn save_folder(window: WebviewWindow, app: AppHandle, reset: bool, title: &str, path: &'static str) -> Result<Option<Value>, String> {
    if !viewer_label(window.label()) {
        return Err("Unknown PACSman viewer.".into());
    }
    let folder = if reset {
        None
    } else {
        let Some(folder) = rfd::AsyncFileDialog::new().set_parent(&window)
            .set_title(title).pick_folder().await else {
            return Ok(None);
        };
        Some(folder.path().to_path_buf())
    };
    tauri::async_runtime::spawn_blocking(move || {
        let (connection, token) = app.state::<GatewayState>().export_credentials(&app)?;
        let client = reqwest::blocking::Client::builder().no_proxy().timeout(Duration::from_secs(60)).build().map_err(message)?;
        let response = client.post(format!("{}{path}", connection.origin))
            .header("Origin", connection.origin.as_str())
            .header("X-PACSman-Session", connection.token.as_str())
            .header("X-PACSman-Export", token)
            .json(&json!({ "folder": folder }))
            .send().map_err(message)?;
        let status = response.status();
        let data: Value = response.json().map_err(message)?;
        if status.is_success() { Ok(Some(data)) } else {
            Err(data["error"].as_str().unwrap_or("Could not change the folder.").into())
        }
    }).await.map_err(message)?
}

#[tauri::command]
async fn pacs_set_download_location(window: WebviewWindow, app: AppHandle, reset: bool) -> Result<Option<Value>, String> {
    save_folder(window, app, reset, "Choose a PACSman download folder", "/api/download-location").await
}

#[tauri::command]
async fn pacs_set_companion_folder(window: WebviewWindow, app: AppHandle, reset: bool) -> Result<Option<Value>, String> {
    save_folder(window, app, reset, "Choose where to keep background downloads", "/api/companion/folder").await
}

#[tauri::command]
async fn save_snapshot(window: WebviewWindow, request: tauri::ipc::Request<'_>) -> Result<Option<String>, String> {
    // Raw bytes normally; a number array if the webview falls back to JSON messaging.
    let png: Vec<u8> = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.clone(),
        tauri::ipc::InvokeBody::Json(value) => Vec::<u8>::deserialize(value).map_err(message)?,
    };
    if !viewer_label(window.label()) || png.len() > 64 * 1024 * 1024 || !png.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("Invalid snapshot.".into());
    }
    let Some(folder) = rfd::AsyncFileDialog::new().set_parent(&window)
        .set_title("Choose a snapshot folder").pick_folder().await else { return Ok(None) };
    let folder = folder.path().to_path_buf();
    tauri::async_runtime::spawn_blocking(move || {
        use std::io::Write;
        let mut file = tempfile::Builder::new().prefix("PACSman-snapshot-").suffix(".png")
            .tempfile_in(folder).map_err(message)?;
        file.write_all(&png).map_err(message)?;
        let (_, path) = file.keep().map_err(message)?;
        Ok(Some(path.to_string_lossy().into_owned()))
    }).await.map_err(message)?
}

#[tauri::command]
async fn pacs_export(window: WebviewWindow, app: AppHandle, entries: Vec<Study>, zip: bool, format: String) -> Result<Option<Value>, String> {
    if !viewer_label(window.label()) {
        owner_label(&window)?;
    }
    validate_entries(&entries)?;
    let Some(folder) = rfd::AsyncFileDialog::new().set_parent(&window).set_title("Choose an export folder").pick_folder().await else {
        return Ok(None);
    };
    let folder = folder.path().to_path_buf();
    tauri::async_runtime::spawn_blocking(move || {
        let (connection, export_token) = app.state::<GatewayState>().export_credentials(&app)?;
        let client = reqwest::blocking::Client::builder().no_proxy().timeout(Duration::from_secs(900)).build().map_err(message)?;
        let response = client.post(format!("{}/api/downloads/export", connection.origin))
            .header("Origin", connection.origin.as_str())
            .header("X-PACSman-Session", connection.token.as_str())
            .header("X-PACSman-Export", export_token)
            .json(&json!({ "entries": entries, "zip": zip, "folder": folder, "format": format }))
            .send().map_err(message)?;
        let status = response.status();
        let data: Value = response.json().map_err(message)?;
        if status.is_success() { Ok(Some(data)) } else {
            Err(data["error"].as_str().unwrap_or("Export failed.").into())
        }
    }).await.map_err(message)?
}

#[tauri::command]
async fn pacs_check_update(window: WebviewWindow) -> Result<Option<Value>, String> {
    if window.label() != "viewer-1" {
        return Ok(None);
    }
    #[cfg(windows)]
    return tauri::async_runtime::spawn_blocking(|| {
        let version = updates::available_version()?;
        let installed = updates::installed(&std::env::current_exe().map_err(message)?);
        // Only an installed copy gets its updates in the background.
        Ok(version.map(|version| json!({ "version": version, "automatic": installed })))
    }).await.map_err(message)?;
    #[cfg(not(windows))]
    Ok(None)
}

/// An update that is downloaded and verified, waiting for the user to relaunch.
#[cfg(windows)]
static READY_UPDATE: Mutex<Option<std::path::PathBuf>> = Mutex::new(None);

#[cfg(windows)]
fn updates_folder(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(app.path().app_local_data_dir().map_err(message)?.parent()
        .ok_or("Local application data is unavailable.")?.join("PACSman").join("Updates"))
}

#[tauri::command]
async fn pacs_portable_update(window: WebviewWindow, app: AppHandle, full: bool) -> Result<(), String> {
    if !viewer_label(window.label()) {
        return Err("Unknown PACSman viewer.".into());
    }
    #[cfg(windows)]
    return tauri::async_runtime::spawn_blocking(move || {
        if full {
            std::process::Command::new("explorer.exe")
                .arg("https://github.com/augustanahb/PACSman/releases/latest")
                .spawn().map_err(message)?;
            return Ok(());
        }
        let Ok(mut ready) = READY_UPDATE.try_lock() else {
            return Err("A PACSman update is already in progress.".into());
        };
        *ready = Some(updates::stage(&updates_folder(&app)?)?);
        Ok(())
    }).await.map_err(message)?;
    #[cfg(not(windows))]
    {
        let _ = (app, full);
        Err("Portable updates are available on Windows.".into())
    }
}

#[tauri::command]
async fn pacs_relaunch_update(window: WebviewWindow, app: AppHandle) -> Result<(), String> {
    if !viewer_label(window.label()) {
        return Err("Unknown PACSman viewer.".into());
    }
    #[cfg(windows)]
    return tauri::async_runtime::spawn_blocking(move || {
        let Ok(mut ready) = READY_UPDATE.try_lock() else {
            return Err("A PACSman update is already in progress.".into());
        };
        // Taking the update means a second click cannot start a second helper.
        let update = ready.take().ok_or("Download the update first.")?;
        updates::schedule_restart(&updates_folder(&app)?, &update, false)?;
        if let Some(viewer) = app.get_webview_window("viewer-1") {
            remember_viewer_position(&viewer, true);
        }
        app.exit(0);
        Ok(())
    }).await.map_err(message)?;
    #[cfg(not(windows))]
    {
        let _ = app;
        Err("Portable updates are available on Windows.".into())
    }
}

fn main() {
    #[cfg(windows)]
    if updates::run_helper() {
        return;
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, arguments, folder| {
            if let Some(window) = app.get_webview_window("viewer-1") {
                let _ = window.show();
                let _ = window.set_focus();
            }
            let arguments = arguments.get(1..).unwrap_or_default();
            handoff::receive(app, arguments);
            files::receive(app, arguments, std::path::Path::new(&folder));
        }))
        .manage(GatewayState::default())
        .manage(PendingStudies::default())
        .manage(OpenStudies::default())
        .manage(TransferViewers::default())
        .manage(ViewerBrowsing::default())
        .manage(LastViewerPosition::default())
        .manage(handoff::Handoffs::default())
        .manage(files::OpenedFiles::default())
        .invoke_handler(tauri::generate_handler![pacs_connection, pacs_show_tool, pacs_take_studies, handoff::pacs_ris_extension, handoff::pacs_take_handoff, handoff::pacs_handoff_status, files::pacs_take_files, files::pacs_files_beside, files::pacs_read_file, files::pacs_default_app, pacs_browsed, pacs_moved_on, pacs_open_studies, pacs_close_studies, pacs_export, save_snapshot, pacs_set_download_location, pacs_set_companion_folder, companion::pacs_companion_service, pacs_check_update, pacs_portable_update, pacs_relaunch_update, viewer_hardware, pacs_transfer_progress])
        .on_window_event(|window, event| {
            if window.label() == "viewer-1" && matches!(event, WindowEvent::Moved(_) | WindowEvent::Resized(_) | WindowEvent::CloseRequested { .. }) && let Some(viewer) = window.app_handle().get_webview_window("viewer-1") {
                remember_viewer_position(&viewer, matches!(event, WindowEvent::CloseRequested { .. }));
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label().split_once('-').is_some_and(|(tool, _)| PACS_TOOLS.contains(&tool)) {
                    api.prevent_close();
                    if let Some(tool) = window.app_handle().get_webview_window(window.label()) {
                        close_tool(&tool);
                    }
                }
            }
            if matches!(event, WindowEvent::Destroyed) && viewer_label(window.label()) {
                let app = window.app_handle().clone();
                let label = window.label().to_owned();
                handoff::viewer_closed(&app, &label);
                files::viewer_closed(&app, &label);
                if let Ok(mut browsing) = app.state::<ViewerBrowsing>().0.lock() {
                    browsing.remove(&label);
                }
                for tool in PACS_TOOLS {
                    if let Some(child) = app.get_webview_window(&format!("{tool}-{label}")) {
                        let _ = child.destroy();
                    }
                }
                tauri::async_runtime::spawn_blocking(move || release_viewer_studies(&app, &label, Vec::new()));
            }
        })
        .setup(|app| {
            gateway::remove_stale_study_caches();
            #[cfg(windows)]
            if let Ok(folder) = updates_folder(app.handle()) {
                updates::remove_old_downloads(&folder);
                // A study or file that is waiting to be opened comes first. The update then waits for the next start.
                if std::env::args_os().len() == 1 && updates::install_waiting(&folder) {
                    std::process::exit(0);
                }
            }
            viewer(app.handle(), "viewer-1", true)?;
            let arguments: Vec<_> = std::env::args_os().skip(1)
                .map(|argument| argument.to_string_lossy().into_owned()).collect();
            handoff::receive(app.handle(), &arguments);
            files::receive(app.handle(), &arguments, &std::env::current_dir().unwrap_or_default());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("PACSman could not start")
        .run(|app, event| {
            if matches!(event, RunEvent::Exit) {
                app.state::<GatewayState>().stop();
            }
        });
}
