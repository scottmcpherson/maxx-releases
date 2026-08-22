import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EventKind, type ProviderRuntimeEvent } from "@/contract/types";
import { AgentActivityView } from "./AgentActivityView";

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
    sequence,
    occurredAt: sequence,
    kind: EventKind.agentActivity,
    payload: { agent },
  };
}

describe("AgentActivityView", () => {
  it("renders Codex-style active and done lists before revealing output", () => {
    const markup = renderToStaticMarkup(
      <AgentActivityView
        provider="codex"
        events={[
          event(1, {
            id: "research",
            title: "Research harness behavior",
            status: "completed",
            output: "Private completed output",
          }),
          event(2, {
            id: "implementation",
            title: "Implement provider adapters",
            status: "running",
            detail: "Private running detail",
          }),
        ]}
      />,
    );

    expect(markup).toContain("Active · 1");
    expect(markup).toContain("Done · 1");
    expect(markup).toContain("View Research harness behavior output");
    expect(markup).toContain("View Implement provider adapters output");
    expect(markup).toContain("flex-nowrap px-0 text-left");
    expect(markup).not.toContain("Private completed output");
    expect(markup).not.toContain("Private running detail");
  });

  it("keeps the native provider empty state when no activity exists", () => {
    const markup = renderToStaticMarkup(<AgentActivityView provider="openclaw" events={[]} />);

    expect(markup).toContain("No subagents yet");
    expect(markup).toContain("Native OpenClaw subagent activity");
  });
});
