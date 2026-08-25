import type {
  AgentDelegation,
  ChatMessage,
  ChatProvider,
  ChatThread,
  RuntimeEvent,
  RuntimeFileChange,
  RuntimeItemState,
} from "../types";
import { isProviderDiagnostic } from "../../../../shared/providerDiagnostics";
import {
  buildManagedSubagentRuns,
  buildNativeSubagentRuns,
  type MobileSubagentRun,
} from "./subagents";

export type MobileTurnState = {
  active: boolean;
  text: string;
  error: string;
  turnID: string | null;
  sourceEventID: string | null;
};

const ACTIVITY_KINDS = new Set([
  "command",
  "tool",
  "file.change",
  "diff",
  "plan",
  "warning",
  "error",
]);

export type MobileActivity = {
  id: string;
  occurredAt: number;
  event: RuntimeEvent;
  reasoning?: string;
};

export type MobileTimelineItem =
  | { type: "message"; id: string; occurredAt: number; message: ChatMessage }
  | { type: "assistantText"; id: string; occurredAt: number; turnID: string; text: string }
  | { type: "status"; id: string; occurredAt: number; turnID: string; text: string }
  | { type: "subagent"; id: string; occurredAt: number; run: MobileSubagentRun }
  | { type: "activity"; id: string; occurredAt: number; activity: MobileActivity };

export type MobileSubagentContext = {
  provider: ChatProvider;
  delegations?: readonly AgentDelegation[];
};

export type MobileActivityPresentation = {
  verb: string;
  title?: string;
  detail?: string;
  output?: string;
  files?: RuntimeFileChange[];
  state?: RuntimeItemState;
  isReasoning: boolean;
};

export function cleanAssistantText(text: string) {
  return text.replace(/^(?:[\t ]*\r?\n)+/, "");
}

export function compareRuntimeEvents(a: RuntimeEvent, b: RuntimeEvent) {
  return a.occurredAt - b.occurredAt
    || (a.sequence ?? 0) - (b.sequence ?? 0)
    || a.id.localeCompare(b.id);
}

export function orderedEvents(events: readonly RuntimeEvent[]) {
  return [...events].sort(compareRuntimeEvents);
}

/** Build the visible mobile transcript in the canonical runtime-event order. */
export function mobileTimeline(
  messages: ChatMessage[],
  events: RuntimeEvent[],
  showProviderDiagnostics = false,
  subagents?: MobileSubagentContext,
): MobileTimelineItem[] {
  return mobileTimelineFromOrderedEvents(
    messages,
    orderedEvents(events),
    showProviderDiagnostics,
    subagents,
  );
}

