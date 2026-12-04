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
import { ServerConfigDigestCache, type CachedServerConfigEntry } from "@t3tools/client-runtime/rpc";
import { decodeStoredShellSnapshot } from "@t3tools/client-runtime/state/shell";
import {
  type EnvironmentId,
  ServerConfig,
  ServerProviders,
  ThreadId,
  VcsListRefsResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  clearBootSnapshotEnvironment,
  readBootSnapshotSync,
  updateBootSnapshot,
} from "../persistence/boot-snapshot";
import { onPostLaunchIdleReady } from "../features/home/home-launch-splash";
import * as MobileDatabase from "../persistence/mobile-database-service";
import { waitUntilScrollIdle } from "../lib/list-scroll-activity";
import {
  attachProjectFaviconDatabase,
  projectFaviconDatabaseCache,
} from "../lib/projectFaviconDatabaseCache";
import { forgetEnvironmentLaunchHint, refreshLaunchHintForEnvironment } from "./launch-hint";

const yieldToScrollIdle = yieldToHostTimer.pipe(Effect.andThen(waitUntilScrollIdle));

const SERVER_CONFIG_CACHE_SCHEMA_VERSION = 1;
const SERVER_CONFIG_DIGEST_CACHE_SCHEMA_VERSION = 1;
const VCS_REFS_CACHE_SCHEMA_VERSION = 1;
const MAX_BOOT_THREAD_SEQUENCES = 20;

const StoredServerConfig = Schema.Struct({
  schemaVersion: Schema.Literal(SERVER_CONFIG_CACHE_SCHEMA_VERSION),
  environmentId: Schema.String,
  config: ServerConfig,
});
const StoredServerConfigDigest = Schema.Struct({
  schemaVersion: Schema.Literal(SERVER_CONFIG_DIGEST_CACHE_SCHEMA_VERSION),
  environmentId: Schema.String,
  digest: Schema.String,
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
const decodeJsonUnknown = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeStoredServerConfigDigestSchema = Schema.decodeUnknownEffect(StoredServerConfigDigest);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidTrustedServerConfig(value: unknown): value is ServerConfig {
  if (!isRecord(value)) return false;
  if (
    !isRecord(value.environment) ||
    typeof value.environment.environmentId !== "string" ||
    value.environment.environmentId.trim().length === 0 ||
    typeof value.environment.label !== "string" ||
    !isRecord(value.environment.platform) ||
    !isRecord(value.auth) ||
    typeof value.cwd !== "string" ||
    value.cwd.trim().length === 0 ||
    typeof value.keybindingsConfigPath !== "string" ||
    value.keybindingsConfigPath.trim().length === 0 ||
    !Array.isArray(value.keybindings) ||
    !isRecord(value.issues) ||
    !Array.isArray(value.providers) ||
    !Array.isArray(value.availableEditors) ||
    !isRecord(value.observability) ||
    typeof value.observability.otlpLogsEnabled !== "boolean" ||
    !isRecord(value.settings)
  ) {
    return false;
  }
  for (const provider of value.providers) {
    if (
      !isRecord(provider) ||
      typeof provider.provider !== "string" ||
      typeof provider.status !== "string" ||
      !Array.isArray(provider.models) ||
      !Array.isArray(provider.skills) ||
      !Array.isArray(provider.slashCommands)
    ) {
      return false;
    }
  }
  return true;
}

// Fast-path hydration for app-owned versioned ServerConfig digest records; falls back to full
// Schema decoding on any structural mismatch so cold boot skips validating every provider model.
const decodeStoredServerConfigDigest = Effect.fnUntraced(function* (raw: string) {
  const parsed = yield* decodeJsonUnknown(raw);
  if (
    isRecord(parsed) &&
    parsed.schemaVersion === SERVER_CONFIG_DIGEST_CACHE_SCHEMA_VERSION &&
    typeof parsed.environmentId === "string" &&
    typeof parsed.digest === "string" &&
    parsed.digest.length > 0 &&
    isValidTrustedServerConfig(parsed.config)
  ) {
    return parsed as unknown as typeof StoredServerConfigDigest.Type;
  }
  return yield* decodeStoredServerConfigDigestSchema(parsed);
});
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
const decodeStoredVcsRefs = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredVcsRefs));
const encodeStoredVcsRefs = Schema.encodeEffect(Schema.fromJsonString(StoredVcsRefs));

