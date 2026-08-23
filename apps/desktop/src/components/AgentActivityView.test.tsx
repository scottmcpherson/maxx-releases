import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  EventKind,
  type AgentDefinition,
  type ChatThread,
  type ProviderRuntimeEvent,
} from "@/contract/types";
import { AgentActivityDetail, AgentActivityView, buildManagedAgentRuns } from "./AgentActivityView";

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

  it("formats identifier-style native subagent names in the list and detail view", () => {
    const events = [event(1, {
      id: "explorer",
      title: "explore_codebase",
      status: "completed",
      output: "Done",
    })];
    const list = renderToStaticMarkup(<AgentActivityView provider="codex" events={events} />);
    const detail = renderToStaticMarkup(
      <AgentActivityView provider="codex" events={events} selectedRunID="native:explorer" />,
    );

    expect(list).toContain("Explore codebase");
    expect(detail).toContain("Explore codebase");
    expect(list).not.toContain("explore_codebase");
    expect(detail).not.toContain("explore_codebase");
  });

  it("keeps the native provider empty state when no activity exists", () => {
    const markup = renderToStaticMarkup(<AgentActivityView provider="openclaw" events={[]} />);

    expect(markup).toContain("No subagents yet");
    expect(markup).toContain("Native OpenClaw subagents and delegated Maxx agents");
  });

  it("merges a configured Maxx agent with native activity and labels both sources", () => {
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
    const markup = renderToStaticMarkup(
      <AgentActivityView
        provider="codex"
        events={[event(1, { id: "research", title: "Research", status: "running" })]}
        agents={[bob]}
        delegations={[{
          id: "delegation-1",
          agentID: bob.id,
          childThreadID: "child-1",
          task: "Implement the plan",
          status: "completed",
          output: "Implemented and tested",
          provider: "omp",
          model: "sparky/deepseek",
          createdAt: 2,
          updatedAt: 3,
        }]}
      />,
    );

    expect(markup).toContain("Active · 1");
    expect(markup).toContain("Done · 1");
    expect(markup).toContain("Bob");
    expect(markup).toContain("Maxx agent · OMP · sparky/deepseek");
    expect(markup).toContain("Native Codex");
    expect(markup).toContain("completed");
  });

  it("falls back to the linked child transcript for managed output", () => {
    const child = {
      id: "child-1",
      title: "Bob implementation",
      provider: "omp",
      model: "sparky/deepseek",
      messages: [{
        id: "answer",
        role: "assistant",
        content: "Child transcript result",
        createdAt: 4,
      }],
      runtimeEvents: [],
      interactionRequests: [],
      createdAt: 2,
      updatedAt: 4,
    } as ChatThread;
    const [run] = buildManagedAgentRuns({
      delegations: [{
        id: "delegation-1",
        agentID: "missing-agent",
        childThreadID: child.id,
        task: "Implement the plan",
        status: "completed",
        createdAt: 2,
        updatedAt: 4,
      }],
      agents: [],
      childThreads: [child],
      fallbackProvider: "codex",
    });

    expect(run).toMatchObject({
      source: "maxx",
      provider: "omp",
      model: "sparky/deepseek",
      output: "Child transcript result",
      childThread: child,
    });
  });

  it("shows managed attention, retry, and linked transcript details", () => {
    const child = {
      id: "child-1",
      title: "Bob implementation",
      provider: "omp",
      model: "sparky/deepseek",
      messages: [
        { id: "task", role: "user", content: "Fix the failing test", createdAt: 2 },
        { id: "answer", role: "assistant", content: "I need the expected fixture", createdAt: 3 },
      ],
      runtimeEvents: [],
      interactionRequests: [],
      createdAt: 2,
      updatedAt: 3,
    } as ChatThread;
    const [run] = buildManagedAgentRuns({
      delegations: [{
        id: "delegation-1",
        agentID: "bob",
        childThreadID: child.id,
        task: "Fix the failing test",
        status: "needs_attention",
        needsAttention: "Expected fixture is missing",
        attempt: 2,
        createdAt: 2,
        updatedAt: 3,
      }],
      agents: [],
      childThreads: [child],
      fallbackProvider: "codex",
    });
    const markup = renderToStaticMarkup(<AgentActivityDetail run={run} onBack={() => {}} />);

    expect(markup).toContain("Needs attention: Expected fixture is missing");
    expect(markup).toContain("Attempt 2");
    expect(markup).toContain("Agent chat");
    expect(markup).toContain("Fix the failing test");
    expect(markup).toContain("I need the expected fixture");
  });

  it("surfaces managed attention in the collapsed list", () => {
    const markup = renderToStaticMarkup(
      <AgentActivityView
        provider="codex"
        events={[]}
        delegations={[{
          id: "delegation-1",
          agentID: "bob",
          childThreadID: "child-1",
          task: "Implement the plan",
          status: "needs_attention",
          needsAttention: "Review required",
          createdAt: 2,
          updatedAt: 3,
        }]}
      />,
    );

    expect(markup).toContain("needs attention");
    expect(markup).toContain("Active · 1");
  });

  it("can open a specific managed run directly from the transcript", () => {
    const markup = renderToStaticMarkup(
      <AgentActivityView
        provider="codex"
        events={[]}
        selectedRunID="maxx:delegation-1"
        delegations={[{
          id: "delegation-1",
          agentID: "bob",
          agentName: "Bob",
          childThreadID: "child-1",
          task: "Implement the plan",
          status: "completed",
          output: "The delegated implementation is ready.",
          createdAt: 2,
          updatedAt: 3,
        }]}
      />,
    );

    expect(markup).toContain("Bob");
    expect(markup).toContain("The delegated implementation is ready.");
    expect(markup).toContain("Back to Subagents");
    expect(markup).not.toContain("Done · 1");
  });
});
