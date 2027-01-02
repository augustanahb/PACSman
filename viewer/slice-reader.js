"use strict";

// Slices are fetched and scanned on a worker thread, so that the thread which follows the mouse wheel does not
// have to. The samples are never changed: the image is shown from the bytes of the file.
const sliceReader = (() => {
  // Lowest and highest sample of each buffer the worker scanned.
  const scans = new WeakMap();

  function pixelRange(values) {
    let min = values[0], max = min;
    for (let i = 1; i < values.length; i++) {
      const value = values[i];
      if (value < min) min = value;
      else if (value > max) max = value;
    }
    return [min, max];
  }

  // The samples of an uncompressed grayscale file, or undefined if it needs a decoder.
  function samples(data) {
    const syntax = data?.string("x00020010");
    if (syntax !== "1.2.840.10008.1.2" && syntax !== "1.2.840.10008.1.2.1") return;
    const photometric = data.string("x00280004");
    const rows = data.uint16("x00280010");
    const columns = data.uint16("x00280011");
    const allocated = data.uint16("x00280100");
    const stored = data.uint16("x00280101");
    const representation = data.uint16("x00280103");
    const pixels = data.elements.x7fe00010;
    const count = rows * columns;
    const byteCount = count * allocated / 8;
    if ((photometric !== "MONOCHROME1" && photometric !== "MONOCHROME2") ||
        data.uint16("x00280002") !== 1 || (data.intString("x00280008") ?? 1) !== 1 ||
        (allocated !== 8 && allocated !== 16) || !(stored > 0 && stored <= allocated) ||
        data.uint16("x00280102") !== stored - 1 || (representation !== 0 && representation !== 1) ||
        !pixels || pixels.encapsulatedPixelData || !Number.isSafeInteger(count) || count <= 0 ||
        (pixels.length !== byteCount && pixels.length !== byteCount + (byteCount % 2)) ||
        pixels.dataOffset + pixels.length > data.byteArray.byteLength ||
        data.elements.x00283000 || data.elements.x00283010 ||
        !["", "LINEAR"].includes(data.string("x00281056") ?? "")) return;
    const signed = representation === 1;
    const offset = data.byteArray.byteOffset + pixels.dataOffset;
    const PixelArray = allocated === 8 ? (signed ? Int8Array : Uint8Array) : signed ? Int16Array : Uint16Array;
    // Read the samples where they lie in the file. A copy would double the memory of every slice.
    let values = offset % PixelArray.BYTES_PER_ELEMENT ? undefined
      : new PixelArray(data.byteArray.buffer, offset, count);
    let min = Infinity, max = -Infinity;
    if (values) [min, max] = scans.get(data.byteArray.buffer) ?? pixelRange(values);
    const lowest = signed ? -(2 ** (stored - 1)) : 0;
    const highest = 2 ** (signed ? stored - 1 : stored) - 1;
    if (!values || min < lowest || max > highest) {
      // Unaligned samples, or other data in the unused high bits.
      const raw = new DataView(data.byteArray.buffer, offset, byteCount);
      const unused = 32 - stored;
      values = new PixelArray(count);
      for (let i = 0; i < count; i++) {
        const sample = allocated === 8 ? raw.getUint8(i) : raw.getUint16(i * 2, true);
        values[i] = signed ? sample << unused >> unused : sample << unused >>> unused;
      }
      [min, max] = pixelRange(values);
    }
    return { values, min, max, rows, columns, photometric };
  }

  // How the samples of a file are shown.
  function scales(data, { min, max, photometric }) {
    const slope = data.floatString("x00281053") || 1;
    const intercept = data.floatString("x00281052") || 0;
    const center = data.floatString("x00281050");
    const width = data.floatString("x00281051");
    const windowed = Number.isFinite(center) && width > 0;
    return {
      slope, intercept, minPixelValue: min, maxPixelValue: max,
      windowCenter: windowed ? center : (min + max) * slope / 2 + intercept,
      windowWidth: windowed ? width : Math.max(1, Math.abs((max - min) * slope)),
      invert: photometric === "MONOCHROME1",
    };
  }

  // The files of a reply that holds each one after its length. A length of 0 stands for a file that is missing.
  function* split(buffer) {
    const view = new DataView(buffer);
    for (let start = 0; start < buffer.byteLength;) {
      const end = start + 4 + view.getUint32(start, true);
      // Each file gets its own buffer, because samples can only be read in place from an even address.
      yield end > start + 4 ? buffer.slice(start + 4, end) : undefined;
      start = end;
    }
  }

  // Copies of the samples in many files, in memory that other threads can read. Files that need a decoder are left out.
  function copySlices(buffer, parse) {
    return Array.from(split(buffer), file => {
      if (!file) return;
      try {
        const data = parse(new Uint8Array(file));
        const found = samples(data);
        if (!found) return;
        const { values } = found;
        const shared = globalThis.crossOriginIsolated && typeof SharedArrayBuffer === "function";
        const pixels = shared ? new values.constructor(new SharedArrayBuffer(values.byteLength)) : new values.constructor(values.length);
        pixels.set(values);
        const text = Object.fromEntries(["x00281052", "x00281053"].map(tag => [tag, data.string(tag)]));
        return { pixels, text, ...scales(data, found) };
      } catch { /* The viewer reads a damaged file on its own and reports it. */ }
    });
  }

  // Threads that read a whole series, several at once on a PC with cores to spare.
  let manyWorkers = [], manyIdle;
  const manyWaiting = new Map();

  function stopMany() {
    clearTimeout(manyIdle);
    for (const { worker } of manyWorkers) worker.terminate();
    manyWorkers = [];
    for (const { reject } of manyWaiting.values()) reject(Error("The slice reader stopped."));
    manyWaiting.clear();
  }

  function freeManyWorker() {
    let reader = manyWorkers.find(({ busy }) => !busy);
    if (reader) return reader;
    reader = { worker: new Worker("./viewer/slice-reader.js"), busy: 0 };
    manyWorkers.push(reader);
    reader.worker.onmessage = ({ data: { id, error, slices } }) => {
      const request = manyWaiting.get(id);
      manyWaiting.delete(id);
      reader.busy--;
      if (!manyWaiting.size) {
        clearTimeout(manyIdle);
        manyIdle = setTimeout(stopMany, 10000);
      }
      if (error) request?.reject(Error(error));
      else request?.resolve(slices);
    };
    reader.worker.onerror = stopMany;
    return reader;
  }

  // Resolves with what copySlices returns. Has its own threads, so that scrolling never waits for a whole series.
  function readMany(url, accept) {
    clearTimeout(manyIdle);
    const reader = freeManyWorker();
    reader.busy++;
    return new Promise((resolve, reject) => {
      const id = ++serial;
      manyWaiting.set(id, { resolve, reject });
      reader.worker.postMessage({ id, url, accept, many: true });
    });
  }

  let worker, idle, serial = 0;
  const waiting = new Map();

  function stop() {
    clearTimeout(idle);
    worker?.terminate();
    worker = undefined;
    for (const { reject } of waiting.values()) reject(Error("The slice reader stopped."));
    waiting.clear();
  }

  // Resolves with { status, buffer }. Rejects if the file could not be fetched.
  function read(url, accept) {
    clearTimeout(idle);
    if (!worker) {
      worker = new Worker("./viewer/slice-reader.js");
      worker.onmessage = ({ data: { id, error, status, buffer, scan } }) => {
        const request = waiting.get(id);
        waiting.delete(id);
        // An idle thread only takes up memory.
        if (!waiting.size) {
          clearTimeout(idle);
          idle = setTimeout(stop, 10000);
        }
        if (!request) return;
        if (error) return request.reject(Error(error));
        if (scan) scans.set(buffer, scan);
        request.resolve({ status, buffer });
      };
      worker.onerror = stop;
    }
    return new Promise((resolve, reject) => {
      const id = ++serial;
      waiting.set(id, { resolve, reject });
      worker.postMessage({ id, url, accept });
    });
  }

  return { samples, scales, copySlices, read, readMany };
})();

