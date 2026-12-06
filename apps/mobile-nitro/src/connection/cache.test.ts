import { describe, expect, it } from "@effect/vitest";
import { Persistence } from "@t3tools/client-runtime/platform";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ThreadDetailSnapshot,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";

const filesMock = new Map<string, string>();
let writeHook: ((path: string, contents: string) => Promise<void>) | undefined;
let removeHook: ((path: string) => Promise<void>) | undefined;

vi.mock("../platform/native.ts", () => ({
  t3Platform: () => ({
    readCacheFile: async (path: string) => filesMock.get(path),
    writeCacheFile: async (path: string, contents: string) => {
      if (writeHook !== undefined) {
        await writeHook(path, contents);
      }
      filesMock.set(path, contents);
    },
    removeCacheFiles: async (path: string) => {
      if (removeHook !== undefined) {
        await removeHook(path);
      }
      filesMock.delete(path);
    },
    cacheFilesSize: async () => 0,
  }),
}));

vi.mock("../ui/uikit.ts", () => ({
  isListScrolling: () => false,
  waitForScrollIdle: async () => undefined,
}));

import { layer as nitroCacheLayer } from "./cache.ts";
import { createEnvironmentQueryStore, hashQueryKey } from "./queryCache.ts";

describe("createEnvironmentQueryStore", () => {
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");

  it.effect("serves memory hits immediately and survives cold reloads from disk", () =>
    Effect.gen(function* () {
      const files = new Map<string, string>();
      let reads = 0;
      const backend = {
        readFile: async (path: string) => {
          reads += 1;
          return files.get(path);
        },
        writeFile: async (path: string, contents: string) => {
          files.set(path, contents);
        },
      };

      const first = createEnvironmentQueryStore(backend);
      yield* first.store.save(envA, '["pull-requests","list"]', '{"entries":[1]}');
      const memoryHit = yield* first.store.load(envA, '["pull-requests","list"]');
      expect(memoryHit).toEqual(Option.some('{"entries":[1]}'));
      expect(reads).toBe(0);

      // Simulate a cold restart with a fresh in-memory cache over the same disk files.
      const reopened = createEnvironmentQueryStore(backend);
      const diskHit = yield* reopened.store.load(envA, '["pull-requests","list"]');
      expect(diskHit).toEqual(Option.some('{"entries":[1]}'));
      expect(reads).toBe(1);
    }),
  );

  it.effect("clears only the target environment and ignores corrupt or mismatched files", () =>
    Effect.gen(function* () {
      const files = new Map<string, string>();
      const queryStore = createEnvironmentQueryStore({
        readFile: async (path) => files.get(path),
        writeFile: async (path, contents) => {
          files.set(path, contents);
        },
      });

      yield* queryStore.store.save(envA, "key-1", "payload-a");
      yield* queryStore.store.save(envB, "key-1", "payload-b");

      queryStore.clearEnvironment(envA);
      files.clear();

      expect(yield* queryStore.store.load(envA, "key-1")).toEqual(Option.none());
      expect(yield* queryStore.store.load(envB, "key-1")).toEqual(Option.some("payload-b"));

      // Corrupt disk payload returns None safely.
      const key = "corrupt-key";
      files.set(`${encodeURIComponent(envA)}/queries/${hashQueryKey(key)}.json`, "{bad json");
      expect(yield* queryStore.store.load(envA, key)).toEqual(Option.none());

      // Mismatched envelope key returns None safely (protects against hash collisions).
      files.set(
        `${encodeURIComponent(envA)}/queries/${hashQueryKey(key)}.json`,
        JSON.stringify({ key: "different-key", payload: "wrong" }),
      );
      expect(yield* queryStore.store.load(envA, key)).toEqual(Option.none());
    }),
  );
});

