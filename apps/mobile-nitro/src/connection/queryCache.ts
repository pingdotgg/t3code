import {
  QUERY_MAX_AGE_MS,
  QUERY_MAX_BYTES,
  QUERY_MAX_PAYLOAD_BYTES,
} from "@t3tools/client-runtime/state/query-persistence";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const MAX_MEMORY_QUERY_ENTRIES = 400;
const MAX_FOLDER_BYTES = QUERY_MAX_BYTES / 2;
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
const queryFilePath = (environmentId: EnvironmentId, folder: 0 | 1, key: string) =>
  `${queriesPath(environmentId)}/${folder}/${hashQueryKey(key)}.json`;

const StoredQueryEntry = Schema.Struct({
  key: Schema.String,
  payload: Schema.String,
  savedAt: Schema.Number,
});
const decodeStoredQueryEntry = Schema.decodeUnknownOption(Schema.fromJsonString(StoredQueryEntry));
const encodeStoredQueryEntry = Schema.encodeSync(Schema.fromJsonString(StoredQueryEntry));

/** The folder being filled; a new object each time the folders swap. */
interface NewerFolder {
  readonly folder: 0 | 1;
  bytes: number;
}

interface MemoryEntry {
  readonly payload: string;
  readonly savedAt: number;
  /** Where this session wrote it; unset when it did not. */
  storedIn?: NewerFolder;
}

export interface QueryStoreBackend {
  readonly readFile: (path: string) => Promise<string | undefined>;
  readonly writeFile: (path: string, contents: string) => Promise<void>;
  readonly removeFiles: (path: string) => Promise<void>;
  readonly filesSize: (path: string) => Promise<number>;
  readonly waitUntilIdle?: Effect.Effect<void>;
  readonly maxEntries?: number;
}

/**
 * Memory + disk backing for client-runtime's `EnvironmentQueryStore`; the disk serves cold starts.
 * As in `createImageStore`, two folders per environment take turns: when an answer no longer fits,
 * the older one is emptied and filled next. The file `newer` tells them apart after an app start.
 */
export function createEnvironmentQueryStore(backend: QueryStoreBackend) {
  const maxEntries = backend.maxEntries ?? MAX_MEMORY_QUERY_ENTRIES;
  const memory = new Map<string, MemoryEntry>();
  let memoryCharacters = 0;
  const generations = new Map<EnvironmentId, number>();
  /** Each answer's latest save, so an older one still waiting its turn is dropped. */
  const latestSaves = new Map<string, { readonly fits: boolean }>();
  const newer = new Map<EnvironmentId, NewerFolder>();
  let queue = Promise.resolve();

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
      if (memory.size <= maxEntries && memoryCharacters <= QUERY_MAX_BYTES) break;
      forget(oldest);
    }
  };

  const write = async (environmentId: EnvironmentId, key: string, entry: MemoryEntry) => {
    const path = queriesPath(environmentId);
    let target = newer.get(environmentId);
    if (target === undefined) {
      const marker = await backend.readFile(`${path}/newer`);
      if (marker === undefined) {
        // App versions before the folders left files here that nothing would ever remove.
        await backend.removeFiles(path);
        await backend.writeFile(`${path}/newer`, "0");
      }
      const folder = marker === "1" ? 1 : 0;
      target = { folder, bytes: await backend.filesSize(`${path}/${folder}`) };
    }
    const contents = encodeStoredQueryEntry({
      key,
      payload: entry.payload,
      savedAt: entry.savedAt,
    });
    const bytes = new TextEncoder().encode(contents).length;
    // The running total counts an answer again each time it is replaced.
    if (target.bytes + bytes > MAX_FOLDER_BYTES)
      target.bytes = await backend.filesSize(`${path}/${target.folder}`);
    if (target.bytes + bytes > MAX_FOLDER_BYTES) {
      const folder = target.folder === 0 ? 1 : 0;
      await backend.removeFiles(`${path}/${folder}`);
      await backend.writeFile(`${path}/newer`, String(folder));
      target = { folder, bytes: 0 };
    }
    newer.set(environmentId, target);
    await backend.writeFile(queryFilePath(environmentId, target.folder, key), contents);
    target.bytes += bytes;
    entry.storedIn = target;
  };

  /** Resolves once every write before it is done, so that the files can be deleted. */
  const clearEnvironment = (environmentId: EnvironmentId): Promise<void> => {
    generations.set(environmentId, (generations.get(environmentId) ?? 0) + 1);
    const prefix = `${environmentId}\0`;
    for (const key of memory.keys()) {
      if (key.startsWith(prefix)) forget(key);
    }
    queue = queue.then(() => {
      newer.delete(environmentId);
    });
    return queue;
  };

  const store = {
    load: Effect.fn("NitroQueryCache.load")(function* (environmentId: EnvironmentId, key: string) {
      const fullKey = cacheKey(environmentId, key);
      const oldestAllowed = (yield* Clock.currentTimeMillis) - QUERY_MAX_AGE_MS;
      const cached = memory.get(fullKey);
      if (cached !== undefined && cached.savedAt >= oldestAllowed) {
        remember(fullKey, cached);
        return Option.some(cached.payload);
      }
      forget(fullKey);
      const generation = generations.get(environmentId) ?? 0;
      const latestSave = latestSaves.get(fullKey);
      // Its older copy may still be on disk.
      if (latestSave?.fits === false) return Option.none<string>();
      const readFolder = (folder: 0 | 1) =>
        backend.readFile(queryFilePath(environmentId, folder, key)).catch(() => undefined);
      const found = (yield* Effect.promise(() => Promise.all([readFolder(0), readFolder(1)])))
        .flatMap((raw) => (raw === undefined ? [] : Option.toArray(decodeStoredQueryEntry(raw))))
        .filter((entry) => entry.key === key && entry.savedAt >= oldestAllowed)
        .sort((a, b) => b.savedAt - a.savedAt)[0];
      if (found === undefined) return Option.none<string>();
      const { payload, savedAt } = found;
      if (
        (generations.get(environmentId) ?? 0) === generation &&
        latestSaves.get(fullKey) === latestSave
      ) {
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
        known.storedIn !== undefined &&
        known.storedIn === newer.get(environmentId) &&
        known.savedAt > now - REWRITE_AFTER_MS
      ) {
        remember(fullKey, known);
        return;
      }
      const entry: MemoryEntry = { payload, savedAt: now };
      const fits = new TextEncoder().encode(payload).length <= QUERY_MAX_PAYLOAD_BYTES;
      const save = { fits };
      latestSaves.set(fullKey, save);
      if (fits) remember(fullKey, entry);
      else forget(fullKey);
      if (backend.waitUntilIdle !== undefined) yield* backend.waitUntilIdle;
      const run = queue.then(async () => {
        if (
          (generations.get(environmentId) ?? 0) !== generation ||
          latestSaves.get(fullKey) !== save
        )
          return;
        if (fits) return write(environmentId, key, entry);
        // An answer too large to keep must not leave its older copy to paint on the next start.
        await backend.removeFiles(queryFilePath(environmentId, 0, key));
        await backend.removeFiles(queryFilePath(environmentId, 1, key));
      });
      queue = run.catch(() => undefined);
      yield* Effect.promise(() => queue);
    }),
  };

  return { store, clearEnvironment };
}
