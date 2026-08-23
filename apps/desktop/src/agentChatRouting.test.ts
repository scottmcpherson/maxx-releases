import { describe, expect, it } from "vitest";
import type { AgentDefinition, ChatProvider } from "./contract/types";
import {
  MAXX_CHAT_COMMAND_ID,
  parseMaxxAgentChatCommand,
  type SlashCommandItem,
  withMaxxSlashCommands,
} from "./slashCommands";

function agent(name: string, provider: ChatProvider = "omp"): AgentDefinition {
  return {
    id: `agent-${name.toLocaleLowerCase().replaceAll(" ", "-")}`,
    name,
    instructions: "",
    provider,
    model: provider === "omp" ? "sparky/deepseek" : "Default",
    colorHex: "#aabbcc",
    createdAt: 0,
    updatedAt: 0,
  };
}

const bob = agent("Bob");
const reviewer = agent("Code Reviewer", "codex");
const agents = [bob, reviewer];

describe("Maxx agent-chat routing", () => {
  it("leaves a bare agent mention in the coordinator prompt", () => {
    expect(parseMaxxAgentChatCommand(
      "Investigate first, then delegate the plan to @Bob and verify his work.",
      agents,
    )).toBeNull();
    expect(parseMaxxAgentChatCommand("@Bob please implement this", agents)).toBeNull();
  });

  it("routes only the explicit /chat form to an agent side thread", () => {
    expect(parseMaxxAgentChatCommand("/chat @Bob please implement this", agents)).toEqual({
      agentIDs: [bob.id],
      prompt: "@Bob please implement this",
    });
    expect(parseMaxxAgentChatCommand("  /CHAT @code reviewer inspect this", agents)).toEqual({
      agentIDs: [reviewer.id],
      prompt: "@code reviewer inspect this",
    });
  });

  it("does not reinterpret similar commands or a non-leading mention", () => {
    expect(parseMaxxAgentChatCommand("/chatting @Bob hello", agents)).toBeNull();
    expect(parseMaxxAgentChatCommand("/chat please ask @Bob", agents)).toEqual({
      agentIDs: [],
      prompt: "please ask @Bob",
    });
    expect(parseMaxxAgentChatCommand("/chat @Unknown hello", agents)).toEqual({
      agentIDs: [],
      prompt: "@Unknown hello",
    });
  });

  it("keeps one Maxx-owned /chat command ahead of provider commands", () => {
    const providerCommands: SlashCommandItem[] = [
      {
        id: "codex:chat",
        name: "chat",
        invocation: "/CHAT",
        displayName: "Provider chat",
        description: "Conflicting provider command",
        kind: "command",
        source: "Codex",
        provider: "codex",
      },
      {
        id: "codex:model",
        name: "model",
        invocation: "/model",
        displayName: "Model",
        description: "Choose model",
        kind: "command",
        source: "Codex",
        provider: "codex",
      },
    ];

    const commands = withMaxxSlashCommands(providerCommands, "codex");
    expect(commands.map((command) => command.id)).toEqual([
      MAXX_CHAT_COMMAND_ID,
      "codex:model",
    ]);
    expect(commands[0]).toMatchObject({ invocation: "/chat", source: "Maxx" });
  });
});
