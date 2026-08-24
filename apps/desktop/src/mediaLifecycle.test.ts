import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_CONCURRENT_MEDIA_LOADS,
  mediaLifecycleMetrics,
  objectURLFromBase64,
  resetMediaLifecycleMetricsForTest,
  scheduleMediaLoad,
} from "./mediaLifecycle";

afterEach(() => resetMediaLifecycleMetricsForTest());

describe("scheduleMediaLoad", () => {
  it("never runs more than three media loads concurrently", async () => {
    let active = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    const loads = Array.from({ length: 8 }, () => scheduleMediaLoad(() => new Promise<number>((resolve) => {
      active += 1;
      peak = Math.max(peak, active);
      releases.push(() => { active -= 1; resolve(active); });
    })));
    await vi.waitFor(() => expect(releases).toHaveLength(MAX_CONCURRENT_MEDIA_LOADS));
    for (let completed = 0; completed < loads.length; completed += 1) {
      await vi.waitFor(() => expect(releases.length).toBeGreaterThan(0));
      releases.shift()?.();
    }
    await Promise.all(loads.map((load) => load.promise));
    expect(peak).toBe(MAX_CONCURRENT_MEDIA_LOADS);
    expect(mediaLifecycleMetrics().peakActiveLoads).toBe(MAX_CONCURRENT_MEDIA_LOADS);
  });

  it("removes a cancelled queued load without starting it", async () => {
    const blockers: Array<() => void> = [];
    const running = Array.from({ length: MAX_CONCURRENT_MEDIA_LOADS }, () => scheduleMediaLoad(() => new Promise<void>((resolve) => {
      blockers.push(resolve);
    })));
    const queuedTask = vi.fn(async () => undefined);
    const queued = scheduleMediaLoad(queuedTask);
    queued.cancel();
    await expect(queued.promise).rejects.toMatchObject({ name: "AbortError" });
    blockers.forEach((resolve) => resolve());
    await Promise.all(running.map((load) => load.promise));
    expect(queuedTask).not.toHaveBeenCalled();
    expect(mediaLifecycleMetrics().queuedLoads).toBe(0);
  });

  it("discards a resource produced after an active load is cancelled", async () => {
    let finish!: (value: { release: () => void }) => void;
    const release = vi.fn();
    const load = scheduleMediaLoad(
      () => new Promise<{ release: () => void }>((resolve) => { finish = resolve; }),
      (resource) => resource.release(),
    );
    load.cancel();
    await expect(load.promise).rejects.toMatchObject({ name: "AbortError" });
    finish({ release });
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
  });
});

describe("objectURLFromBase64", () => {
  it("tracks and releases revocable object URLs", () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:fixture");
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const resource = objectURLFromBase64("text/plain", btoa("fixture"));
    expect(resource.url).toBe("blob:fixture");
    expect(mediaLifecycleMetrics().activeObjectURLs).toBe(1);
    resource.release();
    resource.release();
    expect(revokeObjectURL).toHaveBeenCalledOnce();
    expect(mediaLifecycleMetrics().activeObjectURLs).toBe(0);
    createObjectURL.mockRestore();
    revokeObjectURL.mockRestore();
  });
});
