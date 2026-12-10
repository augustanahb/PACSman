fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        bundle_windows_gateway().expect("Could not embed the Windows PACS gateway. Run npm run bundle:gateway first.");
    }
    tauri_build::build();
}

fn bundle_windows_gateway() -> std::io::Result<()> {
    use flate2::{Compression, write::GzEncoder};
    use sha2::{Digest, Sha256};
    use std::{env, fs, io, path::PathBuf};

    let source = PathBuf::from("../build/gateway-dist/pacsman-gateway");
    println!("cargo:rerun-if-changed={}", source.display());
    if !source.join("pacsman-gateway.exe").is_file() || !source.join("_internal").is_dir() {
        return Err(io::Error::new(io::ErrorKind::NotFound, "Missing PyInstaller Windows gateway"));
    }

    let archive_path = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("gateway.tar.gz");
    let mut archive = tar::Builder::new(GzEncoder::new(fs::File::create(&archive_path)?, Compression::fast()));
    archive.mode(tar::HeaderMode::Deterministic);
    archive.append_dir_all(".", source)?;
    archive.into_inner()?.finish()?;

    let digest = Sha256::digest(fs::read(archive_path)?);
    let hash: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    println!("cargo:rustc-env=PACSMAN_GATEWAY_HASH={hash}");
    Ok(())
}
