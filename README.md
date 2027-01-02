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
npm run bundle:companion
node rust/stage-viewer.mjs
cargo build --manifest-path rust/Cargo.toml --release --locked
```

The release executable is `rust/target/release/pacsman-rust.exe`. If Python is configured elsewhere, run the PyInstaller steps with that interpreter. The setup package also contains `dist/PACSman-Companion.exe`, which `bundle:companion` builds.

## Search and Downloads

Open **Settings > Server**, or use the cog in **Search**, to enter the PACS host, port, remote AE Title, workstation AE Title, and retrieval protocol. Use **Verify** to test the connection. C-MOVE requires a return destination registered on the PACS for this workstation and an available listener port. The app stores its own settings and cache. **Downloads** reopens cached studies and manages that cache.

Studies you download stay on the PC. A study you only open is removed when you close it. One added from **Other Studies** follows the study it was added to: it stays if that one was downloaded, and is deleted together with it. It stays longer if you also downloaded it, or if it was added to another study that is still kept. **Settings > Downloads > Storage limit** sets how much space the downloaded ones may take. Above it, PACSman removes the studies you have not used for the longest time, whatever their study date. Opening a study counts as using it. A study that is open or still arriving is never cleared, and studies on the PACS are not touched. The first limit is 50 GB, or 10 GB more than the studies already there.

PACSman removes structured reports (SR), such as dose reports, from the studies it retrieves, because it cannot show them. This also holds for Companion, and exports then have none either. The reports stay on the PACS, and a study without them still counts as complete. Files you open from a folder or ZIP are not changed. A study that has nothing but reports keeps them, and so do studies saved by versions before this one until they get new images.

## Download studies in the background

PACSman Companion downloads the CT and MR studies of today and yesterday, so they are ready before you open them. It comes with the installed Windows version and is off until you turn on **Settings > Companion > Use Companion on this PC**. Windows asks for an administrator when you turn it on or off. The portable EXE and the Mac version do not have it.

Companion runs as a Windows service, without a window or a tray icon. It starts about two minutes after the PC does, before anyone signs in, and Windows starts it again if it stops unexpectedly. The PC must be on and awake. All its settings are in **Settings > Companion**, which also shows what it is doing.

If you open a CT or MR study of today or yesterday before Companion has it, PACSman gives Companion the copy it opened. The study then opens from this PC the next time, and Companion gets only what is missing from the PACS. Other studies that were only opened still go when they are closed.

Turn off **Download recent studies** to use Companion only for what you open in the browser. It then asks the PACS for nothing else. The studies it already has stay, within its storage limit. A study that was only opened there is removed about two minutes after it closes, or once another study replaces it there.

Companion has a storage limit of its own, so background downloads never push out the studies you downloaded. When it is full, the oldest studies make room for newer ones. A study you have open stays readable even if Companion clears it. To keep one for good, download it.

**Folder** chooses the drive or folder for its studies, in a subfolder named `PACSman Companion Studies`. Companion moves the studies it already has. The folder must be on a drive of the PC itself, not a network drive.

The service is a copy of Companion in `Program Files\PACSman Companion`. It has an account of its own, `NT SERVICE\PACSmanCompanion`, without administrator rights or other special privileges. That account gets access to Companion's data folder and its study folder only, and a firewall rule lets other PCs reach the program when sharing is on. Uninstalling PACSman removes the service.

Companion has PACSman's version number and is published with it. It looks for a new release a minute after it starts and then every 3 hours, and installs it by itself without asking for an administrator again. It lets its own downloads finish and waits until no other PC has read a study for a minute. Its settings, pairing code and studies stay.

Earlier versions of Companion were a separate program with a tray icon. Turning Companion on in PACSman replaces it and keeps its settings, pairing code and studies. The old EXE can then be deleted.

## Share one study cache on the network

One PC with Companion can share its studies. PACSman on other PCs copies them from there.

1. On the cache PC, turn on Companion, then **Share these studies on this network** in **Settings > Companion**. Other PCs must be able to reach its sharing port, normally TCP 11114.
2. On each other PC, open **Settings > Server > Cache PC**. Enter the computer name, port and pairing code that the cache PC shows, use **Verify**, and save.

PACSman looks on this PC first, in its downloads and in what its own Companion stored. Only what is missing here comes from the cache PC, and only what both lack comes from the PACS. This also holds when a stored study has received new images: the stored ones are kept and only the new ones are fetched.

A study on the cache PC opens at once, with every image listed. PACSman copies the original files in the background and fetches the image you scroll to first. The rest of that image's series is copied next, before other series, and MPR starts when its series has been copied. This needs Companion 0.2.45 or later on the cache PC; with an older one, images appear as they are copied.

PACSman also asks the PACS how many images the study has, and gets only the missing ones from there. If the cache PC is turned off while you read, the remaining images come from the PACS. The whole study comes from the PACS if the cache PC does not have it. If the PACS cannot be asked, PACSman opens the copy and says so.

On a slow network, images are compressed without any loss on the way and checked after they arrive, so a 100 Mbit network carries them two to three times as fast. PACSman times both ways and leaves compression out where it does not help. This needs Companion 0.2.47 or later on the cache PC.

**Verify** in the Cache PC settings also measures the copy speed, and compares it with the last large study that came from the PACS. PACSman records the time of each copy, without patient or study details, in `shared-cache.log` in its data folder.

The patient list also has the studies stored on this PC and the cache PC that match the search but are not in the answer of the PACS. If the PACS cannot be reached, it lists only the stored studies and says so. This needs Companion 0.2.44 or later on the cache PC.

A filled dot marks a study that is stored on this PC or the cache PC with at least as many images as the PACS lists. A hollow dot means some images are missing there and come from the PACS. Point at a dot for the counts.

Sharing is off by default and read-only. Connections are encrypted. The pairing code holds an access key and identifies the cache PC, so keep it private. **New code** in **Settings > Companion** shuts out every PC that has the old one.

## Open a study from the RIS

The Windows installer registers `pacsman-ris://` links for the current user. A link such as `pacsman-ris://open/TEST123` starts PACSman, or uses the copy that is already running, and searches the server selected in **Search** for that exact accession number. One match opens in the viewer, which shows progress while Search stays hidden. With several matches, the Search window appears so you can choose. With no match, no server, or a failed transfer, nothing opens and the viewer explains why. The accession number may have up to 64 letters, digits, dots, underscores and hyphens, and must start with a letter or digit.

