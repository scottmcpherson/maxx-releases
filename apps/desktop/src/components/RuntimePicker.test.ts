import { describe, expect, it } from "vitest";
import {
  alignRuntimeOptionToTop,
  nextRuntimeOptionIndex,
  shouldConsumeRuntimePickerOutsidePointer,
} from "./runtimePickerNavigation";

describe("RuntimePicker keyboard and selected-option positioning", () => {
  it("wraps arrow-key navigation within the active column", () => {
    expect(nextRuntimeOptionIndex(3, -1, "next")).toBe(0);
    expect(nextRuntimeOptionIndex(3, 0, "next")).toBe(1);
    expect(nextRuntimeOptionIndex(3, 2, "next")).toBe(0);
    expect(nextRuntimeOptionIndex(3, 0, "previous")).toBe(2);
    expect(nextRuntimeOptionIndex(0, -1, "next")).toBeNull();
  });

  it("consumes the first pointer on a parent dialog overlay only", () => {
    expect(shouldConsumeRuntimePickerOutsidePointer(true, false)).toBe(true);
    expect(shouldConsumeRuntimePickerOutsidePointer(true, true)).toBe(false);
    expect(shouldConsumeRuntimePickerOutsidePointer(false, false)).toBe(false);
  });

  it("places a selected model at the top when the list has room", () => {
    const list = {
      clientHeight: 200,
      scrollHeight: 800,
      scrollTop: 100,
      getBoundingClientRect: () => ({ top: 50 }),
    } as unknown as HTMLElement;
    const selected = {
      getBoundingClientRect: () => ({ top: 250 }),
    } as unknown as HTMLElement;

    alignRuntimeOptionToTop(list, selected);

    expect(list.scrollTop).toBe(300);
  });

  it("keeps a final selected model visible when it cannot reach the top", () => {
    const list = {
      clientHeight: 200,
      scrollHeight: 800,
      scrollTop: 500,
      getBoundingClientRect: () => ({ top: 50 }),
    } as unknown as HTMLElement;
    const selected = {
      getBoundingClientRect: () => ({ top: 250 }),
    } as unknown as HTMLElement;

    alignRuntimeOptionToTop(list, selected);

    expect(list.scrollTop).toBe(600);
  });
});
