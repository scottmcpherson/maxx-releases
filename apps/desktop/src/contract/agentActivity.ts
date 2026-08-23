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

export function hasSubagentActivity(
  events: ProviderRuntimeEvent[],
  delegations: AgentDelegation[] | undefined,
): boolean {
  return events.some((event) => event.kind === EventKind.agentActivity)
    || Boolean(delegations?.length);
}
