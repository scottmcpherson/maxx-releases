import { describe, expect, it } from "vitest";
import { buildTimeline } from "./timeline";
import { bylineAnchors, buildRows, rendersRow } from "./timelineRows";
import { AgentDefinition, ChatThread, EventKind, ProviderRuntimeEvent } from "./types";

let counter = 0;
function event(overrides: Partial<ProviderRuntimeEvent>): ProviderRuntimeEvent {
  counter += 1;
  return {
    schemaVersion: 1,
    id: `event-${counter}`,
    providerInstanceID: "instance",
    threadID: "thread",
    turnID: "turn",
    sequence: counter,
    occurredAt: counter,
    kind: EventKind.assistantTextDelta,
    payload: {},
    ...overrides,
  };
}

function agent(name: string): AgentDefinition {
  return {
    id: `agent-${name}`,
    name,
    instructions: "",
    provider: "codex",
    model: "Default",
    colorHex: "#856FFF",
    createdAt: 0,
    updatedAt: 0,
  };
}

function thread(events: ProviderRuntimeEvent[]): ChatThread {
  return {
    id: "thread",
    title: "Thread",
    provider: "codex",
    model: "Default",
    messages: [],
    runtimeEvents: events,
    interactionRequests: [],
    createdAt: 0,
    updatedAt: 0,
  };
}

describe("rendersRow", () => {
  it("hides provider diagnostics by default and reveals them on request", () => {
    const [unknown] = buildTimeline([
      event({ kind: EventKind.warning, itemID: "u", payload: { title: "Unknown provider event" } }),
    ]);
    const [codex] = buildTimeline([
      event({
        kind: EventKind.warning,
        itemID: "codex",
        payload: { title: "Codex warning" },
        nativeReference: { protocolName: "codex-app-server", eventType: "warning" },
      }),
    ]);
    const [claude] = buildTimeline([
      event({
        kind: EventKind.warning,
        itemID: "claude",
        payload: { title: "Claude rate limit", rawType: "allowed_warning" },
        nativeReference: { protocolName: "claude-stream-json", eventType: "rate_limit_event" },
      }),
    ]);
    const [actionable] = buildTimeline([
      event({
        kind: EventKind.warning,
        itemID: "mcp",
        payload: { title: "MCP server failed to start" },
        nativeReference: {
          protocolName: "codex-app-server",
          eventType: "mcpServer/startupStatus/updated",
        },
      }),
    ]);
    expect(rendersRow(unknown, new Set())).toBe(false);
    expect(rendersRow(codex, new Set())).toBe(false);
    expect(rendersRow(claude, new Set())).toBe(false);
    expect(rendersRow(actionable, new Set())).toBe(true);
    expect(rendersRow(unknown, new Set(), true)).toBe(true);
    expect(rendersRow(codex, new Set(), true)).toBe(true);
    expect(rendersRow(claude, new Set(), true)).toBe(true);
  });

  it("drops the status line and the completed terminal marker once a turn ends", () => {
    const [status] = buildTimeline([
      event({ turnID: "turn-1", kind: EventKind.sessionState, payload: { detail: "Working…" } }),
    ]);
    const [terminal] = buildTimeline([
      event({ turnID: "turn-1", kind: EventKind.turnTerminal, payload: { terminalState: "completed" } }),
    ]);
    expect(rendersRow(status, new Set())).toBe(true);
    expect(rendersRow(status, new Set(["turn-1"]))).toBe(false);
    expect(rendersRow(terminal, new Set())).toBe(false);
  });

  it("never treats usage metadata as a painted row or byline anchor", () => {
    const [usage] = buildTimeline([
      event({ turnID: "turn-1", kind: EventKind.usage, payload: { usage: { inputTokens: 10 } } }),
    ]);
    expect(rendersRow(usage, new Set(), true)).toBe(false);
    const rows = buildRows(thread([]), [usage]);
    expect(rows).toEqual([]);
    expect(bylineAnchors(rows, new Map([["turn-1", agent("Dana")]]), new Set()).size).toBe(0);
  });

  it.each(["start_agent", "wait_for_agents"])(
    "hides the managed %s protocol call unless diagnostics are enabled",
    (name) => {
      const [item] = buildTimeline([
        event({
          kind: EventKind.tool,
          itemID: name,
          payload: { title: name, tool: { name, state: "running" } },
        }),
      ]);
      expect(rendersRow(item, new Set())).toBe(false);
      expect(rendersRow(item, new Set(), true)).toBe(true);
    },
  );
});

