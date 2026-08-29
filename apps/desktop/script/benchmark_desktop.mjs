#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const desktopDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = path.resolve(desktopDirectory, "../..");
const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), "maxx-desktop-benchmark-"));

function option(name, fallback) {
  const prefix = `--${name}=`;
  const value = process.argv.find((argument) => argument.startsWith(prefix))?.slice(prefix.length);
  return value ?? fallback;
}

function integerOption(name, fallback, minimum = 0) {
  const value = Number(option(name, String(fallback)));
  if (!Number.isSafeInteger(value) || value < minimum) throw new Error(`--${name} must be an integer >= ${minimum}`);
  return value;
}

function command(commandName, args, options = {}) {
  const result = spawnSync(commandName, args, {
    cwd: options.cwd ?? workspaceRoot,
    encoding: "utf8",
    timeout: options.timeout ?? 120_000,
    env: options.env ?? process.env,
    stdio: options.stdio ?? ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) {
    throw new Error(`${commandName} ${args.join(" ")} failed: ${(result.stderr || result.stdout || "no output").trim()}`);
  }
  return typeof result.stdout === "string" ? result.stdout.trim() : "";
}

function packageVersion(name) {
  const packagePath = path.join(desktopDirectory, "node_modules", name, "package.json");
  return JSON.parse(readFileSync(packagePath, "utf8")).version;
}

function instanceField(name) {
  return command(process.execPath, [path.join(workspaceRoot, "script/dev_instance.mjs"), "--field", name]);
}

function pathInventory(root) {
  const files = [];
  const visit = (candidate) => {
    const relative = path.relative(root, candidate) || ".";
    const stats = lstatSync(candidate);
    if (stats.isSymbolicLink()) {
      files.push({ path: relative, type: "symlink", bytes: stats.size });
      return stats.size;
    }
    if (stats.isDirectory()) {
      let bytes = 0;
      for (const entry of readdirSync(candidate)) bytes += visit(path.join(candidate, entry));
      return bytes;
    }
    files.push({ path: relative, type: "file", bytes: stats.size });
    return stats.size;
  };
  const logicalBytes = visit(root);
  const diskUsageBytes = Number(command("du", ["-sk", root]).split(/\s+/u)[0]) * 1024;
  files.sort((left, right) => right.bytes - left.bytes || left.path.localeCompare(right.path));
  return { logicalBytes, diskUsageBytes, files };
}

function directoryTotals(files) {
  const totals = new Map();
  for (const file of files) {
    const parts = file.path.split(path.sep);
    for (let depth = 1; depth < parts.length; depth += 1) {
      const directory = parts.slice(0, depth).join("/");
      totals.set(directory, (totals.get(directory) ?? 0) + file.bytes);
    }
  }
  return [...totals].map(([directory, bytes]) => ({ directory, bytes }))
    .sort((left, right) => right.bytes - left.bytes || left.directory.localeCompare(right.directory));
}

function asarInventory(archivePath) {
  const pnpmDirectory = path.join(workspaceRoot, "node_modules", ".pnpm");
  const packageDirectory = readdirSync(pnpmDirectory).find((entry) => entry.startsWith("@electron+asar@"));
  if (!packageDirectory) return [];
  const modulePath = path.join(pnpmDirectory, packageDirectory, "node_modules", "@electron", "asar", "lib", "asar.js");
  const asar = createRequire(import.meta.url)(modulePath);
  return asar.listPackage(archivePath, { isPack: false }).flatMap((entry) => {
    try {
      const metadata = asar.statFile(archivePath, entry.replace(/^[/\\]+/u, ""));
      if (!metadata || !("size" in metadata)) return [];
      return [{ path: entry.replace(/^[/\\]+/u, ""), bytes: metadata.size, unpacked: Boolean(metadata.unpacked) }];
    } catch {
      return [];
    }
  }).sort((left, right) => right.bytes - left.bytes || left.path.localeCompare(right.path));
}

function summarize(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const percentile = (fraction) => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
  return {
    samples: sorted.length,
    median: sorted.length % 2 === 0
      ? Math.round(((sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2) * 10) / 10
      : sorted[Math.floor(sorted.length / 2)],
    p90: percentile(0.9),
    min: sorted[0],
    max: sorted.at(-1),
  };
}

function physicalFootprintBytes(pid) {
  const result = spawnSync("/usr/bin/footprint", ["-p", String(pid), "-s", "-f", "bytes"], {
    encoding: "utf8",
    timeout: 10_000,
  });
  if (result.status !== 0) return null;
  const match = result.stdout.match(/phys_footprint:\s+(\d+)/u);
  if (!match) return null;
  return Number(match[1]);
}

function groupPhysicalFootprintBytes(pids) {
  const result = spawnSync(
    "/usr/bin/footprint",
    ["-s", "-f", "bytes", ...pids.map(String)],
    { encoding: "utf8", timeout: 30_000 },
  );
  if (result.status !== 0) return null;
  const totals = result.stdout.split("\n").flatMap((line) => {
    const match = line.trim().match(/^(\d+) B\s+.*\sTOTAL$/u);
    return match ? [Number(match[1])] : [];
  });
  return totals.at(-1) ?? null;
}

function processSnapshot(rootPID) {
  const rows = command("ps", ["-axo", "pid=,ppid=,rss=,%cpu=,command="]).split("\n").flatMap((line) => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(.*)$/u);
    return match ? [{
      pid: Number(match[1]),
      ppid: Number(match[2]),
      rssKiB: Number(match[3]),
      cpuPercent: Number(match[4]),
      command: match[5],
    }] : [];
  });
  const included = new Set([rootPID]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (included.has(row.ppid) && !included.has(row.pid)) {
        included.add(row.pid);
        changed = true;
      }
    }
  }
  const processes = rows.filter((row) => included.has(row.pid));
  const groupPhysicalBytes = groupPhysicalFootprintBytes(processes.map((process) => process.pid));
  for (const process of processes) process.physicalFootprintBytes = physicalFootprintBytes(process.pid);
  const summedProcessPhysicalFootprintBytes = processes.reduce(
    (total, row) => total + (row.physicalFootprintBytes ?? 0),
    0,
  );
  return {
    recordedAt: new Date().toISOString(),
    processCount: processes.length,
    summedRssBytes: processes.reduce((total, row) => total + row.rssKiB * 1024, 0),
    summedCpuPercent: Math.round(processes.reduce((total, row) => total + row.cpuPercent, 0) * 10) / 10,
    physicalFootprintBytes: summedProcessPhysicalFootprintBytes,
    groupPhysicalFootprintBytes: groupPhysicalBytes,
    summedProcessPhysicalFootprintBytes,
    processes,
  };
}

