import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stageDevelopmentElectronApp } from "./dev_app.mjs";
import { devInstanceEnvironment, loadDevInstance } from "./dev_instance.mjs";
import { processAlive, inspectProcess, ownsDevelopmentState, reclaimStaleServices } from "./dev_process.mjs";
import { createSourceChangeGate } from "./dev_watch.mjs";
import { createSafeOutput } from "./safe_output.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const desktopRoot = path.join(root, "apps", "desktop");
const stateDirectory = path.join(root, ".maxx-dev");
const statePath = path.join(stateDirectory, "state.json");
const electronBinary = path.join(desktopRoot, "node_modules", ".bin", "electron");
const tscBinary = path.join(desktopRoot, "node_modules", ".bin", "tsc");
const viteBinary = path.join(desktopRoot, "node_modules", ".bin", "vite");
const serviceWrapper = path.join(root, "script", "dev_service.mjs");
const instance = loadDevInstance(root);
const developmentEnvironment = devInstanceEnvironment(instance);
const stdout = createSafeOutput(process.stdout);
const stderr = createSafeOutput(process.stderr);
const mobileEnabled = !process.argv.includes("--no-mobile");
const services = new Map();
const expectedExits = new WeakSet();
const restartTimers = new Map();
const watchers = [];
const pendingChangeCandidates = new Set();
const startedAt = new Date().toISOString();
let ownsState = false;
const supervisorStartedAt = inspectProcess(process.pid)?.startedAt;
let shuttingDown = false;
let shutdownPromise = null;
let changeTimer = null;
let pendingChange = null;
let applyingChange = false;
const staleDevelopmentRendererExitCode = 75;
let recoveringStaleRenderer = false;
let developmentElectronBinary = electronBinary;

const sourceChangeGates = new Map([
  ["electron", createSourceChangeGate([
    { directory: path.join(desktopRoot, "electron"), extensions: [".ts", ".tsx"] },
  ])],
  ["runtime", createSourceChangeGate([
    { directory: path.join(desktopRoot, "src-tauri", "src"), extensions: [".rs"] },
    {
      directory: path.join(desktopRoot, "src-tauri", "crates"),
      extensions: [".rs", "Cargo.toml"],
    },
    { file: path.join(desktopRoot, "src-tauri", "Cargo.toml") },
  ])],
]);

mkdirSync(stateDirectory, { recursive: true });

