import {
  ConnectionCatalogDocument,
  type ConnectionCatalogDocument as ConnectionCatalogDocumentType,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
  ORCHESTRATION_CACHE_SCHEMA_VERSION,
  StoredOrchestrationShellSnapshot,
  StoredOrchestrationThreadSnapshot,
  decodeOrDiscardOrchestrationCache,
  lastConnectedRoutesFromCatalog,
  putRemoteDpopTokenInCatalog,
  registerConnectionInCatalog,
  removeCatalogValue,
  forgetRemovedConnectionsInCatalog,
  removeConnectionFromCatalog,
  setConnectionEnabledInCatalog,
  setConnectionPinnedInCatalog,
  setLastConnectedRouteInCatalog,
  setRoutesInCatalog,
  replaceCatalogValue,
  Persistence,
  ThreadTriageOutboxStore,
  makeIncrementalShellSnapshotEncoder,
  makeStoredThreadSnapshotEncoder,
  makeThreadCacheWriteOrder,
} from "@t3tools/client-runtime/platform";
import { TokenStore } from "@t3tools/client-runtime/authorization";
import { getMessages, msg } from "gt-react";
import { translatableDetail, translatableMessage } from "@t3tools/client-runtime/errors";
import {
  ConnectionTransientError,
  ConnectionBlockedError,
  CredentialStore,
  ProfileStore,
  PullRequestRoutingPermissions,
  StoredPullRequestRoutingPermission,
  pullRequestRoutingConnectionKey,
  pullRequestRoutingPermissionFor,
} from "@t3tools/client-runtime/connection";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import {
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  ServerConfig,
  ThreadId,
  VcsListRefsResult,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { projectFaviconCache } from "../assets/projectFaviconCache";
import { browserThreadTriageOutboxStore } from "./threadTriageOutboxStore";

const DATABASE_NAME = "t3code:connection-runtime";
const DATABASE_VERSION = 6;
const CATALOG_STORE_NAME = "catalog";
const SHELL_STORE_NAME = "shell";
const SHELL_ROWS_STORE_NAME = "shell-rows";
const SHELL_COLD_WRITE_BATCH_SIZE = 128;
const THREAD_STORE_NAME = "thread";
const SERVER_CONFIG_STORE_NAME = "server-config";
const VCS_REFS_STORE_NAME = "vcs-refs";
const QUERY_STORE_NAME = "query";
const QUERY_UPDATED_INDEX_NAME = "environment-updated";
const QUERY_MAX_ROWS = 256;
const QUERY_MAX_BYTES = 32 * 1024 * 1024;
const QUERY_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
const QUERY_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
// A stats answer saves one row per listed PR, so the bounds index is walked once per batch of
// saves. Each walk trims a batch below the caps, so the caps hold between walks. The batch count
// lives in the database, so tabs sharing it share one count.
const QUERY_PRUNE_BATCH_ROWS = 32;
const QUERY_PRUNE_BATCH_BYTES = 1024 * 1024;
const CATALOG_KEY = "document";
const StoredShellSnapshot = StoredOrchestrationShellSnapshot;
const StoredShellSnapshotJson = Schema.fromJsonString(StoredShellSnapshot);
const StoredThreadSnapshot = StoredOrchestrationThreadSnapshot;
const StoredThreadSnapshotJson = Schema.fromJsonString(StoredThreadSnapshot);
const StoredServerConfig = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  environmentId: EnvironmentId,
  config: ServerConfig,
});
const StoredServerConfigJson = Schema.fromJsonString(StoredServerConfig);
const StoredVcsRefs = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  environmentId: EnvironmentId,
  cwd: Schema.String,
  refs: VcsListRefsResult,
});
const StoredVcsRefsJson = Schema.fromJsonString(StoredVcsRefs);
const isStoredQuery = Schema.is(
  Schema.Struct({ environmentId: Schema.String, payload: Schema.String, updatedAt: Schema.Number }),
);
const isQueryBatch = Schema.is(Schema.Struct({ rows: Schema.Number, bytes: Schema.Number }));
const ConnectionCatalogDocumentJson = Schema.fromJsonString(ConnectionCatalogDocument);
const decodeConnectionCatalogDocument = Schema.decodeUnknownEffect(ConnectionCatalogDocumentJson);
const encodeConnectionCatalogDocument = Schema.encodeEffect(ConnectionCatalogDocumentJson);
const decodeStoredShellSnapshot = Schema.decodeUnknownEffect(StoredShellSnapshotJson);
const decodeStoredShellSnapshotObject = Schema.decodeUnknownEffect(StoredShellSnapshot);
const decodeStoredThreadSnapshot = Schema.decodeUnknownEffect(StoredThreadSnapshotJson);

interface StoredIncrementalShellManifest {
  readonly format: "incremental-v1";
  readonly writerId: string;
  readonly schemaVersion: typeof ORCHESTRATION_CACHE_SCHEMA_VERSION;
  readonly environmentId: EnvironmentId;
  readonly snapshot: {
    readonly schemaVersion: number;
    readonly snapshotSequence: number;
    readonly projects: ReadonlyArray<unknown>;
  };
  readonly threadIds: ReadonlyArray<string>;
  readonly archivedThreadIds: ReadonlyArray<string>;
  readonly origin?: unknown;
}

const isIncrementalShellManifest = Schema.is(
  Schema.Struct({
    format: Schema.Literal("incremental-v1"),
    writerId: Schema.String,
    schemaVersion: Schema.Literal(ORCHESTRATION_CACHE_SCHEMA_VERSION),
    environmentId: EnvironmentId,
    snapshot: Schema.Struct({
      schemaVersion: Schema.Number,
      snapshotSequence: Schema.Number,
      projects: Schema.Array(Schema.Unknown),
    }),
    threadIds: Schema.Array(Schema.String),
    archivedThreadIds: Schema.Array(Schema.String),
    origin: Schema.optionalKey(Schema.Unknown),
  }),
);

function shellRowKey(environmentId: EnvironmentId, bucket: "t" | "a", threadId: string): string {
  return `${environmentId}\0${bucket}\0${threadId}`;
}

function shellRowKeyRange(environmentId: EnvironmentId): IDBKeyRange {
  return IDBKeyRange.bound(`${environmentId}\0`, `${environmentId}\0\uffff`);
}

let nextWriterSequence = 0;
const decodeStoredServerConfig = Schema.decodeUnknownEffect(StoredServerConfigJson);
const encodeStoredServerConfig = Schema.encodeEffect(StoredServerConfigJson);
const decodeStoredVcsRefs = Schema.decodeUnknownEffect(StoredVcsRefsJson);
const encodeStoredVcsRefs = Schema.encodeEffect(StoredVcsRefsJson);

const CATALOG_FAILURE = {
  open: ({ cause }: { cause: string }) =>
    msg`Could not open the local connection catalog: ${{ cause }}`,
  read: ({ cause }: { cause: string }) =>
    msg`Could not read the local connection catalog: ${{ cause }}`,
  write: ({ cause }: { cause: string }) =>
    msg`Could not write the local connection catalog: ${{ cause }}`,
  remove: ({ cause }: { cause: string }) =>
    msg`Could not remove the local connection catalog: ${{ cause }}`,
  decode: ({ cause }: { cause: string }) =>
    msg`Could not decode the local connection catalog: ${{ cause }}`,
  encode: ({ cause }: { cause: string }) =>
    msg`Could not encode the local connection catalog: ${{ cause }}`,
  load: ({ cause }: { cause: string }) =>
    msg`Could not load the local connection catalog: ${{ cause }}`,
  save: ({ cause }: { cause: string }) =>
    msg`Could not save the local connection catalog: ${{ cause }}`,
  "save pull request routing permissions in": ({ cause }: { cause: string }) =>
    msg`Could not save pull request routing permissions in the local connection catalog: ${{ cause }}`,
};

