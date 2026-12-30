# PACSman Desktop

The PACSman desktop viewer is a Rust application built with Tauri. It starts a private local PACS gateway (a bundled Python process). The browser-only site is maintained on the main branch.

## Files

- `index.html`: the viewer page
- `viewer/`: PACSman's own viewer scripts and styles
- `vendor/`: third-party libraries and the Google Sans Flex font, unmodified, with their licenses
- `images/`: the icons shared with the web viewer
- `References/`: the reference images, with their attributions
- `desktop/`: the PACS gateway, and the Search and Downloads windows
- `rust/`: the Windows app, its installer and its updater
- `extension/`: the RIS browser extension
- `tests/`: the tests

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

Open **Settings > PACS connection**, or use the cog in **Search**, to enter the PACS host, port, remote AE Title, workstation AE Title, and retrieval protocol. Use **Verify** to test the connection. C-MOVE requires a return destination registered on the PACS for this workstation and an available listener port. The app stores its own settings and cache. **Downloads** reopens cached studies and manages that cache.

## Share one study cache on the network

PACSman Companion keeps recent CT and MR studies on one PC. PACSman on other PCs can copy them from there.

1. On the cache PC, open Companion's **Settings**, turn on **Share cached studies with PACSman on this network** and save. If Windows asks, allow Companion on private networks. Other PCs must be able to reach its sharing port, normally TCP 11114.
2. On each other PC, open **Settings > PACS connection > Cache PC**. Enter the computer name, port and pairing code that Companion shows, use **Verify**, and save.

A study on the cache PC opens at once, with every image listed. PACSman copies the original files in the background and fetches the image you scroll to first. The rest of that image's series is copied next, before other series, and MPR starts when its series has been copied. This needs Companion 0.2.45 or later on the cache PC; with an older one, images appear as they are copied.

PACSman also asks the PACS how many images the study has, and gets only the missing ones from there. If the cache PC is turned off while you read, the remaining images come from the PACS. The whole study comes from the PACS if the cache PC does not have it. If the PACS cannot be asked, PACSman opens the copy and says so.

**Cache folder** in Companion's settings chooses the drive or folder for its studies, in a subfolder named `PACSman Companion Studies`. Companion moves the studies it already has. PACSman on the same PC finds the new folder by itself.

On a slow network, images are compressed without any loss on the way and checked after they arrive, so a 100 Mbit network carries them two to three times as fast. PACSman times both ways and leaves compression out where it does not help. This needs Companion 0.2.47 or later on the cache PC.

**Verify** in the Cache PC settings also measures the copy speed, and compares it with the last large study that came from the PACS. PACSman records the time of each copy, without patient or study details, in `shared-cache.log` in its data folder.

**Open > Worklist** in PACSman lists the studies on the cache PC, newest first, also on PCs without Companion. This needs Companion 0.2.44 or later on the cache PC. Opening or exporting one copies it in the same way.

In **Search**, a filled dot marks a study that is stored on this PC or the cache PC with at least as many images as the PACS lists. A hollow dot means some images are missing there and come from the PACS. Point at a dot for the counts.

Sharing is off by default and read-only. Connections are encrypted. The pairing code holds an access key and identifies the cache PC, so keep it private. **New code** in Companion shuts out every PC that has the old one.

### Keep sharing while nobody is signed in

Turn on **Keep running while nobody is signed in (Windows service)** in Companion's **Settings** and save. Windows asks for an administrator once. Companion then caches and shares from about two minutes after the PC starts, before anyone signs in, and Windows starts it again if it stops unexpectedly. The PC must be on and awake. Settings, pairing code and cached studies stay where they are, and the tray icon still shows the status and changes the settings. Turning the option off removes the service and gives the work back to the tray icon. Turn it off before you delete Companion from the PC.

The service is a copy of Companion in `Program Files\PACSman Companion`. It has an account of its own, `NT SERVICE\PACSmanCompanion`, without administrator rights or other special privileges. That account gets access to Companion's data folder and the cache folder only, and a firewall rule lets other PCs reach the program. The cache folder must be on a drive of the PC itself, not a network drive. The service and the tray icon each install their own updates, without asking for an administrator again.

