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

fn gateway_executable(app: &AppHandle) -> Result<PathBuf, String> {
    let directory = if cfg!(windows) {
        std::env::current_exe().map_err(message)?.parent().ok_or("Missing app directory.")?.to_path_buf()
    } else {
        app.path().resource_dir().map_err(message)?
    };
    Ok(directory.join("gateway").join(if cfg!(windows) { "pacsman-gateway.exe" } else { "pacsman-gateway" }))
}

fn start(app: &AppHandle) -> Result<Gateway, String> {
    let token = token()?;
    let export_token = self::token()?;
    let session_cache = tempfile::Builder::new().prefix("pacsman-studies-").tempdir().map_err(message)?;
    let mut command = Command::new(gateway_executable(app)?);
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
