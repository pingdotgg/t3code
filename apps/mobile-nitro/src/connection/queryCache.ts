import { makeCacheClearOrder } from "@t3tools/client-runtime/platform";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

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
  readonly waitUntilIdle?: Effect.Effect<void>;
  readonly maxEntries?: number;
  /** Shared with the environment's other cache files so one clear orders all of them. */
  readonly clearOrder?: ReturnType<typeof makeCacheClearOrder>;
}

/**
 * Memory + disk backing for client-runtime's `EnvironmentQueryStore` (PR lists, details, diffs,
 * stats, activity). Memory hits serve tab switches and back-navigation immediately while disk
 * files survive cold restarts.
 */
export function createEnvironmentQueryStore(backend: QueryStoreBackend) {
  const maxEntries = backend.maxEntries ?? MAX_MEMORY_QUERY_ENTRIES;
  const memory = new Map<string, string>();
  const clearOrder = backend.clearOrder ?? makeCacheClearOrder();
  /** Disk reads in flight, and what was saved for their key meanwhile: the read is older. */
  const reading = new Map<string, { readers: number; saved: string | undefined }>();

  const cacheKey = (environmentId: EnvironmentId, key: string) => `${environmentId}\0${key}`;
  const remember = (fullKey: string, payload: string) => {
    memory.delete(fullKey);
    memory.set(fullKey, payload);
    if (memory.size > maxEntries) {
      const oldest = memory.keys().next().value;
      if (oldest !== undefined) memory.delete(oldest);
    }
  };

  /** Forgets the environment, then runs `remove`, which deletes its files. */
  const clearEnvironment = <A, E, R>(
    environmentId: EnvironmentId,
    remove: Effect.Effect<A, E, R>,
  ) =>
    Effect.suspend(() => {
      const prefix = `${environmentId}\0`;
      for (const key of memory.keys()) {
        if (key.startsWith(prefix)) memory.delete(key);
      }
      for (const [key, read] of reading) {
        if (key.startsWith(prefix)) read.saved = undefined;
      }
      return clearOrder.clear(environmentId, remove);
    });

  const store = {
    load: Effect.fn("NitroQueryCache.load")(function* (environmentId: EnvironmentId, key: string) {
      const fullKey = cacheKey(environmentId, key);
      const cached = memory.get(fullKey);
      if (cached !== undefined) {
        remember(fullKey, cached);
        return Option.some(cached);
      }
      const read = reading.get(fullKey) ?? { readers: 0, saved: undefined };
      reading.set(fullKey, read);
      read.readers += 1;
      // What is read around a clear is answered once, as before, but not kept in memory.
      const generation = clearOrder.isClearing(environmentId)
        ? undefined
        : clearOrder.generation(environmentId);
      const stored = yield* Effect.tryPromise({
        try: () => backend.readFile(queryCachePath(environmentId, key)),
        catch: () => undefined,
      }).pipe(
        Effect.orElseSucceed(() => undefined),
        Effect.map((raw) =>
          raw === undefined
            ? Option.none<string>()
            : decodeStoredQueryEntry(raw).pipe(
                Option.filter((entry) => entry.key === key),
                Option.map((entry) => entry.payload),
              ),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            read.readers -= 1;
            if (read.readers === 0) reading.delete(fullKey);
          }),
        ),
      );
      if (read.saved !== undefined) return Option.some(read.saved);
      if (Option.isSome(stored) && generation === clearOrder.generation(environmentId)) {
        remember(fullKey, stored.value);
      }
      return stored;
    }),
    save: Effect.fn("NitroQueryCache.save")(function* (
      environmentId: EnvironmentId,
      key: string,
      payload: string,
    ) {
      const fullKey = cacheKey(environmentId, key);
      const generation = clearOrder.generation(environmentId);
      remember(fullKey, payload);
      const read = reading.get(fullKey);
      if (read !== undefined) read.saved = payload;
      if (backend.waitUntilIdle !== undefined) yield* backend.waitUntilIdle;
      if (memory.get(fullKey) !== payload) return;
      yield* Effect.tryPromise({
        try: () =>
          clearOrder.write(environmentId, queryCachePath(environmentId, key), generation, () =>
            backend.writeFile(
              queryCachePath(environmentId, key),
              encodeStoredQueryEntry({ key, payload }),
            ),
          ),
        catch: () => undefined,
      }).pipe(Effect.ignore);
    }),
  };

  return { store, clearEnvironment };
}
