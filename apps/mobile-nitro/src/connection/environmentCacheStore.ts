import {
  ORCHESTRATION_CACHE_SCHEMA_VERSION,
  Persistence,
  decodeOrDiscardOrchestrationCache,
  decodeStoredThreadSnapshot,
  makeStoredShellSnapshotEncoder,
  makeStoredThreadSnapshotEncoder,
  makeCacheWriteOrder,
  storedThreadIsOlderThan,
  yieldToHostTimer,
} from "@t3tools/client-runtime/platform";
import { decodeStoredShellSnapshot } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ServerConfig, ServerProviders } from "@t3tools/contracts";
import { ServerSettingsFullWire } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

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
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettingsFullWire);

type CachedShellSnapshot = Persistence.CachedShellSnapshot;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const THREAD_REQUIRED_DATE_KEYS = ["createdAt", "updatedAt"] as const;
const THREAD_OPTIONAL_DATE_KEYS = [
  "latestRunRequestedAt",
  "latestRunStartedAt",
  "latestRunCompletedAt",
  "activityRunStartedAt",
  "latestUserMessageAt",
  "latestUserAuthoredMessageAt",
  "archivedAt",
  "settledAt",
  "unsettledAt",
  "snoozedUntil",
  "snoozedAt",
  "pinnedAt",
  "autoSettleDisabledAt",
  "activeOrderAt",
  "lastVisitedAt",
  "deletedAt",
] as const;

function reviveUtc(value: unknown): DateTime.Utc | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : DateTime.makeUnsafe(ms);
}

function reviveThreadRow(row: unknown): boolean {
  if (!isRecord(row) || typeof row.id !== "string" || typeof row.projectId !== "string") {
    return false;
  }
  for (const key of THREAD_REQUIRED_DATE_KEYS) {
    const dt = reviveUtc(row[key]);
    if (dt === null) return false;
    row[key] = dt;
  }
  for (const key of THREAD_OPTIONAL_DATE_KEYS) {
    const value = row[key];
    if (value === undefined || value === null) continue;
    const dt = reviveUtc(value);
    if (dt === null) return false;
    row[key] = dt;
  }
  if (isRecord(row.pendingRuntimeRequest)) {
    const dt = reviveUtc(row.pendingRuntimeRequest.createdAt);
    if (dt === null) return false;
    row.pendingRuntimeRequest.createdAt = dt;
  } else if (row.pendingRuntimeRequest !== null) {
    return false;
  }
  if (isRecord(row.latestVisibleMessage)) {
    const dt = reviveUtc(row.latestVisibleMessage.updatedAt);
    if (dt === null) return false;
    row.latestVisibleMessage.updatedAt = dt;
  } else if (row.latestVisibleMessage !== null) {
    return false;
  }
  if (isRecord(row.titleRegeneration)) {
    const dt = reviveUtc(row.titleRegeneration.startedAt);
    if (dt === null) return false;
    row.titleRegeneration.startedAt = dt;
  }
  if (isRecord(row.lastTitleRegeneration)) {
    const dt = reviveUtc(row.lastTitleRegeneration.completedAt);
    if (dt === null) return false;
    row.lastTitleRegeneration.completedAt = dt;
  }
  if (row.pendingBackgroundTasks === undefined) row.pendingBackgroundTasks = [];
  if (row.providerInstanceHistory === undefined) row.providerInstanceHistory = [];
  return true;
}

/**
 * Fast-path decoder for locally written `shell.json` files: revives ISO timestamps into
 * `DateTime.Utc` directly without running Effect Schema AST validation on every field of every
 * cached thread on Hermes. Returns `null` on any unexpected shape so the caller falls back to
 * full Schema decoding (or cache discard).
 */
