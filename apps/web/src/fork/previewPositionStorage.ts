const STORAGE_KEY_PREFIX = "t3code:fork:preview-positions:v1:";
const DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_DEBOUNCE_MS = 300;

export interface PositionMemory<T> {
  readonly get: (key: string | null) => T | undefined;
  readonly set: (key: string | null, position: T) => void;
}

export interface PersistedPositionOptions<T> {
  readonly storageName: string;
  readonly limit: number;
  readonly isValid?: (value: unknown) => value is T;
  readonly serialize?: (value: T) => unknown;
  readonly deserialize?: (raw: unknown) => T | undefined;
  readonly storage?: Storage | null;
  readonly now?: () => number;
  readonly debounceMs?: number;
  readonly ttlMs?: number;
}

interface StoredEntry {
  readonly k: string;
  readonly v: unknown;
  readonly t: number;
}

interface ActiveScrollState {
  scrollTop: number;
  readonly scrollContainer: { readonly isConnected: boolean; readonly scrollTop: number } | null;
  readonly restoreFrameId: number | null;
}

interface PdfPersistedPosition {
  page: number;
  offset: number;
  zoom: number | null;
  left: number;
  width: number;
  ratios: readonly number[];
}

const activeFlushes = new Set<() => void>();
const flushHooks = new Set<() => void>();
let boundWindow: Window | null = null;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isFiniteNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isNonNegNum = (v: unknown): v is number => isFiniteNum(v) && v >= 0;
const isNonNegInt = (v: unknown): v is number => isNonNegNum(v) && Number.isInteger(v);

function getDefaultStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function readStoredEntries(
  storage: Storage,
  key: string,
  nowMs: number,
  ttlMs: number,
): StoredEntry[] {
  let parsed: unknown;
  try {
    const raw = storage.getItem(key);
    if (!raw) return [];
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!isRecord(parsed) || parsed.v !== 1 || !Array.isArray(parsed.entries)) return [];
  const deduped = new Map<string, StoredEntry>();
  for (const item of parsed.entries) {
    if (!isRecord(item) || typeof item.k !== "string" || !isFiniteNum(item.t)) continue;
    if (nowMs - item.t > ttlMs) continue;
    deduped.delete(item.k);
    deduped.set(item.k, { k: item.k, v: item.v, t: item.t });
  }
  return [...deduped.values()];
}

