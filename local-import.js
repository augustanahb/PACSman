"use strict";

const importLimit = 256 * 1024 * 1024;
const fileLimit = 10000;
const supportedLocalSyntax = new Set([
  "1.2.840.10008.1.2",
  "1.2.840.10008.1.2.1",
  "1.2.840.10008.1.2.4.70",
]);

function dicomValue(item, tag, fallback = "") {
  return item[tag]?.Value?.[0] ?? fallback;
}

function isGrayscaleImage(item) {
  return isDisplayImage(item) &&
    ["MONOCHROME1", "MONOCHROME2"].includes(dicomValue(item, "00280004"));
}

function isDisplayImage(item) {
  return !!dicomValue(item, "0020000E") &&
    ["MONOCHROME1", "MONOCHROME2", "RGB"].includes(dicomValue(item, "00280004")) &&
    Number(dicomValue(item, "00280008", 1)) === 1 &&
    !!dicomValue(item, "00280010") && !!dicomValue(item, "00280011");
}

async function* entryFiles(entry) {
  if (entry.isFile) {
    yield await new Promise((resolve, reject) => entry.file(resolve, reject));
  } else if (entry.isDirectory) {
    const reader = entry.createReader();
    while (true) {
      const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) return;
      for (const child of batch) yield* entryFiles(child);
    }
  }
}

function droppedFiles(transfer) {
  // Read the drag data during the drop event, before the browser revokes access.
  const items = Array.from(transfer.items || []).filter((item) => item.kind === "file");
  const entries = items.map((item) =>
    item.getAsEntry?.() || item.webkitGetAsEntry?.() || item.getAsFile?.()).filter(Boolean);
  return readDroppedEntries(entries.length ? entries : Array.from(transfer.files || []));
}

async function* readDroppedEntries(entries) {
  for (const entry of entries) {
    if (entry instanceof File) yield entry;
    else yield* entryFiles(entry);
  }
}

async function readDesktopZip(file, reserve, accept) {
  const storage = await (window.pacsmanDesktop?.prepareZipStorage?.() ?? navigator.storage.getDirectory());
  const directory = await storage.getDirectoryHandle(crypto.randomUUID(), { create: true });
  let nextFile = 0;
  const operations = new Map();
  const writers = new Set();
  let inflatedBytes = 0;
  const unzip = new window.fflate.Unzip(entry => {
    if (entry.name.endsWith("/")) return;
    reserve(0, 1);
    const name = String(++nextFile);
    let handle;
    let writer;
    let chunks = [];
    let buffered = 0;
    entry.ondata = (error, chunk, final) => {
      if (error) throw error;
      if (chunk.length) {
        inflatedBytes += chunk.length;
        chunks.push(chunk);
        buffered += chunk.length;
      }
      if (!final && buffered < 8 * 1024 * 1024) return;
      const bytes = new Blob(chunks);
      chunks = [];
      buffered = 0;
      if (!operations.has(name)) operations.set(name, []);
      operations.get(name).push(async () => {
        handle ??= await directory.getFileHandle(name, { create: true });
        if (!writer) {
          writer = await handle.createWritable();
          writers.add(writer);
        }
        if (bytes.size) await writer.write(bytes);
        if (!final) return;
        await writer.close();
        writers.delete(writer);
        writer = undefined;
        return { name, blob: await handle.getFile() };
      });
    };
    entry.start();
  });
  unzip.register(window.fflate.UnzipInflate);
  try {
    // Accumulate output per entry across reads so typical DICOM files take one write.
    const maxReadSize = 512 * 1024;
    let readSize = 32768;
    for (let offset = 0; offset < file.size;) {
      const bytes = new Uint8Array(await file.slice(offset, offset + readSize).arrayBuffer());
      offset += bytes.length;
      inflatedBytes = 0;
      unzip.push(bytes, offset === file.size);
      const files = [...operations.values()];
      operations.clear();
      for (let start = 0; start < files.length; start += 8) {
        const batch = await Promise.allSettled(files.slice(start, start + 8).map(async writes => {
          let completed;
          for (const write of writes) completed = await write();
          return completed;
        }));
        for (const result of batch) {
          if (result.status === "rejected") throw result.reason;
          const completed = result.value;
          if (completed && !await accept(completed.blob)) await directory.removeEntry(completed.name);
        }
      }
      readSize = inflatedBytes > 8 * 1024 * 1024 ? 32768 : Math.min(readSize * 2, maxReadSize);
    }
  } catch (error) {
    await Promise.allSettled([...writers].map(writer => writer.abort()));
    await storage.removeEntry(directory.name, { recursive: true }).catch(() => {});
    if (error.name === "QuotaExceededError") throw new Error("The ZIP exceeded the available space for temporary DICOM files.");
    throw error;
  }
}