if (typeof document === "undefined" && typeof importScripts === "function") {
  importScripts("../vendor/parser.js");
  onmessage = async ({ data: { id, url, accept, many } }) => {
    try {
      const response = await fetch(url, { headers: { Accept: accept }, redirect: "error" });
      if (!response.ok) return postMessage({ id, status: response.status, error: many && "HTTP " + response.status });
      const buffer = await response.arrayBuffer();
      if (many) {
        const slices = sliceReader.copySlices(buffer, bytes => dicomParser.parseDicom(bytes));
        return postMessage({ id, slices }, slices.flatMap(slice =>
          slice?.pixels.buffer instanceof ArrayBuffer ? [slice.pixels.buffer] : []));
      }
      let scan;
      try {
        const found = sliceReader.samples(dicomParser.parseDicom(new Uint8Array(buffer)));
        // Samples that had to be cleaned up are no longer the bytes of the file, so the viewer handles those.
        if (found?.values.buffer === buffer) scan = [found.min, found.max];
      } catch { /* The viewer reports a damaged file. */ }
      // Handed over, not copied or shared, so nothing of the slice stays behind on this thread.
      postMessage({ id, status: response.status, buffer, scan }, [buffer]);
    } catch (error) {
      postMessage({ id, error: String(error?.message ?? error) });
    }
  };
}
