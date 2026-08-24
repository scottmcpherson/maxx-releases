#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const desktopDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const userData = mkdtempSync(path.join(os.tmpdir(), "maxx-renderer-recovery-"));
try {
  const result = spawnSync(
    path.join(desktopDirectory, "node_modules", ".bin", "electron"),
    [".", "--renderer-recovery-smoke", `--browser-smoke-user-data=${userData}`],
    {
      cwd: desktopDirectory,
      encoding: "utf8",
      env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: "true" },
      timeout: 60_000,
    },
  );
  process.stdout.write(result.stdout ?? "");
  process.stderr.write(result.stderr ?? "");
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Renderer recovery smoke exited with status ${String(result.status)}`);
  if (!result.stdout?.includes("MAXX_RENDERER_RECOVERY_SMOKE")) {
    throw new Error("Renderer recovery smoke did not report its terminal result");
  }
} finally {
  rmSync(userData, { recursive: true, force: true });
}
