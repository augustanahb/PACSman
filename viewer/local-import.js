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

// Files in this folder stay on disk and are removed the next time PACSman starts.
async function createImportFolder() {
  const storage = await (window.pacsmanDesktop?.prepareZipStorage?.() ?? navigator.storage.getDirectory());
  const folderName = crypto.randomUUID();
  // Held until this window closes, so other windows leave the folder alone.
  if (navigator.locks) {
    await new Promise(held => void navigator.locks.request("pacsman-import-" + folderName, () => {
      held();
      return new Promise(() => {});
    }));
  }
  const directory = await storage.getDirectoryHandle(folderName, { create: true });
  return { directory, remove: () => storage.removeEntry(folderName, { recursive: true }).catch(() => {}) };
}

async function readDesktopZip(file, reserve, accept) {
  const { directory, remove } = await createImportFolder();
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
    await remove();
    if (error.name === "QuotaExceededError") throw new Error("The ZIP exceeded the available space for temporary DICOM files.");
    throw error;
  }
}

async function zipDirectory(file) {
  const tail = new DataView(await file.slice(Math.max(0, file.size - 65557)).arrayBuffer());
  for (let end = tail.byteLength - 22; end >= 0; end--) {
    if (tail.getUint32(end, true) !== 0x06054b50 ||
        end + 22 + tail.getUint16(end + 20, true) !== tail.byteLength) continue;
    const count = tail.getUint16(end + 10, true);
    const size = tail.getUint32(end + 12, true);
    const offset = tail.getUint32(end + 16, true);
    if (tail.getUint32(end + 4, true) || count > fileLimit || size > 8 * 1024 * 1024 ||
        offset + size !== file.size - tail.byteLength + end) return null;
    const directory = new DataView(await file.slice(offset, offset + size).arrayBuffer());
    const entries = [];
    let cursor = 0;
    for (let i = 0; i < count; i++) {
      if (cursor + 46 > size || directory.getUint32(cursor, true) !== 0x02014b50) return null;
      const flags = directory.getUint16(cursor + 8, true);
      const method = directory.getUint16(cursor + 10, true);
      const compressed = directory.getUint32(cursor + 20, true);
      const length = directory.getUint32(cursor + 24, true);
      const nameLength = directory.getUint16(cursor + 28, true);
      const local = directory.getUint32(cursor + 42, true);
      const nameEnd = cursor + 46 + nameLength;
      if (nameEnd > size || flags & 1 || ![0, 8].includes(method) || local + 30 + compressed > offset ||
          length === 0xffffffff || (method === 0 && length !== compressed)) return null;
      if (nameLength && directory.getUint8(nameEnd - 1) !== 47) {
        entries.push({ local, compressed, length, method, limit: offset });
      }
      cursor = nameEnd + directory.getUint16(cursor + 30, true) + directory.getUint16(cursor + 32, true);
    }
    return cursor === size ? entries : null;
  }
  return null;
}

