import {
  ORCHESTRATION_CACHE_SCHEMA_VERSION,
  COMPACT_THREAD_CACHE_SCHEMA_VERSION,
  decodeStoredThreadSnapshot,
  Persistence,
  makeStoredShellSnapshotEncoder,
  makeStoredThreadSnapshotEncoder,
  makeThreadCacheWriteOrder,
  yieldToHostTimer,
} from "@t3tools/client-runtime/platform";
import { type EnvironmentId, ServerConfig, VcsListRefsResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as MobileDatabase from "../persistence/mobile-database";
import {
  attachProjectFaviconDatabase,
  projectFaviconDatabaseCache,
} from "../lib/projectFaviconDatabaseCache";
import { isAppActive, subscribeAppState } from "../lib/appState";
import { decodeStoredShellSnapshot } from "./shell-cache-decoding";

const SERVER_CONFIG_CACHE_SCHEMA_VERSION = 1;
const VCS_REFS_CACHE_SCHEMA_VERSION = 1;

const StoredServerConfig = Schema.Struct({
  schemaVersion: Schema.Literal(SERVER_CONFIG_CACHE_SCHEMA_VERSION),
  environmentId: Schema.String,
  config: ServerConfig,
});
const StoredVcsRefs = Schema.Struct({
  schemaVersion: Schema.Literal(VCS_REFS_CACHE_SCHEMA_VERSION),
  environmentId: Schema.String,
  cwd: Schema.String,
  refs: VcsListRefsResult,
});

const decodeStoredServerConfig = Schema.decodeUnknownEffect(
  Schema.fromJsonString(StoredServerConfig),
);
const encodeStoredServerConfig = Schema.encodeEffect(Schema.fromJsonString(StoredServerConfig));
const decodeStoredVcsRefs = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredVcsRefs));
const encodeStoredVcsRefs = Schema.encodeEffect(Schema.fromJsonString(StoredVcsRefs));

type CacheOperation = Persistence.ConnectionPersistenceError["operation"];

function persistenceError(operation: CacheOperation, cause: unknown) {
  return new Persistence.ConnectionPersistenceError({
    operation,
    message: `Could not ${operation.replaceAll("-", " ")}: ${String(cause)}`,
  });
}

function mapDatabaseError(operation: CacheOperation) {
  return (error: MobileDatabase.MobileDatabaseError) => persistenceError(operation, error);
}

function loadDecodedCache<A, B, E>(input: {
  readonly database: MobileDatabase.MobileDatabase["Service"];
  readonly environmentId: EnvironmentId;
  readonly kind: MobileDatabase.ClientCacheKind;
  readonly cacheKey: string;
  readonly operation: CacheOperation;
  readonly decode: (raw: string) => Effect.Effect<A, E>;
  readonly select: (value: A) => Option.Option<B>;
}): Effect.Effect<Option.Option<B>, Persistence.ConnectionPersistenceError> {
  return input.database.loadCache(input.environmentId, input.kind, input.cacheKey).pipe(
    Effect.mapError(mapDatabaseError(input.operation)),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(Option.none<B>()),
        onSome: (raw) =>
          input.decode(raw).pipe(
            Effect.map(input.select),
            Effect.catch((cause) =>
              Effect.logWarning("Discarding corrupt mobile client cache record.", {
                environmentId: input.environmentId,
                kind: input.kind,
                cacheKey: input.cacheKey,
                cause: String(cause),
              }).pipe(
                Effect.andThen(
                  input.database
                    .removeCache(input.environmentId, input.kind, input.cacheKey)
                    .pipe(Effect.ignore),
                ),
                Effect.as(Option.none<B>()),
              ),
            ),
          ),
      }),
    ),
  );
}

