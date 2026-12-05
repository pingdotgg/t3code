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
import { type CachedServerConfigEntry, ServerConfigDigestCache } from "@t3tools/client-runtime/rpc";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { decodeStoredShellSnapshot } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ServerConfig, ServerProviders } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { t3Platform } from "../platform/native.ts";
import { isListScrolling, waitForScrollIdle } from "../ui/uikit.ts";
import { launchState } from "./launchState.ts";
import { bootSyncCursor, withThreadSequence } from "./launchState.logic.ts";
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
// The config a session last received with the digest the server gave it. A cold start sends
// the digest and reads this instead of receiving the config again.
const StoredServerConfigDigest = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  environmentId: EnvironmentId,
  digest: Schema.String,
  config: ServerConfig,
});
const decodeStoredServerConfigDigest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(StoredServerConfigDigest),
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
const encodeServerConfigDigestEnvelope = Schema.encodeEffect(
  Schema.fromJsonString(
    StoredServerConfigDigest.mapFields((fields) => ({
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
  const encodeProviders = Effect.fnUntraced(function* (list: ServerProviders) {
    const providers: Array<EncodedProviders[number]> = [];
    // Config projections preserve unchanged provider references. Yield before encoding each miss.
    for (const provider of list) {
      let encoded = encodedProviders.get(provider);
      if (encoded === undefined) {
        yield* yieldToScrollIdle;
        encoded = yield* encodeProvider([provider]);
        encodedProviders.set(provider, encoded);
      }
      providers.push(...encoded);
    }
    yield* yieldToScrollIdle;
    return providers;
  });
  return {
    config: Effect.fnUntraced(function* (stored: typeof StoredServerConfig.Type) {
      const providers = yield* encodeProviders(stored.config.providers);
      return yield* encodeServerConfigEnvelope({
        ...stored,
        config: { ...stored.config, providers },
      });
    }),
    digest: Effect.fnUntraced(function* (stored: typeof StoredServerConfigDigest.Type) {
      const providers = yield* encodeProviders(stored.config.providers);
      return yield* encodeServerConfigDigestEnvelope({
        ...stored,
        config: { ...stored.config, providers },
      });
    }),
  };
}

/** Files under the app's cache directory, one folder per environment. */
const paths = {
  environment: (environmentId: EnvironmentId) => encodeURIComponent(environmentId),
  shell: (environmentId: EnvironmentId) => `${paths.environment(environmentId)}/shell.json`,
  serverConfig: (environmentId: EnvironmentId) =>
    `${paths.environment(environmentId)}/server-config.json`,
  serverConfigDigest: (environmentId: EnvironmentId) =>
    `${paths.environment(environmentId)}/server-config-digest.json`,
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
            remove(input.path, input.operation),
          ),
    ),
  );

/**
 * The shell, each thread's snapshot and the server config, as files. A thread opens from its
 * cached snapshot while the subscription catches up; the RN app keeps the same records in SQLite.
 */
export const layer = Layer.syncContext(() => {
  const encodeShell = makeStoredShellSnapshotEncoder({
    rowsPerChunk: 8,
    yieldToHost: yieldToScrollIdle,
  });
  const encodeStoredServerConfig = makeStoredServerConfigEncoder();
  const encodeThread = makeStoredThreadSnapshotEncoder({ format: "compact" });
  const threadWriteOrder = makeThreadCacheWriteOrder();
  // A set or delete that starts later wins over one still writing.
  const digests = new Map<EnvironmentId, CachedServerConfigEntry>();
  const digestGenerations = new Map<EnvironmentId, number>();
  const nextDigestGeneration = (environmentId: EnvironmentId) => {
    const generation = (digestGenerations.get(environmentId) ?? 0) + 1;
    digestGenerations.set(environmentId, generation);
    return generation;
  };
  // One file write at a time, checked again inside, so the file and the cursor name one digest.
  const digestWrites = Semaphore.makeUnsafe(1);
  const forgetDigest = (environmentId: EnvironmentId) => {
    nextDigestGeneration(environmentId);
    digests.delete(environmentId);
    launchState.updateCursor(environmentId, (cursor) => {
      if (cursor?.knownConfigDigest === undefined) return cursor;
      const { knownConfigDigest: _digest, ...rest } = cursor;
      return Object.keys(rest).length === 0 ? undefined : rest;
    });
  };
  const digestCache: Context.Service.Shape<typeof ServerConfigDigestCache> = {
    getSync: (environmentId) => digests.get(environmentId),
    get: Effect.fn("NitroCache.loadServerConfigDigest")(function* (environmentId) {
      const held = digests.get(environmentId);
      if (held !== undefined) return Option.some(held);
      const generation = digestGenerations.get(environmentId) ?? 0;
      const loaded = yield* loadRecord({
        path: paths.serverConfigDigest(environmentId),
        operation: "load-server-config",
        decode: decodeStoredServerConfigDigest,
        select: (stored) =>
          stored.environmentId === environmentId && stored.digest.length > 0
            ? Option.some<CachedServerConfigEntry>({ config: stored.config, digest: stored.digest })
            : Option.none(),
      }).pipe(Effect.orElseSucceed(() => Option.none<CachedServerConfigEntry>()));
      const current = digests.get(environmentId);
      if (current !== undefined) return Option.some(current);
      if ((digestGenerations.get(environmentId) ?? 0) !== generation) return Option.none();
      if (Option.isSome(loaded)) digests.set(environmentId, loaded.value);
      return loaded;
    }),
    set: Effect.fn("NitroCache.saveServerConfigDigest")(function* (environmentId, entry) {
      const generation = nextDigestGeneration(environmentId);
      const isLatest = () => digestGenerations.get(environmentId) === generation;
      digests.set(environmentId, entry);
      yield* waitUntilScrollIdle;
      if (!isLatest()) return;
      const encoded = yield* encodeStoredServerConfig
        .digest({ schemaVersion: 1, environmentId, ...entry })
        .pipe(Effect.option);
      if (Option.isNone(encoded) || !isLatest()) return;
      yield* digestWrites.withPermits(1)(
        Effect.gen(function* () {
          if (!isLatest()) return;
          const saved = yield* write(
            paths.serverConfigDigest(environmentId),
            encoded.value,
            "save-server-config",
          ).pipe(Effect.isSuccess);
          // The next launch sends the digest only once the config it names is on disk.
          if (!saved || !isLatest()) return;
          launchState.updateCursor(environmentId, (cursor) =>
            cursor?.knownConfigDigest === entry.digest
              ? cursor
              : { ...cursor, knownConfigDigest: entry.digest },
          );
        }),
      );
    }),
    delete: Effect.fn("NitroCache.removeServerConfigDigest")(function* (environmentId) {
      forgetDigest(environmentId);
      const generation = digestGenerations.get(environmentId);
      yield* digestWrites
        .withPermits(1)(
          Effect.suspend(() =>
            digestGenerations.get(environmentId) === generation
              ? remove(paths.serverConfigDigest(environmentId), "save-server-config")
              : Effect.void,
          ),
        )
        .pipe(Effect.ignore);
    }),
  };
  const cacheStore = Persistence.EnvironmentCacheStore.of({
    readBootSyncCursorSync: (environmentId) => bootSyncCursor(launchState.cursor(environmentId)),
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
      // Written after the rows, so a cursor never points past the file it resumes.
      launchState.updateCursor(environmentId, (cursor) => {
        const { shellSequence: _sequence, origin: _origin, ...rest } = cursor ?? {};
        return origin === undefined
          ? Object.keys(rest).length === 0
            ? undefined
            : rest
          : { ...rest, shellSequence: snapshot.snapshotSequence, origin };
      });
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
      yield* waitUntilScrollIdle;
      if (!isLatest()) return;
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
      if (!isLatest()) return;
      launchState.updateCursor(environmentId, (cursor) =>
        withThreadSequence(
          cursor,
          threadId,
          Option.isSome(encoded) ? snapshot.snapshotSequence : undefined,
        ),
      );
    }),
    removeThread: Effect.fn("NitroCache.removeThread")((environmentId, threadId) => {
      threadWriteOrder.removeThread(environmentId, threadId);
      launchState.updateCursor(environmentId, (cursor) =>
        withThreadSequence(cursor, threadId, undefined),
      );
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
      yield* waitUntilScrollIdle;
      const encoded = yield* encodeStoredServerConfig
        .config({ schemaVersion: 1, environmentId, config })
        .pipe(Effect.mapError(persistenceError("save-server-config")));
      yield* write(paths.serverConfig(environmentId), encoded, "save-server-config");
    }),
    // The trial has no git UI, so refs are never cached.
    loadVcsRefs: Effect.fn("NitroCache.loadVcsRefs")(() => Effect.succeedNone),
    saveVcsRefs: Effect.fn("NitroCache.saveVcsRefs")(() => Effect.void),
    removeVcsRefs: Effect.fn("NitroCache.removeVcsRefs")(() => Effect.void),
    clearVcsRefs: Effect.fn("NitroCache.clearVcsRefs")(() => Effect.void),
    clear: Effect.fn("NitroCache.clear")((environmentId) => {
      sharedQueryStore.clearEnvironment(environmentId);
      threadWriteOrder.clearEnvironment(environmentId);
      forgetDigest(environmentId);
      // The files the cursors resume are going away. A removed environment also loses its
      // saved socket when the catalog drops it.
      launchState.updateCursor(environmentId, () => undefined);
      return remove(paths.environment(environmentId), "clear-environment");
    }),
  });
  return Context.make(Persistence.EnvironmentCacheStore, cacheStore).pipe(
    Context.add(ServerConfigDigestCache, digestCache),
  );
});
