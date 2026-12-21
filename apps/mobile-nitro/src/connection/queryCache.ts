import type { EnvironmentId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const MAX_MEMORY_QUERY_ENTRIES = 400;
const MAX_AGE_MS = 30 * 24 * 60 * 60_000;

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
  savedAt: Schema.Number,
});
const decodeStoredQueryEntry = Schema.decodeUnknownOption(Schema.fromJsonString(StoredQueryEntry));
const encodeStoredQueryEntry = Schema.encodeSync(Schema.fromJsonString(StoredQueryEntry));

export interface QueryStoreBackend {
  readonly readFile: (path: string) => Promise<string | undefined>;
  readonly writeFile: (path: string, contents: string) => Promise<void>;
  readonly removeFile: (path: string) => Promise<void>;
  readonly waitUntilIdle?: Effect.Effect<void>;
  readonly maxEntries?: number;
}

/**
 * Memory + disk backing for client-runtime's `EnvironmentQueryStore` (PR lists, details, diffs,
 * stats, activity). Memory hits serve tab switches and back-navigation immediately while disk
 * files survive cold restarts.
 */
export function createEnvironmentQueryStore(backend: QueryStoreBackend) {
  const maxEntries = backend.maxEntries ?? MAX_MEMORY_QUERY_ENTRIES;
  const memory = new Map<string, typeof StoredQueryEntry.Type>();
  const generations = new Map<EnvironmentId, number>();

  const cacheKey = (environmentId: EnvironmentId, key: string) => `${environmentId}\0${key}`;
  const remember = (fullKey: string, entry: typeof StoredQueryEntry.Type) => {
    memory.delete(fullKey);
    memory.set(fullKey, entry);
    if (memory.size > maxEntries) {
      const oldest = memory.keys().next().value;
      if (oldest !== undefined) memory.delete(oldest);
    }
  };

  const clearEnvironment = (environmentId: EnvironmentId) => {
    generations.set(environmentId, (generations.get(environmentId) ?? 0) + 1);
    const prefix = `${environmentId}\0`;
    for (const key of memory.keys()) {
      if (key.startsWith(prefix)) memory.delete(key);
    }
  };

  const store = {
    load: Effect.fn("NitroQueryCache.load")(function* (environmentId: EnvironmentId, key: string) {
      const fullKey = cacheKey(environmentId, key);
      const oldest = (yield* Clock.currentTimeMillis) - MAX_AGE_MS;
      const cached = memory.get(fullKey);
      if (cached !== undefined && cached.savedAt >= oldest) {
        remember(fullKey, cached);
        return Option.some(cached.payload);
      }
      memory.delete(fullKey);
      const generation = generations.get(environmentId) ?? 0;
      const path = queryCachePath(environmentId, key);
      const raw = yield* Effect.tryPromise({
        try: () => backend.readFile(path),
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => undefined));
      // An answer that was saved during the read is newer, and the file can be its own by now.
      const newer = memory.get(fullKey);
      if (newer !== undefined) return Option.some(newer.payload);
      if (raw === undefined) return Option.none<string>();
      const decoded = decodeStoredQueryEntry(raw);
      if (Option.isNone(decoded) || decoded.value.key !== key) return Option.none<string>();
      if (decoded.value.savedAt < oldest) {
        yield* Effect.tryPromise({
          try: () => backend.removeFile(path),
          catch: () => undefined,
        }).pipe(Effect.ignore);
        return Option.none<string>();
      }
      if ((generations.get(environmentId) ?? 0) === generation) {
        remember(fullKey, decoded.value);
      }
      return Option.some(decoded.value.payload);
    }),
    save: Effect.fn("NitroQueryCache.save")(function* (
      environmentId: EnvironmentId,
      key: string,
      payload: string,
    ) {
      const fullKey = cacheKey(environmentId, key);
      const generation = generations.get(environmentId) ?? 0;
      const entry = { key, payload, savedAt: yield* Clock.currentTimeMillis };
      remember(fullKey, entry);
      if (backend.waitUntilIdle !== undefined) yield* backend.waitUntilIdle;
      if ((generations.get(environmentId) ?? 0) !== generation || memory.get(fullKey) !== entry) {
        return;
      }
      yield* Effect.tryPromise({
        try: () =>
          backend.writeFile(queryCachePath(environmentId, key), encodeStoredQueryEntry(entry)),
        catch: () => undefined,
      }).pipe(Effect.ignore);
    }),
  };

  return { store, clearEnvironment };
}
