import {
  ConnectionCatalogDocument,
  type ConnectionCatalogDocument as ConnectionCatalogDocumentType,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
  ORCHESTRATION_CACHE_SCHEMA_VERSION,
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
  decodeStoredShellRows,
  makeServerConfigReuse,
  makeStoredShellSnapshotEncoder,
  decodeStoredThreadSnapshot,
  makeStoredThreadSnapshotEncoder,
  makeThreadCacheTrimSchedule,
  makeThreadCacheWriteOrder,
  storedThreadIsOlderThan,
  THREAD_CACHE_MAX_BYTES,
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
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { VcsListRefsResult } from "@t3tools/contracts/git";
import { ServerConfig } from "@t3tools/contracts/server";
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
const DATABASE_VERSION = 5;
const CATALOG_STORE_NAME = "catalog";
const SHELL_STORE_NAME = "shell";
const THREAD_STORE_NAME = "thread";
const SERVER_CONFIG_STORE_NAME = "server-config";
const VCS_REFS_STORE_NAME = "vcs-refs";
const QUERY_STORE_NAME = "query";
const QUERY_UPDATED_INDEX_NAME = "environment-updated";
// Saved threads have their own database: a new version of the one above would lock a build on
// another update track out of its saved environments.
const THREAD_DATABASE_NAME = "t3code:thread-cache";
const THREAD_UPDATED_INDEX_NAME = "environment-updated";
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
/**
 * A saved thread whose text is gzipped. `head` repeats the start of that text, up to the
 * projection, so a save can compare sequences inside its transaction.
 */
const isPackedThread = Schema.is(
  Schema.Struct({ head: Schema.String, gzip: Schema.instanceOf(Uint8Array<ArrayBuffer>) }),
);
const isQueryBatch = Schema.is(Schema.Struct({ rows: Schema.Number, bytes: Schema.Number }));
const ConnectionCatalogDocumentJson = Schema.fromJsonString(ConnectionCatalogDocument);
const decodeConnectionCatalogDocument = Schema.decodeUnknownEffect(ConnectionCatalogDocumentJson);
const encodeConnectionCatalogDocument = Schema.encodeEffect(ConnectionCatalogDocumentJson);
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeStoredShellSnapshot = (raw: string) =>
  decodeJson(raw).pipe(Effect.flatMap(decodeStoredShellRows));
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

const openDatabase = Effect.fn("web.connectionStorage.openDatabase")(function* (
  kind: "connection" | "threads",
) {
  return yield* Effect.callback<IDBDatabase, ConnectionTransientError>((resume) => {
    if (typeof indexedDB === "undefined") {
      resume(
        catalogFailure("open", null, msg("IndexedDB is unavailable in this browser context.")),
      );
      return;
    }
    try {
      const request =
        kind === "threads"
          ? indexedDB.open(THREAD_DATABASE_NAME, 1)
          : indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
      request.addEventListener("upgradeneeded", () => {
        if (kind === "threads") {
          request.result
            .createObjectStore(THREAD_STORE_NAME)
            .createIndex(THREAD_UPDATED_INDEX_NAME, ["environmentId", "updatedAt", "bytes"]);
          return;
        }
        if (!request.result.objectStoreNames.contains(CATALOG_STORE_NAME)) {
          request.result.createObjectStore(CATALOG_STORE_NAME);
        }
        if (!request.result.objectStoreNames.contains(SHELL_STORE_NAME)) {
          request.result.createObjectStore(SHELL_STORE_NAME);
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

const makeDatabaseHandle = Effect.fn("web.connectionStorage.makeDatabaseHandle")(function* (
  kind: Parameters<typeof openDatabase>[0] = "connection",
) {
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
            const opened = yield* openDatabase(kind);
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

// The read and the write share a transaction, so another tab cannot write between them.
function replaceDatabaseValueOnConnection(
  database: IDBDatabase,
  storeName: string,
  key: IDBValidKey,
  value: unknown,
  replaces: (stored: unknown) => boolean,
) {
  return Effect.callback<boolean, ConnectionTransientError>((resume) => {
    try {
      const transaction = database.transaction(storeName, "readwrite");
      const store = transaction.objectStore(storeName);
      let wrote = false;
      transaction.addEventListener("abort", () => {
        resume(catalogFailure("write", transaction.error, msg("Unknown IndexedDB write error")));
      });
      transaction.addEventListener("complete", () => {
        resume(Effect.succeed(wrote));
      });
      const read = store.get(key);
      read.addEventListener("success", () => {
        if (!replaces(read.result)) return;
        store.put(value, key);
        wrote = true;
      });
    } catch (cause) {
      resume(Effect.fail(catalogError("write", cause)));
    }
  }).pipe(Effect.withSpan("web.connectionStorage.replaceDatabaseValue"));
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

function clearStoreOnConnection(database: IDBDatabase, storeName: string) {
  return Effect.callback<void, ConnectionTransientError>((resume) => {
    try {
      const transaction = database.transaction(storeName, "readwrite");
      transaction.addEventListener("abort", () => {
        resume(catalogFailure("remove", transaction.error, msg("Unknown IndexedDB remove error")));
      });
      transaction.addEventListener("complete", () => {
        resume(Effect.void);
      });
      transaction.objectStore(storeName).clear();
    } catch (cause) {
      resume(Effect.fail(catalogError("remove", cause)));
    }
  }).pipe(Effect.withSpan("web.connectionStorage.clearStore"));
}

/** Each thread in the store that had no bound, by key, without keeping its text. */
function listUnboundedThreadsOnConnection(database: IDBDatabase) {
  return Effect.callback<
    ReadonlyArray<{
      readonly key: string;
      readonly environmentId: string;
      readonly sequence: number;
      readonly bytes: number;
    }>,
    ConnectionTransientError
  >((resume) => {
    try {
      const threads: Array<{
        readonly key: string;
        readonly environmentId: string;
        readonly sequence: number;
        readonly bytes: number;
      }> = [];
      const transaction = database.transaction(THREAD_STORE_NAME, "readonly");
      transaction.addEventListener("abort", () => {
        resume(catalogFailure("read", transaction.error, msg("Unknown IndexedDB read error")));
      });
      transaction.addEventListener("complete", () => {
        resume(Effect.succeed(threads));
      });
      const request = transaction.objectStore(THREAD_STORE_NAME).openCursor();
      request.addEventListener("success", () => {
        const cursor = request.result;
        if (cursor === null) return;
        const { key, value } = cursor;
        if (typeof key === "string" && isPackedThread(value)) {
          const sequence = /"snapshot":\{"snapshotSequence":(\d+)[,}]/.exec(value.head);
          const environmentId = /"environmentId":("(?:[^"\\]|\\.)*")/.exec(value.head);
          if (sequence !== null && environmentId !== null) {
            threads.push({
              key,
              environmentId: JSON.parse(environmentId[1]!),
              sequence: Number(sequence[1]),
              bytes: value.gzip.byteLength,
            });
          }
        }
        cursor.continue();
      });
    } catch (cause) {
      resume(Effect.fail(catalogError("read", cause)));
    }
  }).pipe(Effect.withSpan("web.connectionStorage.listUnboundedThreads"));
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

/**
 * Walks an environment's saved threads from the newest save, by index key alone, and reports
 * whether they exceed the budget. A `readwrite` walk deletes the ones past it.
 */
function trimThreadsOnConnection(
  database: IDBDatabase,
  environmentId: EnvironmentId,
  mode: "readonly" | "readwrite",
) {
  return Effect.callback<boolean, ConnectionTransientError>((resume) => {
    try {
      const transaction = database.transaction(THREAD_STORE_NAME, mode);
      let exceeded = false;
      transaction.addEventListener("abort", () => {
        resume(catalogFailure("remove", transaction.error, msg("Unknown IndexedDB remove error")));
      });
      transaction.addEventListener("complete", () => {
        resume(Effect.succeed(exceeded));
      });
      const store = transaction.objectStore(THREAD_STORE_NAME);
      const request = store
        .index(THREAD_UPDATED_INDEX_NAME)
        .openKeyCursor(IDBKeyRange.bound([environmentId], [environmentId, []]), "prev");
      let totalBytes = 0;
      request.addEventListener("success", () => {
        const cursor = request.result;
        if (cursor === null) return;
        totalBytes += (cursor.key as [string, number, number])[2];
        if (totalBytes > THREAD_CACHE_MAX_BYTES) {
          exceeded = true;
          if (mode === "readonly") return;
          store.delete(cursor.primaryKey);
        }
        cursor.continue();
      });
    } catch (cause) {
      resume(Effect.fail(catalogError("remove", cause)));
    }
  }).pipe(Effect.withSpan("web.connectionStorage.trimThreads"));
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

const unpackThread = (gzip: Uint8Array<ArrayBuffer>) =>
  Effect.tryPromise({
    try: () =>
      new Response(new Blob([gzip]).stream().pipeThrough(new DecompressionStream("gzip"))).text(),
    catch: (cause) => persistenceError("load-thread", cause),
  });

// In steps, because Chromium compresses a whole page in one main-thread task.
const packThread = Effect.fn("web.connectionStorage.packThread")(function* (text: string) {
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
    const { handle: threadDatabase } = yield* Effect.acquireRelease(
      makeDatabaseHandle("threads"),
      (owned) => owned.close,
    );
    const catalog = yield* makeCatalogStore(makeCatalogBackend(database));
    const pullRequestRoutingPermissions = makeBrowserPullRequestRoutingPermissions();
    // Remembers each thread row's encoding, so a save only encodes rows that changed.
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
    // Threads were saved without a bound in the connection database, whose store an older
    // build still writes. Until its copies have moved, a thread missing here is read there.
    let unboundedThreads: "present" | "moving" | "gone" = "present";
    const removedWhileMoving = new Set<string>();
    const removedKey = (key: string) =>
      removedWhileMoving.has(key) ||
      [...removedWhileMoving].some((removed) => removed.endsWith(":") && key.startsWith(removed));
    // The newest copies within each environment's budget move over, ordered before every later
    // save; the rest go. A removal meanwhile wins over the copy it would bring back.
    const moveUnboundedThreads = Effect.suspend(() => {
      if (unboundedThreads !== "present") return Effect.void;
      unboundedThreads = "moving";
      return Effect.gen(function* () {
        const threads = yield* withDatabase(database, listUnboundedThreadsOnConnection);
        const kept = new Map<string, number>();
        for (const thread of threads.toSorted((left, right) => right.sequence - left.sequence)) {
          const bytes = (kept.get(thread.environmentId) ?? 0) + thread.bytes;
          if (bytes > THREAD_CACHE_MAX_BYTES || !thread.key.startsWith(`${thread.environmentId}:`))
            continue;
          kept.set(thread.environmentId, bytes);
          if (removedKey(thread.key)) continue;
          const stored = yield* readDatabaseValue(database, THREAD_STORE_NAME, thread.key);
          if (!isPackedThread(stored)) continue;
          yield* withDatabase(threadDatabase, (opened) =>
            replaceDatabaseValueOnConnection(
              opened,
              THREAD_STORE_NAME,
              thread.key,
              {
                head: stored.head,
                gzip: stored.gzip,
                environmentId: thread.environmentId,
                updatedAt: thread.sequence - Number.MAX_SAFE_INTEGER,
                bytes: thread.bytes,
              },
              (current) =>
                !removedKey(thread.key) &&
                storedThreadIsOlderThan(
                  isPackedThread(current) ? current.head : current,
                  thread.sequence,
                ),
            ),
          );
          if (removedKey(thread.key)) {
            yield* removeDatabaseValue(threadDatabase, THREAD_STORE_NAME, thread.key);
          }
        }
        yield* withDatabase(database, (opened) =>
          clearStoreOnConnection(opened, THREAD_STORE_NAME),
        );
        unboundedThreads = "gone";
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (unboundedThreads === "moving") unboundedThreads = "present";
            removedWhileMoving.clear();
          }),
        ),
      );
    });
    // In both stores: an older build can save into the unbounded one at any time.
    const forgetThread = (key: string) => {
      if (unboundedThreads === "moving") removedWhileMoving.add(key);
      return Effect.all(
        [
          removeDatabaseValue(threadDatabase, THREAD_STORE_NAME, key),
          removeDatabaseValue(database, THREAD_STORE_NAME, key),
        ],
        { concurrency: "unbounded", discard: true },
      );
    };
    // Only a walk that found the budget exceeded takes the write lock that thread opens wait on.
    const threadTrimSchedule = makeThreadCacheTrimSchedule((environmentId) =>
      moveUnboundedThreads.pipe(
        Effect.ignore,
        Effect.andThen(
          withDatabase(threadDatabase, (opened) =>
            trimThreadsOnConnection(opened, environmentId, "readonly").pipe(
              Effect.flatMap((exceeded) =>
                exceeded
                  ? trimThreadsOnConnection(opened, environmentId, "readwrite")
                  : Effect.succeed(false),
              ),
            ),
          ),
        ),
      ),
    );
    const threadRecord = (
      environmentId: EnvironmentId,
      packed: Effect.Success<ReturnType<typeof packThread>>,
    ) =>
      Effect.map(Clock.currentTimeMillis, (updatedAt) => ({
        ...packed,
        environmentId,
        updatedAt,
        bytes: packed.gzip.byteLength,
      }));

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
    const serverConfigReuse = makeServerConfigReuse();
    const cacheStore = Persistence.EnvironmentCacheStore.of({
      loadShell: Effect.fn("Persistence.EnvironmentCacheStore.loadShell")(function (environmentId) {
        return readDatabaseValue(database, SHELL_STORE_NAME, environmentId).pipe(
          Effect.tap(() => Effect.promise(() => projectFaviconCache.hydrate())),
          Effect.flatMap((raw) => {
            if (typeof raw !== "string") {
              return Effect.succeedNone;
            }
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
              removeDatabaseValue(database, SHELL_STORE_NAME, environmentId),
            );
          }),
          Effect.mapError((cause) => persistenceError("load-shell", cause)),
        );
      }),
      saveShell: Effect.fn("storage.saveShell")(
        function* (environmentId, snapshot, origin) {
          const encoded = yield* encodeStoredShellSnapshot({
            schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
            environmentId,
            snapshot,
            ...(origin === undefined ? {} : { origin }),
          }).pipe(Effect.mapError((cause) => persistenceError("save-shell", cause)));
          yield* writeDatabaseValue(database, SHELL_STORE_NAME, environmentId, encoded);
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
              return serverConfigReuse.load(environmentId, raw, (text) =>
                decodeStoredServerConfig(text).pipe(
                  Effect.mapError((cause) => persistenceError("load-server-config", cause)),
                  Effect.map((stored) =>
                    stored.environmentId === environmentId
                      ? Option.some(stored.config)
                      : Option.none(),
                  ),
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
          serverConfigReuse.forget(environmentId);
        },
        Effect.mapError((cause) =>
          cause._tag === "ConnectionPersistenceError"
            ? cause
            : persistenceError("save-server-config", cause),
        ),
      ),
      loadThread: Effect.fn("Persistence.EnvironmentCacheStore.loadThread")(
        function (environmentId, threadId) {
          const key = threadCacheKey(environmentId, threadId);
          return readDatabaseValue(threadDatabase, THREAD_STORE_NAME, key).pipe(
            Effect.filterOrElse(
              (saved) => saved !== undefined || unboundedThreads === "gone",
              () => readDatabaseValue(database, THREAD_STORE_NAME, key),
            ),
            Effect.flatMap((raw) => {
              if (typeof raw !== "string" && !isPackedThread(raw)) {
                return Effect.succeedNone;
              }
              return decodeOrDiscardOrchestrationCache(
                (typeof raw === "string" ? Effect.succeed(raw) : unpackThread(raw.gzip)).pipe(
                  Effect.flatMap(decodeStoredThreadSnapshot),
                  Effect.mapError((cause) => persistenceError("load-thread", cause)),
                  Effect.map((stored) =>
                    stored.environmentId === environmentId && stored.threadId === threadId
                      ? Option.some(stored.snapshot)
                      : Option.none(),
                  ),
                ),
                forgetThread(key),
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
              if (Option.isNone(encoded)) {
                return yield* forgetThread(key);
              }
              yield* writeDatabaseValue(
                threadDatabase,
                THREAD_STORE_NAME,
                key,
                yield* threadRecord(environmentId, encoded.value),
              );
              yield* threadTrimSchedule.afterSave(environmentId);
            }),
          );
        },
        Effect.mapError((cause) =>
          cause._tag === "ConnectionPersistenceError"
            ? cause
            : persistenceError("save-thread", cause),
        ),
      ),
      saveThreadIfNewer: Effect.fn("storage.saveThreadIfNewer")(
        function* (environmentId, snapshot, wanted) {
          if (!wanted()) return false;
          const threadId = snapshot.projection.thread.id;
          const encoded = yield* encodeStoredThreadSnapshot({
            environmentId,
            threadId,
            snapshot,
          }).pipe(Effect.mapError((cause) => persistenceError("save-thread", cause)));
          if (Option.isNone(encoded)) return false;
          const key = threadCacheKey(environmentId, threadId);
          if (unboundedThreads !== "gone") {
            const unbounded = yield* readDatabaseValue(database, THREAD_STORE_NAME, key);
            if (
              !storedThreadIsOlderThan(
                isPackedThread(unbounded) ? unbounded.head : unbounded,
                snapshot.snapshotSequence,
              )
            )
              return false;
          }
          const record = yield* threadRecord(environmentId, encoded.value);
          const wrote = yield* withDatabase(threadDatabase, (opened) =>
            replaceDatabaseValueOnConnection(
              opened,
              THREAD_STORE_NAME,
              key,
              record,
              (stored) =>
                wanted() &&
                storedThreadIsOlderThan(
                  isPackedThread(stored) ? stored.head : stored,
                  snapshot.snapshotSequence,
                ),
            ),
          );
          if (wrote) yield* threadTrimSchedule.afterSave(environmentId);
          return wrote;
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
          return forgetThread(threadCacheKey(environmentId, threadId)).pipe(
            Effect.mapError((cause) => persistenceError("remove-thread", cause)),
          );
        },
      ),
      clear: Effect.fn("Persistence.EnvironmentCacheStore.clear")(function (environmentId) {
        threadWriteOrder.clearEnvironment(environmentId);
        threadTrimSchedule.clearEnvironment(environmentId);
        serverConfigReuse.forget(environmentId);
        if (unboundedThreads === "moving") removedWhileMoving.add(`${environmentId}:`);
        return Effect.all(
          [
            Effect.promise(() => projectFaviconCache.clearEnvironment(environmentId)),
            removeDatabaseValue(database, SHELL_STORE_NAME, environmentId),
            removeDatabaseValuesInRange(
              threadDatabase,
              THREAD_STORE_NAME,
              IDBKeyRange.bound(`${environmentId}:`, `${environmentId}:\uffff`),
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