export const make = Effect.fn("MobileEnvironmentCacheStore.make")(function* () {
  const database = yield* MobileDatabase.MobileDatabase;
  attachProjectFaviconDatabase(database);
  // Android stops JS timers in the background, where a timer yield would hold a save until the
  // next foreground and finish it as the app resumes. Nothing is on screen there to keep smooth.
  const yieldToHost = Effect.suspend(() => (isAppActive() ? yieldToHostTimer : Effect.void));
  const encodeStoredShellSnapshot = makeStoredShellSnapshotEncoder({ yieldToHost });
  const encodeStoredThreadSnapshot = makeStoredThreadSnapshotEncoder({
    format: "compact",
    yieldToHost,
  });
  const threadWriteOrder = makeThreadCacheWriteOrder();
  return Persistence.EnvironmentCacheStore.of({
    loadShell: Effect.fn("MobileEnvironmentCache.loadShell")((environmentId) =>
      loadDecodedCache({
        database,
        environmentId,
        kind: "shell",
        cacheKey: "snapshot",
        operation: "load-shell",
        decode: decodeStoredShellSnapshot,
        select: (stored) =>
          stored.environmentId === environmentId
            ? Option.some(
                stored.origin === undefined
                  ? stored.snapshot
                  : { ...stored.snapshot, origin: stored.origin },
              )
            : Option.none(),
      }).pipe(
        Effect.zipWith(
          Effect.promise(() => projectFaviconDatabaseCache.hydrate()),
          (snapshot) => snapshot,
          { concurrent: true },
        ),
      ),
    ),
    saveShell: Effect.fn("MobileEnvironmentCache.saveShell")(
      function* (environmentId, snapshot, origin) {
        const payload = yield* encodeStoredShellSnapshot({
          schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
          environmentId,
          snapshot,
          ...(origin === undefined ? {} : { origin }),
        }).pipe(Effect.mapError((cause) => persistenceError("save-shell", cause)));
        yield* database
          .saveCache(
            environmentId,
            "shell",
            "snapshot",
            ORCHESTRATION_CACHE_SCHEMA_VERSION,
            payload,
          )
          .pipe(Effect.mapError(mapDatabaseError("save-shell")));
      },
    ),
    loadThread: Effect.fn("MobileEnvironmentCache.loadThread")((environmentId, threadId) =>
      loadDecodedCache({
        database,
        environmentId,
        kind: "thread",
        cacheKey: threadId,
        operation: "load-thread",
        decode: decodeStoredThreadSnapshot,
        select: (stored) =>
          stored.environmentId === environmentId && stored.threadId === threadId
            ? Option.some(stored.snapshot)
            : Option.none(),
      }),
    ),
    saveThread: Effect.fn("MobileEnvironmentCache.saveThread")(function* (environmentId, snapshot) {
      const threadId = snapshot.projection.thread.id;
      const isLatest = threadWriteOrder.beginSave(environmentId, threadId);
      const payload = yield* encodeStoredThreadSnapshot({
        environmentId,
        threadId,
        snapshot,
      }).pipe(Effect.mapError((cause) => persistenceError("save-thread", cause)));
      if (!isLatest()) return;
      // An older copy of a thread now too large to keep would paint stale on reopen.
      yield* Option.match(payload, {
        onNone: () => database.removeCache(environmentId, "thread", threadId),
        onSome: (encoded) =>
          database.saveCache(
            environmentId,
            "thread",
            threadId,
            COMPACT_THREAD_CACHE_SCHEMA_VERSION,
            encoded,
          ),
      }).pipe(Effect.mapError(mapDatabaseError("save-thread")));
    }),
    removeThread: Effect.fn("MobileEnvironmentCache.removeThread")((environmentId, threadId) => {
      threadWriteOrder.removeThread(environmentId, threadId);
      return database
        .removeCache(environmentId, "thread", threadId)
        .pipe(Effect.mapError(mapDatabaseError("remove-thread")));
    }),
    loadServerConfig: Effect.fn("MobileEnvironmentCache.loadServerConfig")((environmentId) =>
      loadDecodedCache({
        database,
        environmentId,
        kind: "server-config",
        cacheKey: "config",
        operation: "load-server-config",
        decode: decodeStoredServerConfig,
        select: (stored) =>
          stored.environmentId === environmentId ? Option.some(stored.config) : Option.none(),
      }),
    ),
    saveServerConfig: Effect.fn("MobileEnvironmentCache.saveServerConfig")(
      function* (environmentId, config) {
        // The config was validated when it was decoded; re-running every model check on encode
        // cost about half a second per save on a mid-range Android phone.
        const payload = yield* encodeStoredServerConfig(
          { schemaVersion: SERVER_CONFIG_CACHE_SCHEMA_VERSION, environmentId, config },
          { disableChecks: true },
        ).pipe(Effect.mapError((cause) => persistenceError("save-server-config", cause)));
        yield* database
          .saveCache(
            environmentId,
            "server-config",
            "config",
            SERVER_CONFIG_CACHE_SCHEMA_VERSION,
            payload,
          )
          .pipe(Effect.mapError(mapDatabaseError("save-server-config")));
      },
    ),
    loadVcsRefs: Effect.fn("MobileEnvironmentCache.loadVcsRefs")((environmentId, cwd) =>
      loadDecodedCache({
        database,
        environmentId,
        kind: "vcs-refs",
        cacheKey: cwd,
        operation: "load-vcs-refs",
        decode: decodeStoredVcsRefs,
        select: (stored) =>
          stored.environmentId === environmentId && stored.cwd === cwd
            ? Option.some(stored.refs)
            : Option.none(),
      }),
    ),
    saveVcsRefs: Effect.fn("MobileEnvironmentCache.saveVcsRefs")(
      function* (environmentId, cwd, refs) {
        const payload = yield* encodeStoredVcsRefs({
          schemaVersion: VCS_REFS_CACHE_SCHEMA_VERSION,
          environmentId,
          cwd,
          refs,
        }).pipe(Effect.mapError((cause) => persistenceError("save-vcs-refs", cause)));
        yield* database
          .saveCache(environmentId, "vcs-refs", cwd, VCS_REFS_CACHE_SCHEMA_VERSION, payload)
          .pipe(Effect.mapError(mapDatabaseError("save-vcs-refs")));
      },
    ),
    removeVcsRefs: Effect.fn("MobileEnvironmentCache.removeVcsRefs")((environmentId, cwd) =>
      database
        .removeCache(environmentId, "vcs-refs", cwd)
        .pipe(Effect.mapError(mapDatabaseError("remove-vcs-refs"))),
    ),
    clearVcsRefs: Effect.fn("MobileEnvironmentCache.clearVcsRefs")((environmentId) =>
      database
        .clearCacheKind(environmentId, "vcs-refs")
        .pipe(Effect.mapError(mapDatabaseError("clear-vcs-refs"))),
    ),
    clear: Effect.fn("MobileEnvironmentCache.clear")((environmentId) => {
      threadWriteOrder.clearEnvironment(environmentId);
      return Effect.promise(() => projectFaviconDatabaseCache.clearEnvironment(environmentId)).pipe(
        Effect.andThen(database.clearEnvironmentCache(environmentId)),
        Effect.mapError(mapDatabaseError("clear-environment")),
      );
    }),
  });
});

