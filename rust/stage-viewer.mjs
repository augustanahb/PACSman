import { access, copyFile, cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const output = new URL("./viewer-assets/", import.meta.url);
const linuxToolbar = process.argv.includes("--linux-toolbar");
const { version } = JSON.parse(await readFile(new URL("./tauri.conf.json", import.meta.url), "utf8"));
const files = [
  "desktop/icons/pacsman.png",
  "desktop/downloads.css", "desktop/downloads.js", "desktop/search.css", "desktop/study-table.css",
  "desktop/export-dialog.js", "desktop/export-dialog.css", "desktop/search.js", "desktop/study-table.js", "desktop/pacs-settings.js",
  "desktop/other-studies.js", "desktop/companion-settings.js", "desktop/start-page.js", "desktop/start-page.css",
];
await rm(output, { recursive: true, force: true });
await mkdir(new URL("./desktop/icons/", output), { recursive: true });
await Promise.all(files.map(file => copyFile(new URL(file, root), new URL(file, output))));
await Promise.all(["desktop-bridge.js", "windows-titlebar.js", "windows-titlebar.css"].map(file =>
  copyFile(new URL(file, import.meta.url), new URL(file, output))));
await Promise.all(["viewer/", "vendor/", "images/", "References/"].map(folder =>
  cp(new URL(folder, root), new URL(folder, output), { recursive: true })));
for (const page of ["index.html", "desktop/search.html", "desktop/downloads.html"]) {
  const html = await readFile(new URL(page, root), "utf8");
  const titlebar = page === "index.html"
    ? `\n<meta name="pacsman-version" content="${version}">\n<link rel="stylesheet" href="./windows-titlebar.css">\n<link rel="stylesheet" href="./desktop/export-dialog.css">\n<link rel="stylesheet" href="./desktop/start-page.css">\n<script defer src="./desktop/study-table.js"></script>\n<script defer src="./desktop/pacs-settings.js"></script>\n<script defer src="./desktop/companion-settings.js"></script>\n<script defer src="./desktop/export-dialog.js"></script>\n<script defer src="./desktop/other-studies.js"></script>\n<script defer src="./windows-titlebar.js"></script>\n<script defer src="./desktop/start-page.js"></script>`
    : "";
  let desktopHtml = html.replace("</title>", '</title>\n<script defer src="/desktop-bridge.js"></script>' + titlebar);
  if (page === "index.html") {
    // The patient list comes first, so the empty viewer behind it is never seen.
    desktopHtml = desktopHtml.replace(/<html\b/, `<html class="show-study-list${linuxToolbar ? " windows-titlebar linux-toolbar" : ""}"`);
  }
  await writeFile(new URL(page, output), desktopHtml);
  if (page === "desktop/downloads.html") {
    await writeFile(new URL("desktop/companion.html", output), desktopHtml
      .replace("<body>", '<body data-companion>')
      .replace("<title>PACSman Downloads</title>", "<title>PACSman Worklist</title>")
      .replace('aria-label="Download actions"', 'aria-label="Study actions"')
      .replace('aria-label="Downloaded studies"', 'aria-label="Worklist studies"'));
  }
}

// The app contains only what was copied above, so stop the build when a page or style sheet asks for a file that is not there.
const missing = [];
for (const file of await readdir(output, { recursive: true })) {
  const pattern = { html: /\s(?:src|href)="([^"]+)"/g, css: /url\(["']?([^"')]+)/g }[file.split(".").pop()];
  if (!pattern) continue;
  const name = file.replaceAll("\\", "/");
  for (const [, link] of (await readFile(new URL(name, output), "utf8")).matchAll(pattern)) {
    if (/^(#|[a-z]+:)/i.test(link)) continue;
    const target = new URL("." + new URL(link, "http://app/" + name).pathname, output);
    await access(target).catch(() => missing.push(`${name} needs ${link}`));
  }
}
if (missing.length) throw Error("Files are missing from the app:\n" + missing.join("\n"));
