import { describe, expect, it } from "vitest";
import { rendererSafeModeFromSearch } from "./rendererRecovery";

describe("rendererSafeModeFromSearch", () => {
  it("only enables renderer recovery mode for the explicit query flag", () => {
    expect(rendererSafeModeFromSearch("?maxx-renderer-safe-mode=1")).toBe(true);
    expect(rendererSafeModeFromSearch("?maxx-renderer-safe-mode=0")).toBe(false);
    expect(rendererSafeModeFromSearch("?other=1")).toBe(false);
  });
});
