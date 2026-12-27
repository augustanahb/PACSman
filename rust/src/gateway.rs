use crate::Study;
use serde::Serialize;
use std::{
    io::{BufRead, BufReader},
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
    session_cache: tempfile::TempDir,
}

impl Drop for Gateway {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[derive(Default)]
pub struct GatewayState(Mutex<Option<Gateway>>);

impl GatewayState {
    pub fn connection(&self, app: &AppHandle) -> Result<Connection, String> {
        let mut state = self.0.lock().map_err(message)?;
        if let Some(gateway) = state.as_mut() {
            if gateway.child.try_wait().map_err(message)?.is_none() {
                return Ok(gateway.connection.clone());
            }
        }
        *state = None;
        let gateway = start(app)?;
        let connection = gateway.connection.clone();
        *state = Some(gateway);
        Ok(connection)
    }

    pub fn export_credentials(&self, app: &AppHandle) -> Result<(Connection, String), String> {
        let connection = self.connection(app)?;
        let state = self.0.lock().map_err(message)?;
        let gateway = state.as_ref().ok_or("PACS gateway closed.")?;
        if gateway.connection.token != connection.token {
            return Err("PACS gateway restarted. Try exporting again.".into());
        }
        Ok((connection, gateway.export_token.clone()))
    }

    pub fn stop(&self) {
        if let Ok(mut state) = self.0.lock() {
            *state = None;
        }
    }

    pub fn release_studies(&self, entries: &[Study]) -> Result<(), String> {
        let state = self.0.lock().map_err(message)?;
        let Some(gateway) = state.as_ref() else { return Ok(()) };
        for entry in entries {
            let directory = gateway.session_cache.path().join(&entry.cache).join(&entry.study);
            match std::fs::remove_dir_all(directory) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(message(error)),
            }
        }
        Ok(())
    }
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
    Ok(executable)
}

#[cfg(not(windows))]
fn gateway_executable(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().resource_dir().map_err(message)?.join("gateway").join("pacsman-gateway"))
}

fn start(app: &AppHandle) -> Result<Gateway, String> {
    let token = token()?;
    let export_token = self::token()?;
    let session_cache = tempfile::Builder::new().prefix("pacsman-studies-").tempdir().map_err(message)?;
    let executable = gateway_executable(app)?;
    let mut command = Command::new(&executable);
    command
        .env("PACSMAN_DATA", app.path().app_data_dir().map_err(message)?)
        .env("PACSMAN_GATEWAY_TOKEN", &token)
        .env("PACSMAN_EXPORT_TOKEN", &export_token)
        .env("PACSMAN_SESSION_CACHE", session_cache.path())
        .env("PACSMAN_TAURI", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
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
    match receiver.recv_timeout(Duration::from_secs(15)) {
        Ok(port) => Ok(Gateway {
            child,
            connection: Connection { origin: format!("http://127.0.0.1:{port}"), token },
            export_token,
            session_cache,
        }),
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            Err("The bundled PACS gateway did not start.".into())
        }
    }
}
