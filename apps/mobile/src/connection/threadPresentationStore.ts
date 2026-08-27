import type {
  ChatMessage,
  ChatThread,
  AgentDelegation,
  PromptAdmission,
  RuntimeEvent,
  RuntimeEventEnvelope,
  ThreadReconciliation,
} from "../types";
import {
  compareRuntimeEvents,
  latestTurnFromOrderedEvents,
  mobileTimelineFromOrderedEvents,
  orderedEvents,
  type MobileTimelineItem,
  type MobileTurnState,
} from "../chat/runtime";

export type MobileThreadPresentation = {
  thread: ChatThread;
  eventIDs: ReadonlySet<string>;
  timeline: MobileTimelineItem[];
  liveTurn: MobileTurnState;
  revision: number;
};

type ScheduleFrame = (callback: () => void) => number | ReturnType<typeof setTimeout>;
type CancelFrame = (handle: number | ReturnType<typeof setTimeout>) => void;

const URGENT_EVENT_KINDS = new Set([
  "turn.terminal",
  "request.approval",
  "request.user-input",
  "error",
]);

function defaultScheduleFrame(callback: () => void) {
  if (typeof globalThis.requestAnimationFrame === "function") {
    return globalThis.requestAnimationFrame(callback);
  }
  return setTimeout(callback, 25);
}

function defaultCancelFrame(handle: number | ReturnType<typeof setTimeout>) {
  if (typeof globalThis.cancelAnimationFrame === "function" && typeof handle === "number") {
    globalThis.cancelAnimationFrame(handle);
  } else {
    clearTimeout(handle);
  }
}

export function threadPresentationKey(projectID: string, threadID: string) {
  return `${projectID}:${threadID}`;
}

function reconcileTimeline(
  previous: MobileTimelineItem[],
  next: MobileTimelineItem[],
): MobileTimelineItem[] {
  if (previous.length === 0 || next.length === 0) return next;
  const previousByID = new Map(previous.map((item) => [item.id, item]));
  let changed = previous.length !== next.length;
  const reconciled = next.map((item, index) => {
    const prior = previousByID.get(item.id);
    if (prior && sameTimelineItem(prior, item)) {
      if (previous[index] !== prior) changed = true;
      return prior;
    }
    changed = true;
    return item;
  });
  return changed ? reconciled : previous;
}

function sameTimelineItem(left: MobileTimelineItem, right: MobileTimelineItem) {
  if (left.type !== right.type || left.id !== right.id || left.occurredAt !== right.occurredAt) {
    return false;
  }
  if (left.type === "message" && right.type === "message") {
    return left.message === right.message;
  }
  if (left.type === "assistantText" && right.type === "assistantText") {
    return left.turnID === right.turnID && left.text === right.text;
  }
  if (left.type === "status" && right.type === "status") {
    return left.turnID === right.turnID && left.text === right.text;
  }
  if (left.type === "subagent" && right.type === "subagent") {
    return left.run.id === right.run.id
      && left.run.updatedAt === right.run.updatedAt
      && left.run.status === right.run.status
      && left.run.detail === right.run.detail
      && left.run.output === right.run.output;
  }
  if (left.type === "activity" && right.type === "activity") {
    return sameActivity(left.activity, right.activity);
  }
  return left.type === "activityGroup"
    && right.type === "activityGroup"
    && left.group.live === right.group.live
    && left.group.activities.length === right.group.activities.length
    && left.group.activities.every((activity, index) => (
      sameActivity(activity, right.group.activities[index])
    ));
}

function sameActivity(
  left: Extract<MobileTimelineItem, { type: "activity" }>["activity"],
  right: Extract<MobileTimelineItem, { type: "activity" }>["activity"],
) {
  return left.event === right.event && left.reasoning === right.reasoning;
}

function mergeOrderedEvents(
  current: readonly RuntimeEvent[],
  incoming: readonly RuntimeEvent[],
): RuntimeEvent[] {
  if (incoming.length === 0) return current as RuntimeEvent[];
  const next = orderedEvents(incoming);
  const merged: RuntimeEvent[] = [];
  let left = 0;
  let right = 0;
  while (left < current.length && right < next.length) {
    if (compareRuntimeEvents(current[left], next[right]) <= 0) merged.push(current[left++]);
    else merged.push(next[right++]);
  }
  while (left < current.length) merged.push(current[left++]);
  while (right < next.length) merged.push(next[right++]);
  return merged;
}