function catalogError(operation: keyof typeof CATALOG_FAILURE, cause: unknown) {
  return new ConnectionTransientError({
    reason: "remote-unavailable",
    ...translatableDetail(CATALOG_FAILURE[operation]({ cause: String(cause) })),
  });
}

function catalogFailure(
  operation: keyof typeof CATALOG_FAILURE,
  cause: DOMException | null,
  fallback: string,
) {
  if (cause !== null) return Effect.fail(catalogError(operation, cause));
  return Effect.gen(function* () {
    const m = yield* Effect.promise(() => getMessages());
    return yield* catalogError(operation, m(fallback));
  });
}

const PERSISTENCE_FAILURE = {
  "list-targets": ({ cause }: { cause: string }) => msg`Could not list targets: ${{ cause }}`,
  "list-disabled-targets": ({ cause }: { cause: string }) =>
    msg`Could not list disabled targets: ${{ cause }}`,
  "list-pinned-targets": ({ cause }: { cause: string }) =>
    msg`Could not list pinned targets: ${{ cause }}`,
  "register-connection": ({ cause }: { cause: string }) =>
    msg`Could not register connection: ${{ cause }}`,
  "set-connection-routes": ({ cause }: { cause: string }) =>
    msg`Could not set connection routes: ${{ cause }}`,
  "remove-connection": ({ cause }: { cause: string }) =>
    msg`Could not remove connection: ${{ cause }}`,
  "set-connection-enabled": ({ cause }: { cause: string }) =>
    msg`Could not set connection enabled: ${{ cause }}`,
  "set-connection-pinned": ({ cause }: { cause: string }) =>
    msg`Could not set connection pinned: ${{ cause }}`,
  "load-shell": ({ cause }: { cause: string }) => msg`Could not load shell: ${{ cause }}`,
  "save-shell": ({ cause }: { cause: string }) => msg`Could not save shell: ${{ cause }}`,
  "load-thread": ({ cause }: { cause: string }) => msg`Could not load thread: ${{ cause }}`,
  "save-thread": ({ cause }: { cause: string }) => msg`Could not save thread: ${{ cause }}`,
  "remove-thread": ({ cause }: { cause: string }) => msg`Could not remove thread: ${{ cause }}`,
  "load-server-config": ({ cause }: { cause: string }) =>
    msg`Could not load server config: ${{ cause }}`,
  "save-server-config": ({ cause }: { cause: string }) =>
    msg`Could not save server config: ${{ cause }}`,
  "load-vcs-refs": ({ cause }: { cause: string }) => msg`Could not load vcs refs: ${{ cause }}`,
  "save-vcs-refs": ({ cause }: { cause: string }) => msg`Could not save vcs refs: ${{ cause }}`,
  "remove-vcs-refs": ({ cause }: { cause: string }) => msg`Could not remove vcs refs: ${{ cause }}`,
  "clear-vcs-refs": ({ cause }: { cause: string }) => msg`Could not clear vcs refs: ${{ cause }}`,
  "clear-environment": ({ cause }: { cause: string }) =>
    msg`Could not clear environment: ${{ cause }}`,
};

function persistenceError(operation: keyof typeof PERSISTENCE_FAILURE, cause: unknown) {
  return new Persistence.ConnectionPersistenceError({
    operation,
    ...translatableMessage(PERSISTENCE_FAILURE[operation]({ cause: String(cause) })),
  });
}

const openDatabase = Effect.fn("web.connectionStorage.openDatabase")(function* () {
  return yield* Effect.callback<IDBDatabase, ConnectionTransientError>((resume) => {
    if (typeof indexedDB === "undefined") {
      resume(
        catalogFailure("open", null, msg("IndexedDB is unavailable in this browser context.")),
      );
      return;
    }
    try {
      const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
      request.addEventListener("upgradeneeded", () => {
        if (!request.result.objectStoreNames.contains(CATALOG_STORE_NAME)) {
          request.result.createObjectStore(CATALOG_STORE_NAME);
        }
        if (!request.result.objectStoreNames.contains(SHELL_STORE_NAME)) {
          request.result.createObjectStore(SHELL_STORE_NAME);
        }
        if (!request.result.objectStoreNames.contains(SHELL_ROWS_STORE_NAME)) {
          request.result.createObjectStore(SHELL_ROWS_STORE_NAME);
        }
        if (!request.result.objectStoreNames.contains(THREAD_STORE_NAME)) {
          request.result.createObjectStore(THREAD_STORE_NAME);
        }
        if (!request.result.objectStoreNames.contains(SERVER_CONFIG_STORE_NAME)) {
          request.result.createObjectStore(SERVER_CONFIG_STORE_NAME);
        }
        if (!request.result.objectStoreNames.contains(VCS_REFS_STORE_NAME)) {
          request.result.createObjectStore(VCS_REFS_STORE_NAME);
        }
        if (!request.result.objectStoreNames.contains(QUERY_STORE_NAME)) {
          request.result
            .createObjectStore(QUERY_STORE_NAME)
            .createIndex(QUERY_UPDATED_INDEX_NAME, ["environmentId", "updatedAt", "bytes"]);
        }
      });
      request.addEventListener("error", () => {
        resume(catalogFailure("open", request.error, msg("Unknown IndexedDB error")));
      });
      request.addEventListener("success", () => {
        resume(Effect.succeed(request.result));
      });
    } catch (cause) {
      resume(Effect.fail(catalogError("open", cause)));
    }
  });
});

interface DatabaseHandle {
  readonly get: Effect.Effect<IDBDatabase, ConnectionTransientError>;
  readonly invalidate: (database: IDBDatabase) => Effect.Effect<void>;
}

const makeDatabaseHandle = Effect.fn("web.connectionStorage.makeDatabaseHandle")(function* () {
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
            const opened = yield* openDatabase();
            current = opened;
            opened.addEventListener("close", () => forget(opened));
            // Another tab upgrading the schema waits on this connection.
            opened.addEventListener("versionchange", () => {
              forget(opened);
              opened.close();
            });
            return opened;
          }),
        ),
  );
  const close = lock.withPermits(1)(
    Effect.sync(() => {
      current?.close();
      current = null;
    }),
  );
  const handle: DatabaseHandle = {
    get,
    invalidate: (database) => Effect.sync(() => forget(database)),
  };
  return { handle, close };
});

// Browsers can omit close events; retry InvalidStateError with a fresh connection.
function withDatabase<A>(
  database: DatabaseHandle,
  use: (opened: IDBDatabase) => Effect.Effect<A, ConnectionTransientError>,
) {
  const closedConnection = Symbol("closedConnection");
  const attempt = Effect.flatMap(database.get, (opened) =>
    use(opened).pipe(
      Effect.catchIf(
        (error) => error.detail.includes("InvalidStateError"),
        (error) =>
          database
            .invalidate(opened)
            .pipe(Effect.andThen(Effect.fail({ [closedConnection]: error } as const))),
      ),
    ),
  );
  return attempt.pipe(
    Effect.catchIf(
      (error): error is { readonly [closedConnection]: ConnectionTransientError } =>
        closedConnection in error,
      () => Effect.flatMap(database.get, use),
    ),
  );
}