function parseShellCacheOrigin(value: unknown): Persistence.ShellCacheOrigin | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const databaseMigration =
    record.databaseMigration === null
      ? null
      : typeof record.databaseMigration === "number" && Number.isInteger(record.databaseMigration)
        ? record.databaseMigration
        : undefined;
  if (
    typeof record.serverVersion !== "string" ||
    databaseMigration === undefined ||
    typeof record.omitIdleSubagents !== "boolean" ||
    typeof record.omitOlderSettled !== "boolean" ||
    typeof record.snapshotAt !== "number" ||
    !Number.isFinite(record.snapshotAt)
  ) {
    return undefined;
  }
  const knownProjectIdentities =
    typeof record.knownProjectIdentities === "string" ? record.knownProjectIdentities : undefined;
  return {
    serverVersion: record.serverVersion,
    databaseMigration,
    omitIdleSubagents: record.omitIdleSubagents,
    omitOlderSettled: record.omitOlderSettled,
    snapshotAt: record.snapshotAt,
    ...(knownProjectIdentities !== undefined ? { knownProjectIdentities } : {}),
  };
}

function readBootSyncCursorForEnvironment(
  environmentId: EnvironmentId,
): Persistence.BootSyncCursor | undefined {
  const raw = readBootSnapshotSync()?.syncCursors?.[environmentId];
  if (raw === undefined) return undefined;
  const shellSequence =
    typeof raw.shellSequence === "number" && Number.isInteger(raw.shellSequence)
      ? raw.shellSequence
      : undefined;
  const origin = parseShellCacheOrigin(raw.origin);
  const knownProjectIdentities =
    typeof raw.knownProjectIdentities === "string"
      ? raw.knownProjectIdentities
      : origin?.knownProjectIdentities;
  const knownConfigDigest =
    typeof raw.knownConfigDigest === "string" && raw.knownConfigDigest.length > 0
      ? raw.knownConfigDigest
      : undefined;
  const activeThreadId =
    typeof raw.activeThreadId === "string" && raw.activeThreadId.length > 0
      ? ThreadId.make(raw.activeThreadId)
      : undefined;
  const threadSequence =
    typeof raw.threadSequence === "number" && Number.isInteger(raw.threadSequence)
      ? raw.threadSequence
      : undefined;
  let threadSequences: Map<ThreadId, number> | undefined;
  if (raw.threadSequences !== undefined) {
    for (const [key, seq] of Object.entries(raw.threadSequences)) {
      if (key.length > 0 && typeof seq === "number" && Number.isInteger(seq)) {
        (threadSequences ??= new Map()).set(ThreadId.make(key), seq);
      }
    }
  }
  if (
    shellSequence === undefined &&
    origin === undefined &&
    knownProjectIdentities === undefined &&
    knownConfigDigest === undefined &&
    activeThreadId === undefined &&
    threadSequence === undefined &&
    threadSequences === undefined
  ) {
    return undefined;
  }
  return {
    ...(shellSequence !== undefined ? { shellSequence } : {}),
    ...(origin !== undefined ? { origin } : {}),
    ...(knownProjectIdentities !== undefined ? { knownProjectIdentities } : {}),
    ...(knownConfigDigest !== undefined ? { knownConfigDigest } : {}),
    ...(activeThreadId !== undefined ? { activeThreadId } : {}),
    ...(threadSequence !== undefined ? { threadSequence } : {}),
    ...(threadSequences !== undefined ? { threadSequences } : {}),
  };
}

function mergeBoundedThreadSequences(
  existing: Readonly<Record<string, number>> | undefined,
  threadId: string,
  sequence: number,
): Readonly<Record<string, number>> {
  const entries = Object.entries(existing ?? {}).filter(([id]) => id !== threadId);
  entries.push([threadId, sequence]);
  return Object.fromEntries(entries.slice(-MAX_BOOT_THREAD_SEQUENCES));
}

