import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

function collectFiles(entry, files) {
  if (entry.file) {
    if (existsSync(entry.file)) files.push(entry.file);
    return;
  }
  if (!existsSync(entry.directory)) return;
  for (const item of readdirSync(entry.directory, { withFileTypes: true })) {
    const itemPath = path.join(entry.directory, item.name);
    if (item.isDirectory()) {
      collectFiles({ ...entry, directory: itemPath }, files);
    } else if (
      item.isFile()
      && entry.extensions.some((extension) => item.name.endsWith(extension))
    ) {
      files.push(itemPath);
    }
  }
}

export function fingerprintSources(entries) {
  const files = [];
  for (const entry of entries) collectFiles(entry, files);
  files.sort();

  const hash = createHash("sha256");
  for (const file of files) {
    const content = readFileSync(file);
    hash.update(String(Buffer.byteLength(file)));
    hash.update(":");
    hash.update(file);
    hash.update(":");
    hash.update(String(content.byteLength));
    hash.update(":");
    hash.update(content);
  }
  return hash.digest("hex");
}

export function createSourceChangeGate(entries) {
  let fingerprint = fingerprintSources(entries);
  return {
    consumeChange() {
      const next = fingerprintSources(entries);
      if (next === fingerprint) return false;
      fingerprint = next;
      return true;
    },
  };
}