async function waitForFile(filePath, child, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return;
    if (child.exitCode !== null) throw new Error(`Maxx exited before writing ${filePath}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

async function waitForExit(child, timeoutMs = 15_000) {
  if (child.exitCode !== null) return child.exitCode;
  return await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Maxx ${child.pid} did not exit within ${timeoutMs} ms`)), timeoutMs);
    child.once("exit", (code) => {
      clearTimeout(timeout);
      resolve(code);
    });
  });
}

async function launch(binary, bundleID, userData, label, idleMs = 0, onReady) {
  const resultPath = path.join(temporaryRoot, `${label}.json`);
  const launchedAt = performance.timeOrigin + performance.now();
  const stdout = [];
  const stderr = [];
  const child = spawn(binary, [
    "--performance-benchmark",
    `--performance-output=${resultPath}`,
    `--performance-user-data=${userData}`,
    `--performance-idle-ms=${idleMs}`,
    `--performance-launched-at=${launchedAt}`,
    "--checkout-build",
    `--bundle-id=${bundleID}`,
  ], { cwd: workspaceRoot, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => stdout.push(chunk));
  child.stderr.on("data", (chunk) => stderr.push(chunk));
  await waitForFile(resultPath, child);
  const result = JSON.parse(readFileSync(resultPath, "utf8"));
  if (onReady) await onReady(child, result);
  const exitCode = await waitForExit(child, Math.max(15_000, idleMs + 10_000));
  if (exitCode !== 0) {
    throw new Error(`Maxx benchmark ${label} exited ${exitCode}: ${stderr.join("").slice(-2_000)}`);
  }
  return { ...result, stdout: stdout.join(""), stderr: stderr.join("") };
}

const coldRuns = integerOption("cold-runs", 10, 1);
const warmRuns = integerOption("warm-runs", 20, 1);
const idleSamples = integerOption("idle-samples", 5, 1);
const stabilizationMs = integerOption("stabilization-ms", 10_000, 0);
const idleIntervalMs = integerOption("idle-interval-ms", 1_000, 100);
const skipBuild = process.argv.includes("--skip-build");
const enforce = process.argv.includes("--enforce");
const outputPath = path.resolve(option("output", path.join(workspaceRoot, "performance-results", `desktop-${new Date().toISOString().replaceAll(":", "-")}.json`)));
const baselineOption = option("baseline", path.join(desktopDirectory, "performance-baseline.json"));
const baselinePath = baselineOption === "none" ? null : path.resolve(baselineOption);

try {
  if (!skipBuild) command(path.join(desktopDirectory, "script", "build_and_run.sh"), ["build"], { cwd: desktopDirectory, timeout: 1_800_000, stdio: "inherit" });

  const appName = instanceField("previewName");
  const bundleID = instanceField("previewBundleID");
  const architectureDirectory = process.arch === "x64" ? "mac" : "mac-arm64";
  const appPath = path.join(desktopDirectory, "release", architectureDirectory, `${appName}.app`);
  const binary = path.join(appPath, "Contents", "MacOS", appName);
  if (!existsSync(binary)) throw new Error(`Packaged Preview is missing at ${binary}`);

  const inventory = pathInventory(appPath);
  const asarPath = path.join(appPath, "Contents", "Resources", "app.asar");
  const zipPath = path.join(temporaryRoot, `${appName}.zip`);
  command("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", appPath, zipPath], { timeout: 300_000 });

  const cold = [];
  for (let index = 0; index < coldRuns; index += 1) {
    const profile = path.join(temporaryRoot, `cold-profile-${index + 1}`);
    cold.push(await launch(binary, bundleID, profile, `cold-${index + 1}`));
  }

  const warmProfile = path.join(temporaryRoot, "warm-profile");
  await launch(binary, bundleID, warmProfile, "warmup");
  const warm = [];
  for (let index = 0; index < warmRuns; index += 1) {
    warm.push(await launch(binary, bundleID, warmProfile, `warm-${index + 1}`));
  }

  const idle = [];
  // footprint inspection is synchronous and can take several seconds across
  // Electron's process tree, so keep the benchmark process alive beyond the
  // nominal sampling intervals.
  const idleDurationMs = stabilizationMs + idleSamples * (idleIntervalMs + 2_000) + 5_000;
  await launch(binary, bundleID, warmProfile, "idle", idleDurationMs, async (child) => {
    await new Promise((resolve) => setTimeout(resolve, stabilizationMs));
    for (let index = 0; index < idleSamples; index += 1) {
      idle.push(processSnapshot(child.pid));
      if (index + 1 < idleSamples) await new Promise((resolve) => setTimeout(resolve, idleIntervalMs));
    }
  });

  const components = {
    executableBytes: statSync(binary).size,
    frameworksBytes: pathInventory(path.join(appPath, "Contents", "Frameworks")).logicalBytes,
    resourcesBytes: pathInventory(path.join(appPath, "Contents", "Resources")).logicalBytes,
    applicationPayloadBytes: statSync(asarPath).size,
    rustRuntimeBytes: statSync(path.join(appPath, "Contents", "Resources", "bin", "maxx-runtime")).size,
    computerUseDriverBytes: statSync(path.join(appPath, "Contents", "Resources", "bin", "cua-driver")).size,
  };
  const milestoneSummary = (runs, name) => summarize(runs.map((run) => run.milestones[name]));
  const maximumLongTask = (run) => Math.max(0, ...(run.longTasks ?? []).map((task) => task.durationMs));
  const summary = {
    coldFirstFrameMs: milestoneSummary(cold, "firstFrame"),
    coldUsableShellMs: milestoneSummary(cold, "shellInteractive"),
    warmFirstFrameMs: milestoneSummary(warm, "firstFrame"),
    warmUsableShellMs: milestoneSummary(warm, "shellInteractive"),
    coldMaximumStartupLongTaskMs: summarize(cold.map(maximumLongTask)),
    warmMaximumStartupLongTaskMs: summarize(warm.map(maximumLongTask)),
    idlePhysicalFootprintBytes: summarize(idle.map((sample) => sample.physicalFootprintBytes)),
    idleSummedRssBytes: summarize(idle.map((sample) => sample.summedRssBytes)),
    idleCpuPercent: summarize(idle.map((sample) => sample.summedCpuPercent)),
    idleProcessCount: summarize(idle.map((sample) => sample.processCount)),
  };
  const rendererIndex = readFileSync(path.join(desktopDirectory, "dist", "index.html"), "utf8");
  const initialRendererScripts = [...rendererIndex.matchAll(/<script[^>]+src="\.\/([^"]+)"/gu)]
    .map((match) => match[1]);
  const initialRendererJavaScriptGzipBytes = initialRendererScripts.reduce(
    (total, relative) => total + gzipSync(readFileSync(path.join(desktopDirectory, "dist", relative))).byteLength,
    0,
  );
  const asarFiles = asarInventory(asarPath);
  const packagedDependencies = [...new Set(asarFiles.flatMap((file) => {
    const match = file.path.match(/^node_modules\/(?:@[^/]+\/)?[^/]+/u);
    return match ? [match[0].slice("node_modules/".length)] : [];
  }))].sort();
  const forbiddenPackagedFiles = asarFiles.filter((file) =>
    file.path.endsWith(".map")
      || /(^|\/)(test|tests|__tests__|docs|doc|examples|example|demo|demos)(\/|$)/iu.test(file.path),
  ).map((file) => file.path);
  const budgets = {
    installedApplication: { actual: inventory.logicalBytes, limit: 375 * 1024 ** 2, pass: inventory.logicalBytes <= 375 * 1024 ** 2 },
    compressedZip: { actual: statSync(zipPath).size, limit: 120 * 1024 ** 2, pass: statSync(zipPath).size <= 120 * 1024 ** 2 },
    applicationPayload: { actual: statSync(asarPath).size, limit: 30 * 1024 ** 2, pass: statSync(asarPath).size <= 30 * 1024 ** 2 },
    initialRendererJavaScript: { actual: initialRendererJavaScriptGzipBytes, limit: 1.5 * 1024 ** 2, pass: initialRendererJavaScriptGzipBytes <= 1.5 * 1024 ** 2 },
    coldFirstFrame: { actual: summary.coldFirstFrameMs.median, limit: 500, pass: summary.coldFirstFrameMs.median <= 500 },
    coldUsableShell: { actual: summary.coldUsableShellMs.median, limit: 750, pass: summary.coldUsableShellMs.median <= 750 },
    warmUsableShell: { actual: summary.warmUsableShellMs.median, limit: 400, pass: summary.warmUsableShellMs.median <= 400 },
    startupLongTask: { actual: summary.coldMaximumStartupLongTaskMs.max, limit: 50, pass: summary.coldMaximumStartupLongTaskMs.max <= 50 },
    idlePhysicalFootprint: { actual: summary.idlePhysicalFootprintBytes.median, limit: 160 * 1024 ** 2, pass: summary.idlePhysicalFootprintBytes.median <= 160 * 1024 ** 2 },
    idleSummedRss: { actual: summary.idleSummedRssBytes.median, limit: 350 * 1024 ** 2, pass: summary.idleSummedRssBytes.median <= 350 * 1024 ** 2 },
    idleCpu: { actual: summary.idleCpuPercent.median, limit: 1, pass: summary.idleCpuPercent.median < 1 },
    forbiddenPackagedFiles: { actual: forbiddenPackagedFiles.length, limit: 0, pass: forbiddenPackagedFiles.length === 0 },
  };
  const acceptedBaseline = baselinePath && existsSync(baselinePath)
    ? JSON.parse(readFileSync(baselinePath, "utf8"))
    : null;
  const comparableBaseline = acceptedBaseline?.architecture === process.arch ? acceptedBaseline : null;
  const comparableMetrics = {
    installedLogicalBytes: inventory.logicalBytes,
    compressedZipBytes: statSync(zipPath).size,
    applicationPayloadBytes: statSync(asarPath).size,
    initialRendererJavaScriptGzipBytes,
    coldFirstFrameMedianMs: summary.coldFirstFrameMs.median,
    coldUsableShellMedianMs: summary.coldUsableShellMs.median,
    warmUsableShellMedianMs: summary.warmUsableShellMs.median,
    coldMaximumStartupLongTaskMs: summary.coldMaximumStartupLongTaskMs.max,
    idlePhysicalFootprintMedianBytes: summary.idlePhysicalFootprintBytes.median,
    idleSummedRssMedianBytes: summary.idleSummedRssBytes.median,
    idleCpuMedianPercent: summary.idleCpuPercent.median,
  };
  const regressions = comparableBaseline
    ? Object.fromEntries(Object.entries(comparableMetrics).map(([name, actual]) => {
      const accepted = comparableBaseline.metrics?.[name];
      const ratio = typeof accepted === "number" && accepted > 0 ? actual / accepted : null;
      return [name, {
        actual,
        accepted: typeof accepted === "number" ? accepted : null,
        percent: ratio === null ? null : Math.round((ratio - 1) * 1_000) / 10,
        status: ratio === null ? "untracked" : ratio > 1.1 ? "fail" : ratio > 1.05 ? "warn" : "pass",
      }];
    }))
    : {};
  const unexpectedPackagedDependencies = acceptedBaseline
    ? packagedDependencies.filter((dependency) => !acceptedBaseline.packagedDependencies?.includes(dependency))
    : [];
  const report = {
    schemaVersion: 1,
    recordedAt: new Date().toISOString(),
    configuration: {
      appPath,
      appName,
      bundleID,
      architecture: process.arch,
      coldDefinition: "fresh isolated user-data directory per process launch; OS file caches are not purged",
      warmDefinition: "reused isolated user-data directory after one excluded warm-up launch",
      coldRuns,
      warmRuns,
      idleSamples,
      stabilizationMs,
      idleIntervalMs,
      baselinePath,
      baselineComparable: Boolean(comparableBaseline),
    },
    source: {
      commit: command("git", ["rev-parse", "HEAD"]),
      branch: command("git", ["branch", "--show-current"]),
      dirty: command("git", ["status", "--short"]).length > 0,
    },
    system: {
      platform: process.platform,
      architecture: process.arch,
      macOS: command("sw_vers", ["-productVersion"]),
      build: command("sw_vers", ["-buildVersion"]),
      hardwareModel: command("sysctl", ["-n", "hw.model"]),
      cpu: command("sysctl", ["-n", "machdep.cpu.brand_string"]),
      memoryBytes: Number(command("sysctl", ["-n", "hw.memsize"])),
    },
    versions: {
      electron: packageVersion("electron"),
      node: process.version,
      react: packageVersion("react"),
      rust: command("rustc", ["--version"]),
    },
    sizes: {
      installedLogicalBytes: inventory.logicalBytes,
      installedDiskUsageBytes: inventory.diskUsageBytes,
      compressedZipBytes: statSync(zipPath).size,
      ...components,
    },
    renderer: { initialScripts: initialRendererScripts, initialJavaScriptGzipBytes: initialRendererJavaScriptGzipBytes },
    summary,
    budgets,
    regressions,
    raw: { cold, warm, idle },
    inventory: {
      packagedFiles: inventory.files,
      directories: directoryTotals(inventory.files),
      asarFiles,
      packagedDependencies,
      unexpectedPackagedDependencies,
      forbiddenPackagedFiles,
    },
  };
  mkdirSync(path.dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`, { flag: "w" });
  process.stdout.write(`MAXX_DESKTOP_BENCHMARK ${JSON.stringify({
    outputPath,
    sizes: report.sizes,
    summary: report.summary,
    budgets: report.budgets,
    regressions: report.regressions,
  })}\n`);
  if (enforce) {
    const hardBudgetNames = [
      "installedApplication",
      "compressedZip",
      "applicationPayload",
      "initialRendererJavaScript",
      "coldFirstFrame",
      "coldUsableShell",
      "warmUsableShell",
      "startupLongTask",
      "idleCpu",
      "forbiddenPackagedFiles",
    ];
    const failures = hardBudgetNames.filter((name) => !budgets[name].pass);
    failures.push(...Object.entries(regressions)
      .filter(([, value]) => value.status === "fail")
      .map(([name]) => `baseline:${name}`));
    if (unexpectedPackagedDependencies.length > 0) failures.push("unexpectedPackagedDependencies");
    if (failures.length > 0) throw new Error(`Performance budgets failed: ${failures.join(", ")}`);
  }
} finally {
  rmSync(realpathSync(temporaryRoot), { recursive: true, force: true });
}
