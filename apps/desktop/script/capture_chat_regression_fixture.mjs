#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { gzipSync } from "node:zlib";
import path from "node:path";

const DEFAULT_SESSION_ID = "01a0303f-b672-7b63-882e-02b815f32d85";
const FIXTURE_VERSION = 1;
const ARTIFACT_URI_PREFIX = "maxx-browser://artifact/";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRESERVED_STRING_KEYS = new Set([
  "id",
  "threadID",
  "turnID",
  "messageID",
  "providerSessionID",
  "providerInstanceID",
  "parentThreadID",
  "parentTurnID",
  "delegationID",
  "agentID",
  "projectID",
  "artifactID",
  "provider",
  "role",
  "kind",
  "type",
  "status",
  "state",
  "terminalState",
  "rawType",
  "mimeType",
  "source",
  "model",
  "name",
  "toolName",
  "colorHex",
  "changeType",
  "currency",
  "effort",
  "language",
  "sessionBinding",
  "sessionState",
  "speechHostID",
  "sttProvider",
  "surface",
  "ttsProvider",
  "turnDetection",
]);

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const values = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) fail(`Unexpected argument: ${arg}`);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) fail(`Missing value for ${arg}`);
    values.set(arg.slice(2), value);
    index += 1;
  }
  return values;
}

function requirePath(args, name) {
  const value = args.get(name);
  if (!value) fail(`Missing required --${name} argument`);
  const resolved = path.resolve(value);
  if (!existsSync(resolved)) fail(`Path does not exist: ${resolved}`);
  return resolved;
}

function optionalOutput(args, name) {
  const value = args.get(name);
  if (!value) return null;
  const resolved = path.resolve(value);
  if (existsSync(resolved)) fail(`Refusing to overwrite existing output: ${resolved}`);
  mkdirSync(path.dirname(resolved), { recursive: true });
  return resolved;
}

function sha256Buffer(value) {
  return createHash("sha256").update(value).digest("hex");
}

function sha256File(filePath) {
  return sha256Buffer(readFileSync(filePath));
}

function clone(value) {
  return structuredClone(value);
}

function pngDimensions(filePath) {
  const header = readFileSync(filePath).subarray(0, 24);
  if (header.toString("hex", 0, 8) !== "89504e470d0a1a0a") {
    fail(`Expected PNG artifact: ${filePath}`);
  }
  return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
}

function maskText(value) {
  return value.replace(/\p{L}/gu, "x").replace(/\p{N}/gu, "0");
}

function sanitizeValue(value, key = "") {
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([childKey, childValue]) => [childKey, sanitizeValue(childValue, childKey)]),
    );
  }
  if (typeof value !== "string") return value;
  if (PRESERVED_STRING_KEYS.has(key) || key.endsWith("ID") || UUID_PATTERN.test(value)) return value;
  if (key === "uri" && value.startsWith(ARTIFACT_URI_PREFIX)) return value;
  return maskText(value);
}

function walk(value, visit) {
  if (!value || typeof value !== "object") return;
  visit(value);
  if (Array.isArray(value)) {
    for (const item of value) walk(item, visit);
    return;
  }
  for (const child of Object.values(value)) walk(child, visit);
}

function collectArtifactIDs(threads) {
  const ids = new Set();
  walk(threads, (value) => {
    if (typeof value.uri === "string" && value.uri.startsWith(ARTIFACT_URI_PREFIX)) {
      ids.add(value.uri.slice(ARTIFACT_URI_PREFIX.length));
    }
    if (typeof value.artifactID === "string") ids.add(value.artifactID);
    if (typeof value.artifactId === "string") ids.add(value.artifactId);
  });
  return [...ids].sort();
}

function replaceArtifactByteLengths(value, byteLengths) {
  walk(value, (node) => {
    const uriID =
      typeof node.uri === "string" && node.uri.startsWith(ARTIFACT_URI_PREFIX)
        ? node.uri.slice(ARTIFACT_URI_PREFIX.length)
        : null;
    const artifactID = node.artifactID ?? node.artifactId ?? uriID;
    if (typeof artifactID === "string" && byteLengths.has(artifactID) && "byteLength" in node) {
      node.byteLength = byteLengths.get(artifactID);
    }
  });
}

function eventKindCounts(threads) {
  const counts = new Map();
  for (const thread of threads) {
    for (const event of thread.runtimeEvents ?? []) {
      counts.set(event.kind, (counts.get(event.kind) ?? 0) + 1);
    }
  }
  return Object.fromEntries([...counts.entries()].sort(([left], [right]) => left.localeCompare(right)));
}

