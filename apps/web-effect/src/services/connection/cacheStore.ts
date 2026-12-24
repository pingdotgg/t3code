import {
  ORCHESTRATION_CACHE_SCHEMA_VERSION,
  Persistence,
  decodeOrDiscardOrchestrationCache,
  decodeStoredShellRows,
  decodeStoredThreadSnapshot,
  makeServerConfigReuse,
  makeStoredShellSnapshotEncoder,
  makeStoredThreadSnapshotEncoder,
  makeThreadCacheWriteOrder,
  storedThreadIsOlderThan,
} from "@t3tools/client-runtime/platform";
import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { ServerConfig } from "@t3tools/contracts/server";
import { VcsListRefsResult } from "@t3tools/contracts/git";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

// apps/web's connection database (its connection/storage.ts), which both apps read and write: the
// saved connection catalog and each environment's offline cache, at apps/web's version and stores.
export const DATABASE_NAME = "t3code:connection-runtime";
const DATABASE_VERSION = 5;
export const CATALOG_STORE_NAME = "catalog";
const SHELL_STORE_NAME = "shell";
const THREAD_STORE_NAME = "thread";
const SERVER_CONFIG_STORE_NAME = "server-config";
const VCS_REFS_STORE_NAME = "vcs-refs";
// apps/web's per-query offline cache: rows keyed `${environmentId}:v1:${key}`, in its shape and
// bounds.
const QUERY_STORE_NAME = "query";
const QUERY_UPDATED_INDEX_NAME = "environment-updated";
const QUERY_MAX_ROWS = 256;
const QUERY_MAX_BYTES = 32 * 1024 * 1024;
const QUERY_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
const QUERY_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
const QUERY_PRUNE_BATCH_ROWS = 32;
const QUERY_PRUNE_BATCH_BYTES = 1024 * 1024;
const STORE_NAMES = [
  CATALOG_STORE_NAME,
  SHELL_STORE_NAME,
  THREAD_STORE_NAME,
  SERVER_CONFIG_STORE_NAME,
  VCS_REFS_STORE_NAME,
];

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeStoredShellSnapshot = (raw: string) =>
  decodeJson(raw).pipe(Effect.flatMap(decodeStoredShellRows));
/**
 * apps/web's gzipped saved thread. `head` repeats the start of that text, up to the projection,
 * so a save can compare sequences inside its transaction.
 */
const isPackedThread = Schema.is(
  Schema.Struct({ head: Schema.String, gzip: Schema.instanceOf(Uint8Array<ArrayBuffer>) }),
);
const StoredServerConfigJson = Schema.fromJsonString(
  Schema.Struct({
    schemaVersion: Schema.Literal(1),
    environmentId: EnvironmentId,
    config: ServerConfig,
  }),
);
const decodeStoredServerConfig = Schema.decodeUnknownEffect(StoredServerConfigJson);
const encodeStoredServerConfig = Schema.encodeEffect(StoredServerConfigJson);
const StoredVcsRefsJson = Schema.fromJsonString(
  Schema.Struct({
    schemaVersion: Schema.Literal(1),
    environmentId: EnvironmentId,
    cwd: Schema.String,
    refs: VcsListRefsResult,
  }),
);
const decodeStoredVcsRefs = Schema.decodeUnknownEffect(StoredVcsRefsJson);
const encodeStoredVcsRefs = Schema.encodeEffect(StoredVcsRefsJson);

class DatabaseError extends Schema.TaggedError<DatabaseError>()("DatabaseError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const databaseError = (cause: unknown) =>
  new DatabaseError({
    detail: cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause),
  });

const isPersistenceError = Schema.is(Persistence.ConnectionPersistenceError);

type Operation = Persistence.ConnectionPersistenceError["operation"];
const persistenceError = (operation: Operation) => (cause: unknown) =>
  isPersistenceError(cause)
    ? cause
    : new Persistence.ConnectionPersistenceError({
        operation,
        message: `Could not ${operation.replaceAll("-", " ")}: ${String(cause)}`,
      });