Companion is released on its own, as `companion-v…`. Raise `VERSION` in `desktop/companion_update.py` to publish one when the change reaches `rust`. Companion looks for one a minute after it starts and then every 3 hours, and installs it by itself. It lets its own downloads finish, waits until no other PC has read a study for a minute and Settings is closed, and then restarts. Its settings, pairing code and cached studies stay. **Automatically update** in the tray menu turns this off, and **Check for updates** looks at once. The Companion you open yourself must be in a folder that Windows lets you change, not in Program Files. Versions before 0.2.46 only do this if **Automatically update** was turned on.

## Open a study from the RIS

The Windows installer registers `pacsman-ris://` links for the current user. A link such as `pacsman-ris://open/TEST123` starts PACSman, or uses the copy that is already running, and searches the server selected in **Search** for that exact accession number. One match opens in the viewer, which shows progress while Search stays hidden. With several matches, the Search window appears so you can choose. With no match, no server, or a failed transfer, nothing opens and the viewer explains why. The accession number may have up to 64 letters, digits, dots, underscores and hyphens, and must start with a letter or digit.

The portable EXE does not register the links. Uninstalling PACSman removes them.

To try this without a real PACS, run `python desktop/mock_pacs.py` and add the server `127.0.0.1`, port `11113`, AE Title `DEMO_PACS`. Then open `pacsman-ris://open/SYNTH001` (one match), `DUP001` (two matches) or any other accession number (no match).

### From the browser extension, without prompts

The `extension` folder holds an extension for Brave and Chrome. It opens the studies behind **View Image** in the Synapse RIS worklist and report in PACSman. The Windows installer puts it in `%LOCALAPPDATA%\PACSman\extension` for the current user and never adds it to a browser. To use it, load it in the browser profile where you want it:

1. In that profile, open `brave://extensions` or `chrome://extensions`, turn on **Developer mode** and leave it on.
2. Click **Load unpacked** and select the folder. In PACSman, **Settings > RIS extension** can copy its path.
3. Enter the address of your RIS in the tab that opens, click **Connect** and allow access. Or open the RIS, click the extension's icon and click **Connect**.

The extension runs only on that address, and the address stays in the browser. PACSman updates replace the files. The extension reloads itself after the next study it opens, or when the browser restarts. Raise `version` in `extension/manifest.json` with every change to the folder, because the extension compares it to notice an update.

The installer also includes `pacsman-native-host.exe`, a native messaging host for this extension. The browser starts it for a single message. It starts PACSman with the same link as above, replies and exits.

- Host name: `io.github.augustanahb.pacsman`
- Request: `{"action":"openStudy","accession":"TEST123"}`, up to 1,024 bytes
- Success: `{"ok":true}`. PACSman was started or told about the study. PACSman itself shows progress and problems.
- Failure: `{"ok":false,"error":"..."}` with `invalid_request`, `forbidden` or `launch_failed`

Installing or updating PACSman registers the extension's ID, `eomcogdfmoaikgjeppegalifcdaipcdc`. The public `key` in its manifest gives it that ID in every folder.

Only one ID can use the host. To use another extension instead, pass `/BRAVEEXTENSION=<id>` to setup or run this:

```powershell
& "$env:LOCALAPPDATA\PACSman\pacsman-native-host.exe" register <id>
```

Updates keep that choice. Register the ID above to go back. Uninstalling removes the registration, and also forgets the other ID if you choose to delete the app data. Run the same program with `unregister --forget` to remove both without uninstalling. The next update registers the RIS extension again.

## Open DICOM files from Windows

The Windows installer offers PACSman for `.dcm` and `.dicom` files, for the current user. It does not take them over from another app. To make PACSman the default, use **Settings > General > Open DICOM files with PACSman**, or right-click a file and choose **Open with > Choose another app > PACSman > Always**.

Many DICOM files have no extension, or end in part of a number. Windows cannot give those a default app. Right-click one and choose **Open in PACSman** (on Windows 11, under **Show more options**).

Opening one file also opens the other files of the same study in the same folder, but not in its subfolders. The files replace the study in the viewer, as when you drop a folder on it. PACSman goes by the contents of a file, not its name.

The portable EXE does not register anything. Uninstalling PACSman removes the entries.

## MPR and memory

PACSman keeps the MPR of up to four series ready on small PCs, and prepares the next series in the list while you read. It only does this while about 1 GB stays free for Windows and other programs, and drops the series read longest ago first. With less free memory, MPR is built again each time a series is opened.

You can scroll while MPR is being built. The build reads the slices nearest to the one on screen first, and it does not wait for scrolling to end. When there is too little memory for a whole series, the other planes are read on demand. PACSman checks every few seconds whether enough memory is free again, and then builds the full MPR.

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
