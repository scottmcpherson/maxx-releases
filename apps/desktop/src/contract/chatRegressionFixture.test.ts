import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ChatThread, WorkspaceDocument } from "./types";
import { EventKind } from "./types";
import { isManagedAgentControl } from "./activityGroups";
import { buildTimeline } from "./timeline";
import { buildRows } from "./timelineRows";

interface FixtureManifest {
  fixtureVersion: number;
  projectID: string;
  parentThreadID: string;
  providerSessionID: string;
  threadCount: number;
  messageCount: number;
  runtimeEventCount: number;
  delegationCount: number;
  eventKindCounts: Record<string, number>;
  threads: Array<{
    id: string;
    parentThreadID: string | null;
    providerSessionID: string | null;
    messages: number;
    runtimeEvents: number;
    delegations: number;
  }>;
  artifacts: Array<{
    id: string;
    width: number;
    height: number;
    fixtureBytes: number;
    fixtureSha256: string;
  }>;
  workspace: {
    uncompressedBytes: number;
    gzipBytes: number;
    gzipSha256: string;
  };
}

const fixtureDirectory = fileURLToPath(new URL("../test/fixtures/chat-tournament/", import.meta.url));
const workspaceGzip = readFileSync(path.join(fixtureDirectory, "workspace.json.gz"));
const workspaceJSON = gunzipSync(workspaceGzip).toString("utf8");
const workspace = JSON.parse(workspaceJSON) as WorkspaceDocument;
const manifest = JSON.parse(
  readFileSync(path.join(fixtureDirectory, "manifest.json"), "utf8"),
) as FixtureManifest;

function sha256(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function pngDimensions(value: Buffer): { width: number; height: number } {
  expect(value.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  return { width: value.readUInt32BE(16), height: value.readUInt32BE(20) };
}

function eventKindCounts(threads: ChatThread[]): Record<string, number> {
  const result: Record<string, number> = {};
  for (const thread of threads) {
    for (const event of thread.runtimeEvents) result[event.kind] = (result[event.kind] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(result).sort(([left], [right]) => left.localeCompare(right)));
}

function collectArtifactIDs(value: unknown, result = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const child of value) collectArtifactIDs(child, result);
  } else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (key === "artifactID" && typeof child === "string") result.add(child);
      if (key === "artifactId" && typeof child === "string") result.add(child);
      if (key === "uri" && typeof child === "string" && child.startsWith("maxx-browser://artifact/")) {
        result.add(child.slice("maxx-browser://artifact/".length));
      }
      collectArtifactIDs(child, result);
    }
  }
  return result;
}

describe("tournament chat regression fixture", () => {
  it("is checksum-stable, redacted, and still production-sized after decoding", () => {
    expect(manifest.fixtureVersion).toBe(1);
    expect(workspaceGzip.byteLength).toBe(manifest.workspace.gzipBytes);
    expect(sha256(workspaceGzip)).toBe(manifest.workspace.gzipSha256);
    expect(Buffer.byteLength(workspaceJSON)).toBe(manifest.workspace.uncompressedBytes);
    expect(manifest.workspace.uncompressedBytes).toBeGreaterThan(15_000_000);
    expect(workspaceJSON).not.toContain("Agent coding challenge tournament");
    expect(workspaceJSON).not.toContain("/Users/scott");
    expect(workspaceJSON).not.toMatch(/sk-[A-Za-z0-9_-]{20,}/);
    expect(workspaceJSON).not.toMatch(/gh[pousr]_[A-Za-z0-9]{20,}/);
    expect(workspaceJSON).not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY/);
  });

  it("retains the exact parent/subagent workload and canonical event mix", () => {
    const project = workspace.projects[0];
    expect(project.id).toBe("9d2972ab-f8fd-42a1-8c15-7ea7c0a4ada0");
    expect(project.id).toBe(manifest.projectID);
    expect(project.threads).toHaveLength(6);
    expect(project.threads).toHaveLength(manifest.threadCount);

    const parent = project.threads.find((thread) => thread.id === manifest.parentThreadID);
    expect(parent?.providerSessionID).toBe("01a0303f-b672-7b63-882e-02b815f32d85");
    expect(parent?.providerSessionID).toBe(manifest.providerSessionID);
    expect(parent?.delegations).toHaveLength(5);
    expect(project.threads.filter((thread) => thread.parentThreadID === parent?.id)).toHaveLength(5);
    expect(project.threads.reduce((total, thread) => total + thread.messages.length, 0)).toBe(26);
    expect(project.threads.reduce((total, thread) => total + thread.runtimeEvents.length, 0)).toBe(28_581);
    expect(project.threads.reduce((total, thread) => total + (thread.delegations?.length ?? 0), 0)).toBe(5);
    expect(eventKindCounts(project.threads)).toEqual({
      "assistant.text.delta": 6885,
      command: 508,
      "file.change": 36,
      "reasoning.summary": 20_492,
      "session.binding": 13,
      "session.state": 22,
      tool: 306,
      "turn.terminal": 13,
      usage: 287,
      warning: 19,
    });
    expect(eventKindCounts(project.threads)).toEqual(manifest.eventKindCounts);
  });

  it("can still build every timeline and row without losing identities or subagents", () => {
    const project = workspace.projects[0];
    for (const thread of project.threads) {
      const timeline = buildTimeline(thread.runtimeEvents);
      const rows = buildRows(thread, timeline);
      expect(timeline.length).toBeGreaterThan(0);
      expect(new Set(timeline.map((item) => item.key)).size).toBe(timeline.length);
      expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length);
      expect(rows.filter((row) => row.kind === "user")).toHaveLength(
        thread.messages.filter((message) => message.role === "user").length,
      );
      expect(rows.filter((row) => row.kind === "delegation")).toHaveLength(thread.delegations?.length ?? 0);
    }
  });

  it("compacts activity rows without dropping any visible activity card", () => {
    const activityKinds = new Set<string>([
      EventKind.command,
      EventKind.tool,
      EventKind.fileChange,
      EventKind.diff,
    ]);
    let canonicalActivityCards = 0;
    let projectedActivityCards = 0;
    let projectedActivityRows = 0;

    for (const thread of workspace.projects[0].threads) {
      const timeline = buildTimeline(thread.runtimeEvents);
      const rows = buildRows(thread, timeline);
      canonicalActivityCards += timeline.filter((item) => (
        item.type === "card"
        && activityKinds.has(item.kind)
        && !isManagedAgentControl(item)
      )).length;
      for (const row of rows) {
        if (row.kind !== "item" || row.item.type !== "activityGroup") continue;
        projectedActivityRows += 1;
        projectedActivityCards += row.item.items.length;
      }
    }

    expect(projectedActivityCards).toBe(canonicalActivityCards);
    expect(projectedActivityRows).toBeLessThan(canonicalActivityCards);
  });

  it("retains every referenced artifact as a valid same-geometry PNG", () => {
    const referenced = [...collectArtifactIDs(workspace.projects[0].threads)].sort();
    expect(referenced).toEqual(manifest.artifacts.map((artifact) => artifact.id).sort());
    expect(referenced).toHaveLength(12);
    for (const artifact of manifest.artifacts) {
      const content = readFileSync(path.join(fixtureDirectory, "artifacts", `${artifact.id}.png`));
      expect(content.byteLength).toBe(artifact.fixtureBytes);
      expect(sha256(content)).toBe(artifact.fixtureSha256);
      expect(pngDimensions(content)).toEqual({ width: artifact.width, height: artifact.height });
      expect({ width: artifact.width, height: artifact.height }).toEqual({ width: 1218, height: 1396 });
    }
  });
});
