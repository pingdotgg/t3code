import {
  ORCHESTRATION_CACHE_SCHEMA_VERSION,
  Persistence,
  decodeOrDiscardOrchestrationCache,
  decodeStoredThreadSnapshot,
  makeStoredShellSnapshotEncoder,
  makeStoredThreadSnapshotEncoder,
  makeThreadCacheWriteOrder,
  yieldToHostTimer,
} from "@t3tools/client-runtime/platform";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { decodeStoredShellSnapshot } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ServerConfig, ServerProviders } from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { t3Platform } from "../platform/native.ts";
import { isListScrolling, waitForScrollIdle } from "../ui/uikit.ts";
import { createEnvironmentQueryStore } from "./queryCache.ts";

const waitUntilScrollIdle = Effect.suspend(() =>
  isListScrolling()
    ? Effect.tryPromise({
        try: () => waitForScrollIdle(),
        catch: () => undefined,
      }).pipe(Effect.ignore)
    : Effect.void,
);

const yieldToScrollIdle = yieldToHostTimer.pipe(Effect.andThen(waitUntilScrollIdle));

type Operation = Persistence.ConnectionPersistenceError["operation"];

const persistenceError = (operation: Operation) => (cause: unknown) =>
  new Persistence.ConnectionPersistenceError({
    operation,
    message: `Could not ${operation.replaceAll("-", " ")}: ${String(cause)}`,
  });

const StoredServerConfig = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  environmentId: EnvironmentId,
  config: ServerConfig,
});
const decodeStoredServerConfig = Schema.decodeUnknownEffect(
  Schema.fromJsonString(StoredServerConfig),
);
const encodeProvider = Schema.encodeEffect(ServerProviders);
type EncodedProviders = typeof ServerProviders.Encoded;
const encodeServerConfigEnvelope = Schema.encodeEffect(
  Schema.fromJsonString(
    StoredServerConfig.mapFields((fields) => ({
      ...fields,
      config: fields.config.mapFields((config) => ({
        ...config,
        providers: Schema.Array(Schema.Unknown),
      })),
    })),
  ),
);

function makeStoredServerConfigEncoder() {
  const encodedProviders = new WeakMap<ServerProviders[number], EncodedProviders>();
  return Effect.fnUntraced(function* (stored: typeof StoredServerConfig.Type) {
    const providers: Array<EncodedProviders[number]> = [];
    // Config projections preserve unchanged provider references. Yield before encoding each miss.
    for (const provider of stored.config.providers) {
      let encoded = encodedProviders.get(provider);
      if (encoded === undefined) {
        yield* yieldToScrollIdle;
        encoded = yield* encodeProvider([provider]);
        encodedProviders.set(provider, encoded);
      }
      providers.push(...encoded);
    }
    yield* yieldToScrollIdle;
    return yield* encodeServerConfigEnvelope({
      ...stored,
      config: { ...stored.config, providers },
    });
  });
}

/** Files under the app's cache directory, one folder per environment. */
const paths = {
  environment: (environmentId: EnvironmentId) => encodeURIComponent(environmentId),
  shell: (environmentId: EnvironmentId) => `${paths.environment(environmentId)}/shell.json`,
  serverConfig: (environmentId: EnvironmentId) =>
    `${paths.environment(environmentId)}/server-config.json`,
  thread: (environmentId: EnvironmentId, threadId: string) =>
    `${paths.environment(environmentId)}/threads/${encodeURIComponent(threadId)}.json`,
};

const sharedQueryStore = createEnvironmentQueryStore({
  readFile: (path) => t3Platform().readCacheFile(path),
  writeFile: (path, contents) => t3Platform().writeCacheFile(path, contents),
  waitUntilIdle: waitUntilScrollIdle,
});

export const queryStoreLayer = Layer.succeed(EnvironmentQueryStore, sharedQueryStore.store);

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
            Effect.uninterruptible(remove(input.path, input.operation)),
          ),
    ),
  );

/**
 * The shell, each thread's snapshot and the server config, as files. A thread opens from its
 * cached snapshot while the subscription catches up; the RN app keeps the same records in SQLite.
 */
