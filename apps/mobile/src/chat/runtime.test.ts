import { describe, expect, it } from "vitest";
import type { RuntimeEvent } from "../types";
import {
  activityGroupPresentation,
  activityPresentation,
  cleanAssistantText,
  latestTurn,
  mobileTimeline,
  shouldRenderLiveTurn,
  shouldRenderLiveTurnFooter,
} from "./runtime";

function event(kind: string, payload: RuntimeEvent["payload"], id = kind): RuntimeEvent {
  return { id, threadID: "thread", turnID: "turn", kind, occurredAt: 1, payload };
}

describe("latestTurn", () => {
  it("combines streaming assistant text until the terminal event", () => {
    const events = [
      event("assistant.text.delta", { text: "Mobile " }, "1"),
      event("assistant.text.delta", { text: "verified" }, "2"),
    ];
    expect(latestTurn(events)).toEqual({
      active: true,
      text: "Mobile verified",
      error: "",
      turnID: "turn",
      sourceEventID: "1",
    });
    expect(latestTurn([...events, event("turn.terminal", { terminalState: "completed" }, "3")]).active).toBe(false);
  });

  it("surfaces structured provider failures", () => {
    expect(latestTurn([
      event("error", {
        error: { code: "auth", message: "Sign in again.", isRecoverable: true },
      }),
      event("turn.terminal", { terminalState: "failed" }, "terminal"),
    ])).toEqual({
      active: false,
      text: "",
      error: "Sign in again.",
      turnID: "turn",
      sourceEventID: null,
    });
  });

  it("removes provider-introduced blank lines before streaming text", () => {
    expect(latestTurn([
      event("assistant.text.delta", { text: "\n\n" }, "1"),
      event("assistant.text.delta", { text: "Done" }, "2"),
    ]).text).toBe("Done");
  });

  it("uses runtime chronology instead of arrival order to identify the latest turn", () => {
    const old = event("assistant.text.delta", { text: "Old" }, "old");
    old.turnID = "old-turn";
    old.occurredAt = 1;
    const current = event("assistant.text.delta", { text: "Current" }, "current");
    current.turnID = "current-turn";
    current.occurredAt = 2;
    expect(latestTurn([current, old])).toMatchObject({
      turnID: "current-turn",
      text: "Current",
    });
  });
});

describe("shouldRenderLiveTurn", () => {
  const completed = {
    active: false,
    text: "Finished response",
    error: "",
    turnID: "turn",
    sourceEventID: "assistant-event",
  };

  it("keeps completed streamed text visible until its persisted message arrives", () => {
    expect(shouldRenderLiveTurn([], completed, false, false)).toBe(true);
    expect(shouldRenderLiveTurn([{
      id: "message",
      role: "assistant",
      content: "Finished response",
      createdAt: 2,
      sourceEventID: "assistant-event",
    }], completed, false, false)).toBe(false);
  });

  it("does not let an unrelated assistant message end the live handoff", () => {
    expect(shouldRenderLiveTurn([{
      id: "older-message",
      role: "assistant",
      content: "Older response",
      createdAt: 1,
      sourceEventID: "older-event",
    }], completed, false, false)).toBe(true);
  });

  it("waits for the submitted user message before showing working state", () => {
    const active = {
      active: true,
      text: "",
      error: "",
      turnID: "turn",
      sourceEventID: null,
    };
    expect(shouldRenderLiveTurn([], active, true, true)).toBe(false);
    expect(shouldRenderLiveTurn([], active, true, false)).toBe(true);
  });
});

describe("cleanAssistantText", () => {
  it("keeps meaningful spacing after removing only leading blank lines", () => {
    expect(cleanAssistantText("\n \nAnswer\n\nDetail")).toBe("Answer\n\nDetail");
  });
});

