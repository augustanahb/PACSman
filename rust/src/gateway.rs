use crate::Study;
use serde::Serialize;
use std::{
    io::{BufRead, BufReader, Write},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{Mutex, mpsc},
    thread,
    time::Duration,
};
use tauri::{AppHandle, Manager};

#[derive(Clone, Serialize)]
pub struct Connection {
    pub origin: String,
    pub token: String,
}

struct Gateway {
    child: Child,
    connection: Connection,
    export_token: String,
}

impl Drop for Gateway {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Field order matters: the gateway stops before its temporary studies are removed.
#[derive(Default)]
struct State {
    gateway: Option<Gateway>,
    session_cache: Option<tempfile::TempDir>,
}

#[derive(Default)]
pub struct GatewayState(Mutex<State>);

impl GatewayState {
    pub fn connection(&self, app: &AppHandle) -> Result<Connection, String> {
        let mut state = self.0.lock().map_err(message)?;
        if let Some(gateway) = state.gateway.as_mut() {
            if gateway.child.try_wait().map_err(message)?.is_none() {
                return Ok(gateway.connection.clone());
            }
        }
        state.gateway = None;
        // A restarted gateway keeps the studies that open viewers still point to.
        let session_cache = match state.session_cache.take() {
            Some(cache) => cache,
            None => tempfile::Builder::new().prefix("pacsman-studies-").tempdir().map_err(message)?,
        };
        let gateway = start(app, session_cache.path());
        state.session_cache = Some(session_cache);
        let gateway = gateway?;
        let connection = gateway.connection.clone();
        state.gateway = Some(gateway);
        Ok(connection)
    }

    pub fn export_credentials(&self, app: &AppHandle) -> Result<(Connection, String), String> {
        let connection = self.connection(app)?;
        let state = self.0.lock().map_err(message)?;
        let gateway = state.gateway.as_ref().ok_or("PACS gateway closed.")?;
        if gateway.connection.token != connection.token {
            return Err("PACS gateway restarted. Try exporting again.".into());
        }
        Ok((connection, gateway.export_token.clone()))
    }

    pub fn stop(&self) {
        if let Ok(mut state) = self.0.lock() {
            *state = State::default();
        }
    }

    pub fn release_studies(&self, entries: &[Study]) -> Result<(), String> {
        let state = self.0.lock().map_err(message)?;
        let Some(session_cache) = state.session_cache.as_ref() else { return Ok(()) };
        // One locked file must not stop the other studies from being removed.
        let mut failure = None;
        for entry in entries {
            let directory = session_cache.path().join(&entry.cache).join(&entry.study);
            match std::fs::remove_dir_all(directory) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => failure = Some(message(error)),
            }
            if let Err(error) = remove_partial_transfers(&session_cache.path().join(&entry.cache), &entry.study) {
                failure = Some(message(error));
            }
        }
        failure.map_or(Ok(()), Err)
    }
}

/// The gateway keeps the images of a failed transfer in a folder marked with the study.
/// A transfer that is still running has no marker, so it is left alone.
fn remove_partial_transfers(cache: &std::path::Path, study: &str) -> std::io::Result<()> {
    let Ok(folders) = std::fs::read_dir(cache) else { return Ok(()) };
    let mut result = Ok(());
    for folder in folders.flatten().map(|entry| entry.path()) {
        if std::fs::read_to_string(folder.join("incomplete-study")).is_ok_and(|marked| marked == study)
            && let Err(error) = std::fs::remove_dir_all(&folder) {
            result = Err(error);
        }
    }
    result
}

pub fn message(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(message)?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

#[cfg(windows)]
fn gateway_executable(app: &AppHandle) -> Result<PathBuf, String> {
    use flate2::read::GzDecoder;
    use std::fs;

    const ARCHIVE: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/gateway.tar.gz"));
    const EXECUTABLE: &str = "pacsman-gateway.exe";
    let root = app.path().app_local_data_dir().map_err(message)?.join("gateway-runtime");
    let version = root.join(env!("PACSMAN_GATEWAY_HASH"));
    let executable = version.join(EXECUTABLE);
    let ready = || executable.is_file() && version.join("_internal").is_dir();
    if ready() {
        remove_old_runtimes(&root, &version);
        return Ok(executable);
    }

    let install = || -> std::io::Result<()> {
        fs::create_dir_all(&root)?;
        let staging = tempfile::Builder::new().prefix("unpacking-").tempdir_in(&root)?;
        tar::Archive::new(GzDecoder::new(ARCHIVE)).unpack(staging.path())?;
        if !staging.path().join(EXECUTABLE).is_file() {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "Gateway executable missing from archive"));
        }
        // Publish only after a complete extraction. Another instance may win this race.
        match fs::rename(staging.path(), &version) {
            Ok(()) => Ok(()),
            Err(_) if ready() => Ok(()),
            Err(error) => Err(error),
        }
    };
    install().map_err(|error| format!("Could not prepare the bundled PACS gateway: {error}"))?;
    remove_old_runtimes(&root, &version);
    Ok(executable)
}

