import { describe, expect, it } from "vitest";
import type {
  ChatThread,
  RuntimeEvent,
  RuntimeEventEnvelope,
} from "../types";
import { MobileThreadPresentationStore } from "./threadPresentationStore";

function runtimeEvent(id: string, sequence: number, kind = "assistant.text.delta"): RuntimeEvent {
  return {
    id,
    threadID: "thread",
    turnID: "turn",
    itemID: kind === "tool" ? "tool" : undefined,
    sequence,
    kind,
    occurredAt: sequence,
    payload: kind === "tool"
      ? { tool: { name: "search", output: id, state: "running" } }
      : { text: id },
  };
}

function thread(events: RuntimeEvent[] = []): ChatThread {
  return {
    id: "thread",
    title: "Thread",
    provider: "codex",
    model: "default",
    messages: [
      { id: "user", role: "user", content: "Inspect it", createdAt: 0.5 },
    ],
    runtimeEvents: events,
    createdAt: 0,
    updatedAt: events.at(-1)?.occurredAt ?? 0,
  };
}

function envelope(event: RuntimeEvent): RuntimeEventEnvelope {
  return { projectID: "project", threadID: "thread", event };
}

function controlledStore() {
  const frames: Array<() => void> = [];
  const store = new MobileThreadPresentationStore(
    (callback) => {
      frames.push(callback);
      return frames.length;
    },
    () => undefined,
  );
  return { store, frames };
}

describe("MobileThreadPresentationStore", () => {
  it("batches a runtime burst into one thread revision and notification", () => {
    const { store, frames } = controlledStore();
    store.install("project", thread());
    let notifications = 0;
    store.subscribe("project", "thread", () => { notifications += 1; });

    for (let index = 1; index <= 12; index += 1) {
      expect(store.enqueue(envelope(runtimeEvent(`event-${index}`, index)))).toBe(true);
    }
    expect(frames).toHaveLength(1);
    expect(store.get("project", "thread")?.revision).toBe(0);

    frames.shift()?.();
    expect(store.get("project", "thread")?.revision).toBe(1);
    expect(store.get("project", "thread")?.thread.runtimeEvents).toHaveLength(12);
    expect(notifications).toBe(1);
  });

  it("drops unopened child detail without notifying the selected parent", () => {
    const { store, frames } = controlledStore();
    store.install("project", thread());
    let notifications = 0;
    store.subscribe("project", "thread", () => { notifications += 1; });
    const childEvent = { ...runtimeEvent("child", 1), threadID: "child" };

    expect(store.enqueue({ projectID: "project", threadID: "child", event: childEvent })).toBe(false);
    expect(frames).toHaveLength(0);
    expect(store.loadedCount()).toBe(1);
    expect(notifications).toBe(0);
  });

  it("retains live events that arrive while a thread snapshot is in flight", () => {
    const { store } = controlledStore();
    store.open("project", "thread");
    store.enqueue(envelope(runtimeEvent("live", 2)));
    store.install("project", thread([runtimeEvent("saved", 1)]));

    expect(store.get("project", "thread")?.thread.runtimeEvents.map((event) => event.id))
      .toEqual(["saved", "live"]);
  });

  it("applies prompt admission and canonical reconciliation without replacing events", () => {
    const { store } = controlledStore();
    store.install("project", thread([runtimeEvent("stream", 1)]));
    store.applyAdmission("project", "thread", {
      turnID: "turn",
      updatedAt: 2,
      messages: [{ id: "sent", role: "user", content: "Sent", createdAt: 1 }],
    });
    store.reconcile("project", "thread", {
      updatedAt: 3,
      messages: [
        { id: "user", role: "user", content: "Inspect it", createdAt: 0.5 },
        { id: "sent", role: "user", content: "Sent", createdAt: 1 },
        { id: "reply", role: "assistant", content: "Done", createdAt: 3 },
      ],
      interactionRequests: [],
      lastTurnID: "turn",
      providerSessionID: "session",
    });

    const presentation = store.get("project", "thread");
    expect(presentation?.thread.messages.map((message) => message.id)).toEqual(["user", "sent", "reply"]);
    expect(presentation?.thread.runtimeEvents.map((event) => event.id)).toEqual(["stream"]);
    expect(presentation?.thread.providerSessionID).toBe("session");
  });

  it("preserves unchanged row references across a patch batch", () => {
    const { store } = controlledStore();
    store.install("project", thread([runtimeEvent("tool-running", 1, "tool")]));
    const before = store.get("project", "thread")!;
    const messageRow = before.timeline.find((item) => item.type === "message");

    store.enqueue(envelope(runtimeEvent("tool-completed", 2, "tool")));
    store.flush();
    const after = store.get("project", "thread")!;

    expect(after.timeline.find((item) => item.type === "message")).toBe(messageRow);
    expect(after.timeline.find((item) => item.type === "activityGroup")).not.toBe(
      before.timeline.find((item) => item.type === "activityGroup"),
    );
  });

  it("continues the parent live turn while managed subagent detail updates", () => {
    const { store } = controlledStore();
    store.install("project", thread());
    store.applyDelegation("project", "thread", {
      id: "delegation",
      agentID: "oxe",
      childThreadID: "child",
      task: "Inspect the app",
      status: "running",
      agentName: "Oxe",
      createdAt: 1,
      updatedAt: 1,
    });

    store.enqueue(envelope(runtimeEvent("Still streaming", 2)));
    store.flush();
    store.applyDelegation("project", "thread", {
      id: "delegation",
      agentID: "oxe",
      childThreadID: "child",
      task: "Inspect the app",
      status: "completed",
      terminalState: "completed",
      output: "Subagent finished",
      agentName: "Oxe",
      createdAt: 1,
      updatedAt: 3,
    });

    const presentation = store.get("project", "thread");
    expect(presentation?.liveTurn).toMatchObject({ active: true, text: "Still streaming" });
    expect(presentation?.timeline.find((item) => item.type === "subagent")).toMatchObject({
      run: { status: "completed", output: "Subagent finished" },
    });
  });
});
