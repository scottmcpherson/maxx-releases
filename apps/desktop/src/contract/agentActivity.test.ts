import { describe, expect, it } from "vitest";
import { buildAgentRuns, countSubagents, hasSubagentActivity } from "./agentActivity";
import { EventKind, type AgentDelegation, type ProviderRuntimeEvent } from "./types";

function event(
  sequence: number,
  agent: ProviderRuntimeEvent["payload"]["agent"],
): ProviderRuntimeEvent {
  return {
    schemaVersion: 1,
    id: `event-${sequence}`,
    providerInstanceID: "provider",
    threadID: "thread",
    turnID: "turn",
    itemID: agent ? `item-${agent.id}` : undefined,
    sequence,
    occurredAt: sequence,
    kind: EventKind.agentActivity,
    payload: { agent },
  };
}

describe("buildAgentRuns", () => {
  it("folds lifecycle patches without losing identity", () => {
    const runs = buildAgentRuns([
      event(1, { id: "research", title: "Research", role: "explorer", status: "running" }),
      event(2, { id: "research", title: "Research", status: "completed", output: "Done" }),
    ]);

    expect(runs).toEqual([expect.objectContaining({
      id: "research",
      title: "Research",
      role: "explorer",
      status: "completed",
      output: "Done",
      startedAt: 1,
      updatedAt: 2,
    })]);
  });

  it("preserves parent linkage and first-seen ordering", () => {
    const runs = buildAgentRuns([
      event(2, { id: "child", parentID: "parent", title: "Child", status: "running" }),
      event(1, { id: "parent", title: "Parent", status: "running" }),
    ]);
    expect(runs.map((run) => run.id)).toEqual(["parent", "child"]);
    expect(runs[1].parentID).toBe("parent");
  });
});

describe("hasSubagentActivity", () => {
  it("recognizes a durable delegation without native runtime events", () => {
    const delegation = {
      id: "delegation-1",
      agentID: "bob",
      childThreadID: "child-1",
      task: "Implement the plan",
      status: "running",
      createdAt: 1,
      updatedAt: 1,
    } satisfies AgentDelegation;

    expect(hasSubagentActivity([], [delegation])).toBe(true);
    expect(hasSubagentActivity([], [])).toBe(false);
  });
});

describe("countSubagents", () => {
  it("combines native harness and Maxx-managed subagents", () => {
    const delegations = [{
      id: "delegation-1",
      agentID: "bob",
      childThreadID: "child-1",
      task: "Implement the plan",
      status: "running",
      createdAt: 1,
      updatedAt: 1,
    }] satisfies AgentDelegation[];
    const events = [
      event(1, { id: "research", title: "Research", status: "completed" }),
    ];

    expect(countSubagents(events, delegations)).toEqual({ total: 2, active: 1, done: 1 });
  });

  it("uses terminal Maxx delegation state as authoritative", () => {
    const delegations = [{
      id: "delegation-1",
      agentID: "bob",
      childThreadID: "child-1",
      task: "Implement the plan",
      status: "running",
      terminalState: "completed",
      createdAt: 1,
      updatedAt: 2,
    }] satisfies AgentDelegation[];

    expect(countSubagents([], delegations)).toEqual({ total: 1, active: 0, done: 1 });
  });
});
