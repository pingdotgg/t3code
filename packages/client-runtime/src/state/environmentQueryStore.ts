import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { EnvironmentQueryStore } from "./queryPersistence.ts";

const MAX_MEMORY_QUERY_ENTRIES = 400;

/** Two independent 32-bit hashes so long JSON query keys map to short, safe filenames. */
export function hashQueryKey(key: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 5381;
  for (let i = 0; i < key.length; i++) {
    const code = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = ((h2 << 5) + h2 + code) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

export const queryCachePath = (environmentId: EnvironmentId, key: string) =>
  `${encodeURIComponent(environmentId)}/queries/${hashQueryKey(key)}.json`;
const queryCacheDirectoryPath = (environmentId: EnvironmentId) =>
  `${encodeURIComponent(environmentId)}/queries`;

const StoredQueryEntry = Schema.Struct({
  key: Schema.String,
  payload: Schema.String,
});
const decodeStoredQueryEntry = Schema.decodeUnknownOption(Schema.fromJsonString(StoredQueryEntry));
const encodeStoredQueryEntry = Schema.encodeSync(Schema.fromJsonString(StoredQueryEntry));

export interface QueryStoreBackend {
  readonly readFile: (path: string) => Promise<string | undefined>;
  readonly writeFile: (path: string, contents: string) => Promise<void>;
  readonly removeFiles: (path: string) => Promise<void>;
  readonly waitUntilIdle?: Effect.Effect<void>;
  readonly maxEntries?: number;
}

interface MemoryEntry {
  readonly environmentId: EnvironmentId;
  readonly payload: string;
  readonly seq: number;
}

interface PendingSave {
  readonly seq: number;
  readonly payload: string;
  readonly generation: number;
}

/**
 * Memory + disk backing for client-runtime's `EnvironmentQueryStore` (PR lists, details, diffs,
 * stats, activity). Memory hits serve tab switches and back-navigation immediately while disk
 * files survive cold restarts.
 */
export function createEnvironmentQueryStore(backend: QueryStoreBackend) {
  const maxEntries = Math.max(0, backend.maxEntries ?? MAX_MEMORY_QUERY_ENTRIES);
  const memory = new Map<string, MemoryEntry>();
  const pendingSaves = new Map<string, PendingSave>();
  const evictedSaveSeq = new Map<EnvironmentId, number>();
  const generations = new Map<EnvironmentId, number>();
  const clears = new Map<EnvironmentId, Promise<void>>();
  const writes = new Map<EnvironmentId, Promise<void>>();
  let nextSaveSeq = 0;

  const cacheKey = (environmentId: EnvironmentId, key: string) => `${environmentId}\0${key}`;

  const recordEvictedSaveSeq = (environmentId: EnvironmentId, seq: number) => {
    if (seq <= 0) return;
    const previous = evictedSaveSeq.get(environmentId) ?? 0;
    if (seq > previous) {
      evictedSaveSeq.set(environmentId, seq);
    }
  };

  const touchMemory = (fullKey: string, entry: MemoryEntry) => {
    memory.delete(fullKey);
    memory.set(fullKey, entry);
  };

  const remember = (
    environmentId: EnvironmentId,
    fullKey: string,
    payload: string,
    seq: number,
  ) => {
    if (maxEntries === 0) {
      recordEvictedSaveSeq(environmentId, seq);
      return;
    }
    memory.delete(fullKey);
    memory.set(fullKey, { environmentId, payload, seq });
    if (memory.size > maxEntries) {
      const oldest = memory.entries().next().value;
      if (oldest !== undefined) {
        const [oldestKey, oldestEntry] = oldest;
        memory.delete(oldestKey);
        recordEvictedSaveSeq(oldestEntry.environmentId, oldestEntry.seq);
      }
    }
  };

  const clearEnvironment = (
    environmentId: EnvironmentId,
    afterRemove?: () => Promise<void>,
  ): Promise<void> => {
    generations.set(environmentId, (generations.get(environmentId) ?? 0) + 1);
    evictedSaveSeq.delete(environmentId);
    const prefix = `${environmentId}\0`;
    for (const key of memory.keys()) {
      if (key.startsWith(prefix)) memory.delete(key);
    }
    for (const key of pendingSaves.keys()) {
      if (key.startsWith(prefix)) pendingSaves.delete(key);
    }
    const previous = clears.get(environmentId) ?? Promise.resolve();
    let clearSettled!: Promise<void>;
    const clearResult = previous.then(async () => {
      try {
        await (writes.get(environmentId) ?? Promise.resolve());
        let firstError: unknown;
        let failed = false;
        try {
          await backend.removeFiles(queryCacheDirectoryPath(environmentId));
        } catch (error) {
          firstError = error;
          failed = true;
        }
        if (afterRemove !== undefined) {
          try {
            await afterRemove();
          } catch (error) {
            if (!failed) {
              firstError = error;
              failed = true;
            }
          }
        }
        if (failed) throw firstError;
      } finally {
        if (clears.get(environmentId) === clearSettled) {
          clears.delete(environmentId);
        }
      }
    });
    clearSettled = clearResult.catch(() => undefined);
    clears.set(environmentId, clearSettled);
    return clearResult;
  };

  const store: NonNullable<typeof EnvironmentQueryStore.Service> = {
    load: Effect.fn("EnvironmentQueryStore.load")(function* (
      environmentId: EnvironmentId,
      key: string,
    ) {
      const fullKey = cacheKey(environmentId, key);
      let waitedForClear = false;
      while (true) {
        const activeClear = clears.get(environmentId);
        if (activeClear === undefined) break;
        waitedForClear = true;
        yield* Effect.promise(() => activeClear);
      }
      const pending = pendingSaves.get(fullKey);
      if (pending !== undefined && pending.generation === (generations.get(environmentId) ?? 0)) {
        return Option.some(pending.payload);
      }
      const cached = memory.get(fullKey);
      if (cached !== undefined) {
        touchMemory(fullKey, cached);
        return Option.some(cached.payload);
      }
      if (waitedForClear) {
        return Option.none<string>();
      }

      const generation = generations.get(environmentId) ?? 0;
      const loadStartSeq = nextSaveSeq;
      const raw = yield* Effect.tryPromise({
        try: () => backend.readFile(queryCachePath(environmentId, key)),
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => undefined));
      if (raw === undefined) return Option.none<string>();
      const decoded = decodeStoredQueryEntry(raw);
      if (Option.isNone(decoded) || decoded.value.key !== key) return Option.none<string>();
      if ((generations.get(environmentId) ?? 0) !== generation) return Option.none<string>();

      const latestPending = pendingSaves.get(fullKey);
      if (latestPending !== undefined && latestPending.generation === generation) {
        return Option.some(latestPending.payload);
      }
      const current = memory.get(fullKey);
      if (current !== undefined) {
        touchMemory(fullKey, current);
        return Option.some(current.payload);
      }
      if ((evictedSaveSeq.get(environmentId) ?? 0) > loadStartSeq) {
        return Option.none<string>();
      }

      remember(environmentId, fullKey, decoded.value.payload, 0);
      return Option.some(decoded.value.payload);
    }),

    save: Effect.fn("EnvironmentQueryStore.save")(function* (
      environmentId: EnvironmentId,
      key: string,
      payload: string,
    ) {
      const fullKey = cacheKey(environmentId, key);
      const generation = generations.get(environmentId) ?? 0;
      let registeredSeq: number | undefined;
      let writeEnqueued = false;

      yield* Effect.gen(function* () {
        if ((generations.get(environmentId) ?? 0) !== generation) return;
        const seq = ++nextSaveSeq;
        registeredSeq = seq;
        pendingSaves.set(fullKey, { seq, payload, generation });

        const activeClear = clears.get(environmentId);
        if (activeClear !== undefined) {
          yield* Effect.promise(() => activeClear);
        }
        if (
          clears.has(environmentId) ||
          (generations.get(environmentId) ?? 0) !== generation ||
          pendingSaves.get(fullKey)?.seq !== seq
        ) {
          return;
        }

        remember(environmentId, fullKey, payload, seq);

        if (backend.waitUntilIdle !== undefined) {
          yield* backend.waitUntilIdle;
        }
        if (
          clears.has(environmentId) ||
          (generations.get(environmentId) ?? 0) !== generation ||
          pendingSaves.get(fullKey)?.seq !== seq
        ) {
          return;
        }

        const previous = writes.get(environmentId) ?? Promise.resolve();
        let write!: Promise<void>;
        write = previous
          .then(async () => {
            if (
              clears.has(environmentId) ||
              (generations.get(environmentId) ?? 0) !== generation ||
              pendingSaves.get(fullKey)?.seq !== seq
            ) {
              return;
            }
            await backend.writeFile(
              queryCachePath(environmentId, key),
              encodeStoredQueryEntry({ key, payload }),
            );
          })
          .catch(() => undefined)
          .finally(() => {
            if (pendingSaves.get(fullKey)?.seq === seq) {
              pendingSaves.delete(fullKey);
            }
            if (writes.get(environmentId) === write) {
              writes.delete(environmentId);
            }
          });
        writes.set(environmentId, write);
        writeEnqueued = true;
        yield* Effect.promise(() => write);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (
              !writeEnqueued &&
              registeredSeq !== undefined &&
              pendingSaves.get(fullKey)?.seq === registeredSeq
            ) {
              pendingSaves.delete(fullKey);
            }
          }),
        ),
      );
    }),
  };

  return { store, clearEnvironment };
}
