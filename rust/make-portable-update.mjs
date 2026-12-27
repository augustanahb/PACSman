import { createHash, createPrivateKey, sign } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const [from, to, baseFile, targetFile, outputDirectory] = process.argv.slice(2);
const validVersion = value => /^\d+\.\d+\.\d+$/.test(value ?? "");
const installer = from === "--installer";
const companion = from === "--companion";
const fullPackage = installer || companion;
if ((!fullPackage && !validVersion(from)) || !validVersion(to) || !targetFile || !outputDirectory ||
    (!fullPackage && !baseFile)) {
  throw Error("Expected source version, target version, source EXE, target EXE, and output directory.");
}
const privateKey = createPrivateKey({
  key: Buffer.from(readFileSync(0, "utf8").trim(), "base64"), format: "der", type: "pkcs8",
});
const target = readFileSync(targetFile);
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
if (fullPackage) {
  const prefix = join(outputDirectory, companion ? "PACSman-Companion" : "PACSman-Windows-x64-Setup");
  const metadata = { version: to, sha256: sha256(target), size: target.length };
  if (companion) metadata.product = "PACSman-Companion";
  const manifest = Buffer.from(JSON.stringify(metadata));
  mkdirSync(outputDirectory, { recursive: true });
  writeFileSync(prefix + ".json", manifest);
  writeFileSync(prefix + ".sig", sign(null, manifest, privateKey));
  process.exit(0);
}
const base = readFileSync(baseFile);
const gear = Uint32Array.from({ length: 256 }, (_, byte) => {
  const hash = createHash("sha256").update(Uint8Array.of(byte)).digest();
  return hash.readUInt32LE();
});

// Boundaries depend on the bytes so unchanged regions can be reused after offsets shift.
function* chunks(bytes) {
  let offset = 0;
  while (offset < bytes.length) {
    let hash = 0;
    const limit = Math.min(offset + 65536, bytes.length);
    let end = Math.min(offset + 4096, limit);
    for (; end < limit; end++) {
      hash = ((hash << 1) + gear[bytes[end]]) >>> 0;
      if ((hash & 16383) === 0) {
        end++;
        break;
      }
    }
    yield { offset, bytes: bytes.subarray(offset, end) };
    offset = end;
  }
}

const oldChunks = new Map();
for (const chunk of chunks(base)) oldChunks.set(sha256(chunk.bytes), chunk.offset);
const instructions = [];
for (const chunk of chunks(target)) {
  const offset = oldChunks.get(sha256(chunk.bytes));
  const header = Buffer.alloc(8);
  header.writeUInt32LE(offset ?? 0xffffffff, 0);
  header.writeUInt32LE(chunk.bytes.length, 4);
  instructions.push(header);
  if (offset === undefined) instructions.push(chunk.bytes);
}
const patch = gzipSync(Buffer.concat(instructions));
if (patch.length >= target.length) {
  throw Error("Incremental download is larger than the full EXE.");
}
const manifest = Buffer.from(JSON.stringify({
  from, to, base_sha256: sha256(base), patch_sha256: sha256(patch), exe_sha256: sha256(target), size: target.length,
}));
mkdirSync(outputDirectory, { recursive: true });
const prefix = join(outputDirectory, `PACSman-from-${from}`);
writeFileSync(prefix + ".json", manifest);
writeFileSync(prefix + ".sig", sign(null, manifest, privateKey));
writeFileSync(prefix + ".patch.gz", patch);
console.log(`Incremental update ${patch.length} bytes, full EXE ${target.length} bytes.`);
