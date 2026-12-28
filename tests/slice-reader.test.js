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
