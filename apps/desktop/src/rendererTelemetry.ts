interface RendererPerformanceDetail {
  threadID?: string;
  presentationRevision?: number;
  totalRows?: number;
  mountedRows?: number;
  decodedMedia?: number;
}

interface RendererPerformanceEntry extends RendererPerformanceDetail {
  name: string;
  durationMs: number;
}

const pendingEntries = new Map<string, RendererPerformanceEntry>();
let flushTimer: number | null = null;
let observer: PerformanceObserver | null = null;

function normalizedDetail(value: unknown): RendererPerformanceDetail {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const detail = value as Record<string, unknown>;
  return {
    threadID: typeof detail.threadID === "string" ? detail.threadID : undefined,
    presentationRevision: typeof detail.presentationRevision === "number" ? detail.presentationRevision : undefined,
    totalRows: typeof detail.totalRows === "number" ? detail.totalRows : undefined,
    mountedRows: typeof detail.mountedRows === "number" ? detail.mountedRows : undefined,
    decodedMedia: typeof detail.decodedMedia === "number" ? detail.decodedMedia : undefined,
  };
}

function scheduleFlush(): void {
  if (flushTimer !== null) return;
  flushTimer = window.setTimeout(() => {
    flushTimer = null;
    const entries = [...pendingEntries.values()];
    pendingEntries.clear();
    if (entries.length === 0 || typeof window.maxx?.invoke !== "function") return;
    void window.maxx.invoke("renderer_performance", { entries }).catch(() => undefined);
  }, 1_000);
}

/** Installs one bounded observer. Repeated measures with the same name coalesce. */
export function installRendererPerformanceTelemetry(): void {
  if (observer || typeof PerformanceObserver === "undefined") return;
  observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (!(entry instanceof PerformanceMeasure) || !entry.name.startsWith("maxx.")) continue;
      pendingEntries.set(entry.name, {
        name: entry.name,
        durationMs: entry.duration,
        ...normalizedDetail(entry.detail),
      });
    }
    scheduleFlush();
  });
  observer.observe({ type: "measure", buffered: true });
}

/** Records a user-timing measure without retaining an unbounded entry buffer. */
export function recordRendererMeasure(
  name: `maxx.${string}`,
  startedAt: number,
  detail: RendererPerformanceDetail = {},
): void {
  const endMark = `${name}.end`;
  performance.mark(endMark);
  performance.measure(name, { start: startedAt, end: endMark, detail });
  performance.clearMarks(endMark);
  performance.clearMeasures(name);
}

export function recordRendererDuration(
  name: `maxx.${string}`,
  durationMs: number,
  detail: RendererPerformanceDetail = {},
): void {
  performance.measure(name, { start: 0, duration: Math.max(0, durationMs), detail });
  performance.clearMeasures(name);
}
