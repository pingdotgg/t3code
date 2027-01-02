import {
  ORCHESTRATION_CACHE_SCHEMA_VERSION,
  COMPACT_THREAD_CACHE_SCHEMA_VERSION,
  decodeStoredServerConfig,
  HOME_SHELL_VERSION,
  HostYield,
  isServerConfigDigest,
  decodeStoredThreadSnapshot,
  Persistence,
  readHomeShell,
  StoredServerConfig,
  storedServerConfig,
  makeSharedServerConfigs,
  makeStoredShellSnapshotEncoder,
  makeStoredThreadSnapshotEncoder,
  makeThreadCacheWriteOrder,
  storedThreadIsOlderThan,
  writeHomeShell,
} from "@t3tools/client-runtime/platform";
import { safeErrorLogAttributes } from "@t3tools/client-runtime/errors";
import { decodeStoredShellSnapshot } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import { VcsListRefsResult } from "@t3tools/contracts/git";
import { ServerProviders } from "@t3tools/contracts/server";
import { ServerSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { compressText } from "../native/textCompression";
import * as MobileDatabase from "../persistence/mobile-database";
import { yieldToRenders } from "../lib/fiberScheduling";
import { whenLaunchPainted } from "../lib/launchPaintGate";
import { waitUntilScrollIdle } from "../lib/list-scroll-activity";
import {
  attachProjectFaviconDatabase,
  projectFaviconDatabaseCache,
} from "../lib/projectFaviconDatabaseCache";

const yieldToScrollIdle = yieldToRenders.pipe(Effect.andThen(waitUntilScrollIdle));
// Only saves wait until scrolling stops, not everything that yields.
const encodeWhileIdle = Effect.provideService(HostYield, yieldToScrollIdle);

const SERVER_CONFIG_CACHE_SCHEMA_VERSION = 1;
/** Shells stored without a home row, as by an older app version, get one once the launch is over. */
const ADD_HOME_ROW_AFTER = "10 seconds";
const VCS_REFS_CACHE_SCHEMA_VERSION = 1;

const StoredVcsRefs = Schema.Struct({
  schemaVersion: Schema.Literal(VCS_REFS_CACHE_SCHEMA_VERSION),
  environmentId: Schema.String,
  cwd: Schema.String,
  refs: VcsListRefsResult,
});

const { hideTaggedThreads, hiddenThreadTags, threadGroupsEnabled, snoozePresets } =
  ServerSettings.fields;
const ListSettings = Schema.Struct({
  hideTaggedThreads,
  hiddenThreadTags,
  threadGroupsEnabled,
  snoozePresets,
});
type ListSettings = typeof ListSettings.Type;
const decodeListSettings = Schema.decodeUnknownSync(ListSettings);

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

/** Environments that have a home row, or get one shortly. */
const storedHomeRows = new Set<EnvironmentId>();

/** What a list needs before an environment's full shell and config are read. */
export interface HomeShell {
  readonly snapshot: Persistence.CachedShellSnapshot;
  readonly settings: ListSettings;
  readonly configDigest: string | null;
}

/** Null for an environment that has no shell stored, which is as good as read. */
export type HomeShells = ReadonlyMap<EnvironmentId, HomeShell | null>;

/**
 * The list rows each environment's shell had when it was last saved, with the settings that say
 * which of them to hide. Blocks the JS thread for one small query, so that the first screen can
 * draw them without waiting for the full shells.
 */
export function readHomeShells(
  environmentIds: ReadonlyArray<EnvironmentId>,
  readRows: typeof MobileDatabase.readHomeRowsSync = MobileDatabase.readHomeRowsSync,
): HomeShells {
  const { rows, withoutShell } = readRows(
    environmentIds,
    HOME_SHELL_VERSION,
    SERVER_CONFIG_CACHE_SCHEMA_VERSION,
  );
  const shells = new Map<EnvironmentId, HomeShell | null>(withoutShell.map((id) => [id, null]));
  for (const { environmentId, payload, listSettings, configDigest } of rows) {
    try {
      const [hideTaggedThreads, hiddenThreadTags, threadGroupsEnabled, snoozePresets] =
        JSON.parse(listSettings);
      shells.set(environmentId, {
        snapshot: readHomeShell(payload),
        settings: decodeListSettings({
          hideTaggedThreads: hideTaggedThreads ?? undefined,
          hiddenThreadTags: hiddenThreadTags ?? undefined,
          threadGroupsEnabled: threadGroupsEnabled ?? undefined,
          snoozePresets: snoozePresets ?? undefined,
        }),
        configDigest: isServerConfigDigest(configDigest) ? configDigest : null,
      });
      storedHomeRows.add(environmentId);
    } catch {
      // The full shell still loads, and this row is then written again.
    }
  }
  return shells;
}

/** What startup read. Each stands for what is stored while nothing was written or cleared since. */
const startupShells = new Map<EnvironmentId, Persistence.CachedShellSnapshot | null>();
const startupConfigDigests = new Map<EnvironmentId, string>();
let startupRead: Promise<void> = Promise.resolve();

/**
 * For a startup that is about to read the home shells: until it hands them to the returned
 * function, which it always must, the store waits for them in place of reading the full caches.
 */
export function expectHomeShells(): (shells: HomeShells) => void {
  let end = () => {};
  startupRead = new Promise((resolve) => {
    end = resolve;
  });
  return (shells) => {
    for (const [environmentId, home] of shells) {
      startupShells.set(environmentId, home?.snapshot ?? null);
      if (home && home.configDigest !== null)
        startupConfigDigests.set(environmentId, home.configDigest);
    }
    end();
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
  readonly select: (value: A, updatedAt: number) => Option.Option<B>;
}): Effect.Effect<Option.Option<B>, Persistence.ConnectionPersistenceError> {
  return input.database.loadCacheRow(input.environmentId, input.kind, input.cacheKey).pipe(
    Effect.mapError(mapDatabaseError(input.operation)),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(Option.none<B>()),
        onSome: ({ payload, updatedAt }) =>
          input.decode(payload).pipe(
            Effect.map((value) => input.select(value, updatedAt)),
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

export const make = Effect.fn("MobileEnvironmentCacheStore.make")(function* (
  /** Resolves when a launch has shown its live rows, for reads that those must not wait for. */
  launchFresh: () => Promise<void>,
  compress: (text: string) => Promise<string | Uint8Array> = compressText,
) {
  const database = yield* MobileDatabase.MobileDatabase;
  attachProjectFaviconDatabase(database, launchFresh);
  // A list asks for its icons itself once it is there. Reading them all before that held up the app.
  void launchFresh().then(() => projectFaviconDatabaseCache.hydrate());
  const encodeShell = makeStoredShellSnapshotEncoder();
  const encodeStoredShellSnapshot = (stored: Parameters<typeof encodeShell>[0]) =>
    encodeShell(stored).pipe(encodeWhileIdle);
  const encodeStoredServerConfig = makeStoredServerConfigEncoder();
  const serverConfigs = makeSharedServerConfigs<Persistence.ConnectionPersistenceError>(
    (environmentId) => database.cacheRevision(environmentId, "server-config"),
    database.clearCount,
  );
  const startupConfigDigest = (environmentId: EnvironmentId) =>
    database.cacheRevision(environmentId, "server-config") === 0
      ? startupConfigDigests.get(environmentId)
      : undefined;
  const loadStoredShell = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    return yield* loadDecodedCache({
      database,
      environmentId,
      kind: "shell",
      cacheKey: "snapshot",
      operation: "load-shell",
      decode: decodeStoredShellSnapshot,
      select: (stored, updatedAt) =>
        stored.environmentId === environmentId
          ? Option.some({
              updatedAt,
              shell:
                stored.origin === undefined
                  ? stored.snapshot
                  : { ...stored.snapshot, origin: stored.origin },
            })
          : Option.none(),
    });
  });
  // One machine at a time, so that the list can be scrolled and tapped in between.
  const fullShellReads = yield* Semaphore.make(1);
  const loadFullShell = (environmentId: EnvironmentId) =>
    Effect.promise(launchFresh).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          yield* yieldToScrollIdle;
          const loaded = yield* loadStoredShell(environmentId);
          if (Option.isNone(loaded)) return Option.none<OrchestrationV2ShellSnapshot>();
          const { loadPullRequests, ...shell }: Persistence.CachedShellSnapshot =
            loaded.value.shell;
          if (loadPullRequests === undefined) return Option.some(shell);
          const links = yield* loadPullRequests;
          const threads = shell.threads.map((thread) => {
            const pullRequests = links.get(thread.id);
            return pullRequests === undefined ? thread : { ...thread, pullRequests };
          });
          return Option.some<OrchestrationV2ShellSnapshot>({ ...shell, threads });
        }).pipe(fullShellReads.withPermit),
      ),
      Effect.catch((error) =>
        Effect.logWarning("Could not read the full environment shell.").pipe(
          Effect.annotateLogs({ environmentId, ...safeErrorLogAttributes(error) }),
          Effect.as(Option.none<OrchestrationV2ShellSnapshot>()),
        ),
      ),
    );
  const encodeThreadText = makeStoredThreadSnapshotEncoder({ format: "compact" });
  const packThread = (text: string) =>
    Effect.tryPromise({
      try: () => compress(text),
      catch: (cause) => persistenceError("save-thread", cause),
    });
  const encodeStoredThreadSnapshot = (stored: Parameters<typeof encodeThreadText>[0]) =>
    encodeThreadText(stored).pipe(
      encodeWhileIdle,
      Effect.flatMap((text) => Effect.transposeOption(Option.map(text, packThread))),
    );
  const threadWriteOrder = makeThreadCacheWriteOrder();
  const addHomeRow = Effect.fn("MobileEnvironmentCache.addHomeRow")(function* (
    environmentId: EnvironmentId,
    snapshot: Persistence.CachedShellSnapshot,
    updatedAt: number,
    revision: number,
  ) {
    yield* Effect.sleep(ADD_HOME_ROW_AFTER);
    yield* waitUntilScrollIdle;
    yield* database.addHomeRow(
      environmentId,
      HOME_SHELL_VERSION,
      writeHomeShell(snapshot),
      updatedAt,
      revision,
    );
  });
  const store = Persistence.EnvironmentCacheStore.of({
    loadShell: Effect.fn("MobileEnvironmentCache.loadShell")(function* (environmentId) {
      yield* Effect.promise(() => startupRead);
      // The connection asks for it next, so it joins the query for the shells. At a launch it is
      // decoded only after the first frame, and is then there.
      database.readAhead(environmentId, "server-config", "config");
      const rows = startupShells.get(environmentId);
      startupShells.delete(environmentId);
      if (rows !== undefined && database.cacheRevision(environmentId, "shell") === 0) {
        return rows === null
          ? Option.none<Persistence.CachedShellSnapshot>()
          : Option.some<Persistence.CachedShellSnapshot>({
              ...rows,
              loadFull: loadFullShell(environmentId),
            });
      }
      const revision = database.cacheRevision(environmentId, "shell");
      const loaded = yield* loadStoredShell(environmentId);
      if (Option.isSome(loaded) && !storedHomeRows.has(environmentId)) {
        storedHomeRows.add(environmentId);
        yield* addHomeRow(environmentId, loaded.value.shell, loaded.value.updatedAt, revision).pipe(
          Effect.ignore,
          Effect.forkDetach,
        );
      }
      return Option.map(loaded, ({ shell }) => shell);
    }),
    saveShell: Effect.fn("MobileEnvironmentCache.saveShell")(
      function* (environmentId, snapshot, origin) {
        const clearsBefore = database.clearCount(environmentId);
        yield* waitUntilScrollIdle;
        const payload = yield* encodeStoredShellSnapshot({
          schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
          environmentId,
          snapshot,
          ...(origin === undefined ? {} : { origin }),
        }).pipe(Effect.mapError((cause) => persistenceError("save-shell", cause)));
        yield* yieldToScrollIdle;
        // One write, so the next launch never draws rows that its shell does not have.
        yield* database
          .saveCaches(
            environmentId,
            [
              {
                kind: "shell",
                cacheKey: "snapshot",
                schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
                payload,
              },
              {
                kind: "shell",
                cacheKey: MobileDatabase.HOME_KEY,
                schemaVersion: HOME_SHELL_VERSION,
                payload: writeHomeShell(origin === undefined ? snapshot : { ...snapshot, origin }),
              },
            ],
            clearsBefore,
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
        }),
      );
    }),
    saveThreadIfNewer: Effect.fn("MobileEnvironmentCache.saveThreadIfNewer")(
      function* (environmentId, snapshot, wanted) {
        const threadId = snapshot.projection.thread.id;
        yield* waitUntilScrollIdle;
        if (!wanted()) return false;
        const payload = yield* encodeStoredThreadSnapshot({
          environmentId,
          threadId,
          snapshot,
        }).pipe(Effect.mapError((cause) => persistenceError("save-thread", cause)));
        if (Option.isNone(payload)) return false;
        const stored = yield* database
          .loadCache(environmentId, "thread", threadId)
          .pipe(Effect.mapError(mapDatabaseError("save-thread")));
        // This app is the store's only writer, and `wanted` rules out its own readers.
        if (!wanted() || !storedThreadIsOlderThan(Option.getOrUndefined(stored), snapshot))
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
    loadServerConfig: Effect.fn("MobileEnvironmentCache.loadServerConfig")(
      function* (environmentId) {
        yield* Effect.promise(() => startupRead);
        // The home row has the settings that the first frame needs, and the connection its digest.
        // All of them then load at once: a turn for each waits behind the redraws of a busy launch,
        // which took over a second on a slow phone.
        if (startupConfigDigest(environmentId) !== undefined) {
          yield* Effect.promise(whenLaunchPainted);
        }
        return yield* serverConfigs.load(
          environmentId,
          loadDecodedCache({
            database,
            environmentId,
            kind: "server-config",
            cacheKey: "config",
            operation: "load-server-config",
            decode: (raw) => decodeStoredServerConfig(raw, environmentId),
            select: (config) => config,
          }),
        );
      },
    ),
    knownServerConfig: Effect.fn("MobileEnvironmentCache.knownServerConfig")(
      function* (environmentId) {
        yield* Effect.promise(() => startupRead);
        const sent = serverConfigs.known(environmentId);
        if (sent !== undefined) return sent;
        const digest = startupConfigDigest(environmentId);
        return digest === undefined
          ? undefined
          : { digest, load: store.loadServerConfig(environmentId) };
      },
    ),
    keepServerConfigs: serverConfigs.keep,
    saveServerConfig: Effect.fn("MobileEnvironmentCache.saveServerConfig")(
      function* (environmentId, config) {
        // An environment that is removed flushes its config, which can wait here past the removal.
        const clearsBefore = database.clearCount(environmentId);
        yield* waitUntilScrollIdle;
        const payload = yield* encodeStoredServerConfig(
          storedServerConfig(environmentId, config, serverConfigs.last(environmentId)),
        ).pipe(Effect.mapError((cause) => persistenceError("save-server-config", cause)));
        yield* waitUntilScrollIdle;
        yield* serverConfigs.save(
          environmentId,
          config,
          database
            .saveCaches(
              environmentId,
              [
                {
                  kind: "server-config",
                  cacheKey: "config",
                  schemaVersion: SERVER_CONFIG_CACHE_SCHEMA_VERSION,
                  payload,
                },
              ],
              clearsBefore,
            )
            .pipe(Effect.mapError(mapDatabaseError("save-server-config"))),
        );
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
      serverConfigs.forget(environmentId);
      return Effect.promise(() => projectFaviconDatabaseCache.clearEnvironment(environmentId)).pipe(
        Effect.andThen(database.clearEnvironmentCache(environmentId)),
        Effect.mapError(mapDatabaseError("clear-environment")),
      );
    }),
  });
  return store;
});

export const layer = (launchFresh: () => Promise<void>) =>
  Layer.effect(Persistence.EnvironmentCacheStore, make(launchFresh));
