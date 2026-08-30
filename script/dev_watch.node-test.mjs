import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSourceChangeGate } from "./dev_watch.mjs";

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "maxx-dev-watch-"));
  const sources = path.join(root, "sources");
  mkdirSync(sources);
  const rust = path.join(sources, "main.rs");
  const ignored = path.join(sources, "notes.txt");
  const manifest = path.join(root, "Cargo.toml");
  writeFileSync(rust, "fn main() {}\n");
  writeFileSync(ignored, "initial\n");
  writeFileSync(manifest, "[package]\nname = \"fixture\"\n");
  const gate = createSourceChangeGate([
    { directory: sources, extensions: [".rs"] },
    { file: manifest },
  ]);
  return { root, rust, ignored, manifest, gate };
}

test("filename-less or duplicate watcher events do not report a source change", () => {
  const current = fixture();
  try {
    assert.equal(current.gate.consumeChange(), false);
    assert.equal(current.gate.consumeChange(), false);
  } finally {
    rmSync(current.root, { recursive: true, force: true });
  }
});

test("only relevant content changes pass the source-change gate", () => {
  const current = fixture();
  try {
    writeFileSync(current.ignored, "changed\n");
    assert.equal(current.gate.consumeChange(), false);

    writeFileSync(current.rust, "fn main() { println!(\"changed\"); }\n");
    assert.equal(current.gate.consumeChange(), true);
    assert.equal(current.gate.consumeChange(), false);

    writeFileSync(current.manifest, "[package]\nname = \"changed\"\n");
    assert.equal(current.gate.consumeChange(), true);
  } finally {
    rmSync(current.root, { recursive: true, force: true });
  }
});

test("rewriting identical source content does not restart the app", () => {
  const current = fixture();
  try {
    writeFileSync(current.rust, "fn main() {}\n");
    assert.equal(current.gate.consumeChange(), false);
  } finally {
    rmSync(current.root, { recursive: true, force: true });
  }
});
