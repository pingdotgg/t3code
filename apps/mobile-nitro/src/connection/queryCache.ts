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
}

/**
 * Memory + disk backing for client-runtime's `EnvironmentQueryStore` (PR lists, details, diffs,
 * stats, activity). Memory hits serve tab switches and back-navigation immediately while disk
 * files survive cold restarts.
 */
export function createEnvironmentQueryStore(backend: QueryStoreBackend) {
  const maxEntries = backend.maxEntries ?? MAX_MEMORY_QUERY_ENTRIES;
  const memory = new Map<string, string>();
  const generations = new Map<EnvironmentId, number>();

  const cacheKey = (environmentId: EnvironmentId, key: string) => `${environmentId}\0${key}`;
  const remember = (fullKey: string, payload: string) => {
    memory.delete(fullKey);
    memory.set(fullKey, payload);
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
      const cached = memory.get(fullKey);
      if (cached !== undefined) {
        remember(fullKey, cached);
        return Option.some(cached);
      }
      const generation = generations.get(environmentId) ?? 0;
      const raw = yield* Effect.tryPromise({
        try: () => backend.readFile(queryCachePath(environmentId, key)),
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => undefined));
      if (raw === undefined) return Option.none<string>();
      const decoded = decodeStoredQueryEntry(raw);
      if (Option.isNone(decoded) || decoded.value.key !== key) return Option.none<string>();
      if ((generations.get(environmentId) ?? 0) !== generation) return Option.none<string>();
      remember(fullKey, decoded.value.payload);
      return Option.some(decoded.value.payload);
    }),
    save: Effect.fn("NitroQueryCache.save")(function* (
      environmentId: EnvironmentId,
      key: string,
      payload: string,
    ) {
      const fullKey = cacheKey(environmentId, key);
      const generation = generations.get(environmentId) ?? 0;
      remember(fullKey, payload);
      if (backend.waitUntilIdle !== undefined) yield* backend.waitUntilIdle;
      if ((generations.get(environmentId) ?? 0) !== generation || memory.get(fullKey) !== payload) {
        return;
      }
      yield* Effect.tryPromise({
        try: () =>
          backend.writeFile(
            queryCachePath(environmentId, key),
            encodeStoredQueryEntry({ key, payload }),
          ),
        catch: () => undefined,
      }).pipe(Effect.ignore);
    }),
  };

  return { store, clearEnvironment };
}
