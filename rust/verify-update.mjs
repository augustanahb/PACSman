// Checks that signed update files verify against the public key built into the app.
import { createPublicKey, verify } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const directory = process.argv[2];
const source = readFileSync(new URL("./src/updates.rs", import.meta.url), "utf8");
const block = source.match(/const PUBLIC_KEY: \[u8; 32\] = \[([^\]]+)\]/)?.[1];
const bytes = block?.match(/0x[0-9a-f]{2}/gi)?.map(Number);
if (bytes?.length !== 32) throw Error("Could not read the public key from updates.rs.");
const key = createPublicKey({
  key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(bytes)]),
  format: "der", type: "spki",
});
const manifests = readdirSync(directory).filter(name => name.endsWith(".json"));
if (manifests.length !== 3) throw Error("Expected a portable, an installer and a Companion manifest.");
for (const name of manifests) {
  const signature = readFileSync(join(directory, name.replace(/\.json$/, ".sig")));
  if (!verify(null, readFileSync(join(directory, name)), key, signature)) {
    throw Error(`${name} is not signed with the key the app trusts.`);
  }
  console.log(`Verified ${name}`);
}
