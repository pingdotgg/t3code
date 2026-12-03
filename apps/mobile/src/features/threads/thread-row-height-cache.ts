const MAX_THREAD_WIDTH_BUCKETS = 64;
const MAX_ROWS_PER_BUCKET = 60;
const PERSIST_DEBOUNCE_MS = 400;

export interface ThreadRowHeightSnapshot {
  readonly version: 1;
  readonly buckets: ReadonlyArray<{
    readonly key: string;
    readonly heights: ReadonlyArray<readonly [rowId: string, height: number]>;
  }>;
}

export interface ThreadRowHeightPersistence {
  readonly read: () => ThreadRowHeightSnapshot | null;
  readonly write: (snapshot: ThreadRowHeightSnapshot) => void;
}

// LRU buckets keyed by `${threadKey}@${Math.round(contentWidth)}@${Math.round(fontSize * 10)}`.
const buckets = new Map<string, Map<string, number>>();
let persistence: ThreadRowHeightPersistence | null = null;
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let persistDirty = false;

function bucketKey(threadKey: string, contentWidth: number, fontSize: number): string | null {
  const roundedWidth = Math.round(contentWidth);
  const roundedFontSize = Math.round(fontSize * 10);
  if (
    !threadKey ||
    !Number.isFinite(roundedWidth) ||
    roundedWidth <= 0 ||
    !Number.isFinite(roundedFontSize) ||
    roundedFontSize <= 0
  ) {
    return null;
  }
  return `${threadKey}@${roundedWidth}@${roundedFontSize}`;
}

function touchBucket(key: string): Map<string, number> {
  const existing = buckets.get(key);
  if (existing !== undefined) {
    buckets.delete(key);
    buckets.set(key, existing);
    return existing;
  }
  const created = new Map<string, number>();
  buckets.set(key, created);
  while (buckets.size > MAX_THREAD_WIDTH_BUCKETS) {
    const oldest = buckets.keys().next().value;
    if (oldest === undefined) break;
    buckets.delete(oldest);
  }
  return created;
}

function schedulePersist(): void {
  persistDirty = true;
  if (persistence === null || persistTimer !== null) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    flushThreadRowHeightPersistence();
  }, PERSIST_DEBOUNCE_MS);
}

/**
 * Reads a cached measured row height for `(threadKey, Math.round(contentWidth), Math.round(fontSize * 10))`.
 * Rows showing a skipped-activity/gap control never use cached heights because the extra control
 * changes their geometry transiently.
 */
export function getCachedThreadRowHeight(
  threadKey: string,
  contentWidth: number,
  fontSize: number,
  rowId: string,
  options?: { readonly hasGapControl?: boolean },
): number | undefined {
  if (options?.hasGapControl === true) return undefined;
  const key = bucketKey(threadKey, contentWidth, fontSize);
  if (key === null) return undefined;
  const bucket = buckets.get(key);
  if (bucket === undefined) return undefined;
  const height = bucket.get(rowId);
  if (height === undefined) return undefined;
  // Refresh bucket recency on hit.
  buckets.delete(key);
  buckets.set(key, bucket);
  return height;
}

/**
 * Records a measured row height for `(threadKey, Math.round(contentWidth), Math.round(fontSize * 10))`.
 * Never stores heights for rows currently rendering a skipped-activity/gap toggle.
 */
export function recordThreadRowHeight(
  threadKey: string,
  contentWidth: number,
  fontSize: number,
  rowId: string,
  height: number,
  options?: { readonly hasGapControl?: boolean },
): void {
  if (options?.hasGapControl === true) return;
  if (!Number.isFinite(height) || height <= 0) return;
  const key = bucketKey(threadKey, contentWidth, fontSize);
  if (key === null) return;
  const roundedHeight = Math.round(height);
  const bucket = touchBucket(key);
  const previous = bucket.get(rowId);
  if (previous === roundedHeight) return;
  bucket.delete(rowId);
  bucket.set(rowId, roundedHeight);
  while (bucket.size > MAX_ROWS_PER_BUCKET) {
    const oldestRow = bucket.keys().next().value;
    if (oldestRow === undefined) break;
    bucket.delete(oldestRow);
  }
  schedulePersist();
}

export function exportThreadRowHeightSnapshot(): ThreadRowHeightSnapshot {
  return {
    version: 1,
    buckets: Array.from(buckets, ([key, rows]) => ({
      key,
      heights: Array.from(rows.entries()),
    })),
  };
}

export function hydrateThreadRowHeightSnapshot(
  snapshot: ThreadRowHeightSnapshot | null | undefined,
): void {
  if (!snapshot || snapshot.version !== 1 || !Array.isArray(snapshot.buckets)) return;
  for (const entry of snapshot.buckets.slice(-MAX_THREAD_WIDTH_BUCKETS)) {
    if (typeof entry?.key !== "string" || !Array.isArray(entry.heights)) continue;
    const bucket = touchBucket(entry.key);
    for (const pair of entry.heights.slice(-MAX_ROWS_PER_BUCKET)) {
      if (!Array.isArray(pair) || pair.length !== 2) continue;
      const [rowId, height] = pair;
      if (
        typeof rowId === "string" &&
        typeof height === "number" &&
        Number.isFinite(height) &&
        height > 0
      ) {
        bucket.set(rowId, Math.round(height));
      }
    }
  }
}

/**
 * Pluggable persistence hook for boot snapshots (e.g. Track 2's `boot-snapshot.ts`).
 * Reading immediately hydrates the in-memory LRU cache; future updates debounce into `write`.
 */
export function configureThreadRowHeightPersistence(
  nextPersistence: ThreadRowHeightPersistence | null,
): void {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  persistDirty = false;
  persistence = nextPersistence;
  if (nextPersistence !== null) {
    try {
      hydrateThreadRowHeightSnapshot(nextPersistence.read());
    } catch {}
  }
}

export function flushThreadRowHeightPersistence(): void {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (!persistDirty || persistence === null) return;
  persistDirty = false;
  try {
    persistence.write(exportThreadRowHeightSnapshot());
  } catch {}
}

export function clearThreadRowHeightCache(): void {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  persistDirty = false;
  buckets.clear();
}