function writeState() {
  const state = {
    root,
    instance: { id: instance.id, label: instance.label, primary: instance.primary },
    supervisorPid: process.pid,
    supervisorStartedAt,
    supervisorExecutable: process.execPath,
    startedAt,
    updatedAt: new Date().toISOString(),
    userDataDirectory: path.join(process.env.HOME || "", "Library", "Application Support", `maxx-dev-${instance.checkoutID}`),
    rendererPort: instance.rendererPort,
    metroPort: instance.metroPort,
    listenPort: instance.listenPort,
    mobileEnabled,
    services: Object.fromEntries([...services].map(([name, child]) => [name, { pid: child.pid }])),
  };
  const temporaryPath = `${statePath}.${process.pid}`;
  writeFileSync(temporaryPath, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(temporaryPath, statePath);
  ownsState = true;
}

function run(command, args, label, cwd = root) {
  return new Promise((resolve, reject) => {
    stdout.write(`[dev] ${label}\n`);
    const child = spawn(command, args, { cwd, stdio: "inherit", env: developmentEnvironment });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${label} failed (${code ?? signal ?? "unknown"})`));
    });
  });
}

function signalProcessGroupID(pid, signal) {
  if (!pid) return;
  try {
    if (process.platform === "win32") process.kill(pid, signal);
    else process.kill(-pid, signal);
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
  }
}

function signalProcessGroup(child, signal) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  signalProcessGroupID(child.pid, signal);
}

function stopService(name) {
  const child = services.get(name);
  if (!child) return Promise.resolve();
  expectedExits.add(child);
  signalProcessGroup(child, "SIGTERM");
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const forceTimer = setTimeout(() => signalProcessGroup(child, "SIGKILL"), 3_000);
    child.once("close", () => {
      clearTimeout(forceTimer);
      resolve();
    });
  });
}

function scheduleServiceRestart(name, start, delay = 1_000) {
  if (shuttingDown || restartTimers.has(name)) return;
  stderr.write(`[dev] ${name} stopped; restarting\n`);
  const timer = setTimeout(() => {
    restartTimers.delete(name);
    if (!shuttingDown && !services.has(name)) start();
  }, delay);
  restartTimers.set(name, timer);
}

function startService(name, command, args, restartDelay = 1_000, cwd = root) {
  if (shuttingDown || services.has(name)) return;
  const child = spawn(process.execPath, [
    serviceWrapper,
    "--supervisor-pid", String(process.pid),
    "--service", name,
    "--root", root,
    "--cwd", cwd,
    "--log", path.join(stateDirectory, `${name}.log`),
    "--",
    command,
    ...args,
  ], {
    cwd: root,
    stdio: ["ignore", "inherit", "inherit", "pipe"],
    env: developmentEnvironment,
    detached: process.platform !== "win32",
  });
  services.set(name, child);
  writeState();
  child.once("error", (error) => stderr.write(`[dev] ${name} failed to start: ${error.message}\n`));
  child.once("close", (code) => {
    if (services.get(name) === child) services.delete(name);
    writeState();
    if (expectedExits.has(child)) return;
    // The wrapper normally exits only after its complete service group has
    // stopped. If the wrapper itself was killed, terminate anything that still
    // occupies its verified process group before scheduling a replacement.
    signalProcessGroupID(child.pid, "SIGTERM");
    if (name === "electron" && code === staleDevelopmentRendererExitCode) {
      void recoverStaleRenderer();
      return;
    }
    scheduleServiceRestart(name, serviceStarters[name], restartDelay);
  });
}

function startRenderer(force = false) {
  const args = ["--port", String(instance.rendererPort), "--strictPort"];
  if (force) args.push("--force");
  startService("renderer", viteBinary, args, 1_000, desktopRoot);
}

async function recoverStaleRenderer() {
  if (shuttingDown || recoveringStaleRenderer) return;
  recoveringStaleRenderer = true;
  stderr.write("[dev] Rebuilding the stale renderer dependency cache before restarting Electron\n");
  try {
    await stopService("renderer");
    startRenderer(true);
    await waitForHTTP(instance.rendererURL, 30_000);
    serviceStarters.electron();
  } catch (error) {
    stderr.write(`[dev] Renderer recovery failed: ${error instanceof Error ? error.message : String(error)}\n`);
    scheduleServiceRestart("electron", serviceStarters.electron, 1_000);
  } finally {
    recoveringStaleRenderer = false;
  }
}

const serviceStarters = {
  renderer: () => startRenderer(false),
  metro: () => startService("metro", "node", ["script/mobile.mjs", "start"]),
  electron: () => startService("electron", developmentElectronBinary, [".", "--dev"], 750, desktopRoot),
};

async function waitForHTTP(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (!shuttingDown && Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1_000) });
      if (response.ok) return;
    } catch {
      // The server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${url} did not become ready within ${timeoutMs} ms`);
}

function queueChange(kind) {
  pendingChangeCandidates.add(kind);
  if (changeTimer) clearTimeout(changeTimer);
  changeTimer = setTimeout(() => {
    changeTimer = null;
    for (const candidate of pendingChangeCandidates) {
      if (!sourceChangeGates.get(candidate)?.consumeChange()) continue;
      pendingChange = pendingChange === "runtime" || candidate === "runtime"
        ? "runtime"
        : "electron";
    }
    pendingChangeCandidates.clear();
    if (pendingChange) void applyPendingChange();
  }, 180);
}

async function applyPendingChange() {
  if (applyingChange || shuttingDown || !pendingChange) return;
  applyingChange = true;
  const kind = pendingChange;
  pendingChange = null;
  try {
    if (kind === "runtime") {
      await run("cargo", ["build", "--manifest-path", "src-tauri/Cargo.toml"], "Rebuilding Rust sidecar", desktopRoot);
    }
    await run(tscBinary, ["-p", "electron/tsconfig.json"], "Compiling Electron main process", desktopRoot);
    await stopService("electron");
    serviceStarters.electron();
    stdout.write(`[dev] ${kind === "runtime" ? "Rust sidecar" : "Electron"} changes applied\n`);
  } catch (error) {
    stderr.write(`[dev] ${error instanceof Error ? error.message : String(error)}; keeping the last working desktop session\n`);
  } finally {
    applyingChange = false;
    if (pendingChange) void applyPendingChange();
  }
}

function watchDirectory(directory, kind, extensions) {
  if (!existsSync(directory)) return;
  const watcher = watch(directory, { recursive: true }, (_event, filename) => {
    if (!filename || extensions.some((extension) => filename.endsWith(extension))) queueChange(kind);
  });
  watchers.push(watcher);
}

function watchFile(file, kind) {
  if (!existsSync(file)) return;
  watchers.push(watch(file, () => queueChange(kind)));
}

function shutdown(signal) {
  if (shutdownPromise) return shutdownPromise;
  shuttingDown = true;
  shutdownPromise = (async () => {
    if (changeTimer) clearTimeout(changeTimer);
    pendingChangeCandidates.clear();
    for (const timer of restartTimers.values()) clearTimeout(timer);
    for (const watcher of watchers) watcher.close();
    const results = await Promise.allSettled([...services.keys()].map(stopService));
    try {
      if (ownsState && existsSync(statePath)) {
        const current = JSON.parse(readFileSync(statePath, "utf8"));
        if (ownsDevelopmentState(current, { supervisorPid: process.pid, startedAt, root })) {
          rmSync(statePath, { force: true });
        }
      }
    } finally {
      stdout.write(`[dev] Stopped after ${signal}\n`);
    }
    const failure = results.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  })();
  return shutdownPromise;
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => void shutdown(signal).finally(() => process.exit(0)));
}

process.on("uncaughtException", (error) => {
  void shutdown("uncaughtException").finally(() => {
    stderr.write(`[dev] Supervisor failed: ${error.stack || error.message}\n`);
    process.exit(1);
  });
});

async function main() {
  if (existsSync(statePath)) {
    let existing = null;
    try {
      existing = JSON.parse(readFileSync(statePath, "utf8"));
    } catch {
      // An unreadable state file cannot describe a live managed session.
    }
    if (existing && processAlive(existing.supervisorPid)) {
      throw new Error(`${instance.label} is already running (PID ${existing.supervisorPid}); use pnpm dev:status`);
    }
    if (existing) {
      await reclaimStaleServices({
        root,
        state: existing,
        onStatus: (message) => stdout.write(`[dev] ${message}\n`),
      });
    }
    rmSync(statePath, { force: true });
  }
  writeState();
  await run("node", ["script/stage_cua_driver.mjs"], "Staging computer-use driver", desktopRoot);
  await run("cargo", ["build", "--manifest-path", "src-tauri/Cargo.toml"], "Building Rust sidecar", desktopRoot);
  await run(tscBinary, ["-p", "electron/tsconfig.json"], "Compiling Electron main process", desktopRoot);
  developmentElectronBinary = stageDevelopmentElectronApp({
    desktopRoot,
    stateDirectory,
    instance,
    electronExecutable: process.platform === "darwin"
      ? path.resolve(
          desktopRoot,
          "node_modules",
          "electron",
          "dist",
          readFileSync(path.join(desktopRoot, "node_modules", "electron", "path.txt"), "utf8").trim(),
        )
      : electronBinary,
  });

  serviceStarters.renderer();
  if (mobileEnabled) serviceStarters.metro();
  await waitForHTTP(instance.rendererURL, 30_000);
  serviceStarters.electron();

  watchDirectory(path.join(desktopRoot, "electron"), "electron", [".ts", ".tsx"]);
  watchDirectory(path.join(desktopRoot, "src-tauri", "src"), "runtime", [".rs"]);
  watchDirectory(path.join(desktopRoot, "src-tauri", "crates"), "runtime", [".rs", "Cargo.toml"]);
  watchFile(path.join(desktopRoot, "src-tauri", "Cargo.toml"), "runtime");

  const mobileSummary = mobileEnabled ? `Metro ${instance.metroPort}` : "mobile disabled";
  stdout.write(`[dev] Ready: ${instance.label} (${instance.id}), Vite ${instance.rendererPort}, ${mobileSummary}, Maxx ${instance.listenPort}.\n`);
  stdout.write(`[dev] ${mobileEnabled ? "Desktop and mobile use" : "Desktop uses"} Fast Refresh; native-process changes restart automatically.\n`);
  stdout.write(`[dev] Service logs are stored in ${stateDirectory}.\n`);
  stdout.write(`[dev] Run \`pnpm dev:status\` from another terminal for a health snapshot.\n`);
}

main().catch((error) => {
  void shutdown("startup failure").finally(() => {
    stderr.write(`[dev] ${error instanceof Error ? error.stack || error.message : String(error)}\n`);
    process.exit(1);
  });
});