// Both caches only seed the next launch, yet encoding either stalls a mid-range Android phone for
// hundreds of ms. While the app is in use the latest copies wait; leaving the app writes them at
// once, before Android can freeze the process.
type DeferredCache = "shell" | "server-config";

export const deferCacheSaves = Effect.fn("MobileEnvironmentCache.deferCacheSaves")(function* (
  store: Persistence.EnvironmentCacheStore["Service"],
) {
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const pending = new Map<
    `${DeferredCache}:${EnvironmentId}`,
    Effect.Effect<void, Persistence.ConnectionPersistenceError>
  >();
  // A failed save is logged, never surfaced, so a load still reads the previously stored entry.
  const take = (key: `${DeferredCache}:${EnvironmentId}`) => {
    const write = pending.get(key) ?? Effect.void;
    pending.delete(key);
    return write.pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not persist environment cache.", { key, cause: error.message }),
      ),
    );
  };
  const writePending = Effect.fn("MobileEnvironmentCache.writeDeferredCaches")(function* () {
    for (const key of pending.keys()) {
      yield* take(key);
    }
  });
  const defer = Effect.fn("MobileEnvironmentCache.deferSave")(function* (
    key: `${DeferredCache}:${EnvironmentId}`,
    write: Effect.Effect<void, Persistence.ConnectionPersistenceError>,
  ) {
    if (!isAppActive()) {
      pending.delete(key);
      return yield* write;
    }
    pending.set(key, write);
  });
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      subscribeAppState(() => {
        if (!isAppActive()) runFork(writePending());
      }),
    ),
    (unsubscribe) =>
      Effect.sync(() => {
        unsubscribe();
        runFork(writePending());
      }),
  );
  return Persistence.EnvironmentCacheStore.of({
    ...store,
    loadShell: Effect.fn("MobileEnvironmentCache.loadDeferredShell")(function* (environmentId) {
      yield* take(`shell:${environmentId}`);
      return yield* store.loadShell(environmentId);
    }),
    saveShell: Effect.fn("MobileEnvironmentCache.deferShellSave")(
      (environmentId, snapshot, origin) =>
        defer(`shell:${environmentId}`, store.saveShell(environmentId, snapshot, origin)),
    ),
    loadServerConfig: Effect.fn("MobileEnvironmentCache.loadDeferredServerConfig")(
      function* (environmentId) {
        yield* take(`server-config:${environmentId}`);
        return yield* store.loadServerConfig(environmentId);
      },
    ),
    saveServerConfig: Effect.fn("MobileEnvironmentCache.deferServerConfigSave")(
      (environmentId, config) =>
        defer(`server-config:${environmentId}`, store.saveServerConfig(environmentId, config)),
    ),
    clear: Effect.fn("MobileEnvironmentCache.clearDeferred")(function* (environmentId) {
      pending.delete(`shell:${environmentId}`);
      pending.delete(`server-config:${environmentId}`);
      return yield* store.clear(environmentId);
    }),
  });
});

export const layer = Layer.effect(
  Persistence.EnvironmentCacheStore,
  make().pipe(Effect.flatMap(deferCacheSaves)),
);
