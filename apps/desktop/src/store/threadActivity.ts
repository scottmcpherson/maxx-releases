// Shared turn-activity helpers for sidebar loading indicators.
// Backend inventory is authoritative on a successful fetch.
// Waiting is derived from pending interaction records on an active turn.

import {
  ActiveTurnRecord,
  ChatThread,
  EventKind,
  ProviderRuntimeEvent,
  RuntimeInteractionRecord,
} from "../contract/types";

export type { ActiveTurnRecord };

export type ThreadActivityStatus = "idle" | "running" | "waiting";

export type ThreadActivity =
  | { status: "idle" }
  | { status: "running" | "waiting"; turnID: string };

/** Convert backend inventory into threadID → turnID map. */
export function mapFromActiveTurns(inventory: ActiveTurnRecord[]): Record<string, string> {
  const next: Record<string, string> = {};
  for (const entry of inventory) {
    next[entry.threadID] = entry.turnID;
  }
  return next;
}

/**
 * Replace local activity with backend inventory.
 * A successful inventory fetch is fully authoritative — do not resurrect
 * optimistic-only turns that are no longer live.
 */
export function hydrateActiveTurns(inventory: ActiveTurnRecord[]): Record<string, string> {
  return mapFromActiveTurns(inventory);
}

/** Clear a finished turn only when the map still points at that turn. */
export function clearFinishedTurn(
  activeTurnByThread: Record<string, string>,
  threadID: string,
  turnID: string,
): Record<string, string> {
  if (activeTurnByThread[threadID] !== turnID) return activeTurnByThread;
  const next = { ...activeTurnByThread };
  delete next[threadID];
  return next;
}

/** Optimistically mark a thread busy after sendPrompt returns a turn id. */
export function setActiveTurn(
  activeTurnByThread: Record<string, string>,
  threadID: string,
  turnID: string,
): Record<string, string> {
  return { ...activeTurnByThread, [threadID]: turnID };
}

function hasPendingInteractionForTurn(
  requests: RuntimeInteractionRecord[],
  turnID: string,
): boolean {
  return requests.some(
    (request) => request.turnID === turnID && request.status === "pending",
  );
}

/**
 * Derive presentation status for one thread from the shared active-turn map
 * and pending interaction records. Provider-agnostic.
 */
export function threadActivity(
  thread: Pick<ChatThread, "id" | "interactionRequests">,
  activeTurnByThread: Record<string, string>,
): ThreadActivity {
  const turnID = activeTurnByThread[thread.id];
  if (!turnID) return { status: "idle" };
  if (hasPendingInteractionForTurn(thread.interactionRequests, turnID)) {
    return { status: "waiting", turnID };
  }
  return { status: "running", turnID };
}

export function isThreadBusy(activity: ThreadActivity): boolean {
  return activity.status === "running" || activity.status === "waiting";
}

/**
 * Mirror of Rust `RuntimeInteractionRecord::from_event`: only approval /
 * user-input request events with a request ID produce a pending record.
 */
export function interactionRecordFromEvent(
  event: ProviderRuntimeEvent,
): RuntimeInteractionRecord | null {
  if (
    event.kind !== EventKind.approvalRequest &&
    event.kind !== EventKind.userInputRequest
  ) {
    return null;
  }
  if (!event.requestID) return null;
  const expiresAt =
    event.payload.approval?.expiresAt ?? event.payload.userInput?.expiresAt;
  return {
    id: event.requestID,
    requestEventID: event.id,
    providerInstanceID: event.providerInstanceID,
    threadID: event.threadID,
    turnID: event.turnID,
    createdAt: event.occurredAt,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    status: "pending",
  };
}
