import {
  ORCHESTRATION_CACHE_SCHEMA_VERSION,
  COMPACT_THREAD_CACHE_SCHEMA_VERSION,
  decodeOrDiscardOrchestrationCache,
  decodeStoredThreadSnapshot,
  Persistence,
  makeStoredShellSnapshotEncoder,
  makeStoredThreadSnapshotEncoder,
  storedThreadIsOlderThan,
  yieldToHostTimer,
} from "@t3tools/client-runtime/platform";
import { decodeStoredShellSnapshot } from "@t3tools/client-runtime/state/shell";
import {
  type EnvironmentId,
  ServerConfig,
  ServerProviders,
  VcsListRefsResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as MobileDatabase from "../persistence/mobile-database";
import { waitUntilScrollIdle } from "../lib/list-scroll-activity";
import {
  attachProjectFaviconDatabase,
  projectFaviconDatabaseCache,
} from "../lib/projectFaviconDatabaseCache";
import {
  nativeThreadCacheCompression,
  type ThreadCacheCompression,
} from "./thread-cache-compression";

const yieldToScrollIdle = yieldToHostTimer.pipe(Effect.andThen(waitUntilScrollIdle));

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
const decodeStoredVcsRefs = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredVcsRefs));
const encodeStoredVcsRefs = Schema.encodeEffect(Schema.fromJsonString(StoredVcsRefs));

