const CLOCK_INTERVAL_MS = 60_000;

type ClockListener = () => void;

const listeners = new Set<ClockListener>();
let currentTime = Date.now();
let timer: ReturnType<typeof setTimeout> | null = null;

function scheduleNextTick() {
  const delay = CLOCK_INTERVAL_MS - (Date.now() % CLOCK_INTERVAL_MS);
  timer = setTimeout(() => {
    timer = null;
    currentTime = Date.now();
    for (const listener of listeners) listener();
    if (listeners.size > 0) scheduleNextTick();
  }, delay);
}

export function subscribeRelativeTimeClock(listener: ClockListener): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    currentTime = Date.now();
    scheduleNextTick();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
}

export function relativeTimeClockSnapshot(): number {
  return currentTime;
}