export const openDatabase = Effect.callback<IDBDatabase, DatabaseError>((resume) => {
  if (typeof indexedDB === "undefined") {
    resume(Effect.fail(databaseError("IndexedDB is unavailable in this browser context.")));
    return;
  }
  try {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.addEventListener("upgradeneeded", () => {
      for (const name of STORE_NAMES) {
        if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name);
      }
      if (!request.result.objectStoreNames.contains(QUERY_STORE_NAME)) {
        request.result
          .createObjectStore(QUERY_STORE_NAME)
          .createIndex(QUERY_UPDATED_INDEX_NAME, ["environmentId", "updatedAt", "bytes"]);
      }
    });
    request.addEventListener("error", () =>
      resume(Effect.fail(databaseError(request.error ?? "Unknown IndexedDB error"))),
    );
    request.addEventListener("success", () => resume(Effect.succeed(request.result)));
  } catch (cause) {
    resume(Effect.fail(databaseError(cause)));
  }
});

/** One shared connection, reopened when the browser closes it or another tab upgrades. */
const makeDatabaseHandle = Effect.gen(function* () {
  const lock = yield* Semaphore.make(1);
  let current: IDBDatabase | null = null;
  const forget = (database: IDBDatabase) => {
    if (current === database) current = null;
  };
  const get = Effect.suspend(() =>
    current !== null
      ? Effect.succeed(current)
      : lock.withPermits(1)(
          Effect.gen(function* () {
            if (current !== null) return current;
            const opened = yield* openDatabase;
            current = opened;
            opened.addEventListener("close", () => forget(opened));
            opened.addEventListener("versionchange", () => {
              forget(opened);
              opened.close();
            });
            return opened;
          }),
        ),
  );
  // Browsers can omit close events; an InvalidStateError retries once on a fresh connection.
  const withDatabase = <A>(use: (opened: IDBDatabase) => Effect.Effect<A, DatabaseError>) =>
    Effect.flatMap(get, (opened) =>
      use(opened).pipe(
        Effect.catchIf(
          (error) => error.detail.includes("InvalidStateError"),
          () => Effect.sync(() => forget(opened)).pipe(Effect.andThen(Effect.flatMap(get, use))),
        ),
      ),
    );
  const close = Effect.sync(() => {
    current?.close();
    current = null;
  });
  return { withDatabase, close };
});

export const read = (database: IDBDatabase, storeName: string, key: IDBValidKey) =>
  Effect.callback<unknown, DatabaseError>((resume) => {
    try {
      const request = database.transaction(storeName, "readonly").objectStore(storeName).get(key);
      request.addEventListener("error", () =>
        resume(Effect.fail(databaseError(request.error ?? "Unknown IndexedDB read error"))),
      );
      request.addEventListener("success", () => resume(Effect.succeed(request.result)));
    } catch (cause) {
      resume(Effect.fail(databaseError(cause)));
    }
  });

const readAllKeys = (database: IDBDatabase, storeName: string) =>
  Effect.callback<ReadonlyArray<IDBValidKey>, DatabaseError>((resume) => {
    try {
      const request = database
        .transaction(storeName, "readonly")
        .objectStore(storeName)
        .getAllKeys();
      request.addEventListener("error", () =>
        resume(Effect.fail(databaseError(request.error ?? "Unknown IndexedDB key scan error"))),
      );
      request.addEventListener("success", () => resume(Effect.succeed(request.result)));
    } catch (cause) {
      resume(Effect.fail(databaseError(cause)));
    }
  });

type WithDatabase = <A>(
  use: (database: IDBDatabase) => Effect.Effect<A, DatabaseError>,
) => Effect.Effect<A, DatabaseError>;

/** A row's text, or undefined when there is none. */
const readText = (withDatabase: WithDatabase, storeName: string, key: string) =>
  Effect.map(
    withDatabase((db) => read(db, storeName, key)),
    (raw) => (typeof raw === "string" ? raw : undefined),
  );