function extractLocalMetadata(data) {
  const study = data.string("x0020000d");
  const series = data.string("x0020000e");
  const sop = data.string("x00080018");
  if (!study || !series || !sop || !data.elements.x7fe00010 ||
      !supportedLocalSyntax.has(data.string("x00020010"))) {
    return null;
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
  return item;
}

// Works for every DICOM file, including those that PACSman cannot display.
function studyUid(bytes) {
  return globalThis.dicomParser.parseDicom(bytes, { untilTag: "x0020000d" }).string("x0020000d");
}

// Yields the files opened from Windows, then the rest of their studies from the same folders.
async function* readOpenedFiles(opened, desktop, onUnreadable) {
  const folder = desktop.diskBackedZip ? await createImportFolder() : undefined;
  const read = async (id, limit) => new Uint8Array(await desktop.readOpenedFile(id, limit));
  const store = async (id, bytes) => {
    if (!folder) return new File([bytes], String(id));
    const handle = await folder.directory.getFileHandle(String(id), { create: true });
    const writer = await handle.createWritable();
    await writer.write(bytes);
    await writer.close();
    return handle.getFile();
  };
  async function* inBatches(files, load) {
    for (let start = 0; start < files.length; start += 8) {
      const batch = await Promise.all(files.slice(start, start + 8).map(load));
      for (const file of batch) if (file) yield file;
    }
  }
  try {
    const studies = new Set();
    yield* inBatches(opened, async ({ id }) => {
      const bytes = await read(id);
      try { studies.add(studyUid(bytes)); }
      catch { /* The import reports files that it cannot use. */ }
      return store(id, bytes);
    });
    studies.delete(undefined);
    if (!studies.size) return;
    yield* inBatches(await desktop.filesBeside(), async ({ id, dicom }) => {
      let bytes;
      try {
        if (!dicom) throw new Error("Unreadable file.");
        const uid = await read(id, 16384).then(studyUid).catch(async () => {
          // The header can be longer than the part that was read.
          bytes = await read(id);
          return studyUid(bytes);
        });
        if (!studies.has(uid)) return;
        bytes ??= await read(id);
      } catch {
        onUnreadable();
        return;
      }
      return store(id, bytes);
    });
  } catch (error) {
    await folder?.remove();
    throw error;
  }
}

function parseLocalHeader(bytes) {
  return globalThis.dicomParser.parseDicom(bytes, { untilTag: "x7fe00010" });
}

async function readArchivePayload(source, entry) {
    if (entry.method === 0) return source;
    const stream = source.stream().pipeThrough(new DecompressionStream("deflate-raw"));
    let size = 0;
    const bounded = stream.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        size += chunk.length;
        if (size > entry.length) throw new Error("ZIP entry exceeds its declared length.");
        controller.enqueue(chunk);
      },
    }));
    const blob = await new Response(bounded).blob();
    if (size !== entry.length) throw new Error("Incomplete ZIP entry.");
    return blob;
}

async function readIndexedEntry(file, entry) {
  const chunkSize = 16 * 1024;
  const prefix = new Uint8Array(await file.slice(entry.local, entry.local + chunkSize).arrayBuffer());
  const local = new DataView(prefix.buffer);
  if (local.getUint32(0, true) !== 0x04034b50 || local.getUint16(8, true) !== entry.method) return null;
  const headerLength = 30 + local.getUint16(26, true) + local.getUint16(28, true);
  const start = entry.local + headerLength;
  if (start + entry.compressed > entry.limit) return null;
  const source = file.slice(start, start + entry.compressed);
  const chunks = [];
  const inflater = entry.method === 8 ? new globalThis.fflate.Inflate(chunk => {
    if (chunk.length) chunks.push(chunk);
  }) : null;
  let offset = 0;
  // Large metadata sequences are uncommon. Fall back to a full read for those entries.
  while (offset < entry.compressed && offset < 128 * 1024) {
    const bytes = offset === 0 && headerLength < prefix.length
      ? prefix.subarray(headerLength, headerLength + entry.compressed)
      : new Uint8Array(await source.slice(offset, offset + chunkSize).arrayBuffer());
    offset += bytes.length;
    if (inflater) inflater.push(bytes, offset === entry.compressed);
    else chunks.push(bytes);
    try {
      const data = parseLocalHeader(new Uint8Array(await new Blob(chunks).arrayBuffer()));
      if (data.elements.x7fe00010) return { item: extractLocalMetadata(data), start };
    } catch {
      // Some DICOM headers span multiple compressed chunks.
    }
  }
  if (offset >= entry.compressed) return null;
  const data = parseLocalHeader(new Uint8Array(await (await readArchivePayload(source, entry)).arrayBuffer()));
  return data.elements.x7fe00010 ? { item: extractLocalMetadata(data), start } : null;
}

async function readIndexedZip(file, entries, reserve, accept, pool) {
  for (let offset = 0; offset < entries.length; offset += 12) {
    const batch = entries.slice(offset, offset + 12);
    reserve(0, batch.length);
    const headers = await Promise.all(batch.map(entry => (pool ? pool.parse(file, entry) : readIndexedEntry(file, entry)).catch(() => null)));
    for (let index = 0; index < headers.length; index++) {
      const header = headers[index];
      const entry = batch[index];
      const archive = header && { item: header.item,
        read: () => readArchivePayload(file.slice(header.start, header.start + entry.compressed), entry) };
      await accept(null, archive);
    }
  }
}

