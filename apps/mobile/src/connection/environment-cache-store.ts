import {
  ORCHESTRATION_CACHE_SCHEMA_VERSION,
  COMPACT_THREAD_CACHE_SCHEMA_VERSION,
  decodeStoredThreadSnapshot,
  Persistence,
  makeStoredShellSnapshotEncoder,
  makeStoredThreadSnapshotEncoder,
  makeThreadCacheWriteOrder,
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
import { ServerSettingsFullWire } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";

import * as MobileDatabase from "../persistence/mobile-database";
import { waitUntilScrollIdle } from "../lib/list-scroll-activity";
import {
  attachProjectFaviconDatabase,
  projectFaviconDatabaseCache,
} from "../lib/projectFaviconDatabaseCache";
import { appAtomRegistry } from "../state/atom-registry";

/** Environments whose server config was not in the cache, so a launch does not wait for it. */
export const serverConfigNotCachedAtom = Atom.make<ReadonlySet<EnvironmentId>>(
  new Set<EnvironmentId>(),
).pipe(Atom.keepAlive);

function markServerConfigNotCached(environmentId: EnvironmentId): void {
  appAtomRegistry.update(serverConfigNotCachedAtom, (current) =>
    current.has(environmentId) ? current : new Set([...current, environmentId]),
  );
}

const yieldToScrollIdle = yieldToHostTimer.pipe(Effect.andThen(waitUntilScrollIdle));

const SERVER_CONFIG_CACHE_SCHEMA_VERSION = 1;
const VCS_REFS_CACHE_SCHEMA_VERSION = 1;

type StoredServerConfigValue = {
  readonly schemaVersion: typeof SERVER_CONFIG_CACHE_SCHEMA_VERSION;
  readonly environmentId: string;
  readonly config: ServerConfig;
};
type EncodedProviders = typeof ServerProviders.Encoded;

const lazy = <T>(build: () => T): (() => T) => {
  let value: T | undefined;
  return () => (value ??= build());
};

const getStoredServerConfigSchema = lazy(() =>
  Schema.Struct({
    schemaVersion: Schema.Literal(SERVER_CONFIG_CACHE_SCHEMA_VERSION),
    environmentId: Schema.String,
    config: ServerConfig,
  }),
);
const getDecodeServerSettings = lazy(() => Schema.decodeUnknownSync(ServerSettingsFullWire));
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Fast path for the locally written server config cache, as in Nitro: decodes only the small
 * `settings` object through Schema (so new defaults apply after app updates) and reuses the
 * provider catalog this app validated before writing it. Any mismatch falls back to full decoding.
 */
function tryFastDecodeStoredServerConfig(
  raw: string,
  expectedEnvironmentId: EnvironmentId,
): Option.Option<ServerConfig> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.schemaVersion !== SERVER_CONFIG_CACHE_SCHEMA_VERSION) {
      return null;
    }
    if (typeof parsed.environmentId !== "string") return null;
    if (parsed.environmentId !== expectedEnvironmentId) return Option.none();
    const config = parsed.config;
    if (
      !isRecord(config) ||
      !isRecord(config.environment) ||
      config.environment.environmentId !== expectedEnvironmentId ||
      typeof config.cwd !== "string" ||
      !Array.isArray(config.providers) ||
      !Array.isArray(config.keybindings) ||
      !Array.isArray(config.issues) ||
      !Array.isArray(config.availableEditors) ||
      !isRecord(config.settings)
    ) {
      return null;
    }
    config.settings = getDecodeServerSettings()(config.settings);
    return Option.some(config as unknown as ServerConfig);
  } catch {
    return null;
  }
}
const getStoredVcsRefsSchema = lazy(() =>
  Schema.Struct({
    schemaVersion: Schema.Literal(VCS_REFS_CACHE_SCHEMA_VERSION),
    environmentId: Schema.String,
    cwd: Schema.String,
    refs: VcsListRefsResult,
  }),
);

const getDecodeStoredServerConfig = lazy(() =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(getStoredServerConfigSchema())),
);
const getEncodeProvider = lazy(() => Schema.encodeEffect(ServerProviders));
const getEncodeServerConfigEnvelope = lazy(() =>
  Schema.encodeEffect(
    Schema.fromJsonString(
      getStoredServerConfigSchema().mapFields((fields) => ({
        ...fields,
        config: fields.config.mapFields((config) => ({
          ...config,
          providers: Schema.Array(Schema.Unknown),
        })),
      })),
    ),
  ),
);
const getDecodeStoredVcsRefs = lazy(() =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(getStoredVcsRefsSchema())),
);
const getEncodeStoredVcsRefs = lazy(() =>
  Schema.encodeEffect(Schema.fromJsonString(getStoredVcsRefsSchema())),
);

function makeStoredServerConfigEncoder() {
  const encodedProviders = new WeakMap<ServerProviders[number], EncodedProviders>();
  return Effect.fnUntraced(function* (stored: StoredServerConfigValue) {
    const encodeProvider = getEncodeProvider();
    const encodeServerConfigEnvelope = getEncodeServerConfigEnvelope();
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
  /** Returns the value without Schema decoding, or null to decode normally. */
  readonly fast?: (raw: string) => Option.Option<B> | null;
}): Effect.Effect<Option.Option<B>, Persistence.ConnectionPersistenceError> {
  return input.database.loadCache(input.environmentId, input.kind, input.cacheKey).pipe(
    Effect.mapError(mapDatabaseError(input.operation)),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(Option.none<B>()),
        onSome: (raw) => {
          const fast = input.fast?.(raw) ?? null;
          if (fast !== null) {
            return Effect.succeed(fast);
          }
          return input.decode(raw).pipe(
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
          );
        },
      }),
    ),
  );
}

