use flate2::read::GzDecoder;
use ring::{digest, signature};
use serde::{Deserialize, Serialize};
use std::{ffi::OsStr, fs, io::{self, Read, Write}, path::{Path, PathBuf}, process::Command, sync::atomic::{AtomicBool, Ordering}, time::{Duration, Instant}};
use windows::Win32::{
    Foundation::{CloseHandle, ERROR_INVALID_PARAMETER, WAIT_OBJECT_0},
    System::Threading::{OpenProcess, PROCESS_ACCESS_RIGHTS, WaitForSingleObject},
    UI::WindowsAndMessaging::{GetSystemMetrics, MessageBoxW, MB_ICONERROR, MB_OK, SM_SHUTTINGDOWN},
};
use windows::core::{PCWSTR, w};

const RELEASE: &str = "https://github.com/augustanahb/PACSman/releases/latest/download";
const PUBLIC_KEY: [u8; 32] = [
    0x85, 0x80, 0x33, 0x75, 0x86, 0x8f, 0x24, 0x7c, 0x7a, 0xf4, 0xad, 0x94, 0xe1, 0xa9, 0xbf, 0x99,
    0x73, 0xf8, 0xa2, 0x2e, 0x48, 0xfd, 0xda, 0x58, 0xa2, 0x59, 0xf4, 0xa0, 0xd1, 0x64, 0x24, 0x46,
];
const MAX_EXE: u64 = 512 * 1024 * 1024;

#[derive(Deserialize)]
struct Manifest {
    from: String,
    to: String,
    base_sha256: String,
    patch_sha256: String,
    exe_sha256: String,
    size: u64,
}

#[derive(Deserialize)]
struct InstallerManifest {
    version: String,
    sha256: String,
    size: u64,
}

fn version(value: &str) -> Option<(u32, u32, u32)> {
    let mut parts = value.split('.');
    let parsed = (parts.next()?.parse().ok()?, parts.next()?.parse().ok()?, parts.next()?.parse().ok()?);
    parts.next().is_none().then_some(parsed)
}

fn sha256(data: &[u8]) -> String {
    digest::digest(&digest::SHA256, data).as_ref().iter().map(|byte| format!("{byte:02x}")).collect()
}

fn read_word(reader: &mut impl Read) -> io::Result<u32> {
    let mut bytes = [0; 4];
    reader.read_exact(&mut bytes)?;
    Ok(u32::from_le_bytes(bytes))
}

fn apply(base: &[u8], patch: &[u8], size: u64, output: &mut impl Write) -> io::Result<()> {
    let mut reader = GzDecoder::new(patch);
    let mut remaining = size;
    while remaining > 0 {
        let offset = read_word(&mut reader)?;
        let length = read_word(&mut reader)?;
        if length == 0 || u64::from(length) > remaining {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "Invalid update block length"));
        }
        if offset == u32::MAX {
            if io::copy(&mut (&mut reader).take(length.into()), output)? != u64::from(length) {
                return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "Incomplete update data"));
            }
        } else {
            let start = offset as usize;
            let end = start.checked_add(length as usize).unwrap_or(usize::MAX);
            let block = base.get(start..end).ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "Invalid update block offset"))?;
            output.write_all(block)?;
        }
        remaining -= u64::from(length);
    }
    if reader.read(&mut [0])? != 0 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "Unexpected trailing update data"));
    }
    Ok(())
}

fn client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder().connect_timeout(Duration::from_secs(30))
        .timeout(Duration::from_secs(180)).build().map_err(to_message)
}

fn request(client: &reqwest::blocking::Client, name: &str, limit: u64) -> Result<reqwest::blocking::Response, String> {
    // The installer and patches are large, so slow links get longer than the small manifests.
    let time = if limit > 1024 * 1024 { 45 * 60 } else { 60 };
    let response = client.get(format!("{RELEASE}/{name}")).timeout(Duration::from_secs(time))
        .send().map_err(to_message)?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Err("No matching update is available. Check the release page for the full download.".into());
    }
    response.error_for_status().map_err(to_message)
}

fn download(client: &reqwest::blocking::Client, name: &str, limit: u64) -> Result<Vec<u8>, String> {
    let mut data = Vec::new();
    request(client, name, limit)?.take(limit + 1).read_to_end(&mut data).map_err(to_message)?;
    if data.len() as u64 > limit {
        return Err("The update download exceeded its size limit.".into());
    }
    Ok(data)
}

