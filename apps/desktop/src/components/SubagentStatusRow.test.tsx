import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AgentDefinition } from "@/contract/types";
import { SubagentStatusRow, subagentStatusText } from "./SubagentStatusRow";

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

describe("SubagentStatusRow", () => {
  it("renders a native subagent as a compact status pill", () => {
    const markup = renderToStaticMarkup(
      <SubagentStatusRow
        name="Explore codebase"
        status="running"
        onOpen={() => undefined}
      />,
    );

    expect(markup).toContain("Explore codebase");
    expect(markup).toContain("started working");
    expect(markup).toContain("Open Explore codebase in Subagents");
    expect(markup).toMatch(/^<div class="flex min-w-0/);
  });

  it("uses the saved Maxx agent avatar in the same presentation", () => {
    const markup = renderToStaticMarkup(
      <SubagentStatusRow name="Bob" status="completed" agent={bob} onOpen={() => undefined} />,
    );

    expect(markup).toContain("Bob avatar");
    expect(markup).toContain("finished");
  });

  it("maps every lifecycle status to stable user-facing text", () => {
    expect(subagentStatusText("pending")).toBe("queued");
    expect(subagentStatusText("running")).toBe("started working");
    expect(subagentStatusText("waiting")).toBe("waiting");
    expect(subagentStatusText("completed")).toBe("finished");
    expect(subagentStatusText("failed")).toBe("failed");
    expect(subagentStatusText("cancelled")).toBe("cancelled");
    expect(subagentStatusText("needs_attention")).toBe("needs attention");
  });
});