function makeStoredServerConfigEncoder() {
  const encodedProviders = new WeakMap<ServerProviders[number], EncodedProviders>();
  return Effect.fnUntraced(function* (stored: typeof StoredServerConfig.Type) {
    const providers: Array<EncodedProviders[number]> = [];
    // Config projections preserve unchanged provider references; yield between misses while scrolling.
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

export const make = Effect.fn("MobileEnvironmentCacheStore.make")(function* (options?: {
  readonly threadCompression?: ThreadCacheCompression;
}) {
  const database = yield* MobileDatabase.MobileDatabase;
  const threadCompression = options?.threadCompression ?? nativeThreadCacheCompression;
  attachProjectFaviconDatabase(database);
  const encodeStoredShellSnapshot = makeStoredShellSnapshotEncoder({
    yieldToHost: yieldToScrollIdle,
  });
  const encodeStoredServerConfig = makeStoredServerConfigEncoder();
  const encodeStoredThreadSnapshot = makeStoredThreadSnapshotEncoder({
    format: "compact",
    yieldToHost: yieldToScrollIdle,
  });
  const { cacheWrites } = database;
  const threadIO = Semaphore.makeUnsafe(1).withPermits(1);
  const unpack = (raw: MobileDatabase.ClientCachePayload) =>
    typeof raw === "string"
      ? Effect.succeed(raw)
      : Effect.tryPromise({
          try: () => threadCompression.decompress(raw),
          catch: (cause) => persistenceError("load-thread", cause),
        });
  const pack = (raw: string) =>
    Effect.tryPromise({
      try: () => threadCompression.compress(raw),
      catch: (cause) => persistenceError("save-thread", cause),
    });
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
        const isCurrent = cacheWrites.untilCleared(environmentId);
        yield* waitUntilScrollIdle;
        const payload = yield* encodeStoredShellSnapshot({
          schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
          environmentId,
          snapshot,
          ...(origin === undefined ? {} : { origin }),
        }).pipe(Effect.mapError((cause) => persistenceError("save-shell", cause)));
        yield* waitUntilScrollIdle;
        if (!isCurrent()) return;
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
    loadThread: Effect.fn("MobileEnvironmentCache.loadThread")(function* (environmentId, threadId) {
      const stored = yield* database
        .loadCachePayload(environmentId, "thread", threadId)
        .pipe(Effect.mapError(mapDatabaseError("load-thread")));
      if (Option.isNone(stored)) return Option.none();
      return yield* decodeOrDiscardOrchestrationCache(
        unpack(stored.value).pipe(
          Effect.flatMap((raw) =>
            raw === undefined
              ? Effect.succeedNone
              : decodeStoredThreadSnapshot(raw).pipe(
                  Effect.map((record) =>
                    record.environmentId === environmentId && record.threadId === threadId
                      ? Option.some(record.snapshot)
                      : Option.none(),
                  ),
                ),
          ),
        ),
        database
          .removeCache(environmentId, "thread", threadId)
          .pipe(Effect.ignore, Effect.uninterruptible),
      );
    }, threadIO),
    saveThread: Effect.fn("MobileEnvironmentCache.saveThread")(function* (environmentId, snapshot) {
      const threadId = snapshot.projection.thread.id;
      yield* cacheWrites.saveThread(environmentId, threadId, (isLatest) =>
        Effect.gen(function* () {
          yield* waitUntilScrollIdle;
          if (!isLatest()) return;
          const payload = yield* encodeStoredThreadSnapshot({
            environmentId,
            threadId,
            snapshot,
          }).pipe(Effect.mapError((cause) => persistenceError("save-thread", cause)));
          if (!isLatest()) return;
          yield* waitUntilScrollIdle;
          if (!isLatest()) return;
          const stored = Option.isSome(payload) ? yield* pack(payload.value) : undefined;
          yield* Effect.suspend(() => {
            if (!isLatest()) return Effect.void;
            // An older copy of a thread now too large to keep would paint stale on reopen.
            return stored === undefined
              ? database.removeCache(environmentId, "thread", threadId)
              : database.saveCache(
                  environmentId,
                  "thread",
                  threadId,
                  COMPACT_THREAD_CACHE_SCHEMA_VERSION,
                  stored,
                );
          }).pipe(
            Effect.mapError(mapDatabaseError("save-thread")),
            Effect.uninterruptible,
            threadIO,
          );
        }),
      );
    }),
    saveThreadIfNewer: Effect.fn("MobileEnvironmentCache.saveThreadIfNewer")(
      function* (environmentId, snapshot, stillWanted) {
        const wanted = cacheWrites.untilCleared(environmentId, stillWanted);
        const threadId = snapshot.projection.thread.id;
        yield* waitUntilScrollIdle;
        if (!wanted()) return false;
        const payload = yield* encodeStoredThreadSnapshot({
          environmentId,
          threadId,
          snapshot,
        }).pipe(Effect.mapError((cause) => persistenceError("save-thread", cause)));
        if (Option.isNone(payload)) return false;
        const packed = yield* pack(payload.value);
        return yield* Effect.gen(function* () {
          const stored = yield* database
            .loadCachePayload(environmentId, "thread", threadId)
            .pipe(Effect.mapError(mapDatabaseError("save-thread")));
          if (Option.isSome(stored)) {
            const raw = yield* unpack(stored.value).pipe(Effect.orElseSucceed(() => undefined));
            if (raw === undefined || !storedThreadIsOlderThan(raw, snapshot.snapshotSequence))
              return false;
          }
          if (!wanted()) return false;
          yield* database
            .saveCache(
              environmentId,
              "thread",
              threadId,
              COMPACT_THREAD_CACHE_SCHEMA_VERSION,
              packed,
            )
            .pipe(Effect.mapError(mapDatabaseError("save-thread")), Effect.uninterruptible);
          return true;
        }).pipe(threadIO);
      },
    ),
    removeThread: Effect.fn("MobileEnvironmentCache.removeThread")((environmentId, threadId) => {
      cacheWrites.removeThread(environmentId, threadId);
      return database
        .removeCache(environmentId, "thread", threadId)
        .pipe(Effect.mapError(mapDatabaseError("remove-thread")), Effect.uninterruptible, threadIO);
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
        const isCurrent = cacheWrites.untilCleared(environmentId);
        yield* waitUntilScrollIdle;
        const payload = yield* encodeStoredServerConfig({
          schemaVersion: SERVER_CONFIG_CACHE_SCHEMA_VERSION,
          environmentId,
          config,
        }).pipe(Effect.mapError((cause) => persistenceError("save-server-config", cause)));
        yield* waitUntilScrollIdle;
        if (!isCurrent()) return;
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
        yield* waitUntilScrollIdle;
        const payload = yield* encodeStoredVcsRefs({
          schemaVersion: VCS_REFS_CACHE_SCHEMA_VERSION,
          environmentId,
          cwd,
          refs,
        }).pipe(Effect.mapError((cause) => persistenceError("save-vcs-refs", cause)));
        yield* waitUntilScrollIdle;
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
      return Effect.promise(() => projectFaviconDatabaseCache.clearEnvironment(environmentId)).pipe(
        Effect.andThen(
          database.clearEnvironmentCache(environmentId).pipe(Effect.uninterruptible, threadIO),
        ),
        Effect.mapError(mapDatabaseError("clear-environment")),
      );
    }),
  });
});

export const layer = Layer.effect(Persistence.EnvironmentCacheStore, make());
