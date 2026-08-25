// Unseen-completion tracking for the sidebar indicator dot.
//
// The owning host persists monotonic attention/read revisions. Every connected
// personal device derives the same dot from that catalog state.

import {
  ChatThread,
  ThreadReadStateEnvelope,
  WorkspaceDocument,
} from "../contract/types";

/** threadID → true for top-level threads with an unseen completion. */
export type UnseenThreadMap = Record<string, true>;

export function isThreadUnseen(thread: ChatThread): boolean {
  return (thread.attentionRevision ?? 0) > (thread.readRevision ?? 0);
}

export function unseenThreadsFromWorkspaces(
  workspaces: Array<WorkspaceDocument | null>,
): UnseenThreadMap {
  const unseen: UnseenThreadMap = {};
  for (const workspace of workspaces) {
    for (const project of workspace?.projects ?? []) {
      for (const thread of project.threads) {
        if (!thread.parentThreadID && isThreadUnseen(thread)) unseen[thread.id] = true;
      }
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
): WorkspaceDocument | null {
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
): WorkspaceDocument | null {
  return applyThreadAttentionState(
    workspace,
    envelope.projectID,
    envelope.threadID,
    envelope.attentionRevision,
    envelope.readRevision,
  );
}
