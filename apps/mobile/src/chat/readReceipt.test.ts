import { describe, expect, it } from "vitest";
import { observedUnreadRevision } from "./readReceipt";

describe("mobile read receipts", () => {
  it("acknowledges the completion observed after switching away and reopening", () => {
    const catalog = { attentionRevision: 1, readRevision: 0 };
    const previouslyHydratedThread = { attentionRevision: 0, readRevision: 0 };

    expect(observedUnreadRevision(catalog, previouslyHydratedThread)).toBe(1);
  });

  it("uses the newest observed completion across catalog and hydration", () => {
    expect(observedUnreadRevision(
      { attentionRevision: 1, readRevision: 1 },
      { attentionRevision: 2, readRevision: 1 },
    )).toBe(2);
  });

  it("does not acknowledge a thread that is already read", () => {
    expect(observedUnreadRevision(
      { attentionRevision: 2, readRevision: 2 },
      { attentionRevision: 1, readRevision: 1 },
    )).toBeNull();
  });
});
