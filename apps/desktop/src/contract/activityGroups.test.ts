import { describe, expect, it } from "vitest";
import { groupTimelineActivities } from "./activityGroups";
import { buildTimeline } from "./timeline";
import { EventKind, type ProviderRuntimeEvent } from "./types";

let counter = 0;

function event(overrides: Partial<ProviderRuntimeEvent>): ProviderRuntimeEvent {
  counter += 1;
  return {
    schemaVersion: 1,
    id: `event-${counter}`,
    providerInstanceID: "instance",
    threadID: "thread",
    turnID: "turn",
    itemID: `item-${counter}`,
    sequence: counter,
    occurredAt: counter,
    kind: EventKind.command,
    payload: { command: `command-${counter}`, state: "completed" },
    ...overrides,
  };
}

describe("groupTimelineActivities", () => {
  it("projects consecutive activity into one live group without changing its cards", () => {
    const timeline = buildTimeline([
      event({ itemID: "command", kind: EventKind.command }),
      event({
        itemID: "read",
        kind: EventKind.tool,
        payload: { title: "Read SidePanel.tsx", tool: { name: "read_file", state: "running" } },
      }),
      event({ itemID: "edit", kind: EventKind.fileChange, payload: { state: "completed" } }),
    ]);
    const grouped = groupTimelineActivities(timeline);

    expect(grouped).toHaveLength(1);
    expect(grouped[0]).toMatchObject({
      type: "activityGroup",
      turnID: "turn",
      live: true,
      items: [
        { type: "card", kind: EventKind.command },
        { type: "card", kind: EventKind.tool },
        { type: "card", kind: EventKind.fileChange },
      ],
    });
  });

  it("keeps a stable group key when a delayed next call arrives", () => {
    const firstEvent = event({ itemID: "first" });
    const first = groupTimelineActivities(buildTimeline([firstEvent]));
    const next = groupTimelineActivities(buildTimeline([
      firstEvent,
      event({ itemID: "second", payload: { command: "second", state: "running" } }),
    ]));

    expect(first[0]?.key).toBe(next[0]?.key);
    expect(next[0]).toMatchObject({ type: "activityGroup", live: true, items: [{}, {}] });
  });

  it("finalizes at assistant text and starts a new group afterward", () => {
    const grouped = groupTimelineActivities(buildTimeline([
      event({ itemID: "before" }),
      event({ kind: EventKind.assistantTextDelta, itemID: undefined, payload: { text: "Progress update" } }),
      event({ itemID: "after", payload: { command: "after", state: "running" } }),
    ]));

    expect(grouped.map((item) => item.type)).toEqual([
      "activityGroup",
      "assistantText",
      "activityGroup",
    ]);
    expect(grouped[0]).toMatchObject({ type: "activityGroup", live: false, items: [{}] });
    expect(grouped[2]).toMatchObject({ type: "activityGroup", live: true, items: [{}] });
  });

  it("does not let invisible usage metadata split a chain", () => {
    const grouped = groupTimelineActivities(buildTimeline([
      event({ itemID: "first" }),
      event({ kind: EventKind.usage, itemID: undefined, payload: { usage: { inputTokens: 10 } } }),
      event({ itemID: "second" }),
      event({ kind: EventKind.turnTerminal, itemID: undefined, payload: { terminalState: "completed" } }),
    ]));

    expect(grouped).toHaveLength(2);
    expect(grouped[0]).toMatchObject({ type: "activityGroup", live: false, items: [{}, {}] });
    expect(grouped[1]).toMatchObject({ type: "terminal" });
  });

  it("keeps managed agent controls standalone and uses them as boundaries", () => {
    const grouped = groupTimelineActivities(buildTimeline([
      event({ itemID: "before" }),
      event({
        itemID: "launch",
        kind: EventKind.tool,
        payload: { tool: { name: "start_agent", state: "completed" } },
      }),
      event({ itemID: "after" }),
    ]));

    expect(grouped.map((item) => item.type)).toEqual([
      "activityGroup",
      "card",
      "activityGroup",
    ]);
    expect(grouped[0]).toMatchObject({ type: "activityGroup", live: false });
    expect(grouped[2]).toMatchObject({ type: "activityGroup", live: true });
  });
});
