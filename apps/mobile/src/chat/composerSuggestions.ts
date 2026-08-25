import type { AgentDefinition, ChatProvider, ProviderCommandOption } from "../types";

export type ComposerSelection = { start: number; end: number };

export type ComposerToken =
  | { kind: "command"; from: number; to: number; query: string }
  | { kind: "agent"; from: number; to: number; query: string };

export type ComposerSuggestion =
  | { kind: "command"; command: ProviderCommandOption }
  | { kind: "agent"; agent: AgentDefinition };

export type AgentChatCommand = { agentIDs: string[]; prompt: string };

const QUERY_CHAR = /^[\p{L}\p{N}_:-]*$/u;
const WORD_CHAR = /[\p{L}\p{N}_]/u;

export function composerTokenAt(text: string, selection: ComposerSelection): ComposerToken | null {
  if (selection.start !== selection.end) return null;
  const caret = Math.max(0, Math.min(selection.end, text.length));
  if (caret === 0) return null;

  let boundary = caret - 1;
  while (boundary >= 0 && !/\s/u.test(text[boundary])) boundary -= 1;
  const from = boundary + 1;
  if (text[from] === "/") {
    if (from > 0 && !/\s/u.test(text[from - 1])) return null;
    const query = text.slice(from + 1, caret);
    if (!QUERY_CHAR.test(query)) return null;
    return { kind: "command", from, to: caret, query };
  }

  const head = text.slice(0, caret);
  const at = head.lastIndexOf("@");
  if (at < 0 || (at > 0 && WORD_CHAR.test(head[at - 1]))) return null;
  const query = head.slice(at + 1);
  if (/\n/u.test(query) || /\s\s/u.test(query) || query.startsWith(" ") || query.length > 48) return null;
  return { kind: "agent", from: at, to: caret, query };
}

export function filterCommands(
  items: readonly ProviderCommandOption[],
  query: string,
  limit = 24,
): ProviderCommandOption[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return items.slice(0, limit);
  return items
    .map((item, index) => ({ item, index, score: commandScore(item, needle) }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, limit)
    .map((entry) => entry.item);
}

function commandScore(item: ProviderCommandOption, needle: string) {
  const name = item.name.toLocaleLowerCase();
  const display = item.displayName.toLocaleLowerCase();
  const invocation = item.invocation.replace(/^[$/]/u, "").toLocaleLowerCase();
  const metadata = [item.description, item.kind, item.source, item.scope]
    .filter(Boolean)
    .join(" ")
    .toLocaleLowerCase();
  if (name === needle || invocation === needle) return 1_000;
  if (name.startsWith(needle)) return 900 - name.length;
  if (invocation.startsWith(needle)) return 860 - invocation.length;
  if (display.startsWith(needle)) return 820 - display.length;
  if (name.includes(needle)) return 560 - name.indexOf(needle);
  if (display.includes(needle)) return 520 - display.indexOf(needle);
  if (metadata.includes(needle)) return 120;
  return 0;
}

export function filterAgents(agents: readonly AgentDefinition[], query: string): AgentDefinition[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [...agents];
  const prefixed = agents.filter((agent) => agent.name.toLocaleLowerCase().startsWith(needle));
  const contained = agents.filter((agent) => {
    const name = agent.name.toLocaleLowerCase();
    return !name.startsWith(needle) && name.includes(needle);
  });
  return [...prefixed, ...contained];
}

export function applyComposerSuggestion(
  text: string,
  token: ComposerToken,
  suggestion: ComposerSuggestion,
): { text: string; selection: ComposerSelection } {
  const value = suggestion.kind === "agent"
    ? `@${suggestion.agent.name} `
    : `${suggestion.command.invocation}${suggestion.command.kind === "command" && !suggestion.command.argumentHint ? "" : " "}`;
  const next = text.slice(0, token.from) + value + text.slice(token.to);
  const caret = token.from + value.length;
  return { text: next, selection: { start: caret, end: caret } };
}

export function maxxChatCommand(provider: ChatProvider): ProviderCommandOption {
  return {
    id: "maxx:command:chat",
    name: "chat",
    invocation: "/chat",
    displayName: "Chat with an agent",
    description: "Open a focused chat with a configured @Agent",
    kind: "command",
    source: "Maxx",
    scope: "Maxx",
    argumentHint: "@Agent message",
    provider,
  };
}

export function withMaxxCommands(
  items: readonly ProviderCommandOption[],
  provider: ChatProvider,
): ProviderCommandOption[] {
  return [
    maxxChatCommand(provider),
    ...items.filter((item) => item.invocation.toLocaleLowerCase() !== "/chat"),
  ];
}

export function parseAgentChatCommand(text: string, agents: readonly AgentDefinition[]): AgentChatCommand | null {
  const match = /^\s*\/chat(?:\s+|$)/iu.exec(text);
  if (!match) return null;
  const prompt = text.slice(match[0].length);
  const mentioned = mentionedAgents(prompt, agents);
  if (mentioned.length === 0) return { agentIDs: [], prompt };
  const firstMention = `@${mentioned[0].name}`;
  if (!prompt.toLocaleLowerCase().startsWith(firstMention.toLocaleLowerCase())) {
    return { agentIDs: [], prompt };
  }
  return { agentIDs: mentioned.map((agent) => agent.id), prompt };
}

function mentionedAgents(text: string, agents: readonly AgentDefinition[]) {
  const orderedAgents = [...agents]
    .filter((agent) => agent.name.trim())
    .sort((left, right) => right.name.length - left.name.length);
  const lower = text.toLocaleLowerCase();
  const result: AgentDefinition[] = [];
  const seen = new Set<string>();
  let at = lower.indexOf("@");
  while (at >= 0) {
    if (at === 0 || !WORD_CHAR.test(text[at - 1])) {
      for (const agent of orderedAgents) {
        const name = agent.name.toLocaleLowerCase();
        const end = at + 1 + name.length;
        if (lower.startsWith(name, at + 1) && (text[end] === undefined || !WORD_CHAR.test(text[end]))) {
          if (!seen.has(agent.id)) {
            seen.add(agent.id);
            result.push(agent);
          }
          at += name.length;
          break;
        }
      }
    }
    at = lower.indexOf("@", at + 1);
  }
  return result;
}
