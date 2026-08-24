import { describe, expect, it } from "vitest";
import {
  boundedTimelineRange,
  estimateTimelineRowHeight,
  MAX_MOUNTED_TIMELINE_ROWS,
  shouldVirtualizeTimeline,
} from "./timelineVirtualization";

describe("boundedTimelineRange", () => {
  it("includes balanced overscan around an ordinary visible range", () => {
    const indexes = boundedTimelineRange({ startIndex: 40, endIndex: 49, overscan: 8, count: 500 });
    expect(indexes[0]).toBe(32);
    expect(indexes.at(-1)).toBe(57);
  });

  it("keeps the newest range inside the transcript boundary", () => {
    const indexes = boundedTimelineRange({ startIndex: 490, endIndex: 499, overscan: 8, count: 500 });
    expect(indexes[0]).toBe(482);
    expect(indexes.at(-1)).toBe(499);
  });

  it("never mounts more than the hard row ceiling", () => {
    const indexes = boundedTimelineRange({ startIndex: 100, endIndex: 450, overscan: 100, count: 1_000 });
    expect(indexes).toHaveLength(MAX_MOUNTED_TIMELINE_ROWS);
    expect(indexes[0]).toBe(100);
    expect(indexes.at(-1)).toBe(299);
  });
});

describe("estimateTimelineRowHeight", () => {
  it("reserves more initial height for rich user rows", () => {
    const plain = estimateTimelineRowHeight({
      key: "plain", at: 0, kind: "user", messageID: "plain", text: "hello",
      attachments: [], annotations: [], textSelections: [],
    });
    const rich = estimateTimelineRowHeight({
      key: "rich", at: 0, kind: "user", messageID: "rich", text: "hello",
      attachments: [{ id: "image", path: "/tmp/image.png", mimeType: "image/png", displayName: "image.png" }],
      annotations: [], textSelections: [],
    });
    expect(rich).toBeGreaterThan(plain + 100);
  });

  it("uses viewport width and every explicit line when estimating text", () => {
    const row = {
      key: "assistant", at: 0, kind: "assistant" as const, messageID: "assistant",
      text: `${"wide text ".repeat(60)}\n${"second line ".repeat(60)}`,
    };
    expect(estimateTimelineRowHeight(row, 420)).toBeGreaterThan(estimateTimelineRowHeight(row, 720));
  });
});

describe("shouldVirtualizeTimeline", () => {
  const row = (index: number) => ({
    key: `row-${index}`, at: index, kind: "assistant" as const,
    messageID: `message-${index}`, text: "hello",
  });

  it("keeps short ordinary chats in normal document flow", () => {
    expect(shouldVirtualizeTimeline(Array.from({ length: 20 }, (_, index) => row(index)))).toBe(false);
  });

  it("virtualizes long chats", () => {
    expect(shouldVirtualizeTimeline(Array.from({ length: 61 }, (_, index) => row(index)))).toBe(true);
  });
});
