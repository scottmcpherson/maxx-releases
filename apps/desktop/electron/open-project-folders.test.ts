import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OpenProjectFolderQueue } from "./open-project-folders.js";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("OpenProjectFolderQueue", () => {
  it("accepts real folders once and drains them in arrival order", () => {
    const root = mkdtempSync(path.join(tmpdir(), "maxx-open-folders-"));
    temporaryDirectories.push(root);
    const first = path.join(root, "first");
    const second = path.join(root, "second");
    mkdirSync(first);
    mkdirSync(second);
    const queue = new OpenProjectFolderQueue();

    expect(queue.add(first)).toBe(true);
    expect(queue.add(first)).toBe(false);
    expect(queue.add(second)).toBe(true);
    expect(queue.take()).toEqual([realpathSync(first), realpathSync(second)]);
    expect(queue.take()).toEqual([]);
  });

  it("rejects files and paths that do not exist", () => {
    const root = mkdtempSync(path.join(tmpdir(), "maxx-open-folders-"));
    temporaryDirectories.push(root);
    const file = path.join(root, "notes.txt");
    writeFileSync(file, "not a project folder");
    const queue = new OpenProjectFolderQueue();

    expect(queue.add(file)).toBe(false);
    expect(queue.add(path.join(root, "missing"))).toBe(false);
    expect(queue.take()).toEqual([]);
  });
});
