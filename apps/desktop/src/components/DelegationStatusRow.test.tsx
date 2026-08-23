import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AgentDefinition, AgentDelegation } from "@/contract/types";
import {
  DelegationStatusRow,
  delegationStatusText,
  formatDelegationElapsed,
} from "./DelegationStatusRow";

const bob: AgentDefinition = {
  id: "bob",
  name: "Bob",
  instructions: "Implement carefully",
  provider: "omp",
  model: "sparky/deepseek",
  colorHex: "#336699",
  createdAt: 1,
  updatedAt: 1,
};

function delegation(overrides: Partial<AgentDelegation> = {}): AgentDelegation {
  return {
    id: "delegation-1",
    agentID: "bob",
    childThreadID: "child-1",
    task: "Implement the plan",
    status: "completed",
    createdAt: 100,
    updatedAt: 820,
    ...overrides,
  };
}

describe("DelegationStatusRow", () => {
  it("renders a completed delegation as one clickable, timed handoff row", () => {
    const markup = renderToStaticMarkup(
      <DelegationStatusRow delegation={delegation()} agent={bob} onOpen={() => undefined} />,
    );

    expect(markup).toContain("Bob completed");
    expect(markup).toContain("· 12m");
    expect(markup).toContain("Open Bob in Subagents");
    expect(markup).toContain("Bob avatar");
  });

  it("uses explicit terminal and attention wording", () => {
    expect(delegationStatusText(delegation({ status: "running" }), "Bob")).toBe("Bob is working…");
    expect(delegationStatusText(delegation({ status: "needs_attention" }), "Bob")).toBe("Bob needs attention");
    expect(delegationStatusText(delegation({ status: "failed" }), "Bob")).toBe("Bob failed");
    expect(delegationStatusText(delegation({ status: "cancelled" }), "Bob")).toBe("Bob was cancelled");
  });

  it("formats the compact elapsed duration", () => {
    expect(formatDelegationElapsed(100, 120)).toBe("<1m");
    expect(formatDelegationElapsed(100, 820)).toBe("12m");
    expect(formatDelegationElapsed(100, 7_300)).toBe("2h");
  });
});
