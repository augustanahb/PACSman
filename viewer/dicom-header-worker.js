"use strict";

importScripts("../vendor/parser.js", "../vendor/zip.js", "./local-import.js");

self.onmessage = async ({ data: { file, archive } }) => {
  try {
    const result = archive ? await readIndexedEntry(file, archive) : { item: await readFileMetadata(file) };
    self.postMessage(result);
  } catch {
    self.postMessage(null);
  }
};
