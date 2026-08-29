#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const desktopDirectory = path.resolve(scriptDirectory, "..");
const fixtureDirectory = path.join(desktopDirectory, "src", "test", "fixtures", "chat-tournament");
const manifest = JSON.parse(readFileSync(path.join(fixtureDirectory, "manifest.json"), "utf8"));
const enforcePerformance = process.argv.includes("--enforce-performance");
const enforceCompatibility = process.argv.includes("--enforce-compatibility");
const requestedStressCycles = Number(
  process.argv.find((argument) => argument.startsWith("--stress-cycles="))?.slice("--stress-cycles=".length) ?? "3",
);
const stressCycles = Number.isSafeInteger(requestedStressCycles)
  ? Math.max(1, Math.min(10, requestedStressCycles))
  : 3;
const requestedSoakMinutes = Number(
  process.argv.find((argument) => argument.startsWith("--soak-minutes="))?.slice("--soak-minutes=".length) ?? "0",
);
const soakMinutes = Number.isFinite(requestedSoakMinutes) ? Math.max(0, Math.min(30, requestedSoakMinutes)) : 0;
const soakMs = Math.round(soakMinutes * 60_000);
const soakStabilizationMs = soakMs > 0
  ? Math.min(60_000, Math.max(1_000, Math.floor(soakMs / 3)))
  : 0;
const soakSampleIntervalMs = soakMs > 0
  ? Math.min(60_000, Math.max(1_000, Math.floor((soakMs - soakStabilizationMs) / 6)))
  : 60_000;
const soakOutput = path.resolve(
  process.argv.find((argument) => argument.startsWith("--soak-output="))?.slice("--soak-output=".length)
    ?? path.join(desktopDirectory, "performance-results", "chat-soak.json"),
);
const keepUserData = process.argv.includes("--keep-user-data");
const userData = mkdtempSync(path.join(os.tmpdir(), "maxx-chat-regression-"));
const projectDirectory = path.join(userData, "project");
const artifactDirectory = path.join(userData, "browser-runtime", "artifacts");
const attachmentDirectory = path.join(userData, "input-media");
mkdirSync(projectDirectory, { recursive: true });
mkdirSync(artifactDirectory, { recursive: true });
mkdirSync(attachmentDirectory, { recursive: true });

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? Math.round((sorted[middle - 1] + sorted[middle]) / 2)
    : sorted[middle];
}

function writeWave(filePath) {
  const sampleRate = 8_000;
  const samples = sampleRate / 4;
  const dataBytes = samples * 2;
  const value = Buffer.alloc(44 + dataBytes);
  value.write("RIFF", 0);
  value.writeUInt32LE(36 + dataBytes, 4);
  value.write("WAVEfmt ", 8);
  value.writeUInt32LE(16, 16);
  value.writeUInt16LE(1, 20);
  value.writeUInt16LE(1, 22);
  value.writeUInt32LE(sampleRate, 24);
  value.writeUInt32LE(sampleRate * 2, 28);
  value.writeUInt16LE(2, 32);
  value.writeUInt16LE(16, 34);
  value.write("data", 36);
  value.writeUInt32LE(dataBytes, 40);
  for (let index = 0; index < samples; index += 1) {
    value.writeInt16LE(Math.round(Math.sin((index / sampleRate) * Math.PI * 2 * 440) * 2_000), 44 + index * 2);
  }
  writeFileSync(filePath, value);
}

function writeVideo(filePath) {
  const ffmpeg = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"].find(existsSync);
  if (!ffmpeg) throw new Error("ffmpeg is required for the chat media regression fixture");
  const result = spawnSync(
    ffmpeg,
    [
      "-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x5b6ee1:s=160x90:d=0.4",
      "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", filePath,
    ],
    { encoding: "utf8" },
  );
  if (result.status !== 0) throw new Error(`Could not create media fixture: ${result.stderr || result.stdout}`);
}

