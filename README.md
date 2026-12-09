# PACSman Desktop

This branch runs the viewer in Electron on Windows and starts a private local PACS gateway. The browser-only site is maintained on the main branch.

## Run on Windows

Install Node.js with npm and Python 3. From the repository root in PowerShell, run:

```powershell
py -3 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r desktop/requirements.txt
npm ci
npm start
```

If Python is already configured elsewhere, set `PACSMAN_PYTHON` to the absolute path of its executable before running `npm start`.

## Search and Downloads

Open **Search**, then use the settings cog to enter the PACS host, port, remote AE Title, workstation AE Title, and retrieval protocol. Use **Verify** to test the connection. C-MOVE requires a return destination registered on the PACS for this workstation and an available listener port. The app stores its own settings and cache. **Downloads** reopens cached studies and manages that cache.

## Local DICOM and ZIP files

Use **Open** or drop a folder or ZIP onto the viewer. The Electron version streams ZIP entries to temporary Chromium storage and keeps their file contents on disk. Available storage, Chromium's quota and ZIP format support, and the viewer's 10,000-file import limit still apply. ZIP working files are cleared the next time the app starts. The PACS cache is separate.

The Python gateway listens on loopback and accepts HTTP requests carrying the current desktop session credential. The Electron window uses a sandboxed renderer and is restricted to its own gateway. The existing DIMSE connection supports C-FIND, C-GET and C-MOVE.