/** Runs `change` in one readwrite transaction; it settles when the transaction does. */
const transact = (
  database: IDBDatabase,
  storeName: string,
  change: (store: IDBObjectStore, fail: (cause: unknown) => void) => void,
) =>
  Effect.callback<void, DatabaseError>((resume) => {
    try {
      const transaction = database.transaction(storeName, "readwrite");
      // Commit failures can fire abort without error; every failed write fires abort.
      transaction.addEventListener("abort", () =>
        resume(Effect.fail(databaseError(transaction.error ?? "Unknown IndexedDB write error"))),
      );
      transaction.addEventListener("complete", () => resume(Effect.void));
      change(transaction.objectStore(storeName), (cause) =>
        resume(Effect.fail(databaseError(cause))),
      );
    } catch (cause) {
      resume(Effect.fail(databaseError(cause)));
    }
  });

export const write = (database: IDBDatabase, storeName: string, key: IDBValidKey, value: unknown) =>
  transact(database, storeName, (store) => store.put(value, key));

// The read and the write share a transaction, so another tab cannot write between them.
const replace = (
  database: IDBDatabase,
  storeName: string,
  key: IDBValidKey,
  value: unknown,
  replaces: (stored: unknown) => boolean,
) => {
  let wrote = false;
  return transact(database, storeName, (store, fail) => {
    const request = store.get(key);
    request.addEventListener("error", () => fail(request.error ?? "Unknown IndexedDB read error"));
    request.addEventListener("success", () => {
      if (!replaces(request.result)) return;
      store.put(value, key);
      wrote = true;
    });
  }).pipe(Effect.map(() => wrote));
};

const remove = (database: IDBDatabase, storeName: string, key: IDBValidKey) =>
  transact(database, storeName, (store) => store.delete(key));

const removeRange = (database: IDBDatabase, storeName: string, range: IDBKeyRange) =>
  transact(database, storeName, (store, fail) => {
    const request = store.openCursor(range);
    request.addEventListener("error", () =>
      fail(request.error ?? "Unknown IndexedDB cursor error"),
    );
    request.addEventListener("success", () => {
      const cursor = request.result;
      if (cursor === null) return;
      try {
        cursor.delete();
        cursor.continue();
      } catch (cause) {
        fail(cause);
      }
    });
  });

const threadKey = (environmentId: EnvironmentId, threadId: ThreadId) =>
  `${environmentId}:${threadId}`;
const vcsRefsKey = (environmentId: EnvironmentId, cwd: string) => `${environmentId}:${cwd}`;
const environmentRange = (environmentId: EnvironmentId) =>
  IDBKeyRange.bound(`${environmentId}:`, `${environmentId}:￿`);

// MessageChannel yields without nested-timer clamping or background throttling.
const yieldToBrowserTask = Effect.callback<void>((resume) => {
  const { port1, port2 } = new MessageChannel();
  port1.addEventListener(
    "message",
    () => {
      port1.close();
      resume(Effect.void);
    },
    { once: true },
  );
  port1.start();
  port2.postMessage(null);
  return Effect.sync(() => port1.close());
});

const unpackThread = (gzip: Uint8Array<ArrayBuffer>) =>
  Effect.tryPromise({
    try: () =>
      new Response(new Blob([gzip]).stream().pipeThrough(new DecompressionStream("gzip"))).text(),
    catch: persistenceError("load-thread"),
  });

// In steps, because Chromium compresses a whole page in one main-thread task.
const packThread = Effect.fn("EnvironmentCacheStore.packThread")(function* (text: string) {
  const { readable, writable } = new CompressionStream("gzip");
  const writer = writable.getWriter();
  const gzip = new Response(readable).arrayBuffer();
  const bytes = new TextEncoder().encode(text);
  for (let start = 0; start < bytes.length; start += 65_536) {
    yield* Effect.promise(() => writer.write(bytes.subarray(start, start + 65_536)));
    yield* yieldToBrowserTask;
  }
  yield* Effect.promise(() => writer.close());
  return {
    head: text.slice(0, text.indexOf('"projection":')),
    gzip: new Uint8Array(yield* Effect.promise(() => gzip)),
  };
});

