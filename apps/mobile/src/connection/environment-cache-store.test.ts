import {
  ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
  COMPACT_THREAD_CACHE_SCHEMA_VERSION,
  type ConnectionPersistenceError,
  HOME_SHELL_VERSION,
  serverConfigDigest,
  StoredOrchestrationThreadSnapshot,
  writeHomeShell,
} from "@t3tools/client-runtime/platform";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadDetailSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { serverConfigSnapshotDigest } from "@t3tools/contracts/server";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { sameQuietThread } from "@t3tools/client-runtime/state/threads";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as MobileDatabase from "../persistence/mobile-database";
import { makeSqliteTestDatabase } from "../persistence/mobile-database.testkit";
import { openLaunchPaintGate, shutLaunchPaintGate } from "../lib/launchPaintGate";
import { setListScrolling } from "../lib/list-scroll-activity";
import { projectFaviconDatabaseCache } from "../lib/projectFaviconDatabaseCache";
import * as EnvironmentCacheStore from "./environment-cache-store";
import { expectHomeShells, readHomeShells } from "./environment-cache-store";

const make = (launchFresh = () => Promise.resolve()) =>
  EnvironmentCacheStore.make(launchFresh, async (text) => text);

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const PROVIDER_INSTANCE_ID = ProviderInstanceId.make("codex");
const NOW = DateTime.makeUnsafe("2026-07-29T12:00:00.000Z");
const isThreadShell = Schema.is(OrchestrationV2ThreadShell);
const encodeLegacyThreadSnapshot = Schema.encodeEffect(
  Schema.fromJsonString(StoredOrchestrationThreadSnapshot),
);
const SHELL_SNAPSHOT: OrchestrationV2ShellSnapshot = {
  schemaVersion: 1,
  snapshotSequence: 3,
  projects: [
    {
      id: PROJECT_ID,
      title: "Project",
      workspaceRoot: "/repo",
      repositoryIdentity: null,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-07-29T12:00:00.000Z",
      updatedAt: "2026-07-29T12:00:00.000Z",
    },
  ],
  threads: [
    {
      id: THREAD_ID,
      projectId: PROJECT_ID,
      title: "Thread",
      providerInstanceId: PROVIDER_INSTANCE_ID,
      modelSelection: {
        instanceId: PROVIDER_INSTANCE_ID,
        model: "gpt-5.4",
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        rootThreadId: THREAD_ID,
        parentThreadId: null,
        relationshipToParent: null,
      },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "mobile",
      latestRunId: null,
      activeRunId: null,
      status: "idle",
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      latestUserMessageAt: NOW,
      activityRunStartedAt: NOW,
      activityRunStatus: "running",
      hasActionableProposedPlan: false,
      itemCount: 0,
      visibleItemCount: 0,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
      settledOverride: null,
      settledAt: NOW,
      unsettledAt: NOW,
      lastVisitedAt: null,
      titleRegeneration: {
        requestId: CommandId.make("title-regeneration-1"),
        startedAt: NOW,
      },
      deletedAt: null,
    },
  ],
  archivedThreads: [],
};
const THREAD_SNAPSHOT: OrchestrationV2ThreadDetailSnapshot = {
  snapshotSequence: 4,
  projection: {
    thread: {
      id: THREAD_ID,
      projectId: PROJECT_ID,
      title: "Thread",
      providerInstanceId: PROVIDER_INSTANCE_ID,
      modelSelection: {
        instanceId: PROVIDER_INSTANCE_ID,
        model: "gpt-5.4",
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        rootThreadId: THREAD_ID,
        parentThreadId: null,
        relationshipToParent: null,
      },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "mobile",
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
      settledOverride: null,
      settledAt: NOW,
      lastVisitedAt: null,
      deletedAt: null,
    },
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: NOW,
  },
};

function cacheId(
  environmentId: EnvironmentId,
  kind: MobileDatabase.ClientCacheKind,
  cacheKey: string,
) {
  return `${environmentId}:${kind}:${cacheKey}`;
}

function threadSnapshotWithItems(): OrchestrationV2ThreadDetailSnapshot {
  const local = {
    id: TurnItemId.make("local-notice"),
    threadId: THREAD_ID,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 10,
    status: "completed" as const,
    title: null,
    startedAt: NOW,
    completedAt: NOW,
    updatedAt: NOW,
    type: "system_notice" as const,
    message: "A settled local notice.",
  };
  const hidden = { ...local, id: TurnItemId.make("hidden-notice"), ordinal: 11 };
  const inherited = {
    ...local,
    id: TurnItemId.make("inherited-notice"),
    threadId: ThreadId.make("parent-thread"),
  };
  return {
    ...THREAD_SNAPSHOT,
    historyCursor: "older-page",
    hasMoreHistory: true,
    latestLocalTurnOrdinal: 11,
    projection: {
      ...THREAD_SNAPSHOT.projection,
      turnItems: [local, hidden],
      visibleTurnItems: [
        {
          position: 0,
          visibility: "inherited",
          sourceThreadId: inherited.threadId,
          sourceItemId: inherited.id,
          item: inherited,
        },
        {
          position: 1,
          visibility: "local",
          sourceThreadId: THREAD_ID,
          sourceItemId: local.id,
          item: local,
        },
      ],
    },
  };
}

