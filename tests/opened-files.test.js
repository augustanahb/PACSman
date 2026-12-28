// Check which files are opened together with one from File Explorer. Synthetic data only.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "..", "viewer", "local-import.js"), "utf8");
// Each synthetic file is its study UID. A header longer than the first read is marked with "long:".
const dicomParser = { parseDicom(bytes) {
  const text = Buffer.from(bytes).toString();
  if (text === "long:") throw Error("The header is cut off.");
  if (text === "damaged") throw Error("Not readable.");
  return { string: () => text.replace("long:", "") };
} };
const context = vm.createContext({ dicomParser, Set, Uint8Array, File, Error, Promise });
vm.runInContext(source + "\nthis.readOpenedFiles = readOpenedFiles;", context);

async function open(contents, beside) {
  let unreadable = 0;
  const desktop = {
    diskBackedZip: false,
    filesBeside: async () => beside,
    async readOpenedFile(id, limit) {
      if (contents[id] === undefined) throw Error("Locked.");
      const text = limit && contents[id].startsWith("long:") ? "long:" : contents[id];
      return new TextEncoder().encode(text).buffer;
    },
  };
  const names = [];
  for await (const file of context.readOpenedFiles([{ id: 0, dicom: true }], desktop, () => { unreadable++; })) names.push(file.name);
  return { names, unreadable };
}
const listed = (count, dicom = true) => Array.from({ length: count }, (_, i) => ({ id: i + 1, dicom }));

test("the rest of the study is opened, also with long headers, and other studies are not", async () => {
  assert.deepStrictEqual(await open(["1.2", "1.2", "1.3", "long:1.2", "long:1.3", "1.2"], listed(5)),
    { names: ["0", "1", "3", "5"], unreadable: 0 });
});

test("files that cannot be read are counted, not silently left out", async () => {
  assert.deepStrictEqual(await open(["1.2", undefined, "damaged", "1.2"], [...listed(3), { id: 4, dicom: null }]),
    { names: ["0", "3"], unreadable: 3 });
});

test("a file without a study is opened alone", async () => {
  assert.deepStrictEqual(await open(["damaged", "1.2"], listed(1)), { names: ["0"], unreadable: 0 });
});
