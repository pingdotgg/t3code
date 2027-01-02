import {
  QUERY_MAX_AGE_MS,
  QUERY_MAX_BYTES,
  QUERY_MAX_PAYLOAD_BYTES,
  QUERY_MAX_ROWS,
} from "@t3tools/client-runtime/state/query-persistence";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const MAX_MEMORY_QUERY_ENTRIES = 400;
/** An unchanged answer is written again after this long, so that its age on disk stays right. */
const REWRITE_AFTER_MS = 24 * 60 * 60_000;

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

const queriesPath = (environmentId: EnvironmentId) =>
  `${encodeURIComponent(environmentId)}/queries`;
const indexPath = (environmentId: EnvironmentId) => `${queriesPath(environmentId)}/index.json`;
const queryFilePath = (environmentId: EnvironmentId, name: string) =>
  `${queriesPath(environmentId)}/${name}.json`;
export const queryCachePath = (environmentId: EnvironmentId, key: string) =>
  queryFilePath(environmentId, hashQueryKey(key));

const StoredQueryEntry = Schema.Struct({
  key: Schema.String,
  payload: Schema.String,
  /** Missing in files of app versions before the index. */
  savedAt: Schema.optional(Schema.Number),
});
const decodeStoredQueryEntry = Schema.decodeUnknownOption(Schema.fromJsonString(StoredQueryEntry));
const encodeStoredQueryEntry = Schema.encodeSync(Schema.fromJsonString(StoredQueryEntry));

/** The stored files by name, oldest first, since the platform cannot list a folder. */
type QueryFiles = Map<string, { readonly bytes: number; readonly savedAt: number }>;
const StoredQueryFiles = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({ name: Schema.String, bytes: Schema.Number, savedAt: Schema.Number }),
  ),
);
const decodeStoredQueryFiles = Schema.decodeUnknownOption(StoredQueryFiles);
const encodeStoredQueryFiles = Schema.encodeSync(StoredQueryFiles);

interface MemoryEntry {
  readonly payload: string;
  /** When the file with this payload was written; unset while there is none. */
  savedAt?: number | undefined;
}

export interface QueryStoreBackend {
  readonly readFile: (path: string) => Promise<string | undefined>;
  readonly writeFile: (path: string, contents: string) => Promise<void>;
  readonly removeFiles: (path: string) => Promise<void>;
  readonly waitUntilIdle?: Effect.Effect<void>;
  readonly maxEntries?: number;
}

/**
 * Memory + disk backing for client-runtime's `EnvironmentQueryStore` (PR lists, details, diffs,
 * stats, activity). Memory hits serve tab switches and back-navigation immediately while disk
 * files survive cold restarts, within the limits web and apps/mobile keep per environment.
 */