export const make = Effect.fn("MobileEnvironmentCacheStore.make")(function* () {
  const database = yield* MobileDatabase.MobileDatabase;
  attachProjectFaviconDatabase(database);
  const getEncodeStoredShellSnapshot = lazy(() =>
    makeStoredShellSnapshotEncoder({ yieldToHost: yieldToScrollIdle }),
  );
  const getEncodeStoredServerConfig = lazy(makeStoredServerConfigEncoder);
  const getEncodeStoredThreadSnapshot = lazy(() =>
    makeStoredThreadSnapshotEncoder({ format: "compact", yieldToHost: yieldToScrollIdle }),
  );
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
        yield* waitUntilScrollIdle;
        const payload = yield* getEncodeStoredShellSnapshot()({
          schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
          environmentId,
          snapshot,
          ...(origin === undefined ? {} : { origin }),
        }).pipe(Effect.mapError((cause) => persistenceError("save-shell", cause)));
        yield* waitUntilScrollIdle;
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
      yield* threadWriteOrder.save(environmentId, threadId, (isLatest) =>
        Effect.gen(function* () {
          yield* waitUntilScrollIdle;
          if (!isLatest()) return;
          const payload = yield* getEncodeStoredThreadSnapshot()({
            environmentId,
            threadId,
            snapshot,
          }).pipe(Effect.mapError((cause) => persistenceError("save-thread", cause)));
          if (!isLatest()) return;
          yield* waitUntilScrollIdle;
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
      );
    }),
    saveThreadIfNewer: Effect.fn("MobileEnvironmentCache.saveThreadIfNewer")(
      function* (environmentId, snapshot, wanted) {
        const threadId = snapshot.projection.thread.id;
        yield* waitUntilScrollIdle;
        if (!wanted()) return false;
        const payload = yield* getEncodeStoredThreadSnapshot()({
          environmentId,
          threadId,
          snapshot,
        }).pipe(Effect.mapError((cause) => persistenceError("save-thread", cause)));
        if (Option.isNone(payload)) return false;
        const stored = yield* database
          .loadCache(environmentId, "thread", threadId)
          .pipe(Effect.mapError(mapDatabaseError("save-thread")));
        // This app is the store's only writer, and `wanted` rules out its own readers.
        if (
          !wanted() ||
          !storedThreadIsOlderThan(Option.getOrUndefined(stored), snapshot.snapshotSequence)
        )
          return false;
        yield* database
          .saveCache(
            environmentId,
            "thread",
            threadId,
            COMPACT_THREAD_CACHE_SCHEMA_VERSION,
            payload.value,
          )
          .pipe(Effect.mapError(mapDatabaseError("save-thread")));
        return true;
      },
    ),
    removeThread: Effect.fn("MobileEnvironmentCache.removeThread")((environmentId, threadId) => {
      threadWriteOrder.removeThread(environmentId, threadId);
      return database
        .removeCache(environmentId, "thread", threadId)
        .pipe(Effect.mapError(mapDatabaseError("remove-thread")));
    }),
    loadServerConfig: Effect.fn("MobileEnvironmentCache.loadServerConfig")((environmentId) =>
      loadDecodedCache({
        fast: (raw) => tryFastDecodeStoredServerConfig(raw, environmentId),
        database,
        environmentId,
        kind: "server-config",
        cacheKey: "config",
        operation: "load-server-config",
        decode: (raw) => getDecodeStoredServerConfig()(raw),
        select: (stored) =>
          stored.environmentId === environmentId ? Option.some(stored.config) : Option.none(),
      }).pipe(
        Effect.tap((config) =>
          Effect.sync(() => {
            if (Option.isNone(config)) markServerConfigNotCached(environmentId);
          }),
        ),
        Effect.tapError(() => Effect.sync(() => markServerConfigNotCached(environmentId))),
      ),
    ),
    saveServerConfig: Effect.fn("MobileEnvironmentCache.saveServerConfig")(
      function* (environmentId, config) {
        yield* waitUntilScrollIdle;
        const payload = yield* getEncodeStoredServerConfig()({
          schemaVersion: SERVER_CONFIG_CACHE_SCHEMA_VERSION,
          environmentId,
          config,
        }).pipe(Effect.mapError((cause) => persistenceError("save-server-config", cause)));
        yield* waitUntilScrollIdle;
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
        decode: (raw) => getDecodeStoredVcsRefs()(raw),
        select: (stored) =>
          stored.environmentId === environmentId && stored.cwd === cwd
            ? Option.some(stored.refs)
            : Option.none(),
      }),
    ),
    saveVcsRefs: Effect.fn("MobileEnvironmentCache.saveVcsRefs")(
      function* (environmentId, cwd, refs) {
        yield* waitUntilScrollIdle;
        const payload = yield* getEncodeStoredVcsRefs()({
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
      threadWriteOrder.clearEnvironment(environmentId);
      return Effect.promise(() => projectFaviconDatabaseCache.clearEnvironment(environmentId)).pipe(
        Effect.andThen(database.clearEnvironmentCache(environmentId)),
        Effect.mapError(mapDatabaseError("clear-environment")),
      );
    }),
  });
});

export const layer = Layer.effect(Persistence.EnvironmentCacheStore, make());
