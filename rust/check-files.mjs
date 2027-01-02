// Open synthetic DICOM files the way File Explorer does, and check that the installed app shows them.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluate, findViewer, wait } from "./viewer-page.mjs";

function element(group, number, vr, value) {
  const data = Buffer.isBuffer(value) ? value : vr === "US" ? Buffer.from(Uint16Array.of(value).buffer) : Buffer.from(value);
  const body = data.length % 2 ? Buffer.concat([data, Buffer.from(vr === "UI" ? "\0" : " ")]) : data;
  const long = vr === "OW" || vr === "OB";
  const head = Buffer.alloc(long ? 12 : 8);
  head.writeUInt16LE(group, 0);
  head.writeUInt16LE(number, 2);
  head.write(vr, 4);
  if (long) head.writeUInt32LE(body.length, 8);
  else head.writeUInt16LE(body.length, 6);
  return Buffer.concat([head, body]);
}

function slice(study, number) {
  const pixels = Buffer.alloc(64 * 64 * 2, number);
  return Buffer.concat([Buffer.alloc(128), Buffer.from("DICM"),
    element(2, 0x10, "UI", "1.2.840.10008.1.2.1"),
    element(8, 0x18, "UI", `${study}.1.${number}`), element(8, 0x60, "CS", "CT"),
    element(8, 0x1030, "LO", "Cranial (Plain/Contrast) (CTSCAN) with Delayed Phase, long name"),
    element(8, 0x103e, "LO", "Soft_Thin_1mm_iDose_(2)_Reconstruction_Kernel_with_a_long_name"),
    element(0x10, 0x10, "PN", "SYNTHETIC"),
    element(0x20, 0x0d, "UI", study), element(0x20, 0x0e, "UI", `${study}.1`), element(0x20, 0x13, "IS", String(number)),
    element(0x20, 0x32, "DS", `0\\0\\${number}`), element(0x20, 0x37, "DS", "1\\0\\0\\0\\1\\0"),
    element(0x28, 2, "US", 1), element(0x28, 4, "CS", "MONOCHROME2"), element(0x28, 0x10, "US", 64), element(0x28, 0x11, "US", 64),
    element(0x28, 0x30, "DS", "1\\1"), element(0x28, 0x100, "US", 16), element(0x28, 0x101, "US", 16),
    element(0x28, 0x102, "US", 15), element(0x28, 0x103, "US", 0), element(0x7fe0, 0x10, "OW", pixels)]);
}

const folder = mkdtempSync(join(tmpdir(), "pacsman files "));
for (let number = 1; number <= 9; number++) writeFileSync(join(folder, `slice ${number}.dcm`), slice("1.2.3.4", number));
for (let number = 1; number <= 6; number++) writeFileSync(join(folder, `IM000${number}`), slice("1.2.3.5", number));

/** An empty verb is a double-click. */
function open(name, verb) {
  const output = execFileSync("powershell", ["-NoProfile", "-Command", `
    $file = (New-Object -ComObject Shell.Application).NameSpace('${folder}').ParseName('${name}')
    'Menu of ${name}: ' + (($file.Verbs() | ForEach-Object Name) -join ', ')
    ${verb ? `($file.Verbs() | Where-Object Name -eq '${verb}').DoIt()` : "$file.InvokeVerb()"}
    Start-Sleep 5`], { encoding: "utf8", timeout: 60000 });
  console.log(output.trim());
}

// The message with the number of imported images goes away after 2 seconds, so count the images of the listed series.
async function expectImages(page, count) {
  let shown;
  for (let attempt = 0; attempt < 30; attempt++) {
    shown = await evaluate(page, `(() => {
      const status = document.querySelector("#import-status").textContent;
      const images = [...document.querySelectorAll("#series-list .series-row > button")]
        .reduce((sum, series) => sum + Number(/(\\d+) images?$/.exec(series.title)?.[1] ?? NaN), 0);
      return images + " images" + status.replace(/^\\d+ local images imported\\.$/, "");
    })()`);
    if (shown === `${count} images`) return console.log(shown);
    await wait(1000);
  }
  throw Error(`Expected ${count} images. The viewer shows: ${shown}`);
}

// Long names must not make the series list wider than the sidebar, also not while the files are still being read.
const watchSidebar = `(() => {
  const list = document.querySelector(".series-sidebar-content");
  window.sidebarOverflow = 0;
  new MutationObserver(() => {
    window.sidebarOverflow = Math.max(window.sidebarOverflow, list.scrollWidth - list.clientWidth);
  }).observe(list, { childList: true, subtree: true, attributes: true });
})()`;
async function expectNoSidewaysScrolling(page) {
  // Other Studies needs a PACS, so show its heading with the button that appears once a study is added.
  await evaluate(page, `for (const id of ["other-studies", "toggle-added-studies"]) document.getElementById(id).hidden = false`);
  await evaluate(page, `document.querySelector("#series-view-thumbnails").click()`);
  await wait(500);
  const overflow = await evaluate(page, "window.sidebarOverflow");
  if (overflow !== 0) throw Error(`The series list is ${overflow} pixels wider than the sidebar.`);
  await evaluate(page, `document.querySelector("#series-view-list").click();
    for (const id of ["other-studies", "toggle-added-studies"]) document.getElementById(id).hidden = true`);
}

try {
  open("slice 5.dcm");
  const page = await findViewer();
  const broken = await evaluate(page, `Promise.all([...document.images].filter(image => image.hasAttribute("src"))
    .map(image => image.decode().then(() => "", () => image.getAttribute("src")))).then(names => names.filter(Boolean).join(", "))`);
  if (broken) throw Error("The app cannot show these pictures: " + broken);
  await expectImages(page, 9);
  await evaluate(page, watchSidebar);
  open("IM0002", "Open in PACSman");
  await expectImages(page, 6);
  await expectNoSidewaysScrolling(page);
  const titles = execFileSync("powershell", ["-NoProfile", "-Command",
    "Get-Process pacsman-rust | ForEach-Object MainWindowTitle"], { encoding: "utf8", timeout: 60000 }).trim();
  if (!/^SYNTHETIC - Cranial .+ - PACSman$/m.test(titles)) throw Error(`The window title does not name the study: ${titles}`);
  if (await evaluate(page, `document.querySelector("#default-app").hidden`)) throw Error("Settings does not offer the default app.");
  console.log("Windows opened files with and without an extension in PACSman.");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
process.exit();
