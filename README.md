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
node rust/stage-viewer.mjs
cargo build --manifest-path rust/Cargo.toml --release --locked
```

The release executable is `rust/target/release/pacsman-rust.exe`. If Python is configured elsewhere, run the PyInstaller step with that interpreter.

## Search and Downloads

Open **Search**, then use the settings cog to enter the PACS host, port, remote AE Title, workstation AE Title, and retrieval protocol. Use **Verify** to test the connection. C-MOVE requires a return destination registered on the PACS for this workstation and an available listener port. The app stores its own settings and cache. **Downloads** reopens cached studies and manages that cache.

## Open a study from the RIS

The Windows installer registers `pacsman-ris://` links for the current user. A link such as `pacsman-ris://open/TEST123` starts PACSman, or uses the copy that is already running, and searches the server selected in **Search** for that exact accession number. One match opens in the viewer, which shows progress while Search stays hidden. With several matches, the Search window appears so you can choose. With no match, no server, or a failed transfer, nothing opens and the viewer explains why. The accession number may have up to 64 letters, digits, dots, underscores and hyphens, and must start with a letter or digit.

The portable EXE does not register the links. Uninstalling PACSman removes them.

To try this without a real PACS, run `python desktop/mock_pacs.py` and add the server `127.0.0.1`, port `11113`, AE Title `DEMO_PACS`. Then open `pacsman-ris://open/SYNTH001` (one match), `DUP001` (two matches) or any other accession number (no match).

### From a Brave extension, without prompts

The installer also includes `pacsman-native-host.exe`, a native messaging host for one Brave extension. Brave starts it for a single message. It starts PACSman with the same link, replies and exits.

- Host name: `io.github.augustanahb.pacsman`
- Request: `{"action":"openStudy","accession":"TEST123"}`, up to 1,024 bytes
- Success: `{"ok":true}`. PACSman was started or told about the study. PACSman itself shows progress and problems.
- Failure: `{"ok":false,"error":"..."}` with `invalid_request`, `forbidden` or `launch_failed`

Installing or updating PACSman registers the RIS extension, whose ID is `eomcogdfmoaikgjeppegalifcdaipcdc`. An unpacked extension gets that ID in every folder when its `manifest.json` has this public key:

```json
"key": "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA+1znt17iwCcU0UE0X0kSFhYthfCd2p3WpuOq/63dpSQeWBA1QF30WKq2D8m2+/Zu8iVEEYkR1qX/lPSoKi4G4ZioFV1qRbWMD0UAYTvOkVwPpAig4tO/yH05yneLeIvAukSfAoiiAfuPQbBPFyfxvmpK6hyJdWLQ7VFkPJRRbkoSUK5FIZIT/gtg5BE5gKz20QsZeUaM2zrl6qAr/elEC63X7C0yAfs2TlVGX4BKGcrX6VPXS/V1hOTjhYWXMTKi0TOqdj+tbgupeVEAmaIUNYJ5NIIDyxSDlDcvksoEELiWYWoJepTXndfUL5j6IZf7ZngvRYJ1Qqm/oI4kgZNaFwIDAQAB"
```

Only one ID can use the host. To use another extension instead, pass `/BRAVEEXTENSION=<id>` to setup or run this:

```powershell
& "$env:LOCALAPPDATA\PACSman\pacsman-native-host.exe" register <id>
```

Updates keep that choice. Register the ID above to go back. Uninstalling removes the registration, and also forgets the other ID if you choose to delete the app data. Run the same program with `unregister --forget` to remove both without uninstalling. The next update registers the RIS extension again.

## Local DICOM and ZIP files

Use **Open** or drop a folder or ZIP onto the viewer. The viewer streams ZIP entries to temporary browser storage (OPFS) and keeps their file contents on disk. Available storage, the browser storage quota and ZIP format support, and the viewer's 10,000-file import limit still apply. ZIP working files are cleared the next time the app starts. The PACS cache is separate.

The Python gateway listens on loopback and accepts HTTP requests carrying the current desktop session credential. The viewer window is restricted to its own gateway by the Tauri content security policy. The existing DIMSE connection supports C-FIND, C-GET and C-MOVE.
## Windows update packages

Keep the full portable EXE on every GitHub release. To add a delta from a supported
previous release, run `rust/sign-portable-update.ps1` with both published
EXEs and their versions, then attach all three generated files to the target
release. Repeat for each previous version you want to support. The script uses the
DPAPI-protected release signing key in `%LOCALAPPDATA%\PACSman`. The first release
with automatic replacement must be opened once before its updater can replace
the current file and restart the viewer.

Publish the Windows NSIS package as `PACSman-Windows-x64-Setup.exe`. Run the
same signing script with `-Installer`, the target version, installer path, and
output directory. Publish the generated installer manifest and signature beside
the setup EXE. Installed copies use the signed setup package for updates.