/** The runtime's offline cache in IndexedDB; the connection closes with the layer's scope. */
export const make = Effect.gen(function* () {
  const { withDatabase, close } = yield* makeDatabaseHandle;
  yield* Effect.addFinalizer(() => close);
  // The saved thread keys, read once, so cold cache misses stay sync.
  let knownThreadKeys: Set<string> | null = null;
  let threadKeysLoaded = false;
  const ensureThreadKeys = Effect.suspend(() => {
    if (threadKeysLoaded) return Effect.void;
    return withDatabase((db) => readAllKeys(db, THREAD_STORE_NAME)).pipe(
      Effect.tap((keys) =>
        Effect.sync(() => {
          const set = new Set<string>();
          for (const key of keys) {
            if (typeof key === "string") set.add(key);
          }
          knownThreadKeys = set;
          threadKeysLoaded = true;
        }),
      ),
      Effect.ignore,
    );
  });
  yield* Effect.forkScoped(ensureThreadKeys);
  // Remembers each row's encoding, so a save only encodes rows that changed.
  const encodeStoredShellSnapshot = makeStoredShellSnapshotEncoder({
    yieldToHost: yieldToBrowserTask,
  });
  const encodeThreadText = makeStoredThreadSnapshotEncoder({
    format: "full",
    yieldToHost: yieldToBrowserTask,
  });
  const encodeStoredThreadSnapshot = (stored: Parameters<typeof encodeThreadText>[0]) =>
    encodeThreadText(stored).pipe(
      Effect.flatMap((text) => Effect.transposeOption(Option.map(text, packThread))),
    );
  const threadWriteOrder = makeThreadCacheWriteOrder();
  const serverConfigReuse = makeServerConfigReuse();

  return Persistence.EnvironmentCacheStore.of({
    loadShell: Effect.fn("EnvironmentCacheStore.loadShell")(function (environmentId) {
      return readText(withDatabase, SHELL_STORE_NAME, environmentId).pipe(
        Effect.flatMap((raw) =>
          typeof raw !== "string"
            ? Effect.succeedNone
            : decodeOrDiscardOrchestrationCache(
                decodeStoredShellSnapshot(raw).pipe(
                  Effect.mapError(persistenceError("load-shell")),
                  Effect.map((stored) =>
                    stored.environmentId === environmentId
                      ? Option.some(
                          stored.origin === undefined
                            ? stored.snapshot
                            : { ...stored.snapshot, origin: stored.origin },
                        )
                      : Option.none(),
                  ),
                ),
                withDatabase((db) => remove(db, SHELL_STORE_NAME, environmentId)),
              ),
        ),
        Effect.mapError(persistenceError("load-shell")),
      );
    }),
    saveShell: Effect.fn("EnvironmentCacheStore.saveShell")(
      function* (environmentId, snapshot, origin) {
        const encoded = yield* encodeStoredShellSnapshot({
          schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
          environmentId,
          snapshot,
          ...(origin === undefined ? {} : { origin }),
        });
        yield* withDatabase((db) => write(db, SHELL_STORE_NAME, environmentId, encoded));
      },
      Effect.mapError(persistenceError("save-shell")),
    ),
    loadServerConfig: Effect.fn("EnvironmentCacheStore.loadServerConfig")(function (environmentId) {
      return readText(withDatabase, SERVER_CONFIG_STORE_NAME, environmentId).pipe(
        Effect.flatMap((raw) =>
          typeof raw !== "string"
            ? Effect.succeedNone
            : serverConfigReuse.load(environmentId, raw, (text) =>
                decodeStoredServerConfig(text).pipe(
                  Effect.map((stored) =>
                    stored.environmentId === environmentId
                      ? Option.some(stored.config)
                      : Option.none(),
                  ),
                ),
              ),
        ),
        Effect.mapError(persistenceError("load-server-config")),
      );
    }),
    saveServerConfig: Effect.fn("EnvironmentCacheStore.saveServerConfig")(
      function* (environmentId, config) {
        const encoded = yield* encodeStoredServerConfig({
          schemaVersion: 1,
          environmentId,
          config,
        });
        yield* withDatabase((db) => write(db, SERVER_CONFIG_STORE_NAME, environmentId, encoded));
        serverConfigReuse.forget(environmentId);
      },
      Effect.mapError(persistenceError("save-server-config")),
    ),
    loadThread: Effect.fn("EnvironmentCacheStore.loadThread")(function (environmentId, threadId) {
      const key = threadKey(environmentId, threadId);
      if (knownThreadKeys !== null && !knownThreadKeys.has(key)) return Effect.succeedNone;
      return withDatabase((db) => read(db, THREAD_STORE_NAME, key)).pipe(
        Effect.flatMap((raw) =>
          typeof raw !== "string" && !isPackedThread(raw)
            ? Effect.succeedNone
            : decodeOrDiscardOrchestrationCache(
                (typeof raw === "string" ? Effect.succeed(raw) : unpackThread(raw.gzip)).pipe(
                  Effect.flatMap(decodeStoredThreadSnapshot),
                  Effect.mapError(persistenceError("load-thread")),
                  Effect.map((stored) =>
                    stored.environmentId === environmentId && stored.threadId === threadId
                      ? Option.some(stored.snapshot)
                      : Option.none(),
                  ),
                ),
                withDatabase((db) => remove(db, THREAD_STORE_NAME, key)).pipe(
                  Effect.tap(() => Effect.sync(() => knownThreadKeys?.delete(key))),
                ),
              ),
        ),
        Effect.mapError(persistenceError("load-thread")),
      );
    }),
    saveThread: Effect.fn("EnvironmentCacheStore.saveThread")(
      function* (environmentId, snapshot) {
        const threadId = snapshot.projection.thread.id;
        const key = threadKey(environmentId, threadId);
        yield* threadWriteOrder.save(environmentId, threadId, (isLatest) =>
          Effect.gen(function* () {
            const encoded = yield* encodeStoredThreadSnapshot({
              environmentId,
              threadId,
              snapshot,
            });
            if (!isLatest()) return;
            // An older copy of a thread now too large to keep would paint stale on reopen.
            yield* Option.match(encoded, {
              onNone: () =>
                withDatabase((db) => remove(db, THREAD_STORE_NAME, key)).pipe(
                  Effect.tap(() => Effect.sync(() => knownThreadKeys?.delete(key))),
                ),
              onSome: (payload) =>
                withDatabase((db) => write(db, THREAD_STORE_NAME, key, payload)).pipe(
                  Effect.tap(() => Effect.sync(() => knownThreadKeys?.add(key))),
                ),
            });
          }),
        );
      },
      Effect.mapError(persistenceError("save-thread")),
    ),
    saveThreadIfNewer: Effect.fn("EnvironmentCacheStore.saveThreadIfNewer")(
      function* (environmentId, snapshot, wanted) {
        if (!wanted()) return false;
        const threadId = snapshot.projection.thread.id;
        const key = threadKey(environmentId, threadId);
        const encoded = yield* encodeStoredThreadSnapshot({ environmentId, threadId, snapshot });
        if (Option.isNone(encoded)) return false;
        const wrote = yield* withDatabase((db) =>
          replace(
            db,
            THREAD_STORE_NAME,
            key,
            encoded.value,
            (stored) =>
              wanted() &&
              storedThreadIsOlderThan(
                isPackedThread(stored) ? stored.head : stored,
                snapshot.snapshotSequence,
              ),
          ),
        );
        if (wrote) knownThreadKeys?.add(key);
        return wrote;
      },
      Effect.mapError(persistenceError("save-thread")),
    ),
    removeThread: Effect.fn("EnvironmentCacheStore.removeThread")(
      function (environmentId, threadId) {
        threadWriteOrder.removeThread(environmentId, threadId);
        const key = threadKey(environmentId, threadId);
        return withDatabase((db) => remove(db, THREAD_STORE_NAME, key)).pipe(
          Effect.tap(() => Effect.sync(() => knownThreadKeys?.delete(key))),
          Effect.mapError(persistenceError("remove-thread")),
        );
      },
    ),
    loadVcsRefs: Effect.fn("EnvironmentCacheStore.loadVcsRefs")(function (environmentId, cwd) {
      return readText(withDatabase, VCS_REFS_STORE_NAME, vcsRefsKey(environmentId, cwd)).pipe(
        Effect.flatMap((raw) =>
          typeof raw !== "string"
            ? Effect.succeedNone
            : decodeStoredVcsRefs(raw).pipe(
                Effect.map((stored) =>
                  stored.environmentId === environmentId && stored.cwd === cwd
                    ? Option.some(stored.refs)
                    : Option.none(),
                ),
              ),
        ),
        Effect.mapError(persistenceError("load-vcs-refs")),
      );
    }),
    saveVcsRefs: Effect.fn("EnvironmentCacheStore.saveVcsRefs")(
      function* (environmentId, cwd, refs) {
        const encoded = yield* encodeStoredVcsRefs({ schemaVersion: 1, environmentId, cwd, refs });
        yield* withDatabase((db) =>
          write(db, VCS_REFS_STORE_NAME, vcsRefsKey(environmentId, cwd), encoded),
        );
      },
      Effect.mapError(persistenceError("save-vcs-refs")),
    ),
    removeVcsRefs: Effect.fn("EnvironmentCacheStore.removeVcsRefs")(function (environmentId, cwd) {
      return withDatabase((db) =>
        remove(db, VCS_REFS_STORE_NAME, vcsRefsKey(environmentId, cwd)),
      ).pipe(Effect.mapError(persistenceError("remove-vcs-refs")));
    }),
    clearVcsRefs: Effect.fn("EnvironmentCacheStore.clearVcsRefs")(function (environmentId) {
      return withDatabase((db) =>
        removeRange(db, VCS_REFS_STORE_NAME, environmentRange(environmentId)),
      ).pipe(Effect.mapError(persistenceError("clear-vcs-refs")));
    }),
    clear: Effect.fn("EnvironmentCacheStore.clear")(function (environmentId) {
      threadWriteOrder.clearEnvironment(environmentId);
      serverConfigReuse.forget(environmentId);
      const prefix = `${environmentId}:`;
      if (knownThreadKeys !== null) {
        for (const key of knownThreadKeys) {
          if (key.startsWith(prefix)) knownThreadKeys.delete(key);
        }
      }
      const removeRows = Effect.all(
        [
          withDatabase((db) => remove(db, SHELL_STORE_NAME, environmentId)),
          withDatabase((db) => removeRange(db, THREAD_STORE_NAME, environmentRange(environmentId))),
          withDatabase((db) => remove(db, SERVER_CONFIG_STORE_NAME, environmentId)),
          withDatabase((db) =>
            removeRange(db, VCS_REFS_STORE_NAME, environmentRange(environmentId)),
          ),
          withDatabase((db) => removeRange(db, QUERY_STORE_NAME, environmentRange(environmentId))),
        ],
        { concurrency: "unbounded", discard: true },
      );
      return removeRows.pipe(
        Effect.mapError(persistenceError("clear-environment")),
        Effect.ensuring(
          Effect.promise(() =>
            import("../../lib/projectFaviconCache.ts").then(({ projectFaviconCache }) =>
              projectFaviconCache.clearEnvironment(environmentId),
            ),
          ),
        ),
      );
    }),
  });
});