describe("buildRows", () => {
  it("emits one compact row for a consecutive activity chain", () => {
    const events = [
      event({ kind: EventKind.command, itemID: "command", payload: { command: "git status", state: "completed" } }),
      event({
        kind: EventKind.tool,
        itemID: "read",
        payload: { title: "Read SidePanel.tsx", tool: { name: "read_file", state: "completed" } },
      }),
      event({ payload: { text: "Done." } }),
    ];
    const rows = buildRows(thread(events), buildTimeline(events));

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      kind: "item",
      item: { type: "activityGroup", live: false, items: [{}, {}] },
    });
    expect(rows[1]).toMatchObject({ kind: "item", item: { type: "assistantText" } });
  });

  it("renders reconciled terminal replies without duplicating event-backed replies", () => {
    const value = thread([]);
    value.messages = [
      { id: "native", role: "assistant", content: "native reply", createdAt: 2 },
      { id: "gui", role: "assistant", content: "event reply", createdAt: 3, sourceEventID: "event" },
    ];
    expect(buildRows(value, [])).toEqual([{
      key: "message-native",
      at: 2,
      kind: "assistant",
      messageID: "native",
      text: "native reply",
    }]);
  });

  it("reconciles archived terminal scrollback into transcript chronology", () => {
    const value = thread([]);
    value.messages = [{
      id: "before-terminal",
      role: "user",
      content: "start here",
      createdAt: 1,
      attachments: [],
    }];
    value.terminalArchives = [{
      id: "archive",
      content: "native terminal reply",
      startedAt: 2,
      endedAt: 3,
    }];
    value.messages.push({
      id: "after-terminal",
      role: "user",
      content: "back in GUI",
      createdAt: 4,
      attachments: [],
    });

    expect(buildRows(value, []).map((row) => row.kind)).toEqual([
      "user", "terminalArchive", "user",
    ]);
  });

  it("carries persisted image attachments into user rows", () => {
    const value = thread([]);
    value.messages = [{
      id: "message",
      role: "user",
      content: "compare these",
      createdAt: 1,
      attachments: [
        { id: "image", path: "/tmp/image.png", mimeType: "image/png", displayName: "image.png" },
      ],
    }];
    expect(buildRows(value, [])).toEqual([{
      key: "message-message",
      at: 1,
      kind: "user",
      messageID: "message",
      text: "compare these",
      attachments: [
        { id: "image", path: "/tmp/image.png", mimeType: "image/png", displayName: "image.png" },
      ],
      annotations: [],
      textSelections: [],
    }]);
  });

  it("carries structured browser annotations into user rows", () => {
    const value = thread([]);
    const annotation = {
      id: "annotation",
      tabId: "tab",
      url: "https://example.com/",
      selector: "main > h1",
      tagName: "H1",
      role: "heading",
      name: "Example Domain",
      text: "Example Domain",
      instruction: "Make this heading orange",
      previewDataUrl: "",
      rect: { x: 20, y: 30, width: 200, height: 40 },
      createdAt: 1,
    };
    value.messages = [{
      id: "message",
      role: "user",
      content: "change this",
      createdAt: 1,
      attachments: [],
      annotations: [annotation],
    }];
    expect(buildRows(value, [])[0]).toMatchObject({ kind: "user", annotations: [annotation] });
  });

  it("places one durable delegation row at the managed launch time", () => {
    const events = [
      event({ turnID: "parent-turn", payload: { text: "I will delegate this." } }),
      event({
        turnID: "parent-turn",
        kind: EventKind.tool,
        itemID: "launch",
        payload: {
          title: "start_agent",
          tool: {
            name: "start_agent",
            input: JSON.stringify({ agentID: "bob" }),
            output: JSON.stringify({ id: "delegation-1" }),
            state: "completed",
          },
        },
      }),
      event({ turnID: "parent-turn", itemID: "after-launch", payload: { text: "Bob is building it." } }),
    ];
    const value = thread(events);
    value.messages = [{
      id: "request",
      role: "user",
      content: "Delegate this",
      createdAt: 1,
      attachments: [],
    }];
    value.delegations = [{
      id: "delegation-1",
      agentID: "bob",
      childThreadID: "child-1",
      task: "Implement the plan",
      status: "running",
      parentTurnID: "parent-turn",
      createdAt: 200,
      updatedAt: 300,
    }];

    const rows = buildRows(value, buildTimeline(events));
    expect(rows.map((row) => row.kind === "item" ? row.item.key : row.key)).toEqual([
      "message-request",
      expect.stringContaining("assistant"),
      "delegation-delegation-1",
      expect.stringContaining("assistant"),
    ]);
    expect(rows.find((row) => row.kind === "delegation")).toMatchObject({
        key: "delegation-delegation-1",
        kind: "delegation",
        delegation: value.delegations[0],
    });
  });
});

