import {
  ORCHESTRATION_CACHE_SCHEMA_VERSION,
  ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
  COMPACT_THREAD_CACHE_SCHEMA_VERSION,
  Persistence,
  type ConnectionPersistenceError,
  StoredOrchestrationThreadSnapshot,
} from "@t3tools/client-runtime/platform";
import { ServerConfigDigestCache } from "@t3tools/client-runtime/rpc";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadDetailSnapshot,
  type ServerConfig,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

vi.mock("expo-sqlite", () => ({ openDatabaseSync: vi.fn() }));

import * as MobileDatabase from "../persistence/mobile-database-service";
import {
  resetBootSnapshotMemoryCacheForTests,
  updateBootSnapshot,
} from "../persistence/boot-snapshot";
import { setListScrolling } from "../lib/list-scroll-activity";
import { layer, make } from "./environment-cache-store";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const PROVIDER_INSTANCE_ID = ProviderInstanceId.make("codex");
const NOW = DateTime.makeUnsafe("2026-07-29T12:00:00.000Z");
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

function makeDatabase() {
  const values = new Map<string, string>();
  const schemaVersions = new Map<string, number>();
  const removed: Array<string> = [];
  const database = MobileDatabase.MobileDatabase.of({
    loadCache: (environmentId, kind, cacheKey) =>
      Effect.succeed(Option.fromUndefinedOr(values.get(cacheId(environmentId, kind, cacheKey)))),
    listCache: (kind) =>
      Effect.sync(() =>
        [...values.entries()]
          .filter(([key]) => key.split(":")[1] === kind)
          .map(([, payload]) => payload),
      ),
    saveCache: (environmentId, kind, cacheKey, schemaVersion, payload) =>
      Effect.sync(() => {
        const id = cacheId(environmentId, kind, cacheKey);
        values.set(id, payload);
        schemaVersions.set(id, schemaVersion);
      }),
    removeCache: (environmentId, kind, cacheKey) =>
      Effect.sync(() => {
        const id = cacheId(environmentId, kind, cacheKey);
        removed.push(id);
        values.delete(id);
      }),
    clearCacheKind: (environmentId, kind) =>
      Effect.sync(() => {
        for (const key of values.keys()) {
          if (key.startsWith(`${environmentId}:${kind}:`)) values.delete(key);
        }
      }),
    clearEnvironmentCache: (environmentId) =>
      Effect.sync(() => {
        for (const key of values.keys()) {
          if (key.startsWith(`${environmentId}:`)) values.delete(key);
        }
      }),
    clearAllCaches: Effect.sync(() => values.clear()),
    inspectCaches: Effect.succeed([]),
    loadPreferencesJson: Effect.succeedNone,
    savePreferencesJson: () => Effect.void,
  });
  return { database, removed, schemaVersions, values };
}

