import type { TimelineRow } from "./contract/timelineRows";

export const TIMELINE_OVERSCAN_ROWS = 8;
export const MAX_MOUNTED_TIMELINE_ROWS = 200;

interface VirtualRange {
  startIndex: number;
  endIndex: number;
  overscan: number;
  count: number;
}

/**
 * Includes the visible range plus balanced overscan without ever allowing a
 * long transcript to grow the mounted React/DOM window past the hard ceiling.
 */
export function boundedTimelineRange(range: VirtualRange): number[] {
  if (range.count <= 0 || range.endIndex < range.startIndex) return [];
  const visibleStart = Math.max(0, range.startIndex);
  const visibleEnd = Math.min(range.count - 1, range.endIndex);
  const visibleCount = Math.min(
    MAX_MOUNTED_TIMELINE_ROWS,
    visibleEnd - visibleStart + 1,
  );
  let start = visibleStart;
  let end = visibleStart + visibleCount - 1;
  let remaining = MAX_MOUNTED_TIMELINE_ROWS - visibleCount;
  const before = Math.min(visibleStart, range.overscan, Math.floor(remaining / 2));
  start -= before;
  remaining -= before;
  const after = Math.min(range.count - 1 - end, range.overscan, remaining);
  end += after;
  return Array.from({ length: end - start + 1 }, (_, offset) => start + offset);
}

/** A close first estimate reduces correction work; ResizeObserver owns truth. */
export function estimateTimelineRowHeight(row: TimelineRow, width = 720): number {
  switch (row.kind) {
    case "user":
      return 52 + (row.attachments.length > 0 ? 112 : 0)
        + (row.annotations.length > 0 ? 34 : 0)
        + estimatedTextHeight(row.text, width, 36, 20);
    case "assistant":
      return estimatedTextHeight(row.text, width, 36, 22);
    case "system":
      return 34;
    case "terminalArchive":
    case "delegation":
      return 42;
    case "item": {
      const item = row.item;
      if (item.type === "assistantText" || item.type === "reasoning") {
        return estimatedTextHeight(item.text, width, 36, 22);
      }
      if (item.type === "card") return item.event.payload.artifacts?.length ? 280 : 48;
      if (item.type === "activityGroup") return 48;
      return 36;
    }
  }
}

function estimatedTextHeight(text: string, width: number, minimum: number, lineHeight: number): number {
  if (!text) return minimum;
  const charactersPerLine = Math.max(24, Math.floor((width - 32) / 7.2));
  const wrappedLines = text.split("\n").reduce(
    (total, line) => total + Math.max(1, Math.ceil(line.length / charactersPerLine)),
    0,
  );
  return Math.min(4_000, Math.max(minimum, wrappedLines * lineHeight + 16));
}

/** Short, ordinary transcripts are cheaper and steadier as normal document flow. */
export function shouldVirtualizeTimeline(rows: TimelineRow[]): boolean {
  if (rows.length > 60) return true;
  let cost = 0;
  for (const row of rows) {
    cost += 1;
    if (row.kind === "user") cost += row.attachments.length * 8 + row.text.length / 1_000;
    else if (row.kind === "assistant" || row.kind === "terminalArchive") cost += row.text.length / 1_000;
    else if (row.kind === "item") {
      if (row.item.type === "assistantText" || row.item.type === "reasoning") cost += row.item.text.length / 1_000;
      if (row.item.type === "card" && row.item.event.payload.artifacts?.length) cost += 8;
    }
    if (cost > 90) return true;
  }
  return false;
}