function clearBootThreadCursor(environmentId: EnvironmentId, threadId: ThreadId): void {
  const existingCursor = readBootSnapshotSync()?.syncCursors?.[environmentId];
  if (existingCursor === undefined) return;
  const hasThreadInMap =
    existingCursor.threadSequences !== undefined && threadId in existingCursor.threadSequences;
  const isActive = existingCursor.activeThreadId === threadId;
  if (!hasThreadInMap && !isActive) return;
  const nextThreadSequences =
    existingCursor.threadSequences === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(existingCursor.threadSequences).filter(([id]) => id !== threadId),
        );
  const {
    activeThreadId: _activeThreadId,
    threadSequence: _threadSequence,
    threadSequences: _threadSequences,
    ...rest
  } = existingCursor;
  updateBootSnapshot({
    syncCursors: {
      [environmentId]: {
        ...rest,
        ...(!isActive && existingCursor.activeThreadId !== undefined
          ? { activeThreadId: existingCursor.activeThreadId }
          : {}),
        ...(!isActive && existingCursor.threadSequence !== undefined
          ? { threadSequence: existingCursor.threadSequence }
          : {}),
        ...(nextThreadSequences !== undefined && Object.keys(nextThreadSequences).length > 0
          ? { threadSequences: nextThreadSequences }
          : {}),
      },
    },
  });
  refreshLaunchHintForEnvironment(environmentId);
}

