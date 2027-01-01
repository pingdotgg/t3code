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

const StoredQueryEntry = Schema.Struct({
  key: Schema.String,
  payload: Schema.String,
});
const decodeStoredQueryEntry = Schema.decodeUnknownOption(Schema.fromJsonString(StoredQueryEntry));
const encodeStoredQueryEntry = Schema.encodeSync(Schema.fromJsonString(StoredQueryEntry));

export interface QueryStoreBackend {
  readonly readFile: (path: string) => Promise<string | undefined>;
  readonly writeFile: (path: string, contents: string) => Promise<void>;
  readonly waitUntilIdle?: () => Promise<void>;
  readonly maxEntries?: number;
}

/**
 * Memory + disk backing for client-runtime's `EnvironmentQueryStore` (PR lists, details, diffs,
 * stats, activity). Memory hits serve tab switches and back-navigation immediately while disk
 * files survive cold restarts.
 */
export function createEnvironmentQueryStore(backend: QueryStoreBackend) {
  const maxEntries = backend.maxEntries ?? MAX_MEMORY_QUERY_ENTRIES;
  const memory = new Map<string, string>();
  // Kept apart from `memory` so that evicting an entry does not cancel its write.
  const pendingSaves = new Map<string, { readonly payload: string }>();
  // In flight only. Neither kind of promise rejects.
  const writes = new Map<string, Promise<void>>();
  const activeClears = new Map<EnvironmentId, Promise<void>>();
  const clearCounts = new Map<EnvironmentId, number>();

  const cacheKey = (environmentId: EnvironmentId, key: string) => `${environmentId}\0${key}`;
  const remember = (fullKey: string, payload: string) => {
    memory.delete(fullKey);
    memory.set(fullKey, payload);
    if (memory.size > maxEntries) {
      const oldest = memory.keys().next().value;
      if (oldest !== undefined) memory.delete(oldest);
    }
  };
  const recall = (fullKey: string) => {
    const payload = pendingSaves.get(fullKey)?.payload ?? memory.get(fullKey);
    if (payload !== undefined) remember(fullKey, payload);
    return Option.fromUndefinedOr(payload);
  };

  /**
   * Forgets the environment's queries, then runs `removeFiles` once its writes in flight are done.
   * Saves made meanwhile are written after it.
   */
  const clearEnvironment = (
    environmentId: EnvironmentId,
    removeFiles: () => Promise<void>,
  ): Promise<void> => {
    const prefix = `${environmentId}\0`;
    for (const entries of [memory, pendingSaves]) {
      for (const key of entries.keys()) {
        if (key.startsWith(prefix)) entries.delete(key);
      }
    }
    clearCounts.set(environmentId, (clearCounts.get(environmentId) ?? 0) + 1);
    const before = [activeClears.get(environmentId)];
    for (const [key, write] of writes) {
      if (key.startsWith(prefix)) before.push(write);
    }
    const clear = Promise.all(before)
      .then(removeFiles)
      .finally(() => {
        if (activeClears.get(environmentId) === settled) activeClears.delete(environmentId);
      });
    const settled = clear.catch(() => undefined);
    activeClears.set(environmentId, settled);
    return clear;
  };

  const store: NonNullable<typeof EnvironmentQueryStore.Service> = {
    load: Effect.fn("EnvironmentQueryStore.load")(function* (environmentId, key) {
      const fullKey = cacheKey(environmentId, key);
      const cached = recall(fullKey);
      if (Option.isSome(cached)) return cached;
      if (activeClears.has(environmentId)) return Option.none<string>();
      const clears = clearCounts.get(environmentId);
      const raw = yield* Effect.tryPromise({
        try: () => backend.readFile(queryCachePath(environmentId, key)),
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => undefined));
      // A save or a clear that happened during the read is newer than what it found.
      const saved = recall(fullKey);
      if (Option.isSome(saved)) return saved;
      if (raw === undefined || clearCounts.get(environmentId) !== clears)
        return Option.none<string>();
      const decoded = decodeStoredQueryEntry(raw);
      if (Option.isNone(decoded) || decoded.value.key !== key) return Option.none<string>();
      remember(fullKey, decoded.value.payload);
      return Option.some(decoded.value.payload);
    }),
    save: Effect.fn("EnvironmentQueryStore.save")((environmentId, key, payload) =>
      // A callback, so that no fiber yield separates registering the save from its cleanup.
      Effect.callback<void>((resume) => {
        const fullKey = cacheKey(environmentId, key);
        const save = { payload };
        const isCurrent = () => pendingSaves.get(fullKey) === save;
        const settle = () => {
          if (isCurrent()) pendingSaves.delete(fullKey);
        };
        const persist = async () => {
          await backend.waitUntilIdle?.().catch(() => undefined);
          // Other keys do not wait for each other: some callers wait for their save.
          const blocker = () => activeClears.get(environmentId) ?? writes.get(fullKey);
          for (let wait = blocker(); wait !== undefined && isCurrent(); wait = blocker()) {
            await wait;
          }
          if (!isCurrent()) return;
          const write = backend
            .writeFile(queryCachePath(environmentId, key), encodeStoredQueryEntry({ key, payload }))
            .catch(() => undefined)
            .finally(() => writes.delete(fullKey));
          writes.set(fullKey, write);
          await write;
        };
        remember(fullKey, payload);
        pendingSaves.set(fullKey, save);
        void persist()
          .catch(() => undefined)
          .then(() => {
            settle();
            resume(Effect.void);
          });
        return Effect.sync(settle);
      }),
    ),
  };

  return { store, clearEnvironment };
}