describe("mobile SQLite environment cache store", () => {
  it.effect("loads a V5 record and migrates to V6 on the next save without losing items", () =>
    Effect.gen(function* () {
      const memory = makeDatabase();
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
      const memory = makeDatabase();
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

  it.effect("round-trips V5 exactly and restores shared items before returning to a consumer", () =>
    Effect.gen(function* () {
      const memory = makeDatabase();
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
      expect(encoded.schemaVersion).toBe(6);
      expect(memory.schemaVersions.get(id)).toBe(6);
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

  it.effect("keeps a full projection when visible rows cannot reproduce the original items", () =>
    Effect.gen(function* () {
      const memory = makeDatabase();
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
      );
      const original = threadSnapshotWithItems();
      const local = original.projection.turnItems[0]!;
      for (const turnItems of [
        [{ ...local }, original.projection.turnItems[1]!],
        [{ ...local, message: "Newer than the visible row." }, original.projection.turnItems[1]!],
        original.projection.turnItems.toReversed(),
      ]) {
        const snapshot = { ...original, projection: { ...original.projection, turnItems } };
        yield* store.saveThread(ENVIRONMENT_ID, snapshot);
        const raw = memory.values.get(cacheId(ENVIRONMENT_ID, "thread", THREAD_ID))!;
        const encoded = JSON.parse(raw);
        expect(encoded.schemaVersion).toBe(6);
        expect(encoded.snapshot.turnItemsOmitLocalVisible).toBe(false);
        expect(encoded.snapshot.turnItemCount).toBe(2);
        expect(encoded.snapshot.projection.turnItems).toHaveLength(2);
        expect(Option.getOrThrow(yield* store.loadThread(ENVIRONMENT_ID, THREAD_ID))).toEqual(
          snapshot,
        );
      }
    }),
  );

  it.effect("round-trips V2 shell and thread DateTime fields with the shared cache schema", () =>
    Effect.gen(function* () {
      const memory = makeDatabase();
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
      );

      const origin = {
        serverVersion: "1.0.0",
        databaseMigration: 70,
        omitIdleSubagents: true,
        omitOlderSettled: false,
        snapshotAt: 1_800_000_000_000,
      };
      yield* store.saveShell(ENVIRONMENT_ID, SHELL_SNAPSHOT, origin);
      yield* store.saveThread(ENVIRONMENT_ID, THREAD_SNAPSHOT);

      const shell = Option.getOrThrow(yield* store.loadShell(ENVIRONMENT_ID));
      const thread = Option.getOrThrow(yield* store.loadThread(ENVIRONMENT_ID, THREAD_ID));

      expect(shell.origin).toEqual(origin);

      expect(DateTime.formatIso(shell.threads[0]!.updatedAt)).toBe("2026-07-29T12:00:00.000Z");
      expect(DateTime.formatIso(shell.threads[0]!.latestUserMessageAt!)).toBe(
        "2026-07-29T12:00:00.000Z",
      );
      expect(DateTime.formatIso(shell.threads[0]!.titleRegeneration!.startedAt)).toBe(
        "2026-07-29T12:00:00.000Z",
      );
      expect(DateTime.formatIso(shell.threads[0]!.activityRunStartedAt!)).toBe(
        "2026-07-29T12:00:00.000Z",
      );
      expect(DateTime.formatIso(shell.threads[0]!.unsettledAt!)).toBe("2026-07-29T12:00:00.000Z");
      expect(DateTime.formatIso(thread.projection.thread.updatedAt)).toBe(
        "2026-07-29T12:00:00.000Z",
      );
      expect(memory.schemaVersions.get(cacheId(ENVIRONMENT_ID, "shell", "snapshot"))).toBe(
        ORCHESTRATION_CACHE_SCHEMA_VERSION,
      );
      expect(memory.schemaVersions.get(cacheId(ENVIRONMENT_ID, "thread", THREAD_ID))).toBe(
        COMPACT_THREAD_CACHE_SCHEMA_VERSION,
      );
    }),
  );

  it.effect("returns cached threads before their pull request links, which load after", () =>
    Effect.gen(function* () {
      const memory = makeDatabase();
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

  it.effect("keeps cached threads when their pull request links cannot be read", () => {
    const messages: Array<unknown> = [];
    const logger = Logger.make(({ message }) => {
      messages.push(message);
    });
    return Effect.gen(function* () {
      const memory = makeDatabase();
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
      );
      const link: ThreadPullRequestLink = {
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 5,
        url: "https://github.com/pingdotgg/t3code/pull/5",
        source: "agent",
        linkedAt: "2026-07-29T12:00:00.000Z",
        snapshot: null,
        stack: null,
      };
      const readable = {
        ...SHELL_SNAPSHOT.threads[0]!,
        id: ThreadId.make("thread-2"),
        pullRequests: [link],
      };
      yield* store.saveShell(ENVIRONMENT_ID, {
        ...SHELL_SNAPSHOT,
        threads: [SHELL_SNAPSHOT.threads[0]!, readable],
      });
      const id = cacheId(ENVIRONMENT_ID, "shell", "snapshot");
      const payload = JSON.parse(memory.values.get(id)!);
      payload.snapshot.threads[0].pullRequests = [{ number: -1 }];
      memory.values.set(id, JSON.stringify(payload));

      const shell = Option.getOrThrow(yield* store.loadShell(ENVIRONMENT_ID));
      expect(shell.threads.map((thread) => thread.id)).toEqual([THREAD_ID, readable.id]);
      const links = yield* Effect.forkChild(shell.loadPullRequests!);
      yield* TestClock.adjust("1 millis");
      expect([...(yield* Fiber.join(links))]).toEqual([[readable.id, [link]]]);
      expect(messages).toHaveLength(1);
      expect(memory.removed).toEqual([]);
    }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
  });

  it.effect("does not write a save that a removal, clear, or newer save overtook", () =>
    Effect.gen(function* () {
      const id = cacheId(ENVIRONMENT_ID, "thread", THREAD_ID);
      const overtake = Effect.fn("overtake")(function* (
        later: (
          store: Effect.Success<ReturnType<typeof make>>,
        ) => Effect.Effect<void, ConnectionPersistenceError>,
      ) {
        const memory = makeDatabase();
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

  it.effect(
    "does not publish a boot cursor for a thread removed while its row write is pending",
    () =>
      Effect.gen(function* () {
        resetBootSnapshotMemoryCacheForTests();
        const memory = makeDatabase();
        const writeStarted = yield* Deferred.make<void>();
        const releaseWrite = yield* Deferred.make<void>();
        const store = yield* make().pipe(
          Effect.provideService(
            MobileDatabase.MobileDatabase,
            MobileDatabase.MobileDatabase.of({
              ...memory.database,
              saveCache: (environmentId, kind, cacheKey, schemaVersion, payload) =>
                Deferred.succeed(writeStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseWrite)),
                  Effect.andThen(
                    memory.database.saveCache(
                      environmentId,
                      kind,
                      cacheKey,
                      schemaVersion,
                      payload,
                    ),
                  ),
                ),
            }),
          ),
        );
        const save = yield* store
          .saveThread(ENVIRONMENT_ID, THREAD_SNAPSHOT)
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(writeStarted);
        yield* store.removeThread(ENVIRONMENT_ID, THREAD_ID);
        yield* Deferred.succeed(releaseWrite, undefined);
        yield* Fiber.join(save);
        expect(store.readBootSyncCursorSync?.(ENVIRONMENT_ID)).toBeUndefined();
        resetBootSnapshotMemoryCacheForTests();
      }),
  );

  it.effect("removes the older copy of a thread that grew past the cache limit", () =>
    Effect.gen(function* () {
      const memory = makeDatabase();
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
      );
      const id = cacheId(ENVIRONMENT_ID, "thread", THREAD_ID);
      yield* store.saveThread(ENVIRONMENT_ID, threadSnapshotWithItems());
      expect(memory.values.has(id)).toBe(true);
      yield* store.saveThread(ENVIRONMENT_ID, threadSnapshotWithManyItems(2, "x".repeat(200_000)));
      expect(memory.values.has(id)).toBe(false);
      expect(memory.removed).toEqual([id]);
    }),
  );

  it.effect("defers cache writes while a list is scrolling and flushes once idle", () =>
    Effect.gen(function* () {
      const memory = makeDatabase();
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

  it.effect("deletes a corrupt cache record and treats it as a miss", () =>
    Effect.gen(function* () {
      const memory = makeDatabase();
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
      );
      const id = cacheId(ENVIRONMENT_ID, "vcs-refs", "/repo");
      memory.values.set(id, "{not-json");

      expect(yield* store.loadVcsRefs(ENVIRONMENT_ID, "/repo")).toEqual(Option.none());
      expect(memory.removed).toEqual([id]);
    }),
  );

  it.effect("syncs boot cursors from shell/thread saves and clears them on clear()", () =>
    Effect.gen(function* () {
      resetBootSnapshotMemoryCacheForTests();
      const memory = makeDatabase();
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, memory.database),
      );
      const origin = {
        serverVersion: "1.2.3",
        databaseMigration: 98,
        omitIdleSubagents: true,
        omitOlderSettled: true,
        snapshotAt: 1_700_000_000_000,
        knownProjectIdentities: "identities-abc",
      };
      yield* store.saveShell(ENVIRONMENT_ID, SHELL_SNAPSHOT, origin);
      yield* store.saveThread(ENVIRONMENT_ID, THREAD_SNAPSHOT);

      const cursor = store.readBootSyncCursorSync?.(ENVIRONMENT_ID);
      expect(cursor).toEqual({
        shellSequence: SHELL_SNAPSHOT.snapshotSequence,
        origin,
        knownProjectIdentities: "identities-abc",
        activeThreadId: THREAD_ID,
        threadSequence: THREAD_SNAPSHOT.snapshotSequence,
        threadSequences: new Map([[THREAD_ID, THREAD_SNAPSHOT.snapshotSequence]]),
      });

      yield* store.clear(ENVIRONMENT_ID);
      expect(store.readBootSyncCursorSync?.(ENVIRONMENT_ID)).toBeUndefined();
      resetBootSnapshotMemoryCacheForTests();
    }),
  );

  it.effect(
    "strips boot thread cursors on removeThread and oversized eviction, and publishes knownConfigDigest only after SQLite save succeeds",
    () =>
      Effect.gen(function* () {
        resetBootSnapshotMemoryCacheForTests();
        const memory = makeDatabase();
        const releaseConfigSave = yield* Deferred.make<void>();
        const configSaveStarted = yield* Deferred.make<void>();
        const gatedDatabase = MobileDatabase.MobileDatabase.of({
          ...memory.database,
          saveCache: (environmentId, kind, cacheKey, schemaVersion, payload) =>
            kind === "server-config" && cacheKey === "config-digest"
              ? Deferred.succeed(configSaveStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseConfigSave)),
                  Effect.andThen(
                    memory.database.saveCache(
                      environmentId,
                      kind,
                      cacheKey,
                      schemaVersion,
                      payload,
                    ),
                  ),
                )
              : memory.database.saveCache(environmentId, kind, cacheKey, schemaVersion, payload),
        });
        const serviceLayer = layer.pipe(
          Layer.provide(Layer.succeed(MobileDatabase.MobileDatabase, gatedDatabase)),
        );

        yield* Effect.gen(function* () {
          const store = yield* Persistence.EnvironmentCacheStore;
          const digestCache = yield* ServerConfigDigestCache;

          // Oversized eviction must remove the thread from bootSnapshot.syncCursors.
          yield* store.saveThread(ENVIRONMENT_ID, threadSnapshotWithItems());
          expect(store.readBootSyncCursorSync?.(ENVIRONMENT_ID)?.activeThreadId).toBe(THREAD_ID);
          yield* store.saveThread(
            ENVIRONMENT_ID,
            threadSnapshotWithManyItems(2, "x".repeat(200_000)),
          );
          expect(store.readBootSyncCursorSync?.(ENVIRONMENT_ID)?.activeThreadId).toBeUndefined();
          expect(
            store.readBootSyncCursorSync?.(ENVIRONMENT_ID)?.threadSequences?.has(THREAD_ID),
          ).toBeFalsy();

          // Explicit removeThread must also clear the thread cursor while keeping shell cursors intact.
          yield* store.saveShell(ENVIRONMENT_ID, SHELL_SNAPSHOT);
          yield* store.saveThread(ENVIRONMENT_ID, THREAD_SNAPSHOT);
          expect(store.readBootSyncCursorSync?.(ENVIRONMENT_ID)?.activeThreadId).toBe(THREAD_ID);
          yield* store.removeThread(ENVIRONMENT_ID, THREAD_ID);
          expect(store.readBootSyncCursorSync?.(ENVIRONMENT_ID)?.shellSequence).toBe(
            SHELL_SNAPSHOT.snapshotSequence,
          );
          expect(store.readBootSyncCursorSync?.(ENVIRONMENT_ID)?.activeThreadId).toBeUndefined();
          expect(
            store.readBootSyncCursorSync?.(ENVIRONMENT_ID)?.threadSequences?.has(THREAD_ID),
          ).toBeFalsy();

          // ServerConfigDigestCache.set must not advertise knownConfigDigest in bootSnapshot before SQLite finishes saving.
          const serverConfig: ServerConfig = {
            environment: {
              environmentId: ENVIRONMENT_ID,
              label: "Primary",
              platform: { os: "darwin", arch: "arm64" },
              serverVersion: "1.0.0",
              capabilities: { repositoryIdentity: true, connectionProbe: true },
              orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            },
            auth: {
              policy: "loopback-browser",
              bootstrapMethods: ["one-time-token"],
              sessionMethods: ["browser-session-cookie", "bearer-access-token"],
              sessionCookieName: "t3_session",
            },
            cwd: "/workspace",
            keybindingsConfigPath: "/workspace/keybindings.json",
            keybindings: [],
            issues: [],
            providers: [],
            availableEditors: [],
            observability: {
              logsDirectoryPath: "/workspace/logs",
              localTracingEnabled: false,
              otlpTracesEnabled: false,
              otlpMetricsEnabled: false,
              otlpLogsEnabled: false,
            },
            settings: DEFAULT_SERVER_SETTINGS,
          };
          const saveFiber = yield* digestCache.set!(ENVIRONMENT_ID, {
            digest: "digest-atomic-1",
            config: serverConfig,
          }).pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(configSaveStarted);
          expect(digestCache.getSync?.(ENVIRONMENT_ID)?.digest).toBe("digest-atomic-1");
          expect(store.readBootSyncCursorSync?.(ENVIRONMENT_ID)?.knownConfigDigest).toBeUndefined();

          // A superseding set while the first save is blocked must win both SQLite and boot cursor.
          const secondSaveFiber = yield* digestCache.set!(ENVIRONMENT_ID, {
            digest: "digest-atomic-2",
            config: serverConfig,
          }).pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.succeed(releaseConfigSave, undefined);
          yield* Fiber.join(saveFiber);
          yield* Fiber.join(secondSaveFiber);
          expect(digestCache.getSync?.(ENVIRONMENT_ID)?.digest).toBe("digest-atomic-2");
          expect(store.readBootSyncCursorSync?.(ENVIRONMENT_ID)?.knownConfigDigest).toBe(
            "digest-atomic-2",
          );
          const persistedDigest = yield* memory.database.loadCache(
            ENVIRONMENT_ID,
            "server-config",
            "config-digest",
          );
          expect(JSON.parse(Option.getOrThrow(persistedDigest)).digest).toBe("digest-atomic-2");

          // Saving a shell without origin must strip any stale origin / knownProjectIdentities.
          yield* store.saveShell(ENVIRONMENT_ID, SHELL_SNAPSHOT, {
            serverVersion: "1.0.0",
            databaseMigration: 42,
            omitIdleSubagents: true,
            omitOlderSettled: true,
            snapshotAt: 1_700_000_000_000,
            knownProjectIdentities: "fp-old",
          });
          expect(store.readBootSyncCursorSync?.(ENVIRONMENT_ID)?.origin?.snapshotAt).toBe(
            1_700_000_000_000,
          );
          expect(store.readBootSyncCursorSync?.(ENVIRONMENT_ID)?.knownProjectIdentities).toBe(
            "fp-old",
          );
          yield* store.saveShell(ENVIRONMENT_ID, {
            ...SHELL_SNAPSHOT,
            snapshotSequence: SHELL_SNAPSHOT.snapshotSequence + 1,
          });
          expect(store.readBootSyncCursorSync?.(ENVIRONMENT_ID)?.origin).toBeUndefined();
          expect(
            store.readBootSyncCursorSync?.(ENVIRONMENT_ID)?.knownProjectIdentities,
          ).toBeUndefined();
          expect(store.readBootSyncCursorSync?.(ENVIRONMENT_ID)?.shellSequence).toBe(
            SHELL_SNAPSHOT.snapshotSequence + 1,
          );
        }).pipe(Effect.provide(serviceLayer));

        resetBootSnapshotMemoryCacheForTests();
      }),
  );

  it.effect(
    "schema-decodes ServerConfigDigestCache hits, rejects malformed payloads, and lets clear cancel in-flight digest saves",
    () =>
      Effect.gen(function* () {
        resetBootSnapshotMemoryCacheForTests();

        const memory = makeDatabase();
        const saveStarted = yield* Deferred.make<void>();
        const releaseSave = yield* Deferred.make<void>();
        let blockNextSave = false;
        const loadStarted = yield* Deferred.make<void>();
        const releaseLoad = yield* Deferred.make<void>();
        let blockNextLoad = false;
        const baseSave = memory.database.saveCache;
        const interceptedDatabase: MobileDatabase.MobileDatabase["Service"] = {
          ...memory.database,
          loadCache: (environmentId, kind, cacheKey) =>
            Effect.gen(function* () {
              if (kind === "server-config" && cacheKey === "config-digest" && blockNextLoad) {
                blockNextLoad = false;
                yield* Deferred.succeed(loadStarted, undefined);
                yield* Deferred.await(releaseLoad);
              }
              return yield* memory.database.loadCache(environmentId, kind, cacheKey);
            }),
          saveCache: (environmentId, kind, cacheKey, schemaVersion, payload) =>
            Effect.gen(function* () {
              if (kind === "server-config" && cacheKey === "config-digest" && blockNextSave) {
                blockNextSave = false;
                yield* Deferred.succeed(saveStarted, undefined);
                yield* Deferred.await(releaseSave);
              }
              return yield* baseSave(environmentId, kind, cacheKey, schemaVersion, payload);
            }),
        };

        const serviceLayer = layer.pipe(
          Layer.provide(Layer.succeed(MobileDatabase.MobileDatabase, interceptedDatabase)),
        );

        const serverConfig: ServerConfig = {
          environment: {
            environmentId: ENVIRONMENT_ID,
            label: "Primary",
            platform: { os: "darwin", arch: "arm64" },
            serverVersion: "1.0.0",
            capabilities: { repositoryIdentity: true, connectionProbe: true },
            orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          },
          auth: {
            policy: "loopback-browser",
            bootstrapMethods: ["one-time-token"],
            sessionMethods: ["browser-session-cookie", "bearer-access-token"],
            sessionCookieName: "t3_session",
          },
          cwd: "/workspace",
          keybindingsConfigPath: "/workspace/keybindings.json",
          keybindings: [],
          issues: [],
          providers: [],
          availableEditors: [],
          observability: {
            logsDirectoryPath: "/workspace/logs",
            localTracingEnabled: false,
            otlpTracesEnabled: false,
            otlpMetricsEnabled: false,
            otlpLogsEnabled: false,
          },
          settings: DEFAULT_SERVER_SETTINGS,
        };

        // 1. Cold read from SQLite decodes DurationFromMillis fields as real Duration values.
        yield* Effect.gen(function* () {
          const digestCache = yield* ServerConfigDigestCache;
          yield* digestCache.set!(ENVIRONMENT_ID, {
            digest: "digest-schema-1",
            config: serverConfig,
          });
        }).pipe(Effect.provide(serviceLayer));

        const coldLayer = layer.pipe(
          Layer.provide(Layer.succeed(MobileDatabase.MobileDatabase, interceptedDatabase)),
        );
        yield* Effect.gen(function* () {
          const digestCache = yield* ServerConfigDigestCache;
          const loaded = Option.getOrThrow(yield* digestCache.get!(ENVIRONMENT_ID));
          expect(loaded.digest).toBe("digest-schema-1");
          expect(Duration.isDuration(loaded.config.settings.automaticGitFetchInterval)).toBe(true);
          expect(Duration.isDuration(loaded.config.settings.providerHealthRefreshInterval)).toBe(
            true,
          );
        }).pipe(Effect.provide(coldLayer));

        // 2. Malformed payload (empty platform / auth) is rejected and purged instead of cast.
        const rawDigestKey = cacheId(ENVIRONMENT_ID, "server-config", "config-digest");
        const tampered = JSON.parse(memory.values.get(rawDigestKey)!);
        tampered.config.environment.platform = {};
        tampered.config.auth = {};
        memory.values.set(rawDigestKey, JSON.stringify(tampered));
        const tamperedLayer = layer.pipe(
          Layer.provide(Layer.succeed(MobileDatabase.MobileDatabase, interceptedDatabase)),
        );
        yield* Effect.gen(function* () {
          const digestCache = yield* ServerConfigDigestCache;
          expect(yield* digestCache.get!(ENVIRONMENT_ID)).toEqual(Option.none());
          expect(memory.values.has(rawDigestKey)).toBe(false);
        }).pipe(Effect.provide(tamperedLayer));

        // 3. clear() cancels an in-flight set so the removed environment's digest is not restored.
        blockNextSave = true;
        yield* Effect.gen(function* () {
          const store = yield* Persistence.EnvironmentCacheStore;
          const digestCache = yield* ServerConfigDigestCache;
          const setFiber = yield* digestCache.set!(ENVIRONMENT_ID, {
            digest: "digest-removed",
            config: serverConfig,
          }).pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(saveStarted);
          const clearFiber = yield* store
            .clear(ENVIRONMENT_ID)
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.succeed(releaseSave, undefined);
          yield* Fiber.join(setFiber);
          yield* Fiber.join(clearFiber);
          expect(digestCache.getSync?.(ENVIRONMENT_ID)).toBeUndefined();
          expect(store.readBootSyncCursorSync?.(ENVIRONMENT_ID)?.knownConfigDigest).toBeUndefined();
          expect(memory.values.has(rawDigestKey)).toBe(false);

          // 4. Null threadSequences in boot snapshot does not throw.
          updateBootSnapshot({
            syncCursors: {
              [ENVIRONMENT_ID]: {
                shellSequence: 9,
                threadSequences: null as unknown as Readonly<Record<string, number>>,
              },
            },
          });
          expect(store.readBootSyncCursorSync?.(ENVIRONMENT_ID)?.shellSequence).toBe(9);
          expect(store.readBootSyncCursorSync?.(ENVIRONMENT_ID)?.threadSequences).toBeUndefined();
        }).pipe(Effect.provide(serviceLayer));

        // 5. A read queued behind another read must not reinstall a digest that delete() removes.
        yield* Effect.gen(function* () {
          const digestCache = yield* ServerConfigDigestCache;
          yield* digestCache.set!(ENVIRONMENT_ID, {
            digest: "digest-deleted",
            config: serverConfig,
          });
        }).pipe(
          Effect.provide(
            layer.pipe(
              Layer.provide(Layer.succeed(MobileDatabase.MobileDatabase, interceptedDatabase)),
            ),
          ),
        );
        expect(memory.values.has(rawDigestKey)).toBe(true);
        blockNextLoad = true;
        yield* Effect.gen(function* () {
          const digestCache = yield* ServerConfigDigestCache;
          const firstRead = yield* digestCache.get!(ENVIRONMENT_ID).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          yield* Deferred.await(loadStarted);
          const queuedRead = yield* digestCache.get!(ENVIRONMENT_ID).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          const removal = yield* digestCache.delete!(ENVIRONMENT_ID).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          yield* Deferred.succeed(releaseLoad, undefined);
          expect(yield* Fiber.join(firstRead)).toEqual(Option.none());
          expect(yield* Fiber.join(queuedRead)).toEqual(Option.none());
          yield* Fiber.join(removal);
          expect(digestCache.getSync?.(ENVIRONMENT_ID)).toBeUndefined();
          expect(memory.values.has(rawDigestKey)).toBe(false);
        }).pipe(
          Effect.provide(
            layer.pipe(
              Layer.provide(Layer.succeed(MobileDatabase.MobileDatabase, interceptedDatabase)),
            ),
          ),
        );

        resetBootSnapshotMemoryCacheForTests();
      }),
  );
});
