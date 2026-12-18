use flate2::read::GzDecoder;
use ring::{digest, signature};
use serde::Deserialize;
use std::{fs, io::{self, Read, Write}, path::{Path, PathBuf}, time::Duration};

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

pub fn stage(folder: &Path) -> Result<PathBuf, String> {
    let client = reqwest::blocking::Client::builder().timeout(Duration::from_secs(120))
        .build().map_err(to_message)?;
    let from = env!("CARGO_PKG_VERSION");
    let download = |suffix: &str, limit: u64| -> Result<Vec<u8>, String> {
        let response = client.get(format!("{RELEASE}/PACSman-from-{from}.{suffix}"))
            .send().map_err(to_message)?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Err("No incremental update is available for this build. Check the release page for the full EXE.".into());
        }
        let mut data = Vec::new();
        response.error_for_status().map_err(to_message)?.take(limit + 1)
            .read_to_end(&mut data).map_err(to_message)?;
        if data.len() as u64 > limit { return Err("The update download exceeded its size limit.".into()); }
        Ok(data)
    };
    let manifest = download("json", 8192)?;
    let signature = download("sig", 64)?;
    signature::UnparsedPublicKey::new(&signature::ED25519, PUBLIC_KEY).verify(&manifest, &signature)
        .map_err(|_| "The update signature could not be verified.".to_owned())?;
    let manifest: Manifest = serde_json::from_slice(&manifest).map_err(to_message)?;
    if manifest.from != from || version(&manifest.to).is_none() || version(&manifest.to) <= version(from)
        || manifest.size == 0 || manifest.size > MAX_EXE {
        return Err("The update does not match this portable build.".into());
    }
    let base = fs::read(std::env::current_exe().map_err(to_message)?).map_err(to_message)?;
    if sha256(&base) != manifest.base_sha256 {
        return Err("This EXE does not match the incremental update. Download the full portable EXE.".into());
    }
    let patch = download("patch.gz", MAX_EXE)?;
    if sha256(&patch) != manifest.patch_sha256 {
        return Err("The downloaded update did not pass verification.".into());
    }
    fs::create_dir_all(folder).map_err(to_message)?;
    let output = folder.join(format!("PACSman-{}-Windows-x64-Portable.exe", manifest.to));
    let mut staged = tempfile::NamedTempFile::new_in(folder).map_err(to_message)?;
    apply(&base, &patch, manifest.size, staged.as_file_mut()).map_err(to_message)?;
    staged.as_file_mut().sync_all().map_err(to_message)?;
    if sha256(&fs::read(staged.path()).map_err(to_message)?) != manifest.exe_sha256 {
        return Err("The updated EXE did not pass verification.".into());
    }
    staged.persist(&output).map_err(to_message)?;
    Ok(output)
}

fn to_message(error: impl std::fmt::Display) -> String { error.to_string() }
