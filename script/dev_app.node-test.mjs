import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { stageDevelopmentElectronApp } from "./dev_app.mjs";

test("macOS development apps use an isolated labeled bundle", { skip: process.platform !== "darwin" }, () => {
  const root = mkdtempSync(path.join(tmpdir(), "maxx-dev-app-"));
  try {
    const desktopRoot = path.join(root, "desktop");
    const sourceApp = path.join(root, "Electron.app");
    const sourceExecutable = path.join(sourceApp, "Contents", "MacOS", "Electron");
    mkdirSync(path.dirname(sourceExecutable), { recursive: true });
    mkdirSync(path.join(sourceApp, "Contents", "Resources"), { recursive: true });
    mkdirSync(path.join(sourceApp, "Contents", "Frameworks", "Example.framework", "Versions", "A"), { recursive: true });
    symlinkSync("A", path.join(sourceApp, "Contents", "Frameworks", "Example.framework", "Versions", "Current"));
    mkdirSync(path.join(desktopRoot, "src-tauri", "icons"), { recursive: true });
    writeFileSync(sourceExecutable, "#!/bin/sh\n");
    chmodSync(sourceExecutable, 0o755);
    writeFileSync(path.join(desktopRoot, "src-tauri", "icons", "icon.icns"), "icon");
    writeFileSync(path.join(sourceApp, "Contents", "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleDisplayName</key><string>Electron</string>
<key>CFBundleName</key><string>Electron</string>
<key>CFBundleIdentifier</key><string>com.github.Electron</string>
<key>CFBundleIconFile</key><string>electron.icns</string>
</dict></plist>\n`);

    const instance = {
      desktopName: "Maxx - mobile-chat-perf",
      desktopBundleID: "com.maxx.desktop.dev.wa68fd090",
    };
    const staged = stageDevelopmentElectronApp({
      desktopRoot,
      stateDirectory: path.join(root, ".maxx-dev"),
      instance,
      electronExecutable: sourceExecutable,
    });
    const plist = path.resolve(path.dirname(staged), "..", "Info.plist");
    assert.equal(execFileSync("/usr/bin/plutil", ["-extract", "CFBundleDisplayName", "raw", plist], { encoding: "utf8" }).trim(), instance.desktopName);
    assert.equal(execFileSync("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", plist], { encoding: "utf8" }).trim(), instance.desktopBundleID);
    assert.equal(readlinkSync(path.join(path.dirname(staged), "..", "Frameworks", "Example.framework", "Versions", "Current")), "A");
    assert.equal(stageDevelopmentElectronApp({ desktopRoot, stateDirectory: path.join(root, ".maxx-dev"), instance, electronExecutable: sourceExecutable }), staged);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