export function createEnvironmentQueryStore(backend: QueryStoreBackend) {
  const maxEntries = backend.maxEntries ?? MAX_MEMORY_QUERY_ENTRIES;
  const memory = new Map<string, MemoryEntry>();
  let memoryCharacters = 0;
  const generations = new Map<EnvironmentId, number>();
  const files = new Map<EnvironmentId, QueryFiles>();
  const unsavedIndexes = new Set<EnvironmentId>();
  let queue = Promise.resolve();
  let queued = 0;

  const cacheKey = (environmentId: EnvironmentId, key: string) => `${environmentId}\0${key}`;
  const forget = (fullKey: string) => {
    memoryCharacters -= memory.get(fullKey)?.payload.length ?? 0;
    memory.delete(fullKey);
  };
  const remember = (fullKey: string, entry: MemoryEntry) => {
    forget(fullKey);
    memory.set(fullKey, entry);
    memoryCharacters += entry.payload.length;
    for (const oldest of memory.keys()) {
      if (oldest === fullKey) break;
      if (memory.size <= maxEntries && memoryCharacters <= QUERY_MAX_BYTES) break;
      forget(oldest);
    }
  };

  const loadFiles = async (environmentId: EnvironmentId): Promise<QueryFiles> => {
    const known = files.get(environmentId);
    if (known !== undefined) return known;
    const raw = await backend.readFile(indexPath(environmentId));
    const stored = raw === undefined ? Option.none() : decodeStoredQueryFiles(raw);
    if (Option.isSome(stored)) {
      return new Map(stored.value.map(({ name, ...file }) => [name, file]));
    }
    // Without an index the files here can be neither counted nor dated, so they make way once.
    await backend.removeFiles(queriesPath(environmentId));
    return new Map();
  };

  const write = async (
    environmentId: EnvironmentId,
    key: string,
    entry: MemoryEntry,
    now: number,
    isCurrent: () => boolean,
  ) => {
    if (!isCurrent()) return;
    const stored = await loadFiles(environmentId);
    if (!isCurrent()) return;
    files.set(environmentId, stored);
    unsavedIndexes.add(environmentId);
    const name = hashQueryKey(key);
    const bytes = new TextEncoder().encode(entry.payload).length;
    // An answer too large to keep must not leave its older copy to paint on the next start.
    if (bytes > QUERY_MAX_PAYLOAD_BYTES) {
      await backend.removeFiles(queryFilePath(environmentId, name));
      stored.delete(name);
      return;
    }
    await backend.writeFile(
      queryFilePath(environmentId, name),
      encodeStoredQueryEntry({ key, payload: entry.payload, savedAt: now }),
    );
    entry.savedAt = now;
    stored.delete(name);
    stored.set(name, { bytes, savedAt: now });
    let total = 0;
    for (const file of stored.values()) total += file.bytes;
    for (const [oldest, file] of stored) {
      if (
        stored.size <= QUERY_MAX_ROWS &&
        total <= QUERY_MAX_BYTES &&
        file.savedAt >= now - QUERY_MAX_AGE_MS
      )
        break;
      await backend.removeFiles(queryFilePath(environmentId, oldest));
      stored.delete(oldest);
      total -= file.bytes;
    }
  };

  // One pull request list saves an answer per row, so the index is written once after the last.
  const saveIndexes = async () => {
    for (const environmentId of unsavedIndexes) {
      unsavedIndexes.delete(environmentId);
      const stored = files.get(environmentId);
      if (stored === undefined) continue;
      await backend.writeFile(
        indexPath(environmentId),
        encodeStoredQueryFiles([...stored].map(([name, file]) => ({ name, ...file }))),
      );
    }
  };

  const enqueue = (task: () => Promise<void>) => {
    queued += 1;
    const run = queue.then(task).finally(() => {
      queued -= 1;
      return queued === 0 ? saveIndexes() : undefined;
    });
    queue = run.catch(() => undefined);
    return run;
  };

  const clearEnvironment = (environmentId: EnvironmentId) => {
    generations.set(environmentId, (generations.get(environmentId) ?? 0) + 1);
    files.delete(environmentId);
    unsavedIndexes.delete(environmentId);
    const prefix = `${environmentId}\0`;
    for (const key of memory.keys()) {
      if (key.startsWith(prefix)) forget(key);
    }
  };

  const store = {
    load: Effect.fn("NitroQueryCache.load")(function* (environmentId: EnvironmentId, key: string) {
      const fullKey = cacheKey(environmentId, key);
      const cached = memory.get(fullKey);
      if (cached !== undefined) {
        remember(fullKey, cached);
        return Option.some(cached.payload);
      }
      const generation = generations.get(environmentId) ?? 0;
      const raw = yield* Effect.tryPromise({
        try: () => backend.readFile(queryCachePath(environmentId, key)),
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => undefined));
      if (raw === undefined) return Option.none<string>();
      const decoded = decodeStoredQueryEntry(raw);
      if (Option.isNone(decoded) || decoded.value.key !== key) return Option.none<string>();
      const { payload, savedAt } = decoded.value;
      const now = yield* Clock.currentTimeMillis;
      if (savedAt !== undefined && savedAt < now - QUERY_MAX_AGE_MS) return Option.none<string>();
      if ((generations.get(environmentId) ?? 0) === generation) {
        remember(fullKey, { payload, savedAt });
      }
      return Option.some(payload);
    }),
    save: Effect.fn("NitroQueryCache.save")(function* (
      environmentId: EnvironmentId,
      key: string,
      payload: string,
    ) {
      const fullKey = cacheKey(environmentId, key);
      const generation = generations.get(environmentId) ?? 0;
      const now = yield* Clock.currentTimeMillis;
      const known = memory.get(fullKey);
      if (
        known?.payload === payload &&
        known.savedAt !== undefined &&
        known.savedAt > now - REWRITE_AFTER_MS &&
        files.get(environmentId)?.has(hashQueryKey(key)) !== false
      ) {
        remember(fullKey, known);
        return;
      }
      const entry: MemoryEntry = { payload };
      remember(fullKey, entry);
      if (backend.waitUntilIdle !== undefined) yield* backend.waitUntilIdle;
      const isCurrent = () =>
        (generations.get(environmentId) ?? 0) === generation && memory.get(fullKey) === entry;
      yield* Effect.tryPromise({
        try: () => enqueue(() => write(environmentId, key, entry, now, isCurrent)),
        catch: () => undefined,
      }).pipe(Effect.ignore);
    }),
  };

  return { store, clearEnvironment };
}