fn signed_files(client: &reqwest::blocking::Client, prefix: &str) -> Result<(Vec<u8>, Vec<u8>), String> {
    Ok((download(client, &format!("{prefix}.json"), 8192)?, download(client, &format!("{prefix}.sig"), 64)?))
}

fn verified<T: serde::de::DeserializeOwned>(manifest: &[u8], signature: &[u8], key: &[u8]) -> Result<T, String> {
    signature::UnparsedPublicKey::new(&signature::ED25519, key).verify(manifest, signature)
        .map_err(|_| "The update signature could not be verified.".to_owned())?;
    serde_json::from_slice(manifest).map_err(to_message)
}

fn signed_manifest<T: serde::de::DeserializeOwned>(client: &reqwest::blocking::Client, prefix: &str) -> Result<T, String> {
    let (manifest, signature) = signed_files(client, prefix)?;
    verified(&manifest, &signature, &PUBLIC_KEY)
}

fn stage_portable(folder: &Path) -> Result<PathBuf, String> {
    let client = client()?;
    let from = env!("CARGO_PKG_VERSION");
    let prefix = format!("PACSman-from-{from}");
    let manifest: Manifest = signed_manifest(&client, &prefix)?;
    if manifest.from != from || version(&manifest.to).is_none() || version(&manifest.to) <= version(from)
        || manifest.size == 0 || manifest.size > MAX_EXE {
        return Err("The update does not match this portable build.".into());
    }
    let output = folder.join(format!("PACSman-{}-Windows-x64-Portable.exe", manifest.to));
    // Reuse a verified download that was not applied before PACSman closed.
    if file_sha256(&output).is_ok_and(|hash| hash == manifest.exe_sha256) {
        return Ok(output);
    }
    let base = fs::read(std::env::current_exe().map_err(to_message)?).map_err(to_message)?;
    if sha256(&base) != manifest.base_sha256 {
        return Err("This EXE does not match the incremental update. Download the full portable EXE.".into());
    }
    let patch = download(&client, &format!("{prefix}.patch.gz"), MAX_EXE)?;
    if sha256(&patch) != manifest.patch_sha256 {
        return Err("The downloaded update did not pass verification.".into());
    }
    fs::create_dir_all(folder).map_err(to_message)?;
    let mut staged = tempfile::NamedTempFile::new_in(folder).map_err(to_message)?;
    apply(&base, &patch, manifest.size, staged.as_file_mut()).map_err(to_message)?;
    staged.as_file_mut().sync_all().map_err(to_message)?;
    drop((base, patch));
    if file_sha256(staged.path()).map_err(to_message)? != manifest.exe_sha256 {
        return Err("The updated EXE did not pass verification.".into());
    }
    staged.persist(&output).map_err(to_message)?;
    Ok(output)
}

fn file_sha256(path: &Path) -> io::Result<String> {
    let mut file = fs::File::open(path)?;
    let mut context = digest::Context::new(&digest::SHA256);
    let mut buffer = vec![0; 1 << 16];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            return Ok(context.finish().as_ref().iter().map(|byte| format!("{byte:02x}")).collect());
        }
        context.update(&buffer[..read]);
    }
}

