export interface MediaDimensions {
  width: number;
  height: number;
}

const STORAGE_KEY = "maxx.mediaDimensions.v1";
const MAX_ENTRIES = 512;
const dimensions = new Map<string, MediaDimensions>();
let loaded = false;
let persistQueued = false;

function browserStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function valid(value: unknown): value is MediaDimensions {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<MediaDimensions>;
  return Number.isFinite(candidate.width) && Number.isFinite(candidate.height)
    && (candidate.width ?? 0) > 0 && (candidate.height ?? 0) > 0;
}

function load(): void {
  if (loaded) return;
  loaded = true;
  const storage = browserStorage();
  if (!storage) return;
  try {
    const parsed = JSON.parse(storage.getItem(STORAGE_KEY) ?? "[]") as unknown;
    if (!Array.isArray(parsed)) return;
    for (const entry of parsed) {
      if (!Array.isArray(entry) || typeof entry[0] !== "string" || !valid(entry[1])) continue;
      dimensions.set(entry[0], entry[1]);
    }
  } catch {
    // A stale or manually edited cache must never prevent media from rendering.
  }
}

function queuePersist(): void {
  const storage = browserStorage();
  if (persistQueued || !storage) return;
  persistQueued = true;
  window.setTimeout(() => {
    persistQueued = false;
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify([...dimensions.entries()]));
    } catch {
      // Dimension hints are an optimization; storage pressure is harmless.
    }
  }, 250);
}

export function mediaDimensionKey(...parts: Array<string | undefined>): string {
  return parts.map((part) => part ?? "local").join("\u0000");
}

export function readMediaDimensions(key: string): MediaDimensions | null {
  load();
  const value = dimensions.get(key);
  if (!value) return null;
  dimensions.delete(key);
  dimensions.set(key, value);
  return value;
}

export function rememberMediaDimensions(key: string, value: MediaDimensions): void {
  if (!valid(value)) return;
  load();
  dimensions.delete(key);
  dimensions.set(key, { width: value.width, height: value.height });
  while (dimensions.size > MAX_ENTRIES) {
    const oldest = dimensions.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    dimensions.delete(oldest);
  }
  queuePersist();
}

export function mediaFrameStyle(
  value: MediaDimensions | null,
  maxHeight: number,
): { width: string; aspectRatio: string } {
  const ratio = value ? value.width / value.height : 16 / 10;
  const boundedRatio = Math.min(4, Math.max(0.25, ratio));
  const naturalWidth = value?.width ?? maxHeight * boundedRatio;
  return {
    width: `min(100%, ${Math.round(Math.min(naturalWidth, maxHeight * boundedRatio))}px)`,
    aspectRatio: `${boundedRatio}`,
  };
}

/** PNG stores width and height as big-endian integers in its fixed IHDR header. */
export function pngDimensionsFromBase64(dataBase64: string): MediaDimensions | null {
  try {
    const header = atob(dataBase64.replace(/\s/g, "").slice(0, 32));
    if (header.length < 24) return null;
    const signature = [137, 80, 78, 71, 13, 10, 26, 10];
    if (!signature.every((byte, index) => header.charCodeAt(index) === byte)) return null;
    if (header.slice(12, 16) !== "IHDR") return null;
    const integer = (offset: number) => (
      header.charCodeAt(offset) * 0x1000000
      + header.charCodeAt(offset + 1) * 0x10000
      + header.charCodeAt(offset + 2) * 0x100
      + header.charCodeAt(offset + 3)
    );
    const value = { width: integer(16), height: integer(20) };
    return valid(value) ? value : null;
  } catch {
    return null;
  }
}

export function resetMediaDimensionsForTests(): void {
  dimensions.clear();
  loaded = false;
  persistQueued = false;
}
