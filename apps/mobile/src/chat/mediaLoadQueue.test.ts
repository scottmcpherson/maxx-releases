import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_CONCURRENT_MOBILE_MEDIA_LOADS,
  mobileMediaLoadMetrics,
  resetMobileMediaLoadMetricsForTest,
  scheduleMobileMediaLoad,
} from "./mediaLoadQueue";

afterEach(() => resetMobileMediaLoadMetricsForTest());

describe("scheduleMobileMediaLoad", () => {
  it("limits mounted transcript media to three concurrent requests", async () => {
    const releases: Array<() => void> = [];
    const loads = Array.from({ length: 8 }, () => scheduleMobileMediaLoad(() => new Promise<void>((resolve) => {
      releases.push(resolve);
    })));
    await vi.waitFor(() => expect(releases).toHaveLength(MAX_CONCURRENT_MOBILE_MEDIA_LOADS));
    for (let completed = 0; completed < loads.length; completed += 1) {
      await vi.waitFor(() => expect(releases.length).toBeGreaterThan(0));
      releases.shift()?.();
    }
    await Promise.all(loads.map((load) => load.promise));
    expect(mobileMediaLoadMetrics().peakActiveLoads).toBe(MAX_CONCURRENT_MOBILE_MEDIA_LOADS);
  });

  it("cancels a queued request when FlatList evicts its row", async () => {
    const blockers: Array<() => void> = [];
    const running = Array.from({ length: MAX_CONCURRENT_MOBILE_MEDIA_LOADS }, () => (
      scheduleMobileMediaLoad(() => new Promise<void>((resolve) => { blockers.push(resolve); }))
    ));
    const task = vi.fn(async () => undefined);
    const queued = scheduleMobileMediaLoad(task);
    queued.cancel();
    await expect(queued.promise).rejects.toMatchObject({ name: "AbortError" });
    blockers.forEach((resolve) => resolve());
    await Promise.all(running.map((load) => load.promise));
    expect(task).not.toHaveBeenCalled();
  });
});
