import type {
  ChatThread,
  ProviderRuntimeEvent,
  RuntimeInteractionRecord,
} from "../contract/types";
import { EventKind } from "../contract/types";
import { buildTimeline, type TimelineItem } from "../contract/timeline";
import { interactionRecordFromEvent } from "./threadActivity";

/**
 * Renderer-owned, thread-scoped projection of the lossless runtime stream.
 *
 * The event array remains lossless. The ID set makes duplicate delivery O(1),
 * while timeline entities are reconciled by stable key so an update to one
 * command, agent, or text block does not replace every other rendered item.
 */
export interface ThreadPresentation {
  events: ProviderRuntimeEvent[];
  eventIDs: ReadonlySet<string>;
  timeline: TimelineItem[];
  terminalTurnIDs: ReadonlySet<string>;
  interactionRequests: RuntimeInteractionRecord[];
  providerSessionID?: string;
  revision: number;
}

function sameJSONValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== "object" || left === null || typeof right !== "object" || right === null) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left)
      && Array.isArray(right)
      && left.length === right.length
      && left.every((value, index) => sameJSONValue(value, right[index]));
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord);
  const rightKeys = Object.keys(rightRecord);
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key) => Object.prototype.hasOwnProperty.call(rightRecord, key)
      && sameJSONValue(leftRecord[key], rightRecord[key]));
}

function sameRuntimeEvent(left: ProviderRuntimeEvent, right: ProviderRuntimeEvent): boolean {
  return left.schemaVersion === right.schemaVersion
    && left.id === right.id
    && left.providerInstanceID === right.providerInstanceID
    && left.threadID === right.threadID
    && left.turnID === right.turnID
    && left.itemID === right.itemID
    && left.requestID === right.requestID
    && left.sequence === right.sequence
    && left.occurredAt === right.occurredAt
    && left.kind === right.kind
    && sameJSONValue(left.payload, right.payload)
    && sameJSONValue(left.nativeReference, right.nativeReference);
}

function sameTimelineItem(left: TimelineItem, right: TimelineItem): boolean {
  if (left.type !== right.type || left.key !== right.key || left.turnID !== right.turnID) return false;
  switch (left.type) {
    case "assistantText":
      return right.type === left.type && left.text === right.text;
    case "reasoning":
      return right.type === left.type && left.itemID === right.itemID && left.text === right.text;
    case "status":
      return right.type === left.type && left.text === right.text;
    case "agent":
      return right.type === left.type
        && left.run.id === right.run.id
        && left.run.status === right.run.status
        && left.run.updatedAt === right.run.updatedAt
        && left.run.detail === right.run.detail
        && left.run.output === right.run.output;
    case "card":
    case "interaction":
      return right.type === left.type && left.event === right.event;
    case "terminal":
      return right.type === left.type && left.state === right.state;
  }
}

function reconcileTimeline(previous: TimelineItem[], next: TimelineItem[]): TimelineItem[] {
  if (previous.length === 0 || next.length === 0) return next;
  const previousByKey = new Map(previous.map((item) => [item.key, item]));
  let changed = previous.length !== next.length;
  const reconciled = next.map((item, index) => {
    const prior = previousByKey.get(item.key);
    if (prior && sameTimelineItem(prior, item)) {
      if (previous[index] !== prior) changed = true;
      return prior;
    }
    changed = true;
    return item;
  });
  return changed ? reconciled : previous;
}

function terminalTurnIDs(timeline: TimelineItem[]): ReadonlySet<string> {
  return new Set(
    timeline
      .filter((item): item is Extract<TimelineItem, { type: "terminal" }> => item.type === "terminal")
      .map((item) => item.turnID),
  );
}

export function buildThreadPresentation(thread: Pick<
  ChatThread,
  "runtimeEvents" | "interactionRequests" | "providerSessionID"
>): ThreadPresentation {
  const events = thread.runtimeEvents;
  const timeline = buildTimeline(events);
  return {
    events,
    eventIDs: new Set(events.map((event) => event.id)),
    timeline,
    terminalTurnIDs: terminalTurnIDs(timeline),
    interactionRequests: thread.interactionRequests,
    providerSessionID: thread.providerSessionID,
    revision: 0,
  };
}

/** Apply one renderer batch. Duplicate IDs are discarded before any arrays are copied. */
export function applyThreadPresentationEvents(
  current: ThreadPresentation,
  incoming: readonly ProviderRuntimeEvent[],
): ThreadPresentation {
  const eventIDs = new Set(current.eventIDs);
  const unique: ProviderRuntimeEvent[] = [];
  for (const event of incoming) {
    if (eventIDs.has(event.id)) continue;
    eventIDs.add(event.id);
    unique.push(event);
  }
  if (unique.length === 0) return current;

  const events = [...current.events, ...unique];
  const timeline = reconcileTimeline(current.timeline, buildTimeline(events));
  let interactionRequests = current.interactionRequests;
  let providerSessionID = current.providerSessionID;
  const interactionIDs = new Set(interactionRequests.map((request) => request.id));
  for (const event of unique) {
    if (event.kind === EventKind.sessionBinding) {
      providerSessionID = event.payload.sessionBinding ?? providerSessionID;
    }
    const interaction = interactionRecordFromEvent(event);
    if (interaction && !interactionIDs.has(interaction.id)) {
      if (interactionRequests === current.interactionRequests) {
        interactionRequests = [...interactionRequests];
      }
      interactionRequests.push(interaction);
      interactionIDs.add(interaction.id);
    }
  }

  return {
    events,
    eventIDs,
    timeline,
    terminalTurnIDs: terminalTurnIDs(timeline),
    interactionRequests,
    providerSessionID,
    revision: current.revision + 1,
  };
}

export function presentationMatchesThread(
  presentation: ThreadPresentation,
  thread: Pick<ChatThread, "runtimeEvents" | "interactionRequests" | "providerSessionID">,
): boolean {
  if (presentation.events.length !== thread.runtimeEvents.length) return false;
  if (presentation.providerSessionID !== thread.providerSessionID) return false;
  if (presentation.interactionRequests.length !== thread.interactionRequests.length) return false;
  if (!thread.interactionRequests.every((request, index) => {
    const current = presentation.interactionRequests[index];
    return current?.id === request.id
      && current.status === request.status
      && current.resolvedAt === request.resolvedAt
      && current.statusDetail === request.statusDetail;
  })) return false;
  return thread.runtimeEvents.every((event, index) => {
    const current = presentation.events[index];
    return current !== undefined && sameRuntimeEvent(current, event);
  });
}
