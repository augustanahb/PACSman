# PACSman

PACSman is a local DICOM viewer that is a combination of the developer's favorite functionalities across various viewers.

Open a local DICOM folder or ZIP archive, or drop files into the viewer. Image processing takes place in the browser or in the desktop app. The web version uses static files and has no PACS connection.

## Files

- `index.html`: the page GitHub Pages serves. It must stay in the root.
- `viewer/`: PACSman's own scripts and styles
  - These are the Windows app's files (0.2.85, `rust` branch), so both look and work alike. `windows-titlebar.*` come from its `rust/` folder.
  - `web.css` holds what only the web version needs. `viewer.js` differs in one line: the MPR memory limit (`volumeBudget`) is lower on devices with little memory.
- `vendor/`: third-party libraries and the Google Sans Flex font, unmodified, with their licenses
- `images/`: the icons
- `References/`: the reference images, with their attributions
