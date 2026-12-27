use serde_json::{Value, json};
use std::{fs, path::PathBuf};

pub const HOST_NAME: &str = "io.github.augustanahb.pacsman";
const HOST: &str = if cfg!(windows) { "pacsman-native-host.exe" } else { "pacsman-native-host" };

/// The RIS extension. The public `key` in its manifest gives it this ID in every folder.
#[cfg(any(windows, test))]
const RIS_EXTENSION: &str = "eomcogdfmoaikgjeppegalifcdaipcdc";

/// Brave keeps Chromium's lookup, which reads Chrome's key.
#[cfg(windows)]
const HOSTS_KEY: &str = r"Software\Google\Chrome\NativeMessagingHosts";
/// Remembers an extension ID that replaces `RIS_EXTENSION`, so an upgrade or a new installation keeps it.
#[cfg(windows)]
const OTHER_EXTENSION_KEY: &str = r"Software\PACSman\OtherBraveExtension";
/// PACSman 0.2.69 to 0.2.72 saved the ID here. The RIS extension has a fixed ID since then.
#[cfg(windows)]
const OLD_EXTENSION_KEY: &str = r"Software\PACSman\BraveExtension";

/// The manifest beside this program names the one extension that may use it.
pub struct Registration {
    pub folder: PathBuf,
}

fn valid_extension(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|byte| (b'a'..=b'p').contains(&byte))
}

impl Registration {
    pub fn beside_this_program() -> Option<Self> {
        Some(Self { folder: std::env::current_exe().ok()?.parent()?.to_path_buf() })
    }

    fn manifest(&self) -> PathBuf {
        self.folder.join(format!("{HOST_NAME}.json"))
    }

    pub fn allows(&self, caller: &str) -> bool {
        let Ok(manifest) = fs::read(self.manifest()) else { return false };
        let Ok(manifest) = serde_json::from_slice::<Value>(&manifest) else { return false };
        let Some([Value::String(allowed)]) = manifest["allowed_origins"].as_array().map(Vec::as_slice) else {
            return false;
        };
        caller == allowed && caller.strip_prefix("chrome-extension://")
            .and_then(|caller| caller.strip_suffix('/')).is_some_and(valid_extension)
    }

    fn write_manifest(&self, extension: &str) -> Result<(), String> {
        let manifest = json!({
            "name": HOST_NAME,
            "description": "Opens studies from the RIS in PACSman",
            // Windows resolves this from the folder that holds the manifest.
            "path": HOST,
            "type": "stdio",
            "allowed_origins": [format!("chrome-extension://{extension}/")],
        });
        fs::write(self.manifest(), format!("{manifest:#}\n"))
            .map_err(|error| format!("Could not write the Brave registration: {error}"))
    }
}

#[cfg(windows)]
fn forget(key: &str) -> Result<(), String> {
    use windows_registry::CURRENT_USER;
    if CURRENT_USER.open(key).is_err() {
        return Ok(());
    }
    CURRENT_USER.remove_tree(key).map_err(|error| format!("Could not remove the Brave registration: {error}"))
}

#[cfg(windows)]
impl Registration {
    pub fn register(&self, extension: &str) -> Result<&'static str, String> {
        use windows_registry::CURRENT_USER;
        if !valid_extension(extension) {
            return Err("The Brave extension ID must be the 32 letters shown on the brave://extensions page.".into());
        }
        self.write_manifest(extension)?;
        let write = |key: &str, value: &str| CURRENT_USER.create(key)
            .and_then(|key| key.set_string("", value))
            .map_err(|error| format!("Could not register with Brave: {error}"));
        write(&format!(r"{HOSTS_KEY}\{HOST_NAME}"), &self.manifest().to_string_lossy())?;
        if extension == RIS_EXTENSION {
            forget(OTHER_EXTENSION_KEY)?;
        } else {
            write(OTHER_EXTENSION_KEY, extension)?;
        }
        forget(OLD_EXTENSION_KEY)?;
        Ok("PACSman is registered for the Brave extension.")
    }

    /// Registers the RIS extension, or the one that was chosen instead.
    pub fn restore(&self) -> Result<&'static str, String> {
        let other = windows_registry::CURRENT_USER.open(OTHER_EXTENSION_KEY).and_then(|key| key.get_string(""));
        self.register(other.as_deref().unwrap_or(RIS_EXTENSION))
    }

    pub fn unregister(&self, forget_extension: bool) -> Result<&'static str, String> {
        use windows_registry::CURRENT_USER;
        let key = format!(r"{HOSTS_KEY}\{HOST_NAME}");
        let registered = CURRENT_USER.open(&key).and_then(|key| key.get_string(""));
        // Another PACSman folder may have registered since. Leave that registration alone.
        if registered.is_ok_and(|path| path.eq_ignore_ascii_case(&self.manifest().to_string_lossy())) {
            forget(&key)?;
        }
        if forget_extension {
            forget(OTHER_EXTENSION_KEY)?;
            forget(OLD_EXTENSION_KEY)?;
        }
        match fs::remove_file(self.manifest()) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound =>
                Err(format!("Could not remove the Brave registration: {error}")),
            _ => Ok("PACSman is no longer registered with Brave."),
        }
    }
}

#[cfg(not(windows))]
impl Registration {
    pub fn register(&self, _: &str) -> Result<&'static str, String> {
        Err("Registration with Brave is available on Windows.".into())
    }

    pub fn restore(&self) -> Result<&'static str, String> {
        self.register("")
    }

    pub fn unregister(&self, _: bool) -> Result<&'static str, String> {
        self.register("")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXTENSION: &str = "abcdefghijklmnopabcdefghijklmnop";

    #[test]
    fn allows_only_the_registered_extension() {
        let folder = tempfile::tempdir().unwrap();
        let registration = Registration { folder: folder.path().to_path_buf() };
        let caller = format!("chrome-extension://{EXTENSION}/");
        assert!(!registration.allows(&caller));
        registration.write_manifest(EXTENSION).unwrap();
        assert!(registration.allows(&caller));
        for other in [
            "", "chrome-extension://", EXTENSION, caller.trim_end_matches('/'), &format!("{caller}x"),
            "chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba/", "https://example.com/",
        ] {
            assert!(!registration.allows(other), "{other}");
        }
    }

    #[test]
    fn ignores_an_edited_manifest_with_other_origins() {
        let folder = tempfile::tempdir().unwrap();
        let registration = Registration { folder: folder.path().to_path_buf() };
        let caller = format!("chrome-extension://{EXTENSION}/");
        for origins in [json!([]), json!(["*"]), json!(["chrome-extension://*/"]), json!([caller, "*"]), json!(caller)] {
            fs::write(registration.manifest(), json!({ "allowed_origins": origins }).to_string()).unwrap();
            assert!(!registration.allows("chrome-extension://*/"));
            assert!(!registration.allows("*"));
            assert!(!registration.allows(&caller));
        }
    }

    #[test]
    fn checks_extension_ids() {
        assert!(valid_extension(EXTENSION));
        assert!(valid_extension(RIS_EXTENSION));
        for id in ["", "abc", "*", &EXTENSION.to_uppercase(), "abcdefghijklmnopabcdefghijklmnoq", &format!("{EXTENSION}a")] {
            assert!(!valid_extension(id), "{id}");
        }
    }
}
