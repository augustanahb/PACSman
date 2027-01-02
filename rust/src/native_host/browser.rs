//! Asks Companion on this computer for a browser tab with a study. Companion's data folder holds where it answers
//! and the secret that it asks for (desktop/browser_viewer.py). Other programs' accounts and websites cannot read it.

use crate::Request;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{fs, io::{self, Read, Write}, net::{Ipv4Addr, SocketAddr, TcpStream}, path::{Path, PathBuf},
    time::{Duration, Instant}};

const CONNECTION: &str = "browser.json";
const START: &str = "browser-start";
/// The service looks for a request every second. It does not take one while it is off.
const TAKEN: Duration = Duration::from_secs(6);
/// Starting the viewer takes a few seconds, and longer right after Windows has started.
const STARTED: Duration = Duration::from_secs(40);
const ANSWER: Duration = Duration::from_secs(10);
const MAX_ANSWER: u64 = 4096;

#[derive(Deserialize)]
struct Connection {
    port: u16,
    secret: String,
}

fn hexadecimal(text: &str, length: usize) -> bool {
    text.len() == length && text.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn folder() -> Option<PathBuf> {
    Some(PathBuf::from(std::env::var_os("LOCALAPPDATA")?).join("PACSman").join("Companion"))
}

fn connection(folder: &Path) -> Option<Connection> {
    serde_json::from_slice::<Connection>(&fs::read(folder.join(CONNECTION)).ok()?).ok()
        .filter(|connection| connection.port != 0 && hexadecimal(&connection.secret, 64))
}

/// Returns the address of a new tab, or `None` if a tab that is already open shows the study.
fn ask(connection: &Connection, request: &Request) -> io::Result<Option<String>> {
    let body = json!({ "accession": request.accession, "automatic": request.automatic, "newTab": request.new_tab }).to_string();
    let host = format!("127.0.0.1:{}", connection.port);
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, connection.port));
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(2))?;
    stream.set_read_timeout(Some(ANSWER))?;
    stream.set_write_timeout(Some(ANSWER))?;
    write!(stream, "POST /api/browser/open HTTP/1.1\r\nHost: {host}\r\nX-PACSman-Companion: {}\r\n\
        Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", connection.secret, body.len())?;
    let mut answer = String::new();
    stream.take(MAX_ANSWER).read_to_string(&mut answer)?;
    read_answer(&answer).map(|ticket| ticket.map(|ticket| format!("http://{host}/#{ticket}")))
        .ok_or_else(|| io::Error::other("Companion did not accept the study."))
}

/// The ticket, `Some(None)` if no new tab is needed, or `None` for any other answer.
fn read_answer(answer: &str) -> Option<Option<String>> {
    let (head, body) = answer.split_once("\r\n\r\n")?;
    if !head.starts_with("HTTP/1.1 200 ") {
        return None;
    }
    match serde_json::from_str::<Value>(body).ok()?.get("ticket")? {
        Value::Null => Some(None),
        Value::String(ticket) if hexadecimal(ticket, 32) => Some(Some(ticket.clone())),
        _ => None,
    }
}

pub fn open(request: &Request) -> Result<Option<String>, &'static str> {
    let folder = folder().filter(|folder| folder.is_dir()).ok_or("companion_off")?;
    if let Some(connection) = connection(&folder) && let Ok(tab) = ask(&connection, request) {
        return Ok(tab);
    }
    let start = folder.join(START);
    fs::write(&start, "").map_err(|_| "companion_off")?;
    let asked = Instant::now();
    while asked.elapsed() < STARTED {
        std::thread::sleep(Duration::from_millis(200));
        if start.exists() {
            if asked.elapsed() > TAKEN {
                let _ = fs::remove_file(&start);
                return Err("companion_off");
            }
        } else if let Some(connection) = connection(&folder) && let Ok(tab) = ask(&connection, request) {
            return Ok(tab);
        }
    }
    Err("companion_failed")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_only_expected_answers() {
        let ticket = "0123456789abcdef".repeat(2);
        let ok = |body: &str| read_answer(&format!("HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\n{body}"));
        assert_eq!(ok(&format!(r#"{{"ticket":"{ticket}"}}"#)), Some(Some(ticket)));
        assert_eq!(ok(r#"{"ticket":null}"#), Some(None));
        for body in ["", "{}", r#"{"ticket":1}"#, r#"{"ticket":"javascript:alert(1)"}"#, r#"{"ticket":"0123"}"#] {
            assert_eq!(ok(body), None, "{body}");
        }
        assert_eq!(read_answer("HTTP/1.1 403 Forbidden\r\n\r\n{\"ticket\":null}"), None);
        assert_eq!(read_answer("HTTP/1.1 200 OK"), None);
    }
}
