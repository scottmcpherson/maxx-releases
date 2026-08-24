export type RendererRecoveryAction = "reload" | "safe-mode" | "halt";

export interface RendererRecoveryDecision {
  action: RendererRecoveryAction;
  contextKey: string;
  recentFailureCount: number;
}

export interface RendererRecoveryPolicy {
  failureWindowMs: number;
  failuresBeforeSafeMode: number;
}

const DEFAULT_POLICY: RendererRecoveryPolicy = {
  failureWindowMs: 60_000,
  failuresBeforeSafeMode: 3,
};
const MAX_TRACKED_CONTEXTS = 32;

interface RendererContextFailures {
  timestamps: number[];
  safeMode: boolean;
}

/**
 * Bounds automatic renderer recovery per selected chat. The third failure in a
 * minute starts the renderer with historical pages and media suspended; a
 * failure of that recovery renderer never starts another automatic loop.
 */
export class RendererRecoveryMonitor {
  readonly #policy: RendererRecoveryPolicy;
  readonly #contexts = new Map<string, RendererContextFailures>();

  constructor(policy: Partial<RendererRecoveryPolicy> = {}) {
    this.#policy = { ...DEFAULT_POLICY, ...policy };
  }

  recordFailure(contextKey: string, now = Date.now()): RendererRecoveryDecision {
    const key = contextKey || "renderer";
    if (!this.#contexts.has(key) && this.#contexts.size >= MAX_TRACKED_CONTEXTS) {
      const oldest = this.#contexts.keys().next().value;
      if (oldest !== undefined) this.#contexts.delete(oldest);
    }
    const current = this.#contexts.get(key) ?? { timestamps: [], safeMode: false };
    const timestamps = current.timestamps
      .filter((timestamp) => now - timestamp <= this.#policy.failureWindowMs);
    timestamps.push(now);

    if (current.safeMode) {
      this.#contexts.set(key, { timestamps, safeMode: true });
      return { action: "halt", contextKey: key, recentFailureCount: timestamps.length };
    }
    if (timestamps.length >= this.#policy.failuresBeforeSafeMode) {
      this.#contexts.set(key, { timestamps, safeMode: true });
      return { action: "safe-mode", contextKey: key, recentFailureCount: timestamps.length };
    }
    this.#contexts.set(key, { timestamps, safeMode: false });
    return { action: "reload", contextKey: key, recentFailureCount: timestamps.length };
  }

  markStable(contextKey: string): void {
    this.#contexts.delete(contextKey || "renderer");
  }

  reset(): void {
    this.#contexts.clear();
  }
}