export const layer = Layer.effect(
  Persistence.EnvironmentCacheStore,
  Effect.gen(function* () {
    const encodeShell = makeStoredShellSnapshotEncoder({
      rowsPerChunk: 8,
      yieldToHost: yieldToScrollIdle,
    });
    const encodeStoredServerConfig = makeStoredServerConfigEncoder();
    const encodeThread = makeStoredThreadSnapshotEncoder({ format: "compact" });
    const threadWriteOrder = makeThreadCacheWriteOrder();
    const threadLocks = yield* KeyedLock.make<string>();
    const withThreadLock = <A, E, R>(
      environmentId: EnvironmentId,
      threadId: string,
      effect: Effect.Effect<A, E, R>,
    ) => threadLocks.withLock(`${environmentId}:${threadId}`, effect);
    const loadThreadRaw = (environmentId: EnvironmentId, threadId: string) =>
      loadRecord({
        path: paths.thread(environmentId, threadId),
        operation: "load-thread",
        decode: decodeStoredThreadSnapshot,
        select: (stored) =>
          stored.environmentId === environmentId && stored.threadId === threadId
            ? Option.some(stored.snapshot)
            : Option.none(),
      });
    return Persistence.EnvironmentCacheStore.of({
      loadShell: Effect.fn("NitroCache.loadShell")((environmentId) =>
        loadRecord({
          path: paths.shell(environmentId),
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
        }),
      ),
      saveShell: Effect.fn("NitroCache.saveShell")(function* (environmentId, snapshot, origin) {
        yield* waitUntilScrollIdle;
        const encoded = yield* encodeShell({
          schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
          environmentId,
          snapshot,
          ...(origin === undefined ? {} : { origin }),
        }).pipe(Effect.mapError(persistenceError("save-shell")));
        yield* write(paths.shell(environmentId), encoded, "save-shell");
      }),
      loadThread: Effect.fn("NitroCache.loadThread")((environmentId, threadId) =>
        withThreadLock(environmentId, threadId, loadThreadRaw(environmentId, threadId)),
      ),
      saveThread: Effect.fn("NitroCache.saveThread")(function* (environmentId, snapshot) {
        const threadId = snapshot.projection.thread.id;
        const isLatest = threadWriteOrder.beginSave(environmentId, threadId);
        yield* waitUntilScrollIdle;
        if (!isLatest()) return;
        const encoded = yield* encodeThread({ environmentId, threadId, snapshot }).pipe(
          Effect.mapError(persistenceError("save-thread")),
        );
        if (!isLatest()) return;
        const path = paths.thread(environmentId, threadId);
        // A thread now too large to keep must not reopen from an older copy.
        yield* withThreadLock(
          environmentId,
          threadId,
          Effect.suspend(() => {
            if (!isLatest()) return Effect.void;
            return Effect.uninterruptible(
              Option.match(encoded, {
                onNone: () => remove(path, "save-thread"),
                onSome: (payload) => write(path, payload, "save-thread"),
              }),
            );
          }),
        );
      }),
      updateThread: Effect.fn("NitroCache.updateThread")(
        function* (environmentId, threadId, update) {
          const isLatest = threadWriteOrder.beginSave(environmentId, threadId);
          yield* waitUntilScrollIdle;
          if (!isLatest()) return Option.none();
          return yield* withThreadLock(
            environmentId,
            threadId,
            Effect.gen(function* () {
              if (!isLatest()) return Option.none();
              const current = yield* loadThreadRaw(environmentId, threadId);
              if (!isLatest()) return Option.none();
              const next = update(current);
              if (Option.isNone(next)) return Option.none();
              const encoded = yield* encodeThread({
                environmentId,
                threadId,
                snapshot: next.value,
              }).pipe(Effect.mapError(persistenceError("save-thread")));
              if (!isLatest()) return Option.none();
              const path = paths.thread(environmentId, threadId);
              yield* Effect.uninterruptible(
                Option.match(encoded, {
                  onNone: () => remove(path, "save-thread"),
                  onSome: (payload) => write(path, payload, "save-thread"),
                }),
              );
              return next;
            }),
          );
        },
      ),
      removeThread: Effect.fn("NitroCache.removeThread")((environmentId, threadId) => {
        threadWriteOrder.removeThread(environmentId, threadId);
        return withThreadLock(
          environmentId,
          threadId,
          Effect.uninterruptible(remove(paths.thread(environmentId, threadId), "remove-thread")),
        );
      }),
      invalidateThreadWrites: Effect.fn("NitroCache.invalidateThreadWrites")(
        (environmentId, threadId) =>
          Effect.sync(() => {
            threadWriteOrder.removeThread(environmentId, threadId);
          }),
      ),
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
        yield* waitUntilScrollIdle;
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
      clear: Effect.fn("NitroCache.clear")((environmentId) => {
        threadWriteOrder.clearEnvironment(environmentId);
        sharedQueryStore.clearEnvironment(environmentId);
        return remove(paths.environment(environmentId), "clear-environment");
      }),
    });
  }),
);
