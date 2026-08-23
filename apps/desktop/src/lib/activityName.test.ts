import { describe, expect, it } from "vitest";
import { formatActivityName } from "./activityName";

describe("formatActivityName", () => {
  it("turns identifier-style names into sentence-case labels", () => {
    expect(formatActivityName("explore_codebase")).toBe("Explore codebase");
    expect(formatActivityName("send_to_agent")).toBe("Send to agent");
  });

  it("preserves already human-readable labels", () => {
    expect(formatActivityName("Explore codebase")).toBe("Explore codebase");
  });

  it("collapses repeated separators and surrounding whitespace", () => {
    expect(formatActivityName("  explore__codebase  ")).toBe("Explore codebase");
    expect(formatActivityName("___")).toBe("");
  });
});