export function mobileTimelineFromOrderedEvents(
  messages: ChatMessage[],
  events: readonly RuntimeEvent[],
  showProviderDiagnostics = false,
  subagents?: MobileSubagentContext,
): MobileTimelineItem[] {
  const activities: MobileActivity[] = [];
  const assistantTextRows: Extract<MobileTimelineItem, { type: "assistantText" }>[] = [];
  const statusRows: Extract<MobileTimelineItem, { type: "status" }>[] = [];
  const indexByIdentity = new Map<string, number>();
  const statusIndexByTurn = new Map<string, number>();
  const reasoningParts = new Map<number, string[]>();
  let previousAssistantTextIndex: number | null = null;
  let previousReasoningIndex: number | null = null;

  events.forEach((event, eventIndex) => {
    const occurredAt = event.occurredAt + (event.sequence ?? eventIndex) / 1_000_000;
    if (event.kind === "assistant.text" || event.kind === "assistant.text.delta") {
      previousReasoningIndex = null;
      const text = typeof event.payload.text === "string" ? event.payload.text : "";
      const previous = previousAssistantTextIndex === null
        ? undefined
        : assistantTextRows[previousAssistantTextIndex];
      if (previous?.turnID === event.turnID) {
        assistantTextRows[previousAssistantTextIndex!] = {
          ...previous,
          text: cleanAssistantText(previous.text + text),
        };
      } else {
        previousAssistantTextIndex = assistantTextRows.length;
        assistantTextRows.push({
          type: "assistantText",
          id: `assistant:${event.turnID}:${event.id}`,
          occurredAt,
          turnID: event.turnID,
          text: cleanAssistantText(text),
        });
      }
      return;
    }

    // Any non-text event ends the current assistant block, even when that
    // event is hidden from the normal transcript. This preserves the launch
    // position of a managed subagent between text emitted before and after it.
    previousAssistantTextIndex = null;

    if (!showProviderDiagnostics && isProviderDiagnostic(event)) return;

    if (event.kind === "session.state") {
      previousReasoningIndex = null;
      const existing = statusIndexByTurn.get(event.turnID);
      const text = typeof event.payload.detail === "string" ? event.payload.detail : "";
      if (existing === undefined) {
        statusIndexByTurn.set(event.turnID, statusRows.length);
        statusRows.push({
          type: "status",
          id: `status:${event.turnID}`,
          occurredAt,
          turnID: event.turnID,
          text,
        });
      } else {
        statusRows[existing] = { ...statusRows[existing], text };
      }
      return;
    }

    if (!showProviderDiagnostics && isManagedAgentControl(event)) return;

    if (event.kind === "reasoning.summary") {
      const identity = `${event.turnID}:${event.itemID ?? "summary"}`;
      const text = typeof event.payload.text === "string" ? event.payload.text : "";
      if (previousReasoningIndex !== null) {
        const previous = activities[previousReasoningIndex];
        if (`${previous.event.turnID}:${previous.event.itemID ?? "summary"}` === identity) {
          activities[previousReasoningIndex] = {
            ...previous,
            event,
          };
          reasoningParts.get(previousReasoningIndex)?.push(text);
          return;
        }
      }
      previousReasoningIndex = activities.length;
      reasoningParts.set(previousReasoningIndex, [text]);
      activities.push({
        id: `activity:reasoning:${identity}:${event.id}`,
        occurredAt,
        event,
        reasoning: text,
      });
      return;
    }

    previousReasoningIndex = null;
    if (!ACTIVITY_KINDS.has(event.kind)) return;
    const identity = `${event.turnID}:${event.itemID ?? `${event.kind}:${event.id}`}`;
    const existing = indexByIdentity.get(identity);
    if (existing !== undefined) {
      activities[existing] = { ...activities[existing], event };
      return;
    }
    indexByIdentity.set(identity, activities.length);
    activities.push({
      id: `activity:${identity}`,
      occurredAt,
      event,
    });
  });

  for (const [index, parts] of reasoningParts) {
    activities[index] = { ...activities[index], reasoning: parts.join("") };
  }

  const provider = subagents?.provider ?? "codex";
  const nativeRuns = buildNativeSubagentRuns(events, provider);
  const managedRuns = buildManagedSubagentRuns(
    subagents?.delegations ?? [],
    provider,
  );
  const managedLaunchTimes = managedSubagentLaunchTimes(events, subagents?.delegations ?? []);
  const terminalTurnIDs = new Set(
    events.filter((event) => event.kind === "turn.terminal").map((event) => event.turnID),
  );
  const subagentRows = [...nativeRuns, ...managedRuns].map((run) => ({
    type: "subagent" as const,
    id: `subagent:${run.displayID}`,
    occurredAt: run.source === "maxx" ? managedLaunchTimes.get(run.id) ?? run.startedAt : run.startedAt,
    run,
  }));

  const rows: MobileTimelineItem[] = [
    ...messages
      .filter((message) => (
        message.role !== "system"
        && (message.role !== "assistant" || !message.sourceEventID)
      ))
      .map((message) => ({
        type: "message" as const,
        id: `message:${message.id}`,
        occurredAt: message.createdAt,
        message,
      })),
    ...assistantTextRows.filter((row) => Boolean(row.text)),
    ...statusRows.filter((row) => !terminalTurnIDs.has(row.turnID) && Boolean(row.text)),
    ...activities.map((activity) => ({
      type: "activity" as const,
      id: activity.id,
      occurredAt: activity.occurredAt,
      activity,
    })),
    ...subagentRows,
  ];
  return rows.sort((a, b) => a.occurredAt - b.occurredAt || a.id.localeCompare(b.id));
}

function isManagedAgentControl(event: RuntimeEvent) {
  if (event.kind !== "tool") return false;
  const name = event.payload.tool?.name;
  return name === "start_agent" || name === "wait_for_agents";
}

function managedSubagentLaunchTimes(
  events: readonly RuntimeEvent[],
  delegations: readonly AgentDelegation[],
) {
  const launchTimes = new Map<string, number>();
  const unmatched = new Set(delegations.map((delegation) => delegation.id));
  for (const event of events) {
    if (event.kind !== "tool" || event.payload.tool?.name !== "start_agent") continue;
    const text = `${event.payload.tool.input ?? ""}\n${event.payload.tool.output ?? ""}`;
    const candidates = delegations.filter((delegation) => (
      unmatched.has(delegation.id)
      && (!delegation.parentTurnID || delegation.parentTurnID === event.turnID)
    ));
    const matched = candidates.find((delegation) => text.includes(delegation.id))
      ?? candidates.find((delegation) => text.includes(delegation.agentID))
      ?? candidates[0];
    if (!matched) continue;
    launchTimes.set(matched.id, event.occurredAt + (event.sequence ?? 0) / 1_000_000);
    unmatched.delete(matched.id);
  }
  return launchTimes;
}