function tryFastDecodeStoredShell(
  raw: string,
  expectedEnvironmentId: EnvironmentId,
): Option.Option<CachedShellSnapshot> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.schemaVersion !== ORCHESTRATION_CACHE_SCHEMA_VERSION) {
      return null;
    }
    if (typeof parsed.environmentId !== "string") return null;
    if (parsed.environmentId !== expectedEnvironmentId) return Option.none();
    const snapshot = parsed.snapshot;
    if (
      !isRecord(snapshot) ||
      typeof snapshot.schemaVersion !== "number" ||
      typeof snapshot.snapshotSequence !== "number" ||
      !Array.isArray(snapshot.projects) ||
      !Array.isArray(snapshot.threads) ||
      !Array.isArray(snapshot.archivedThreads)
    ) {
      return null;
    }
    const origin = parsed.origin;
    if (origin !== undefined) {
      if (
        !isRecord(origin) ||
        typeof origin.serverVersion !== "string" ||
        (origin.databaseMigration !== null && typeof origin.databaseMigration !== "number") ||
        typeof origin.omitIdleSubagents !== "boolean" ||
        typeof origin.omitOlderSettled !== "boolean" ||
        typeof origin.snapshotAt !== "number"
      ) {
        return null;
      }
    }
    for (const row of snapshot.threads) {
      if (!reviveThreadRow(row)) return null;
    }
    for (const row of snapshot.archivedThreads) {
      if (!reviveThreadRow(row)) return null;
    }
    const result = (origin === undefined
      ? snapshot
      : { ...snapshot, origin }) as unknown as CachedShellSnapshot;
    return Option.some(result);
  } catch {
    return null;
  }
}

/**
 * Fast-path decoder for locally written `server-config.json` files: validates the small `settings`
 * object through Schema (so newly added defaults apply after app updates) and reuses the already
 * validated provider catalog directly. Falls back to full Schema decoding on any mismatch.
 */
function tryFastDecodeStoredServerConfig(
  raw: string,
  expectedEnvironmentId: EnvironmentId,
): Option.Option<ServerConfig> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.schemaVersion !== 1) return null;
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
    config.settings = decodeServerSettings(config.settings);
    return Option.some(config as unknown as ServerConfig);
  } catch {
    return null;
  }
}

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

function makeStoredServerConfigEncoder(yieldToIdle: Effect.Effect<void>) {
  const encodedProviders = new WeakMap<ServerProviders[number], EncodedProviders>();
  return Effect.fnUntraced(function* (stored: typeof StoredServerConfig.Type) {
    const providers: Array<EncodedProviders[number]> = [];
    // Config projections preserve unchanged provider references. Yield before encoding each miss.
    for (const provider of stored.config.providers) {
      let encoded = encodedProviders.get(provider);
      if (encoded === undefined) {
        yield* yieldToIdle;
        encoded = yield* encodeProvider([provider]);
        encodedProviders.set(provider, encoded);
      }
      providers.push(...encoded);
    }
    yield* yieldToIdle;
    return yield* encodeServerConfigEnvelope({
      ...stored,
      config: { ...stored.config, providers },
    });
  });
}

const THREAD_CACHE_COMPRESSION_MIN_CHARS = 1024;

/** Files under the app's cache directory, one folder per environment. */
export const cachePaths = {
  environment: (environmentId: EnvironmentId) => encodeURIComponent(environmentId),
  shell: (environmentId: EnvironmentId) => `${cachePaths.environment(environmentId)}/shell.json`,
  serverConfig: (environmentId: EnvironmentId) =>
    `${cachePaths.environment(environmentId)}/server-config.json`,
  thread: (environmentId: EnvironmentId, threadId: string) =>
    `${cachePaths.environment(environmentId)}/threads/${encodeURIComponent(threadId)}.json`,
};

interface NitroCacheFileBackend {
  readonly readCacheFile: (path: string) => Promise<string | undefined>;
  readonly writeCacheFile: (path: string, contents: string) => Promise<void>;
  readonly readCompressedCacheFile?: (path: string) => Promise<string | undefined>;
  readonly writeCompressedCacheFile?: (path: string, contents: string) => Promise<void>;
  readonly removeCacheFiles: (path: string) => Promise<void>;
}

/**
 * The shell, each thread's snapshot and the server config, as files. A thread opens from its
 * cached snapshot while the subscription catches up; the RN app keeps the same records in SQLite.
 */