function extractFamily(workspace, sessionID) {
  let owningProject = null;
  let parent = null;
  for (const project of workspace.projects ?? []) {
    const match = (project.threads ?? []).find((thread) => thread.providerSessionID === sessionID);
    if (match) {
      owningProject = project;
      parent = match;
      break;
    }
  }
  if (!owningProject || !parent) fail(`No thread found for provider session ${sessionID}`);

  const familyIDs = new Set([parent.id]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const thread of owningProject.threads ?? []) {
      if (thread.parentThreadID && familyIDs.has(thread.parentThreadID) && !familyIDs.has(thread.id)) {
        familyIDs.add(thread.id);
        changed = true;
      }
    }
  }
  const threads = (owningProject.threads ?? []).filter((thread) => familyIDs.has(thread.id)).map(clone);
  const agentIDs = new Set();
  walk(threads, (value) => {
    if (typeof value.agentID === "string") agentIDs.add(value.agentID);
  });
  const agents = (workspace.agents ?? []).filter((agent) => agentIDs.has(agent.id)).map(clone);
  const project = {
    id: owningProject.id,
    folderPath: "/tmp/maxx-chat-regression-project",
    threads,
  };
  const familyWorkspace = {
    schemaVersion: workspace.schemaVersion,
    projects: [project],
    providerProfiles: [],
    agents,
    computerUse: workspace.computerUse,
    concurrencyPolicy: workspace.concurrencyPolicy,
    retentionPolicy: workspace.retentionPolicy,
    voice: workspace.voice,
  };
  return { familyWorkspace, parent, threads, agents };
}

function findFfmpeg() {
  for (const candidate of ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"]) {
    if (existsSync(candidate)) return candidate;
  }
  fail("ffmpeg is required to create unreadable geometry-preserving fixture images");
}

function renderPixelatedPng(ffmpeg, source, destination, dimensions) {
  const tinyWidth = Math.max(8, Math.min(32, Math.round(dimensions.width / 40)));
  const tinyHeight = Math.max(8, Math.round((tinyWidth * dimensions.height) / dimensions.width));
  const filter = `scale=${tinyWidth}:${tinyHeight}:flags=area,scale=${dimensions.width}:${dimensions.height}:flags=neighbor`;
  const result = spawnSync(
    ffmpeg,
    ["-y", "-loglevel", "error", "-i", source, "-map_metadata", "-1", "-vf", filter, destination],
    { encoding: "utf8" },
  );
  if (result.status !== 0) fail(`ffmpeg failed for ${source}: ${result.stderr || result.stdout}`);
}

