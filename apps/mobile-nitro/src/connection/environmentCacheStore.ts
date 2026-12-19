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
import { decodeStoredShellSnapshot } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ServerConfig, ServerProviders } from "@t3tools/contracts";
import { ServerSettingsFullWire } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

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
  threadCompressed: (environmentId: EnvironmentId, threadId: string) =>
    `${cachePaths.environment(environmentId)}/threads/${encodeURIComponent(threadId)}.json.t3c`,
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
  readonly onClearEnvironment?: (environmentId: EnvironmentId) => void;
  readonly threadSaveDelayMs?: number;
}) {
  const { getBackend, waitUntilIdle, waitForLaunch, onClearEnvironment } = options;
  const threadSaveDelayMs = options.threadSaveDelayMs ?? 1200;
  const yieldToIdle = yieldToHostTimer.pipe(Effect.andThen(waitUntilIdle));

  const readFile = (path: string, operation: Operation) =>
    Effect.tryPromise({
      try: () => getBackend().readCacheFile(path),
      catch: persistenceError(operation),
    });
  const writeFile = (path: string, contents: string, operation: Operation) =>
    Effect.tryPromise({
      try: () => getBackend().writeCacheFile(path, contents),
      catch: persistenceError(operation),
    });
  const removeFile = (path: string, operation: Operation) =>
    Effect.tryPromise({
      try: () => getBackend().removeCacheFiles(path),
      catch: persistenceError(operation),
    });
  const loadFileRecord = <A, B, E>(input: {
    readonly path: string;
    readonly operation: Operation;
    readonly decode: (raw: string) => Effect.Effect<A, E>;
    readonly select: (value: A) => Option.Option<B>;
  }) =>
    readFile(input.path, input.operation).pipe(
      Effect.flatMap((raw) =>
        raw === undefined
          ? Effect.succeedNone
          : decodeOrDiscardOrchestrationCache(
              input.decode(raw).pipe(Effect.map(input.select)),
              removeFile(input.path, input.operation),
            ),
      ),
    );

  const encodeShell = makeStoredShellSnapshotEncoder({
    rowsPerChunk: 8,
    yieldToHost: yieldToIdle,
  });
  const encodeStoredServerConfig = makeStoredServerConfigEncoder(yieldToIdle);
  const encodeThread = makeStoredThreadSnapshotEncoder({
    format: "compact",
    yieldToHost: yieldToIdle,
  });
  const threadWriteOrder = makeThreadCacheWriteOrder();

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
      yield* waitForLaunch;
      yield* waitUntilIdle;
      const encoded = yield* encodeShell({
        schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
        environmentId,
        snapshot,
        ...(origin === undefined ? {} : { origin }),
      }).pipe(Effect.mapError(persistenceError("save-shell")));
      yield* writeFile(cachePaths.shell(environmentId), encoded, "save-shell");
    }),
    loadThread: Effect.fn("NitroCache.loadThread")(function* (environmentId, threadId) {
      const compressedPath = cachePaths.threadCompressed(environmentId, threadId);
      const legacyPath = cachePaths.thread(environmentId, threadId);
      const select = (stored: Effect.Success<ReturnType<typeof decodeStoredThreadSnapshot>>) =>
        stored.environmentId === environmentId && stored.threadId === threadId
          ? Option.some(stored.snapshot)
          : Option.none();
      const backend = getBackend();
      if (typeof backend.readCompressedCacheFile === "function") {
        const readCompressed = backend.readCompressedCacheFile;
        const compressedResult = yield* Effect.tryPromise({
          try: () => readCompressed(compressedPath),
          catch: persistenceError("load-thread"),
        }).pipe(
          Effect.map((raw) => ({ _tag: "Ok" as const, raw })),
          Effect.catch(() =>
            removeFile(compressedPath, "load-thread").pipe(
              Effect.ignore,
              Effect.as({ _tag: "Corrupt" as const }),
            ),
          ),
        );
        if (compressedResult._tag === "Corrupt") return Option.none();
        if (compressedResult.raw !== undefined) {
          return yield* decodeOrDiscardOrchestrationCache(
            decodeStoredThreadSnapshot(compressedResult.raw).pipe(Effect.map(select)),
            removeFile(compressedPath, "load-thread"),
          );
        }
      }
      return yield* loadFileRecord({
        path: legacyPath,
        operation: "load-thread",
        decode: decodeStoredThreadSnapshot,
        select,
      });
    }),
    saveThread: Effect.fn("NitroCache.saveThread")(function* (environmentId, snapshot) {
      const threadId = snapshot.projection.thread.id;
      yield* threadWriteOrder.save(environmentId, threadId, (isLatest) =>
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
          const compressedPath = cachePaths.threadCompressed(environmentId, threadId);
          const legacyPath = cachePaths.thread(environmentId, threadId);
          // A thread now too large to keep must not reopen from an older copy.
          if (Option.isNone(encoded)) {
            yield* removeFile(compressedPath, "save-thread");
            yield* removeFile(legacyPath, "save-thread");
            return;
          }
          const backend = getBackend();
          if (
            encoded.value.length >= THREAD_CACHE_COMPRESSION_MIN_CHARS &&
            typeof backend.writeCompressedCacheFile === "function"
          ) {
            const writeCompressed = backend.writeCompressedCacheFile;
            yield* Effect.tryPromise({
              try: () => writeCompressed(compressedPath, encoded.value),
              catch: persistenceError("save-thread"),
            });
            yield* removeFile(legacyPath, "save-thread").pipe(Effect.ignore);
          } else {
            yield* writeFile(legacyPath, encoded.value, "save-thread");
            yield* removeFile(compressedPath, "save-thread").pipe(Effect.ignore);
          }
        }),
      );
    }),
    removeThread: Effect.fn("NitroCache.removeThread")(function* (environmentId, threadId) {
      threadWriteOrder.removeThread(environmentId, threadId);
      yield* removeFile(cachePaths.threadCompressed(environmentId, threadId), "remove-thread");
      yield* removeFile(cachePaths.thread(environmentId, threadId), "remove-thread");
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
      yield* waitForLaunch;
      yield* waitUntilIdle;
      const encoded = yield* encodeStoredServerConfig({
        schemaVersion: 1,
        environmentId,
        config,
      }).pipe(Effect.mapError(persistenceError("save-server-config")));
      yield* writeFile(cachePaths.serverConfig(environmentId), encoded, "save-server-config");
    }),
    // The trial has no git UI, so refs are never cached.
    loadVcsRefs: Effect.fn("NitroCache.loadVcsRefs")(() => Effect.succeedNone),
    saveVcsRefs: Effect.fn("NitroCache.saveVcsRefs")(() => Effect.void),
    removeVcsRefs: Effect.fn("NitroCache.removeVcsRefs")(() => Effect.void),
    clearVcsRefs: Effect.fn("NitroCache.clearVcsRefs")(() => Effect.void),
    clear: Effect.fn("NitroCache.clear")((environmentId) => {
      threadWriteOrder.clearEnvironment(environmentId);
      onClearEnvironment?.(environmentId);
      return removeFile(cachePaths.environment(environmentId), "clear-environment");
    }),
  });
}
