# PACSman Desktop

The PACSman desktop viewer is a Rust application built with Tauri. It starts a private local PACS gateway (a bundled Python process). The browser-only site is maintained on the main branch.

## Packaged apps

The **Build PACSman Rust** workflow produces a standalone Windows x64 EXE and separate DMGs for Apple Silicon and Intel Macs. On Windows, run the EXE directly. Search and Downloads unpack the embedded gateway into a per-user runtime directory on first use and reuse it on subsequent launches. On macOS, open the DMG and drag PACSman to Applications.

The Windows package has no publisher signature. The macOS packages are ad hoc signed and are not notarized.

## Build from source

Use Node.js 24, Rust (stable, with the `x86_64-pc-windows-msvc` target on Windows), and a Python 3.14 environment. From the repository root:

```powershell
py -3 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r desktop/requirements.txt -r desktop/build-requirements.txt
npm run bundle:gateway
node rust-preview/stage-viewer.mjs
cargo build --manifest-path rust-preview/Cargo.toml --release --locked
```

The release executable is `rust-preview/target/release/pacsman-rust-preview.exe`. If Python is configured elsewhere, run the PyInstaller step with that interpreter.

## Search and Downloads

Open **Search**, then use the settings cog to enter the PACS host, port, remote AE Title, workstation AE Title, and retrieval protocol. Use **Verify** to test the connection. C-MOVE requires a return destination registered on the PACS for this workstation and an available listener port. The app stores its own settings and cache. **Downloads** reopens cached studies and manages that cache.

## Local DICOM and ZIP files

Use **Open** or drop a folder or ZIP onto the viewer. The viewer streams ZIP entries to temporary browser storage (OPFS) and keeps their file contents on disk. Available storage, the browser storage quota and ZIP format support, and the viewer's 10,000-file import limit still apply. ZIP working files are cleared the next time the app starts. The PACS cache is separate.

The Python gateway listens on loopback and accepts HTTP requests carrying the current desktop session credential. The viewer window is restricted to its own gateway by the Tauri content security policy. The existing DIMSE connection supports C-FIND, C-GET and C-MOVE.
## Windows update packages

Keep the full portable EXE on every GitHub release. To add a delta from a supported
previous release, run `rust-preview/sign-portable-update.ps1` with both published
EXEs and their versions, then attach all three generated files to the target
release. Repeat for each previous version you want to support. The script uses the
DPAPI-protected release signing key in `%LOCALAPPDATA%\PACSman`. The first release
with automatic replacement must be opened once before its updater can replace
the current file and restart the viewer.

Publish the Windows NSIS package as `PACSman-Windows-x64-Setup.exe`. Run the
same signing script with `-Installer`, the target version, installer path, and
output directory. Publish the generated installer manifest and signature beside
the setup EXE. Installed copies use the signed setup package for updates.