function writeFixture({ output, familyWorkspace, parent, threads, artifactIDs, artifactRoot, sourceMetadata }) {
  const temporary = mkdtempSync(path.join(path.dirname(output), ".chat-fixture-"));
  const artifactsDirectory = path.join(temporary, "artifacts");
  mkdirSync(artifactsDirectory, { recursive: true });
  const ffmpeg = findFfmpeg();
  const artifactManifest = [];
  const fixtureByteLengths = new Map();

  for (const id of artifactIDs) {
    const source = path.join(artifactRoot, `${id}.png`);
    if (!existsSync(source)) fail(`Missing referenced artifact: ${source}`);
    const dimensions = pngDimensions(source);
    const destination = path.join(artifactsDirectory, `${id}.png`);
    renderPixelatedPng(ffmpeg, source, destination, dimensions);
    const fixtureDimensions = pngDimensions(destination);
    if (fixtureDimensions.width !== dimensions.width || fixtureDimensions.height !== dimensions.height) {
      fail(`Fixture image dimensions changed for ${id}`);
    }
    const fixtureBytes = statSync(destination).size;
    fixtureByteLengths.set(id, fixtureBytes);
    artifactManifest.push({
      id,
      width: dimensions.width,
      height: dimensions.height,
      sourceBytes: statSync(source).size,
      sourceSha256: sha256File(source),
      fixtureBytes,
      fixtureSha256: sha256File(destination),
    });
  }

  const sanitizedWorkspace = sanitizeValue(clone(familyWorkspace));
  sanitizedWorkspace.projects[0].folderPath = "/tmp/maxx-chat-regression-project";
  replaceArtifactByteLengths(sanitizedWorkspace, fixtureByteLengths);
  const workspaceJSON = Buffer.from(`${JSON.stringify(sanitizedWorkspace)}\n`);
  const workspaceGzip = gzipSync(workspaceJSON, { level: 9, mtime: 0 });
  writeFileSync(path.join(temporary, "workspace.json.gz"), workspaceGzip);

  const manifest = {
    fixtureVersion: FIXTURE_VERSION,
    capturedAt: new Date().toISOString(),
    source: sourceMetadata,
    redaction: {
      text: "Unicode letters and digits are shape-preserving masked except structural enum and identity fields.",
      images: "Original dimensions are retained after aggressive nearest-neighbor pixelation.",
    },
    projectID: sanitizedWorkspace.projects[0].id,
    parentThreadID: parent.id,
    providerSessionID: parent.providerSessionID,
    threadCount: threads.length,
    messageCount: threads.reduce((total, thread) => total + (thread.messages?.length ?? 0), 0),
    runtimeEventCount: threads.reduce((total, thread) => total + (thread.runtimeEvents?.length ?? 0), 0),
    delegationCount: threads.reduce((total, thread) => total + (thread.delegations?.length ?? 0), 0),
    eventKindCounts: eventKindCounts(threads),
    threads: threads.map((thread) => ({
      id: thread.id,
      parentThreadID: thread.parentThreadID ?? null,
      providerSessionID: thread.providerSessionID ?? null,
      messages: thread.messages?.length ?? 0,
      runtimeEvents: thread.runtimeEvents?.length ?? 0,
      delegations: thread.delegations?.length ?? 0,
    })),
    artifacts: artifactManifest,
    workspace: {
      uncompressedBytes: workspaceJSON.length,
      gzipBytes: workspaceGzip.length,
      gzipSha256: sha256Buffer(workspaceGzip),
    },
  };
  writeFileSync(path.join(temporary, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  renameSync(temporary, output);
  return manifest;
}

function writePrivateArchive({ output, familyWorkspace, rolloutPath, artifactIDs, artifactRoot, sourceMetadata }) {
  const temporary = mkdtempSync(path.join(path.dirname(output), ".chat-archive-"));
  const artifactsDirectory = path.join(temporary, "artifacts");
  mkdirSync(artifactsDirectory, { recursive: true });
  const workspacePath = path.join(temporary, "family.workspace.json");
  writeFileSync(workspacePath, `${JSON.stringify(familyWorkspace, null, 2)}\n`);
  const rolloutDestination = path.join(temporary, "provider-rollout.jsonl");
  copyFileSync(rolloutPath, rolloutDestination);
  const artifacts = [];
  for (const id of artifactIDs) {
    const source = path.join(artifactRoot, `${id}.png`);
    const destination = path.join(artifactsDirectory, `${id}.png`);
    copyFileSync(source, destination);
    artifacts.push({ id, bytes: statSync(destination).size, sha256: sha256File(destination) });
  }
  const manifest = {
    archiveVersion: FIXTURE_VERSION,
    capturedAt: new Date().toISOString(),
    source: sourceMetadata,
    files: {
      familyWorkspace: { bytes: statSync(workspacePath).size, sha256: sha256File(workspacePath) },
      providerRollout: { bytes: statSync(rolloutDestination).size, sha256: sha256File(rolloutDestination) },
      artifacts,
    },
  };
  writeFileSync(path.join(temporary, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(
    path.join(temporary, "README.md"),
    "# Maxx chat performance source archive\n\nThis is an unredacted, read-only source archive for the automated tournament-chat regression fixture. Do not commit it. The live Maxx data was not modified or deleted.\n",
  );
  renameSync(temporary, output);
}

const args = parseArgs(process.argv.slice(2));
const workspacePath = requirePath(args, "workspace");
const rolloutPath = requirePath(args, "rollout");
const artifactRoot = requirePath(args, "artifact-root");
const fixtureOutput = optionalOutput(args, "fixture-output");
const privateOutput = optionalOutput(args, "private-output");
if (!fixtureOutput && !privateOutput) fail("Specify --fixture-output, --private-output, or both");
const sessionID = args.get("session-id") ?? DEFAULT_SESSION_ID;

const workspace = JSON.parse(readFileSync(workspacePath, "utf8"));
const { familyWorkspace, parent, threads } = extractFamily(workspace, sessionID);
const artifactIDs = collectArtifactIDs(threads);
const sourceMetadata = {
  providerSessionID: sessionID,
  workspaceBytes: statSync(workspacePath).size,
  workspaceSha256: sha256File(workspacePath),
  providerRolloutBytes: statSync(rolloutPath).size,
  providerRolloutSha256: sha256File(rolloutPath),
};

let fixtureManifest = null;
if (fixtureOutput) {
  fixtureManifest = writeFixture({
    output: fixtureOutput,
    familyWorkspace,
    parent,
    threads,
    artifactIDs,
    artifactRoot,
    sourceMetadata,
  });
}
if (privateOutput) {
  writePrivateArchive({
    output: privateOutput,
    familyWorkspace,
    rolloutPath,
    artifactIDs,
    artifactRoot,
    sourceMetadata,
  });
}

process.stdout.write(
  `${JSON.stringify(
    {
      providerSessionID: sessionID,
      parentThreadID: parent.id,
      threadCount: threads.length,
      runtimeEventCount: fixtureManifest?.runtimeEventCount ??
        threads.reduce((total, thread) => total + (thread.runtimeEvents?.length ?? 0), 0),
      artifactCount: artifactIDs.length,
      fixtureOutput,
      privateOutput,
    },
    null,
    2,
  )}\n`,
);
