import { describe, expect, it } from "vitest";
import {
  mobileEffortLabel,
  selectMobileEffort,
  selectMobileModel,
  type MobileRuntimeSelection,
} from "./mobileRuntimeSelection";

const current: MobileRuntimeSelection = {
  provider: "codex",
  model: "gpt-5.6",
  effort: "high",
  speed: "fast",
};

describe("mobile runtime selection", () => {
  it("preserves the complete selection when the same model is chosen", () => {
    expect(selectMobileModel(current, "codex", {
      model: "gpt-5.6",
      displayName: "GPT-5.6",
    })).toEqual(current);
  });

  it("keeps compatible effort but clears model-specific speed when changing models", () => {
    expect(selectMobileModel(current, "codex", {
      model: "gpt-5.6-mini",
      displayName: "GPT-5.6 Mini",
      effortLevels: ["low", "high"],
    })).toEqual({
      provider: "codex",
      model: "gpt-5.6-mini",
      effort: "high",
      speed: null,
    });
  });

  it("returns to provider default when the new model does not support the effort", () => {
    expect(selectMobileModel(current, "claude", {
      model: "sonnet",
      displayName: "Sonnet",
      effortLevels: ["low", "medium"],
    })).toEqual({
      provider: "claude",
      model: "sonnet",
      effort: null,
      speed: null,
    });
  });

  it("changes effort without disturbing the selected runtime", () => {
    expect(selectMobileEffort(current, null)).toEqual({ ...current, effort: null });
    expect(selectMobileEffort(current, "xhigh")).toEqual({ ...current, effort: "xhigh" });
  });

  it("formats provider effort values for display", () => {
    expect(mobileEffortLabel("xhigh")).toBe("Xhigh");
    expect(mobileEffortLabel("extra_high")).toBe("Extra High");
  });
});