export function activityPresentation(activity: MobileActivity): MobileActivityPresentation {
  const { event, reasoning } = activity;
  const payload = event.payload;
  if (reasoning !== undefined) {
    return { verb: "Thought briefly", detail: reasoning, isReasoning: true };
  }
  const compactTool = event.kind === "tool"
    ? payload.tool?.name.match(/^([^:\n]{1,30}):\s*(.+)$/)
    : undefined;
  const compactToolVerb = compactTool?.[1]?.trim();
  const compactToolTarget = compactTool?.[2]?.trim();
  const verb = event.kind === "command"
    ? "Run"
    : event.kind === "file.change"
      ? "Edit"
      : event.kind === "diff"
        ? "Diff"
        : event.kind === "plan"
          ? "Plan"
        : event.kind === "warning"
          ? "Warning"
          : event.kind === "error"
            ? "Error"
            : compactToolVerb ?? payload.tool?.name ?? payload.title ?? "Tool";
  const rawTitle = event.kind === "command"
    ? payload.title ?? payload.command
    : event.kind === "tool"
      ? compactToolTarget ?? payload.title ?? payload.tool?.input
      : payload.title ?? payload.files?.map((file) => file.path).join(", ");
  const title = firstLine(rawTitle);
  const planDetail = payload.plan?.map((step) => `${step.state === "completed" ? "✓" : "○"} ${step.title}`).join("\n");
  return {
    verb,
    title: title && title !== verb ? title : undefined,
    detail: payload.command ?? payload.tool?.input ?? payload.detail ?? payload.error?.detail ?? planDetail ?? compactToolTarget,
    output: payload.output ?? payload.tool?.output ?? payload.diff ?? payload.error?.message,
    files: payload.files,
    state: payload.state ?? payload.tool?.state,
    isReasoning: false,
  };
}

function firstLine(text: string | undefined) {
  const line = text?.split("\n")[0]?.trim();
  if (!line) return undefined;
  return line.length > 80 ? `${line.slice(0, 80)}…` : line;
}

export function latestTurn(events: ChatThread["runtimeEvents"]): MobileTurnState {
  return latestTurnFromOrderedEvents(orderedEvents(events));
}

export function latestTurnFromOrderedEvents(
  ordered: readonly RuntimeEvent[],
): MobileTurnState {
  const latest = ordered[ordered.length - 1];
  if (!latest) return {
    active: false,
    text: "",
    error: "",
    turnID: null,
    sourceEventID: null,
  };
  const turn = ordered.filter((event) => event.turnID === latest.turnID);
  const terminal = [...turn].reverse().find((event) => event.kind === "turn.terminal");
  const failure = [...turn].reverse().find((event) => event.kind === "error");
  const error = failure?.payload.error?.message || failure?.payload.title || failure?.payload.detail || "";
  const assistantTextEvents = turn
    .filter((event) => (event.kind === "assistant.text" || event.kind === "assistant.text.delta") && typeof event.payload.text === "string");
  const text = assistantTextEvents
    .map((event) => event.payload.text)
    .join("");
  return {
    active: !terminal,
    text: cleanAssistantText(text),
    error,
    turnID: latest.turnID,
    sourceEventID: assistantTextEvents[0]?.id ?? null,
  };
}

export function shouldRenderLiveTurn(
  messages: ChatMessage[],
  turn: MobileTurnState,
  sending: boolean,
  waitingForSubmittedMessage: boolean,
): boolean {
  if (waitingForSubmittedMessage) return false;
  if (sending || turn.active || !!turn.error) return true;
  if (!turn.text || !turn.sourceEventID) return false;
  return !messages.some((message) => (
    message.role === "assistant" && message.sourceEventID === turn.sourceEventID
  ));
}

export function shouldRenderLiveTurnFooter(
  timeline: readonly MobileTimelineItem[],
  turn: MobileTurnState,
  showLiveTurn: boolean,
) {
  if (!showLiveTurn) return false;
  if (turn.error || !turn.turnID) return true;
  return !timeline.some((item) => (
    (item.type === "assistantText" || item.type === "status")
    && item.turnID === turn.turnID
  ));
}
