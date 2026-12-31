//! Turns the Companion service on and off. It keeps recent studies on this PC while PACSman is closed.
//! Its settings go through the gateway. Only what needs an administrator or the installed program is here.

use crate::viewer_label;
use tauri::{AppHandle, WebviewWindow};

/// Without `enable`, only tells whether this PACSman came with Companion. `None` means there is none for this system.
#[tauri::command]
pub async fn pacs_companion_service(window: WebviewWindow, app: AppHandle, enable: Option<bool>) -> Result<Option<bool>, String> {
    if !viewer_label(window.label()) {
        return Err("Unknown PACSman viewer.".into());
    }
    #[cfg(windows)]
    {
        let program = service::program()?;
        let Some(enable) = enable else { return Ok(Some(program.is_file())) };
        // A window handle cannot move to another thread, but its number can.
        let owner = window.hwnd().map_err(crate::gateway::message)?.0 as isize;
        tauri::async_runtime::spawn_blocking(move || service::change(&app, &program, owner, enable))
            .await.map_err(crate::gateway::message)??;
        Ok(Some(true))
    }
    #[cfg(not(windows))]
    {
        let _ = (app, enable);
        Ok(None)
    }
}

#[cfg(windows)]
mod service {
    use crate::gateway::{GatewayState, message};
    use serde::Deserialize;
    use std::{path::{Path, PathBuf}, time::Duration};
    use tauri::{AppHandle, Manager};
    use windows::{
        Win32::{
            Foundation::{CloseHandle, ERROR_CANCELLED, HWND, WAIT_OBJECT_0},
            System::Threading::{GetExitCodeProcess, INFINITE, WaitForSingleObject},
            UI::{Shell::{SEE_MASK_FLAG_NO_UI, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW, ShellExecuteExW}, WindowsAndMessaging::SW_SHOWNORMAL},
        },
        core::{HRESULT, HSTRING, PCWSTR, w},
    };

    const PROGRAM: &str = "PACSman-Companion.exe";

    #[derive(Deserialize)]
    struct Details {
        data: String,
        user: String,
        service: String,
    }

    pub fn program() -> Result<PathBuf, String> {
        Ok(std::env::current_exe().map_err(message)?.with_file_name("companion").join(PROGRAM))
    }

    pub fn change(app: &AppHandle, program: &Path, owner: isize, enable: bool) -> Result<(), String> {
        let connection = app.state::<GatewayState>().connection(app)?;
        let client = reqwest::blocking::Client::builder().no_proxy().timeout(Duration::from_secs(15)).build().map_err(message)?;
        let details: Details = client.get(format!("{}/api/companion", connection.origin))
            .header("X-PACSman-Session", connection.token.as_str())
            .send().and_then(|reply| reply.error_for_status()).and_then(|reply| reply.json()).map_err(message)?;
        if (details.service == "on") != enable {
            if !program.is_file() {
                return Err("Companion comes with the installed version of PACSman. Install it with the setup file.".into());
            }
            let arguments = if enable {
                format!("--install-service \"{}\" {}", details.data, details.user)
            } else {
                format!("--remove-service \"{}\"", details.data)
            };
            run_as_administrator(program, &arguments, owner)?;
        }
        if enable {
            stop_tray();
        }
        Ok(())
    }

    /// Windows asks for approval, in front of the window that this belongs to.
    fn run_as_administrator(program: &Path, arguments: &str, owner: isize) -> Result<(), String> {
        let (program, arguments) = (HSTRING::from(program), HSTRING::from(arguments));
        let mut info = SHELLEXECUTEINFOW {
            cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_FLAG_NO_UI,
            hwnd: HWND(owner as _),
            lpVerb: w!("runas"),
            lpFile: PCWSTR(program.as_ptr()),
            lpParameters: PCWSTR(arguments.as_ptr()),
            nShow: SW_SHOWNORMAL.0,
            ..Default::default()
        };
        if let Err(error) = unsafe { ShellExecuteExW(&mut info) } {
            return Err(if error.code() == HRESULT::from_win32(ERROR_CANCELLED.0) {
                "Windows did not get administrator approval.".into()
            } else {
                message(error)
            });
        }
        let mut code = 1;
        let finished = unsafe { WaitForSingleObject(info.hProcess, INFINITE) } == WAIT_OBJECT_0
            && unsafe { GetExitCodeProcess(info.hProcess, &mut code) }.is_ok();
        let _ = unsafe { CloseHandle(info.hProcess) };
        // Companion has already shown what went wrong.
        if finished && code == 0 { Ok(()) } else { Err("The Companion service could not be changed.".into()) }
    }

    /// The service replaces a Companion with a tray icon. It waits for that one to stop, and can continue its work at any point.
    fn stop_tray() {
        if let Ok(key) = windows_registry::CURRENT_USER.options().write().open(r"Software\Microsoft\Windows\CurrentVersion\Run") {
            let _ = key.remove_value("PACSman Companion");
        }
        let Ok(mut system) = sysinfo::System::new() else { return };
        system.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
        // Windows does not let PACSman stop the service's own processes, which have the same name.
        for process in system.processes_by_exact_name(PROGRAM.as_ref()) {
            process.kill();
        }
    }
}