async function readZip(file, reserve, accept, pool) {
  if (!window.fflate) throw new Error("ZIP support is missing. Install the viewer dependencies and reload.");
  if (window.pacsmanDesktop?.diskBackedZip) {
    const entries = typeof DecompressionStream === "function" ? await zipDirectory(file) : null;
    if (entries) return readIndexedZip(file, entries, reserve, accept, pool);
    return readDesktopZip(file, reserve, accept);
  }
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

async function readFileMetadata(blob) {
  const parse = async source => parseLocalHeader(new Uint8Array(await source.arrayBuffer()));
  const headerSize = 16384;
  let data;
  if (blob.size > headerSize) data = await parse(blob.slice(0, headerSize)).catch(() => undefined);
  if (!data?.elements.x7fe00010) data = await parse(blob);
  return extractLocalMetadata(data);
}

function createHeaderPool(workerCount) {
  const workers = [];
  const queue = [];
  function dispatch() {
    for (const entry of workers) {
      if (!queue.length) break;
      if (entry.task) continue;
      entry.task = queue.shift();
      entry.worker.postMessage(entry.task.input);
    }
  }
  let failed = false;
  function rejectQueue() {
    failed = true;
    for (const worker of workers) {
      worker.task?.reject(new Error("DICOM worker unavailable."));
      worker.worker.terminate();
    }
    for (const task of queue.splice(0)) task.reject(new Error("DICOM worker unavailable."));
  }
  try {
    for (let index = 0; index < workerCount; index++) {
      const worker = new Worker("./viewer/dicom-header-worker.js");
      const entry = { worker };
      worker.onmessage = event => {
        entry.task.resolve(event.data);
        entry.task = undefined;
        dispatch();
      };
      worker.onerror = rejectQueue;
      workers.push(entry);
    }
  } catch {
    rejectQueue();
    return null;
  }
  return {
    parse(file, archive) {
      const local = () => archive ? readIndexedEntry(file, archive) : readFileMetadata(file).then(item => ({ item }));
      if (failed) return local();
      return new Promise((resolve, reject) => {
        queue.push({ input: { file, archive }, resolve, reject });
        dispatch();
      }).catch(local);
    },
    close: rejectQueue,
  };
}

async function readLocalStudies(files, progress = () => {}, onImage = () => {}, workerCount = 0) {
  const pool = workerCount > 0 && typeof Worker === "function" ? createHeaderPool(workerCount) : null;
  const studies = new Map();
  let zipBytes = 0;
  let count = 0;
  let skipped = 0;

  function reserve(size, number) {
    zipBytes += size;
    const previous = count;
    count += number;
    if (number && (!previous || Math.floor(count / 32) > Math.floor(previous / 32))) progress(count);
    if (zipBytes > importLimit) throw new Error("The ZIP data exceeds 256 MiB unpacked. Extract it and open the folder.");
    if (count > fileLimit) throw new Error("This import exceeds 10,000 files. Open a smaller folder or ZIP.");
  }

  async function accept(blob, archived, pendingHeader) {
    if (!blob && !archived?.item) {
      skipped++;
      return;
    }
    let item = archived?.item;
    if (blob) {
      try { item = pendingHeader ? (await pendingHeader)?.item : pool ? (await pool.parse(blob))?.item : await readFileMetadata(blob); }
      catch { item = await readFileMetadata(blob).catch(() => null); }
    }
    const study = dicomValue(item ?? {}, "0020000D");
    const sop = dicomValue(item ?? {}, "00080018");
    if (!item || !isDisplayImage(item) || studies.get(study)?.has(sop)) {
      skipped++;
      return;
    }
    if (!studies.has(study)) studies.set(study, new Map());
    const image = { ...item, blob, archiveRead: archived?.read };
    studies.get(study).set(sop, image);
    onImage(image);
    return true;
  }

  const pendingFiles = [];
  async function flushFiles() {
    for (const { file, header } of pendingFiles.splice(0)) await accept(file, null, header);
  }
  try {
    for await (const file of files) {
      if (/\.zip$/i.test(file.name)) {
        await flushFiles();
        reserve(0, 1);
        await readZip(file, reserve, accept, pool);
      } else {
        reserve(0, 1);
        if (!pool) await accept(file);
        else {
          pendingFiles.push({ file, header: pool.parse(file).catch(() => null) });
          if (pendingFiles.length >= workerCount * 2) await flushFiles();
        }
      }
    }
    await flushFiles();
  } finally {
    pool?.close();
  }
  return { studies, skipped, count };
}

