import type { TimelineItem } from "./timeline";
import { EventKind } from "./types";

export type ActivityTimelineItem = Extract<TimelineItem, { type: "card" }>;

export interface ActivityGroupTimelineItem {
  type: "activityGroup";
  key: string;
  turnID: string;
  items: ActivityTimelineItem[];
  live: boolean;
}

export type DisplayTimelineItem = TimelineItem | ActivityGroupTimelineItem;

const ACTIVITY_KINDS = new Set<string>([
  EventKind.command,
  EventKind.tool,
  EventKind.fileChange,
  EventKind.diff,
]);

export function isManagedAgentControl(item: ActivityTimelineItem): boolean {
  if (item.kind !== EventKind.tool) return false;
  const name = item.event.payload.tool?.name;
  return name === "start_agent" || name === "wait_for_agents";
}

function isGroupableActivity(item: TimelineItem): item is ActivityTimelineItem {
  return item.type === "card"
    && ACTIVITY_KINDS.has(item.kind)
    && !isManagedAgentControl(item);
}

/**
 * Compact only the renderer projection. The canonical event stream and its
 * reconciled timeline remain lossless, so expanding a group can reuse every
 * existing activity card and all of its detail.
 */
export function groupTimelineActivities(timeline: TimelineItem[]): DisplayTimelineItem[] {
  const result: DisplayTimelineItem[] = [];
  let grouped: ActivityTimelineItem[] = [];

  const flush = (live: boolean) => {
    const first = grouped[0];
    if (!first) return;
    result.push({
      type: "activityGroup",
      key: `activity-group:${first.turnID}:${first.key}`,
      turnID: first.turnID,
      items: grouped,
      live,
    });
    grouped = [];
  };

  for (const item of timeline) {
    if (grouped.length > 0 && grouped[0]?.turnID !== item.turnID) flush(false);

    // Usage is invisible presentation metadata and must not split an otherwise
    // consecutive tool chain.
    if (item.type === "card" && item.kind === EventKind.usage) continue;

    if (isGroupableActivity(item)) {
      grouped.push(item);
      continue;
    }

    // Visible non-tool activity is a real transcript boundary. Managed agent
    // controls also close a chain, but remain standalone so existing delegation
    // filtering and launch-position matching continue to work.
    flush(false);
    result.push(item);
  }

  // Without a following transcript boundary, another tool call may still
  // arrive. Keep the newest call visible instead of guessing with a timer.
  flush(true);
  return result;
}
