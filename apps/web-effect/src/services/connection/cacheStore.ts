import {
  ORCHESTRATION_CACHE_SCHEMA_VERSION,
  Persistence,
  StoredOrchestrationShellSnapshot,
  StoredOrchestrationThreadSnapshot,
  decodeOrDiscardOrchestrationCache,
  makeStoredShellSnapshotEncoder,
  makeStoredThreadSnapshotEncoder,
  makeThreadCacheWriteOrder,
} from "@t3tools/client-runtime/platform";
import { EnvironmentId, ServerConfig, type ThreadId, VcsListRefsResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

// apps/web's connection/storage.ts cache stores, so a reload paints each environment's last
// shell, threads, server config and refs before the network answers. Its own database: the
// two apps must not share one, as with the catalog key.
const DATABASE_NAME = "t3code:web-effect:connection-cache";
const DATABASE_VERSION = 1;
const SHELL_STORE_NAME = "shell";
const THREAD_STORE_NAME = "thread";
const SERVER_CONFIG_STORE_NAME = "server-config";
const VCS_REFS_STORE_NAME = "vcs-refs";
const STORE_NAMES = [
  SHELL_STORE_NAME,
  THREAD_STORE_NAME,
  SERVER_CONFIG_STORE_NAME,
  VCS_REFS_STORE_NAME,
];

const decodeStoredShellSnapshot = Schema.decodeUnknownEffect(
  Schema.fromJsonString(StoredOrchestrationShellSnapshot),
);
const decodeStoredThreadSnapshot = Schema.decodeUnknownEffect(
  Schema.fromJsonString(StoredOrchestrationThreadSnapshot),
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

const openDatabase = Effect.callback<IDBDatabase, DatabaseError>((resume) => {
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

const read = (database: IDBDatabase, storeName: string, key: IDBValidKey) =>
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

const write = (database: IDBDatabase, storeName: string, key: IDBValidKey, value: unknown) =>
  transact(database, storeName, (store) => store.put(value, key));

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

/** The runtime's offline cache in IndexedDB; the connection closes with the layer's scope. */
export const make = Effect.gen(function* () {
  const { withDatabase, close } = yield* makeDatabaseHandle;
  yield* Effect.addFinalizer(() => close);
  // Remembers each row's encoding, so a save only encodes rows that changed.
  const encodeStoredShellSnapshot = makeStoredShellSnapshotEncoder({
    yieldToHost: yieldToBrowserTask,
  });
  const encodeStoredThreadSnapshot = makeStoredThreadSnapshotEncoder({
    format: "full",
    yieldToHost: yieldToBrowserTask,
  });
  const threadWriteOrder = makeThreadCacheWriteOrder();

  return Persistence.EnvironmentCacheStore.of({
    loadShell: Effect.fn("EnvironmentCacheStore.loadShell")(function (environmentId) {
      return withDatabase((db) => read(db, SHELL_STORE_NAME, environmentId)).pipe(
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
      return withDatabase((db) => read(db, SERVER_CONFIG_STORE_NAME, environmentId)).pipe(
        Effect.flatMap((raw) =>
          typeof raw !== "string"
            ? Effect.succeedNone
            : decodeStoredServerConfig(raw).pipe(
                Effect.map((stored) =>
                  stored.environmentId === environmentId
                    ? Option.some(stored.config)
                    : Option.none(),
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
      },
      Effect.mapError(persistenceError("save-server-config")),
    ),
    loadThread: Effect.fn("EnvironmentCacheStore.loadThread")(function (environmentId, threadId) {
      const key = threadKey(environmentId, threadId);
      return withDatabase((db) => read(db, THREAD_STORE_NAME, key)).pipe(
        Effect.flatMap((raw) =>
          typeof raw !== "string"
            ? Effect.succeedNone
            : decodeOrDiscardOrchestrationCache(
                decodeStoredThreadSnapshot(raw).pipe(
                  Effect.mapError(persistenceError("load-thread")),
                  Effect.map((stored) =>
                    stored.environmentId === environmentId && stored.threadId === threadId
                      ? Option.some(stored.snapshot)
                      : Option.none(),
                  ),
                ),
                withDatabase((db) => remove(db, THREAD_STORE_NAME, key)),
              ),
        ),
        Effect.mapError(persistenceError("load-thread")),
      );
    }),
    saveThread: Effect.fn("EnvironmentCacheStore.saveThread")(
      function* (environmentId, snapshot) {
        const threadId = snapshot.projection.thread.id;
        const key = threadKey(environmentId, threadId);
        const isLatest = threadWriteOrder.beginSave(environmentId, threadId);
        const encoded = yield* encodeStoredThreadSnapshot({ environmentId, threadId, snapshot });
        if (!isLatest()) return;
        // An older copy of a thread now too large to keep would paint stale on reopen.
        yield* Option.match(encoded, {
          onNone: () => withDatabase((db) => remove(db, THREAD_STORE_NAME, key)),
          onSome: (payload) => withDatabase((db) => write(db, THREAD_STORE_NAME, key, payload)),
        });
      },
      Effect.mapError(persistenceError("save-thread")),
    ),
    removeThread: Effect.fn("EnvironmentCacheStore.removeThread")(
      function (environmentId, threadId) {
        threadWriteOrder.removeThread(environmentId, threadId);
        return withDatabase((db) =>
          remove(db, THREAD_STORE_NAME, threadKey(environmentId, threadId)),
        ).pipe(Effect.mapError(persistenceError("remove-thread")));
      },
    ),
    loadVcsRefs: Effect.fn("EnvironmentCacheStore.loadVcsRefs")(function (environmentId, cwd) {
      return withDatabase((db) =>
        read(db, VCS_REFS_STORE_NAME, vcsRefsKey(environmentId, cwd)),
      ).pipe(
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
      return Effect.all(
        [
          withDatabase((db) => remove(db, SHELL_STORE_NAME, environmentId)),
          withDatabase((db) => removeRange(db, THREAD_STORE_NAME, environmentRange(environmentId))),
          withDatabase((db) => remove(db, SERVER_CONFIG_STORE_NAME, environmentId)),
          withDatabase((db) =>
            removeRange(db, VCS_REFS_STORE_NAME, environmentRange(environmentId)),
          ),
        ],
        { concurrency: "unbounded", discard: true },
      ).pipe(Effect.mapError(persistenceError("clear-environment")));
    }),
  });
});