function readDatabaseValueOnConnection(database: IDBDatabase, storeName: string, key: IDBValidKey) {
  return Effect.callback<unknown, ConnectionTransientError>((resume) => {
    try {
      const request = database.transaction(storeName, "readonly").objectStore(storeName).get(key);
      request.addEventListener("error", () => {
        resume(catalogFailure("read", request.error, msg("Unknown IndexedDB read error")));
      });
      request.addEventListener("success", () => {
        resume(Effect.succeed(request.result));
      });
    } catch (cause) {
      resume(Effect.fail(catalogError("read", cause)));
    }
  }).pipe(Effect.withSpan("web.connectionStorage.readDatabaseValue"));
}

function writeDatabaseValueOnConnection(
  database: IDBDatabase,
  storeName: string,
  key: IDBValidKey,
  value: unknown,
) {
  return Effect.callback<void, ConnectionTransientError>((resume) => {
    try {
      const transaction = database.transaction(storeName, "readwrite");
      // Commit failures can fire abort without error; every failed write fires abort.
      transaction.addEventListener("abort", () => {
        resume(catalogFailure("write", transaction.error, msg("Unknown IndexedDB write error")));
      });
      transaction.addEventListener("complete", () => {
        resume(Effect.void);
      });
      transaction.objectStore(storeName).put(value, key);
    } catch (cause) {
      resume(Effect.fail(catalogError("write", cause)));
    }
  }).pipe(Effect.withSpan("web.connectionStorage.writeDatabaseValue"));
}

function removeDatabaseValueOnConnection(
  database: IDBDatabase,
  storeName: string,
  key: IDBValidKey,
) {
  return Effect.callback<void, ConnectionTransientError>((resume) => {
    try {
      const transaction = database.transaction(storeName, "readwrite");
      transaction.addEventListener("abort", () => {
        resume(catalogFailure("remove", transaction.error, msg("Unknown IndexedDB remove error")));
      });
      transaction.addEventListener("complete", () => {
        resume(Effect.void);
      });
      transaction.objectStore(storeName).delete(key);
    } catch (cause) {
      resume(Effect.fail(catalogError("remove", cause)));
    }
  }).pipe(Effect.withSpan("web.connectionStorage.removeDatabaseValue"));
}

function removeDatabaseValuesInRangeOnConnection(
  database: IDBDatabase,
  storeName: string,
  range: IDBKeyRange,
) {
  return Effect.callback<void, ConnectionTransientError>((resume) => {
    try {
      const transaction = database.transaction(storeName, "readwrite");
      transaction.addEventListener("abort", () => {
        resume(catalogFailure("remove", transaction.error, msg("Unknown IndexedDB cursor error")));
      });
      transaction.addEventListener("complete", () => {
        resume(Effect.void);
      });
      const request = transaction.objectStore(storeName).openCursor(range);
      request.addEventListener("error", () => {
        resume(catalogFailure("remove", request.error, msg("Unknown IndexedDB cursor error")));
      });
      request.addEventListener("success", () => {
        const cursor = request.result;
        if (cursor === null) {
          return;
        }
        try {
          cursor.delete();
          cursor.continue();
        } catch (cause) {
          resume(Effect.fail(catalogError("remove", cause)));
        }
      });
    } catch (cause) {
      resume(Effect.fail(catalogError("remove", cause)));
    }
  }).pipe(Effect.withSpan("web.connectionStorage.removeDatabaseValuesInRange"));
}

function readDatabaseEntriesInRangeOnConnection(
  database: IDBDatabase,
  storeName: string,
  range: IDBKeyRange,
) {
  return Effect.callback<Map<string, unknown>, ConnectionTransientError>((resume) => {
    try {
      const store = database.transaction(storeName, "readonly").objectStore(storeName);
      const keysRequest = store.getAllKeys(range);
      const valuesRequest = store.getAll(range);
      let keys: IDBValidKey[] | undefined;
      let values: unknown[] | undefined;
      let failed = false;
      const fail = (cause: unknown) => {
        if (failed) return;
        failed = true;
        resume(Effect.fail(catalogError("read", cause)));
      };
      const maybeFinish = () => {
        if (failed || keys === undefined || values === undefined) return;
        const entries = new Map<string, unknown>();
        for (let index = 0; index < keys.length; index++) {
          const key = keys[index];
          if (typeof key === "string") entries.set(key, values[index]);
        }
        resume(Effect.succeed(entries));
      };
      keysRequest.addEventListener("error", () =>
        fail(keysRequest.error ?? m(msg("Unknown IndexedDB read error"))),
      );
      valuesRequest.addEventListener("error", () =>
        fail(valuesRequest.error ?? m(msg("Unknown IndexedDB read error"))),
      );
      keysRequest.addEventListener("success", () => {
        keys = keysRequest.result;
        maybeFinish();
      });
      valuesRequest.addEventListener("success", () => {
        values = valuesRequest.result;
        maybeFinish();
      });
    } catch (cause) {
      resume(Effect.fail(catalogError("read", cause)));
    }
  }).pipe(Effect.withSpan("web.connectionStorage.readDatabaseEntriesInRange"));
}

function writeShellRowBatchOnConnection(
  database: IDBDatabase,
  puts: ReadonlyArray<readonly [string, unknown]>,
) {
  return Effect.callback<void, ConnectionTransientError>((resume) => {
    try {
      const transaction = database.transaction(SHELL_ROWS_STORE_NAME, "readwrite");
      transaction.addEventListener("abort", () => {
        resume(
          Effect.fail(
            catalogError("write", transaction.error ?? m(msg("Unknown IndexedDB write error"))),
          ),
        );
      });
      transaction.addEventListener("complete", () => {
        resume(Effect.void);
      });
      const store = transaction.objectStore(SHELL_ROWS_STORE_NAME);
      for (const [key, value] of puts) store.put(value, key);
    } catch (cause) {
      resume(Effect.fail(catalogError("write", cause)));
    }
  }).pipe(Effect.withSpan("web.connectionStorage.writeShellRowBatch"));
}

function commitIncrementalShellOnConnection(
  database: IDBDatabase,
  environmentId: EnvironmentId,
  manifest: StoredIncrementalShellManifest,
  puts: ReadonlyArray<readonly [string, unknown]>,
  deletes: ReadonlyArray<string>,
) {
  return Effect.callback<void, ConnectionTransientError>((resume) => {
    try {
      const transaction = database.transaction(
        [SHELL_STORE_NAME, SHELL_ROWS_STORE_NAME],
        "readwrite",
      );
      transaction.addEventListener("abort", () => {
        resume(
          Effect.fail(
            catalogError("write", transaction.error ?? m(msg("Unknown IndexedDB write error"))),
          ),
        );
      });
      transaction.addEventListener("complete", () => {
        resume(Effect.void);
      });
      const rowsStore = transaction.objectStore(SHELL_ROWS_STORE_NAME);
      for (const [key, value] of puts) rowsStore.put(value, key);
      for (const key of deletes) rowsStore.delete(key);
      transaction.objectStore(SHELL_STORE_NAME).put(manifest, environmentId);
    } catch (cause) {
      resume(Effect.fail(catalogError("write", cause)));
    }
  }).pipe(Effect.withSpan("web.connectionStorage.commitIncrementalShell"));
}