const isStoredQuery = Schema.is(
  Schema.Struct({ environmentId: Schema.String, payload: Schema.String, updatedAt: Schema.Number }),
);
const isQueryBatch = Schema.is(Schema.Struct({ rows: Schema.Number, bytes: Schema.Number }));
const queryCacheKey = (environmentId: EnvironmentId, key: string) => `${environmentId}:v1:${key}`;
const queryBatchKey = (environmentId: EnvironmentId) => `${environmentId}:batch`;

/** apps/web's saveQueryOnConnection: the row, then a prune per batch of saves. */
const saveQuery = (
  database: IDBDatabase,
  environmentId: EnvironmentId,
  key: string,
  payload: string,
  updatedAt: number,
) =>
  transact(database, QUERY_STORE_NAME, (store) => {
    const bytes = new TextEncoder().encode(payload).length;
    // An answer too large to keep must not leave its older copy to paint on the next start.
    if (bytes > QUERY_MAX_PAYLOAD_BYTES) {
      store.delete(queryCacheKey(environmentId, key));
      return;
    }
    store.put({ environmentId, payload, updatedAt, bytes }, queryCacheKey(environmentId, key));
    const batchKey = queryBatchKey(environmentId);
    const batchRequest = store.get(batchKey);
    batchRequest.addEventListener("success", () => {
      const batch: unknown = batchRequest.result;
      const rows = (isQueryBatch(batch) ? batch.rows : 0) + 1;
      const written = (isQueryBatch(batch) ? batch.bytes : 0) + bytes;
      if (
        isQueryBatch(batch) &&
        rows < QUERY_PRUNE_BATCH_ROWS &&
        written < QUERY_PRUNE_BATCH_BYTES
      ) {
        store.put({ rows, bytes: written }, batchKey);
        return;
      }
      store.put({ rows: 0, bytes: 0 }, batchKey);
      const request = store
        .index(QUERY_UPDATED_INDEX_NAME)
        .openKeyCursor(IDBKeyRange.bound([environmentId], [environmentId, []]), "prev");
      let kept = 0;
      let totalBytes = 0;
      request.addEventListener("success", () => {
        const cursor = request.result;
        if (cursor === null) return;
        const [, rowUpdatedAt, rowBytes] = cursor.key as [string, number, number];
        kept += 1;
        totalBytes += rowBytes;
        if (
          kept > QUERY_MAX_ROWS - QUERY_PRUNE_BATCH_ROWS ||
          totalBytes > QUERY_MAX_BYTES - QUERY_PRUNE_BATCH_BYTES ||
          rowUpdatedAt < updatedAt - QUERY_MAX_AGE_MS
        ) {
          store.delete(cursor.primaryKey);
        }
        cursor.continue();
      });
    });
  });

