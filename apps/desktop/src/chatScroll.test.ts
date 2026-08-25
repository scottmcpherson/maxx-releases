import { describe, expect, it } from "vitest";
import { pinnedScrollFloorCompensation, sentMessageSpacerHeight } from "./chatScroll";

describe("sentMessageSpacerHeight", () => {
  it("reserves the rest of the viewport for a new response", () => {
    expect(sentMessageSpacerHeight(700, 4_000, 4_080)).toBe(620);
  });

  it("shrinks as the response grows and disappears after the viewport fills", () => {
    expect(sentMessageSpacerHeight(700, 4_000, 4_500)).toBe(200);
    expect(sentMessageSpacerHeight(700, 4_000, 4_750)).toBe(0);
  });

  it("does not propagate invalid layout measurements", () => {
    expect(sentMessageSpacerHeight(700, Number.NaN, 4_000)).toBe(0);
  });
});

describe("pinnedScrollFloorCompensation", () => {
  it("fills a temporary loss of scroll range during streaming", () => {
    expect(pinnedScrollFloorCompensation(700, 4_650, 4_000)).toBe(50);
  });

  it("releases the compensation once content reaches the prior floor", () => {
    expect(pinnedScrollFloorCompensation(700, 4_700, 4_000)).toBe(0);
    expect(pinnedScrollFloorCompensation(700, 4_900, 4_000)).toBe(0);
  });

  it("ignores invalid geometry", () => {
    expect(pinnedScrollFloorCompensation(700, Number.NaN, 4_000)).toBe(0);
  });
});
