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

  return { samples, read };
})();

if (typeof document === "undefined" && typeof importScripts === "function") {
  importScripts("../vendor/parser.js");
  onmessage = async ({ data: { id, url, accept } }) => {
    try {
      const response = await fetch(url, { headers: { Accept: accept }, redirect: "error" });
      if (!response.ok) return postMessage({ id, status: response.status });
      const buffer = await response.arrayBuffer();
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
