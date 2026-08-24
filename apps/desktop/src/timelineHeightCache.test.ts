import { beforeEach, describe, expect, it } from "vitest";
import {
  readTimelineRowHeight,
  rememberTimelineRowHeight,
  resetTimelineHeightCacheForTests,
  timelineWidthBucket,
} from "./timelineHeightCache";

describe("timeline height cache", () => {
  beforeEach(resetTimelineHeightCacheForTests);

  it("reuses measured heights for the same thread and width bucket", () => {
    rememberTimelineRowHeight("thread", "row", 721, 184);
    expect(readTimelineRowHeight("thread", "row", 719)).toBe(184);
    expect(readTimelineRowHeight("other", "row", 719)).toBeNull();
  });

  it("uses coarse width buckets so tiny resizes do not invalidate measurements", () => {
    expect(timelineWidthBucket(721)).toBe(timelineWidthBucket(719));
    expect(timelineWidthBucket(640)).not.toBe(timelineWidthBucket(720));
  });
});
