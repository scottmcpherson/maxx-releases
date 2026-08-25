import { describe, expect, it } from "vitest";
import type { ChatThread, WorkspaceDocument } from "../contract/types";
import { DEFAULT_COMPUTER_USE_SETTINGS } from "../contract/types";
import { DEFAULT_VOICE_SETTINGS } from "../voice/types";
import {
  applyThreadAttentionState,
  applyThreadReadState,
  isThreadUnseen,
  unseenThreadsFromWorkspaces,
} from "./unseenThreads";

function thread(overrides: Partial<ChatThread> & Pick<ChatThread, "id">): ChatThread {
  return {
    title: "Thread",
    provider: "claude",
    model: "default",
    messages: [],
    runtimeEvents: [],
    interactionRequests: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function workspace(threads: ChatThread[]): WorkspaceDocument {
  return {
    schemaVersion: 1,
    providerProfiles: [],
    agents: [],
    voice: DEFAULT_VOICE_SETTINGS,
    computerUse: DEFAULT_COMPUTER_USE_SETTINGS,
    projects: [{ id: "project-1", folderPath: "/tmp/proj", threads }],
  };
}

describe("host-owned unread state", () => {
  it("derives dots from attention revisions and ignores side-thread rows", () => {
    const unread = thread({ id: "unread", attentionRevision: 3, readRevision: 2 });
    const read = thread({ id: "read", attentionRevision: 4, readRevision: 4 });
    const side = thread({
      id: "side",
      parentThreadID: "unread",
      attentionRevision: 9,
      readRevision: 0,
    });

    expect(isThreadUnseen(unread)).toBe(true);
    expect(isThreadUnseen(read)).toBe(false);
    expect(unseenThreadsFromWorkspaces([workspace([unread, read, side])])).toEqual({ unread: true });
  });

  it("applies completion revisions monotonically", () => {
    const initial = workspace([thread({ id: "thread-1", attentionRevision: 2, readRevision: 1 })]);
    const advanced = applyThreadAttentionState(initial, "project-1", "thread-1", 3)!;
    const stale = applyThreadAttentionState(advanced, "project-1", "thread-1", 2)!;

    expect(advanced.projects[0].threads[0]).toMatchObject({
      attentionRevision: 3,
      readRevision: 1,
    });
    expect(stale).toBe(advanced);
  });

  it("does not let a stale read acknowledgement clear a newer completion", () => {
    const initial = workspace([thread({ id: "thread-1", attentionRevision: 5, readRevision: 2 })]);
    const staleRead = applyThreadReadState(initial, {
      projectID: "project-1",
      threadID: "thread-1",
      attentionRevision: 5,
      readRevision: 4,
    })!;

    expect(staleRead.projects[0].threads[0]).toMatchObject({
      attentionRevision: 5,
      readRevision: 4,
    });
    expect(isThreadUnseen(staleRead.projects[0].threads[0])).toBe(true);
  });

  it("clamps an impossible read revision to the known attention revision", () => {
    const initial = workspace([thread({ id: "thread-1", attentionRevision: 5, readRevision: 2 })]);
    const next = applyThreadReadState(initial, {
      projectID: "project-1",
      threadID: "thread-1",
      attentionRevision: 5,
      readRevision: 99,
    })!;

    expect(next.projects[0].threads[0]).toMatchObject({ attentionRevision: 5, readRevision: 5 });
  });
});
