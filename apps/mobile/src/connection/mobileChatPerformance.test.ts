import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { RuntimeEvent, WorkspaceDocument } from "../types";
import { MobileThreadPresentationStore } from "./threadPresentationStore";

const FIXTURE_URL = new URL(
  "../../../desktop/src/test/fixtures/chat-tournament/workspace.json.gz",
  import.meta.url,
);
const CONNECTION_PROVIDER_URL = new URL("./ConnectionProvider.tsx", import.meta.url);

function fixtureWorkspace() {
  return JSON.parse(gunzipSync(readFileSync(FIXTURE_URL)).toString("utf8")) as WorkspaceDocument;
}

function lightweightCatalog(workspace: WorkspaceDocument): WorkspaceDocument {
  return {
    ...workspace,
    projects: workspace.projects.map((project) => ({
      ...project,
      threads: project.threads.map((thread) => ({
        ...thread,
        messages: [],
        runtimeEvents: [],
      })),
    })),
  };
}

function clonedBurst(events: RuntimeEvent[], count: number) {
  const terminalKinds = new Set(["turn.terminal", "request.approval", "request.user-input", "error"]);
  return events
    .filter((event) => !terminalKinds.has(event.kind))
    .slice(0, count)
    .map((event, index) => ({
      ...event,
      id: `mobile-performance-${index}`,
      occurredAt: event.occurredAt + 100_000,
      sequence: (event.sequence ?? index) + 100_000,
    }));
}

describe("mobile tournament chat performance gate", () => {
  it("keeps startup on the catalog/thread boundary", () => {
    const workspace = fixtureWorkspace();
    const catalog = lightweightCatalog(workspace);
    const source = readFileSync(CONNECTION_PROVIDER_URL, "utf8");

    expect(workspace.projects.flatMap((project) => project.threads)).toHaveLength(6);
    expect(workspace.projects.flatMap((project) => project.threads)
      .reduce((total, thread) => total + thread.runtimeEvents.length, 0)).toBe(28_581);
    expect(Buffer.byteLength(JSON.stringify(catalog))).toBeLessThan(1_000_000);
    expect(source).toContain('"workspace_catalog"');
    expect(source).toContain('"thread_snapshot"');
    expect(source).toContain('"thread_reconciliation"');
    expect(source).toContain('"workspace://catalog-changed"');
    expect(source).not.toContain('"workspace_snapshot"');
  });

  it("isolates the parent from the captured five-child 215-event burst", () => {
    const workspace = fixtureWorkspace();
    const project = workspace.projects[0];
    const [parent, ...children] = project.threads;
    const store = new MobileThreadPresentationStore(() => 1, () => undefined);
    store.install(project.id, parent);
    let parentNotifications = 0;
    store.subscribe(project.id, parent.id, () => { parentNotifications += 1; });

    const childBurst = children.flatMap((thread) => thread.runtimeEvents.slice(0, 43));
    expect(childBurst).toHaveLength(215);
    for (const event of childBurst) {
      store.enqueue({ projectID: project.id, threadID: event.threadID, event });
    }
    store.flush();

    expect(store.loadedCount()).toBe(1);
    expect(store.get(project.id, parent.id)?.revision).toBe(0);
    expect(parentNotifications).toBe(0);
  });

  it("coalesces a selected-parent 215-event burst into one bounded update", () => {
    const workspace = fixtureWorkspace();
    const project = workspace.projects[0];
    const parent = project.threads[0];
    const scheduled: Array<() => void> = [];
    const store = new MobileThreadPresentationStore((callback) => {
      scheduled.push(callback);
      return scheduled.length;
    }, () => undefined);
    store.install(project.id, parent);
    const before = store.get(project.id, parent.id)!;
    const stableMessage = before.timeline.find((item) => item.type === "message");
    let notifications = 0;
    store.subscribe(project.id, parent.id, () => { notifications += 1; });
    const burst = clonedBurst(parent.runtimeEvents, 215);

    const enqueueStarted = performance.now();
    for (const event of burst) {
      store.enqueue({ projectID: project.id, threadID: parent.id, event });
    }
    const enqueueDuration = performance.now() - enqueueStarted;
    expect(scheduled).toHaveLength(1);

    const flushStarted = performance.now();
    scheduled.shift()?.();
    const flushDuration = performance.now() - flushStarted;
    const after = store.get(project.id, parent.id)!;

    expect(after.revision).toBe(before.revision + 1);
    expect(after.thread.runtimeEvents).toHaveLength(parent.runtimeEvents.length + 215);
    expect(after.timeline.find((item) => item.type === "message")).toBe(stableMessage);
    expect(notifications).toBe(1);
    expect(enqueueDuration).toBeLessThan(100);
    expect(flushDuration).toBeLessThan(750);
  });
});
