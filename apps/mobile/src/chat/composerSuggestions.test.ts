import type { AgentDefinition, ProviderCommandOption } from "../types";
import { describe, expect, it } from "vitest";
import {
  applyComposerSuggestion,
  composerTokenAt,
  filterAgents,
  filterCommands,
  parseAgentChatCommand,
  withMaxxCommands,
} from "./composerSuggestions";

const agents: AgentDefinition[] = [
  { id: "charlie", name: "Charlie", instructions: "", provider: "codex", model: "default", colorHex: "#123456", createdAt: 1, updatedAt: 1 },
  { id: "reviewer", name: "Code Reviewer", instructions: "", provider: "claude", model: "sonnet", colorHex: "#654321", createdAt: 1, updatedAt: 1 },
];

const commands: ProviderCommandOption[] = [
  { id: "review", name: "review", invocation: "/review", displayName: "Review", description: "Review changes", kind: "prompt", source: "Codex", provider: "codex" },
  { id: "status", name: "status", invocation: "/status", displayName: "Status", kind: "command", source: "Codex", provider: "codex" },
];

describe("mobile composer suggestions", () => {
  it("recognizes command and agent tokens at a collapsed caret", () => {
    expect(composerTokenAt("please /rev", { start: 11, end: 11 })).toEqual({ kind: "command", from: 7, to: 11, query: "rev" });
    expect(composerTokenAt("ask @Code Rev", { start: 13, end: 13 })).toEqual({ kind: "agent", from: 4, to: 13, query: "Code Rev" });
    expect(composerTokenAt("https://maxx.app", { start: 16, end: 16 })).toBeNull();
    expect(composerTokenAt("@Cha", { start: 0, end: 4 })).toBeNull();
  });

  it("filters commands by invocation and agents prefix-first", () => {
    expect(filterCommands(commands, "sta").map((item) => item.id)).toEqual(["status"]);
    expect(filterAgents(agents, "review").map((item) => item.id)).toEqual(["reviewer"]);
  });

  it("completes commands and agents with the right spacing and caret", () => {
    const commandToken = composerTokenAt("/rev", { start: 4, end: 4 });
    expect(commandToken).not.toBeNull();
    expect(applyComposerSuggestion("/rev", commandToken!, { kind: "command", command: commands[0] })).toEqual({
      text: "/review ",
      selection: { start: 8, end: 8 },
    });
    const agentToken = composerTokenAt("ask @cha", { start: 8, end: 8 });
    expect(agentToken).not.toBeNull();
    expect(applyComposerSuggestion("ask @cha", agentToken!, { kind: "agent", agent: agents[0] })).toEqual({
      text: "ask @Charlie ",
      selection: { start: 13, end: 13 },
    });
  });

  it("keeps Maxx chat first without duplicating a provider chat command", () => {
    expect(withMaxxCommands(commands, "codex")[0].invocation).toBe("/chat");
    expect(withMaxxCommands([...commands, { ...commands[1], id: "provider-chat", invocation: "/chat" }], "codex")
      .filter((item) => item.invocation === "/chat")).toHaveLength(1);
  });

  it("routes only valid /chat @Agent prompts into an agent chat", () => {
    expect(parseAgentChatCommand("/chat @Charlie review this", agents)).toEqual({
      agentIDs: ["charlie"],
      prompt: "@Charlie review this",
    });
    expect(parseAgentChatCommand("/chat review this", agents)).toEqual({ agentIDs: [], prompt: "review this" });
    expect(parseAgentChatCommand("ordinary @Charlie prompt", agents)).toBeNull();
  });
});
