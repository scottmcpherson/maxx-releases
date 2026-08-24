import { describe, expect, it } from "vitest";
import { EventKind, type ChatThread, type ProviderRuntimeEvent } from "../contract/types";
import { buildRows } from "../contract/timelineRows";
import {
  applyThreadPresentationEvents,
  buildThreadPresentation,
  presentationMatchesThread,
} from "./threadPresentation";

function thread(): ChatThread {
  return {
    id: "thread",
    title: "Thread",
    provider: "codex",
    model: "Default",
    messages: [],
    runtimeEvents: [],
    interactionRequests: [],
    createdAt: 1,
    updatedAt: 1,
  };
}

function event(id: string, sequence: number, overrides: Partial<ProviderRuntimeEvent> = {}): ProviderRuntimeEvent {
  return {
    schemaVersion: 1,
    id,
    providerInstanceID: "provider",
    threadID: "thread",
    turnID: "turn",
    sequence,
    occurredAt: sequence,
    kind: EventKind.assistantTextDelta,
    payload: { text: id },
    ...overrides,
  };
}

describe("ThreadPresentation", () => {
  it("deduplicates a renderer batch and coalesces assistant patches once", () => {
    const initial = buildThreadPresentation(thread());
    const first = event("first", 1, { payload: { text: "Hel" } });
    const next = applyThreadPresentationEvents(initial, [
      first,
      first,
      event("second", 2, { payload: { text: "lo" } }),
    ]);

    expect(next.events.map((item) => item.id)).toEqual(["first", "second"]);
    expect(next.eventIDs.size).toBe(2);
    expect(next.timeline).toHaveLength(1);
    expect(next.timeline[0]).toMatchObject({ type: "assistantText", text: "Hello" });
    expect(next.revision).toBe(1);
    expect(applyThreadPresentationEvents(next, [first])).toBe(next);
  });

  it("preserves stable item references when another command is patched", () => {
    const initial = applyThreadPresentationEvents(buildThreadPresentation(thread()), [
      event("tool-a", 1, {
        kind: EventKind.command,
        itemID: "a",
        payload: { command: "a", state: "completed" },
      }),
      event("tool-b", 2, {
        kind: EventKind.command,
        itemID: "b",
        payload: { command: "b", state: "running" },
      }),
    ]);
    const stable = initial.timeline[0];
    const next = applyThreadPresentationEvents(initial, [
      event("tool-b-complete", 3, {
        kind: EventKind.command,
        itemID: "b",
        payload: { command: "b", output: "done", state: "completed" },
      }),
    ]);

    expect(next.timeline[0]).toBe(stable);
    expect(next.timeline[1]).not.toBe(initial.timeline[1]);
    expect(next.timeline[1]).toMatchObject({
      type: "card",
      event: { payload: { output: "done", state: "completed" } },
    });
  });

  it("keeps only current usage metadata and creates no usage rows", () => {
    const value = thread();
    const projection = applyThreadPresentationEvents(buildThreadPresentation(value), [
      event("usage-1", 1, { kind: EventKind.usage, payload: { usage: { inputTokens: 1 } } }),
      event("usage-2", 2, { kind: EventKind.usage, payload: { usage: { inputTokens: 2 } } }),
      event("answer", 3, { payload: { text: "answer" } }),
    ]);
    const usage = projection.timeline.filter((item) => item.type === "card" && item.kind === EventKind.usage);

    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ event: { payload: { usage: { inputTokens: 2 } } } });
    expect(buildRows({ ...value, runtimeEvents: projection.events }, projection.timeline))
      .toHaveLength(1);
  });

  it("rebuilds deterministic turn ordering for late events", () => {
    const initial = applyThreadPresentationEvents(buildThreadPresentation(thread()), [
      event("late", 1, { turnID: "later", occurredAt: 20, payload: { text: "later" } }),
    ]);
    const next = applyThreadPresentationEvents(initial, [
      event("early", 1, { turnID: "earlier", occurredAt: 10, payload: { text: "earlier" } }),
    ]);
    expect(next.timeline.map((item) => item.turnID)).toEqual(["earlier", "later"]);
  });

  it("rejects a snapshot that replaces an existing event payload", () => {
    const original = event("same-id", 1, { payload: { text: "before" } });
    const value = thread();
    value.runtimeEvents = [original];
    const presentation = buildThreadPresentation(value);
    const replacement = event("same-id", 1, { payload: { text: "after" } });

    expect(presentationMatchesThread(presentation, {
      ...value,
      runtimeEvents: [replacement],
    })).toBe(false);
  });
});
