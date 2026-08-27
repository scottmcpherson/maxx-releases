import { describe, expect, it } from "vitest";
import {
  emptyActivityExpansionState,
  setActivityExpanded,
  setActivityGroupExpanded,
  setSingleActivityExpanded,
} from "./activityExpansion";

describe("mobile activity expansion", () => {
  it("keeps an inspected live call open when its group gains another call", () => {
    const first = setSingleActivityExpanded(
      emptyActivityExpansionState(),
      "group",
      "first",
      true,
      true,
    );
    expect(first.groupIDs.has("group")).toBe(true);
    expect(first.activityIDs.has("first")).toBe(true);

    const afterAppend = setActivityGroupExpanded(first, "group", "second", true, true);
    expect(afterAppend.groupIDs.has("group")).toBe(true);
    expect(afterAppend.activityIDs.has("first")).toBe(true);
    expect(afterAppend.activityIDs.has("second")).toBe(true);
  });

  it("collapses the group without discarding individual expansion choices", () => {
    const open = setActivityExpanded(
      setActivityGroupExpanded(emptyActivityExpansionState(), "group", "current", false, true),
      "first",
      true,
    );
    const collapsed = setActivityGroupExpanded(open, "group", "current", false, false);
    expect(collapsed.groupIDs.has("group")).toBe(false);
    expect(collapsed.activityIDs.has("first")).toBe(true);
  });
});
