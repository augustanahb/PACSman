import { copyFile, cp, mkdir, readFile, writeFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const output = new URL("./viewer-assets/", import.meta.url);
const linuxToolbar = process.argv.includes("--linux-toolbar");
const { version } = JSON.parse(await readFile(new URL("./tauri.conf.json", import.meta.url), "utf8"));
const files = [
  "core.js", "parser.js", "loader.js", "zip.js", "local-import.js", "mpr.js", "mpr-threads.js",
  "volume-renderer.js", "viewer-preferences.js", "viewer-performance.js", "slice-renderer.js", "viewer.js", "reference.js", "registration-worker.js",
  "index.worker.bundle.min.worker.js", "dicom-header-worker.js", "style.css", "desktop/icons/pacsman.png",
  "desktop/downloads.css", "desktop/downloads.js", "desktop/search.css",
  "desktop/export-dialog.js", "desktop/export-dialog.css", "desktop/search.js", "desktop/study-table.js", "desktop/pacs-settings.js",
  "desktop/other-studies.js",
  "BRONCHOPULMONARY-ATTRIBUTION.md", "LIVER-SEGMENTS-ATTRIBUTION.md",
  "cornerstone-core.txt", "cornerstone-wado-image-loader.txt", "dicom-parser.txt", "fflate.txt",
];
await mkdir(new URL("./desktop/icons/", output), { recursive: true });
await Promise.all(files.map(file => copyFile(new URL(file, root), new URL(file, output))));
await Promise.all(["desktop-bridge.js", "windows-titlebar.js", "windows-titlebar.css"].map(file =>
  copyFile(new URL(file, import.meta.url), new URL(file, output))));
await cp(new URL("./References/", root), new URL("./References/", output), { recursive: true });
for (const page of ["index.html", "desktop/search.html", "desktop/downloads.html"]) {
  const html = await readFile(new URL(page, root), "utf8");
  const titlebar = page === "index.html"
    ? `\n<meta name="pacsman-version" content="${version}">\n<link rel="stylesheet" href="./windows-titlebar.css">\n<link rel="stylesheet" href="./desktop/export-dialog.css">\n<script defer src="./desktop/study-table.js"></script>\n<script defer src="./desktop/export-dialog.js"></script>\n<script defer src="./desktop/other-studies.js"></script>\n<script defer src="./windows-titlebar.js"></script>`
    : "";
  let desktopHtml = html.replace("</title>", '</title>\n<script defer src="/desktop-bridge.js"></script>' + titlebar);
  if (linuxToolbar && page === "index.html") {
    desktopHtml = desktopHtml.replace(/<html\b/, '<html class="windows-titlebar linux-toolbar"');
  }
  await writeFile(new URL(page, output), desktopHtml);
  if (page === "desktop/downloads.html") {
    await writeFile(new URL("desktop/companion.html", output), desktopHtml
      .replace("<body>", '<body data-companion>')
      .replace("<title>PACSman Downloads</title>", "<title>PACSman Worklist</title>")
      .replace("<h1>Downloads</h1>", "<h1>Worklist</h1>")
      .replace('aria-label="Download actions"', 'aria-label="Study actions"')
      .replace('aria-label="Downloaded studies"', 'aria-label="Worklist studies"'));
  }
}
