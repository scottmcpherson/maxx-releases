import type {
  AgentDefinition,
  AgentDelegation,
  ChatProvider,
  ChatThread,
  RuntimeAgentStatus,
  RuntimeEvent,
} from "../types";

export type MobileSubagentRun = {
  id: string;
  displayID: string;
  source: "native" | "maxx";
  provider: ChatProvider;
  title: string;
  status: RuntimeAgentStatus;
  startedAt: number;
  updatedAt: number;
  parentID?: string;
  role?: string;
  model?: string;
  detail?: string;
  output?: string;
  task?: string;
  needsAttention?: string;
  attempt?: number;
  agentID?: string;
  childThreadID?: string;
  agent?: AgentDefinition;
};

export function formatSubagentName(value: string) {
  const label = value.replace(/_+/g, " ").trim().replace(/\s+/g, " ");
  return label ? `${label.charAt(0).toUpperCase()}${label.slice(1)}` : "Subagent";
}

export function isSubagentActive(status: RuntimeAgentStatus) {
  return status === "pending" || status === "running" || status === "waiting";
}

export function subagentStatusText(status: RuntimeAgentStatus, needsAttention?: string) {
  if (needsAttention) return "needs attention";
  switch (status) {
    case "pending": return "queued";
    case "running": return "started working";
    case "waiting": return "waiting";
    case "completed": return "finished";
    case "failed": return "failed";
    case "cancelled": return "cancelled";
    case "idle": return "idle";
  }
}

export function delegationStatus(delegation: AgentDelegation): RuntimeAgentStatus {
  if (delegation.needsAttention || delegation.status === "needs_attention") return "waiting";
  if (delegation.terminalState === "completed") return "completed";
  if (delegation.terminalState === "failed") return "failed";
  if (delegation.terminalState === "cancelled" || delegation.terminalState === "interrupted") {
    return "cancelled";
  }
  return delegation.status;
}

export function buildNativeSubagentRuns(
  events: readonly RuntimeEvent[],
  provider: ChatProvider,
): MobileSubagentRun[] {
  const runs = new Map<string, MobileSubagentRun>();
  for (const event of events) {
    if (event.kind !== "agent.activity" || !event.payload.agent) continue;
    const agent = event.payload.agent;
    const previous = runs.get(agent.id);
    runs.set(agent.id, {
      ...previous,
      ...agent,
      id: agent.id,
      displayID: `native:${agent.id}`,
      source: "native",
      provider,
      title: formatSubagentName(agent.title),
      parentID: agent.parentID ?? previous?.parentID,
      role: agent.role ?? previous?.role,
      model: agent.model ?? previous?.model,
      detail: agent.detail ?? previous?.detail,
      output: agent.output ?? previous?.output,
      startedAt: previous?.startedAt ?? event.occurredAt + (event.sequence ?? 0) / 1_000_000,
      updatedAt: event.occurredAt,
    });
  }
  return [...runs.values()].sort(compareRuns);
}

export function buildManagedSubagentRuns(
  delegations: readonly AgentDelegation[],
  fallbackProvider: ChatProvider,
  agents: readonly AgentDefinition[] = [],
): MobileSubagentRun[] {
  const agentsByID = new Map(agents.map((agent) => [agent.id, agent]));
  return delegations.map((delegation) => {
    const agent = agentsByID.get(delegation.agentID);
    return {
      id: delegation.id,
      displayID: `maxx:${delegation.id}`,
      source: "maxx" as const,
      provider: delegation.provider ?? agent?.provider ?? fallbackProvider,
      title: delegation.agentName?.trim() || agent?.name || "Maxx agent",
      status: delegationStatus(delegation),
      startedAt: delegation.createdAt,
      updatedAt: delegation.updatedAt,
      model: delegation.model ?? agent?.model,
      detail: delegation.detail ?? delegation.needsAttention ?? delegation.task,
      output: delegation.output,
      task: delegation.task,
      needsAttention: delegation.needsAttention,
      attempt: delegation.attempt,
      agentID: delegation.agentID,
      childThreadID: delegation.childThreadID,
      agent,
    };
  }).sort(compareRuns);
}

export function buildSubagentRuns(
  thread: Pick<ChatThread, "provider" | "runtimeEvents" | "delegations">,
  agents: readonly AgentDefinition[] = [],
) {
  return [
    ...buildNativeSubagentRuns(thread.runtimeEvents, thread.provider),
    ...buildManagedSubagentRuns(thread.delegations ?? [], thread.provider, agents),
  ].sort(compareRuns);
}

function compareRuns(left: MobileSubagentRun, right: MobileSubagentRun) {
  return left.startedAt - right.startedAt || left.displayID.localeCompare(right.displayID);
}