function pruneOrphanShellRowsOnConnection(
  database: IDBDatabase,
  environmentId: EnvironmentId,
  liveKeys: ReadonlySet<string>,
) {
  return Effect.callback<void, ConnectionTransientError>((resume) => {
    try {
      const transaction = database.transaction(SHELL_ROWS_STORE_NAME, "readwrite");
      transaction.addEventListener("abort", () => {
        resume(
          Effect.fail(
            catalogError("remove", transaction.error ?? m(msg("Unknown IndexedDB cursor error"))),
          ),
        );
      });
      transaction.addEventListener("complete", () => {
        resume(Effect.void);
      });
      const request = transaction
        .objectStore(SHELL_ROWS_STORE_NAME)
        .openKeyCursor(shellRowKeyRange(environmentId));
      request.addEventListener("error", () => {
        resume(
          Effect.fail(
            catalogError("remove", request.error ?? m(msg("Unknown IndexedDB cursor error"))),
          ),
        );
      });
      request.addEventListener("success", () => {
        const cursor = request.result;
        if (cursor === null) return;
        try {
          if (typeof cursor.key === "string" && !liveKeys.has(cursor.key)) {
            transaction.objectStore(SHELL_ROWS_STORE_NAME).delete(cursor.key);
          }
          cursor.continue();
        } catch (cause) {
          resume(Effect.fail(catalogError("remove", cause)));
        }
      });
    } catch (cause) {
      resume(Effect.fail(catalogError("remove", cause)));
    }
  }).pipe(Effect.withSpan("web.connectionStorage.pruneOrphanShellRows"));
}

// Mirrors mobile's pull-request cache bounds, per environment.
function saveQueryOnConnection(
  database: IDBDatabase,
  environmentId: EnvironmentId,
  key: string,
  payload: string,
  updatedAt: number,
) {
  return Effect.callback<void, ConnectionTransientError>((resume) => {
    try {
      const bytes = new TextEncoder().encode(payload).length;
      const transaction = database.transaction(QUERY_STORE_NAME, "readwrite");
      transaction.addEventListener("abort", () => {
        resume(catalogFailure("write", transaction.error, msg("Unknown IndexedDB write error")));
      });
      transaction.addEventListener("complete", () => {
        resume(Effect.void);
      });
      const store = transaction.objectStore(QUERY_STORE_NAME);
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
    } catch (cause) {
      resume(Effect.fail(catalogError("write", cause)));
    }
  }).pipe(Effect.withSpan("web.connectionStorage.saveQuery"));
}

function readDatabaseValue(database: DatabaseHandle, storeName: string, key: IDBValidKey) {
  return withDatabase(database, (opened) => readDatabaseValueOnConnection(opened, storeName, key));
}

function writeDatabaseValue(
  database: DatabaseHandle,
  storeName: string,
  key: IDBValidKey,
  value: unknown,
) {
  return withDatabase(database, (opened) =>
    writeDatabaseValueOnConnection(opened, storeName, key, value),
  );
}

function removeDatabaseValue(database: DatabaseHandle, storeName: string, key: IDBValidKey) {
  return withDatabase(database, (opened) =>
    removeDatabaseValueOnConnection(opened, storeName, key),
  );
}

function removeDatabaseValuesInRange(
  database: DatabaseHandle,
  storeName: string,
  range: IDBKeyRange,
) {
  return withDatabase(database, (opened) =>
    removeDatabaseValuesInRangeOnConnection(opened, storeName, range),
  );
}

function threadCacheKey(environmentId: EnvironmentId, threadId: ThreadId) {
  return `${environmentId}:${threadId}`;
}

function queryCacheKey(environmentId: EnvironmentId, key: string) {
  return `${environmentId}:v1:${key}`;
}

function queryBatchKey(environmentId: EnvironmentId) {
  return `${environmentId}:batch`;
}

function vcsRefsCacheKey(environmentId: EnvironmentId, cwd: string) {
  return `${environmentId}:${cwd}`;
}

const decodeCatalog = Effect.fn("web.connectionStorage.decodeCatalog")(function* (raw: string) {
  return yield* decodeConnectionCatalogDocument(raw).pipe(
    Effect.mapError((cause) => catalogError("decode", cause)),
  );
});

const encodeCatalog = Effect.fn("web.connectionStorage.encodeCatalog")(function* (
  catalog: ConnectionCatalogDocumentType,
) {
  return yield* encodeConnectionCatalogDocument(catalog).pipe(
    Effect.mapError((cause) => catalogError("encode", cause)),
  );
});

export interface CatalogBackend {
  readonly read: Effect.Effect<string | null, ConnectionTransientError>;
  readonly write: (
    raw: string,
    sshTunnelClaim?: string,
  ) => Effect.Effect<void, ConnectionTransientError>;
  readonly quarantine?: (raw: string) => Effect.Effect<void, ConnectionTransientError>;
}

function makeCatalogBackend(database: DatabaseHandle): CatalogBackend {
  const bridge = window.desktopBridge;
  if (bridge !== undefined) {
    return {
      read: Effect.tryPromise({
        try: () => bridge.getConnectionCatalog(),
        catch: (cause) => catalogError("load", cause),
      }),
      write: (raw, sshTunnelClaim) =>
        Effect.tryPromise({
          try: () => bridge.setConnectionCatalog(raw, sshTunnelClaim),
          catch: (cause) => catalogError("save", cause),
        }).pipe(
          Effect.flatMap((stored) =>
            stored
              ? Effect.void
              : catalogFailure(
                  "save",
                  null,
                  msg("Desktop secure storage is unavailable in this system context."),
                ),
          ),
        ),
    };
  }

  return {
    read: readDatabaseValue(database, CATALOG_STORE_NAME, CATALOG_KEY).pipe(
      Effect.map((value) => (typeof value === "string" ? value : null)),
    ),
    write: (raw) => writeDatabaseValue(database, CATALOG_STORE_NAME, CATALOG_KEY, raw),
    quarantine: (raw) =>
      writeDatabaseValue(database, CATALOG_STORE_NAME, `${CATALOG_KEY}:corrupt:${Date.now()}`, raw),
  };
}

interface CatalogStore {
  readonly read: Effect.Effect<ConnectionCatalogDocumentType, ConnectionTransientError>;
  /** Reads the stored document again, past this tab's cached copy. */
  readonly readStored: Effect.Effect<ConnectionCatalogDocumentType, ConnectionTransientError>;
  readonly update: (
    transform: (catalog: ConnectionCatalogDocumentType) => ConnectionCatalogDocumentType,
    sshTunnelClaim?: string,
  ) => Effect.Effect<void, ConnectionTransientError>;
}