describe("mobileTimeline", () => {
  it("preserves status, text, tool, managed subagent, and later text order", () => {
    const status = event("session.state", { detail: "Codex is working..." }, "status");
    status.occurredAt = 1;
    const firstText = event("assistant.text.delta", { text: "I’ll delegate to Charlie." }, "first-text");
    firstText.occurredAt = 2;
    const listAgents = event("tool", {
      tool: { name: "list_agents", output: "Charlie", state: "completed" },
    }, "list-agents");
    listAgents.itemID = "list-agents";
    listAgents.occurredAt = 3;
    const startAgent = event("tool", {
      tool: {
        name: "start_agent",
        input: JSON.stringify({ agentID: "charlie" }),
        output: JSON.stringify({ id: "delegation-charlie" }),
        state: "completed",
      },
    }, "start-agent");
    startAgent.itemID = "start-agent";
    startAgent.occurredAt = 4;
    const laterText = event("assistant.text.delta", { text: "More text" }, "later-text");
    laterText.occurredAt = 5;

    const items = mobileTimeline([], [status, firstText, listAgents, startAgent, laterText], false, {
      provider: "codex",
      delegations: [{
        id: "delegation-charlie",
        agentID: "charlie",
        childThreadID: "child-charlie",
        task: "Review the codebase",
        status: "running",
        agentName: "Charlie",
        parentTurnID: "turn",
        createdAt: 40,
        updatedAt: 40,
      }],
    });

    expect(items.map((item) => {
      if (item.type === "status") return `status:${item.text}`;
      if (item.type === "assistantText") return `text:${item.text}`;
      if (item.type === "activity") return `tool:${item.activity.event.payload.tool?.name}`;
      if (item.type === "activityGroup") return `tool:${item.group.activities[0]?.event.payload.tool?.name}`;
      if (item.type === "subagent") return `subagent:${item.run.title}`;
      return item.id;
    })).toEqual([
      "status:Codex is working...",
      "text:I’ll delegate to Charlie.",
      "tool:list_agents",
      "subagent:Charlie",
      "text:More text",
    ]);
    expect(shouldRenderLiveTurnFooter(
      items,
      latestTurn([status, firstText, listAgents, startAgent, laterText]),
      true,
    )).toBe(false);
  });

  it("uses runtime assistant text instead of duplicating its persisted message", () => {
    const assistantText = event("assistant.text", { text: "Canonical reply" }, "assistant-event");
    assistantText.occurredAt = 2;
    const items = mobileTimeline([{
      id: "assistant-message",
      role: "assistant",
      content: "Canonical reply",
      sourceEventID: "assistant-event",
      createdAt: 3,
    }], [assistantText]);

    expect(items).toMatchObject([{
      type: "assistantText",
      text: "Canonical reply",
    }]);
  });

  it("interleaves tool activity between user and assistant messages", () => {
    const messages = [
      { id: "user", role: "user" as const, content: "inspect it", createdAt: 1 },
      { id: "assistant", role: "assistant" as const, content: "Done", createdAt: 3 },
    ];
    const tool = event("tool", {
      tool: { name: "read_file", input: "package.json", output: "contents", state: "completed" },
    }, "tool");
    tool.occurredAt = 2;
    tool.itemID = "tool-1";
    expect(mobileTimeline(messages, [tool]).map((item) => item.id)).toEqual([
      "message:user",
      "activity-group:turn:activity:turn:tool-1",
      "message:assistant",
    ]);
  });

  it("collapses updates to one tool row and coalesces adjacent reasoning", () => {
    const running = event("tool", { tool: { name: "search", state: "running" } }, "running");
    running.itemID = "tool-1";
    const completed = event("tool", { tool: { name: "search", output: "found", state: "completed" } }, "completed");
    completed.itemID = "tool-1";
    completed.occurredAt = 2;
    const thoughtOne = event("reasoning.summary", { text: "Check " }, "thought-1");
    thoughtOne.itemID = "thought";
    thoughtOne.occurredAt = 3;
    const thoughtTwo = event("reasoning.summary", { text: "the types." }, "thought-2");
    thoughtTwo.itemID = "thought";
    thoughtTwo.occurredAt = 4;
    const items = mobileTimeline([], [running, completed, thoughtOne, thoughtTwo]);
    expect(items).toHaveLength(2);
    expect(items[0].type === "activityGroup" && items[0].group.activities[0]?.event.payload.tool?.state).toBe("completed");
    expect(items[1].type === "activity" && items[1].activity.reasoning).toBe("Check the types.");
  });

  it("keeps one stable live group as sequential calls arrive", () => {
    const first = event("command", {
      command: "git status --short",
      state: "completed",
    }, "first");
    first.itemID = "first";
    const second = event("tool", {
      tool: { name: "read_file", input: "SidePanel.tsx", state: "running" },
    }, "second");
    second.itemID = "second";
    second.occurredAt = 2;

    const before = mobileTimeline([], [first]);
    const after = mobileTimeline([], [first, second]);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({
      type: "activityGroup",
      id: before[0]?.id,
      group: {
        live: true,
        activities: [{ id: "activity:turn:first" }, { id: "activity:turn:second" }],
      },
    });
    if (after[0]?.type !== "activityGroup") throw new Error("Expected an activity group");
    expect(activityGroupPresentation(after[0].group)).toMatchObject({
      current: { id: "activity:turn:second" },
      currentPresentation: { icon: "read" },
      activeCount: 1,
    });
  });

  it("finalizes only at an explicit boundary and keeps one-offs specific", () => {
    const command = event("command", { command: "git status", state: "completed" }, "command");
    command.itemID = "command";
    const terminal = event("turn.terminal", { terminalState: "completed" }, "terminal");
    terminal.occurredAt = 2;

    expect(mobileTimeline([], [command, terminal])).toMatchObject([{
      type: "activityGroup",
      group: { live: false, activities: [{ id: "activity:turn:command" }] },
    }]);
  });

  it("keeps invisible usage inside a chain and splits at an approval request", () => {
    const first = event("command", { command: "git status", state: "completed" }, "first");
    first.itemID = "first";
    const usage = event("usage", { detail: "tokens" }, "usage");
    usage.occurredAt = 2;
    const second = event("tool", { tool: { name: "read_file", state: "completed" } }, "second");
    second.itemID = "second";
    second.occurredAt = 3;
    const approval = event("request.approval", { title: "Approve command" }, "approval");
    approval.occurredAt = 4;
    const third = event("command", { command: "pnpm test", state: "running" }, "third");
    third.itemID = "third";
    third.occurredAt = 5;

    const items = mobileTimeline([], [first, usage, second, approval, third]);
    expect(items).toMatchObject([
      { type: "activityGroup", group: { live: false, activities: [{ id: "activity:turn:first" }, { id: "activity:turn:second" }] } },
      { type: "activityGroup", group: { live: true, activities: [{ id: "activity:turn:third" }] } },
    ]);
  });

  it("summarizes normalized categories and parallel activity", () => {
    const command = event("command", { command: "pnpm test", state: "running" }, "command");
    command.itemID = "command";
    const read = event("tool", { tool: { name: "read-file", state: "running" } }, "read");
    read.itemID = "read";
    read.occurredAt = 2;
    const edit = event("tool", { tool: { name: "apply_patch", state: "completed" } }, "edit");
    edit.itemID = "edit";
    edit.occurredAt = 3;

    const item = mobileTimeline([], [command, read, edit])[0];
    if (item?.type !== "activityGroup") throw new Error("Expected an activity group");
    expect(activityGroupPresentation(item.group)).toMatchObject({
      activeCount: 2,
      completedLabel: "Edited files, read files, ran commands",
      completedIcon: "tool",
    });
  });

  it("hides provider diagnostics by default and reveals them on request", () => {
    const diagnostic = event("warning", { title: "Unknown provider event" }, "diagnostic");
    expect(mobileTimeline([], [diagnostic])).toEqual([]);
    expect(mobileTimeline([], [diagnostic], true)).toHaveLength(1);
  });

  it("keeps actionable warnings visible", () => {
    const actionable = event("warning", { title: "Provider failed to start" }, "actionable");
    actionable.nativeReference = {
      protocolName: "codex-app-server",
      eventType: "mcpServer/startupStatus/updated",
    };
    expect(mobileTimeline([], [actionable])).toHaveLength(1);
  });

  it("keeps one live native subagent row at its launch position", () => {
    const started = event("agent.activity", {
      agent: { id: "explorer", title: "explore_codebase", role: "explorer", status: "running" },
    }, "agent-started");
    started.occurredAt = 2;
    const warning = event("warning", { title: "Keep checking" }, "warning");
    warning.occurredAt = 3;
    const completed = event("agent.activity", {
      agent: { id: "explorer", title: "explore_codebase", status: "completed", output: "Done" },
    }, "agent-completed");
    completed.occurredAt = 4;

    const items = mobileTimeline([], [started, warning, completed], false, { provider: "codex" });
    expect(items.map((item) => item.type)).toEqual(["subagent", "activity"]);
    expect(items[0]).toMatchObject({
      id: "subagent:native:explorer",
      occurredAt: 2,
      run: { title: "Explore codebase", status: "completed", output: "Done" },
    });
  });

  it("replaces managed start and wait controls with a delegation chip", () => {
    const start = event("tool", {
      tool: {
        name: "start_agent",
        input: JSON.stringify({ agentID: "oxe" }),
        output: JSON.stringify({ id: "delegation-1" }),
        state: "completed",
      },
    }, "start");
    start.itemID = "start";
    start.occurredAt = 2;
    const wait = event("tool", {
      tool: { name: "wait_for_agents", state: "running" },
    }, "wait");
    wait.itemID = "wait";
    wait.occurredAt = 3;
    const delegations = [{
      id: "delegation-1",
      agentID: "oxe",
      childThreadID: "child",
      task: "Inspect the app",
      status: "running" as const,
      agentName: "Oxe",
      parentTurnID: "turn",
      createdAt: 20,
      updatedAt: 21,
    }];

    const items = mobileTimeline([], [start, wait], false, { provider: "codex", delegations });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      type: "subagent",
      id: "subagent:maxx:delegation-1",
      occurredAt: 2,
      run: { title: "Oxe", status: "running" },
    });
    expect(mobileTimeline([], [start, wait], true, { provider: "codex", delegations }))
      .toHaveLength(3);
  });
});

describe("activityPresentation", () => {
  it("presents a command as a subdued disclosure row", () => {
    const command = event("command", { title: "process list", command: "ps aux", output: "ok", state: "completed" });
    expect(activityPresentation({ id: "command", occurredAt: 1, event: command })).toEqual({
      icon: "command",
      verb: "Run",
      title: "process list",
      detail: "ps aux",
      output: "ok",
      files: undefined,
      state: "completed",
      isReasoning: false,
    });
  });

  it("turns compact verb-and-target tools into expandable disclosures", () => {
    const read = event("tool", {
      title: "read: /workspace/package.json",
      state: "pending",
      tool: { name: "read: /workspace/package.json", state: "pending" },
    });
    expect(activityPresentation({ id: "read", occurredAt: 1, event: read })).toMatchObject({
      icon: "read",
      verb: "read",
      title: "/workspace/package.json",
      detail: "/workspace/package.json",
    });
  });
});