export function makeNitroEnvironmentCacheStore(options: {
  readonly getBackend: () => NitroCacheFileBackend;
  readonly waitUntilIdle: Effect.Effect<void>;
  readonly waitForLaunch: Effect.Effect<void>;
  readonly onClearEnvironment?: (environmentId: EnvironmentId) => Promise<void>;
  readonly threadSaveDelayMs?: number;
}) {
  const { getBackend, waitUntilIdle, waitForLaunch, onClearEnvironment } = options;
  const threadSaveDelayMs = options.threadSaveDelayMs ?? 1200;
  const yieldToIdle = yieldToHostTimer.pipe(Effect.andThen(waitUntilIdle));
  // A native write can finish after its JS caller is interrupted. Queue removals behind it.
  const cacheIO = Semaphore.makeUnsafe(1).withPermits(1);

  const readFile = (path: string, operation: Operation) =>
    Effect.tryPromise({
      try: () => getBackend().readCacheFile(path),
      catch: persistenceError(operation),
    });
  const writeFile = (
    path: string,
    contents: string,
    operation: Operation,
    isCurrent: () => boolean,
  ) =>
    Effect.tryPromise({
      try: () => (isCurrent() ? getBackend().writeCacheFile(path, contents) : Promise.resolve()),
      catch: persistenceError(operation),
    }).pipe(Effect.uninterruptible, cacheIO);
  const removeFile = (path: string, operation: Operation) =>
    Effect.tryPromise({
      try: () => getBackend().removeCacheFiles(path),
      catch: persistenceError(operation),
    });
  // Keep a single path so a downgraded app's save or removal also replaces compressed data.
  const readThread = (path: string, operation: Operation) =>
    Effect.tryPromise({
      try: () => {
        const backend = getBackend();
        return backend.readCompressedCacheFile
          ? backend.readCompressedCacheFile(path)
          : backend.readCacheFile(path);
      },
      catch: persistenceError(operation),
    });
  const writeThread = (path: string, payload: string) =>
    Effect.tryPromise({
      try: () => {
        const backend = getBackend();
        return payload.length >= THREAD_CACHE_COMPRESSION_MIN_CHARS &&
          backend.readCompressedCacheFile &&
          backend.writeCompressedCacheFile
          ? backend.writeCompressedCacheFile(path, payload)
          : backend.writeCacheFile(path, payload);
      },
      catch: persistenceError("save-thread"),
    });

  const encodeShell = makeStoredShellSnapshotEncoder({
    rowsPerChunk: 8,
    yieldToHost: yieldToIdle,
  });
  const encodeStoredServerConfig = makeStoredServerConfigEncoder(yieldToIdle);
  const encodeThread = makeStoredThreadSnapshotEncoder({
    format: "compact",
    yieldToHost: yieldToIdle,
  });
  const cacheWrites = makeCacheWriteOrder();

  return Persistence.EnvironmentCacheStore.of({
    loadShell: Effect.fn("NitroCache.loadShell")((environmentId) =>
      readFile(cachePaths.shell(environmentId), "load-shell").pipe(
        Effect.flatMap((raw) => {
          if (raw === undefined) return Effect.succeedNone;
          const fast = tryFastDecodeStoredShell(raw, environmentId);
          if (fast !== null) return Effect.succeed(fast);
          return decodeOrDiscardOrchestrationCache(
            decodeStoredShellSnapshot(raw).pipe(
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
            removeFile(cachePaths.shell(environmentId), "load-shell"),
          );
        }),
      ),
    ),
    saveShell: Effect.fn("NitroCache.saveShell")(function* (environmentId, snapshot, origin) {
      const isCurrent = cacheWrites.untilCleared(environmentId);
      yield* waitForLaunch;
      yield* waitUntilIdle;
      const encoded = yield* encodeShell({
        schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
        environmentId,
        snapshot,
        ...(origin === undefined ? {} : { origin }),
      }).pipe(Effect.mapError(persistenceError("save-shell")));
      yield* writeFile(cachePaths.shell(environmentId), encoded, "save-shell", isCurrent);
    }),
    loadThread: Effect.fn("NitroCache.loadThread")(function* (environmentId, threadId) {
      const path = cachePaths.thread(environmentId, threadId);
      const raw = yield* readThread(path, "load-thread");
      if (raw === undefined) return Option.none();
      return yield* decodeOrDiscardOrchestrationCache(
        decodeStoredThreadSnapshot(raw).pipe(
          Effect.map((stored) =>
            stored.environmentId === environmentId && stored.threadId === threadId
              ? Option.some(stored.snapshot)
              : Option.none(),
          ),
        ),
        removeFile(path, "load-thread").pipe(Effect.uninterruptible),
      );
    }, cacheIO),
    saveThread: Effect.fn("NitroCache.saveThread")(function* (environmentId, snapshot) {
      const threadId = snapshot.projection.thread.id;
      yield* cacheWrites.saveThread(environmentId, threadId, (isLatest) =>
        Effect.gen(function* () {
          // Let thread open and live delta bursts settle before Schema-encoding large projections.
          if (threadSaveDelayMs > 0) yield* Effect.sleep(`${threadSaveDelayMs} millis`);
          if (!isLatest()) return;
          yield* waitUntilIdle;
          if (!isLatest()) return;
          const encoded = yield* encodeThread({ environmentId, threadId, snapshot }).pipe(
            Effect.mapError(persistenceError("save-thread")),
          );
          if (!isLatest()) return;
          const path = cachePaths.thread(environmentId, threadId);
          yield* Effect.suspend(() => {
            if (!isLatest()) return Effect.void;
            return Option.isNone(encoded)
              ? removeFile(path, "save-thread")
              : writeThread(path, encoded.value);
          }).pipe(Effect.uninterruptible, cacheIO);
        }),
      );
    }),
    saveThreadIfNewer: Effect.fn("NitroCache.saveThreadIfNewer")(
      function* (environmentId, snapshot, stillWanted) {
        const wanted = cacheWrites.untilCleared(environmentId, stillWanted);
        const threadId = snapshot.projection.thread.id;
        yield* waitUntilIdle;
        if (!wanted()) return false;
        const encoded = yield* encodeThread({ environmentId, threadId, snapshot }).pipe(
          Effect.mapError(persistenceError("save-thread")),
        );
        if (Option.isNone(encoded)) return false;
        const path = cachePaths.thread(environmentId, threadId);
        return yield* Effect.gen(function* () {
          const stored = yield* readThread(path, "save-thread");
          if (!wanted() || !storedThreadIsOlderThan(stored, snapshot.snapshotSequence))
            return false;
          yield* writeThread(path, encoded.value).pipe(Effect.uninterruptible);
          return true;
        }).pipe(cacheIO);
      },
    ),
    removeThread: Effect.fn("NitroCache.removeThread")((environmentId, threadId) => {
      cacheWrites.removeThread(environmentId, threadId);
      return removeFile(cachePaths.thread(environmentId, threadId), "remove-thread").pipe(
        Effect.uninterruptible,
        cacheIO,
      );
    }),
    loadServerConfig: Effect.fn("NitroCache.loadServerConfig")((environmentId) =>
      readFile(cachePaths.serverConfig(environmentId), "load-server-config").pipe(
        Effect.flatMap((raw) => {
          if (raw === undefined) return Effect.succeedNone;
          const fast = tryFastDecodeStoredServerConfig(raw, environmentId);
          if (fast !== null) return Effect.succeed(fast);
          return decodeOrDiscardOrchestrationCache(
            decodeStoredServerConfig(raw).pipe(
              Effect.map((stored) =>
                stored.environmentId === environmentId ? Option.some(stored.config) : Option.none(),
              ),
            ),
            removeFile(cachePaths.serverConfig(environmentId), "load-server-config"),
          );
        }),
      ),
    ),
    saveServerConfig: Effect.fn("NitroCache.saveServerConfig")(function* (environmentId, config) {
      const isCurrent = cacheWrites.untilCleared(environmentId);
      yield* waitForLaunch;
      yield* waitUntilIdle;
      const encoded = yield* encodeStoredServerConfig({
        schemaVersion: 1,
        environmentId,
        config,
      }).pipe(Effect.mapError(persistenceError("save-server-config")));
      yield* writeFile(
        cachePaths.serverConfig(environmentId),
        encoded,
        "save-server-config",
        isCurrent,
      );
    }),
    // The trial has no git UI, so refs are never cached.
    loadVcsRefs: Effect.fn("NitroCache.loadVcsRefs")(() => Effect.succeedNone),
    saveVcsRefs: Effect.fn("NitroCache.saveVcsRefs")(() => Effect.void),
    removeVcsRefs: Effect.fn("NitroCache.removeVcsRefs")(() => Effect.void),
    clearVcsRefs: Effect.fn("NitroCache.clearVcsRefs")(() => Effect.void),
    clear: Effect.fn("NitroCache.clear")(function* (environmentId) {
      cacheWrites.clearEnvironment(environmentId);
      if (onClearEnvironment) yield* Effect.promise(() => onClearEnvironment(environmentId));
      yield* removeFile(cachePaths.environment(environmentId), "clear-environment").pipe(
        Effect.uninterruptible,
        cacheIO,
      );
    }),
  });
}