export const makeCatalogStore = Effect.fn("web.connectionStorage.makeCatalogStore")(function* (
  backend: CatalogBackend,
) {
  const state = yield* Ref.make<Option.Option<ConnectionCatalogDocumentType>>(Option.none());
  const lock = yield* Semaphore.make(1);

  // Other tabs and windows write this document too. `stored` skips the cached copy, so a write
  // here starts from their changes and does not undo them, such as a removal record.
  const loadUnlocked = Effect.fn("web.connectionStorage.loadCatalog")(function* (stored = false) {
    const cached = yield* Ref.get(state);
    if (!stored && Option.isSome(cached)) {
      return cached.value;
    }
    const raw = yield* backend.read;
    let catalog = EMPTY_CONNECTION_CATALOG_DOCUMENT;
    if (raw !== null && raw.trim() !== "") {
      catalog = yield* decodeCatalog(raw).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            yield* Effect.logWarning("Discarding a corrupt web connection catalog.", {
              error: error.message,
            });
            if (backend.quarantine !== undefined) {
              yield* backend.quarantine(raw).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("Could not quarantine the corrupt web connection catalog.", {
                    error: cause.message,
                  }),
                ),
              );
            }
            const encoded = yield* encodeCatalog(EMPTY_CONNECTION_CATALOG_DOCUMENT);
            yield* backend.write(encoded).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Could not persist the recovered web connection catalog.", {
                  error: cause.message,
                }),
              ),
            );
            return EMPTY_CONNECTION_CATALOG_DOCUMENT;
          }),
        ),
      );
    }
    yield* Ref.set(state, Option.some(catalog));
    return catalog;
  });

  const read = lock.withPermits(1)(loadUnlocked());
  const readStored = lock.withPermits(1)(loadUnlocked(true));
  const update: CatalogStore["update"] = Effect.fn("web.connectionStorage.updateCatalog")(
    function* (transform, sshTunnelClaim) {
      yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const next = transform(yield* loadUnlocked(true));
          yield* backend.write(yield* encodeCatalog(next), sshTunnelClaim);
          yield* Ref.set(state, Option.some(next));
        }),
      );
    },
  );

  return { read, readStored, update } satisfies CatalogStore;
});

// The stored names predate the rename and stay, so a tab still on an older version and an
// updated one read and revoke the same grants.
const PULL_REQUEST_ROUTING_KEY_PREFIX = "t3code:github-routing:";
const PULL_REQUEST_ROUTING_CHANGED = "t3code:github-routing-changed";
const isStoredPullRequestRoutingPermission = Schema.is(StoredPullRequestRoutingPermission);
const encodeStoredPullRequestRoutingPermission = Schema.encodeSync(
  Schema.fromJsonString(StoredPullRequestRoutingPermission),
);

/** Each grant has its own key so stale tabs and unrelated catalog saves cannot restore trust. */
export function makeBrowserPullRequestRoutingPermissions(
  browser: Pick<Window, "localStorage"> & EventTarget = window,
) {
  const read = (key: string): StoredPullRequestRoutingPermission | null => {
    try {
      const raw = browser.localStorage.getItem(key);
      const value: unknown = raw === null ? null : JSON.parse(raw);
      return isStoredPullRequestRoutingPermission(value) &&
        key === `${PULL_REQUEST_ROUTING_KEY_PREFIX}${value.environmentId}`
        ? value
        : null;
    } catch {
      return null;
    }
  };
  const readAll = (): ReadonlyArray<StoredPullRequestRoutingPermission> => {
    try {
      const values: StoredPullRequestRoutingPermission[] = [];
      const storage = browser.localStorage;
      for (let index = 0; index < storage.length; index++) {
        const key = storage.key(index);
        if (key?.startsWith(PULL_REQUEST_ROUTING_KEY_PREFIX)) {
          const value = read(key);
          if (value !== null) values.push(value);
        }
      }
      return values;
    } catch {
      return [];
    }
  };
  const write = (environmentId: EnvironmentId, value: StoredPullRequestRoutingPermission | null) =>
    Effect.try({
      try: () => {
        const key = `${PULL_REQUEST_ROUTING_KEY_PREFIX}${environmentId}`;
        if (value === null) browser.localStorage.removeItem(key);
        else browser.localStorage.setItem(key, encodeStoredPullRequestRoutingPermission(value));
        browser.dispatchEvent(new Event(PULL_REQUEST_ROUTING_CHANGED));
      },
      catch: (cause) => catalogError("save pull request routing permissions in", cause),
    });
  return PullRequestRoutingPermissions.of({
    get: Effect.fn("PullRequestRoutingPermissions.get")(function (entry) {
      return Effect.sync(() => {
        const value = read(`${PULL_REQUEST_ROUTING_KEY_PREFIX}${entry.target.environmentId}`);
        return pullRequestRoutingPermissionFor(entry, value === null ? [] : [value]);
      });
    }),
    changes: Stream.callback<ReadonlyArray<StoredPullRequestRoutingPermission>>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const listener = (event: Event) => {
            if (event.type === "storage") {
              const key = (event as StorageEvent).key;
              if (key !== null && !key?.startsWith(PULL_REQUEST_ROUTING_KEY_PREFIX)) return;
            }
            Queue.offerUnsafe(queue, readAll());
          };
          browser.addEventListener("storage", listener);
          browser.addEventListener(PULL_REQUEST_ROUTING_CHANGED, listener);
          Queue.offerUnsafe(queue, readAll());
          return listener;
        }),
        (listener) =>
          Effect.sync(() => {
            browser.removeEventListener("storage", listener);
            browser.removeEventListener(PULL_REQUEST_ROUTING_CHANGED, listener);
          }),
      ).pipe(Effect.asVoid),
    ),
    set: Effect.fn("PullRequestRoutingPermissions.set")(function* (entry, permission) {
      const connectionKey = pullRequestRoutingConnectionKey(entry);
      if (connectionKey === null)
        return yield* new ConnectionBlockedError({
          reason: "configuration",
          ...translatableDetail(msg("This environment does not have a saved connection endpoint.")),
        });
      return yield* write(
        entry.target.environmentId,
        permission === "off"
          ? null
          : {
              environmentId: entry.target.environmentId,
              connectionKey,
              permission,
            },
      );
    }),
    forget: Effect.fn("PullRequestRoutingPermissions.forget")(function (environmentId) {
      return write(environmentId, null);
    }),
  });
}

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
  // A closed port delivers nothing, so interruption needs no listener bookkeeping.
  return Effect.sync(() => port1.close());
});