// More rows than one encoding chunk, so a cold save yields to the host mid-encode.
function threadSnapshotWithManyItems(
  snapshotSequence: number,
  message = "A settled local notice.",
): OrchestrationV2ThreadDetailSnapshot {
  const base = threadSnapshotWithItems();
  const turnItems = Array.from({ length: 40 }, (_, index) => ({
    ...base.projection.turnItems[0]!,
    id: TurnItemId.make(`notice-${snapshotSequence}-${index}`),
    ordinal: index,
    message,
  }));
  return {
    ...THREAD_SNAPSHOT,
    snapshotSequence,
    projection: {
      ...THREAD_SNAPSHOT.projection,
      turnItems,
      visibleTurnItems: turnItems.map((item, position) => ({
        position,
        visibility: "local" as const,
        sourceThreadId: THREAD_ID,
        sourceItemId: item.id,
        item,
      })),
    },
  };
}

/** The app's own database over Node's SQLite, with its stored rows as `values` by `cacheId`. */
const makeDatabase = Effect.fn("makeDatabase")(function* (
  hold?: (sql: string) => Promise<unknown> | undefined,
) {
  const {
    sqlite,
    database: native,
    openSync,
  } = yield* Effect.promise(() => makeSqliteTestDatabase(hold === undefined ? {} : { hold }));
  const service = yield* MobileDatabase.make(async () => native);
  const reads: Array<string> = [];
  const removed: Array<string> = [];
  const keyOf = (id: string) => {
    const [environmentId, kind, ...cacheKey] = id.split(":");
    return [environmentId!, kind!, cacheKey.join(":")] as const;
  };
  const stored = (id: string) =>
    sqlite
      .prepare(
        `SELECT payload, schema_version AS version FROM client_cache
         WHERE environment_id = ? AND kind = ? AND cache_key = ?`,
      )
      .get(...keyOf(id)) as { readonly payload: string; readonly version: number } | undefined;
  // Long before any save of a test, as written at an earlier launch.
  let writtenAt = 0;
  return {
    database: MobileDatabase.MobileDatabase.of({
      ...service,
      loadCacheRow: (...key) =>
        Effect.suspend(() => {
          reads.push(cacheId(...key));
          return service.loadCacheRow(...key);
        }),
      removeCache: (...key) =>
        Effect.suspend(() => {
          removed.push(cacheId(...key));
          return service.removeCache(...key);
        }),
    }),
    readHome: (...ids: ReadonlyArray<EnvironmentId>) =>
      readHomeShells(ids, (environmentIds, version, configVersion) =>
        MobileDatabase.readHomeRowsSync(environmentIds, version, configVersion, openSync),
      ),
    reads,
    removed,
    schemaVersions: { get: (id: string) => stored(id)?.version },
    values: {
      get: (id: string) => stored(id)?.payload,
      has: (id: string) => stored(id) !== undefined,
      set: (id: string, payload: string) => {
        writtenAt += 1;
        sqlite
          .prepare("INSERT OR REPLACE INTO client_cache VALUES (?, ?, ?, 1, ?, ?)")
          .run(...keyOf(id), payload, writtenAt);
      },
    },
  };
});

function storedServerConfig(cwd: string, environmentId = ENVIRONMENT_ID) {
  return JSON.stringify({
    schemaVersion: 1,
    environmentId,
    config: {
      environment: {
        environmentId,
        label: "Host",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "1.0.0",
        capabilities: { repositoryIdentity: true },
      },
      auth: {
        policy: "loopback-browser",
        bootstrapMethods: [],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "t3_session",
      },
      cwd,
      keybindingsConfigPath: "/tmp/keybindings.json",
      keybindings: [],
      issues: [],
      providers: [],
      availableEditors: [],
      observability: {
        logsDirectoryPath: "/tmp/logs",
        localTracingEnabled: false,
        otlpTracesEnabled: false,
        otlpMetricsEnabled: false,
        otlpLogsEnabled: false,
      },
      settings: {},
    },
  });
}

