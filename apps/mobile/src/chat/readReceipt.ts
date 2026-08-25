import type { ChatThread } from "../types";

type ThreadReadSource = Pick<ChatThread, "attentionRevision" | "readRevision"> | null | undefined;

export function observedUnreadRevision(...sources: ThreadReadSource[]) {
  let attentionRevision = 0;
  let readRevision = 0;
  for (const source of sources) {
    attentionRevision = Math.max(attentionRevision, source?.attentionRevision ?? 0);
    readRevision = Math.max(readRevision, source?.readRevision ?? 0);
  }
  return attentionRevision > readRevision ? attentionRevision : null;
}
