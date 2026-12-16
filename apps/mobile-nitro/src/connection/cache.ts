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
import { ServerSettingsFullWire } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { t3Platform } from "../platform/native.ts";
import { onLiveThreadShellDrawn } from "../platform/startupTrace.ts";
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

// Keep initial cache persistence off the cold-launch critical path while environments are still connecting.
const waitForLaunchSettled = Effect.callback<void>((resume) => {
  const stop = onLiveThreadShellDrawn(() => resume(Effect.void));
  return Effect.sync(stop);
}).pipe(Effect.timeoutOption("3 seconds"), Effect.asVoid);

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
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettingsFullWire);

type CachedShellSnapshot = Persistence.CachedShellSnapshot;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function reviveUtc(value: unknown): DateTime.Utc | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : DateTime.makeUnsafe(ms);
}

// Reads each timestamp by name rather than row[key] over a list of keys: Hermes caches named property
// lookups, which makes reviving a cached shell about a fifth faster.
function reviveThreadRow(row: unknown): boolean {
  if (!isRecord(row) || typeof row.id !== "string" || typeof row.projectId !== "string") {
    return false;
  }
  const createdAt = reviveUtc(row.createdAt);
  if (createdAt === null) return false;
  row.createdAt = createdAt;
  const updatedAt = reviveUtc(row.updatedAt);
  if (updatedAt === null) return false;
  row.updatedAt = updatedAt;
  if (row.latestRunRequestedAt !== undefined && row.latestRunRequestedAt !== null) {
    const date = reviveUtc(row.latestRunRequestedAt);
    if (date === null) return false;
    row.latestRunRequestedAt = date;
  }
  if (row.latestRunStartedAt !== undefined && row.latestRunStartedAt !== null) {
    const date = reviveUtc(row.latestRunStartedAt);
    if (date === null) return false;
    row.latestRunStartedAt = date;
  }
  if (row.latestRunCompletedAt !== undefined && row.latestRunCompletedAt !== null) {
    const date = reviveUtc(row.latestRunCompletedAt);
    if (date === null) return false;
    row.latestRunCompletedAt = date;
  }
  if (row.activityRunStartedAt !== undefined && row.activityRunStartedAt !== null) {
    const date = reviveUtc(row.activityRunStartedAt);
    if (date === null) return false;
    row.activityRunStartedAt = date;
  }
  if (row.latestUserMessageAt !== undefined && row.latestUserMessageAt !== null) {
    const date = reviveUtc(row.latestUserMessageAt);
    if (date === null) return false;
    row.latestUserMessageAt = date;
  }
  if (row.latestUserAuthoredMessageAt !== undefined && row.latestUserAuthoredMessageAt !== null) {
    const date = reviveUtc(row.latestUserAuthoredMessageAt);
    if (date === null) return false;
    row.latestUserAuthoredMessageAt = date;
  }
  if (row.archivedAt !== undefined && row.archivedAt !== null) {
    const date = reviveUtc(row.archivedAt);
    if (date === null) return false;
    row.archivedAt = date;
  }
  if (row.settledAt !== undefined && row.settledAt !== null) {
    const date = reviveUtc(row.settledAt);
    if (date === null) return false;
    row.settledAt = date;
  }
  if (row.unsettledAt !== undefined && row.unsettledAt !== null) {
    const date = reviveUtc(row.unsettledAt);
    if (date === null) return false;
    row.unsettledAt = date;
  }
  if (row.snoozedUntil !== undefined && row.snoozedUntil !== null) {
    const date = reviveUtc(row.snoozedUntil);
    if (date === null) return false;
    row.snoozedUntil = date;
  }
  if (row.snoozedAt !== undefined && row.snoozedAt !== null) {
    const date = reviveUtc(row.snoozedAt);
    if (date === null) return false;
    row.snoozedAt = date;
  }
  if (row.pinnedAt !== undefined && row.pinnedAt !== null) {
    const date = reviveUtc(row.pinnedAt);
    if (date === null) return false;
    row.pinnedAt = date;
  }
  if (row.autoSettleDisabledAt !== undefined && row.autoSettleDisabledAt !== null) {
    const date = reviveUtc(row.autoSettleDisabledAt);
    if (date === null) return false;
    row.autoSettleDisabledAt = date;
  }
  if (row.activeOrderAt !== undefined && row.activeOrderAt !== null) {
    const date = reviveUtc(row.activeOrderAt);
    if (date === null) return false;
    row.activeOrderAt = date;
  }
  if (row.lastVisitedAt !== undefined && row.lastVisitedAt !== null) {
    const date = reviveUtc(row.lastVisitedAt);
    if (date === null) return false;
    row.lastVisitedAt = date;
  }
  if (row.deletedAt !== undefined && row.deletedAt !== null) {
    const date = reviveUtc(row.deletedAt);
    if (date === null) return false;
    row.deletedAt = date;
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
            remove(input.path, input.operation),
          ),
    ),
  );

/**
 * The shell, each thread's snapshot and the server config, as files. A thread opens from its
 * cached snapshot while the subscription catches up; the RN app keeps the same records in SQLite.
 */
export const layer = Layer.sync(Persistence.EnvironmentCacheStore, () => {
  const encodeShell = makeStoredShellSnapshotEncoder({
    rowsPerChunk: 8,
    yieldToHost: yieldToScrollIdle,
  });
  const encodeStoredServerConfig = makeStoredServerConfigEncoder();
  const encodeThread = makeStoredThreadSnapshotEncoder({
    format: "compact",
    yieldToHost: yieldToScrollIdle,
  });
  const threadWriteOrder = makeThreadCacheWriteOrder();
  return Persistence.EnvironmentCacheStore.of({
    loadShell: Effect.fn("NitroCache.loadShell")((environmentId) =>
      read(paths.shell(environmentId), "load-shell").pipe(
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
            remove(paths.shell(environmentId), "load-shell"),
          );
        }),
      ),
    ),
    saveShell: Effect.fn("NitroCache.saveShell")(function* (environmentId, snapshot, origin) {
      yield* waitForLaunchSettled;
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
      yield* threadWriteOrder.save(environmentId, threadId, (isLatest) =>
        Effect.gen(function* () {
          // Let thread open and live delta bursts settle before Schema-encoding large projections.
          yield* Effect.sleep("1200 millis");
          if (!isLatest()) return;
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
        }),
      );
    }),
    removeThread: Effect.fn("NitroCache.removeThread")((environmentId, threadId) => {
      threadWriteOrder.removeThread(environmentId, threadId);
      return remove(paths.thread(environmentId, threadId), "remove-thread");
    }),
    loadServerConfig: Effect.fn("NitroCache.loadServerConfig")((environmentId) =>
      read(paths.serverConfig(environmentId), "load-server-config").pipe(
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
            remove(paths.serverConfig(environmentId), "load-server-config"),
          );
        }),
      ),
    ),
    saveServerConfig: Effect.fn("NitroCache.saveServerConfig")(function* (environmentId, config) {
      yield* waitForLaunchSettled;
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
});
