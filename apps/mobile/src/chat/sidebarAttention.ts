import type {
  ChatProject,
  ChatThread,
  ThreadReadStateEnvelope,
  WorkspaceDocument,
} from "../types";

export type AttentionReason = "waiting" | "unseen";

export type AttentionItem = {
  project: ChatProject;
  thread: ChatThread;
  reason: AttentionReason;
};

export type StickyAttention = {
  threadID: string;
  reason: AttentionReason;
};

export function isThreadUnseen(thread: ChatThread) {
  return (thread.attentionRevision ?? 0) > (thread.readRevision ?? 0);
}

export function unseenThreadIDs(workspace: WorkspaceDocument | null) {
  const unseen = new Set<string>();
  for (const project of workspace?.projects ?? []) {
    for (const thread of project.threads) {
      if (!thread.parentThreadID && isThreadUnseen(thread)) unseen.add(thread.id);
    }
  }
  return unseen;
}

export function applyThreadAttentionState(
  workspace: WorkspaceDocument | null,
  projectID: string,
  threadID: string,
  attentionRevision: number,
  readRevision?: number,
) {
  if (!workspace) return workspace;
  let changed = false;
  const projects = workspace.projects.map((project) => {
    if (project.id !== projectID) return project;
    let projectChanged = false;
    const threads = project.threads.map((thread) => {
      if (thread.id !== threadID) return thread;
      const nextAttention = Math.max(thread.attentionRevision ?? 0, attentionRevision);
      const nextRead = readRevision === undefined
        ? thread.readRevision ?? 0
        : Math.max(thread.readRevision ?? 0, Math.min(readRevision, nextAttention));
      if (nextAttention === (thread.attentionRevision ?? 0)
        && nextRead === (thread.readRevision ?? 0)) return thread;
      changed = true;
      projectChanged = true;
      return { ...thread, attentionRevision: nextAttention, readRevision: nextRead };
    });
    return projectChanged ? { ...project, threads } : project;
  });
  return changed ? { ...workspace, projects } : workspace;
}

export function applyThreadReadState(
  workspace: WorkspaceDocument | null,
  envelope: ThreadReadStateEnvelope,
) {
  return applyThreadAttentionState(
    workspace,
    envelope.projectID,
    envelope.threadID,
    envelope.attentionRevision,
    envelope.readRevision,
  );
}

export function attentionThreads(
  projects: ChatProject[],
  activeTurnByThread: Record<string, string>,
  unseenThreadIDs: Set<string>,
  selectedThreadID: string | null,
) {
  const items: AttentionItem[] = [];
  for (const project of projects) {
    for (const thread of project.threads) {
      if (thread.parentThreadID || thread.id === selectedThreadID) continue;
      const activeTurnID = activeTurnByThread[thread.id];
      const waiting = activeTurnID && thread.interactionRequests?.some(
        (request) => request.turnID === activeTurnID && request.status === "pending",
      );
      if (waiting) items.push({ project, thread, reason: "waiting" });
      else if (unseenThreadIDs.has(thread.id)) items.push({ project, thread, reason: "unseen" });
    }
  }
  return items;
}

export function withStickyAttention(
  items: AttentionItem[],
  projects: ChatProject[],
  sticky: StickyAttention | null,
  selectedThreadID: string | null,
) {
  if (!sticky || sticky.threadID !== selectedThreadID) return items;
  if (items.some((item) => item.thread.id === sticky.threadID)) return items;
  for (const project of projects) {
    const thread = project.threads.find((candidate) => candidate.id === sticky.threadID);
    if (thread) return [...items, { project, thread, reason: sticky.reason }];
  }
  return items;
}
