import { describe, expect, it } from "vitest";
import {
  clearFinishedTurn,
  hydrateActiveTurns,
  interactionRecordFromEvent,
  isThreadBusy,
  mapFromActiveTurns,
  setActiveTurn,
  threadActivity,
} from "./threadActivity";
import {
  EventKind,
  ProviderRuntimeEvent,
  RuntimeInteractionRecord,
} from "../contract/types";

function interaction(
  overrides: Partial<RuntimeInteractionRecord> &
    Pick<RuntimeInteractionRecord, "id" | "turnID" | "status">,
): RuntimeInteractionRecord {
  return {
    requestEventID: "event",
    providerInstanceID: "instance",
    threadID: "thread-1",
    createdAt: 1,
    ...overrides,
  };
}

function runtimeEvent(overrides: Partial<ProviderRuntimeEvent> = {}): ProviderRuntimeEvent {
  return {
    schemaVersion: 1,
    id: "event-1",
    providerInstanceID: "instance",
    threadID: "thread-1",
    turnID: "turn-1",
    sequence: 1,
    occurredAt: 10,
    kind: EventKind.assistantTextDelta,
    payload: {},
    ...overrides,
  };
}

describe("mapFromActiveTurns / hydrateActiveTurns", () => {
  it("maps backend inventory to thread → turn", () => {
    const map = mapFromActiveTurns([
      { projectID: "p1", threadID: "t1", turnID: "turn-a" },
      { projectID: "p1", threadID: "t2", turnID: "turn-b" },
    ]);
    expect(map).toEqual({ t1: "turn-a", t2: "turn-b" });
  });

  it("treats successful inventory fetch as fully authoritative", () => {
    // Finished turn no longer in inventory must not be resurrected by optimistic state.
    const hydrated = hydrateActiveTurns([
      { projectID: "p1", threadID: "still-live", turnID: "turn-live" },
    ]);
    expect(hydrated).toEqual({ "still-live": "turn-live" });
    expect(hydrated["finished-thread"]).toBeUndefined();
  });

  it("empty inventory clears all busy state (no optimistic merge)", () => {
    expect(hydrateActiveTurns([])).toEqual({});
  });

  it("restores busy state from inventory alone after remount", () => {
    const hydrated = hydrateActiveTurns([
      { projectID: "p", threadID: "thread-live", turnID: "turn-live" },
    ]);
    expect(hydrated["thread-live"]).toBe("turn-live");
    expect(
      threadActivity({ id: "thread-live", interactionRequests: [] }, hydrated).status,
    ).toBe("running");
  });
});

describe("setActiveTurn / clearFinishedTurn", () => {
  it("marks a thread busy after send", () => {
    const next = setActiveTurn({}, "thread-1", "turn-1");
    expect(next).toEqual({ "thread-1": "turn-1" });
    expect(
      threadActivity({ id: "thread-1", interactionRequests: [] }, next).status,
    ).toBe("running");
  });

  it("clears busy only when the finished turn matches", () => {
    const active = { "thread-1": "turn-1", "thread-2": "turn-2" };
    expect(clearFinishedTurn(active, "thread-1", "turn-1")).toEqual({
      "thread-2": "turn-2",
    });
    expect(clearFinishedTurn(active, "thread-1", "old-turn")).toEqual(active);
  });

  it("clears on cancelled and failed terminal the same as completed", () => {
    for (const _ of ["completed", "cancelled", "failed", "interrupted"] as const) {
      const cleared = clearFinishedTurn({ t: "turn-x" }, "t", "turn-x");
      expect(cleared).toEqual({});
    }
  });

  it("does not re-busy after clear when hydrate sees empty inventory", () => {
    let active = setActiveTurn({}, "thread-1", "turn-1");
    active = clearFinishedTurn(active, "thread-1", "turn-1");
    // Concurrent refresh after finish: inventory empty → stays idle.
    active = hydrateActiveTurns([]);
    expect(active).toEqual({});
    expect(threadActivity({ id: "thread-1", interactionRequests: [] }, active).status).toBe(
      "idle",
    );
  });
});

describe("threadActivity waiting vs running", () => {
  it("is running when turn is active and no pending interaction", () => {
    const activity = threadActivity(
      { id: "thread-1", interactionRequests: [] },
      { "thread-1": "turn-1" },
    );
    expect(activity).toEqual({ status: "running", turnID: "turn-1" });
    expect(isThreadBusy(activity)).toBe(true);
  });

  it("is waiting when active turn has a pending approval or user-input request", () => {
    const activity = threadActivity(
      {
        id: "thread-1",
        interactionRequests: [
          interaction({ id: "req-1", turnID: "turn-1", status: "pending" }),
        ],
      },
      { "thread-1": "turn-1" },
    );
    expect(activity).toEqual({ status: "waiting", turnID: "turn-1" });
    expect(isThreadBusy(activity)).toBe(true);
  });

  it("stays running when pending interactions belong to a different turn", () => {
    const activity = threadActivity(
      {
        id: "thread-1",
        interactionRequests: [
          interaction({ id: "req-old", turnID: "other-turn", status: "pending" }),
        ],
      },
      { "thread-1": "turn-1" },
    );
    expect(activity.status).toBe("running");
  });

  it("is idle when no active turn even if old interactions exist", () => {
    const activity = threadActivity(
      {
        id: "thread-1",
        interactionRequests: [
          interaction({ id: "req", turnID: "turn-1", status: "pending" }),
        ],
      },
      {},
    );
    expect(activity).toEqual({ status: "idle" });
    expect(isThreadBusy(activity)).toBe(false);
  });

  it("treats resolved interactions as not waiting", () => {
    const activity = threadActivity(
      {
        id: "thread-1",
        interactionRequests: [
          interaction({ id: "req", turnID: "turn-1", status: "approved" }),
        ],
      },
      { "thread-1": "turn-1" },
    );
    expect(activity.status).toBe("running");
  });
});

describe("interactionRecordFromEvent", () => {
  it("builds a pending record for approval requests with requestID", () => {
    const record = interactionRecordFromEvent(
      runtimeEvent({
        kind: EventKind.approvalRequest,
        requestID: "req-approval",
        payload: {
          approval: {
            kind: "command",
            title: "Run?",
            paths: [],
            options: [],
            expiresAt: 99,
          },
        },
      }),
    );
    expect(record).toEqual({
      id: "req-approval",
      requestEventID: "event-1",
      providerInstanceID: "instance",
      threadID: "thread-1",
      turnID: "turn-1",
      createdAt: 10,
      expiresAt: 99,
      status: "pending",
    });
  });

  it("builds a pending record for user-input requests", () => {
    const record = interactionRecordFromEvent(
      runtimeEvent({
        kind: EventKind.userInputRequest,
        requestID: "req-input",
        payload: {
          userInput: {
            questions: [],
            expiresAt: 42,
          },
        },
      }),
    );
    expect(record?.id).toBe("req-input");
    expect(record?.status).toBe("pending");
    expect(record?.expiresAt).toBe(42);
  });

  it("returns null for non-interactive kinds or missing requestID", () => {
    expect(interactionRecordFromEvent(runtimeEvent())).toBeNull();
    expect(
      interactionRecordFromEvent(
        runtimeEvent({ kind: EventKind.approvalRequest, requestID: undefined }),
      ),
    ).toBeNull();
  });
});
