//! Native messaging host. Brave starts it for one message from the RIS extension, and it starts
//! PACSman with a `pacsman-ris://open/<accession>` link. The installer also runs it to register it.
//! It must never log or print an accession number.

#[path = "../accession.rs"]
mod accession;
mod browser;
mod registration;

use registration::Registration;
use serde::Deserialize;
use serde_json::json;
use std::{io::{self, Read, Write}, path::Path, process::{Command, ExitCode, Stdio}};

/// A valid request needs under 500 bytes, even with every character escaped.
const MAX_MESSAGE: u32 = 1024;
const PACSMAN: &str = if cfg!(windows) { "pacsman-rust.exe" } else { "pacsman-rust" };

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    action: String,
    accession: String,
    /// The report was opened in the RIS, without a click on View Image.
    #[serde(default)]
    automatic: bool,
    /// For `openInBrowser`: the browser has no tab with PACSman.
    #[serde(default, rename = "newTab")]
    new_tab: bool,
}

/// Reads one message: its length as 32 bits in native byte order, then that many bytes of JSON.
fn read_request(input: &mut impl Read) -> Option<Request> {
    let mut length = [0; 4];
    input.read_exact(&mut length).ok()?;
    let length = u32::from_ne_bytes(length);
    if length == 0 || length > MAX_MESSAGE {
        return None;
    }
    let mut message = vec![0; length as usize];
    input.read_exact(&mut message).ok()?;
    // Serde would also accept the fields as an array.
    if message.trim_ascii_start().first() != Some(&b'{') {
        return None;
    }
    let request: Request = serde_json::from_slice(&message).ok()?;
    (["openStudy", "openInBrowser"].contains(&request.action.as_str()) && accession::is_valid(&request.accession)).then_some(request)
}

/// A result can hold the address of a tab that the browser should open.
fn write_response(output: &mut impl Write, result: &Result<Option<String>, &str>) -> io::Result<()> {
    let response = match result {
        Ok(None) => json!({ "ok": true }),
        Ok(Some(url)) => json!({ "ok": true, "url": url }),
        Err(error) => json!({ "ok": false, "error": error }),
    }.to_string();
    output.write_all(&(response.len() as u32).to_ne_bytes())?;
    output.write_all(response.as_bytes())?;
    output.flush()
}

fn open_study(folder: &Path, request: &Request) -> io::Result<()> {
    #[cfg(windows)]
    keep_pipes_private();
    let pacsman = Command::new(folder.join(PACSMAN))
        .args(request.automatic.then_some("--automatic")).arg(format!("pacsman-ris://open/{}", request.accession))
        .current_dir(folder).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn()?;
    // Brave was in front when the user clicked. Pass that on so PACSman can come to the front.
    #[cfg(windows)]
    let _ = unsafe { windows::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow(pacsman.id()) };
    drop(pacsman);
    Ok(())
}

/// Brave's pipes are inheritable. PACSman would hold them open for as long as it runs.
#[cfg(windows)]
fn keep_pipes_private() {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::{HANDLE, HANDLE_FLAGS, HANDLE_FLAG_INHERIT, SetHandleInformation};
    for handle in [io::stdin().as_raw_handle(), io::stdout().as_raw_handle(), io::stderr().as_raw_handle()] {
        let _ = unsafe { SetHandleInformation(HANDLE(handle), HANDLE_FLAG_INHERIT.0, HANDLE_FLAGS(0)) };
    }
}

fn serve(registration: &Registration, caller: Option<&str>) -> ExitCode {
    // Brave checks the caller too. This also covers a start by anything else.
    let result = if caller.is_some_and(|caller| registration.allows(caller)) {
        read_request(&mut io::stdin().lock()).ok_or("invalid_request")
            .and_then(|request| match request.action.as_str() {
                "openInBrowser" => browser::open(&request),
                _ => open_study(&registration.folder, &request).map(|()| None).map_err(|_| "launch_failed"),
            })
    } else {
        Err("forbidden")
    };
    let sent = write_response(&mut io::stdout().lock(), &result);
    if result.is_ok() && sent.is_ok() { ExitCode::SUCCESS } else { ExitCode::FAILURE }
}

