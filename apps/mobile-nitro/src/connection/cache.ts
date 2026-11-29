import {
  ORCHESTRATION_CACHE_SCHEMA_VERSION,
  Persistence,
  StoredOrchestrationShellSnapshot,
  decodeOrDiscardOrchestrationCache,
  decodeStoredThreadSnapshot,
  makeStoredShellSnapshotEncoder,
  makeStoredThreadSnapshotEncoder,
  makeThreadCacheWriteOrder,
} from "@t3tools/client-runtime/platform";
import { EnvironmentId, ServerConfig } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { t3Platform } from "../platform/native.ts";

type Operation = Persistence.ConnectionPersistenceError["operation"];

const persistenceError = (operation: Operation) => (cause: unknown) =>
  new Persistence.ConnectionPersistenceError({
    operation,
    message: `Could not ${operation.replaceAll("-", " ")}: ${String(cause)}`,
  });

const StoredServerConfigJson = Schema.fromJsonString(
  Schema.Struct({
    schemaVersion: Schema.Literal(1),
    environmentId: EnvironmentId,
    config: ServerConfig,
  }),
);
const decodeStoredShell = Schema.decodeUnknownEffect(
  Schema.fromJsonString(StoredOrchestrationShellSnapshot),
);
const decodeStoredServerConfig = Schema.decodeUnknownEffect(StoredServerConfigJson);
const encodeStoredServerConfig = Schema.encodeEffect(StoredServerConfigJson);

/** Files under the app's cache directory, one folder per environment. */
const paths = {
  environment: (environmentId: EnvironmentId) => encodeURIComponent(environmentId),
  shell: (environmentId: EnvironmentId) => `${paths.environment(environmentId)}/shell.json`,
  serverConfig: (environmentId: EnvironmentId) =>
    `${paths.environment(environmentId)}/server-config.json`,
  thread: (environmentId: EnvironmentId, threadId: string) =>
    `${paths.environment(environmentId)}/threads/${encodeURIComponent(threadId)}.json`,
};

/** Bytes the environment's cached files take on disk; 0 when it has none or the read fails. */
export const environmentCacheSize = (environmentId: EnvironmentId): Promise<number> =>
  t3Platform()
    .cacheFilesSize(paths.environment(environmentId))
    .catch(() => 0);

const read = (path: string, operation: Operation) =>
  Effect.tryPromise({
    try: () => t3Platform().readCacheFile(path),
    catch: persistenceError(operation),
  });
const write = (path: string, contents: string, operation: Operation) =>
  Effect.tryPromise({
    try: () => t3Platform().writeCacheFile(path, contents),
    catch: persistenceError(operation),
  });
const remove = (path: string, operation: Operation) =>
  Effect.tryPromise({
    try: () => t3Platform().removeCacheFiles(path),
    catch: persistenceError(operation),
  });

/** Decodes a cached record, dropping the file when it no longer decodes (an older schema). */
const loadRecord = <A, B, E>(input: {
  readonly path: string;
  readonly operation: Operation;
  readonly decode: (raw: string) => Effect.Effect<A, E>;
  readonly select: (value: A) => Option.Option<B>;
}) =>
  read(input.path, input.operation).pipe(
    Effect.flatMap((raw) =>
      raw === undefined
        ? Effect.succeedNone
        : decodeOrDiscardOrchestrationCache(
            input.decode(raw).pipe(Effect.map(input.select)),
            remove(input.path, input.operation),
          ),
    ),
  );

/**
 * The shell, each thread's snapshot and the server config, as files. A thread opens from its
 * cached snapshot while the subscription catches up; the RN app keeps the same records in SQLite.
 */
export const layer = Layer.sync(Persistence.EnvironmentCacheStore, () => {
  const encodeShell = makeStoredShellSnapshotEncoder();
  const encodeThread = makeStoredThreadSnapshotEncoder({ format: "compact" });
  const threadWriteOrder = makeThreadCacheWriteOrder();
  return Persistence.EnvironmentCacheStore.of({
    loadShell: Effect.fn("NitroCache.loadShell")((environmentId) =>
      loadRecord({
        path: paths.shell(environmentId),
        operation: "load-shell",
        decode: decodeStoredShell,
        select: (stored) =>
          stored.environmentId === environmentId
            ? Option.some(
                stored.origin === undefined
                  ? stored.snapshot
                  : { ...stored.snapshot, origin: stored.origin },
              )
            : Option.none(),
      }),
    ),
    saveShell: Effect.fn("NitroCache.saveShell")(function* (environmentId, snapshot, origin) {
      const encoded = yield* encodeShell({
        schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
        environmentId,
        snapshot,
        ...(origin === undefined ? {} : { origin }),
      }).pipe(Effect.mapError(persistenceError("save-shell")));
      yield* write(paths.shell(environmentId), encoded, "save-shell");
    }),
    loadThread: Effect.fn("NitroCache.loadThread")((environmentId, threadId) =>
      loadRecord({
        path: paths.thread(environmentId, threadId),
        operation: "load-thread",
        decode: decodeStoredThreadSnapshot,
        select: (stored) =>
          stored.environmentId === environmentId && stored.threadId === threadId
            ? Option.some(stored.snapshot)
            : Option.none(),
      }),
    ),
    saveThread: Effect.fn("NitroCache.saveThread")(function* (environmentId, snapshot) {
      const threadId = snapshot.projection.thread.id;
      const isLatest = threadWriteOrder.beginSave(environmentId, threadId);
      const encoded = yield* encodeThread({ environmentId, threadId, snapshot }).pipe(
        Effect.mapError(persistenceError("save-thread")),
      );
      if (!isLatest()) return;
      const path = paths.thread(environmentId, threadId);
      // A thread now too large to keep must not reopen from an older copy.
      yield* Option.match(encoded, {
        onNone: () => remove(path, "save-thread"),
        onSome: (payload) => write(path, payload, "save-thread"),
      });
    }),
    removeThread: Effect.fn("NitroCache.removeThread")((environmentId, threadId) => {
      threadWriteOrder.removeThread(environmentId, threadId);
      return remove(paths.thread(environmentId, threadId), "remove-thread");
    }),
    loadServerConfig: Effect.fn("NitroCache.loadServerConfig")((environmentId) =>
      loadRecord({
        path: paths.serverConfig(environmentId),
        operation: "load-server-config",
        decode: decodeStoredServerConfig,
        select: (stored) =>
          stored.environmentId === environmentId ? Option.some(stored.config) : Option.none(),
      }),
    ),
    saveServerConfig: Effect.fn("NitroCache.saveServerConfig")(function* (environmentId, config) {
      const encoded = yield* encodeStoredServerConfig({
        schemaVersion: 1,
        environmentId,
        config,
      }).pipe(Effect.mapError(persistenceError("save-server-config")));
      yield* write(paths.serverConfig(environmentId), encoded, "save-server-config");
    }),
    // The trial has no git UI, so refs are never cached.
    loadVcsRefs: Effect.fn("NitroCache.loadVcsRefs")(() => Effect.succeedNone),
    saveVcsRefs: Effect.fn("NitroCache.saveVcsRefs")(() => Effect.void),
    removeVcsRefs: Effect.fn("NitroCache.removeVcsRefs")(() => Effect.void),
    clearVcsRefs: Effect.fn("NitroCache.clearVcsRefs")(() => Effect.void),
    clear: Effect.fn("NitroCache.clear")((environmentId) =>
      remove(paths.environment(environmentId), "clear-environment"),
    ),
  });
});
