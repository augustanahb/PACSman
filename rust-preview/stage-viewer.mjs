import { copyFile, cp, mkdir, readFile, writeFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const output = new URL("./viewer-assets/", import.meta.url);
const files = [
  "core.js", "parser.js", "loader.js", "zip.js", "local-import.js", "mpr.js",
  "volume-renderer.js", "viewer.js", "reference.js", "registration-worker.js",
  "index.worker.bundle.min.worker.js", "style.css", "desktop/icons/pacsman.png",
  "BRONCHOPULMONARY-ATTRIBUTION.md", "LIVER-SEGMENTS-ATTRIBUTION.md",
  "cornerstone-core.txt", "cornerstone-wado-image-loader.txt", "dicom-parser.txt", "fflate.txt",
];
await mkdir(new URL("./desktop/icons/", output), { recursive: true });
await Promise.all(files.map(file => copyFile(new URL(file, root), new URL(file, output))));
await cp(new URL("./References/", root), new URL("./References/", output), { recursive: true });
const html = await readFile(new URL("index.html", root), "utf8");
await writeFile(new URL("index.html", output),
  html.replace('<title>PACSman - DICOM Viewer</title>', '<title>PACSman - Rust Preview</title>'));