function buildPresentation(thread: ChatThread, revision = 0): MobileThreadPresentation {
  const runtimeEvents = orderedEvents(thread.runtimeEvents);
  const normalized = runtimeEvents === thread.runtimeEvents
    ? thread
    : { ...thread, runtimeEvents };
  const messages = normalized.messages.filter((message) => message.role !== "system");
  return {
    thread: normalized,
    eventIDs: new Set(runtimeEvents.map((event) => event.id)),
    timeline: mobileTimelineFromOrderedEvents(messages, runtimeEvents, false, {
      provider: normalized.provider,
      delegations: normalized.delegations,
    }),
    liveTurn: latestTurnFromOrderedEvents(runtimeEvents),
    revision,
  };
}

function applyEvents(
  current: MobileThreadPresentation,
  incoming: readonly RuntimeEvent[],
): MobileThreadPresentation {
  const eventIDs = new Set(current.eventIDs);
  const unique: RuntimeEvent[] = [];
  for (const event of incoming) {
    if (eventIDs.has(event.id)) continue;
    eventIDs.add(event.id);
    unique.push(event);
  }
  if (unique.length === 0) return current;
  const runtimeEvents = mergeOrderedEvents(current.thread.runtimeEvents, unique);
  const thread = {
    ...current.thread,
    runtimeEvents,
    updatedAt: Math.max(
      current.thread.updatedAt,
      ...unique.map((event) => event.occurredAt),
    ),
  };
  const messages = thread.messages.filter((message) => message.role !== "system");
  return {
    thread,
    eventIDs,
    timeline: reconcileTimeline(
      current.timeline,
      mobileTimelineFromOrderedEvents(messages, runtimeEvents, false, {
        provider: thread.provider,
        delegations: thread.delegations,
      }),
    ),
    liveTurn: latestTurnFromOrderedEvents(runtimeEvents),
    revision: current.revision + 1,
  };
}

function mergeMessages(current: ChatMessage[], incoming: ChatMessage[]) {
  const incomingByID = new Map(incoming.map((message) => [message.id, message]));
  const seen = new Set<string>();
  const next = current.map((message) => {
    const replacement = incomingByID.get(message.id);
    seen.add(message.id);
    return replacement ?? message;
  });
  for (const message of incoming) {
    if (!seen.has(message.id)) next.push(message);
  }
  return next.sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
}

