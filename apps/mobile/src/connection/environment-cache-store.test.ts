import {
  ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
  COMPACT_THREAD_CACHE_SCHEMA_VERSION,
  type ConnectionPersistenceError,
  StoredOrchestrationThreadSnapshot,
} from "@t3tools/client-runtime/platform";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadDetailSnapshot,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as MobileDatabase from "../persistence/mobile-database";
import { setListScrolling } from "../lib/list-scroll-activity";
import { make } from "./environment-cache-store";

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

  it.effect("holds the thread lock until an interrupted SQLite write settles", () =>
    Effect.gen(function* () {
      const memory = makeDatabase();
      let writeStartedResolve!: () => void;
      const writeStarted = new Promise<void>((res) => {
        writeStartedResolve = res;
      });
      let releaseFirstWrite!: () => void;
      const firstWriteGate = new Promise<void>((res) => {
        releaseFirstWrite = res;
      });
      let saveCalls = 0;
      const events: Array<string> = [];
      const originalSaveCache = memory.database.saveCache;
      const delayedDatabase = {
        ...memory.database,
        saveCache: (
          environmentId: EnvironmentId,
          kind: MobileDatabase.ClientCacheKind,
          cacheKey: string,
          schemaVersion: number,
          payload: string,
        ) => {
          if (kind === "thread" && cacheKey === THREAD_ID) {
            saveCalls += 1;
            if (saveCalls === 2) {
              return Effect.promise(async () => {
                writeStartedResolve();
                await firstWriteGate;
                events.push("stale-settled");
              }).pipe(
                Effect.andThen(
                  originalSaveCache(environmentId, kind, cacheKey, schemaVersion, payload),
                ),
              );
            }
          }
          return originalSaveCache(environmentId, kind, cacheKey, schemaVersion, payload);
        },
      };
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, delayedDatabase),
      );

      yield* store.saveThread(ENVIRONMENT_ID, { ...THREAD_SNAPSHOT, snapshotSequence: 7 });

      const staleFiber = yield* store.updateThread!(ENVIRONMENT_ID, THREAD_ID, () =>
        Option.some({ ...THREAD_SNAPSHOT, snapshotSequence: 8 }),
      ).pipe(Effect.forkChild);
      yield* Effect.promise(() => writeStarted);

      const interrupting = yield* Fiber.interrupt(staleFiber).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      let observedBeforeReset: number | undefined;
      const resetFiber = yield* store.updateThread!(ENVIRONMENT_ID, THREAD_ID, (disk) => {
        events.push("reset-entered");
        observedBeforeReset = Option.getOrUndefined(disk)?.snapshotSequence;
        return Option.some({ ...THREAD_SNAPSHOT, snapshotSequence: 6 });
      }).pipe(Effect.forkChild({ startImmediately: true }));

      // An unrelated thread save completes through the same pipeline while resetFiber stays blocked on the thread lock.
      const barrierThreadId = ThreadId.make("thread-mobile-lock-barrier");
      yield* store.saveThread(ENVIRONMENT_ID, {
        ...THREAD_SNAPSHOT,
        snapshotSequence: 1,
        projection: {
          ...THREAD_SNAPSHOT.projection,
          thread: { ...THREAD_SNAPSHOT.projection.thread, id: barrierThreadId },
        },
      });
      expect(observedBeforeReset).toBeUndefined();

      releaseFirstWrite();
      yield* Fiber.join(interrupting);
      yield* Fiber.join(resetFiber);

      expect(events).toEqual(["stale-settled", "reset-entered"]);
      expect(observedBeforeReset).toBe(8);
      const final = Option.getOrThrow(yield* store.loadThread(ENVIRONMENT_ID, THREAD_ID));
      expect(final.snapshotSequence).toBe(6);
    }),
  );

  it.effect("holds the thread lock until an interrupted corrupt-record discard settles", () =>
    Effect.gen(function* () {
      const memory = makeDatabase();
      const id = cacheId(ENVIRONMENT_ID, "thread", THREAD_ID);
      memory.values.set(id, "{corrupt json");

      let removeStartedResolve!: () => void;
      const removeStarted = new Promise<void>((res) => {
        removeStartedResolve = res;
      });
      let releaseRemove!: () => void;
      const removeGate = new Promise<void>((res) => {
        releaseRemove = res;
      });
      const events: Array<string> = [];
      let saveStarted = false;
      const originalRemoveCache = memory.database.removeCache;
      const originalSaveCache = memory.database.saveCache;
      const delayedDatabase = {
        ...memory.database,
        removeCache: (
          environmentId: EnvironmentId,
          kind: MobileDatabase.ClientCacheKind,
          cacheKey: string,
        ) =>
          Effect.promise(async () => {
            removeStartedResolve();
            await removeGate;
            events.push("remove-settled");
          }).pipe(Effect.andThen(originalRemoveCache(environmentId, kind, cacheKey))),
        saveCache: (
          environmentId: EnvironmentId,
          kind: MobileDatabase.ClientCacheKind,
          cacheKey: string,
          schemaVersion: number,
          payload: string,
        ) => {
          if (kind === "thread" && cacheKey === THREAD_ID) {
            saveStarted = true;
            events.push("save-started");
          }
          return originalSaveCache(environmentId, kind, cacheKey, schemaVersion, payload);
        },
      };
      const store = yield* make().pipe(
        Effect.provideService(MobileDatabase.MobileDatabase, delayedDatabase),
      );

      const loadFiber = yield* store.loadThread(ENVIRONMENT_ID, THREAD_ID).pipe(Effect.forkChild);
      yield* Effect.promise(() => removeStarted);

      const interrupting = yield* Fiber.interrupt(loadFiber).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      const saveFiber = yield* store
        .saveThread(ENVIRONMENT_ID, { ...THREAD_SNAPSHOT, snapshotSequence: 6 })
        .pipe(Effect.forkChild({ startImmediately: true }));

      // An unrelated thread save completes through the same pipeline while saveFiber stays blocked on the thread lock.
      const barrierThreadId = ThreadId.make("thread-mobile-corrupt-barrier");
      yield* store.saveThread(ENVIRONMENT_ID, {
        ...THREAD_SNAPSHOT,
        snapshotSequence: 1,
        projection: {
          ...THREAD_SNAPSHOT.projection,
          thread: { ...THREAD_SNAPSHOT.projection.thread, id: barrierThreadId },
        },
      });
      expect(saveStarted).toBe(false);

      releaseRemove();
      yield* Fiber.join(interrupting);
      yield* Fiber.join(saveFiber);

      expect(events).toEqual(["remove-settled", "save-started"]);
      expect(saveStarted).toBe(true);
      const final = Option.getOrThrow(yield* store.loadThread(ENVIRONMENT_ID, THREAD_ID));
      expect(final.snapshotSequence).toBe(6);
    }),
  );
});