/// Remove installers and portable builds that have already been applied.
pub fn remove_old_downloads(folder: &Path) {
    let Ok(entries) = fs::read_dir(folder) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str().and_then(|name| name.strip_prefix("PACSman-")) else { continue };
        let downloaded = ["-Setup.exe", "-Setup.json", "-Setup.sig", "-Windows-x64-Portable.exe"].iter()
            .find_map(|ending| name.strip_suffix(ending));
        if downloaded.and_then(version).is_some_and(|old| Some(old) <= version(env!("CARGO_PKG_VERSION"))) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

pub fn installed(exe: &Path) -> bool {
    exe.with_file_name("uninstall.exe").is_file()
}

pub fn available_version() -> Result<Option<String>, String> {
    let current = env!("CARGO_PKG_VERSION");
    let client = client()?;
    let target = if installed(&std::env::current_exe().map_err(to_message)?) {
        let manifest: InstallerManifest = signed_manifest(&client, "PACSman-Windows-x64-Setup")?;
        manifest.version
    } else {
        let manifest: Manifest = signed_manifest(&client, &format!("PACSman-from-{current}"))?;
        if manifest.from != current {
            return Err("The update does not match this portable build.".into());
        }
        manifest.to
    };
    Ok((version(&target) > version(current)).then_some(target))
}

fn stage_installer(folder: &Path) -> Result<PathBuf, String> {
    let client = client()?;
    let prefix = "PACSman-Windows-x64-Setup";
    let (signed, signature) = signed_files(&client, prefix)?;
    let manifest: InstallerManifest = verified(&signed, &signature, &PUBLIC_KEY)?;
    if version(&manifest.version).is_none() || manifest.size == 0 || manifest.size > MAX_EXE {
        return Err("The installer update metadata is invalid.".into());
    }
    if version(&manifest.version) <= version(env!("CARGO_PKG_VERSION")) {
        return Err("PACSman is already up to date.".into());
    }
    let path = folder.join(format!("PACSman-{}-Setup.exe", manifest.version));
    fs::create_dir_all(folder).map_err(to_message)?;
    // Kept beside the installer, so that it can be checked again without a connection when PACSman next starts.
    fs::write(path.with_extension("json"), &signed).map_err(to_message)?;
    fs::write(path.with_extension("sig"), &signature).map_err(to_message)?;
    if file_sha256(&path).is_ok_and(|hash| hash == manifest.sha256) {
        return Ok(path);
    }
    // Straight to disk, because this happens while someone may be reading a large study.
    let mut temporary = tempfile::NamedTempFile::new_in(folder).map_err(to_message)?;
    let mut installer = request(&client, &format!("{prefix}.exe"), manifest.size)?.take(manifest.size + 1);
    let size = io::copy(&mut installer, temporary.as_file_mut()).map_err(to_message)?;
    temporary.as_file().sync_all().map_err(to_message)?;
    if size != manifest.size || file_sha256(temporary.path()).map_err(to_message)? != manifest.sha256 {
        return Err("The downloaded installer did not pass verification.".into());
    }
    temporary.persist(&path).map_err(to_message)?;
    Ok(path)
}

/// The version that PACSman last tried to install by itself.
const ATTEMPT: &str = "attempted-version";

/// Finds a complete installer from an earlier session that is newer than `current` and was not tried before.
fn waiting_installer(folder: &Path, current: &str, key: &[u8]) -> Option<(PathBuf, String)> {
    let newest = fs::read_dir(folder).ok()?.flatten().filter_map(|entry| {
        let name = entry.file_name().into_string().ok()?;
        let found = name.strip_prefix("PACSman-")?.strip_suffix("-Setup.exe")?.to_owned();
        (version(&found)? > version(current)?).then_some((entry.path(), found))
    }).max_by_key(|(_, found)| version(found))?;
    let (path, found) = &newest;
    if fs::read_to_string(folder.join(ATTEMPT)).is_ok_and(|tried| tried == *found) {
        return None;
    }
    let read = |extension| fs::read(path.with_extension(extension)).ok();
    let manifest: InstallerManifest = verified(&read("json")?, &read("sig")?, key).ok()?;
    (manifest.version == *found && file_sha256(path).ok()? == manifest.sha256).then_some(newest)
}

/// Set once a relaunch has started the helper, so that closing does not start a second one.
static HELPER_STARTED: AtomicBool = AtomicBool::new(false);

/// Installs an update that was downloaded earlier, out of sight, once this process has closed.
/// Each version is tried once. If that fails, PACSman stays as it was and offers Relaunch.
pub fn install_after_close(folder: &Path) {
    // Windows would stop the installer halfway. The update then waits until PACSman closes the next time.
    if HELPER_STARTED.load(Ordering::SeqCst) || unsafe { GetSystemMetrics(SM_SHUTTINGDOWN) } != 0
        || !std::env::current_exe().is_ok_and(|exe| installed(&exe)) {
        return;
    }
    if let Some((installer, _)) = waiting_installer(folder, env!("CARGO_PKG_VERSION"), &PUBLIC_KEY) {
        let _ = start_helper(folder, &installer, AFTER_CLOSE);
    }
}

/// Held by the helper while it replaces PACSman.
const LOCK: &str = "installing";
/// What to open once the helper is done, one start per line.
const REOPEN: &str = "reopen-after-update";

#[derive(Serialize, Deserialize)]
struct Start {
    arguments: Vec<String>,
    folder: PathBuf,
}

fn lock(folder: &Path) -> Option<fs::File> {
    let file = fs::OpenOptions::new().create(true).truncate(false).write(true).open(folder.join(LOCK)).ok()?;
    file.try_lock().is_ok().then_some(file)
}

fn installing(folder: &Path) -> bool {
    fs::OpenOptions::new().write(true).open(folder.join(LOCK))
        .is_ok_and(|file| matches!(file.try_lock(), Err(fs::TryLockError::WouldBlock)))
}

fn leave_start(folder: &Path, start: &Start) -> io::Result<()> {
    let mut line = serde_json::to_string(start)?;
    line.push('\n');
    fs::OpenOptions::new().create(true).append(true).open(folder.join(REOPEN))?.write_all(line.as_bytes())
}

fn take_starts(folder: &Path) -> Vec<Start> {
    let path = folder.join(REOPEN);
    let text = fs::read_to_string(&path).unwrap_or_default();
    let _ = fs::remove_file(path);
    text.lines().filter_map(|line| serde_json::from_str(line).ok()).collect()
}

/// Leaves this start to the helper if it is replacing PACSman right now. PACSman must then close,
/// because the installer cannot replace a running EXE.
pub fn open_after_install() -> bool {
    let Some(folder) = std::env::var_os("LOCALAPPDATA").map(|data| PathBuf::from(data).join("PACSman").join("Updates")) else { return false };
    if !std::env::current_exe().is_ok_and(|exe| installed(&exe)) || !installing(&folder) {
        return false;
    }
    let start = Start {
        arguments: std::env::args_os().skip(1).map(|argument| argument.to_string_lossy().into_owned()).collect(),
        folder: std::env::current_dir().unwrap_or_default(),
    };
    if leave_start(&folder, &start).is_err() {
        return false;
    }
    if installing(&folder) {
        return true;
    }
    // The helper finished in the meantime and may not have seen this start.
    let _ = fs::remove_file(folder.join(REOPEN));
    false
}

/// Download and verify the update without applying it.
pub fn stage(folder: &Path) -> Result<PathBuf, String> {
    if installed(&std::env::current_exe().map_err(to_message)?) { stage_installer(folder) } else { stage_portable(folder) }
}

/// Start the helper that applies a staged update once this process exits, and then opens PACSman again.
pub fn schedule_restart(folder: &Path, update: &Path) -> Result<(), String> {
    start_helper(folder, update, "--relaunch")?;
    HELPER_STARTED.store(true, Ordering::SeqCst);
    Ok(())
}

/// The helper then stays silent and opens PACSman only if someone tried to open it in the meantime.
const AFTER_CLOSE: &str = "--after-close";

fn start_helper(folder: &Path, update: &Path, mode: &str) -> Result<(), String> {
    let original = std::env::current_exe().map_err(to_message)?;
    if !update.is_file() {
        return Err("The downloaded update is missing. Update again.".into());
    }
    // Probe the target directory before closing the viewer.
    if !installed(&original) {
        tempfile::NamedTempFile::new_in(original.parent().ok_or("The portable EXE folder is unavailable.")?)
            .map_err(|error| format!("Cannot replace the portable EXE in this folder. {error}"))?;
    }
    // A copy of the running application serves as the helper for both update types.
    let helper = folder.join("PACSman-update-helper.exe");
    let staged = tempfile::NamedTempFile::new_in(folder).map_err(to_message)?;
    fs::copy(&original, staged.path()).map_err(to_message)?;
    staged.persist(&helper).map_err(to_message)?;
    Command::new(helper).arg("--pacsman-apply-update").arg(std::process::id().to_string())
        .arg(&original).arg(update).arg(mode).spawn().map_err(to_message)?;
    Ok(())
}

fn wait_for_exit(pid: u32) -> Result<(), String> {
    // SYNCHRONIZE is the only permission needed to wait on the process.
    let handle = match unsafe { OpenProcess(PROCESS_ACCESS_RIGHTS(0x0010_0000), false, pid) } {
        Ok(handle) => handle,
        Err(error) if error.code() == windows::core::HRESULT::from_win32(ERROR_INVALID_PARAMETER.0) => return Ok(()),
        Err(error) => return Err(to_message(error)),
    };
    let result = unsafe { WaitForSingleObject(handle, 60_000) };
    let _ = unsafe { CloseHandle(handle) };
    if result != WAIT_OBJECT_0 {
        return Err("PACSman did not close in time. Open Updates and try again.".into());
    }
    Ok(())
}

fn replace_portable(original: &Path, update: &Path) -> io::Result<()> {
    let directory = original.parent().ok_or_else(|| io::Error::other("The portable EXE folder is unavailable."))?;
    let backup = tempfile::NamedTempFile::new_in(directory)?;
    fs::copy(original, backup.path())?;
    let next = tempfile::NamedTempFile::new_in(directory)?;
    fs::copy(update, next.path())?;
    next.persist(original).map_err(|error| error.error)?;
    if let Err(error) = Command::new(original).spawn() {
        backup.persist(original).map_err(|restore| restore.error)?;
        return Err(error);
    }
    Ok(())
}

const RUN_ONCE: &str = r"Software\Microsoft\Windows\CurrentVersion\RunOnce";
const RUN_ONCE_NAME: &str = "PACSmanUpdate";
/// The installation to finish after a restart of Windows. Its command in the registry must stay short.
const UNFINISHED: &str = "unfinished-update";

/// Runs the installer without a window. If Windows shuts down meanwhile, it runs again at the next sign-in.
fn install(folder: &Path, original: &Path, update: &Path) -> io::Result<()> {
    let unfinished = folder.join(UNFINISHED);
    if let (Ok(helper), Ok(key)) = (std::env::current_exe(), windows_registry::CURRENT_USER.create(RUN_ONCE))
        && fs::write(&unfinished, serde_json::to_vec(&(original, update))?).is_ok() {
        let _ = key.set_string(RUN_ONCE_NAME, format!("\"{}\" --pacsman-finish-update", helper.display()));
    }
    let result = run_installer(update);
    if let Ok(key) = windows_registry::CURRENT_USER.create(RUN_ONCE) {
        let _ = key.remove_value(RUN_ONCE_NAME);
    }
    let _ = fs::remove_file(unfinished);
    result
}

fn run_installer(update: &Path) -> io::Result<()> {
    let mut installer = Command::new(update).args(["/S", "/UPDATE"]).spawn()?;
    let started = Instant::now();
    // PACSman does not open during the installation, so a stuck installer must not hold it forever.
    while started.elapsed() < Duration::from_secs(300) {
        if let Some(status) = installer.try_wait()? {
            return if status.success() { Ok(()) } else { Err(io::Error::other(format!("Installer exited with {status}."))) };
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Err(io::Error::other("The installer did not finish."))
}

fn open(original: &Path, starts: &[Start]) {
    for start in starts {
        let mut command = Command::new(original);
        command.args(&start.arguments);
        if start.folder.is_dir() {
            command.current_dir(&start.folder);
        }
        let _ = command.spawn();
    }
}

/// Whether the installer may replace the EXE. Windows refuses to write to a running one, which the installer would end.
fn replaceable(original: &Path) -> bool {
    !original.exists() || fs::OpenOptions::new().write(true).open(original).is_ok()
}

/// Installs an update after PACSman was closed. Nobody is waiting for it, so it never shows a window.
fn install_quietly(pid: u32, original: &Path, update: &Path) {
    let Some(folder) = update.parent() else { return };
    let Some(held) = lock(folder) else { return };
    let _ = fs::remove_file(folder.join(REOPEN));
    // It may have been opened again at once.
    if wait_for_exit(pid).is_ok() && replaceable(original) {
        let tried = update.file_name().and_then(OsStr::to_str)
            .and_then(|name| name.strip_prefix("PACSman-")?.strip_suffix("-Setup.exe"));
        if tried.is_some_and(|tried| fs::write(folder.join(ATTEMPT), tried).is_ok()) {
            let _ = install(folder, original, update);
        }
    }
    drop(held);
    open(original, &take_starts(folder));
}

/// Finishes an installation that a restart of Windows interrupted.
fn finish_update() {
    let Ok(helper) = std::env::current_exe() else { return };
    let Some(folder) = helper.parent() else { return };
    let Some((original, update)) = fs::read(folder.join(UNFINISHED)).ok()
        .and_then(|data| serde_json::from_slice::<(PathBuf, PathBuf)>(&data).ok()) else { return };
    let Some(held) = lock(folder) else { return };
    if update.is_file() && replaceable(&original) {
        let _ = install(folder, &original, &update);
    }
    drop(held);
    open(&original, &take_starts(folder));
}

pub fn run_helper() -> bool {
    let mut arguments = std::env::args_os().skip(1);
    let task = arguments.next();
    if task.as_deref() == Some(OsStr::new("--pacsman-finish-update")) {
        finish_update();
        return true;
    }
    if task.as_deref() != Some(OsStr::new("--pacsman-apply-update")) {
        return false;
    }
    let Some(pid) = arguments.next().and_then(|arg| arg.to_str()?.parse::<u32>().ok()) else { return true };
    let Some(original) = arguments.next().map(PathBuf::from) else { return true };
    let Some(update) = arguments.next().map(PathBuf::from) else { return true };
    if arguments.next().as_deref() == Some(OsStr::new(AFTER_CLOSE)) {
        install_quietly(pid, &original, &update);
        return true;
    }
    let result = wait_for_exit(pid).and_then(|()| {
        let result = if installed(&original) {
            Command::new(update).args(["/S", "/UPDATE", "/R"]).status().and_then(|status| {
                if status.success() { Ok(()) } else { Err(io::Error::other(format!("Installer exited with {status}."))) }
            })
        } else {
            replace_portable(&original, &update)
        };
        if result.is_err() {
            let _ = Command::new(&original).spawn();
        }
        result.map_err(to_message)
    });
    if let Err(error) = result {
        let text: Vec<u16> = format!("PACSman could not apply the update. {error}").encode_utf16().chain(Some(0)).collect();
        unsafe { MessageBoxW(None, PCWSTR(text.as_ptr()), w!("PACSman Update"), MB_OK | MB_ICONERROR) };
    }
    true
}

fn to_message(error: impl std::fmt::Display) -> String { error.to_string() }

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::KeyPair;

    #[test]
    fn installs_a_complete_newer_download_once() {
        let folder = tempfile::tempdir().unwrap();
        let folder = folder.path();
        let key = signature::Ed25519KeyPair::from_seed_unchecked(&[7; 32]).unwrap();
        let public = key.public_key().as_ref();
        let add = |found: &str, content: &[u8], signed: &[u8]| {
            let path = folder.join(format!("PACSman-{found}-Setup.exe"));
            let manifest = format!(r#"{{"version":"{found}","sha256":"{}","size":{}}}"#, sha256(signed), signed.len());
            fs::write(&path, content).unwrap();
            fs::write(path.with_extension("json"), &manifest).unwrap();
            fs::write(path.with_extension("sig"), key.sign(manifest.as_bytes())).unwrap();
            path
        };
        let waiting = |key: &[u8]| waiting_installer(folder, "0.2.9", key);
        assert_eq!(waiting(public), None);
        add("0.2.8", b"old", b"old");
        add("0.2.9", b"same", b"same");
        assert_eq!(waiting(public), None);
        let path = add("0.2.10", b"new", b"new");
        assert_eq!(waiting(public), Some((path, "0.2.10".into())));
        assert_eq!(waiting(&PUBLIC_KEY), None);
        fs::write(folder.join(ATTEMPT), "0.2.10").unwrap();
        assert_eq!(waiting(public), None);
        // A newer version gets its own try, but not with a damaged file.
        add("0.2.11", b"cut o", b"cut off");
        assert_eq!(waiting(public), None);
        let path = add("0.2.11", b"cut off", b"cut off");
        assert_eq!(waiting(public), Some((path, "0.2.11".into())));
    }

    #[test]
    fn keeps_starts_during_an_installation() {
        let folder = tempfile::tempdir().unwrap();
        let folder = folder.path();
        assert!(!installing(folder));
        let held = lock(folder).unwrap();
        assert!(installing(folder) && lock(folder).is_none());
        for argument in ["pacsman-ris:one", "two words.dcm"] {
            leave_start(folder, &Start { arguments: vec![argument.into()], folder: folder.into() }).unwrap();
        }
        drop(held);
        assert!(!installing(folder));
        let arguments: Vec<_> = take_starts(folder).into_iter().flat_map(|start| start.arguments).collect();
        assert_eq!(arguments, ["pacsman-ris:one", "two words.dcm"]);
        assert!(take_starts(folder).is_empty());
    }
}
