// Check the samples and the range the viewer gets for a slice. Synthetic data only.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "..", "viewer", "slice-reader.js"), "utf8");
const types = { Int8Array, Uint8Array, Int16Array, Uint16Array, DataView, WeakMap, Map, Promise, Error };

function load(extra = {}) {
  const context = vm.createContext({ ...types, document: {}, setTimeout: () => 0, clearTimeout() {}, ...extra });
  vm.runInContext(source + "\nthis.sliceReader = sliceReader;", context);
  return context.sliceReader;
}

function dataset(samples, { signed = true, stored = 16, offset = 8, ...tags } = {}) {
  const bytes = new Uint8Array(offset + samples.length * 2);
  const view = new DataView(bytes.buffer);
  samples.forEach((sample, i) => view.setUint16(offset + i * 2, sample & 0xffff, true));
  const text = { x00020010: "1.2.840.10008.1.2.1", x00280004: "MONOCHROME2", ...tags };
  const numbers = { x00280002: 1, x00280010: 1, x00280011: samples.length, x00280100: 16, x00280101: stored,
    x00280102: stored - 1, x00280103: signed ? 1 : 0 };
  return { byteArray: bytes, elements: { x7fe00010: { dataOffset: offset, length: samples.length * 2 } },
    string: tag => text[tag], uint16: tag => numbers[tag], intString: () => undefined };
}

test("samples are read from the bytes of the file, with their range", () => {
  const data = dataset([-1024, 0, 3071, 40]);
  const found = load().samples(data);
  assert.deepStrictEqual([...found.values], [-1024, 0, 3071, 40]);
  assert.deepStrictEqual([found.min, found.max], [-1024, 3071]);
  assert.strictEqual(found.values.buffer, data.byteArray.buffer);
});

test("unused high bits and unaligned samples are cleaned up", () => {
  const reader = load();
  const high = reader.samples(dataset([0xf005, 0x0fff, 0], { signed: false, stored: 12 }));
  assert.deepStrictEqual([[...high.values], high.min, high.max], [[5, 4095, 0], 0, 4095]);
  const odd = reader.samples(dataset([-5, 7], { offset: 9 }));
  assert.deepStrictEqual([[...odd.values], odd.min, odd.max], [[-5, 7], -5, 7]);
});

test("files that need a decoder are left to it", () => {
  assert.strictEqual(load().samples(dataset([1, 2], { x00020010: "1.2.840.10008.1.2.4.90" })), undefined);
  assert.strictEqual(load().samples(dataset([1, 2], { x00280004: "RGB" })), undefined);
});

test("a slice from the reading thread gives the same image as a local read", async () => {
  let worker;
  class Worker { constructor() { worker = this; } postMessage(message) { this.sent = message; } terminate() { this.ended = true; } }
  const reader = load({ Worker });
  const pending = reader.read("http://127.0.0.1/slice", "application/dicom");
  const data = dataset([-9, 12, 4]);
  worker.onmessage({ data: { id: worker.sent.id, status: 200, buffer: data.byteArray.buffer, scan: [-9, 12] } });
  assert.strictEqual((await pending).buffer, data.byteArray.buffer);
  const plain = load().samples(dataset([-9, 12, 4])), scanned = reader.samples(data);
  assert.deepStrictEqual([[...scanned.values], scanned.min, scanned.max], [[...plain.values], plain.min, plain.max]);
});

test("a failed or stopped reading thread rejects every waiting read", async () => {
  let worker;
  class Worker { constructor() { worker = this; } postMessage(message) { this.sent = message; } terminate() { this.ended = true; } }
  const reader = load({ Worker });
  const first = reader.read("a", "b");
  worker.onmessage({ data: { id: worker.sent.id, error: "Failed to fetch" } });
  await assert.rejects(first, /Failed to fetch/);
  const waiting = [reader.read("a", "b"), reader.read("c", "b")], stopped = worker;
  worker.onerror();
  for (const read of waiting) await assert.rejects(read, /stopped/);
  assert.ok(stopped.ended);
  reader.read("a", "b").catch(() => {});
  assert.notStrictEqual(worker, stopped);
});

test("reads of a series run side by side, and a failure of one thread rejects them all", async () => {
  const workers = [];
  class Worker { constructor() { workers.push(this); } postMessage(message) { this.sent = message; } terminate() { this.ended = true; } }
  const reader = load({ Worker });
  const reply = (worker, slices) => worker.onmessage({ data: { id: worker.sent.id, slices } });
  const first = reader.readMany("a", "b"), second = reader.readMany("c", "b");
  assert.deepStrictEqual(workers.map(worker => worker.sent.url), ["a", "c"]);
  // The second answers first, and its thread takes the next read.
  reply(workers[1], ["c"]);
  assert.deepStrictEqual(await second, ["c"]);
  const third = reader.readMany("d", "b");
  assert.deepStrictEqual(workers.map(worker => worker.sent.url), ["a", "d"]);
  workers[0].onerror();
  for (const read of [first, third]) await assert.rejects(read, /stopped/);
  assert.ok(workers.every(worker => worker.ended));
});

test("many files in one reply become shared copies, without those that are missing or need a decoder", () => {
  const files = [dataset([-1024, 3071]), undefined, dataset([1, 2], { x00020010: "1.2.840.10008.1.2.4.70" }), dataset([5, 7], { offset: 9 })];
  const size = file => file?.byteArray.byteLength ?? 0;
  const reply = new Uint8Array(files.reduce((sum, file) => sum + 4 + size(file), 0));
  let at = 0;
  for (const file of files) {
    new DataView(reply.buffer).setUint32(at, size(file), true);
    if (file) reply.set(file.byteArray, at + 4);
    at += 4 + size(file);
  }
  const parsed = [];
  const reader = load({ crossOriginIsolated: true, SharedArrayBuffer, Uint8Array });
  const present = files.filter(Boolean);
  const slices = reader.copySlices(reply.buffer, bytes => {
    const file = present[parsed.length];
    parsed.push(bytes);
    assert.deepStrictEqual(bytes, file.byteArray);
    return { ...file, byteArray: bytes, floatString: tag => ({ x00281053: 2, x00281052: -10 })[tag] };
  });
  assert.deepStrictEqual([...slices].map(slice => slice && [...slice.pixels]), [[-1024, 3071], undefined, undefined, [5, 7]]);
  assert.ok(slices[0].pixels.buffer instanceof SharedArrayBuffer);
  assert.deepStrictEqual([slices[0].slope, slices[0].intercept, slices[0].minPixelValue, slices[0].maxPixelValue], [2, -10, -1024, 3071]);
});