function makeStoredServerConfigEncoder() {
  const encodedProviders = new WeakMap<ServerProviders[number], EncodedProviders[number]>();
  const encodeProviders = Effect.fnUntraced(function* (providersList: ServerProviders) {
    const providers = new Array<EncodedProviders[number]>(providersList.length);
    const uncached: Array<{ readonly index: number; readonly provider: ServerProviders[number] }> =
      [];
    for (let index = 0; index < providersList.length; index += 1) {
      const provider = providersList[index]!;
      const encoded = encodedProviders.get(provider);
      if (encoded === undefined) {
        uncached.push({ index, provider });
      } else {
        providers[index] = encoded;
      }
    }
    if (uncached.length > 0) {
      yield* yieldToScrollIdle;
      const batch = yield* encodeProvider(uncached.map((entry) => entry.provider));
      for (let i = 0; i < uncached.length; i += 1) {
        const encoded = batch[i]!;
        encodedProviders.set(uncached[i]!.provider, encoded);
        providers[uncached[i]!.index] = encoded;
      }
    }
    return providers;
  });
  return {
    encodeConfig: Effect.fnUntraced(function* (stored: typeof StoredServerConfig.Type) {
      const providers = yield* encodeProviders(stored.config.providers);
      return yield* encodeServerConfigEnvelope({
        ...stored,
        config: { ...stored.config, providers },
      });
    }),
    encodeDigest: Effect.fnUntraced(function* (stored: typeof StoredServerConfigDigest.Type) {
      const providers = yield* encodeProviders(stored.config.providers);
      return yield* encodeServerConfigDigestEnvelope({
        ...stored,
        config: { ...stored.config, providers },
      });
    }),
  };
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

const makeInternal = Effect.fn("MobileEnvironmentCacheStore.make")(function* () {
  const database = yield* MobileDatabase.MobileDatabase;
  attachProjectFaviconDatabase(database);
  const encodeStoredShellSnapshot = makeStoredShellSnapshotEncoder({
    yieldToHost: yieldToScrollIdle,
  });
  const serverConfigEncoder = makeStoredServerConfigEncoder();
  const encodeStoredThreadSnapshot = makeStoredThreadSnapshotEncoder({
    format: "compact",
    yieldToHost: yieldToScrollIdle,
  });
  const threadWriteOrder = makeThreadCacheWriteOrder();
  const memoryServerConfigDigests = new Map<EnvironmentId, CachedServerConfigEntry>();
  const configDigestWriteGeneration = new Map<EnvironmentId, number>();
  const configDigestWriteLocks = new Map<EnvironmentId, Semaphore.Semaphore>();
  const withConfigDigestWriteLock = <A, E, R>(
    environmentId: EnvironmentId,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> => {
    let lock = configDigestWriteLocks.get(environmentId);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      configDigestWriteLocks.set(environmentId, lock);
    }
    return lock.withPermits(1)(effect);
  };

  const serverConfigDigestCache: Context.Service.Shape<typeof ServerConfigDigestCache> = {
    getSync: (environmentId) => memoryServerConfigDigests.get(environmentId),
    get: Effect.fn("MobileServerConfigDigestCache.get")(function* (environmentId: EnvironmentId) {
      const cached = memoryServerConfigDigests.get(environmentId);
      if (cached !== undefined) return Option.some(cached);
      const generationAtStart = configDigestWriteGeneration.get(environmentId) ?? 0;
      const loaded = yield* loadDecodedCache({
        database,
        environmentId,
        kind: "server-config",
        cacheKey: "config-digest",
        operation: "load-server-config",
        decode: decodeStoredServerConfigDigest,
        select: (stored) =>
          stored.environmentId === environmentId && stored.digest.length > 0
            ? Option.some<CachedServerConfigEntry>({
                config: stored.config,
                digest: stored.digest,
              })
            : Option.none(),
      }).pipe(Effect.orElseSucceed(() => Option.none<CachedServerConfigEntry>()));
      const live = memoryServerConfigDigests.get(environmentId);
      if (live !== undefined) return Option.some(live);
      if ((configDigestWriteGeneration.get(environmentId) ?? 0) !== generationAtStart) {
        return Option.none();
      }
      if (Option.isSome(loaded)) {
        memoryServerConfigDigests.set(environmentId, loaded.value);
      }
      return loaded;
    }),
    set: Effect.fn("MobileServerConfigDigestCache.set")(function* (
      environmentId: EnvironmentId,
      entry: CachedServerConfigEntry,
    ) {
      const generation = (configDigestWriteGeneration.get(environmentId) ?? 0) + 1;
      configDigestWriteGeneration.set(environmentId, generation);
      memoryServerConfigDigests.set(environmentId, entry);
      yield* waitUntilScrollIdle;
      if (configDigestWriteGeneration.get(environmentId) !== generation) return;
      const payload = yield* serverConfigEncoder
        .encodeDigest({
          schemaVersion: SERVER_CONFIG_DIGEST_CACHE_SCHEMA_VERSION,
          environmentId,
          digest: entry.digest,
          config: entry.config,
        })
        .pipe(Effect.orElseSucceed(() => undefined));
      if (payload === undefined || configDigestWriteGeneration.get(environmentId) !== generation) {
        return;
      }
      yield* waitUntilScrollIdle;
      yield* withConfigDigestWriteLock(
        environmentId,
        Effect.gen(function* () {
          if (configDigestWriteGeneration.get(environmentId) !== generation) return;
          const saved = yield* database
            .saveCache(
              environmentId,
              "server-config",
              "config-digest",
              SERVER_CONFIG_DIGEST_CACHE_SCHEMA_VERSION,
              payload,
            )
            .pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            );
          if (!saved || configDigestWriteGeneration.get(environmentId) !== generation) {
            return;
          }
          // Publish knownConfigDigest only after SQLite durably stores the matching payload so a
          // crash before save never leaves a boot cursor that misses SQLite on the next cold start.
          const existingCursor = readBootSnapshotSync()?.syncCursors?.[environmentId];
          updateBootSnapshot({
            syncCursors: {
              [environmentId]: {
                ...existingCursor,
                knownConfigDigest: entry.digest,
              },
            },
          });
          refreshLaunchHintForEnvironment(environmentId);
        }),
      );
    }),
    delete: Effect.fn("MobileServerConfigDigestCache.delete")(function* (
      environmentId: EnvironmentId,
    ) {
      const generation = (configDigestWriteGeneration.get(environmentId) ?? 0) + 1;
      configDigestWriteGeneration.set(environmentId, generation);
      memoryServerConfigDigests.delete(environmentId);
      const existingCursor = readBootSnapshotSync()?.syncCursors?.[environmentId];
      if (existingCursor?.knownConfigDigest !== undefined) {
        const { knownConfigDigest: _removed, ...rest } = existingCursor;
        updateBootSnapshot({
          syncCursors: {
            [environmentId]: rest,
          },
        });
        refreshLaunchHintForEnvironment(environmentId);
      }
      yield* withConfigDigestWriteLock(
        environmentId,
        Effect.gen(function* () {
          if (configDigestWriteGeneration.get(environmentId) !== generation) return;
          yield* database
            .removeCache(environmentId, "server-config", "config-digest")
            .pipe(Effect.ignore);
        }),
      );
    }),
  };

  let faviconHydrateScheduled = false;

  const cacheStore = Persistence.EnvironmentCacheStore.of({
    readBootSyncCursorSync: readBootSyncCursorForEnvironment,
    loadShell: Effect.fn("MobileEnvironmentCache.loadShell")((environmentId) => {
      // ProjectFavicon reads cached icons via peekProjectFaviconDataUrlSync; defer full async
      // SQLite hydration until post-live idle so it never contends with initial sync.
      if (!faviconHydrateScheduled) {
        faviconHydrateScheduled = true;
        onPostLaunchIdleReady(() => {
          void projectFaviconDatabaseCache.hydrate().catch(() => undefined);
        });
      }
      return loadDecodedCache({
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
      });
    }),
    saveShell: Effect.fn("MobileEnvironmentCache.saveShell")(
      function* (environmentId, snapshot, origin) {
        yield* waitUntilScrollIdle;
        const payload = yield* encodeStoredShellSnapshot({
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
        const existingCursor = readBootSnapshotSync()?.syncCursors?.[environmentId];
        if (origin !== undefined) {
          const nextIdentities =
            origin.knownProjectIdentities ?? existingCursor?.knownProjectIdentities;
          updateBootSnapshot({
            syncCursors: {
              [environmentId]: {
                ...existingCursor,
                shellSequence: snapshot.snapshotSequence,
                origin,
                ...(nextIdentities !== undefined ? { knownProjectIdentities: nextIdentities } : {}),
              },
            },
          });
        } else {
          // Never carry an older origin forward onto an origin-less shell save.
          const {
            origin: _origin,
            knownProjectIdentities: _knownProjectIdentities,
            ...restCursor
          } = existingCursor ?? {};
          updateBootSnapshot({
            syncCursors: {
              [environmentId]: {
                ...restCursor,
                shellSequence: snapshot.snapshotSequence,
              },
            },
          });
        }
        refreshLaunchHintForEnvironment(environmentId);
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
      if (!isLatest()) return;
      if (Option.isNone(payload)) {
        clearBootThreadCursor(environmentId, threadId);
        return;
      }
      const existingCursor = readBootSnapshotSync()?.syncCursors?.[environmentId];
      updateBootSnapshot({
        syncCursors: {
          [environmentId]: {
            ...existingCursor,
            activeThreadId: threadId,
            threadSequence: snapshot.snapshotSequence,
            threadSequences: mergeBoundedThreadSequences(
              existingCursor?.threadSequences,
              threadId,
              snapshot.snapshotSequence,
            ),
          },
        },
      });
      refreshLaunchHintForEnvironment(environmentId);
    }),
    removeThread: Effect.fn("MobileEnvironmentCache.removeThread")((environmentId, threadId) => {
      threadWriteOrder.removeThread(environmentId, threadId);
      clearBootThreadCursor(environmentId, threadId);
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
        yield* waitUntilScrollIdle;
        const payload = yield* serverConfigEncoder
          .encodeConfig({
            schemaVersion: SERVER_CONFIG_CACHE_SCHEMA_VERSION,
            environmentId,
            config,
          })
          .pipe(Effect.mapError((cause) => persistenceError("save-server-config", cause)));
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
      threadWriteOrder.clearEnvironment(environmentId);
      memoryServerConfigDigests.delete(environmentId);
      clearBootSnapshotEnvironment(environmentId);
      forgetEnvironmentLaunchHint(environmentId);
      return Effect.promise(() => projectFaviconDatabaseCache.clearEnvironment(environmentId)).pipe(
        Effect.andThen(database.clearEnvironmentCache(environmentId)),
        Effect.mapError(mapDatabaseError("clear-environment")),
      );
    }),
  });

  return { cacheStore, serverConfigDigestCache };
});

export const make = Effect.fn("MobileEnvironmentCacheStore.make")(function* () {
  const { cacheStore } = yield* makeInternal();
  return cacheStore;
});

export const layer = Layer.effectContext(
  Effect.gen(function* () {
    const { cacheStore, serverConfigDigestCache } = yield* makeInternal();
    return Context.make(Persistence.EnvironmentCacheStore, cacheStore).pipe(
      Context.add(ServerConfigDigestCache, serverConfigDigestCache),
    );
  }),
);