describe("bylineAnchors", () => {
  const dana = agent("Dana");
  const charlie = agent("Charlie");

  it("gives every agent in a multi-agent thread its own byline", () => {
    // Shape of a real chained turn: each agent's turn opens with provider
    // noise the timeline swallows, then the reply itself.
    const events = [
      event({ turnID: "turn-1", kind: EventKind.sessionState, itemID: "s1", payload: {} }),
      event({ turnID: "turn-1", kind: EventKind.warning, itemID: "u1", payload: { title: "Unknown provider event" } }),
      event({ turnID: "turn-1", payload: { text: "Hi, I am Dana." } }),
      event({ turnID: "turn-2", kind: EventKind.sessionState, itemID: "s2", payload: {} }),
      event({ turnID: "turn-2", kind: EventKind.warning, itemID: "u2", payload: { title: "Unknown provider event" } }),
      event({ turnID: "turn-2", payload: { text: "Hi, I am Charlie." } }),
    ];
    const timeline = buildTimeline(events);
    const rows = buildRows(thread(events), timeline);
    const anchors = bylineAnchors(
      rows,
      new Map([["turn-1", dana], ["turn-2", charlie]]),
      new Set(),
    );
    const named = rows
      .filter((row) => anchors.has(row.key))
      .map((row) => [row.kind === "item" ? row.item.type : row.kind, anchors.get(row.key)?.name]);
    expect(named).toEqual([
      ["assistantText", "Dana"],
      ["assistantText", "Charlie"],
    ]);
  });

  it("anchors on the first painted row of a turn, not a status line", () => {
    const events = [
      event({ turnID: "turn-1", kind: EventKind.sessionState, payload: { detail: "Working…" } }),
      event({ turnID: "turn-1", kind: EventKind.warning, itemID: "w1", payload: { title: "Codex warning" } }),
      event({ turnID: "turn-1", payload: { text: "Done." } }),
    ];
    const timeline = buildTimeline(events);
    const rows = buildRows(thread(events), timeline);
    const anchors = bylineAnchors(rows, new Map([["turn-1", dana]]), new Set());
    expect(anchors.size).toBe(1);
    const [anchoredKey] = [...anchors.keys()];
    const anchored = rows.find((row) => row.key === anchoredKey);
    expect(anchored?.kind === "item" && anchored.item.type).toBe("card");
  });

  it("returns nothing without turn attribution", () => {
    const events = [event({ turnID: "turn-1", payload: { text: "Hi." } })];
    const rows = buildRows(thread(events), buildTimeline(events));
    expect(bylineAnchors(rows, undefined, new Set()).size).toBe(0);
    expect(bylineAnchors(rows, new Map(), new Set()).size).toBe(0);
  });
});
