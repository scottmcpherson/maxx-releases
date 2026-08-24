import { describe, expect, it } from "vitest";
import { RendererRecoveryMonitor } from "./renderer-health";

describe("RendererRecoveryMonitor", () => {
  it("enters safe mode instead of repeatedly reloading one crashing chat", () => {
    const monitor = new RendererRecoveryMonitor({ failureWindowMs: 1_000, failuresBeforeSafeMode: 3 });

    expect(monitor.recordFailure("thread-a", 100)).toMatchObject({ action: "reload", recentFailureCount: 1 });
    expect(monitor.recordFailure("thread-a", 200)).toMatchObject({ action: "reload", recentFailureCount: 2 });
    expect(monitor.recordFailure("thread-a", 300)).toMatchObject({ action: "safe-mode", recentFailureCount: 3 });
    expect(monitor.recordFailure("thread-a", 400)).toMatchObject({ action: "halt", recentFailureCount: 4 });
  });

  it("does not combine unrelated thread failures", () => {
    const monitor = new RendererRecoveryMonitor({ failureWindowMs: 1_000, failuresBeforeSafeMode: 2 });

    expect(monitor.recordFailure("thread-a", 100).action).toBe("reload");
    expect(monitor.recordFailure("thread-b", 200).action).toBe("reload");
  });

  it("expires old failures and clears a stable or manually resumed renderer", () => {
    const monitor = new RendererRecoveryMonitor({ failureWindowMs: 100, failuresBeforeSafeMode: 2 });

    expect(monitor.recordFailure("thread-a", 0).action).toBe("reload");
    expect(monitor.recordFailure("thread-a", 101)).toMatchObject({ action: "reload", recentFailureCount: 1 });
    monitor.markStable("thread-a");
    expect(monitor.recordFailure("thread-a", 102)).toMatchObject({ action: "reload", recentFailureCount: 1 });
    monitor.reset();
    expect(monitor.recordFailure("thread-a", 103)).toMatchObject({ action: "reload", recentFailureCount: 1 });
  });
});