async function fitsInMemoryZip(file) {
  // ZIP64, split archives, and unknown sizes use the disk-backed path.
  const tail = new DataView(await file.slice(Math.max(0, file.size - 65557)).arrayBuffer());
  for (let end = tail.byteLength - 22; end >= 0; end--) {
    if (tail.getUint32(end, true) !== 0x06054b50 ||
        end + 22 + tail.getUint16(end + 20, true) !== tail.byteLength) continue;
    const count = tail.getUint16(end + 10, true);
    const size = tail.getUint32(end + 12, true);
    const offset = tail.getUint32(end + 16, true);
    if (tail.getUint32(end + 4, true) || count > fileLimit || size > 8 * 1024 * 1024 ||
        offset + size !== file.size - tail.byteLength + end) return false;
    const directory = new DataView(await file.slice(offset, offset + size).arrayBuffer());
    let total = 0;
    let cursor = 0;
    for (let i = 0; i < count; i++) {
      if (cursor + 46 > size || directory.getUint32(cursor, true) !== 0x02014b50) return false;
      total += directory.getUint32(cursor + 24, true);
      if (total > 64 * 1024 * 1024) return false;
      cursor += 46 + directory.getUint16(cursor + 28, true) +
        directory.getUint16(cursor + 30, true) + directory.getUint16(cursor + 32, true);
    }
    return cursor === size;
  }
  return false;
}

async function readZip(file, reserve, accept) {
  if (!window.fflate) throw new Error("ZIP support is missing. Install the viewer dependencies and reload.");
  if (window.pacsmanDesktop?.diskBackedZip &&
      (file.size > importLimit || !await fitsInMemoryZip(file))) return readDesktopZip(file, reserve, accept);
  if (file.size > importLimit) throw new Error("The ZIP exceeds the 256 MB import limit.");
  const pending = [];
  const unzip = new window.fflate.Unzip((entry) => {
    if (entry.name.endsWith("/")) return;
    reserve(0, 1);
    const chunks = [];
    entry.ondata = (error, chunk, final) => {
      if (error) throw error;
      reserve(chunk.length, 0);
      if (chunk.length) chunks.push(chunk);
      if (final) pending.push(new Blob(chunks));
    };
    entry.start();
  });
  unzip.register(window.fflate.UnzipInflate);
  const readSize = 256 * 1024;
  for (let offset = 0; offset < file.size; offset += readSize) {
    const chunk = new Uint8Array(await file.slice(offset, offset + readSize).arrayBuffer());
    unzip.push(chunk, offset + chunk.length === file.size);
    for (const blob of pending.splice(0)) await accept(blob);
  }
}

async function readLocalStudies(files, progress = () => {}, onImage = () => {}) {
  const studies = new Map();
  let zipBytes = 0;
  let count = 0;
  let skipped = 0;

  function reserve(size, number) {
    zipBytes += size;
    count += number;
    if (number && (count === 1 || count % 32 === 0)) progress(count);
    if (zipBytes > importLimit) throw new Error("The ZIP data exceeds 256 MiB unpacked. Extract it and open the folder.");
    if (count > fileLimit) throw new Error("This import exceeds 10,000 files. Open a smaller folder or ZIP.");
  }

  async function accept(blob) {
    let data;
    try {
      const parse = async source => window.dicomParser.parseDicom(
        new Uint8Array(await source.arrayBuffer()), { untilTag: "x7fe00010" });
      const headerSize = 16384;
      if (blob.size > headerSize) {
        data = await parse(blob.slice(0, headerSize)).catch(() => undefined);
      }
      if (!data?.elements.x7fe00010) data = await parse(blob);
    } catch {
      skipped++;
      return;
    }
    const study = data.string("x0020000d");
    const series = data.string("x0020000e");
    const sop = data.string("x00080018");
    if (!study || !series || !sop || !data.elements.x7fe00010 ||
        !supportedLocalSyntax.has(data.string("x00020010"))) {
      skipped++;
      return;
    }

    const fields = {
      "0020000D": study, "0020000E": series, "00080018": sop, "00080016": data.string("x00080016"),
      "00201209": data.string("x00201209"),
      "00200011": data.string("x00200011"), "00200013": data.string("x00200013"),
      "00081030": data.string("x00081030"), "0008103E": data.string("x0008103e"),
      "00181030": data.string("x00181030"), "00180015": data.string("x00180015"),
      "00180050": data.string("x00180050"),
      "00080020": data.string("x00080020"), "00280004": data.string("x00280004"),
      "00100010": data.string("x00100010"), "00100020": data.string("x00100020"),
      "00100030": data.string("x00100030"), "00100040": data.string("x00100040"),
      "00101010": data.string("x00101010"), "00080030": data.string("x00080030"),
      "00080080": data.string("x00080080"),
      "00200052": data.string("x00200052"),
      "00080050": data.string("x00080050"), "00080060": data.string("x00080060"),
      "00280008": data.string("x00280008"), "00280010": data.uint16("x00280010"),
      "00280011": data.uint16("x00280011"), "00280100": data.uint16("x00280100"),
    };
    const item = Object.fromEntries(Object.entries(fields).map(([tag, value]) => [tag, { Value: [value] }]));
    item["00080008"] = { Value: data.string("x00080008")?.split("\\") ?? [] };
    for (const tag of ["00200032", "00200037", "00280030", "00281050", "00281051", "00281052", "00281053"]) {
      item[tag] = { Value: data.string("x" + tag)?.split("\\").map(Number) || [] };
    }
    if (!isDisplayImage(item) || studies.get(study)?.has(sop)) {
      skipped++;
      return;
    }
    if (!studies.has(study)) studies.set(study, new Map());
    const image = { ...item, blob };
    studies.get(study).set(sop, image);
    onImage(image);
    return true;
  }

  for await (const file of files) {
    if (/\.zip$/i.test(file.name)) {
      reserve(0, 1);
      await readZip(file, reserve, accept);
    } else {
      reserve(0, 1);
      await accept(file);
    }
  }
  return { studies, skipped, count };
}

