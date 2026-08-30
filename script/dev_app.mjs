import { constants, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";

function readMarker(markerPath) {
  try {
    return JSON.parse(readFileSync(markerPath, "utf8"));
  } catch {
    return null;
  }
}

export function stageDevelopmentElectronApp({ desktopRoot, stateDirectory, instance, electronExecutable }) {
  if (process.platform !== "darwin") return electronExecutable;

  const sourceApp = path.resolve(path.dirname(electronExecutable), "../..");
  const sourceExecutable = statSync(electronExecutable);
  const iconSource = path.join(desktopRoot, "src-tauri", "icons", "icon.icns");
  const icon = statSync(iconSource);
  const stageRoot = path.join(stateDirectory, "desktop-app");
  const appBundle = path.join(stageRoot, `${instance.desktopName}.app`);
  const stagedExecutable = path.join(appBundle, "Contents", "MacOS", "Electron");
  const markerPath = path.join(stageRoot, "stage.json");
  const marker = {
    stageVersion: 3,
    sourceApp,
    sourceExecutableSize: sourceExecutable.size,
    sourceExecutableModified: sourceExecutable.mtimeMs,
    iconModified: icon.mtimeMs,
    name: instance.desktopName,
    bundleID: instance.desktopBundleID,
  };

  if (existsSync(stagedExecutable) && JSON.stringify(readMarker(markerPath)) === JSON.stringify(marker)) {
    return stagedExecutable;
  }

  rmSync(stageRoot, { recursive: true, force: true });
  mkdirSync(stageRoot, { recursive: true });
  cpSync(sourceApp, appBundle, {
    recursive: true,
    preserveTimestamps: true,
    mode: constants.COPYFILE_FICLONE,
    verbatimSymlinks: true,
  });

  const resources = path.join(appBundle, "Contents", "Resources");
  const plist = path.join(appBundle, "Contents", "Info.plist");
  copyFileSync(iconSource, path.join(resources, "maxx.icns"));
  for (const [key, value] of [
    ["CFBundleDisplayName", instance.desktopName],
    ["CFBundleName", instance.desktopName],
    ["CFBundleIdentifier", instance.desktopBundleID],
    ["CFBundleIconFile", "maxx.icns"],
  ]) {
    execFileSync("/usr/bin/plutil", ["-replace", key, "-string", value, plist]);
  }
  // Customizing Electron's bundle invalidates its original signature. TCC
  // services such as Screen Recording need a valid, bound bundle identity in
  // order to register this labeled development app automatically.
  execFileSync("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", appBundle]);
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", appBundle]);
  writeFileSync(markerPath, `${JSON.stringify(marker, null, 2)}\n`);
  return stagedExecutable;
}