fn main() -> ExitCode {
    let arguments: Vec<String> = std::env::args_os().skip(1)
        .map(|argument| argument.to_string_lossy().into_owned()).collect();
    let arguments: Vec<&str> = arguments.iter().map(String::as_str).collect();
    let Some(registration) = Registration::beside_this_program() else { return ExitCode::FAILURE };
    let result = match arguments[..] {
        ["register"] => registration.restore(),
        ["register", extension] => registration.register(extension),
        ["unregister"] => registration.unregister(false),
        ["unregister", "--forget"] => registration.unregister(true),
        _ => return serve(&registration, arguments.first().copied()),
    };
    match result {
        Ok(message) => {
            println!("{message}");
            ExitCode::SUCCESS
        }
        Err(message) => {
            println!("{message}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(message: &[u8]) -> Option<String> {
        let mut input = (message.len() as u32).to_ne_bytes().to_vec();
        input.extend(message);
        read_request(&mut input.as_slice()).map(|request| request.accession)
    }

    #[test]
    fn reads_one_study() {
        assert_eq!(read(br#"{"action":"openStudy","accession":"TEST123"}"#).as_deref(), Some("TEST123"));
        assert_eq!(read(br#" { "accession": "a.b_c-9", "action": "openStudy" } "#).as_deref(), Some("a.b_c-9"));
        let longest = format!(r#"{{"action":"openStudy","accession":"{}"}}"#, "\\u0041".repeat(64));
        assert_eq!(read(longest.as_bytes()), Some("A".repeat(64)));
        assert_eq!(read(br#"{"action":"openInBrowser","accession":"A","automatic":true,"newTab":true}"#).as_deref(), Some("A"));
        for (automatic, expected) in [("", false), (r#","automatic":false"#, false), (r#","automatic":true"#, true)] {
            let message = format!(r#"{{"action":"openStudy","accession":"A"{automatic}}}"#);
            let input = [&(message.len() as u32).to_ne_bytes(), message.as_bytes()].concat();
            assert_eq!(read_request(&mut input.as_slice()).unwrap().automatic, expected);
        }
    }

    #[test]
    fn rejects_other_messages() {
        let too_long = format!(r#"{{"action":"openStudy","accession":"{}"}}"#, "A".repeat(65));
        for message in [
            too_long.as_str(), "", "{", "null", "\"TEST123\"", r#"["openStudy","TEST123"]"#,
            r#"{"action":"openStudy"}"#, r#"{"accession":"TEST123"}"#,
            r#"{"action":"other","accession":"TEST123"}"#, r#"{"action":"openStudy","accession":123}"#,
            r#"{"action":"openStudy","accession":""}"#, r#"{"action":"openStudy","accession":".TEST"}"#,
            r#"{"action":"openStudy","accession":"A/B"}"#, r#"{"action":"openStudy","accession":"A?b"}"#,
            r#"{"action":"openStudy","accession":"A\" --flag"}"#, r#"{"action":"openStudy","accession":"A\n"}"#,
            r#"{"action":"openStudy","accession":"A","extra":1}"#,
            r#"{"action":"openStudy","accession":"A","automatic":1}"#,
            r#"{"action":"openStudy","accession":"A","accession":"B"}"#,
            r#"{"action":"openStudy","accession":"A"}{"action":"openStudy","accession":"B"}"#,
        ] {
            assert_eq!(read(message.as_bytes()), None, "{message}");
        }
        assert_eq!(read(b"{\"action\":\"openStudy\",\"accession\":\"\xff\"}"), None);
    }

    #[test]
    fn checks_the_length_first() {
        let request = br#"{"action":"openStudy","accession":"TEST123"}"#;
        let padded = [request.as_slice(), &vec![b' '; MAX_MESSAGE as usize + 1 - request.len()]].concat();
        assert_eq!(read(&padded[..MAX_MESSAGE as usize]).as_deref(), Some("TEST123"));
        assert_eq!(read(&padded), None);
        for input in [&[][..], &[1, 0], &u32::MAX.to_ne_bytes(), &[50, 0, 0, 0, b'{']] {
            assert!(read_request(&mut &input[..]).is_none());
        }
    }

    #[test]
    fn writes_framed_responses() {
        for (result, expected) in [(Ok(None), r#"{"ok":true}"#),
            (Ok(Some("http://127.0.0.1/".into())), r#"{"ok":true,"url":"http://127.0.0.1/"}"#), (Err("forbidden"), r#"{"error":"forbidden","ok":false}"#)] {
            let mut output = Vec::new();
            write_response(&mut output, &result).unwrap();
            assert_eq!(output[..4], (expected.len() as u32).to_ne_bytes());
            assert_eq!(&output[4..], expected.as_bytes());
        }
    }
}