The portable EXE does not register the links. Uninstalling PACSman removes them.

To try this without a real PACS, run `python desktop/mock_pacs.py` and add the server `127.0.0.1`, port `11113`, AE Title `DEMO_PACS`. Then open `pacsman-ris://open/SYNTH001` (one match), `DUP001` (two matches) or any other accession number (no match).

### From the browser extension, without prompts

The `extension` folder holds an extension for Brave and Chrome. It opens a study in PACSman when its report opens in the Synapse RIS, or when **View Image** is clicked in the worklist or report. The Windows installer puts it in `%LOCALAPPDATA%\PACSman\extension` for the current user and never adds it to a browser. To use it, load it in the browser profile where you want it:

1. In that profile, open `brave://extensions` or `chrome://extensions`, turn on **Developer mode** and leave it on.
2. Click **Load unpacked** and select the folder. In PACSman, **Settings > RIS extension** can copy its path.
3. Enter the address of your RIS in the tab that opens, click **Connect** and allow access. Or open the RIS, click the extension's icon and click **Connect**.

The extension runs only on that address, and the address stays in the browser. PACSman updates replace the files. The extension reloads itself after the next study it opens, or when the browser restarts. Raise `version` in `extension/manifest.json` with every change to the folder, because the extension compares it to notice an update.

A report opens its study by itself once it has been on screen for about a second. Rows in the worklist don't. Refreshing the page, or showing the same report in another tab, does not open the study again. **View Image** always does. If the study in PACSman has measurements, it stays, and PACSman offers to open the one from the report. Click the extension's icon to turn this off.

#### In the browser

Choose **A browser window without an address bar** or **A browser tab** after clicking the extension's icon to see the studies in the browser instead of the app. To switch between the two, first close the window or tab that is open. This needs Companion on the same PC (**Settings > Companion**). The window has the patient and study in its title bar, and opens in the same place the next time. Later studies replace the first one in the same window or tab. They come from what Companion stored or PACSman downloaded on this PC. Only what is missing there comes from Companion's PACS server.

While Companion is on, PACSman lets it read the download folders. Companion cannot change them, and no other account gets access. This is set once per folder, without a question from Windows, and ends when Companion is turned off. A download folder on a network drive cannot be read this way. The storage limit for downloads stays PACSman's, and opening a study in the browser does not count as using it. A study that PACSman clears stays readable in the browser until it is closed there.

Companion answers only on `127.0.0.1`, normally on port 11115, so nothing leaves the PC and no outside website is involved. The extension asks through PACSman's native messaging host, which reads a secret that only your Windows account and Companion can open. It gets a ticket that works once, within a minute. Requests from other websites are refused. The viewer stops when none has been open for 20 minutes.

In the browser, PACSman is only a viewer. It shows the study that the RIS opens and, under **Other Studies**, the same patient's other studies. It has no patient list, search or way to open files, and Companion refuses requests for any other study. Two studies with the same accession number are shown to choose from.

The patient list, downloads, exports, references and PACS settings are only in the app. With a PACS server that uses C-MOVE, Companion receives the study at its own AE Title and listener port, and its background downloads wait meanwhile.

The installer also includes `pacsman-native-host.exe`, a native messaging host for this extension. The browser starts it for a single message. It starts PACSman with the same link as above, replies and exits.

- Host name: `io.github.augustanahb.pacsman`
- Request: `{"action":"openStudy","accession":"TEST123"}`, up to 1,024 bytes
- Optional: `"automatic":true` for a report that was opened without a click on **View Image**
- In the browser: `{"action":"openInBrowser","accession":"TEST123","newTab":true}`. The answer then has the `url` for a new window. With `"newTab":false`, an open one shows the study and there may be no `url`.
- Success: `{"ok":true}`. PACSman was started or told about the study. PACSman itself shows progress and problems.
- Failure: `{"ok":false,"error":"..."}` with `invalid_request`, `forbidden`, `launch_failed`, `companion_off` or `companion_failed`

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

## Scrolling by itself

Press Space to scroll the selected view by itself, and again to stop. Axial slices go from head to toe, 10 per second, and start again from the head. Every slice is shown: when a PC cannot keep up, scrolling gets slower. The mouse wheel, the arrow keys and a click on an image also stop it; changing the window, zoom or position does not. It is off for CR, DX and US.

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

An installed copy looks for an update a minute after it starts and then every 3 hours,
downloads it in the background and says when it is ready. It is installed only when you
click **Relaunch**, without showing a window, and PACSman then opens again. Closing or
opening PACSman never installs an update. The portable EXE asks first.
