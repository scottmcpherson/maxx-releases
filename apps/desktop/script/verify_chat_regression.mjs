#!/usr/bin/env node

import { spawnSync } from "node:child_process";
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
  ];
  if (enforcePerformance) args.push("--chat-regression-enforce-performance");
  if (enforceCompatibility) args.push("--chat-regression-enforce-compatibility");
  const result = spawnSync(electronBinary, args, {
    cwd: desktopDirectory,
    encoding: "utf8",
    env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: "true" },
    timeout: 120_000,
  });
  process.stdout.write(result.stdout ?? "");
  process.stderr.write(result.stderr ?? "");
  if (result.error) fail(result.error.stack ?? result.error.message);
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