function prepareWorkspace() {
  const workspace = JSON.parse(
    gunzipSync(readFileSync(path.join(fixtureDirectory, "workspace.json.gz"))).toString("utf8"),
  );
  const project = workspace.projects[0];
  project.folderPath = projectDirectory;
  const parent = project.threads.find((thread) => thread.id === manifest.parentThreadID);
  if (!parent) throw new Error("Tournament parent is missing from the fixture");
  const child = project.threads.find((thread) => thread.parentThreadID === parent.id);
  if (!child) throw new Error("Tournament child is missing from the fixture");

  const claudeProfileID = "00000000-0000-4000-8000-000000000002";
  parent.provider = "claude";
  parent.providerInstanceID = claudeProfileID;
  parent.providerSessionID = null;
  parent.lastTurnID = null;
  parent.model = "default";
  workspace.providerProfiles = [{
    id: claudeProfileID,
    provider: "claude",
    displayName: "Offline chat regression provider",
    executablePath: path.join(desktopDirectory, "src-tauri", "tests", "fixtures", "fake_claude.py"),
    environment: {},
    colorHex: "#D97757",
    isEnabled: true,
    hiddenModels: [],
  }];

  // A normal top-level chat makes thread switching observable without changing
  // the captured parent/child relationship used by the subagent checks.
  const shortThread = structuredClone(child);
  shortThread.id = "11111111-1111-4111-8111-111111111111";
  shortThread.title = "Short chat regression fixture";
  shortThread.parentThreadID = null;
  shortThread.parentTurnID = null;
  shortThread.anchorMessageID = null;
  shortThread.delegations = [];
  shortThread.provider = "claude";
  shortThread.providerInstanceID = claudeProfileID;
  shortThread.providerSessionID = null;
  shortThread.lastTurnID = null;
  shortThread.runtimeEvents = shortThread.runtimeEvents.slice(-40);
  shortThread.messages = shortThread.messages.slice(-2);
  project.threads.push(shortThread);

  // Ensure the browser-artifact source path is represented in visible message
  // content even if its original tool card is collapsed.
  const artifactID = manifest.artifacts[0].id;
  parent.messages.push({
    id: "22222222-2222-4222-8222-222222222222",
    role: "assistant",
    content: `![Browser regression artifact](maxx-browser://artifact/${artifactID})`,
    createdAt: parent.updatedAt + 0.001,
  });
  writeFileSync(path.join(userData, "workspace.json"), `${JSON.stringify(workspace, null, 2)}\n`);
  return { parent, shortThread, artifactID };
}

function prepareMedia() {
  const imagePath = path.join(attachmentDirectory, "fixture.png");
  copyFileSync(path.join(fixtureDirectory, "artifacts", `${manifest.artifacts[0].id}.png`), imagePath);
  const audioPath = path.join(attachmentDirectory, "fixture.wav");
  writeWave(audioPath);
  const videoPath = path.join(attachmentDirectory, "fixture.mp4");
  writeVideo(videoPath);
  const textPath = path.join(attachmentDirectory, "fixture.txt");
  writeFileSync(textPath, "Durable generic-file attachment fixture.\n");
  return [imagePath, audioPath, videoPath, textPath];
}