/**
 * client-runtime's EnvironmentQueryStore over apps/web's per-query cache, which a machine that is
 * not connected answers from.
 */
export const makeQueryStore = Effect.gen(function* () {
  const { withDatabase, close } = yield* makeDatabaseHandle;
  yield* Effect.addFinalizer(() => close);
  const fresh = (stored: unknown, environmentId: EnvironmentId, now: number) =>
    isStoredQuery(stored) &&
    stored.environmentId === environmentId &&
    stored.updatedAt >= now - QUERY_MAX_AGE_MS
      ? Option.some(stored)
      : Option.none();
  const save = (environmentId: EnvironmentId, key: string, payload: string, updatedAt: number) =>
    withDatabase((db) => saveQuery(db, environmentId, key, payload, updatedAt)).pipe(
      Effect.catch(() => Effect.logWarning("Offline query database save failed")),
    );
  return {
    load: Effect.fn("EnvironmentQueryStore.load")(
      function* (environmentId: EnvironmentId, key: string) {
        const now = yield* Clock.currentTimeMillis;
        const cacheKey = queryCacheKey(environmentId, key);
        const own = fresh(
          yield* withDatabase((db) => read(db, QUERY_STORE_NAME, cacheKey)),
          environmentId,
          now,
        );
        return Option.map(own, (entry) => entry.payload);
      },
      Effect.catch(() => Effect.succeedNone),
    ),
    save: (environmentId: EnvironmentId, key: string, payload: string) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => save(environmentId, key, payload, now)),
  };
});