describe("mobile SQLite environment cache store", () => {
  it.effect("reads each server config once for every reader and reconnect until it changes", () =>
    Effect.gen(function* () {
      const memory = yield* makeDatabase();
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
      );
      const machines = Array.from({ length: 24 }, (_, index) =>
        EnvironmentId.make(`machine-${index}`),
      );
      for (const id of machines) {
        memory.values.set(cacheId(id, "server-config", "config"), storedServerConfig("/repo", id));
      }
      // At launch the connection and the config state of a machine ask at the same time.
      const loaded = yield* Effect.forEach(
        [...machines, ...machines],
        (id) => store.loadServerConfig(id),
        { concurrency: "unbounded" },
      );
      expect(loaded.map((config) => Option.getOrThrow(config).cwd)).toEqual(
        loaded.map(() => "/repo"),
      );
      yield* Effect.forEach(machines, store.loadServerConfig);
      expect(memory.reads).toHaveLength(machines.length);

      // Settings clears the database directly, without going through this store.
      yield* memory.database.clearAllCaches;
      expect(yield* store.loadServerConfig(machines[0]!)).toEqual(Option.none());
    }),
  );

  it.effect("drops a server config that an account change clears while it is read", () =>
    Effect.gen(function* () {
      const memory = yield* makeDatabase();
      const readStarted = yield* Deferred.make<void>();
      const finishRead = yield* Deferred.make<void>();
      let held = true;
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, {
          ...memory.database,
          loadCacheRow: (...key) =>
            memory.database.loadCacheRow(...key).pipe(
              Effect.tap(() => {
                if (!held) return Effect.void;
                held = false;
                return Deferred.succeed(readStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(finishRead)),
                );
              }),
            ),
        }),
      );
      const id = cacheId(ENVIRONMENT_ID, "server-config", "config");
      memory.values.set(id, storedServerConfig("/previous-account"));
      const early = yield* store.loadServerConfig(ENVIRONMENT_ID).pipe(Effect.forkChild);
      yield* Deferred.await(readStarted);
      yield* store.clear(ENVIRONMENT_ID);
      memory.values.set(id, storedServerConfig("/next-account"));
      yield* Deferred.succeed(finishRead, undefined);
      yield* Fiber.join(early);

      const config = Option.getOrThrow(yield* store.loadServerConfig(ENVIRONMENT_ID));
      expect(config.cwd).toBe("/next-account");
    }),
  );

  it.effect("stores a config with its digest, which a new check stamp does not compute again", () =>
    Effect.gen(function* () {
      const memory = yield* makeDatabase();
      const open = make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
      );
      const id = cacheId(ENVIRONMENT_ID, "server-config", "config");
      const old = JSON.parse(storedServerConfig("/repo"));
      old.config.providers = [
        {
          instanceId: "codex",
          driver: "codex",
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-07-29T12:00:00.000Z",
          models: Array.from({ length: 200 }, (_, index) => ({
            slug: `model-${index}`,
            name: `Model ${index}`,
            isCustom: false,
            capabilities: null,
          })),
        },
      ];
      memory.values.set(id, JSON.stringify(old));
      const store = yield* open;
      const first = Option.getOrThrow(yield* store.loadServerConfig(ENVIRONMENT_ID));
      yield* store.saveServerConfig(ENVIRONMENT_ID, first);
      const { digest } = JSON.parse(memory.values.get(id)!);
      expect(digest).toBe(serverConfigSnapshotDigest(first));

      // A host checks its providers again every few seconds.
      const restamped = {
        ...first,
        providers: first.providers.map((provider) => ({
          ...provider,
          checkedAt: "2026-07-29T13:00:00.000Z",
        })),
      };
      const changed = { ...restamped, cwd: "/moved" };
      {
        using stringify = vi.spyOn(JSON, "stringify");
        yield* store.saveServerConfig(ENVIRONMENT_ID, restamped);
        expect(stringify.mock.calls.length).toBeLessThan(20);
      }
      expect(JSON.parse(memory.values.get(id)!)).toMatchObject({
        digest,
        config: { providers: [{ checkedAt: "2026-07-29T13:00:00.000Z" }] },
      });
      // The next reconnect compares with what was saved, without reading it back.
      const reads = memory.reads.length;
      expect(Option.getOrThrow(yield* store.loadServerConfig(ENVIRONMENT_ID))).toBe(restamped);
      expect(memory.reads).toHaveLength(reads);

      yield* store.saveServerConfig(ENVIRONMENT_ID, changed);
      expect(JSON.parse(memory.values.get(id)!).digest).toBe(serverConfigSnapshotDigest(changed));

      // A new launch takes the stored digest.
      const relaunched = yield* open;
      const stored = Option.getOrThrow(yield* relaunched.loadServerConfig(ENVIRONMENT_ID));
      using stringify = vi.spyOn(JSON, "stringify");
      yield* relaunched.saveServerConfig(ENVIRONMENT_ID, stored);
      expect(stringify.mock.calls.length).toBeLessThan(20);
    }),
  );

  it.effect("returns the cached shell while the project icons still load", () =>
    Effect.gen(function* () {
      const memory = yield* makeDatabase();
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, {
          ...memory.database,
          listCache: () => Effect.never,
        }),
      );
      yield* store.saveShell(ENVIRONMENT_ID, SHELL_SNAPSHOT);
      const shell = Option.getOrThrow(yield* store.loadShell(ENVIRONMENT_ID));
      expect(shell.threads.map(({ id }) => id)).toEqual([THREAD_ID]);
    }),
  );

  it.effect("gives the next launch the list rows of each saved shell", () =>
    Effect.gen(function* () {
      const memory = yield* makeDatabase();
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
      );
      const thread = {
        ...SHELL_SNAPSHOT.threads[0]!,
        activeProviderThreadId: ProviderThreadId.make("provider-thread-1"),
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("request-1"),
          kind: "command" as const,
          createdAt: NOW,
        },
        latestVisibleMessage: {
          id: MessageId.make("message-1"),
          role: "assistant" as const,
          text: "A reply.",
          updatedAt: NOW,
        },
        snoozedUntil: null,
        pendingBackgroundTasks: [],
        providerInstanceHistory: [PROVIDER_INSTANCE_ID],
        tags: ["private"],
        opens: { openedAt: 1, score: 1, picks: [] },
      };
      const config = JSON.parse(storedServerConfig("/repo"));
      const snoozePresets = [{ kind: "after", minutes: 45 }];
      config.config.settings = {
        hideTaggedThreads: true,
        hiddenThreadTags: ["private"],
        snoozePresets,
      };
      memory.values.set(cacheId(ENVIRONMENT_ID, "server-config", "config"), JSON.stringify(config));
      yield* store.saveShell(ENVIRONMENT_ID, { ...SHELL_SNAPSHOT, threads: [thread] });

      const home = memory.readHome(ENVIRONMENT_ID).get(ENVIRONMENT_ID)!;
      expect(home.settings).toEqual({
        hideTaggedThreads: true,
        hiddenThreadTags: ["private"],
        threadGroupsEnabled: false,
        snoozePresets,
      });
      const [row] = home.snapshot.threads;
      expect(isThreadShell(row)).toBe(true);
      expect(row).not.toHaveProperty("opens");
      // Lists keep a row that says the same, so the full shell redraws none of them.
      const full = Option.getOrThrow(yield* store.loadShell(ENVIRONMENT_ID)).threads[0]!;
      expect(full.opens).toBeDefined();
      expect(sameQuietThread(row!, full, false)).toBe(true);

      // A shell this app cannot read must not show its rows at one more launch.
      memory.values.set(cacheId(ENVIRONMENT_ID, "shell", "snapshot"), "{broken");
      expect(yield* store.loadShell(ENVIRONMENT_ID)).toEqual(Option.none());
      expect([...memory.readHome(ENVIRONMENT_ID)]).toEqual([[ENVIRONMENT_ID, null]]);
    }),
  );

  describe("at a launch that read the list rows", () => {
    const origin = {
      serverVersion: "1.0.0",
      databaseMigration: 3,
      omitIdleSubagents: true,
      omitOlderSettled: true,
      snapshotAt: 1_000,
    };
    const link: ThreadPullRequestLink = {
      host: "github.com",
      repository: "pingdotgg/t3code",
      number: 42,
      url: "https://github.com/pingdotgg/t3code/pull/42",
      source: "agent",
      linkedAt: "2026-07-29T12:00:00.000Z",
      snapshot: null,
      stack: null,
    };
    const thread = SHELL_SNAPSHOT.threads[0]!;
    const shell: OrchestrationV2ShellSnapshot = {
      ...SHELL_SNAPSHOT,
      threads: [{ ...thread, pullRequests: [link], opens: { openedAt: 1, score: 1, picks: [] } }],
      archivedThreads: [{ ...thread, id: ThreadId.make("archived"), archivedAt: NOW }],
    };
    /** The last launch saves in one store; this one starts with its own, which wrote nothing. */
    const setup = Effect.fn("setup")(function* (name: string) {
      const launch = Promise.withResolvers<void>();
      const environmentId = EnvironmentId.make(name);
      const memory = yield* makeDatabase();
      const start = make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
      );
      const last = yield* start;
      yield* last.saveShell(environmentId, shell, origin);
      const config = JSON.parse(storedServerConfig("/repo", environmentId));
      memory.values.set(
        cacheId(environmentId, "server-config", "config"),
        JSON.stringify({ ...config, digest: "stored-digest" }),
      );
      const shellReads = () =>
        memory.reads.filter((id) => id === cacheId(environmentId, "shell", "snapshot")).length;
      const before = {
        shell: memory.database.cacheRevision(environmentId, "shell"),
        config: memory.database.cacheRevision(environmentId, "server-config"),
      };
      const store = yield* make(() => launch.promise).pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, {
          ...memory.database,
          cacheRevision: (id, kind) =>
            memory.database.cacheRevision(id, kind) -
            (id === environmentId ? (kind === "shell" ? before.shell : before.config) : 0),
        }),
      );
      return { environmentId, memory, store, shellReads, endLaunch: launch.resolve };
    });

    it.effect("gives them at once, and the rest when the launch is over", () =>
      Effect.gen(function* () {
        const { environmentId, memory, store, endLaunch } = yield* setup("seeded");
        const unconnected = EnvironmentId.make("never-connected");
        const provide = expectHomeShells();
        const loads = yield* Effect.all([
          store.loadShell(environmentId),
          store.loadShell(unconnected),
        ]).pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.yieldNow;
        expect(loads.pollUnsafe()).toBeUndefined();
        provide(memory.readHome(environmentId, unconnected));

        const [seeded, none] = yield* Fiber.join(loads);
        expect(none).toEqual(Option.none());
        const { loadFull, ...rows } = Option.getOrThrow(seeded);
        expect(rows).toMatchObject({ snapshotSequence: 3, origin, archivedThreads: [] });
        expect(rows.threads[0]).not.toHaveProperty("pullRequests");
        expect(rows.threads[0]).not.toHaveProperty("opens");

        const rest = yield* TestClock.withLive(loadFull!).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        // Time for a read that does not wait.
        yield* memory.database.loadCache(environmentId, "vcs-refs", "/repo");
        expect(memory.reads).toEqual([]);
        endLaunch();
        expect(Option.getOrThrow(yield* Fiber.join(rest))).toMatchObject(shell);
      }),
    );

    it.effect("does not give rows that were saved or cleared since", () =>
      Effect.gen(function* () {
        for (const change of ["save", "clear"] as const) {
          const { environmentId, memory, store, shellReads } = yield* setup(`seeded, ${change}`);
          expectHomeShells()(memory.readHome(environmentId));
          yield* change === "save"
            ? store.saveShell(environmentId, { ...shell, snapshotSequence: 9 }, origin)
            : store.clear(environmentId);
          const loaded = yield* store.loadShell(environmentId);
          expect(shellReads()).toBe(1);
          expect(Option.getOrUndefined(loaded)?.snapshotSequence).toBe(
            change === "save" ? 9 : undefined,
          );
          expect(Option.getOrUndefined(loaded)?.loadFull).toBeUndefined();
        }
      }),
    );

    it.effect("names the stored config by its digest and reads it after the first frame", () =>
      Effect.gen(function* () {
        const { environmentId, memory, store } = yield* setup("digest");
        const configId = cacheId(environmentId, "server-config", "config");
        expectHomeShells()(memory.readHome(environmentId));
        shutLaunchPaintGate();
        const known = yield* store.knownServerConfig!(environmentId);
        expect(known?.digest).toBe("stored-digest");
        const load = yield* known!.load.pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.yieldNow;
        expect(memory.reads).not.toContain(configId);
        openLaunchPaintGate();
        const stored = Option.getOrThrow(yield* Fiber.join(load));
        openLaunchPaintGate();
        expect(stored.cwd).toBe("/repo");

        // What the host sends replaces it at once. The save comes seconds later.
        const keep = store.keepServerConfigs!(environmentId);
        const sent = { ...stored, cwd: "/moved" };
        keep(sent);
        const live = yield* store.knownServerConfig!(environmentId);
        expect(live?.digest).toBe(serverConfigSnapshotDigest(sent));
        expect(yield* live!.load).toEqual(Option.some(sent));
        const asked = live!;

        // Signed out: neither comes back, not even from a session that is still closing.
        yield* store.clear(environmentId);
        keep(sent);
        expect(yield* store.knownServerConfig!(environmentId)).toBeUndefined();
        // Nor for a host that answers only now.
        expect(yield* asked.load).toEqual(Option.none());
      }),
    );

    it.effect("reads the configs of all machines together after the first frame", () =>
      Effect.gen(function* () {
        const { environmentId, memory } = yield* setup("configs");
        const home = memory.readHome(environmentId).get(environmentId)!;
        const ids = ["a", "b", "c"].map((id) => EnvironmentId.make(`configs ${id}`));
        const all = yield* Deferred.make<void>();
        let reading = 0;
        const store = yield* make().pipe(
          Effect.provideService(MobileDatabase.MobileDatabase, {
            ...memory.database,
            // None ends before the last one has begun.
            loadCacheRow: () =>
              Effect.suspend(() => {
                reading += 1;
                return reading === ids.length ? Deferred.succeed(all, undefined) : Effect.void;
              }).pipe(Effect.andThen(Deferred.await(all)), Effect.as(Option.none())),
          }),
        );
        expectHomeShells()(new Map(ids.map((id) => [id, home])));
        shutLaunchPaintGate();
        const loads = yield* Effect.forEach(ids, store.loadServerConfig, {
          concurrency: "unbounded",
        }).pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.yieldNow;
        expect(reading).toBe(0);
        openLaunchPaintGate();
        yield* Fiber.join(loads);
        expect(reading).toBe(ids.length);
      }),
    );

    it.effect("never names a config by a damaged digest, which would fail the request", () =>
      Effect.gen(function* () {
        for (const digest of [7, true, "", "  ", null]) {
          const { environmentId, memory } = yield* setup(`digest ${JSON.stringify(digest)}`);
          const configId = cacheId(environmentId, "server-config", "config");
          const config = JSON.parse(memory.values.get(configId)!);
          memory.values.set(configId, JSON.stringify({ ...config, digest }));
          expect(memory.readHome(environmentId).get(environmentId)?.configDigest).toBeNull();
        }
        const { environmentId, memory, store } = yield* setup("blank digest");
        const configId = cacheId(environmentId, "server-config", "config");
        const config = JSON.parse(memory.values.get(configId)!);
        memory.values.set(configId, JSON.stringify({ ...config, digest: " " }));
        const stored = Option.getOrThrow(yield* store.loadServerConfig(environmentId));
        expect(serverConfigDigest(stored)).toBe(serverConfigSnapshotDigest(stored));
      }),
    );
  });

  describe("list rows for a shell stored without them", () => {
    // Each test needs an environment whose rows this process has not looked for yet.
    const setup = Effect.fn("setup")(function* (
      name: string,
      hold?: (sql: string) => Promise<unknown> | undefined,
    ) {
      const environmentId = EnvironmentId.make(name);
      const memory = yield* makeDatabase(hold);
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
      );
      const shellId = cacheId(environmentId, "shell", "snapshot");
      yield* store.saveShell(ENVIRONMENT_ID, { ...SHELL_SNAPSHOT, snapshotSequence: 21 });
      const shell = JSON.parse(memory.values.get(cacheId(ENVIRONMENT_ID, "shell", "snapshot"))!);
      memory.values.set(shellId, JSON.stringify({ ...shell, environmentId }));
      memory.values.set(
        cacheId(environmentId, "server-config", "config"),
        storedServerConfig("/repo", environmentId),
      );
      const homeSequence = () =>
        memory.readHome(environmentId).get(environmentId)?.snapshot.snapshotSequence;
      return { environmentId, memory, store, shellId, homeSequence };
    });

    it.effect("are added once the launch is over, also in place of a damaged row", () =>
      Effect.gen(function* () {
        const { environmentId, memory, homeSequence } = yield* setup("older-version");
        const added = yield* Deferred.make<void>();
        const store = yield* make().pipe(
          Effect.provideService(MobileDatabase.MobileDatabase, {
            ...memory.database,
            addHomeRow: (...row) =>
              memory.database
                .addHomeRow(...row)
                .pipe(Effect.tap(() => Deferred.succeed(added, undefined))),
          }),
        );
        // Complete JSON, but each of these could throw while Home renders.
        const shell = Option.getOrThrow(
          yield* memory.database.loadCacheRow(environmentId, "shell", "snapshot"),
        );
        const row = JSON.parse(writeHomeShell(SHELL_SNAPSHOT));
        const withThread = (fields: object) => ({
          threads: [{ ...row.threads[0], ...fields }],
        });
        const damages = [
          { threads: [{}] },
          { projects: [{}] },
          withThread({ lineage: null }),
          withThread({ updatedAt: null }),
          withThread({ updatedAt: "2026-07-29T12:00:00.000Z" }),
          withThread({ latestUserMessageAt: "yesterday" }),
          withThread({ title: 1 }),
          withThread({ tags: 7 }),
          withThread({ tags: ["private", 7] }),
        ];
        for (const damage of damages) {
          yield* memory.database.addHomeRow(
            environmentId,
            HOME_SHELL_VERSION,
            JSON.stringify({ ...row, ...damage }),
            shell.updatedAt,
            memory.database.cacheRevision(environmentId, "shell"),
          );
          expect(memory.values.has(cacheId(environmentId, "shell", "home"))).toBe(true);
          expect(homeSequence()).toBeUndefined();
        }
        yield* store.loadShell(environmentId);
        yield* TestClock.adjust("9 seconds");
        expect(homeSequence()).toBeUndefined();
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(added);
        expect(homeSequence()).toBe(21);
      }),
    );

    it.effect("never replace newer rows or return after a clear", () =>
      Effect.gen(function* () {
        for (const later of ["save", "clear"] as const) {
          for (const when of ["before the addition", "while it is written"] as const) {
            const release = Promise.withResolvers<void>();
            const started = Promise.withResolvers<void>();
            // The late addition is the one write that takes its row from the stored shell.
            const { environmentId, memory, store, shellId, homeSequence } = yield* setup(
              `${later} ${when}`,
              (sql) => {
                if (!sql.includes("SELECT environment_id")) return undefined;
                started.resolve();
                return release.promise;
              },
            );
            // One that finds a newer shell ends without that write.
            const { addHomeRow } = memory.database;
            vi.spyOn(memory.database, "addHomeRow").mockImplementation((...row) =>
              addHomeRow(...row).pipe(Effect.ensuring(Effect.sync(() => started.resolve()))),
            );
            const change =
              later === "save"
                ? store.saveShell(environmentId, { ...SHELL_SNAPSHOT, snapshotSequence: 22 })
                : store.clear(environmentId);
            yield* store.loadShell(environmentId);
            if (when === "before the addition") yield* change;
            yield* TestClock.adjust("10 seconds");
            yield* Effect.promise(() => started.promise);
            const changed = yield* (when === "before the addition" ? Effect.void : change).pipe(
              Effect.forkChild({ startImmediately: true }),
            );
            release.resolve();
            yield* Fiber.join(changed);
            // Writes run in turn, so the addition has ended after this one.
            yield* memory.database.removeCache(environmentId, "vcs-refs", "last");
            expect(homeSequence()).toBe(later === "save" ? 22 : undefined);
            expect(memory.values.has(shellId)).toBe(later === "save");
            expect(memory.values.has(cacheId(environmentId, "shell", "home"))).toBe(
              later === "save",
            );
          }
        }
      }),
    );
  });

  it.effect("does not bring back a shell or config that a clear overtook", () =>
    Effect.gen(function* () {
      const memory = yield* makeDatabase();
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
      );
      const configId = cacheId(ENVIRONMENT_ID, "server-config", "config");
      memory.values.set(configId, storedServerConfig("/repo"));
      const config = Option.getOrThrow(yield* store.loadServerConfig(ENVIRONMENT_ID));
      for (const clear of [store.clear(ENVIRONMENT_ID), memory.database.clearAllCaches]) {
        const scrollOwner = {};
        setListScrolling(true, scrollOwner);
        // A removed environment flushes what it had not saved yet, and that waits for the list.
        const saves = yield* Effect.all(
          [
            store.saveServerConfig(ENVIRONMENT_ID, config),
            store.saveShell(ENVIRONMENT_ID, SHELL_SNAPSHOT),
          ],
          { concurrency: "unbounded" },
        ).pipe(Effect.forkChild({ startImmediately: true }));
        yield* clear;
        setListScrolling(false, scrollOwner);
        yield* Fiber.join(saves);
        expect(memory.values.has(configId)).toBe(false);
        expect(memory.values.has(cacheId(ENVIRONMENT_ID, "shell", "snapshot"))).toBe(false);
        expect(memory.values.has(cacheId(ENVIRONMENT_ID, "shell", "home"))).toBe(false);
        expect(yield* store.loadServerConfig(ENVIRONMENT_ID)).toEqual(Option.none());
      }
      // A save that starts after the clear is for an environment in use.
      yield* store.saveServerConfig(ENVIRONMENT_ID, config);
      expect(Option.getOrThrow(yield* store.loadServerConfig(ENVIRONMENT_ID))).toBe(config);
    }),
  );

  it.effect("loads a full record and saves it compact without losing items", () =>
    Effect.gen(function* () {
      const memory = yield* makeDatabase();
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
      );
      const snapshot = threadSnapshotWithItems();
      const id = cacheId(ENVIRONMENT_ID, "thread", THREAD_ID);
      const raw = yield* encodeLegacyThreadSnapshot({
        schemaVersion: ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
        environmentId: ENVIRONMENT_ID,
        threadId: THREAD_ID,
        snapshot,
      });
      memory.values.set(id, raw);
      const loaded = Option.getOrThrow(yield* store.loadThread(ENVIRONMENT_ID, THREAD_ID));
      expect(loaded).toEqual(snapshot);
      expect(memory.values.get(id)).toBe(raw);
      yield* store.saveThread(ENVIRONMENT_ID, loaded);
      expect(memory.schemaVersions.get(id)).toBe(COMPACT_THREAD_CACHE_SCHEMA_VERSION);
      expect(Option.getOrThrow(yield* store.loadThread(ENVIRONMENT_ID, THREAD_ID))).toEqual(
        snapshot,
      );
      expect(memory.removed).toEqual([]);
    }),
  );

  it.effect("discards corrupt or partial thread records so they can be refetched", () =>
    Effect.gen(function* () {
      const memory = yield* makeDatabase();
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
      );
      const id = cacheId(ENVIRONMENT_ID, "thread", THREAD_ID);
      yield* store.saveThread(ENVIRONMENT_ID, threadSnapshotWithItems());
      const raw = memory.values.get(id)!;
      const partial = JSON.parse(raw);
      delete partial.snapshot.projection.visibleTurnItems;
      const invalidItem = JSON.parse(raw);
      delete invalidItem.snapshot.projection.visibleTurnItems[1].item.message;
      const corruptions = [
        partial,
        invalidItem,
        ...[
          (value: typeof partial) => {
            delete value.snapshot.turnItemCount;
          },
          (value: typeof partial) => {
            delete value.snapshot.turnItemsOmitLocalVisible;
          },
          (value: typeof partial) => {
            value.snapshot.turnItemsOmitLocalVisible = false;
          },
          (value: typeof partial) => {
            value.snapshot.projection.visibleTurnItems.pop();
          },
          (value: typeof partial) => {
            value.snapshot.projection.visibleTurnItems.shift();
          },
          (value: typeof partial) => {
            value.snapshot.projection.turnItems.pop();
          },
          (value: typeof partial) => {
            value.snapshot.turnItemCount = 0;
          },
          (value: typeof partial) => {
            value.snapshot.projection.visibleTurnItems[1].sourceItemId = "wrong-item";
          },
          (value: typeof partial) => {
            value.snapshot.projection.visibleTurnItems[1].visibility = "inherited";
          },
          (value: typeof partial) => {
            value.snapshot.projection.visibleTurnItems[1].item.threadId = "wrong-thread";
          },
          (value: typeof partial) => {
            value.snapshot.projection.thread.id = "wrong-thread";
          },
          (value: typeof partial) => {
            value.snapshot.projection.turnItems.push(
              value.snapshot.projection.visibleTurnItems[1].item,
            );
          },
          (value: typeof partial) => {
            value.snapshot.projection.visibleTurnItems.push(
              value.snapshot.projection.visibleTurnItems[1],
            );
          },
        ].map((corrupt) => {
          const value = JSON.parse(raw);
          corrupt(value);
          return value;
        }),
      ];
      const invalidRecords = ["{broken", ...corruptions.map((value) => JSON.stringify(value))];
      for (const invalid of invalidRecords) {
        memory.values.set(id, invalid);
        expect(yield* store.loadThread(ENVIRONMENT_ID, THREAD_ID)).toEqual(Option.none());
        expect(memory.values.has(id)).toBe(false);
      }
      expect(memory.removed).toEqual(invalidRecords.map(() => id));
      yield* store.saveThread(ENVIRONMENT_ID, threadSnapshotWithItems());
      expect(Option.getOrThrow(yield* store.loadThread(ENVIRONMENT_ID, THREAD_ID))).toEqual(
        threadSnapshotWithItems(),
      );
    }),
  );

  it.effect("round-trips compact exactly and restores shared items before returning", () =>
    Effect.gen(function* () {
      const memory = yield* makeDatabase();
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
      );
      const original = threadSnapshotWithItems();
      const local = original.projection.visibleTurnItems[1]!;
      const inherited = original.projection.visibleTurnItems[0]!;
      const synthetic = { ...local.item, id: TurnItemId.make("synthetic-notice"), ordinal: 12 };
      const fork = {
        id: TurnItemId.make("fork-marker"),
        threadId: THREAD_ID,
        runId: null,
        nodeId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed" as const,
        title: null,
        startedAt: null,
        completedAt: NOW,
        updatedAt: NOW,
        type: "fork" as const,
        source: {
          type: "run" as const,
          threadId: ThreadId.make("parent-thread"),
          runId: RunId.make("parent-run"),
        },
        targetThreadId: THREAD_ID,
      };
      const snapshot = {
        ...original,
        projection: {
          ...original.projection,
          turnItems: [local.item, synthetic, original.projection.turnItems[1]!],
          visibleTurnItems: [
            { ...local, position: 0 },
            {
              ...inherited,
              position: 1,
              sourceItemId: local.sourceItemId,
              item: { ...inherited.item, id: local.item.id },
            },
            {
              ...local,
              position: 2,
              visibility: "synthetic" as const,
              sourceItemId: synthetic.id,
              item: synthetic,
            },
            {
              position: 3,
              visibility: "synthetic" as const,
              sourceThreadId: fork.source.threadId,
              sourceItemId: fork.id,
              item: fork,
            },
          ],
        },
      };
      yield* store.saveThread(ENVIRONMENT_ID, snapshot);
      const id = cacheId(ENVIRONMENT_ID, "thread", THREAD_ID);
      const encoded = JSON.parse(memory.values.get(id)!);
      expect(encoded.schemaVersion).toBe(COMPACT_THREAD_CACHE_SCHEMA_VERSION);
      expect(memory.schemaVersions.get(id)).toBe(COMPACT_THREAD_CACHE_SCHEMA_VERSION);
      expect(encoded.snapshot.turnItemsOmitLocalVisible).toBe(true);
      expect(encoded.snapshot.turnItemCount).toBe(3);
      expect(encoded.snapshot.visibleTurnItemCount).toBe(4);
      expect(encoded.snapshot.projection.turnItems.map((item: { id: string }) => item.id)).toEqual([
        "hidden-notice",
      ]);

      const duplicate = JSON.parse(memory.values.get(id)!);
      duplicate.snapshot.projection.visibleTurnItems.push({
        ...duplicate.snapshot.projection.visibleTurnItems[1],
        position: 4,
      });
      duplicate.snapshot.visibleTurnItemCount += 1;
      memory.values.set(id, JSON.stringify(duplicate));
      expect(yield* store.loadThread(ENVIRONMENT_ID, THREAD_ID)).toEqual(Option.none());
      expect(memory.values.has(id)).toBe(false);
      expect(memory.removed).toEqual([id]);
      yield* store.saveThread(ENVIRONMENT_ID, snapshot);

      const loaded = Option.getOrThrow(yield* store.loadThread(ENVIRONMENT_ID, THREAD_ID));
      expect(loaded).toEqual(snapshot);
      expect(loaded).not.toHaveProperty("turnItemsOmitLocalVisible");
      expect(loaded).not.toHaveProperty("turnItemCount");
      expect(loaded).not.toHaveProperty("visibleTurnItemCount");
      expect(loaded.projection.turnItems[0]).toBe(loaded.projection.visibleTurnItems[0]!.item);
      expect(loaded.projection.turnItems[1]).toBe(loaded.projection.visibleTurnItems[2]!.item);
      expect(snapshot.projection.turnItems).toHaveLength(3);
    }),
  );

  it.effect("returns cached threads before their pull request links, which load after", () =>
    Effect.gen(function* () {
      const memory = yield* makeDatabase();
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
      );
      const link: ThreadPullRequestLink = {
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 42,
        url: "https://github.com/pingdotgg/t3code/pull/42",
        source: "agent",
        linkedAt: "2026-07-29T12:00:00.000Z",
        snapshot: null,
        stack: null,
      };
      const linked = { ...SHELL_SNAPSHOT.threads[0]!, pullRequests: [link] };
      const unlinked = { ...SHELL_SNAPSHOT.threads[0]!, id: ThreadId.make("thread-2") };
      yield* store.saveShell(ENVIRONMENT_ID, {
        ...SHELL_SNAPSHOT,
        threads: [linked, unlinked],
      });

      const shell = Option.getOrThrow(yield* store.loadShell(ENVIRONMENT_ID));
      expect(shell.threads.map((thread) => thread.pullRequests)).toEqual([undefined, undefined]);
      const links = yield* Effect.forkChild(shell.loadPullRequests!);
      yield* TestClock.adjust("1 millis");
      expect([...(yield* Fiber.join(links))]).toEqual([[THREAD_ID, [link]]]);
    }),
  );

  it.effect("keeps a query saved while a clear still removes the project icons", () =>
    Effect.gen(function* () {
      const memory = yield* makeDatabase();
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
      );
      const icons = Promise.withResolvers<void>();
      using _icons = vi
        .spyOn(projectFaviconDatabaseCache, "clearEnvironment")
        .mockReturnValue(icons.promise);
      yield* memory.database.saveCache(ENVIRONMENT_ID, "pull-request", "v1:list", 1, "old");
      const clear = yield* store
        .clear(ENVIRONMENT_ID)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* memory.database.saveCache(ENVIRONMENT_ID, "pull-request", "v1:list", 1, "fresh");
      icons.resolve();
      yield* Fiber.join(clear);
      expect(yield* memory.database.loadCache(ENVIRONMENT_ID, "pull-request", "v1:list")).toEqual(
        Option.some("fresh"),
      );
    }),
  );

  it.effect("does not write a save that a removal, clear, or newer save overtook", () =>
    Effect.gen(function* () {
      const id = cacheId(ENVIRONMENT_ID, "thread", THREAD_ID);
      const overtake = Effect.fn("overtake")(function* (
        later: (
          store: Effect.Success<ReturnType<typeof make>>,
        ) => Effect.Effect<void, ConnectionPersistenceError>,
      ) {
        const memory = yield* makeDatabase();
        const store = yield* make().pipe(
          Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
        );
        const older = yield* store
          .saveThread(ENVIRONMENT_ID, threadSnapshotWithManyItems(1))
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* later(store);
        yield* Fiber.join(older);
        return { memory, store };
      });

      const removed = yield* overtake((store) => store.removeThread(ENVIRONMENT_ID, THREAD_ID));
      expect(removed.memory.values.has(id)).toBe(false);
      const cleared = yield* overtake((store) => store.clear(ENVIRONMENT_ID));
      expect(cleared.memory.values.has(id)).toBe(false);
      const replaced = yield* overtake((store) =>
        store.saveThread(ENVIRONMENT_ID, { ...THREAD_SNAPSHOT, snapshotSequence: 2 }),
      );
      const kept = yield* replaced.store.loadThread(ENVIRONMENT_ID, THREAD_ID);
      expect(Option.getOrThrow(kept).snapshotSequence).toBe(2);
    }),
  );

  it.effect("defers cache writes while a list is scrolling and flushes once idle", () =>
    Effect.gen(function* () {
      const memory = yield* makeDatabase();
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
      );
      const scrollOwner = {};
      setListScrolling(true, scrollOwner);
      try {
        const shellSave = yield* store
          .saveShell(ENVIRONMENT_ID, SHELL_SNAPSHOT)
          .pipe(Effect.forkChild({ startImmediately: true }));
        const olderThreadSave = yield* store
          .saveThread(ENVIRONMENT_ID, { ...THREAD_SNAPSHOT, snapshotSequence: 1 })
          .pipe(Effect.forkChild({ startImmediately: true }));
        const newerThreadSave = yield* store
          .saveThread(ENVIRONMENT_ID, { ...THREAD_SNAPSHOT, snapshotSequence: 2 })
          .pipe(Effect.forkChild({ startImmediately: true }));

        yield* Effect.yieldNow;
        expect(memory.values.has(cacheId(ENVIRONMENT_ID, "shell", "snapshot"))).toBe(false);
        expect(memory.values.has(cacheId(ENVIRONMENT_ID, "thread", THREAD_ID))).toBe(false);

        setListScrolling(false, scrollOwner);
        yield* Fiber.join(shellSave);
        yield* Fiber.join(olderThreadSave);
        yield* Fiber.join(newerThreadSave);

        expect(memory.values.has(cacheId(ENVIRONMENT_ID, "shell", "snapshot"))).toBe(true);
        const kept = yield* store.loadThread(ENVIRONMENT_ID, THREAD_ID);
        expect(Option.getOrThrow(kept).snapshotSequence).toBe(2);
      } finally {
        setListScrolling(false, scrollOwner);
      }
    }),
  );
});
