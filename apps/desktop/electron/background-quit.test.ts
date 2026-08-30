import { describe, expect, it, vi } from "vitest";
import { BackgroundQuitCoordinator } from "./background-quit.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => { resolve = next; });
  return { promise, resolve };
}

describe("BackgroundQuitCoordinator", () => {
  it("quits immediately when no work is active", async () => {
    const enterBackground = vi.fn();
    const quitNow = vi.fn();
    const coordinator = new BackgroundQuitCoordinator({
      queryHasActiveWork: async () => false,
      enterBackground,
      leaveBackground: vi.fn(),
      quitNow,
    });

    coordinator.request();
    await vi.waitFor(() => expect(quitNow).toHaveBeenCalledOnce());
    expect(enterBackground).toHaveBeenCalledOnce();
    expect(coordinator.requested).toBe(false);
  });

  it("stays in the background until the last turn finishes", async () => {
    vi.useFakeTimers();
    let active = true;
    const quitNow = vi.fn();
    const coordinator = new BackgroundQuitCoordinator({
      queryHasActiveWork: async () => active,
      enterBackground: vi.fn(),
      leaveBackground: vi.fn(),
      quitNow,
      retryDelayMs: 10,
    });

    coordinator.request();
    await vi.advanceTimersByTimeAsync(10);
    expect(quitNow).not.toHaveBeenCalled();
    active = false;
    coordinator.activityChanged();
    await vi.runAllTimersAsync();
    expect(quitNow).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  it("restores the app and ignores an obsolete activity result", async () => {
    const activity = deferred<boolean>();
    const leaveBackground = vi.fn();
    const quitNow = vi.fn();
    const coordinator = new BackgroundQuitCoordinator({
      queryHasActiveWork: () => activity.promise,
      enterBackground: vi.fn(),
      leaveBackground,
      quitNow,
    });

    coordinator.request();
    coordinator.resume();
    activity.resolve(false);
    await activity.promise;
    await Promise.resolve();
    expect(leaveBackground).toHaveBeenCalledOnce();
    expect(quitNow).not.toHaveBeenCalled();
  });

  it("keeps work alive when activity cannot be queried", async () => {
    vi.useFakeTimers();
    const quitNow = vi.fn();
    const coordinator = new BackgroundQuitCoordinator({
      queryHasActiveWork: async () => { throw new Error("runtime reconnecting"); },
      enterBackground: vi.fn(),
      leaveBackground: vi.fn(),
      quitNow,
      retryDelayMs: 10,
    });

    coordinator.request();
    await vi.advanceTimersByTimeAsync(25);
    expect(coordinator.requested).toBe(true);
    expect(quitNow).not.toHaveBeenCalled();
    coordinator.dispose();
    vi.useRealTimers();
  });
});
