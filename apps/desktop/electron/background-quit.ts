export interface BackgroundQuitHooks {
  queryHasActiveWork: () => Promise<boolean>;
  enterBackground: () => void;
  leaveBackground: () => void;
  quitNow: () => void;
  retryDelayMs?: number;
}

/**
 * Turns an ordinary app quit into a quiet background handoff while agent work
 * is live. The caller remains responsible for the final Electron shutdown;
 * this coordinator only decides when that shutdown is safe.
 */
export class BackgroundQuitCoordinator {
  readonly #hooks: BackgroundQuitHooks;
  #requested = false;
  #checking = false;
  #generation = 0;
  #retryTimer: NodeJS.Timeout | null = null;

  constructor(hooks: BackgroundQuitHooks) {
    this.#hooks = hooks;
  }

  get requested(): boolean {
    return this.#requested;
  }

  request(): void {
    if (!this.#requested) {
      this.#requested = true;
      this.#generation += 1;
      this.#hooks.enterBackground();
    }
    void this.#evaluate(this.#generation);
  }

  resume(): void {
    if (!this.#requested) return;
    this.#requested = false;
    this.#generation += 1;
    this.#clearRetry();
    this.#hooks.leaveBackground();
  }

  activityChanged(): void {
    if (!this.#requested) return;
    this.#clearRetry();
    void this.#evaluate(this.#generation);
  }

  dispose(): void {
    this.#requested = false;
    this.#generation += 1;
    this.#clearRetry();
  }

  async #evaluate(generation: number): Promise<void> {
    if (!this.#requested || generation !== this.#generation || this.#checking) return;
    this.#checking = true;
    let active = true;
    try {
      active = await this.#hooks.queryHasActiveWork();
    } catch {
      // Unknown activity must never be treated as permission to terminate it.
      active = true;
    } finally {
      this.#checking = false;
    }
    if (!this.#requested || generation !== this.#generation) return;
    if (!active) {
      this.#requested = false;
      this.#clearRetry();
      this.#hooks.quitNow();
      return;
    }
    this.#scheduleRetry(generation);
  }

  #scheduleRetry(generation: number): void {
    if (this.#retryTimer || !this.#requested) return;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      void this.#evaluate(generation);
    }, this.#hooks.retryDelayMs ?? 1_000);
    this.#retryTimer.unref?.();
  }

  #clearRetry(): void {
    if (!this.#retryTimer) return;
    clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
  }
}