function trimMap<K, V>(map: Map<K, V>, limit: number): void {
  while (map.size > limit) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

function bindPagehide(): void {
  if (typeof window === "undefined" || boundWindow === window) return;
  boundWindow = window;
  window.addEventListener("pagehide", flushAllPersistedPreviewPositions);
}

export function registerPreviewPositionFlushHook(hook: () => void): () => void {
  bindPagehide();
  flushHooks.add(hook);
  return () => {
    flushHooks.delete(hook);
  };
}

export function registerScrollContainerFlushHook(
  positionKey: string | null,
  statesByKey: ReadonlyMap<string, ActiveScrollState>,
  memory: PositionMemory<number>,
): (() => void) | undefined {
  if (positionKey === null) return undefined;
  return registerPreviewPositionFlushHook(() => {
    const state = statesByKey.get(positionKey);
    if (state?.scrollContainer?.isConnected && state.restoreFrameId === null) {
      state.scrollTop = state.scrollContainer.scrollTop;
      memory.set(positionKey, state.scrollTop);
    }
  });
}

export function flushAllPersistedPreviewPositions(): void {
  for (const hook of flushHooks) {
    try {
      hook();
    } catch {
      // Isolate hook failures so remaining position memories still flush.
    }
  }
  for (const flush of activeFlushes) flush();
}

export function createPersistedPositionMemory<T>(
  options: PersistedPositionOptions<T>,
): PositionMemory<T> {
  const limit = Math.max(0, Math.floor(options.limit));
  const storageKey = `${STORAGE_KEY_PREFIX}${options.storageName}`;
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const now = options.now ?? Date.now;
  const resolveStorage = () =>
    options.storage !== undefined ? options.storage : getDefaultStorage();

  const positions = new Map<string, T>();
  const dirty = new Map<string, { readonly value: T; readonly updatedAt: number }>();
  let hydrated = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const decode = (raw: unknown): T | undefined => {
    if (options.deserialize) {
      let decoded: T | undefined;
      try {
        decoded = options.deserialize(raw);
      } catch {
        return undefined;
      }
      return decoded !== undefined && (!options.isValid || options.isValid(decoded))
        ? decoded
        : undefined;
    }
    return options.isValid ? (options.isValid(raw) ? raw : undefined) : (raw as T);
  };

  const ensureHydrated = () => {
    if (hydrated) return;
    hydrated = true;
    const storage = resolveStorage();
    if (!storage || limit === 0) return;
    for (const entry of readStoredEntries(storage, storageKey, now(), ttlMs)) {
      const value = decode(entry.v);
      if (value === undefined) continue;
      positions.delete(entry.k);
      positions.set(entry.k, value);
    }
    trimMap(positions, limit);
  };

  const flush = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (dirty.size === 0) return;
    const pending = [...dirty.entries()];
    dirty.clear();
    const storage = resolveStorage();
    if (!storage || limit === 0) return;

    const latest = readStoredEntries(storage, storageKey, now(), ttlMs);
    const merged = new Map<string, StoredEntry>(latest.map((entry) => [entry.k, entry]));
    for (const [key, update] of pending) {
      const existing = merged.get(key);
      if (existing && existing.t > update.updatedAt) continue;
      let serialized: unknown;
      try {
        serialized = options.serialize ? options.serialize(update.value) : update.value;
      } catch {
        continue;
      }
      merged.delete(key);
      merged.set(key, { k: key, v: serialized, t: update.updatedAt });
    }
    const ordered = [...merged.values()].toSorted((a, b) => a.t - b.t);
    const kept = ordered.length > limit ? ordered.slice(ordered.length - limit) : ordered;
    try {
      storage.setItem(storageKey, JSON.stringify({ v: 1, entries: kept }));
    } catch {
      // Ignore quota or storage-disabled errors; in-memory positions stay intact.
    }
  };

  bindPagehide();
  activeFlushes.add(flush);

  return {
    get(key) {
      if (key === null) return undefined;
      ensureHydrated();
      return positions.get(key);
    },
    set(key, position) {
      if (key === null || limit === 0) return;
      ensureHydrated();
      positions.delete(key);
      positions.set(key, position);
      trimMap(positions, limit);

      dirty.delete(key);
      dirty.set(key, { value: position, updatedAt: now() });
      trimMap(dirty, limit);

      if (debounceMs <= 0) {
        flush();
      } else if (timer === null) {
        timer = setTimeout(() => {
          timer = null;
          flush();
        }, debounceMs);
      }
    },
  };
}

export const previewPositionPersistence = {
  markdown: {
    storageName: "markdown",
    isValid: (v: unknown): v is { readonly index: number; readonly viewOffset: number } =>
      isRecord(v) && isNonNegInt(v.index) && isFiniteNum(v.viewOffset),
  },
  code: {
    storageName: "code",
    isValid: isNonNegNum,
  },
  table: {
    storageName: "table",
    isValid: (v: unknown): v is { position: number | "end"; revealKey: string | null } =>
      isRecord(v) &&
      (v.position === "end" || isNonNegInt(v.position)) &&
      (v.revealKey === null || typeof v.revealKey === "string"),
  },
  notebook: {
    storageName: "notebook",
    isValid: (
      v: unknown,
    ): v is { readonly visible: number; readonly cell: number; readonly offset: number } =>
      isRecord(v) &&
      isNonNegInt(v.visible) &&
      v.visible >= 1 &&
      isNonNegInt(v.cell) &&
      isFiniteNum(v.offset),
  },
  pdf: {
    storageName: "pdf",
    serialize: ({ page, offset, zoom, left, width }: PdfPersistedPosition) => ({
      page,
      offset,
      zoom,
      left,
      width,
    }),
    deserialize: (raw: unknown): PdfPersistedPosition | undefined =>
      isRecord(raw) &&
      isNonNegInt(raw.page) &&
      isNonNegNum(raw.offset) &&
      (raw.zoom === null || (isFiniteNum(raw.zoom) && raw.zoom > 0)) &&
      isNonNegNum(raw.left) &&
      isFiniteNum(raw.width) &&
      raw.width > 0
        ? {
            page: raw.page,
            offset: raw.offset,
            zoom: raw.zoom,
            left: raw.left,
            width: raw.width,
            ratios: [],
          }
        : undefined,
  },
} as const;