/// Each build unpacks its own gateway. Remove the others in the background.
#[cfg(windows)]
fn remove_old_runtimes(root: &std::path::Path, current: &std::path::Path) {
    let (root, current) = (root.to_path_buf(), current.to_path_buf());
    thread::spawn(move || {
        let Ok(entries) = std::fs::read_dir(&root) else { return };
        for path in entries.flatten().map(|entry| entry.path()) {
            let name = path.file_name().and_then(|name| name.to_str()).unwrap_or_default().to_owned();
            if path == current || name.starts_with("unpacking-") || !path.is_dir() {
                continue;
            }
            // Windows refuses to rename a folder that is in use, which keeps a running copy whole.
            let old = if name.starts_with("old-") { path.clone() } else { root.join(format!("old-{name}")) };
            if old == path || std::fs::rename(&path, &old).is_ok() {
                let _ = std::fs::remove_dir_all(old);
            }
        }
    });
}

/// Temporary studies hold patient data and survive a crash. Call once, after the
/// single-instance check, so no other PACSman is using them.
pub fn remove_stale_study_caches() {
    let Ok(entries) = std::fs::read_dir(std::env::temp_dir()) else { return };
    let stale: Vec<PathBuf> = entries.flatten()
        .filter(|entry| entry.file_name().to_str().is_some_and(|name| name.starts_with("pacsman-studies-")))
        .map(|entry| entry.path()).collect();
    thread::spawn(move || {
        for path in stale {
            let _ = std::fs::remove_dir_all(path);
        }
    });
}

#[cfg(not(windows))]
fn gateway_executable(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().resource_dir().map_err(message)?.join("gateway").join("pacsman-gateway"))
}

/// Keep where the gateway failed, but not error messages: those can name patient files.
fn keep_error_trace(source: impl std::io::Read, path: PathBuf) {
    let Ok(mut log) = std::fs::File::create(path) else {
        let _ = std::io::copy(&mut BufReader::new(source), &mut std::io::sink());
        return;
    };
    let mut written = 0;
    // Keep reading past the size limit so the gateway never blocks on a full pipe.
    for line in BufReader::new(source).split(b'\n').map_while(Result::ok) {
        let line = String::from_utf8_lossy(&line);
        let line = line.trim_end();
        let kept = if line.starts_with("Traceback") || line.starts_with("  File ") {
            line
        } else {
            let name = line.split(':').next().unwrap_or_default();
            if name.contains(char::is_whitespace) || !(name.ends_with("Error") || name.ends_with("Exception")) {
                continue;
            }
            name
        };
        if written < 256 * 1024 && writeln!(log, "{kept}").is_ok() {
            written += kept.len() + 1;
        }
    }
}

fn start(app: &AppHandle, session_cache: &std::path::Path) -> Result<Gateway, String> {
    let token = token()?;
    let export_token = self::token()?;
    let executable = gateway_executable(app)?;
    let mut command = Command::new(&executable);
    command
        .env("PACSMAN_DATA", app.path().app_data_dir().map_err(message)?)
        .env("PACSMAN_GATEWAY_TOKEN", &token)
        .env("PACSMAN_EXPORT_TOKEN", &export_token)
        .env("PACSMAN_SESSION_CACHE", session_cache)
        .env("PACSMAN_TAURI", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if let Some(directory) = executable.parent() {
            command.current_dir(directory);
        }
        command.creation_flags(0x08000000);
    }

    let mut child = command.spawn().map_err(|error| format!("Could not start the bundled PACS gateway. {error}"))?;
    let stdout = child.stdout.take().expect("gateway standard output is piped");
    let stderr = child.stderr.take().expect("gateway standard error is piped");
    let log = app.path().app_local_data_dir().map_err(message)?;
    let _ = std::fs::create_dir_all(&log);
    thread::spawn(move || keep_error_trace(stderr, log.join("gateway-errors.log")));
    let (sender, receiver) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut sender = Some(sender);
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let Some(value) = line.strip_prefix("Viewer: http://127.0.0.1:") else { continue };
            if let Ok(port) = value.parse::<u16>() {
                if let Some(sender) = sender.take() {
                    let _ = sender.send(port);
                }
            }
        }
    });
    match receiver.recv_timeout(Duration::from_secs(60)) {
        Ok(port) => Ok(Gateway {
            child,
            connection: Connection { origin: format!("http://127.0.0.1:{port}"), token },
            export_token,
        }),
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            Err("The bundled PACS gateway did not start.".into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removes_only_the_closed_partial_study() {
        let cache = tempfile::tempdir().unwrap();
        for (folder, marker) in [("incoming-a", Some("1.2.3")), ("incoming-b", Some("1.2.34")), ("incoming-c", None)] {
            std::fs::create_dir(cache.path().join(folder)).unwrap();
            if let Some(marker) = marker {
                std::fs::write(cache.path().join(folder).join("incomplete-study"), marker).unwrap();
            }
        }
        remove_partial_transfers(cache.path(), "1.2.3").unwrap();
        let mut left: Vec<_> = std::fs::read_dir(cache.path()).unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect();
        left.sort();
        assert_eq!(left, ["incoming-b", "incoming-c"]);
    }
}