export class MobileThreadPresentationStore {
  private presentations = new Map<string, MobileThreadPresentation>();
  private openedKeys = new Set<string>();
  private listeners = new Map<string, Set<() => void>>();
  private pending = new Map<string, RuntimeEvent[]>();
  private pendingIDs = new Set<string>();
  private scheduled: number | ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly scheduleFrame: ScheduleFrame = defaultScheduleFrame,
    private readonly cancelFrame: CancelFrame = defaultCancelFrame,
  ) {}

  open(projectID: string, threadID: string) {
    this.openedKeys.add(threadPresentationKey(projectID, threadID));
  }

  isLoaded(projectID: string, threadID: string) {
    return this.presentations.has(threadPresentationKey(projectID, threadID));
  }

  loadedCount() {
    return this.presentations.size;
  }

  get(projectID: string, threadID: string) {
    return this.presentations.get(threadPresentationKey(projectID, threadID)) ?? null;
  }

  subscribe(projectID: string, threadID: string, listener: () => void) {
    const key = threadPresentationKey(projectID, threadID);
    const listeners = this.listeners.get(key) ?? new Set();
    listeners.add(listener);
    this.listeners.set(key, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(key);
    };
  }

  install(projectID: string, snapshot: ChatThread) {
    const key = threadPresentationKey(projectID, snapshot.id);
    this.openedKeys.add(key);
    const current = this.presentations.get(key);
    let next = buildPresentation(snapshot, current?.revision ?? 0);
    if (current) {
      const snapshotIDs = next.eventIDs;
      next = applyEvents(
        next,
        current.thread.runtimeEvents.filter((event) => !snapshotIDs.has(event.id)),
      );
    }
    const pending = this.pending.get(key) ?? [];
    this.pending.delete(key);
    for (const event of pending) this.pendingIDs.delete(`${key}:${event.id}`);
    next = applyEvents(next, pending);
    this.presentations.set(key, next);
    this.emit(key);
  }

  enqueue(envelope: RuntimeEventEnvelope) {
    const key = threadPresentationKey(envelope.projectID, envelope.threadID);
    if (!this.openedKeys.has(key)) return false;
    const dedupeKey = `${key}:${envelope.event.id}`;
    if (this.pendingIDs.has(dedupeKey)
      || this.presentations.get(key)?.eventIDs.has(envelope.event.id)) return false;
    this.pendingIDs.add(dedupeKey);
    const bucket = this.pending.get(key);
    if (bucket) bucket.push(envelope.event);
    else this.pending.set(key, [envelope.event]);
    if (URGENT_EVENT_KINDS.has(envelope.event.kind)) this.flush();
    else this.schedule();
    return true;
  }

  flush() {
    if (this.scheduled !== null) {
      this.cancelFrame(this.scheduled);
      this.scheduled = null;
    }
    const batches = [...this.pending.entries()];
    this.pending.clear();
    this.pendingIDs.clear();
    for (const [key, events] of batches) {
      const current = this.presentations.get(key);
      if (!current) {
        this.pending.set(key, events);
        for (const event of events) this.pendingIDs.add(`${key}:${event.id}`);
        continue;
      }
      const next = applyEvents(current, events);
      if (next === current) continue;
      this.presentations.set(key, next);
      this.emit(key);
    }
  }

  applyAdmission(projectID: string, threadID: string, admission: PromptAdmission) {
    const key = threadPresentationKey(projectID, threadID);
    const current = this.presentations.get(key);
    if (!current) return;
    const thread = {
      ...current.thread,
      messages: mergeMessages(current.thread.messages, admission.messages),
      lastTurnID: admission.turnID,
      updatedAt: admission.updatedAt,
    };
    this.replaceThread(key, current, thread);
  }

  reconcile(projectID: string, threadID: string, value: ThreadReconciliation) {
    const key = threadPresentationKey(projectID, threadID);
    const current = this.presentations.get(key);
    if (!current) return;
    const thread = {
      ...current.thread,
      messages: value.messages,
      updatedAt: value.updatedAt,
      lastTurnID: value.lastTurnID,
      providerSessionID: value.providerSessionID,
      interactionRequests: value.interactionRequests,
    };
    this.replaceThread(key, current, thread);
  }

  applyDelegation(projectID: string, threadID: string, delegation: AgentDelegation) {
    const key = threadPresentationKey(projectID, threadID);
    const current = this.presentations.get(key);
    if (!current) return;
    const delegations = current.thread.delegations ?? [];
    const existing = delegations.findIndex((candidate) => candidate.id === delegation.id);
    const next = existing < 0
      ? [...delegations, delegation]
      : delegations.map((candidate, index) => index === existing ? delegation : candidate);
    this.replaceThread(key, current, {
      ...current.thread,
      delegations: next,
      updatedAt: Math.max(current.thread.updatedAt, delegation.updatedAt),
    });
  }

  clear() {
    if (this.scheduled !== null) this.cancelFrame(this.scheduled);
    this.scheduled = null;
    const keys = [...this.presentations.keys()];
    this.presentations.clear();
    this.openedKeys.clear();
    this.pending.clear();
    this.pendingIDs.clear();
    for (const key of keys) this.emit(key);
  }

  private schedule() {
    if (this.scheduled !== null) return;
    this.scheduled = this.scheduleFrame(() => {
      this.scheduled = null;
      this.flush();
    });
  }

  private replaceThread(
    key: string,
    current: MobileThreadPresentation,
    thread: ChatThread,
  ) {
    const messages = thread.messages.filter((message) => message.role !== "system");
    const next = {
      ...current,
      thread,
      timeline: reconcileTimeline(
        current.timeline,
        mobileTimelineFromOrderedEvents(messages, thread.runtimeEvents, false, {
          provider: thread.provider,
          delegations: thread.delegations,
        }),
      ),
      revision: current.revision + 1,
    };
    this.presentations.set(key, next);
    this.emit(key);
  }

  private emit(key: string) {
    for (const listener of this.listeners.get(key) ?? []) listener();
  }
}
