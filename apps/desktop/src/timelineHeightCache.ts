const MAX_THREADS = 12;
const MAX_ROWS_PER_THREAD = 1_200;
const threadHeights = new Map<string, Map<string, number>>();

export function timelineWidthBucket(width: number): number {
  return Math.max(320, Math.round(width / 64) * 64);
}

function cacheKey(rowKey: string, width: number): string {
  return `${timelineWidthBucket(width)}\u0000${rowKey}`;
}

function threadCache(threadID: string): Map<string, number> {
  const existing = threadHeights.get(threadID);
  if (existing) {
    threadHeights.delete(threadID);
    threadHeights.set(threadID, existing);
    return existing;
  }
  const created = new Map<string, number>();
  threadHeights.set(threadID, created);
  while (threadHeights.size > MAX_THREADS) {
    const oldest = threadHeights.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    threadHeights.delete(oldest);
  }
  return created;
}

export function readTimelineRowHeight(threadID: string, rowKey: string, width: number): number | null {
  const cache = threadHeights.get(threadID);
  if (!cache) return null;
  const key = cacheKey(rowKey, width);
  const value = cache.get(key);
  if (value === undefined) return null;
  cache.delete(key);
  cache.set(key, value);
  return value;
}

export function rememberTimelineRowHeight(
  threadID: string,
  rowKey: string,
  width: number,
  height: number,
): void {
  if (!Number.isFinite(height) || height <= 0) return;
  const cache = threadCache(threadID);
  const key = cacheKey(rowKey, width);
  cache.delete(key);
  cache.set(key, height);
  while (cache.size > MAX_ROWS_PER_THREAD) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function resetTimelineHeightCacheForTests(): void {
  threadHeights.clear();
}
