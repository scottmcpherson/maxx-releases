export const MAX_CONCURRENT_MEDIA_LOADS = 3;

interface MediaLoadJob<T> {
  started: boolean;
  cancelled: boolean;
  settled: boolean;
  task: () => Promise<T>;
  discard?: (value: T) => void;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

export interface ScheduledMediaLoad<T> {
  promise: Promise<T>;
  cancel: () => void;
}

export interface RevocableMediaURL {
  url: string;
  release: () => void;
}

interface MediaLifecycleMetrics {
  activeLoads: number;
  peakActiveLoads: number;
  queuedLoads: number;
  activeObjectURLs: number;
  peakObjectURLs: number;
}

const queue: Array<MediaLoadJob<unknown>> = [];
let activeLoads = 0;
let activeObjectURLs = 0;
let peakActiveLoads = 0;
let peakObjectURLs = 0;

function publishMetrics() {
  const metrics: MediaLifecycleMetrics = {
    activeLoads,
    peakActiveLoads,
    queuedLoads: queue.filter((job) => !job.cancelled).length,
    activeObjectURLs,
    peakObjectURLs,
  };
  (globalThis as typeof globalThis & { __maxxMediaLifecycle?: MediaLifecycleMetrics })
    .__maxxMediaLifecycle = metrics;
}

function drainQueue() {
  while (activeLoads < MAX_CONCURRENT_MEDIA_LOADS) {
    const job = queue.shift();
    if (!job) break;
    if (job.cancelled) continue;
    job.started = true;
    activeLoads += 1;
    peakActiveLoads = Math.max(peakActiveLoads, activeLoads);
    publishMetrics();
    void job.task()
      .then((value) => {
        if (job.settled) {
          if (job.cancelled) job.discard?.(value);
          return;
        }
        job.settled = true;
        job.resolve(value);
      }, (reason) => {
        if (job.settled) return;
        job.settled = true;
        job.reject(reason);
      })
      .finally(() => {
        activeLoads -= 1;
        publishMetrics();
        drainQueue();
      });
  }
  publishMetrics();
}

export function scheduleMediaLoad<T>(task: () => Promise<T>, discard?: (value: T) => void): ScheduledMediaLoad<T> {
  let job!: MediaLoadJob<T>;
  const promise = new Promise<T>((resolve, reject) => {
    job = { started: false, cancelled: false, settled: false, task, discard, resolve, reject };
    queue.push(job as MediaLoadJob<unknown>);
  });
  drainQueue();
  return {
    promise,
    cancel: () => {
      if (job.cancelled) return;
      job.cancelled = true;
      if (!job.settled) {
        job.settled = true;
        job.reject(new DOMException("Media load cancelled", "AbortError"));
      }
      publishMetrics();
      drainQueue();
    },
  };
}

export function objectURLFromBase64(mimeType: string, dataBase64: string): RevocableMediaURL {
  const binary = atob(dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  const url = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
  let released = false;
  activeObjectURLs += 1;
  peakObjectURLs = Math.max(peakObjectURLs, activeObjectURLs);
  publishMetrics();
  return {
    url,
    release: () => {
      if (released) return;
      released = true;
      URL.revokeObjectURL(url);
      activeObjectURLs -= 1;
      publishMetrics();
    },
  };
}

export function mediaLifecycleMetrics(): MediaLifecycleMetrics {
  return {
    activeLoads,
    peakActiveLoads,
    queuedLoads: queue.filter((job) => !job.cancelled).length,
    activeObjectURLs,
    peakObjectURLs,
  };
}

export function resetMediaLifecycleMetricsForTest() {
  if (activeLoads !== 0 || queue.length !== 0 || activeObjectURLs !== 0) {
    throw new Error("Media lifecycle metrics can only reset while idle");
  }
  peakActiveLoads = 0;
  peakObjectURLs = 0;
  publishMetrics();
}

publishMetrics();
