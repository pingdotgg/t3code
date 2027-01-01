import {
  ORCHESTRATION_CACHE_SCHEMA_VERSION,
  COMPACT_THREAD_CACHE_SCHEMA_VERSION,
  decodeStoredServerConfig,
  decodeStoredThreadSnapshot,
  Persistence,
  StoredServerConfig,
  storedServerConfig,
  makeSharedServerConfigs,
  makeStoredShellSnapshotEncoder,
  makeStoredThreadSnapshotEncoder,
  makeThreadCacheWriteOrder,
  storedThreadIsOlderThan,
  yieldToHostTimer,
} from "@t3tools/client-runtime/platform";
import { decodeStoredShellSnapshot } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import { VcsListRefsResult } from "@t3tools/contracts/git";
import { ServerProviders } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { compressText } from "../native/textCompression";
import * as MobileDatabase from "../persistence/mobile-database";
import { waitUntilScrollIdle } from "../lib/list-scroll-activity";
import {
  attachProjectFaviconDatabase,
  projectFaviconDatabaseCache,
} from "../lib/projectFaviconDatabaseCache";
import { HOME_SHELL_VERSION, readHomeShell, writeHomeShell } from "./home-shell-row";

const yieldToScrollIdle = yieldToHostTimer.pipe(Effect.andThen(waitUntilScrollIdle));

const SERVER_CONFIG_CACHE_SCHEMA_VERSION = 1;
/** Shells cached before home rows existed get theirs once the launch is over. */
const ADD_HOME_SHELL_AFTER = "10 seconds";
const VCS_REFS_CACHE_SCHEMA_VERSION = 1;

const StoredVcsRefs = Schema.Struct({
  schemaVersion: Schema.Literal(VCS_REFS_CACHE_SCHEMA_VERSION),
  environmentId: Schema.String,
  cwd: Schema.String,
  refs: VcsListRefsResult,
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

const homeShellRow = (snapshot: OrchestrationV2ShellSnapshot): MobileDatabase.ClientCacheRow => ({
  kind: "home-shell",
  cacheKey: "snapshot",
  schemaVersion: HOME_SHELL_VERSION,
  payload: writeHomeShell(snapshot),
});
const storedHomeShells = new Set<EnvironmentId>();

/**
 * The list rows each environment's shell had when it was last saved. Blocks the JS thread for one
 * small query, so that the first screen can draw them without waiting for the full shells.
 */
export function readHomeShells(
  environmentIds: ReadonlyArray<EnvironmentId>,
  readRows: typeof MobileDatabase.readCacheRowsSync = MobileDatabase.readCacheRowsSync,
): ReadonlyMap<EnvironmentId, OrchestrationV2ShellSnapshot> {
  const shells = new Map<EnvironmentId, OrchestrationV2ShellSnapshot>();
  for (const row of readRows(environmentIds, "home-shell", "snapshot", HOME_SHELL_VERSION)) {
    try {
      shells.set(row.environmentId, readHomeShell(row.payload));
      storedHomeShells.add(row.environmentId);
    } catch {
      // The full shell still loads, and its next save replaces this row.
    }
  }
  return shells;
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
                // Its list rows would show at the next launch and then vanish.
                Effect.andThen(
                  input.kind === "shell"
                    ? input.database
                        .clearCacheKind(input.environmentId, "home-shell")
                        .pipe(Effect.ignore)
                    : Effect.void,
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
  compress: (text: string) => Promise<string | Uint8Array> = compressText,
) {
  const database = yield* MobileDatabase.MobileDatabase;
  attachProjectFaviconDatabase(database);
  const encodeStoredShellSnapshot = makeStoredShellSnapshotEncoder({
    yieldToHost: yieldToScrollIdle,
  });
  const encodeStoredServerConfig = makeStoredServerConfigEncoder();
  const serverConfigs = makeSharedServerConfigs<Persistence.ConnectionPersistenceError>(
    (environmentId) => database.cacheRevision(environmentId, "server-config"),
  );
  const encodeThreadText = makeStoredThreadSnapshotEncoder({
    format: "compact",
    yieldToHost: yieldToScrollIdle,
  });
  const packThread = (text: string) =>
    Effect.tryPromise({
      try: () => compress(text),
      catch: (cause) => persistenceError("save-thread", cause),
    });
  const encodeStoredThreadSnapshot = (stored: Parameters<typeof encodeThreadText>[0]) =>
    encodeThreadText(stored).pipe(
      Effect.flatMap((text) => Effect.transposeOption(Option.map(text, packThread))),
    );
  const threadWriteOrder = makeThreadCacheWriteOrder();
  const addHomeShell = Effect.fn("MobileEnvironmentCache.addHomeShell")(function* (
    environmentId: EnvironmentId,
    snapshot: OrchestrationV2ShellSnapshot,
    revision: number,
  ) {
    yield* Effect.sleep(ADD_HOME_SHELL_AFTER);
    yield* waitUntilScrollIdle;
    // A save since then wrote the row, and a clear must leave none.
    if (database.cacheRevision(environmentId, "shell") !== revision) return;
    yield* database.saveCaches(environmentId, [homeShellRow(snapshot)]);
    storedHomeShells.add(environmentId);
  });
  return Persistence.EnvironmentCacheStore.of({
    loadShell: Effect.fn("MobileEnvironmentCache.loadShell")(function* (environmentId) {
      const revision = database.cacheRevision(environmentId, "shell");
      // The connection asks for it next, so it joins the query for the shells.
      database.readAhead(environmentId, "server-config", "config");
      const shell = yield* loadDecodedCache({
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
      // Icons show as they load; the rows must not wait for them.
      void projectFaviconDatabaseCache.hydrate();
      if (Option.isSome(shell) && !storedHomeShells.has(environmentId)) {
        yield* addHomeShell(environmentId, shell.value, revision).pipe(
          Effect.ignore,
          Effect.forkDetach,
        );
      }
      return shell;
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
        yield* yieldToScrollIdle;
        // One write, so the next launch never draws rows that its shell does not have.
        yield* database
          .saveCaches(environmentId, [
            {
              kind: "shell",
              cacheKey: "snapshot",
              schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
              payload,
            },
            homeShellRow(snapshot),
          ])
          .pipe(Effect.mapError(mapDatabaseError("save-shell")));
        storedHomeShells.add(environmentId);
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
    loadServerConfig: Effect.fn("MobileEnvironmentCache.loadServerConfig")((environmentId) =>
      serverConfigs.load(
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
      ),
    ),
    saveServerConfig: Effect.fn("MobileEnvironmentCache.saveServerConfig")(
      function* (environmentId, config) {
        yield* waitUntilScrollIdle;
        const payload = yield* encodeStoredServerConfig(
          storedServerConfig(environmentId, config, serverConfigs.last(environmentId)),
        ).pipe(Effect.mapError((cause) => persistenceError("save-server-config", cause)));
        yield* waitUntilScrollIdle;
        yield* serverConfigs.save(
          environmentId,
          config,
          database
            .saveCache(
              environmentId,
              "server-config",
              "config",
              SERVER_CONFIG_CACHE_SCHEMA_VERSION,
              payload,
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
      storedHomeShells.delete(environmentId);
      return Effect.promise(() => projectFaviconDatabaseCache.clearEnvironment(environmentId)).pipe(
        Effect.andThen(database.clearEnvironmentCache(environmentId)),
        Effect.mapError(mapDatabaseError("clear-environment")),
      );
    }),
  });
});

export const layer = Layer.effect(Persistence.EnvironmentCacheStore, make());