export const layer = Layer.effectContext(
  Effect.gen(function* () {
    const { handle: database } = yield* Effect.acquireRelease(
      makeDatabaseHandle(),
      (owned) => owned.close,
    );
    const catalog = yield* makeCatalogStore(makeCatalogBackend(database));
    const pullRequestRoutingPermissions = makeBrowserPullRequestRoutingPermissions();
    // Persists only changed thread rows to IndexedDB instead of re-stringifying the entire shell.
    const incrementalShellEncoder = makeIncrementalShellSnapshotEncoder({
      yieldToHost: yieldToBrowserTask,
    });
    const shellWriterId = `${yield* Clock.currentTimeMillis}-${++nextWriterSequence}`;
    const persistedShellByEnv = new Map<
      EnvironmentId,
      {
        writerId: string;
        threads: Map<ThreadId, OrchestrationV2ThreadShell>;
        archivedThreads: Map<ThreadId, OrchestrationV2ThreadShell>;
      }
    >();
    const encodeStoredThreadSnapshot = makeStoredThreadSnapshotEncoder({
      format: "full",
      yieldToHost: yieldToBrowserTask,
    });
    const threadWriteOrder = makeThreadCacheWriteOrder();

    const targetStore = Persistence.ConnectionTargetStore.of({
      list: catalog.read.pipe(
        Effect.map((document) => document.targets),
        Effect.mapError((cause) => persistenceError("list-targets", cause)),
      ),
      listDisabled: catalog.read.pipe(
        Effect.map((document) => document.disabledEnvironmentIds),
        Effect.mapError((cause) => persistenceError("list-disabled-targets", cause)),
      ),
      listRemoved: catalog.readStored.pipe(
        Effect.map((document) => document.removedEnvironmentIds ?? []),
        Effect.mapError((cause) => persistenceError("list-targets", cause)),
      ),
      listPinned: catalog.read.pipe(
        Effect.map((document) => document.pinnedEnvironmentIds),
        Effect.mapError((cause) => persistenceError("list-pinned-targets", cause)),
      ),
      listLastConnectedRoutes: catalog.read.pipe(
        Effect.map(lastConnectedRoutesFromCatalog),
        Effect.mapError((cause) => persistenceError("list-targets", cause)),
      ),
    });
    const registrationStore = Persistence.ConnectionRegistrationStore.of({
      register: Effect.fn("Persistence.ConnectionRegistrationStore.register")(
        function (registration, routes, sshTunnelClaim) {
          return catalog
            .update(
              (document) => registerConnectionInCatalog(document, registration, routes),
              sshTunnelClaim,
            )
            .pipe(Effect.mapError((cause) => persistenceError("register-connection", cause)));
        },
      ),
      setRoutes: Effect.fn("Persistence.ConnectionRegistrationStore.setRoutes")(
        function (environmentId, routes) {
          return catalog
            .update((document) => setRoutesInCatalog(document, environmentId, routes))
            .pipe(Effect.mapError((cause) => persistenceError("set-connection-routes", cause)));
        },
      ),
      remove: Effect.fn("Persistence.ConnectionRegistrationStore.remove")(
        function (environmentId, options) {
          return catalog
            .update((document) => removeConnectionFromCatalog(document, environmentId, options))
            .pipe(Effect.mapError((cause) => persistenceError("remove-connection", cause)));
        },
      ),
      setEnabled: Effect.fn("Persistence.ConnectionRegistrationStore.setEnabled")(
        function (environmentId, enabled) {
          return catalog
            .update((document) => setConnectionEnabledInCatalog(document, environmentId, enabled))
            .pipe(Effect.mapError((cause) => persistenceError("set-connection-enabled", cause)));
        },
      ),
      forgetRemoved: catalog
        .update(forgetRemovedConnectionsInCatalog)
        .pipe(Effect.mapError((cause) => persistenceError("remove-connection", cause))),
      setPinned: Effect.fn("Persistence.ConnectionRegistrationStore.setPinned")(
        function (environmentId, pinned) {
          return catalog
            .update((document) => setConnectionPinnedInCatalog(document, environmentId, pinned))
            .pipe(Effect.mapError((cause) => persistenceError("set-connection-pinned", cause)));
        },
      ),
      setLastConnectedRoute: Effect.fn(
        "Persistence.ConnectionRegistrationStore.setLastConnectedRoute",
      )(function (environmentId, routeId) {
        return catalog
          .update((document) => setLastConnectedRouteInCatalog(document, environmentId, routeId))
          .pipe(Effect.mapError((cause) => persistenceError("set-connection-routes", cause)));
      }),
    });
    const profileStore = ProfileStore.make({
      get: (connectionId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.profiles.find((profile) => profile.connectionId === connectionId),
            ),
          ),
        ),
      put: (profile) =>
        catalog.update((document) => ({
          ...document,
          profiles: replaceCatalogValue(document.profiles, (value) => value.connectionId, profile),
        })),
      remove: (connectionId) =>
        catalog.update((document) => ({
          ...document,
          profiles: removeCatalogValue(
            document.profiles,
            (value) => value.connectionId,
            connectionId,
          ),
        })),
    });
    const credentialStore = CredentialStore.make({
      get: (connectionId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.credentials.find((entry) => entry.connectionId === connectionId)?.credential,
            ),
          ),
        ),
      put: (connectionId, credential) =>
        catalog.update((document) => ({
          ...document,
          credentials: replaceCatalogValue(document.credentials, (value) => value.connectionId, {
            connectionId,
            credential,
          }),
        })),
      remove: (connectionId) =>
        catalog.update((document) => ({
          ...document,
          credentials: removeCatalogValue(
            document.credentials,
            (value) => value.connectionId,
            connectionId,
          ),
        })),
    });
    const remoteTokenStore = TokenStore.make({
      get: (environmentId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.remoteDpopTokens.find((token) => token.environmentId === environmentId),
            ),
          ),
        ),
      put: (token) => catalog.update((document) => putRemoteDpopTokenInCatalog(document, token)),
      remove: (environmentId) =>
        catalog.update((document) => ({
          ...document,
          remoteDpopTokens: removeCatalogValue(
            document.remoteDpopTokens,
            (value) => value.environmentId,
            environmentId,
          ),
        })),
    });
    const cacheStore = Persistence.EnvironmentCacheStore.of({
      loadShell: Effect.fn("Persistence.EnvironmentCacheStore.loadShell")(function (environmentId) {
        const discardShell = Effect.all(
          [
            removeDatabaseValue(database, SHELL_STORE_NAME, environmentId),
            removeDatabaseValuesInRange(
              database,
              SHELL_ROWS_STORE_NAME,
              shellRowKeyRange(environmentId),
            ),
          ],
          { concurrency: "unbounded", discard: true },
        ).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              persistedShellByEnv.delete(environmentId);
            }),
          ),
        );
        return readDatabaseValue(database, SHELL_STORE_NAME, environmentId).pipe(
          Effect.tap(() => Effect.promise(() => projectFaviconCache.hydrate())),
          Effect.flatMap((raw) => {
            if (typeof raw === "string") {
              return decodeOrDiscardOrchestrationCache(
                decodeStoredShellSnapshot(raw).pipe(
                  Effect.mapError((cause) => persistenceError("load-shell", cause)),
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
                discardShell,
              );
            }
            if (!isIncrementalShellManifest(raw) || raw.environmentId !== environmentId) {
              return Effect.succeedNone;
            }
            return decodeOrDiscardOrchestrationCache(
              withDatabase(database, (opened) =>
                readDatabaseEntriesInRangeOnConnection(
                  opened,
                  SHELL_ROWS_STORE_NAME,
                  shellRowKeyRange(environmentId),
                ),
              ).pipe(
                Effect.flatMap((rowsByKey) => {
                  const threads: Array<unknown> = [];
                  for (const id of raw.threadIds) {
                    const key = shellRowKey(environmentId, "t", id);
                    if (!rowsByKey.has(key)) {
                      return Effect.fail(
                        persistenceError("load-shell", `Missing cached shell row ${id}`),
                      );
                    }
                    threads.push(rowsByKey.get(key));
                  }
                  const archivedThreads: Array<unknown> = [];
                  for (const id of raw.archivedThreadIds) {
                    const key = shellRowKey(environmentId, "a", id);
                    if (!rowsByKey.has(key)) {
                      return Effect.fail(
                        persistenceError("load-shell", `Missing cached archived shell row ${id}`),
                      );
                    }
                    archivedThreads.push(rowsByKey.get(key));
                  }
                  return decodeStoredShellSnapshotObject({
                    schemaVersion: raw.schemaVersion,
                    environmentId: raw.environmentId,
                    snapshot: {
                      ...raw.snapshot,
                      threads,
                      archivedThreads,
                    },
                    ...(raw.origin === undefined ? {} : { origin: raw.origin }),
                  }).pipe(Effect.mapError((cause) => persistenceError("load-shell", cause)));
                }),
                Effect.map((stored) => {
                  if (stored.environmentId !== environmentId) return Option.none();
                  persistedShellByEnv.set(environmentId, {
                    writerId: raw.writerId,
                    threads: new Map(
                      stored.snapshot.threads.map((thread) => [thread.id, thread] as const),
                    ),
                    archivedThreads: new Map(
                      stored.snapshot.archivedThreads.map((thread) => [thread.id, thread] as const),
                    ),
                  });
                  return Option.some(
                    stored.origin === undefined
                      ? stored.snapshot
                      : { ...stored.snapshot, origin: stored.origin },
                  );
                }),
              ),
              discardShell,
            );
          }),
          Effect.mapError((cause) => persistenceError("load-shell", cause)),
        );
      }),
      saveShell: Effect.fn("storage.saveShell")(
        function* (environmentId, snapshot, origin) {
          const existingRaw = yield* readDatabaseValue(database, SHELL_STORE_NAME, environmentId);
          const persisted = persistedShellByEnv.get(environmentId);
          const canSaveIncrementally =
            persisted !== undefined &&
            isIncrementalShellManifest(existingRaw) &&
            existingRaw.environmentId === environmentId &&
            existingRaw.writerId === persisted.writerId;

          const envelope = yield* incrementalShellEncoder
            .encodeEnvelope({
              schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
              environmentId,
              snapshot,
              ...(origin === undefined ? {} : { origin }),
            })
            .pipe(Effect.mapError((cause) => persistenceError("save-shell", cause)));

          const nextThreads = new Map<ThreadId, OrchestrationV2ThreadShell>();
          const changedThreads: Array<OrchestrationV2ThreadShell> = [];
          for (const thread of snapshot.threads) {
            nextThreads.set(thread.id, thread);
            if (!canSaveIncrementally || persisted.threads.get(thread.id) !== thread) {
              changedThreads.push(thread);
            }
          }
          const nextArchivedThreads = new Map<ThreadId, OrchestrationV2ThreadShell>();
          const changedArchivedThreads: Array<OrchestrationV2ThreadShell> = [];
          for (const thread of snapshot.archivedThreads) {
            nextArchivedThreads.set(thread.id, thread);
            if (!canSaveIncrementally || persisted.archivedThreads.get(thread.id) !== thread) {
              changedArchivedThreads.push(thread);
            }
          }

          const encodedThreads = yield* incrementalShellEncoder
            .encodeRows(changedThreads)
            .pipe(Effect.mapError((cause) => persistenceError("save-shell", cause)));
          const encodedArchivedThreads = yield* incrementalShellEncoder
            .encodeRows(changedArchivedThreads)
            .pipe(Effect.mapError((cause) => persistenceError("save-shell", cause)));

          const puts: Array<readonly [string, unknown]> = [];
          for (let index = 0; index < changedThreads.length; index++) {
            puts.push([
              shellRowKey(environmentId, "t", changedThreads[index]!.id),
              encodedThreads[index],
            ]);
          }
          for (let index = 0; index < changedArchivedThreads.length; index++) {
            puts.push([
              shellRowKey(environmentId, "a", changedArchivedThreads[index]!.id),
              encodedArchivedThreads[index],
            ]);
          }

          const manifest: StoredIncrementalShellManifest = {
            format: "incremental-v1",
            writerId: shellWriterId,
            schemaVersion: envelope.schemaVersion,
            environmentId,
            snapshot: envelope.snapshot,
            threadIds: snapshot.threads.map((thread) => thread.id),
            archivedThreadIds: snapshot.archivedThreads.map((thread) => thread.id),
            ...(envelope.origin === undefined ? {} : { origin: envelope.origin }),
          };

          if (canSaveIncrementally && puts.length <= SHELL_COLD_WRITE_BATCH_SIZE) {
            const deletes: Array<string> = [];
            for (const threadId of persisted.threads.keys()) {
              if (!nextThreads.has(threadId)) {
                deletes.push(shellRowKey(environmentId, "t", threadId));
              }
            }
            for (const threadId of persisted.archivedThreads.keys()) {
              if (!nextArchivedThreads.has(threadId)) {
                deletes.push(shellRowKey(environmentId, "a", threadId));
              }
            }
            yield* withDatabase(database, (opened) =>
              commitIncrementalShellOnConnection(opened, environmentId, manifest, puts, deletes),
            );
          } else {
            // Write rows in bounded transactions before updating the manifest so a crash leaves
            // the prior manifest readable and large saves do not starve thread reads.
            for (let offset = 0; offset < puts.length; offset += SHELL_COLD_WRITE_BATCH_SIZE) {
              if (offset > 0) yield* yieldToBrowserTask;
              const batch = puts.slice(offset, offset + SHELL_COLD_WRITE_BATCH_SIZE);
              yield* withDatabase(database, (opened) =>
                writeShellRowBatchOnConnection(opened, batch),
              );
            }
            yield* withDatabase(database, (opened) =>
              commitIncrementalShellOnConnection(opened, environmentId, manifest, [], []),
            );
            const liveKeys = new Set<string>();
            for (const id of manifest.threadIds) liveKeys.add(shellRowKey(environmentId, "t", id));
            for (const id of manifest.archivedThreadIds) {
              liveKeys.add(shellRowKey(environmentId, "a", id));
            }
            yield* withDatabase(database, (opened) =>
              pruneOrphanShellRowsOnConnection(opened, environmentId, liveKeys),
            );
          }

          persistedShellByEnv.set(environmentId, {
            writerId: shellWriterId,
            threads: nextThreads,
            archivedThreads: nextArchivedThreads,
          });
        },
        Effect.mapError((cause) =>
          cause._tag === "ConnectionPersistenceError"
            ? cause
            : persistenceError("save-shell", cause),
        ),
      ),
      loadServerConfig: Effect.fn("Persistence.EnvironmentCacheStore.loadServerConfig")(
        function (environmentId) {
          return readDatabaseValue(database, SERVER_CONFIG_STORE_NAME, environmentId).pipe(
            Effect.flatMap((raw) => {
              if (typeof raw !== "string") {
                return Effect.succeedNone;
              }
              return decodeStoredServerConfig(raw).pipe(
                Effect.mapError((cause) => persistenceError("load-server-config", cause)),
                Effect.map((stored) =>
                  stored.environmentId === environmentId
                    ? Option.some(stored.config)
                    : Option.none(),
                ),
              );
            }),
            Effect.mapError((cause) =>
              cause._tag === "ConnectionPersistenceError"
                ? cause
                : persistenceError("load-server-config", cause),
            ),
          );
        },
      ),
      saveServerConfig: Effect.fn("storage.saveServerConfig")(
        function* (environmentId, config) {
          const encoded = yield* encodeStoredServerConfig({
            schemaVersion: 1,
            environmentId,
            config,
          }).pipe(Effect.mapError((cause) => persistenceError("save-server-config", cause)));
          yield* writeDatabaseValue(database, SERVER_CONFIG_STORE_NAME, environmentId, encoded);
        },
        Effect.mapError((cause) =>
          cause._tag === "ConnectionPersistenceError"
            ? cause
            : persistenceError("save-server-config", cause),
        ),
      ),
      loadThread: Effect.fn("Persistence.EnvironmentCacheStore.loadThread")(
        function (environmentId, threadId) {
          return readDatabaseValue(
            database,
            THREAD_STORE_NAME,
            threadCacheKey(environmentId, threadId),
          ).pipe(
            Effect.flatMap((raw) => {
              if (typeof raw !== "string") {
                return Effect.succeedNone;
              }
              return decodeOrDiscardOrchestrationCache(
                decodeStoredThreadSnapshot(raw).pipe(
                  Effect.mapError((cause) => persistenceError("load-thread", cause)),
                  Effect.map((stored) =>
                    stored.environmentId === environmentId && stored.threadId === threadId
                      ? Option.some(stored.snapshot)
                      : Option.none(),
                  ),
                ),
                removeDatabaseValue(
                  database,
                  THREAD_STORE_NAME,
                  threadCacheKey(environmentId, threadId),
                ),
              );
            }),
            Effect.mapError((cause) => persistenceError("load-thread", cause)),
          );
        },
      ),
      saveThread: Effect.fn("storage.saveThread")(
        function* (environmentId, snapshot) {
          const threadId = snapshot.projection.thread.id;
          const key = threadCacheKey(environmentId, threadId);
          yield* threadWriteOrder.save(environmentId, threadId, (isLatest) =>
            Effect.gen(function* () {
              const encoded = yield* encodeStoredThreadSnapshot({
                environmentId,
                threadId,
                snapshot,
              }).pipe(Effect.mapError((cause) => persistenceError("save-thread", cause)));
              if (!isLatest()) return;
              // An older copy of a thread now too large to keep would paint stale on reopen.
              yield* Option.match(encoded, {
                onNone: () => removeDatabaseValue(database, THREAD_STORE_NAME, key),
                onSome: (payload) => writeDatabaseValue(database, THREAD_STORE_NAME, key, payload),
              });
            }),
          );
        },
        Effect.mapError((cause) =>
          cause._tag === "ConnectionPersistenceError"
            ? cause
            : persistenceError("save-thread", cause),
        ),
      ),
      loadVcsRefs: Effect.fn("Persistence.EnvironmentCacheStore.loadVcsRefs")(
        function (environmentId, cwd) {
          return readDatabaseValue(
            database,
            VCS_REFS_STORE_NAME,
            vcsRefsCacheKey(environmentId, cwd),
          ).pipe(
            Effect.flatMap((raw) => {
              if (typeof raw !== "string") {
                return Effect.succeedNone;
              }
              return decodeStoredVcsRefs(raw).pipe(
                Effect.mapError((cause) => persistenceError("load-vcs-refs", cause)),
                Effect.map((stored) =>
                  stored.environmentId === environmentId && stored.cwd === cwd
                    ? Option.some(stored.refs)
                    : Option.none(),
                ),
              );
            }),
            Effect.mapError((cause) =>
              cause._tag === "ConnectionPersistenceError"
                ? cause
                : persistenceError("load-vcs-refs", cause),
            ),
          );
        },
      ),
      saveVcsRefs: Effect.fn("storage.saveVcsRefs")(
        function* (environmentId, cwd, refs) {
          const encoded = yield* encodeStoredVcsRefs({
            schemaVersion: 1,
            environmentId,
            cwd,
            refs,
          }).pipe(Effect.mapError((cause) => persistenceError("save-vcs-refs", cause)));
          yield* writeDatabaseValue(
            database,
            VCS_REFS_STORE_NAME,
            vcsRefsCacheKey(environmentId, cwd),
            encoded,
          );
        },
        Effect.mapError((cause) =>
          cause._tag === "ConnectionPersistenceError"
            ? cause
            : persistenceError("save-vcs-refs", cause),
        ),
      ),
      removeVcsRefs: Effect.fn("Persistence.EnvironmentCacheStore.removeVcsRefs")(
        function (environmentId, cwd) {
          return removeDatabaseValue(
            database,
            VCS_REFS_STORE_NAME,
            vcsRefsCacheKey(environmentId, cwd),
          ).pipe(Effect.mapError((cause) => persistenceError("remove-vcs-refs", cause)));
        },
      ),
      clearVcsRefs: Effect.fn("Persistence.EnvironmentCacheStore.clearVcsRefs")(
        function (environmentId) {
          return removeDatabaseValuesInRange(
            database,
            VCS_REFS_STORE_NAME,
            IDBKeyRange.bound(`${environmentId}:`, `${environmentId}:\uffff`),
          ).pipe(Effect.mapError((cause) => persistenceError("clear-vcs-refs", cause)));
        },
      ),
      removeThread: Effect.fn("Persistence.EnvironmentCacheStore.removeThread")(
        function (environmentId, threadId) {
          threadWriteOrder.removeThread(environmentId, threadId);
          return removeDatabaseValue(
            database,
            THREAD_STORE_NAME,
            threadCacheKey(environmentId, threadId),
          ).pipe(Effect.mapError((cause) => persistenceError("remove-thread", cause)));
        },
      ),
      clear: Effect.fn("Persistence.EnvironmentCacheStore.clear")(function (environmentId) {
        threadWriteOrder.clearEnvironment(environmentId);
        persistedShellByEnv.delete(environmentId);
        return Effect.all(
          [
            Effect.promise(() => projectFaviconCache.clearEnvironment(environmentId)),
            removeDatabaseValue(database, SHELL_STORE_NAME, environmentId),
            removeDatabaseValuesInRange(
              database,
              SHELL_ROWS_STORE_NAME,
              shellRowKeyRange(environmentId),
            ),
            removeDatabaseValuesInRange(
              database,
              THREAD_STORE_NAME,
              IDBKeyRange.bound(`${environmentId}:`, `${environmentId}:\uffff`),
            ),
            removeDatabaseValue(database, SERVER_CONFIG_STORE_NAME, environmentId),
            removeDatabaseValuesInRange(
              database,
              VCS_REFS_STORE_NAME,
              IDBKeyRange.bound(`${environmentId}:`, `${environmentId}:\uffff`),
            ),
            removeDatabaseValuesInRange(
              database,
              QUERY_STORE_NAME,
              IDBKeyRange.bound(`${environmentId}:`, `${environmentId}:\uffff`),
            ),
          ],
          { concurrency: "unbounded", discard: true },
        ).pipe(Effect.mapError((cause) => persistenceError("clear-environment", cause)));
      }),
    });

    const queryStore: NonNullable<typeof EnvironmentQueryStore.Service> = {
      load: Effect.fn("EnvironmentQueryStore.load")(
        function* (environmentId, key) {
          const stored = yield* readDatabaseValue(
            database,
            QUERY_STORE_NAME,
            queryCacheKey(environmentId, key),
          );
          const now = yield* Clock.currentTimeMillis;
          return isStoredQuery(stored) &&
            stored.environmentId === environmentId &&
            stored.updatedAt >= now - QUERY_MAX_AGE_MS
            ? Option.some(stored.payload)
            : Option.none();
        },
        Effect.catch(() => Effect.succeedNone),
      ),
      save: (environmentId, key, payload) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) =>
            withDatabase(database, (opened) =>
              saveQueryOnConnection(opened, environmentId, key, payload, now),
            ),
          ),
          Effect.catch(() => Effect.logWarning("Offline query database save failed")),
        ),
    };

    return Context.make(Persistence.ConnectionTargetStore, targetStore).pipe(
      Context.add(PullRequestRoutingPermissions, pullRequestRoutingPermissions),
      Context.add(Persistence.ConnectionRegistrationStore, registrationStore),
      Context.add(ProfileStore.ConnectionProfileStore, profileStore),
      Context.add(CredentialStore.ConnectionCredentialStore, credentialStore),
      Context.add(TokenStore.RemoteDpopAccessTokenStore, remoteTokenStore),
      Context.add(Persistence.EnvironmentCacheStore, cacheStore),
      Context.add(ThreadTriageOutboxStore, browserThreadTriageOutboxStore),
      Context.add(EnvironmentQueryStore, queryStore),
    );
  }),
);
