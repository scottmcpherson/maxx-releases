import { orderedEvents } from "./timeline";
import type {
  AgentDelegation,
  ProviderRuntimeEvent,
  RuntimeAgentActivity,
  RuntimeAgentStatus,
} from "./types";
import { EventKind } from "./types";

export interface AgentRun extends RuntimeAgentActivity {
  turnID: string;
  startedAt: number;
  updatedAt: number;
}

export function buildAgentRuns(events: ProviderRuntimeEvent[]): AgentRun[] {
  const runs = new Map<string, AgentRun>();
  for (const event of orderedEvents(events)) {
    if (event.kind !== EventKind.agentActivity || !event.payload.agent) continue;
    const agent = event.payload.agent;
    const previous = runs.get(agent.id);
    runs.set(agent.id, {
      ...previous,
      ...agent,
      parentID: agent.parentID ?? previous?.parentID,
      role: agent.role ?? previous?.role,
      model: agent.model ?? previous?.model,
      detail: agent.detail ?? previous?.detail,
      output: agent.output ?? previous?.output,
      turnID: previous?.turnID ?? event.turnID,
      startedAt: previous?.startedAt ?? event.occurredAt,
      updatedAt: event.occurredAt,
    });
  }
  return [...runs.values()].sort(
    (left, right) => left.startedAt - right.startedAt || left.id.localeCompare(right.id),
  );
}

export function isAgentActive(status: RuntimeAgentStatus): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

export function delegationAgentStatus(delegation: AgentDelegation): RuntimeAgentStatus {
  if (delegation.needsAttention || delegation.status === "needs_attention") return "waiting";
  if (delegation.terminalState === "completed") return "completed";
  if (delegation.terminalState === "failed") return "failed";
  if (delegation.terminalState === "cancelled" || delegation.terminalState === "interrupted") {
    return "cancelled";
  }
  return delegation.status;
}

export interface SubagentCounts {
  total: number;
  active: number;
  done: number;
}

export function countSubagents(
  events: ProviderRuntimeEvent[],
  delegations: AgentDelegation[] | undefined,
): SubagentCounts {
  const statuses = [
    ...buildAgentRuns(events).map((run) => run.status),
    ...(delegations ?? []).map(delegationAgentStatus),
  ];
  const active = statuses.filter(isAgentActive).length;
  return { total: statuses.length, active, done: statuses.length - active };
}

export function hasSubagentActivity(
  events: ProviderRuntimeEvent[],
  delegations: AgentDelegation[] | undefined,
): boolean {
  return events.some((event) => event.kind === EventKind.agentActivity)
    || Boolean(delegations?.length);
}