function processTreeSnapshot(rootPID) {
  const result = spawnSync("ps", ["-axo", "pid=,ppid=,rss=,%cpu=,command="], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`Could not inspect soak process tree: ${result.stderr || result.stdout}`);
  const rows = result.stdout.split("\n").flatMap((line) => {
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
  const groupFootprint = spawnSync(
    "/usr/bin/footprint",
    ["-s", "-f", "bytes", ...processes.map((process) => String(process.pid))],
    { encoding: "utf8", timeout: 30_000 },
  );
  const groupTotals = groupFootprint.status === 0
    ? groupFootprint.stdout.split("\n").flatMap((line) => {
      const match = line.trim().match(/^(\d+) B\s+.*\sTOTAL$/u);
      return match ? [Number(match[1])] : [];
    })
    : [];
  for (const process of processes) {
    const footprint = spawnSync("/usr/bin/footprint", ["-p", String(process.pid), "-s", "-f", "bytes"], {
      encoding: "utf8",
      timeout: 10_000,
    });
    const match = footprint.status === 0 ? footprint.stdout.match(/phys_footprint:\s+(\d+)/u) : null;
    process.physicalFootprintBytes = match ? Number(match[1]) : null;
  }
  return {
    recordedAt: new Date().toISOString(),
    processCount: processes.length,
    physicalFootprintBytes: processes.reduce(
      (total, process) => total + (process.physicalFootprintBytes ?? 0),
      0,
    ),
    groupPhysicalFootprintBytes: groupTotals.at(-1) ?? null,
    summedRssBytes: processes.reduce((total, process) => total + process.rssKiB * 1024, 0),
    summedCpuPercent: Math.round(processes.reduce((total, process) => total + process.cpuPercent, 0) * 10) / 10,
    processes,
  };
}

async function runElectron(electronBinary, args) {
  const child = spawn(electronBinary, args, {
    cwd: desktopDirectory,
    env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: "true" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  const appendBounded = (current, chunk) => `${current}${chunk}`.slice(-2 * 1024 ** 2);
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  let soakSamplingStarted = false;
  const startSoakSampling = () => {
    if (soakSamplingStarted || soakMs <= 0) return;
    soakSamplingStarted = true;
    const sample = () => {
      if (child.exitCode === null) samples.push(processTreeSnapshot(child.pid));
    };
    initialSampler = setTimeout(() => {
      sample();
      sampler = setInterval(sample, soakSampleIntervalMs);
    }, soakStabilizationMs);
  };
  child.stdout.on("data", (chunk) => {
    stdout = appendBounded(stdout, chunk);
    if (stdout.includes("MAXX_CHAT_SOAK_STARTED")) startSoakSampling();
  });
  child.stderr.on("data", (chunk) => { stderr = appendBounded(stderr, chunk); });
  const samples = [];
  let sampler = null;
  let initialSampler = null;
  const timeoutMs = Math.max(120_000, soakMs + 120_000);
  const status = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`Chat regression smoke exceeded ${timeoutMs} ms`));
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      resolve(code);
    });
  }).finally(() => {
    if (initialSampler) clearTimeout(initialSampler);
    if (sampler) clearInterval(sampler);
  });
  if (soakMs > 0 && samples.length < 6) {
    throw new Error(`The chat soak completed with only ${String(samples.length)} process-tree samples`);
  }
  if (soakMs > 0) {
    const physicalValues = samples.map((sample) => sample.physicalFootprintBytes);
    const rssValues = samples.map((sample) => sample.summedRssBytes);
    const comparisonWindow = samples.length >= 10 ? 5 : 3;
    const initialPhysicalMedian = median(physicalValues.slice(0, comparisonWindow));
    const finalPhysicalMedian = median(physicalValues.slice(-comparisonWindow));
    const initialRssMedian = median(rssValues.slice(0, comparisonWindow));
    const finalRssMedian = median(rssValues.slice(-comparisonWindow));
    const monotonicallyIncreasing = physicalValues.length > 1
      && physicalValues.every((value, index) => index === 0 || value > physicalValues[index - 1]);
    const report = {
      schemaVersion: 1,
      recordedAt: new Date().toISOString(),
      requestedDurationMs: soakMs,
      stabilizationMs: soakStabilizationMs,
      sampleIntervalMs: soakSampleIntervalMs,
      comparison: `median of first ${String(comparisonWindow)} steady-state samples versus median of final ${String(comparisonWindow)} samples`,
      samples,
      summary: {
        initialPhysicalFootprintMedianBytes: initialPhysicalMedian,
        finalPhysicalFootprintMedianBytes: finalPhysicalMedian,
        physicalFootprintDeltaBytes: finalPhysicalMedian - initialPhysicalMedian,
        initialSummedRssMedianBytes: initialRssMedian,
        finalSummedRssMedianBytes: finalRssMedian,
        summedRssDeltaBytes: finalRssMedian - initialRssMedian,
        monotonicallyIncreasing,
        retainedGrowthWithin10MiB: finalPhysicalMedian - initialPhysicalMedian <= 10 * 1024 ** 2,
      },
    };
    mkdirSync(path.dirname(soakOutput), { recursive: true });
    writeFileSync(soakOutput, `${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(`MAXX_CHAT_SOAK ${JSON.stringify({ output: soakOutput, summary: report.summary })}\n`);
    if (report.summary.monotonicallyIncreasing) {
      throw new Error("Chat soak physical footprint increased at every sample");
    }
    if (!report.summary.retainedGrowthWithin10MiB) {
      throw new Error(`Chat soak retained ${String(report.summary.physicalFootprintDeltaBytes)} bytes, exceeding 10 MiB`);
    }
  }
  return { status, stdout, stderr };
}

try {
  const prepared = prepareWorkspace();
  for (const artifact of manifest.artifacts) {
    copyFileSync(
      path.join(fixtureDirectory, "artifacts", `${artifact.id}.png`),
      path.join(artifactDirectory, `${artifact.id}.png`),
    );
  }
  const attachmentPaths = prepareMedia();
  const encodedAttachments = Buffer.from(JSON.stringify(attachmentPaths)).toString("base64url");
  const electronBinary = path.join(desktopDirectory, "node_modules", ".bin", "electron");
  const args = [
    ".",
    "--chat-regression-smoke",
    `--browser-smoke-user-data=${userData}`,
    `--chat-regression-project-id=${manifest.projectID}`,
    `--chat-regression-parent-thread-id=${prepared.parent.id}`,
    `--chat-regression-short-thread-label=${prepared.shortThread.title}`,
    `--chat-regression-attachments=${encodedAttachments}`,
    `--chat-regression-stress-cycles=${stressCycles}`,
    `--chat-regression-soak-ms=${soakMs}`,
  ];
  if (enforcePerformance) args.push("--chat-regression-enforce-performance");
  if (enforceCompatibility) args.push("--chat-regression-enforce-compatibility");
  const result = await runElectron(electronBinary, args);
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  if (result.status !== 0) fail(`Chat regression smoke exited with status ${String(result.status)}`);
} catch (error) {
  fail(error instanceof Error ? error.stack ?? error.message : String(error));
} finally {
  if (keepUserData || process.exitCode) {
    process.stderr.write(`MAXX_CHAT_REGRESSION_USER_DATA ${userData}\n`);
  } else if (userData.startsWith(`${os.tmpdir()}${path.sep}maxx-chat-regression-`)) {
    rmSync(userData, { recursive: true, force: true });
  }
}
