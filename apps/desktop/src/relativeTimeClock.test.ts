import { afterEach, describe, expect, it, vi } from "vitest";
import { relativeTime } from "./relativeTime";
import {
  relativeTimeClockSnapshot,
  subscribeRelativeTimeClock,
} from "./relativeTimeClock";

const APPLE_EPOCH_OFFSET = 978_307_200;

afterEach(() => {
  vi.useRealTimers();
});

describe("relative time clock", () => {
  it("formats against the shared clock snapshot", () => {
    const now = Date.UTC(2026, 7, 25, 12, 0, 0);
    const appleNow = now / 1000 - APPLE_EPOCH_OFFSET;

    expect(relativeTime(appleNow, now)).toBe("now");
    expect(relativeTime(appleNow - 60, now)).toBe("1m");
    expect(relativeTime(appleNow - 60 * 60, now)).toBe("1h");
    expect(relativeTime(appleNow - 24 * 60 * 60, now)).toBe("1d");
    expect(relativeTime(appleNow - 7 * 24 * 60 * 60, now)).toBe("1w");
  });

  it("uses one aligned timer for every subscribed time label", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-25T12:00:30.000Z"));
    const first = vi.fn();
    const second = vi.fn();

    const unsubscribeFirst = subscribeRelativeTimeClock(first);
    const unsubscribeSecond = subscribeRelativeTimeClock(second);

    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(30_000);
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
    expect(relativeTimeClockSnapshot()).toBe(Date.now());
    expect(vi.getTimerCount()).toBe(1);

    unsubscribeFirst();
    vi.advanceTimersByTime(60_000);
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledTimes(2);

    unsubscribeSecond();
    expect(vi.getTimerCount()).toBe(0);
  });
});
