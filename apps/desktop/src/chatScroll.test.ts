import { describe, expect, it } from "vitest";
import { sentMessageSpacerHeight } from "./chatScroll";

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
