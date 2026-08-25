export const MAX_CONCURRENT_MOBILE_MEDIA_LOADS = 3;

type Job<T> = {
  cancelled: boolean;
  settled: boolean;
  task: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
};

export type ScheduledMobileMediaLoad<T> = {
  promise: Promise<T>;
  cancel: () => void;
};

const queue: Array<Job<unknown>> = [];
let activeLoads = 0;
let peakActiveLoads = 0;

function cancellationError() {
  const error = new Error("Media load cancelled");
  error.name = "AbortError";
  return error;
}

function drain() {
  while (activeLoads < MAX_CONCURRENT_MOBILE_MEDIA_LOADS) {
    const job = queue.shift();
    if (!job) return;
    if (job.cancelled) continue;
    activeLoads += 1;
    peakActiveLoads = Math.max(peakActiveLoads, activeLoads);
    void job.task().then(
      (value) => {
        if (!job.settled) {
          job.settled = true;
          job.resolve(value);
        }
      },
      (reason) => {
        if (!job.settled) {
          job.settled = true;
          job.reject(reason);
        }
      },
    ).finally(() => {
      activeLoads -= 1;
      drain();
    });
  }
}

export function scheduleMobileMediaLoad<T>(task: () => Promise<T>): ScheduledMobileMediaLoad<T> {
  let job!: Job<T>;
  const promise = new Promise<T>((resolve, reject) => {
    job = { cancelled: false, settled: false, task, resolve, reject };
    queue.push(job as Job<unknown>);
  });
  drain();
  return {
    promise,
    cancel: () => {
      if (job.cancelled) return;
      job.cancelled = true;
      if (!job.settled) {
        job.settled = true;
        job.reject(cancellationError());
      }
      drain();
    },
  };
}

export function mobileMediaLoadMetrics() {
  return {
    activeLoads,
    queuedLoads: queue.filter((job) => !job.cancelled).length,
    peakActiveLoads,
  };
}

export function resetMobileMediaLoadMetricsForTest() {
  if (activeLoads !== 0 || queue.some((job) => !job.cancelled)) {
    throw new Error("Mobile media metrics can only reset while idle");
  }
  queue.length = 0;
  peakActiveLoads = 0;
}