describe("NitroCache thread writes", () => {
  it.effect("holds the thread lock until an interrupted native write settles", () =>
    Effect.gen(function* () {
      filesMock.clear();
      writeHook = undefined;
      const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
      const environmentId = EnvironmentId.make("env-nitro-lock");
      const threadId = ThreadId.make("thread-nitro-lock");
      const projectId = ProjectId.make("project-nitro-lock");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const makeSnapshot = (
        snapshotSequence: number,
        title: string,
      ): OrchestrationV2ThreadDetailSnapshot => ({
        snapshotSequence,
        projection: {
          thread: {
            id: threadId,
            projectId,
            title,
            providerInstanceId,
            modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
            forkedFrom: null,
            createdBy: "user",
            creationSource: "mobile",
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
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
          updatedAt: now,
        },
      });

      yield* Effect.gen(function* () {
        const store = yield* Persistence.EnvironmentCacheStore;
        yield* store.saveThread(environmentId, makeSnapshot(7, "Base"));

        let writeStartedResolve!: () => void;
        const writeStarted = new Promise<void>((res) => {
          writeStartedResolve = res;
        });
        let releaseStaleWrite!: () => void;
        const staleWriteGate = new Promise<void>((res) => {
          releaseStaleWrite = res;
        });
        const events: Array<string> = [];
        let pausedOnce = false;
        writeHook = async (path) => {
          if (!pausedOnce && path.includes(encodeURIComponent(threadId))) {
            pausedOnce = true;
            writeStartedResolve();
            await staleWriteGate;
            events.push("stale-settled");
          }
        };

        const staleFiber = yield* store.updateThread!(environmentId, threadId, () =>
          Option.some(makeSnapshot(8, "Stale")),
        ).pipe(Effect.forkChild);
        yield* Effect.promise(() => writeStarted);

        const interrupting = yield* Fiber.interrupt(staleFiber).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        let observedBeforeReset: number | undefined;
        const resetFiber = yield* store.updateThread!(environmentId, threadId, (disk) => {
          events.push("reset-entered");
          observedBeforeReset = Option.getOrUndefined(disk)?.snapshotSequence;
          return Option.some(makeSnapshot(6, "Restored"));
        }).pipe(Effect.forkChild({ startImmediately: true }));

        // An unrelated thread save completes through the same pipeline while resetFiber stays blocked on the thread lock.
        const barrierThreadId = ThreadId.make("thread-nitro-lock-barrier");
        const barrierSnapshot = makeSnapshot(1, "Barrier");
        yield* store.saveThread(environmentId, {
          ...barrierSnapshot,
          projection: {
            ...barrierSnapshot.projection,
            thread: { ...barrierSnapshot.projection.thread, id: barrierThreadId },
          },
        });
        expect(observedBeforeReset).toBeUndefined();

        releaseStaleWrite();
        yield* Fiber.join(interrupting);
        yield* Fiber.join(resetFiber);

        expect(events).toEqual(["stale-settled", "reset-entered"]);
        expect(observedBeforeReset).toBe(8);
        const final = Option.getOrThrow(yield* store.loadThread(environmentId, threadId));
        expect(final.snapshotSequence).toBe(6);
        expect(final.projection.thread.title).toBe("Restored");
      }).pipe(
        Effect.provide(nitroCacheLayer),
        Effect.ensuring(
          Effect.sync(() => {
            writeHook = undefined;
            removeHook = undefined;
            filesMock.clear();
          }),
        ),
      );
    }),
  );

  it.effect("holds the thread lock until an interrupted corrupt-record discard settles", () =>
    Effect.gen(function* () {
      filesMock.clear();
      writeHook = undefined;
      removeHook = undefined;
      const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
      const environmentId = EnvironmentId.make("env-nitro-corrupt-lock");
      const threadId = ThreadId.make("thread-nitro-corrupt-lock");
      const projectId = ProjectId.make("project-nitro-corrupt-lock");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const threadPath = `${encodeURIComponent(environmentId)}/threads/${encodeURIComponent(threadId)}.json`;
      const snapshot: OrchestrationV2ThreadDetailSnapshot = {
        snapshotSequence: 6,
        projection: {
          thread: {
            id: threadId,
            projectId,
            title: "Fresh save",
            providerInstanceId,
            modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
            forkedFrom: null,
            createdBy: "user",
            creationSource: "mobile",
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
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
          updatedAt: now,
        },
      };

      yield* Effect.gen(function* () {
        const store = yield* Persistence.EnvironmentCacheStore;
        filesMock.set(threadPath, "{corrupt json");

        let removeStartedResolve!: () => void;
        const removeStarted = new Promise<void>((res) => {
          removeStartedResolve = res;
        });
        let releaseRemove!: () => void;
        const removeGate = new Promise<void>((res) => {
          releaseRemove = res;
        });
        const events: Array<string> = [];
        let writeStarted = false;
        removeHook = async () => {
          removeStartedResolve();
          await removeGate;
          events.push("remove-settled");
        };
        writeHook = async (path) => {
          if (path === threadPath) {
            writeStarted = true;
            events.push("save-started");
          }
        };

        const loadFiber = yield* store.loadThread(environmentId, threadId).pipe(Effect.forkChild);
        yield* Effect.promise(() => removeStarted);

        const interrupting = yield* Fiber.interrupt(loadFiber).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        const saveFiber = yield* store
          .saveThread(environmentId, snapshot)
          .pipe(Effect.forkChild({ startImmediately: true }));

        // An unrelated thread save completes through the same pipeline while saveFiber stays blocked on the thread lock.
        const barrierThreadId = ThreadId.make("thread-nitro-corrupt-barrier");
        yield* store.saveThread(environmentId, {
          ...snapshot,
          projection: {
            ...snapshot.projection,
            thread: { ...snapshot.projection.thread, id: barrierThreadId },
          },
        });
        expect(writeStarted).toBe(false);

        releaseRemove();
        yield* Fiber.join(interrupting);
        yield* Fiber.join(saveFiber);

        expect(events).toEqual(["remove-settled", "save-started"]);
        expect(writeStarted).toBe(true);
        const loaded = Option.getOrThrow(yield* store.loadThread(environmentId, threadId));
        expect(loaded.snapshotSequence).toBe(6);
        expect(loaded.projection.thread.title).toBe("Fresh save");
      }).pipe(
        Effect.provide(nitroCacheLayer),
        Effect.ensuring(
          Effect.sync(() => {
            writeHook = undefined;
            removeHook = undefined;
            filesMock.clear();
          }),
        ),
      );
    }),
  );
});
