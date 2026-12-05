import {
  EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  ThreadId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import * as RpcSession from "../rpc/session.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import {
  type EnvironmentShellState,
  makeEnvironmentShellState,
  shellCommandHistoryInvalidated,
} from "./shell.ts";
import * as ShellSnapshotLoader from "./shellSnapshotHttp.ts";
import { v2Project, v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: TARGET.wsBaseUrl,
  httpAuthorization: null,
  target: TARGET,
};

const LIVE_SHELL_SNAPSHOT: OrchestrationV2ShellSnapshot = {
  ...v2ShellSnapshot,
  snapshotSequence: 1,
};

function session(client: WsRpcProtocolClient): RpcSession.RpcSession {
  return {
    client,
    initialConfig: Effect.succeed({
      shellResumeCompletionMarker: true,
      environment: { serverVersion: "1.0.0" },
    } as never),
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
}

const makePersistenceHarness = Effect.fn("test.makeShellPersistenceHarness")(function* (
  saveShell: Persistence.EnvironmentCacheStore["Service"]["saveShell"],
  cachedShell?: Persistence.CachedShellSnapshot,
) {
  const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
  const client = {
    [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(events),
  } as unknown as WsRpcProtocolClient;
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: yield* SubscriptionRef.make(Option.some(session(client))),
    prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const cache = Persistence.EnvironmentCacheStore.of({
    loadShell: () => Effect.succeed(Option.fromUndefinedOr(cachedShell)),
    saveShell,
    loadThread: () => Effect.succeedNone,
    saveThread: () => Effect.void,
    removeThread: () => Effect.void,
    loadServerConfig: () => Effect.succeedNone,
    saveServerConfig: () => Effect.void,
    loadVcsRefs: () => Effect.succeedNone,
    saveVcsRefs: () => Effect.void,
    removeVcsRefs: () => Effect.void,
    clearVcsRefs: () => Effect.void,
    clear: () => Effect.void,
  });
  const state = yield* makeEnvironmentShellState().pipe(
    Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    Effect.provideService(Persistence.EnvironmentCacheStore, cache),
    Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, {
      load: () => Effect.succeedNone,
    }),
  );
  const send = Effect.fn("test.sendShellItem")(function* (
    item: OrchestrationV2ShellStreamItem,
    ready: (snapshot: OrchestrationV2ShellSnapshot) => boolean,
  ) {
    const previous = yield* SubscriptionRef.get(state);
    yield* Queue.offer(events, item);
    return yield* SubscriptionRef.changes(state).pipe(
      Stream.filter((value) => value !== previous),
      Stream.map((value) => value.snapshot),
      Stream.filter(Option.isSome),
      Stream.map((value) => value.value),
      Stream.filter(ready),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  });
  yield* send(
    cachedShell === undefined
      ? { kind: "snapshot", snapshot: LIVE_SHELL_SNAPSHOT }
      : { kind: "synchronized" },
    () => true,
  );
  return { state, send };
});

describe("environment shell synchronization", () => {
  it.effect.each([
    { bufferSize: Infinity, expectedSequences: [51], existingRows: false },
    { bufferSize: Infinity, expectedSequences: [51], existingRows: true },
    // RpcClient defaults to a 16-event buffer, which splits larger server chunks.
    { bufferSize: 16, expectedSequences: [17, 33, 49, 51], existingRows: false },
    { bufferSize: 16, expectedSequences: [17, 33, 49, 51], existingRows: true },
  ])("batches $bufferSize events (existing: $existingRows)", (input) =>
    Effect.gen(function* () {
      const { bufferSize, expectedSequences, existingRows } = input;
      const events = yield* Queue.bounded<OrchestrationV2ShellStreamItem>(bufferSize);
      let rowVisits = 0;
      const rows = Array.from({ length: 50 }, (_, index) => ({
        ...v2ThreadShell,
        get id() {
          rowVisits += 1;
          return ThreadId.make(`thread-${index}`);
        },
      }));
      const batchSnapshot = { ...LIVE_SHELL_SNAPSHOT, threads: existingRows ? rows : [] };
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(events),
      } as unknown as WsRpcProtocolClient;
      const supervisorState = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
      const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
        Option.some(session(client)),
      );
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: supervisorState,
        session: activeSession,
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeedNone,
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeedNone,
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeedNone,
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeedNone,
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(
          ShellSnapshotLoader.ShellSnapshotLoader,
          ShellSnapshotLoader.ShellSnapshotLoader.of({
            load: () => Effect.succeedNone,
          }),
        ),
      );
      yield* SubscriptionRef.set(supervisorState, {
        desired: true,
        network: "online",
        phase: "connected",
        stage: null,
        attempt: 1,
        generation: 1,
        lastFailure: null,
        retryAt: null,
        refusedRouteIds: [],
      });
      yield* Queue.offer(events, { kind: "snapshot", snapshot: batchSnapshot });
      yield* Queue.offer(events, { kind: "synchronized" });
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((state) => state.status === "live"),
        Stream.runHead,
      );

      // Observe before publishing so no batch can arrive before the subscription.
      const observed = yield* SubscriptionRef.changes(shellState).pipe(
        Stream.drop(1),
        Stream.takeUntil(
          (state) => Option.isSome(state.snapshot) && state.snapshot.value.snapshotSequence === 51,
        ),
        Stream.runCollect,
        Effect.forkScoped({ startImmediately: true }),
      );
      rowVisits = 0;
      yield* Queue.offerAll(
        events,
        Array.from({ length: 50 }, (_, index) => ({
          kind: "thread.updated" as const,
          sequence: 2 + index,
          location: "active" as const,
          thread: {
            ...v2ThreadShell,
            get id() {
              rowVisits += 1;
              return ThreadId.make(`thread-${index}`);
            },
            title: "Updated",
          },
        })),
      );
      const states = yield* Fiber.join(observed);
      if (existingRows) {
        // Index each received batch once; distinct updates must not rescan every row.
        expect(rowVisits).toBeLessThanOrEqual(50 * (expectedSequences.length + 10));
      }
      const snapshots = states.map((state) => Option.getOrThrow(state.snapshot));
      expect(snapshots.map((snapshot) => snapshot.snapshotSequence)).toEqual(expectedSequences);
      expect(snapshots.at(-1)!.threads.map((thread) => thread.id)).toEqual(
        Array.from({ length: 50 }, (_, index) => `thread-${index}`),
      );

      const removedObserved = yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter(
          (state) => Option.isSome(state.snapshot) && state.snapshot.value.snapshotSequence === 52,
        ),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Queue.offerAll(events, [
        { kind: "future.event", sequence: 99 } as never,
        {
          kind: "thread.removed",
          sequence: 52,
          location: "active",
          threadId: ThreadId.make("thread-0"),
        },
        {
          kind: "thread.removed",
          sequence: 51,
          location: "active",
          threadId: ThreadId.make("thread-1"),
        },
      ]);
      const removedState = Option.getOrThrow(yield* Fiber.join(removedObserved));
      expect(removedState.generation).toBe(states.at(-1)!.generation);
      expect([...removedState.removedAt]).toEqual([[ThreadId.make("thread-0"), 52]]);

      // An authoritative snapshot resets even a higher live cursor in the same batch.
      const resetRow = { ...v2ThreadShell, id: ThreadId.make("reset-row") };
      const resetObserved = yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter(
          (state) => Option.isSome(state.snapshot) && state.snapshot.value.snapshotSequence === 4,
        ),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Queue.offerAll(events, [
        {
          kind: "thread.removed",
          sequence: 52,
          location: "active",
          threadId: ThreadId.make("thread-0"),
        },
        {
          kind: "snapshot",
          snapshot: { ...LIVE_SHELL_SNAPSHOT, snapshotSequence: 2, threads: [resetRow] },
        },
        { kind: "thread.removed", sequence: 2, location: "active", threadId: resetRow.id },
        {
          kind: "thread.updated",
          sequence: 3,
          location: "active",
          thread: { ...resetRow, title: "After reset" },
        },
        { kind: "synchronized" },
        {
          kind: "thread.updated",
          sequence: 4,
          location: "active",
          thread: { ...resetRow, title: "After completion" },
        },
      ]);
      const resetState = Option.getOrThrow(yield* Fiber.join(resetObserved));
      expect(resetState.status).toBe("live");
      expect(resetState.generation).toBeGreaterThan(removedState.generation);
      expect(resetState.removedAt.size).toBe(0);
      expect(Option.getOrThrow(resetState.snapshot).threads).toEqual([
        { ...resetRow, title: "After completion" },
      ]);
    }),
  );

  it.effect("skips unchanged shell writes, persists resets and flushes changed rows", () =>
    Effect.gen(function* () {
      const saved = yield* SubscriptionRef.make<ReadonlyArray<OrchestrationV2ShellSnapshot>>([]);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const h = yield* makePersistenceHarness((_id, snapshot) =>
            SubscriptionRef.update(saved, (values) => [...values, snapshot]),
          );
          yield* TestClock.adjust("500 millis");
          yield* h.send(
            { kind: "thread.updated", sequence: 10, location: "active", thread: v2ThreadShell },
            (snapshot) => snapshot.snapshotSequence === 10,
          );
          yield* TestClock.adjust("10 seconds");
          expect(
            (yield* SubscriptionRef.get(saved)).map((snapshot) => snapshot.snapshotSequence),
          ).toEqual([1]);
          const live = Option.getOrThrow((yield* SubscriptionRef.get(h.state)).snapshot);
          expect(live.snapshotSequence).toBe(10);
          const enriched = yield* h.send(
            {
              kind: "snapshot",
              snapshot: { ...live, projects: live.projects.map((project) => ({ ...project })) },
              resolvedRepositoryIdentityRoots: live.projects.map(
                (project) => project.workspaceRoot,
              ),
            },
            () => true,
          );
          expect(enriched.projects).toEqual(live.projects);
          expect(enriched.snapshotSequence).toBe(10);
          yield* TestClock.adjust("10 seconds");
          expect(
            (yield* SubscriptionRef.get(saved)).map((snapshot) => snapshot.snapshotSequence),
          ).toEqual([1]);
          yield* h.send(
            { kind: "snapshot", snapshot: { ...LIVE_SHELL_SNAPSHOT, snapshotSequence: 4 } },
            (snapshot) => snapshot.snapshotSequence === 4,
          );
          yield* TestClock.adjust("10 seconds");
          yield* h.send(
            {
              kind: "snapshot",
              snapshot: {
                ...LIVE_SHELL_SNAPSHOT,
                snapshotSequence: 4,
                projects: [{ ...v2Project, title: "Changed at same sequence" }],
              },
            },
            (snapshot) => snapshot.projects[0]?.title === "Changed at same sequence",
          );
        }),
      );
      expect(
        (yield* SubscriptionRef.get(saved)).map((snapshot) => [
          snapshot.snapshotSequence,
          snapshot.projects[0]?.title,
        ]),
      ).toEqual([
        [1, v2Project.title],
        [4, v2Project.title],
        [4, "Changed at same sequence"],
      ]);
    }),
  );

  it.effect("skips rewriting cached shell rows after an unchanged resume", () =>
    Effect.gen(function* () {
      const saves = yield* Ref.make(0);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const h = yield* makePersistenceHarness(
            () => Ref.update(saves, (count) => count + 1),
            LIVE_SHELL_SNAPSHOT,
          );
          yield* h.send(
            { kind: "thread.updated", sequence: 2, location: "active", thread: v2ThreadShell },
            (snapshot) => snapshot.snapshotSequence === 2,
          );
          yield* TestClock.adjust("500 millis");
        }),
      );
      expect(yield* Ref.get(saves)).toBe(0);
    }),
  );

  it.effect("retries a failed shell save after a cursor-only update", () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make<ReadonlyArray<number>>([]);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const h = yield* makePersistenceHarness((_id, snapshot) =>
            Effect.gen(function* () {
              const values = yield* Ref.updateAndGet(attempts, (values) => [
                ...values,
                snapshot.snapshotSequence,
              ]);
              if (values.length === 1)
                return yield* new Persistence.ConnectionPersistenceError({
                  operation: "save-shell",
                  message: "test failure",
                });
            }),
          );
          yield* TestClock.adjust("500 millis");
          yield* h.send(
            { kind: "thread.updated", sequence: 2, location: "active", thread: v2ThreadShell },
            (snapshot) => snapshot.snapshotSequence === 2,
          );
          yield* TestClock.adjust("10 seconds");
        }),
      );
      expect(yield* Ref.get(attempts)).toEqual([1, 2]);
    }),
  );

  it.effect("flushes the latest live snapshot without blocking connection state updates", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
      const saved = yield* SubscriptionRef.make<ReadonlyArray<OrchestrationV2ShellSnapshot>>([]);
      const saveStarted = yield* Deferred.make<void>();
      const releaseSave = yield* Deferred.make<void>();
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(events),
      } as unknown as WsRpcProtocolClient;
      const supervisorState = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
      const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
        Option.some(session(client)),
      );
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: supervisorState,
        session: activeSession,
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeedNone,
        saveShell: (_environmentId, snapshot) =>
          Deferred.succeed(saveStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseSave)),
            Effect.andThen(SubscriptionRef.update(saved, (values) => [...values, snapshot])),
          ),
        loadThread: () => Effect.succeedNone,
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeedNone,
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeedNone,
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
        load: () => Effect.succeedNone,
      });

      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
      );

      yield* SubscriptionRef.set(supervisorState, {
        desired: true,
        network: "online",
        phase: "connecting",
        stage: "synchronizing",
        attempt: 1,
        generation: 0,
        lastFailure: null,
        retryAt: null,
        refusedRouteIds: [],
      });
      yield* Queue.offer(events, {
        kind: "snapshot",
        snapshot: LIVE_SHELL_SNAPSHOT,
      });
      yield* Queue.offer(events, { kind: "synchronized" });
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((state) => state.status === "live"),
        Stream.runHead,
      );

      yield* SubscriptionRef.set(supervisorState, {
        desired: true,
        network: "online",
        phase: "connecting",
        stage: "synchronizing",
        attempt: 2,
        generation: 1,
        lastFailure: null,
        retryAt: null,
        refusedRouteIds: [],
      });
      yield* SubscriptionRef.set(supervisorState, {
        desired: false,
        network: "online",
        phase: "available",
        stage: null,
        attempt: 2,
        generation: 2,
        lastFailure: null,
        retryAt: null,
        refusedRouteIds: [],
      });
      yield* Deferred.await(saveStarted);

      yield* SubscriptionRef.set(supervisorState, {
        desired: true,
        network: "online",
        phase: "connecting",
        stage: "synchronizing",
        attempt: 3,
        generation: 3,
        lastFailure: null,
        retryAt: null,
        refusedRouteIds: [],
      });
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((state) => state.status === "synchronizing"),
        Stream.runHead,
      );

      expect((yield* SubscriptionRef.get(shellState)).status).toBe("synchronizing");
      expect(yield* SubscriptionRef.get(saved)).toEqual([]);

      yield* Deferred.succeed(releaseSave, undefined);
      yield* SubscriptionRef.changes(saved).pipe(
        Stream.filter((values) => values.length > 0),
        Stream.runHead,
      );

      expect(yield* SubscriptionRef.get(saved)).toEqual([LIVE_SHELL_SNAPSHOT]);
    }),
  );

  it.effect("re-persists same-sequence enrichment when an older in-flight save completes", () =>
    Effect.gen(function* () {
      const repositoryIdentity = {
        canonicalKey: "github.com/example/repo",
        locator: {
          source: "git-remote" as const,
          remoteName: "origin",
          remoteUrl: "https://github.com/example/repo.git",
        },
      };
      const unenrichedSnapshot: OrchestrationV2ShellSnapshot = {
        ...LIVE_SHELL_SNAPSHOT,
        snapshotSequence: 1,
        projects: [{ ...v2Project, repositoryIdentity: null }],
      };
      const enrichedSnapshot: OrchestrationV2ShellSnapshot = {
        ...LIVE_SHELL_SNAPSHOT,
        snapshotSequence: 1,
        projects: [{ ...v2Project, repositoryIdentity }],
      };

      const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
      const saved = yield* SubscriptionRef.make<ReadonlyArray<OrchestrationV2ShellSnapshot>>([]);
      const unenrichedSaveStarted = yield* Deferred.make<void>();
      const releaseUnenrichedSave = yield* Deferred.make<void>();
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(events),
      } as unknown as WsRpcProtocolClient;
      const supervisorState = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
      const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
        Option.some(session(client)),
      );
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: supervisorState,
        session: activeSession,
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeedNone,
        saveShell: (_environmentId, snapshot) =>
          Effect.gen(function* () {
            if (snapshot.projects[0]?.repositoryIdentity == null) {
              yield* Deferred.succeed(unenrichedSaveStarted, undefined);
              yield* Deferred.await(releaseUnenrichedSave);
            }
            yield* SubscriptionRef.update(saved, (values) => [...values, snapshot]);
          }),
        loadThread: () => Effect.succeedNone,
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeedNone,
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeedNone,
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
        load: () => Effect.succeedNone,
      });

      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
      );

      yield* SubscriptionRef.set(supervisorState, {
        desired: true,
        network: "online",
        phase: "connecting",
        stage: "synchronizing",
        attempt: 1,
        generation: 0,
        lastFailure: null,
        retryAt: null,
        refusedRouteIds: [],
      });
      yield* Queue.offer(events, {
        kind: "snapshot",
        snapshot: unenrichedSnapshot,
      });
      yield* Queue.offer(events, { kind: "synchronized" });
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((state) => state.status === "live"),
        Stream.runHead,
      );

      // Disconnect flush starts an immediate persist of the unenriched snapshot
      // (debounced path needs TestClock advancement; flush does not).
      yield* SubscriptionRef.set(supervisorState, {
        desired: false,
        network: "online",
        phase: "available",
        stage: null,
        attempt: 1,
        generation: 1,
        lastFailure: null,
        retryAt: null,
        refusedRouteIds: [],
      });
      yield* Deferred.await(unenrichedSaveStarted);

      yield* Queue.offer(events, {
        kind: "snapshot",
        snapshot: enrichedSnapshot,
      });
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter(
          (state) =>
            Option.isSome(state.snapshot) &&
            state.snapshot.value.projects[0]?.repositoryIdentity != null,
        ),
        Stream.runHead,
      );

      yield* Deferred.succeed(releaseUnenrichedSave, undefined);
      yield* SubscriptionRef.changes(saved).pipe(
        Stream.filter((values) => values.at(-1)?.projects[0]?.repositoryIdentity != null),
        Stream.runHead,
      );

      const finalSaved = (yield* SubscriptionRef.get(saved)).at(-1);
      expect(finalSaved?.snapshotSequence).toBe(1);
      expect(finalSaved?.projects[0]?.repositoryIdentity).toEqual(repositoryIdentity);
    }),
  );

  it.effect("scope teardown flush stays stable while a save is blocked", () =>
    Effect.gen(function* () {
      const lateSnapshot: OrchestrationV2ShellSnapshot = {
        ...LIVE_SHELL_SNAPSHOT,
        snapshotSequence: 2,
        projects: [{ ...v2Project, title: "Late stream event" }],
      };
      const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
      const saved = yield* SubscriptionRef.make<ReadonlyArray<OrchestrationV2ShellSnapshot>>([]);
      const saveStarted = yield* Deferred.make<void>();
      const releaseSave = yield* Deferred.make<void>();
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(events),
      } as unknown as WsRpcProtocolClient;
      const supervisorState = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
      const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
        Option.some(session(client)),
      );
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: supervisorState,
        session: activeSession,
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeedNone,
        saveShell: (_environmentId, snapshot) =>
          Deferred.succeed(saveStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseSave)),
            Effect.andThen(SubscriptionRef.update(saved, (values) => [...values, snapshot])),
          ),
        loadThread: () => Effect.succeedNone,
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeedNone,
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeedNone,
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
        load: () => Effect.succeedNone,
      });

      const scope = yield* Scope.make();
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
        Scope.provide(scope),
      );

      yield* SubscriptionRef.set(supervisorState, {
        desired: true,
        network: "online",
        phase: "connecting",
        stage: "synchronizing",
        attempt: 1,
        generation: 0,
        lastFailure: null,
        retryAt: null,
        refusedRouteIds: [],
      });
      yield* Queue.offer(events, {
        kind: "snapshot",
        snapshot: LIVE_SHELL_SNAPSHOT,
      });
      yield* Queue.offer(events, { kind: "synchronized" });
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((state) => state.status === "live"),
        Stream.runHead,
      );

      const closeFiber = yield* Effect.forkChild(Scope.close(scope, Exit.void));
      yield* Deferred.await(saveStarted);
      yield* Queue.offer(events, {
        kind: "snapshot",
        snapshot: lateSnapshot,
      });
      for (let index = 0; index < 50; index += 1) {
        yield* Effect.yieldNow;
      }
      yield* Deferred.succeed(releaseSave, undefined);
      yield* Fiber.join(closeFiber);

      const values = yield* SubscriptionRef.get(saved);
      expect(values.length).toBeGreaterThan(0);
      expect(values.every((snapshot) => snapshot.snapshotSequence === 1)).toBe(true);
      expect(values.every((snapshot) => snapshot.projects[0]?.title !== "Late stream event")).toBe(
        true,
      );
    }),
  );

  it.effect("applies authoritative lower-sequence HTTP resets over client-ahead cache", () =>
    Effect.gen(function* () {
      const cachedSnapshot: OrchestrationV2ShellSnapshot = {
        ...v2ShellSnapshot,
        snapshotSequence: 20,
        projects: [{ ...v2Project, title: "Client ahead" }],
      };
      const httpSnapshot: OrchestrationV2ShellSnapshot = {
        ...v2ShellSnapshot,
        snapshotSequence: 4,
        projects: [{ ...v2Project, title: "Server reset" }],
      };
      const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(events),
      } as unknown as WsRpcProtocolClient;
      const supervisorState = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: supervisorState,
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeedSome(cachedSnapshot),
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeedNone,
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeedNone,
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeedNone,
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
        load: () => Effect.succeedSome(httpSnapshot),
      });
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
      );

      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter(
          (state) => Option.isSome(state.snapshot) && state.snapshot.value.snapshotSequence === 4,
        ),
        Stream.runHead,
      );

      const state = yield* SubscriptionRef.get(shellState);
      expect(Option.getOrThrow(state.snapshot).snapshotSequence).toBe(4);
      expect(Option.getOrThrow(state.snapshot).projects[0]?.title).toBe("Server reset");
    }),
  );

  it.effect("opts in to shell omissions and counts authoritative snapshots and removals", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
      const subscribeInputs = yield* Queue.unbounded<unknown>();
      const loadOptions = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: unknown) =>
          Stream.unwrap(
            Queue.offer(subscribeInputs, input).pipe(Effect.as(Stream.fromQueue(events))),
          ),
      } as unknown as WsRpcProtocolClient;
      const familySession: RpcSession.RpcSession = {
        ...session(client),
        initialConfig: Effect.succeed({
          shellResumeCompletionMarker: true,
          shellThreadFamilies: true,
          shellOlderSettled: true,
          environment: { serverVersion: "1.0.0", databaseMigration: 70 },
        } as never),
      };
      const activeSession = yield* SubscriptionRef.make(Option.some(familySession));
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: activeSession,
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeedNone,
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeedNone,
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeedNone,
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeedNone,
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
        load: (_prepared, options) =>
          Ref.update(loadOptions, (all) => [...all, options]).pipe(
            Effect.as(Option.some(LIVE_SHELL_SNAPSHOT)),
          ),
      });
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
      );
      const stateWhere = (predicate: (state: EnvironmentShellState) => boolean) =>
        SubscriptionRef.changes(shellState).pipe(Stream.filter(predicate), Stream.runHead);

      // Both transports must omit, or omitted children would come back through the socket.
      expect(yield* Queue.take(subscribeInputs)).toMatchObject({
        afterSequence: 1,
        omitIdleSubagents: true,
        omitOlderSettled: true,
      });
      expect(yield* Ref.get(loadOptions)).toEqual([
        { omitIdleSubagents: true, omitOlderSettled: true },
      ]);
      const loaded = Option.getOrThrow(yield* stateWhere((state) => state.generation > 0));
      expect(loaded.removedAt.size).toBe(0);

      const gone = ThreadId.make("thread-gone");
      yield* Queue.offer(events, {
        kind: "snapshot",
        snapshot: { ...LIVE_SHELL_SNAPSHOT, threads: [] },
        resolvedRepositoryIdentityRoots: [],
      });
      yield* Queue.offer(events, {
        kind: "thread.removed",
        sequence: 2,
        location: "active",
        threadId: gone,
      });
      const removed = Option.getOrThrow(yield* stateWhere((state) => state.removedAt.size > 0));
      // An enrichment refresh is not authoritative.
      expect(removed.generation).toBe(loaded.generation);
      expect(removed.removedAt.get(gone)).toBe(2);

      yield* Queue.offer(events, {
        kind: "snapshot",
        snapshot: { ...LIVE_SHELL_SNAPSHOT, snapshotSequence: 5 },
      });
      const reset = Option.getOrThrow(
        yield* stateWhere((state) => state.generation > loaded.generation),
      );
      expect(reset.removedAt.size).toBe(0);

      // A reconnect resumes the server-loaded shell from its cursor, with no second HTTP load.
      yield* SubscriptionRef.set(activeSession, Option.some({ ...familySession }));
      expect(yield* Queue.take(subscribeInputs)).toMatchObject({
        afterSequence: 5,
        omitIdleSubagents: true,
        omitOlderSettled: true,
      });
      expect(yield* Ref.get(loadOptions)).toHaveLength(1);

      // A migrated server may have rewritten rows without events, so it reloads.
      yield* SubscriptionRef.set(
        activeSession,
        Option.some({
          ...familySession,
          initialConfig: familySession.initialConfig.pipe(
            Effect.map((config) => ({
              ...config,
              environment: { ...config.environment, databaseMigration: 71 },
            })),
          ),
        }),
      );
      yield* Queue.take(subscribeInputs);
      expect(yield* Ref.get(loadOptions)).toHaveLength(2);
    }),
  );

  it.effect("fills deferred cached pull request links without overwriting newer rows", () =>
    Effect.gen(function* () {
      const link = (number: number): ThreadPullRequestLink => ({
        host: "github.com",
        repository: "pingdotgg/t3code",
        number,
        url: `https://github.com/pingdotgg/t3code/pull/${number}`,
        source: "agent",
        linkedAt: "2026-06-20T00:00:00.000Z",
        snapshot: null,
        stack: null,
      });
      const otherThreadId = ThreadId.make("thread-other");
      const cachedSnapshot: OrchestrationV2ShellSnapshot = {
        ...v2ShellSnapshot,
        snapshotSequence: 5,
        threads: [v2ThreadShell, { ...v2ThreadShell, id: otherThreadId }],
      };
      const linksReady = yield* Deferred.make<void>();
      const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(events),
      } as unknown as WsRpcProtocolClient;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () =>
          Effect.succeedSome({
            ...cachedSnapshot,
            loadPullRequests: Deferred.await(linksReady).pipe(
              Effect.as(
                new Map([
                  [v2ThreadShell.id, [link(1)]],
                  [otherThreadId, [link(2)]],
                ]),
              ),
            ),
          }),
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeedNone,
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeedNone,
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeedNone,
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
        load: () => Effect.succeedNone,
      });
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
      );

      const threadsOf = (state: {
        readonly snapshot: Option.Option<OrchestrationV2ShellSnapshot>;
      }) => Option.getOrThrow(state.snapshot).threads;
      expect(threadsOf(yield* SubscriptionRef.get(shellState))).toEqual(cachedSnapshot.threads);

      const serverRow = { ...v2ThreadShell, title: "From server", pullRequests: [link(9)] };
      yield* Queue.offer(events, {
        kind: "thread.updated",
        sequence: 6,
        location: "active",
        thread: serverRow,
      });
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((state) => threadsOf(state)[0]?.title === "From server"),
        Stream.runHead,
      );

      yield* Deferred.succeed(linksReady, undefined);
      const filled = yield* SubscriptionRef.changes(shellState).pipe(
        Stream.map(threadsOf),
        Stream.filter((threads) => threads[1]?.pullRequests !== undefined),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(filled[0]).toBe(serverRow);
      expect(filled[1]?.pullRequests).toEqual([link(2)]);
    }),
  );

  it.effect("drops an older snapshot's links once a newer snapshot reuses its rows", () =>
    Effect.gen(function* () {
      const link = (number: number): ThreadPullRequestLink => ({
        host: "github.com",
        repository: "pingdotgg/t3code",
        number,
        url: `https://github.com/pingdotgg/t3code/pull/${number}`,
        source: "agent",
        linkedAt: "2026-06-20T00:00:00.000Z",
        snapshot: null,
        stack: null,
      });
      const firstLinks = yield* Deferred.make<void>();
      const secondLinks = yield* Deferred.make<void>();
      const firstFillStarted = yield* Deferred.make<void>();
      const loads = yield* Ref.make(0);
      const subscriptions = yield* Ref.make(0);
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () =>
          Stream.unwrap(Ref.update(subscriptions, (n) => n + 1).pipe(Effect.as(Stream.never))),
      } as unknown as WsRpcProtocolClient;
      const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
        Option.some(session(client)),
      );
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: activeSession,
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeedNone,
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeedNone,
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeedNone,
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeedNone,
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
        load: () =>
          Ref.updateAndGet(loads, (n) => n + 1).pipe(
            Effect.map((n) =>
              Option.some({
                ...v2ShellSnapshot,
                snapshotSequence: n,
                loadPullRequests: (n === 1
                  ? Deferred.succeed(firstFillStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(firstLinks)),
                    )
                  : Deferred.await(secondLinks)
                ).pipe(Effect.as(new Map([[v2ThreadShell.id, [link(n)]]]))),
              }),
            ),
          ),
      });
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
      );
      yield* Deferred.await(firstFillStarted);

      // New omissions make the next session reload instead of resuming.
      yield* SubscriptionRef.set(
        activeSession,
        Option.some({
          ...session(client),
          initialConfig: Effect.succeed({
            shellThreadFamilies: true,
            environment: { serverVersion: "1.0.0" },
          } as never),
        }),
      );
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter(
          (state) => Option.isSome(state.snapshot) && state.snapshot.value.snapshotSequence === 2,
        ),
        Stream.runHead,
      );

      yield* Deferred.succeed(firstLinks, undefined);
      yield* Deferred.succeed(secondLinks, undefined);
      const filled = yield* SubscriptionRef.changes(shellState).pipe(
        Stream.map((state) => Option.getOrThrow(state.snapshot).threads[0]?.pullRequests),
        Stream.filter((links) => links !== undefined),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(filled).toEqual([link(2)]);
    }),
  );
});

describe("environment shell cold start", () => {
  const NOW = 1_800_000_000_000;
  const HOUR = 60 * 60 * 1000;
  const CACHED_SEQUENCE = 7;
  const HTTP_SEQUENCE = 9;
  // What `session()` advertises: server 1.0.0, no omissions, no migration.
  const CURRENT_ORIGIN = {
    serverVersion: "1.0.0",
    databaseMigration: null,
    omitIdleSubagents: false,
    omitOlderSettled: false,
  };
  const RECENT_ORIGIN = { ...CURRENT_ORIGIN, snapshotAt: NOW - HOUR };

  // A server that names its shell flags in the descriptor, and the matching live config.
  const FAMILY_DESCRIPTOR = {
    serverVersion: "1.0.0",
    capabilities: { shellThreadFamilies: true, shellOlderSettled: true },
  } as ExecutionEnvironmentDescriptor;
  const FAMILY_CONFIG = {
    shellThreadFamilies: true,
    shellOlderSettled: true,
    environment: { serverVersion: "1.0.0" },
  };
  const FAMILY_FLAGS = { omitIdleSubagents: true, omitOlderSettled: true };

  const makeColdStart = Effect.fn("test.makeColdStartShell")(function* (
    origin: Persistence.ShellCacheOrigin | undefined,
    // Set for a connection that is prepared but has no session yet.
    // Each held load waits for one `releaseLoads`. An "uninterruptible" hold stands for a load
    // that applies its answer, which an interrupt has to wait for.
    early?: {
      readonly serverResumes: boolean;
      readonly holdLoads?: boolean | "uninterruptible";
      readonly snapshotSequence?: number;
      readonly emptyCache?: boolean;
    },
  ) {
    yield* TestClock.setTime(NOW);
    const subscriptions = yield* Queue.unbounded<{
      readonly input: unknown;
      readonly events: Queue.Queue<OrchestrationV2ShellStreamItem>;
    }>();
    const saved = yield* Queue.unbounded<{
      readonly snapshot: OrchestrationV2ShellSnapshot;
      readonly origin: Persistence.ShellCacheOrigin | undefined;
    }>();
    const httpLoads = yield* Ref.make(0);
    const loadOptions = yield* Queue.unbounded<ShellSnapshotLoader.ShellSnapshotOptions>();
    const releases = yield* Queue.unbounded<void>();
    const scope = yield* Effect.scope;
    const holdLoad =
      early?.holdLoads === "uninterruptible"
        ? // Registered after the load's fiber, so the end of a failed test does not wait for it.
          Scope.addFinalizer(scope, Queue.shutdown(releases)).pipe(
            Effect.andThen(Effect.uninterruptible(Queue.take(releases))),
          )
        : early?.holdLoads === true
          ? Queue.take(releases)
          : Effect.void;
    const client = {
      [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: unknown) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
            yield* Queue.offer(subscriptions, { input, events });
            return Stream.fromQueue(events);
          }),
        ),
    } as unknown as WsRpcProtocolClient;
    const activeSession = yield* SubscriptionRef.make(
      early === undefined ? Option.some(session(client)) : Option.none<RpcSession.RpcSession>(),
    );
    const prepared = yield* SubscriptionRef.make(
      Option.some(early === undefined ? PREPARED : { ...PREPARED, descriptor: FAMILY_DESCRIPTOR }),
    );
    const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
      target: TARGET,
      state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
      session: activeSession,
      prepared,
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
    } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
    const cache = Persistence.EnvironmentCacheStore.of({
      loadShell: () =>
        early?.emptyCache === true
          ? Effect.succeedNone
          : Effect.succeedSome({
              ...v2ShellSnapshot,
              snapshotSequence: CACHED_SEQUENCE,
              ...(origin === undefined ? {} : { origin }),
            }),
      saveShell: (_environmentId, snapshot, origin?: Persistence.ShellCacheOrigin) =>
        Queue.offer(saved, { snapshot, origin }).pipe(Effect.asVoid),
      loadThread: () => Effect.succeedNone,
      saveThread: () => Effect.void,
      removeThread: () => Effect.void,
      loadServerConfig: () => Effect.succeedNone,
      saveServerConfig: () => Effect.void,
      loadVcsRefs: () => Effect.succeedNone,
      saveVcsRefs: () => Effect.void,
      removeVcsRefs: () => Effect.void,
      clearVcsRefs: () => Effect.void,
      clear: () => Effect.void,
    });
    const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
      load: (_prepared, options = {}) =>
        Queue.offer(loadOptions, options).pipe(
          Effect.andThen(holdLoad),
          Effect.andThen(Ref.updateAndGet(httpLoads, (count) => count + 1)),
          Effect.map((count) =>
            Option.some<ShellSnapshotLoader.ShellHttpAnswer>(
              early?.serverResumes === true && options.resumeFrom !== undefined
                ? { resumable: true }
                : {
                    ...v2ShellSnapshot,
                    snapshotSequence: (early?.snapshotSequence ?? HTTP_SEQUENCE) + count - 1,
                    projectIdentities: `identities-${count}`,
                  },
            ),
          ),
        ),
    });
    const shellState = yield* makeEnvironmentShellState().pipe(
      Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      Effect.provideService(Persistence.EnvironmentCacheStore, cache),
      Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
    );
    const nextConnection = Effect.suspend(() =>
      SubscriptionRef.set(
        prepared,
        Option.some({ ...PREPARED, descriptor: { ...FAMILY_DESCRIPTOR } }),
      ),
    );
    return {
      shellState,
      subscriptions,
      saved,
      httpLoads,
      loadOptions,
      releaseLoads: Queue.offer(releases, undefined),
      nextConnection,
      // A connection attempt that ended, then the next one.
      prepareAgain: SubscriptionRef.set(prepared, Option.none()).pipe(
        Effect.andThen(nextConnection),
      ),
      // Resolves `configRead` when the subscription reads the config, just before it claims the load.
      connect: (config: object, configRead?: Deferred.Deferred<void>) =>
        SubscriptionRef.set(
          activeSession,
          Option.some({
            ...session(client),
            initialConfig: (configRead === undefined
              ? Effect.void
              : Deferred.succeed(configRead, undefined)
            ).pipe(Effect.as(config as never)),
          }),
        ),
      reconnect: SubscriptionRef.set(activeSession, Option.some(session(client))),
      // The registry swaps a rotated bearer into the prepared connection of a live session.
      rotateCredential: SubscriptionRef.update(
        prepared,
        Option.map((current) => ({
          ...current,
          httpAuthorization: { _tag: "Bearer" as const, token: "rotated" },
        })),
      ),
      liveAt: (sequence: number) =>
        SubscriptionRef.changes(shellState).pipe(
          Stream.filter(
            (state) =>
              state.status === "live" &&
              Option.exists(state.snapshot, (snapshot) => snapshot.snapshotSequence === sequence),
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        ),
    };
  });

  it.effect.each([
    { label: "a recent matching origin", origin: RECENT_ORIGIN, resumes: true },
    { label: "no origin", origin: undefined, resumes: false },
    {
      label: "other omissions",
      origin: { ...RECENT_ORIGIN, omitIdleSubagents: true },
      resumes: false,
    },
    {
      label: "another migration",
      origin: { ...RECENT_ORIGIN, databaseMigration: 70 },
      resumes: false,
    },
    {
      label: "another server version",
      origin: { ...RECENT_ORIGIN, serverVersion: "0.9.0" },
      resumes: false,
    },
    {
      label: "a 12 hour old origin",
      origin: { ...RECENT_ORIGIN, snapshotAt: NOW - 12 * HOUR },
      resumes: false,
    },
  ])("starts from a cache with $label (resumes: $resumes)", ({ origin, resumes }) =>
    Effect.gen(function* () {
      const h = yield* makeColdStart(origin);
      const first = yield* Queue.take(h.subscriptions);
      const sequence = resumes ? CACHED_SEQUENCE : HTTP_SEQUENCE;
      expect(first.input).toMatchObject({ afterSequence: sequence });
      // Only held rows may be refused; a fresh snapshot's cursor never loops back to HTTP.
      if (resumes) expect(first.input).toMatchObject({ httpSnapshotFallback: true });
      else expect(first.input).not.toHaveProperty("httpSnapshotFallback");
      expect(yield* Ref.get(h.httpLoads)).toBe(resumes ? 0 : 1);

      // Thread families, older threads, and search wait for a nonzero generation.
      yield* Queue.offer(first.events, { kind: "synchronized" });
      expect((yield* h.liveAt(sequence)).generation).toBeGreaterThan(0);

      if (!resumes) {
        // The next cold start may resume from this snapshot.
        yield* TestClock.adjust("500 millis");
        expect(yield* Queue.take(h.saved)).toMatchObject({
          snapshot: { snapshotSequence: HTTP_SEQUENCE },
          origin: { ...CURRENT_ORIGIN, snapshotAt: NOW },
        });
      }
    }),
  );

  it.effect.each(["resume", "snapshot"] as const)(
    "publishes command history after an equal-cursor %s",
    (kind) =>
      Effect.gen(function* () {
        const h = yield* makeColdStart(RECENT_ORIGIN);
        const first = yield* Queue.take(h.subscriptions);
        yield* Queue.offer(first.events, { kind: "synchronized" });
        const before = yield* h.liveAt(CACHED_SEQUENCE);
        expect(before.commandHistory?.synchronizedSession).toBeDefined();

        yield* h.reconnect;
        const next = yield* Queue.take(h.subscriptions);
        expect(next.input).toMatchObject({ afterSequence: CACHED_SEQUENCE });
        if (kind === "snapshot") {
          yield* Queue.offer(next.events, {
            kind: "snapshot",
            snapshot: { ...v2ShellSnapshot, snapshotSequence: CACHED_SEQUENCE },
          });
        }
        yield* Queue.offer(next.events, { kind: "synchronized" });
        const after = yield* h.liveAt(CACHED_SEQUENCE);
        expect(after.commandHistory?.synchronizedSession).toBeDefined();
        expect(after.commandHistory?.synchronizedSession).not.toBe(
          before.commandHistory?.synchronizedSession,
        );
        if (kind === "snapshot") {
          expect(after.commandHistory?.rewind).toEqual({
            generation: after.generation,
            session: after.commandHistory?.synchronizedSession,
            bootstrap: true,
          });
        } else {
          expect(after.commandHistory?.rewind).toBeUndefined();
        }
      }),
  );

  it.effect("associates a delayed HTTP bootstrap snapshot with the socket that claims it", () =>
    Effect.gen(function* () {
      const h = yield* makeColdStart(undefined, {
        serverResumes: false,
        holdLoads: true,
        snapshotSequence: CACHED_SEQUENCE,
      });
      yield* Queue.take(h.loadOptions);
      const configRead = yield* Deferred.make<void>();
      yield* h.connect(FAMILY_CONFIG, configRead);
      yield* Deferred.await(configRead);
      // Let the socket claim the in-flight HTTP load before its answer is released.
      yield* TestClock.adjust("1 millis");
      yield* h.releaseLoads;
      const subscription = yield* Queue.take(h.subscriptions);
      expect(subscription.input).toMatchObject({ afterSequence: CACHED_SEQUENCE });
      yield* Queue.offer(subscription.events, { kind: "synchronized" });
      const live = yield* h.liveAt(CACHED_SEQUENCE);
      expect(live.commandHistory?.synchronizedSession).toBeDefined();
      expect(live.commandHistory?.rewind).toEqual({
        generation: live.generation,
        session: live.commandHistory?.synchronizedSession,
        bootstrap: true,
      });
    }),
  );

  it.effect.each([
    {
      label: "no rows to resume",
      origin: undefined,
      serverResumes: false,
      config: FAMILY_CONFIG,
      loads: [FAMILY_FLAGS],
      subscribes: { afterSequence: HTTP_SEQUENCE, knownProjectIdentities: "identities-1" },
    },
    {
      label: "rows the server can replay from",
      origin: { ...RECENT_ORIGIN, ...FAMILY_FLAGS },
      serverResumes: true,
      config: FAMILY_CONFIG,
      loads: [{ ...FAMILY_FLAGS, resumeFrom: CACHED_SEQUENCE }],
      subscribes: { afterSequence: CACHED_SEQUENCE, httpSnapshotFallback: true },
    },
    {
      label: "rows the server cannot replay from",
      origin: { ...RECENT_ORIGIN, ...FAMILY_FLAGS },
      serverResumes: false,
      config: FAMILY_CONFIG,
      loads: [{ ...FAMILY_FLAGS, resumeFrom: CACHED_SEQUENCE }],
      subscribes: { afterSequence: HTTP_SEQUENCE, knownProjectIdentities: "identities-1" },
    },
    {
      // The server answered that it can replay, then the rows passed their age limit.
      label: "rows that expire before the socket is ready",
      origin: { ...RECENT_ORIGIN, ...FAMILY_FLAGS, snapshotAt: NOW - 12 * HOUR + 1 },
      serverResumes: true,
      config: FAMILY_CONFIG,
      loads: [{ ...FAMILY_FLAGS, resumeFrom: CACHED_SEQUENCE }],
      subscribes: {},
      expires: true,
    },
    {
      // The rows loaded with the descriptor's omissions are replaced, never kept.
      label: "a live config with other omissions",
      origin: undefined,
      serverResumes: false,
      config: { environment: { serverVersion: "1.0.0" } },
      loads: [FAMILY_FLAGS, { omitIdleSubagents: false, omitOlderSettled: false }],
      subscribes: { afterSequence: HTTP_SEQUENCE + 1, knownProjectIdentities: "identities-2" },
    },
  ])(
    "asks for the shell once the connection is prepared, with $label",
    ({ origin, serverResumes, config, loads, subscribes, expires }) =>
      Effect.gen(function* () {
        const h = yield* makeColdStart(origin, { serverResumes });
        expect(yield* Queue.take(h.loadOptions)).toEqual(loads[0]);
        if (!serverResumes) {
          // The rows are on screen before a socket exists, and are not live yet.
          const early = yield* SubscriptionRef.changes(h.shellState).pipe(
            Stream.filter((state) =>
              Option.exists(
                state.snapshot,
                (snapshot) => snapshot.snapshotSequence === HTTP_SEQUENCE,
              ),
            ),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
          expect(early.status).not.toBe("live");
          expect(early.generation).toBeGreaterThan(0);
        }
        expect(yield* Queue.size(h.subscriptions)).toBe(0);

        if (expires) yield* TestClock.adjust("1 millis");
        yield* h.connect(config);
        const first = yield* Queue.take(h.subscriptions);
        expect(first.input).toMatchObject(subscribes);
        for (const key of [
          "afterSequence",
          "httpSnapshotFallback",
          "knownProjectIdentities",
        ] as const) {
          if (!(key in subscribes)) expect(first.input).not.toHaveProperty(key);
        }
        expect(yield* Queue.clear(h.loadOptions)).toEqual(loads.slice(1));
        expect(yield* Ref.get(h.httpLoads)).toBe(loads.length);
        // The socket sends the full snapshot these rows asked for; the rest needs a cursor.
        if (!("afterSequence" in subscribes)) return;

        yield* Queue.offer(first.events, { kind: "synchronized" });
        yield* h.liveAt(subscribes.afterSequence);
        if (loads.length > 1) {
          yield* TestClock.adjust("500 millis");
          const saves = yield* Queue.takeAll(h.saved);
          expect(saves.at(-1)).toMatchObject({
            snapshot: { snapshotSequence: subscribes.afterSequence },
            origin: { ...CURRENT_ORIGIN, snapshotAt: NOW },
          });
        }

        // A rotated credential keeps the session, so its events still apply and nothing reloads.
        yield* h.rotateCredential;
        yield* Queue.offer(first.events, {
          kind: "thread.removed",
          sequence: subscribes.afterSequence + 1,
          location: "active",
          threadId: ThreadId.make("no-such-thread"),
        });
        yield* h.liveAt(subscribes.afterSequence + 1);
        expect(yield* Ref.get(h.httpLoads)).toBe(loads.length);
      }),
  );

  it.effect("a replaced session waits for the load its connection already started", () =>
    Effect.gen(function* () {
      const h = yield* makeColdStart(undefined, {
        serverResumes: false,
        holdLoads: "uninterruptible",
      });
      expect(yield* Queue.take(h.loadOptions)).toEqual(FAMILY_FLAGS);
      const claimed = yield* Deferred.make<void>();
      yield* h.connect(FAMILY_CONFIG, claimed);
      yield* Deferred.await(claimed);
      // Lets the first subscription run on from its config read to its wait for the load.
      yield* TestClock.adjust("1 millis");
      // The first subscription waits for the load. A second request could answer first, and
      // the older answer would then replace its rows under a cursor the socket has passed.
      yield* h.connect(FAMILY_CONFIG);
      yield* TestClock.adjust("1 millis");
      expect(yield* Queue.size(h.loadOptions)).toBe(0);

      // The connection changes twice while the first load ends. The next session reads the
      // last connection before its load exists, so it replaces the load of the one between.
      yield* h.nextConnection;
      yield* TestClock.adjust("1 millis");
      yield* h.nextConnection;
      yield* h.connect(FAMILY_CONFIG);
      yield* TestClock.adjust("1 millis");
      yield* h.releaseLoads;
      expect(yield* Queue.take(h.loadOptions)).toEqual(FAMILY_FLAGS);
      yield* TestClock.adjust("1 millis");
      // That session is replaced while it waits for the load between to end. The load it then
      // starts must stay the one load of the last connection.
      yield* h.connect(FAMILY_CONFIG);
      yield* TestClock.adjust("1 millis");
      yield* h.releaseLoads;
      expect(yield* Queue.take(h.loadOptions)).toEqual(FAMILY_FLAGS);
      yield* TestClock.adjust("1 millis");
      expect(yield* Queue.size(h.loadOptions)).toBe(0);

      yield* h.releaseLoads;
      const subscribed = yield* Queue.take(h.subscriptions);
      expect(subscribed.input).toMatchObject({ afterSequence: HTTP_SEQUENCE });
      expect(yield* Queue.size(h.loadOptions)).toBe(0);
      expect(yield* Ref.get(h.httpLoads)).toBe(1);
    }),
  );

  it.effect("resumes held rows as soon as the socket is ready while HTTP is pending", () =>
    Effect.gen(function* () {
      const h = yield* makeColdStart(
        { ...RECENT_ORIGIN, ...FAMILY_FLAGS },
        { serverResumes: false, holdLoads: true },
      );
      yield* Queue.take(h.loadOptions);
      const claimed = yield* Deferred.make<void>();
      yield* h.connect(FAMILY_CONFIG, claimed);
      yield* Deferred.await(claimed);
      const first = yield* Queue.take(h.subscriptions);
      expect(first.input).toMatchObject({
        afterSequence: CACHED_SEQUENCE,
        httpSnapshotFallback: true,
      });
      yield* Queue.offer(first.events, {
        kind: "thread.removed",
        sequence: HTTP_SEQUENCE + 1,
        location: "active",
        threadId: ThreadId.make("no-such-thread"),
      });
      yield* Queue.offer(first.events, { kind: "synchronized" });
      yield* h.liveAt(HTTP_SEQUENCE + 1);

      // The late answer is an older snapshot. It must not replace the rows the socket moved on.
      yield* h.releaseLoads;
      yield* TestClock.adjust("1 millis");
      expect(yield* Ref.get(h.httpLoads)).toBe(0);
      expect(yield* SubscriptionRef.get(h.shellState)).toMatchObject({
        status: "live",
        snapshot: Option.some({ snapshotSequence: HTTP_SEQUENCE + 1 }),
      });
    }),
  );

  it.effect("takes a socket snapshot when the early HTTP load stalls without a usable cursor", () =>
    Effect.gen(function* () {
      const h = yield* makeColdStart(undefined, {
        serverResumes: false,
        holdLoads: true,
        emptyCache: true,
      });
      yield* Queue.take(h.loadOptions);
      const claimed = yield* Deferred.make<void>();
      yield* h.connect(FAMILY_CONFIG, claimed);
      yield* Deferred.await(claimed);
      yield* TestClock.adjust("30 millis");
      const first = yield* Queue.take(h.subscriptions);
      expect(first.input).toEqual({ ...FAMILY_FLAGS, requestCompletionMarker: true });
      yield* Queue.offerAll(first.events, [
        { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: HTTP_SEQUENCE + 1 } },
        { kind: "synchronized" },
      ]);
      yield* h.liveAt(HTTP_SEQUENCE + 1);

      yield* h.releaseLoads;
      yield* TestClock.adjust("1 millis");
      expect(yield* Ref.get(h.httpLoads)).toBe(0);
      expect(yield* Queue.size(h.loadOptions)).toBe(0);
      expect(yield* SubscriptionRef.get(h.shellState)).toMatchObject({
        status: "live",
        snapshot: Option.some({ snapshotSequence: HTTP_SEQUENCE + 1 }),
      });
    }),
  );

  it.effect("drops the load of a connection that ended and waits for the next one", () =>
    Effect.gen(function* () {
      const h = yield* makeColdStart(undefined, { serverResumes: false, holdLoads: true });
      yield* Queue.take(h.loadOptions);
      yield* h.prepareAgain;
      yield* Queue.take(h.loadOptions);

      // The socket is ready while the second load is in flight.
      yield* h.connect(FAMILY_CONFIG);
      yield* h.releaseLoads;
      const first = yield* Queue.take(h.subscriptions);
      expect(first.input).toMatchObject({
        afterSequence: HTTP_SEQUENCE,
        knownProjectIdentities: "identities-1",
      });
      // The first load ended with its connection and never answered.
      expect(yield* Ref.get(h.httpLoads)).toBe(1);

      yield* Queue.offer(first.events, { kind: "synchronized" });
      yield* h.liveAt(HTTP_SEQUENCE);
    }),
  );

  it.effect("keeps syncing row status after a shell stream defect", () =>
    Effect.gen(function* () {
      const h = yield* makeColdStart(RECENT_ORIGIN);
      const rowUpdate = (sequence: number, status: "completed" | "running") => ({
        kind: "thread.updated" as const,
        sequence,
        location: "active" as const,
        thread: { ...v2ThreadShell, status },
      });
      const liveRow = (sequence: number, status: "completed" | "running") =>
        SubscriptionRef.changes(h.shellState).pipe(
          Stream.filter(
            (state) =>
              state.status === "live" &&
              Option.exists(
                state.snapshot,
                (snapshot) =>
                  snapshot.snapshotSequence === sequence &&
                  snapshot.threads.some(
                    (thread) => thread.id === v2ThreadShell.id && thread.status === status,
                  ),
              ),
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );

      const first = yield* Queue.take(h.subscriptions);
      yield* Queue.offerAll(first.events, [
        rowUpdate(CACHED_SEQUENCE + 1, "completed"),
        { kind: "synchronized" },
      ]);
      yield* liveRow(CACHED_SEQUENCE + 1, "completed");

      const failWithDefect = (events: typeof first.events) =>
        Queue.failCause(events, Cause.die(new Error("shell invariant failed"))).pipe(
          Effect.andThen(
            SubscriptionRef.changes(h.shellState).pipe(
              Stream.filter((state) =>
                Option.exists(
                  state.error,
                  (error) => error === "Could not synchronize environment data.",
                ),
              ),
              Stream.runHead,
            ),
          ),
        );

      yield* failWithDefect(first.events);
      yield* h.reconnect;
      const resumed = yield* Queue.take(h.subscriptions);
      expect(resumed.input).toMatchObject({ afterSequence: CACHED_SEQUENCE + 1 });
      yield* Queue.offerAll(resumed.events, [
        rowUpdate(CACHED_SEQUENCE + 2, "running"),
        { kind: "synchronized" },
      ]);
      expect((yield* liveRow(CACHED_SEQUENCE + 2, "running")).error).toEqual(Option.none());

      // Without a reconnect or wakeup, the stream resubscribes once the backoff passes.
      yield* failWithDefect(resumed.events);
      yield* TestClock.adjust("250 millis");
      const retried = yield* Queue.take(h.subscriptions);
      expect(retried.input).toMatchObject({ afterSequence: CACHED_SEQUENCE + 2 });
    }),
  );

  it.effect.each([
    { label: "at the same cursor", advance: 0, invalidated: false },
    { label: "at a lower cursor", advance: 1, invalidated: true },
  ])("reconciles a command after reloading $label on the same socket", ({ advance, invalidated }) =>
    Effect.gen(function* () {
      const h = yield* makeColdStart(RECENT_ORIGIN);
      const initial = yield* Queue.take(h.subscriptions);
      const sequence = HTTP_SEQUENCE + advance;
      yield* Queue.offerAll(initial.events, [
        { kind: "thread.updated", sequence, location: "active", thread: v2ThreadShell },
        { kind: "synchronized" },
      ]);
      const before = yield* h.liveAt(sequence);
      const session = before.commandHistory?.synchronizedSession;
      expect(session).toBeDefined();
      if (session === undefined) return yield* Effect.die("Expected a synchronized session");
      const dispatched = { session, history: before.commandHistory };

      yield* Queue.offer(initial.events, { kind: "snapshot-required" });
      const reload = yield* Queue.take(h.subscriptions);
      expect(reload.input).toMatchObject({ afterSequence: HTTP_SEQUENCE });
      yield* Queue.offer(reload.events, { kind: "synchronized" });
      const after = yield* h.liveAt(HTTP_SEQUENCE);
      expect(after.commandHistory?.synchronizedSession).toBe(session);
      expect(shellCommandHistoryInvalidated(dispatched, after.commandHistory)).toBe(invalidated);
    }),
  );

  it.effect("reloads over HTTP when the server answers a resume with snapshot-required", () =>
    Effect.gen(function* () {
      const h = yield* makeColdStart(RECENT_ORIGIN);

      const coldResume = yield* Queue.take(h.subscriptions);
      expect(coldResume.input).toMatchObject({ afterSequence: CACHED_SEQUENCE });
      yield* Queue.offer(coldResume.events, { kind: "snapshot-required" });
      const coldReload = yield* Queue.take(h.subscriptions);
      expect(coldReload.input).toMatchObject({ afterSequence: HTTP_SEQUENCE });
      expect(coldReload.input).not.toHaveProperty("httpSnapshotFallback");
      expect(yield* Ref.get(h.httpLoads)).toBe(1);
      yield* Queue.offer(coldReload.events, { kind: "synchronized" });
      expect((yield* h.liveAt(HTTP_SEQUENCE)).generation).toBeGreaterThan(0);

      // A warm reconnect resumes the in-memory shell and falls back the same way.
      yield* h.reconnect;
      const warmResume = yield* Queue.take(h.subscriptions);
      expect(warmResume.input).toMatchObject({
        afterSequence: HTTP_SEQUENCE,
        httpSnapshotFallback: true,
      });
      expect(yield* Ref.get(h.httpLoads)).toBe(1);
      yield* Queue.offer(warmResume.events, { kind: "snapshot-required" });
      const warmReload = yield* Queue.take(h.subscriptions);
      expect(warmReload.input).toMatchObject({ afterSequence: HTTP_SEQUENCE + 1 });
      expect(yield* Ref.get(h.httpLoads)).toBe(2);
      yield* Queue.offer(warmReload.events, { kind: "synchronized" });
      yield* h.liveAt(HTTP_SEQUENCE + 1);
    }),
  );

  it.effect(
    "buffers opening-session snapshots until initialConfig validates environmentId and discards mismatches",
    () =>
      Effect.gen(function* () {
        const makeOpeningHarness = Effect.fn("test.makeOpeningHarness")(function* (
          initialConfig: RpcSession.RpcSession["initialConfig"],
          options?: {
            readonly relay?: boolean;
            readonly holdEarlyLoad?: boolean;
          },
        ) {
          const subscriptions = yield* Queue.unbounded<{
            readonly input: unknown;
            readonly events: Queue.Queue<OrchestrationV2ShellStreamItem>;
          }>();
          const saved = yield* Queue.unbounded<OrchestrationV2ShellSnapshot>();
          const releaseLoad = yield* Deferred.make<void>();
          const client = {
            [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: unknown) =>
              Stream.unwrap(
                Effect.gen(function* () {
                  const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
                  yield* Queue.offer(subscriptions, { input, events });
                  return Stream.fromQueue(events);
                }),
              ),
          } as unknown as WsRpcProtocolClient;
          const openingSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
            Option.some({
              ...session(client),
              initialConfig,
            }),
          );
          const prepared = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
            Option.some({
              ...PREPARED,
              ...(options?.relay === true
                ? {
                    target: {
                      ...PREPARED.target,
                      _tag: "RelayConnectionTarget",
                    } as unknown as PreparedConnection["target"],
                  }
                : {}),
              descriptor: FAMILY_DESCRIPTOR,
            }),
          );
          const supervisorState = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
          const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
            target: TARGET,
            state: supervisorState,
            session: yield* SubscriptionRef.make(Option.none<RpcSession.RpcSession>()),
            openingSession,
            prepared,
            connect: Effect.void,
            disconnect: Effect.void,
            retryNow: Effect.void,
          } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
          const cache = Persistence.EnvironmentCacheStore.of({
            loadShell: () => Effect.succeedNone,
            saveShell: (_environmentId, snapshot) =>
              Queue.offer(saved, snapshot).pipe(Effect.asVoid),
            loadThread: () => Effect.succeedNone,
            saveThread: () => Effect.void,
            removeThread: () => Effect.void,
            loadServerConfig: () => Effect.succeedNone,
            saveServerConfig: () => Effect.void,
            loadVcsRefs: () => Effect.succeedNone,
            saveVcsRefs: () => Effect.void,
            removeVcsRefs: () => Effect.void,
            clearVcsRefs: () => Effect.void,
            clear: () => Effect.void,
          });
          const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
            load: () =>
              options?.holdEarlyLoad === true
                ? Deferred.await(releaseLoad).pipe(Effect.as(Option.none()))
                : Effect.succeedNone,
          });
          const shellState = yield* makeEnvironmentShellState().pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provideService(Persistence.EnvironmentCacheStore, cache),
            Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
          );
          return {
            subscriptions,
            saved,
            shellState,
            releaseLoad,
            openingSession,
            supervisorState,
            client,
          };
        });

        // 1. Wrong environmentId on opening session must not publish or cache rows.
        const wrongConfig = yield* Deferred.make<never>();
        const wrong = yield* makeOpeningHarness(Deferred.await(wrongConfig) as never);
        const wrongSub = yield* Queue.take(wrong.subscriptions);
        expect(wrongSub.input).toEqual({ ...FAMILY_FLAGS, requestCompletionMarker: true });
        yield* Queue.offerAll(wrongSub.events, [
          { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 99 } },
          { kind: "synchronized" },
        ]);
        yield* TestClock.adjust("1 millis");
        expect((yield* SubscriptionRef.get(wrong.shellState)).snapshot).toEqual(Option.none());
        yield* Deferred.succeed(wrongConfig, {
          ...FAMILY_CONFIG,
          environment: {
            ...FAMILY_CONFIG.environment,
            environmentId: EnvironmentId.make("environment-other"),
          },
        } as never);
        yield* TestClock.adjust("500 millis");
        expect((yield* SubscriptionRef.get(wrong.shellState)).snapshot).toEqual(Option.none());
        expect(yield* Queue.size(wrong.saved)).toBe(0);

        // 2. Descriptor/config mismatch resolved while awaitEarlyLoad is suspended uses live flags.
        const mismatchConfig = yield* Deferred.make<never>();
        const preMismatch = yield* makeOpeningHarness(Deferred.await(mismatchConfig) as never, {
          relay: true,
          holdEarlyLoad: true,
        });
        yield* TestClock.adjust("1 millis");
        yield* Deferred.succeed(mismatchConfig, {
          ...FAMILY_CONFIG,
          environment: {
            ...FAMILY_CONFIG.environment,
            environmentId: TARGET.environmentId,
          },
          shellThreadFamilies: false,
          shellOlderSettled: false,
        } as never);
        yield* TestClock.adjust("1 millis");
        yield* Deferred.succeed(preMismatch.releaseLoad, undefined);
        const liveSub = yield* Queue.take(preMismatch.subscriptions);
        expect(liveSub.input).toEqual({ requestCompletionMarker: true });
        yield* Queue.offerAll(liveSub.events, [
          { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 42 } },
          { kind: "synchronized" },
        ]);
        yield* SubscriptionRef.changes(preMismatch.shellState).pipe(
          Stream.filter(
            (state) =>
              state.status === "live" &&
              Option.exists(state.snapshot, (snapshot) => snapshot.snapshotSequence === 42),
          ),
          Stream.runHead,
        );

        // 3. Descriptor/config mismatch resolved after registration discards stale items and reloads.
        const lateMismatchConfig = yield* Deferred.make<never>();
        const lateMismatch = yield* makeOpeningHarness(Deferred.await(lateMismatchConfig) as never);
        const firstSub = yield* Queue.take(lateMismatch.subscriptions);
        expect(firstSub.input).toEqual({ ...FAMILY_FLAGS, requestCompletionMarker: true });
        yield* Queue.offerAll(firstSub.events, [
          { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 55 } },
          { kind: "synchronized" },
        ]);
        yield* TestClock.adjust("1 millis");
        expect((yield* SubscriptionRef.get(lateMismatch.shellState)).snapshot).toEqual(
          Option.none(),
        );
        yield* Deferred.succeed(lateMismatchConfig, {
          ...FAMILY_CONFIG,
          environment: {
            ...FAMILY_CONFIG.environment,
            environmentId: TARGET.environmentId,
          },
          shellThreadFamilies: false,
          shellOlderSettled: false,
        } as never);
        const reloadedSub = yield* Queue.take(lateMismatch.subscriptions);
        expect(reloadedSub.input).toEqual({ requestCompletionMarker: true });
        yield* Queue.offerAll(reloadedSub.events, [
          { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 56 } },
          { kind: "synchronized" },
        ]);
        yield* SubscriptionRef.changes(lateMismatch.shellState).pipe(
          Stream.filter(
            (state) =>
              state.status === "live" &&
              Option.exists(state.snapshot, (snapshot) => snapshot.snapshotSequence === 56),
          ),
          Stream.runHead,
        );

        // 4. Cancelled opening session whose initialConfig never settles does not block replacement.
        const cancelled = yield* makeOpeningHarness(Effect.never);
        const cancelledSub = yield* Queue.take(cancelled.subscriptions);
        yield* Queue.offerAll(cancelledSub.events, [
          { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 77 } },
          { kind: "synchronized" },
        ]);
        yield* TestClock.adjust("1 millis");
        expect((yield* SubscriptionRef.get(cancelled.shellState)).snapshot).toEqual(Option.none());
        yield* SubscriptionRef.set(
          cancelled.openingSession,
          Option.some({
            ...session(cancelled.client),
            initialConfig: Effect.succeed({
              ...FAMILY_CONFIG,
              environment: {
                ...FAMILY_CONFIG.environment,
                environmentId: TARGET.environmentId,
              },
            } as never),
          }),
        );
        const replacementSub = yield* Queue.take(cancelled.subscriptions);
        yield* Queue.offerAll(replacementSub.events, [
          { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 78 } },
          { kind: "synchronized" },
        ]);
        yield* SubscriptionRef.changes(cancelled.shellState).pipe(
          Stream.filter(
            (state) =>
              state.status === "live" &&
              Option.exists(state.snapshot, (snapshot) => snapshot.snapshotSequence === 78),
          ),
          Stream.runHead,
        );
        // Late `synchronizing` and `ready` state updates for the already-synchronized session
        // must not demote `live` back to `synchronizing`.
        yield* SubscriptionRef.set(cancelled.supervisorState, {
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connecting" as const,
          stage: "synchronizing" as const,
        });
        yield* TestClock.adjust("1 millis");
        expect((yield* SubscriptionRef.get(cancelled.shellState)).status).toBe("live");
        yield* SubscriptionRef.set(cancelled.supervisorState, {
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected" as const,
        });
        yield* TestClock.adjust("1 millis");
        expect((yield* SubscriptionRef.get(cancelled.shellState)).status).toBe("live");
      }),
  );

  it.effect(
    "does not resubscribe onto an unprobed lease on wake when supervisor exposes leaseVerified, and resyncs once verified",
    () =>
      Effect.gen(function* () {
        const subscriptions = yield* Queue.unbounded<{
          readonly input: unknown;
          readonly events: Queue.Queue<OrchestrationV2ShellStreamItem>;
        }>();
        const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
        const verified = yield* PubSub.unbounded<RpcSession.RpcSession>();
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: unknown) =>
            Stream.unwrap(
              Effect.gen(function* () {
                const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
                yield* Queue.offer(subscriptions, { input, events });
                return Stream.fromQueue(events);
              }),
            ),
        } as unknown as WsRpcProtocolClient;
        const active: RpcSession.RpcSession = {
          ...session(client),
          initialConfig: Effect.succeed(
            FAMILY_CONFIG,
          ) as unknown as RpcSession.RpcSession["initialConfig"],
        };
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
            Option.some(active),
          ),
          prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
            Option.some({ ...PREPARED, descriptor: FAMILY_DESCRIPTOR }),
          ),
          leaseVerified: Stream.fromPubSub(verified),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });

        const emptyCache = Persistence.EnvironmentCacheStore.of({
          loadShell: () => Effect.succeedNone,
          saveShell: () => Effect.void,
          loadThread: () => Effect.succeedNone,
          saveThread: () => Effect.void,
          removeThread: () => Effect.void,
          loadServerConfig: () => Effect.succeedNone,
          saveServerConfig: () => Effect.void,
          loadVcsRefs: () => Effect.succeedNone,
          saveVcsRefs: () => Effect.void,
          removeVcsRefs: () => Effect.void,
          clearVcsRefs: () => Effect.void,
          clear: () => Effect.void,
        });
        const shellState = yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(Persistence.EnvironmentCacheStore, emptyCache),
          Effect.provideService(
            ShellSnapshotLoader.ShellSnapshotLoader,
            ShellSnapshotLoader.ShellSnapshotLoader.of({ load: () => Effect.succeedNone }),
          ),
          Effect.provideService(ConnectionWakeups.ConnectionWakeups, {
            changes: Stream.fromQueue(wakeups),
          }),
        );

        const first = yield* Queue.take(subscriptions);
        yield* Queue.offerAll(first.events, [
          {
            kind: "snapshot",
            snapshot: { ...v2ShellSnapshot, snapshotSequence: 10 },
            projectIdentities: "proj-digest-1",
          },
          { kind: "synchronized" },
        ]);
        yield* SubscriptionRef.changes(shellState).pipe(
          Stream.filter((state) => state.status === "live"),
          Stream.runHead,
        );

        yield* Queue.offer(wakeups, "application-active-long");

        // Once the supervisor verifies the lease, shell resyncs cleanly once and echoes knownProjectIdentities.
        yield* PubSub.publish(verified, active);
        const resynced = yield* Queue.take(subscriptions);
        expect(resynced.input).toMatchObject({
          afterSequence: 10,
          knownProjectIdentities: "proj-digest-1",
        });
        // The raw wakeup is still queued: nothing reads wakeups while the supervisor verifies leases.
        expect(yield* Queue.size(wakeups)).toBe(1);
        expect(yield* Queue.size(subscriptions)).toBe(0);

        // A WS full snapshot reuses unchanged thread shell references.
        const beforeThread = Option.getOrThrow((yield* SubscriptionRef.get(shellState)).snapshot)
          .threads[0];
        yield* Queue.offerAll(resynced.events, [
          {
            kind: "snapshot",
            snapshot: {
              ...v2ShellSnapshot,
              snapshotSequence: 11,
              threads: [{ ...v2ThreadShell }],
            },
          },
          { kind: "synchronized" },
        ]);
        const after = yield* SubscriptionRef.changes(shellState).pipe(
          Stream.filter(
            (state) =>
              state.status === "live" &&
              Option.exists(state.snapshot, (snapshot) => snapshot.snapshotSequence === 11),
          ),
          Stream.runHead,
        );
        expect(Option.getOrThrow(Option.getOrThrow(after).snapshot).threads[0]).toBe(beforeThread);
      }),
  );

  it.effect(
    "pipelines subscribeShell from readBootSyncCursorSync before loadShell completes and self-heals on missing cache",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const subscriptions = yield* Queue.unbounded<{
          readonly input: unknown;
          readonly events: Queue.Queue<OrchestrationV2ShellStreamItem>;
        }>();
        const releaseCache = yield* Deferred.make<Option.Option<Persistence.CachedShellSnapshot>>();
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: unknown) =>
            Stream.unwrap(
              Effect.gen(function* () {
                const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
                yield* Queue.offer(subscriptions, { input, events });
                return Stream.fromQueue(events);
              }),
            ),
        } as unknown as WsRpcProtocolClient;
        const active: RpcSession.RpcSession = {
          ...session(client),
          initialConfig: Effect.succeed(
            FAMILY_CONFIG,
          ) as unknown as RpcSession.RpcSession["initialConfig"],
        };
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
            Option.some(active),
          ),
          prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
            Option.some({ ...PREPARED, descriptor: FAMILY_DESCRIPTOR }),
          ),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        const originWithIdentities: Persistence.ShellCacheOrigin = {
          ...RECENT_ORIGIN,
          ...FAMILY_FLAGS,
          knownProjectIdentities: "boot-identities",
        };
        const cache = Persistence.EnvironmentCacheStore.of({
          loadShell: () => Deferred.await(releaseCache),
          saveShell: () => Effect.void,
          loadThread: () => Effect.succeedNone,
          saveThread: () => Effect.void,
          removeThread: () => Effect.void,
          loadServerConfig: () => Effect.succeedNone,
          saveServerConfig: () => Effect.void,
          loadVcsRefs: () => Effect.succeedNone,
          saveVcsRefs: () => Effect.void,
          removeVcsRefs: () => Effect.void,
          clearVcsRefs: () => Effect.void,
          clear: () => Effect.void,
          readBootSyncCursorSync: () => ({
            shellSequence: CACHED_SEQUENCE,
            origin: originWithIdentities,
            knownProjectIdentities: "boot-identities",
          }),
        });

        const shellState = yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(Persistence.EnvironmentCacheStore, cache),
          Effect.provideService(
            ShellSnapshotLoader.ShellSnapshotLoader,
            ShellSnapshotLoader.ShellSnapshotLoader.of({ load: () => Effect.succeedNone }),
          ),
        );

        // subscribeShell fires immediately using the synchronous boot cursor while loadShell is still pending!
        const first = yield* Queue.take(subscriptions);
        expect(first.input).toMatchObject({
          afterSequence: CACHED_SEQUENCE,
          knownProjectIdentities: "boot-identities",
        });

        // Delta arrives while loadShell is still in flight; held until hydration finishes.
        yield* Queue.offerAll(first.events, [
          {
            kind: "thread.updated",
            sequence: CACHED_SEQUENCE + 1,
            location: "active",
            thread: { ...v2ThreadShell, title: "Updated during boot" },
          },
          { kind: "synchronized" },
        ]);
        yield* TestClock.adjust("5 millis");
        const hydrating = yield* SubscriptionRef.get(shellState);
        expect(hydrating.snapshot).toEqual(Option.none());
        expect(hydrating.cacheHydrating).toBe(true);

        // Now loadShell finishes -> hydrated snapshot + buffered delta land together!
        yield* Deferred.succeed(
          releaseCache,
          Option.some({
            ...v2ShellSnapshot,
            snapshotSequence: CACHED_SEQUENCE,
            origin: originWithIdentities,
          }),
        );
        const live = yield* SubscriptionRef.changes(shellState).pipe(
          Stream.filter(
            (state) =>
              state.status === "live" &&
              state.cacheHydrating === false &&
              Option.exists(
                state.snapshot,
                (snapshot) =>
                  snapshot.snapshotSequence === CACHED_SEQUENCE + 1 &&
                  snapshot.threads[0]?.title === "Updated during boot",
              ),
          ),
          Stream.runHead,
        );
        expect(Option.isSome(live)).toBe(true);

        // Missing/corrupt disk cache after a boot cursor self-heals by forcing a full reload.
        const missingSubs = yield* Queue.unbounded<{
          readonly input: unknown;
          readonly events: Queue.Queue<OrchestrationV2ShellStreamItem>;
        }>();
        const releaseMissing =
          yield* Deferred.make<Option.Option<Persistence.CachedShellSnapshot>>();
        const missingClient = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: unknown) =>
            Stream.unwrap(
              Effect.gen(function* () {
                const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
                yield* Queue.offer(missingSubs, { input, events });
                return Stream.fromQueue(events);
              }),
            ),
        } as unknown as WsRpcProtocolClient;
        const missingSupervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
            Option.some({
              ...session(missingClient),
              initialConfig: Effect.succeed(
                FAMILY_CONFIG,
              ) as unknown as RpcSession.RpcSession["initialConfig"],
            }),
          ),
          prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
            Option.some({ ...PREPARED, descriptor: FAMILY_DESCRIPTOR }),
          ),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, missingSupervisor),
          Effect.provideService(
            Persistence.EnvironmentCacheStore,
            Persistence.EnvironmentCacheStore.of({
              loadShell: () => Deferred.await(releaseMissing),
              saveShell: () => Effect.void,
              loadThread: () => Effect.succeedNone,
              saveThread: () => Effect.void,
              removeThread: () => Effect.void,
              loadServerConfig: () => Effect.succeedNone,
              saveServerConfig: () => Effect.void,
              loadVcsRefs: () => Effect.succeedNone,
              saveVcsRefs: () => Effect.void,
              removeVcsRefs: () => Effect.void,
              clearVcsRefs: () => Effect.void,
              clear: () => Effect.void,
              readBootSyncCursorSync: () => ({
                shellSequence: CACHED_SEQUENCE,
                origin: originWithIdentities,
              }),
            }),
          ),
          Effect.provideService(
            ShellSnapshotLoader.ShellSnapshotLoader,
            ShellSnapshotLoader.ShellSnapshotLoader.of({ load: () => Effect.succeedNone }),
          ),
        );

        const initialBootSub = yield* Queue.take(missingSubs);
        expect(initialBootSub.input).toMatchObject({ afterSequence: CACHED_SEQUENCE });
        yield* Deferred.succeed(releaseMissing, Option.none());
        const selfHealSub = yield* Queue.take(missingSubs);
        expect(selfHealSub.input).not.toHaveProperty("afterSequence");
      }),
  );

  it.effect(
    "never marks a project-only enrichment snapshot live when boot-cursor cache hydration misses",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const originWithIdentities: Persistence.ShellCacheOrigin = {
          ...RECENT_ORIGIN,
          ...FAMILY_FLAGS,
          knownProjectIdentities: "fp-1",
        };
        const subs = yield* Queue.unbounded<{
          readonly input: unknown;
          readonly events: Queue.Queue<OrchestrationV2ShellStreamItem>;
        }>();
        const releaseMissing =
          yield* Deferred.make<Option.Option<Persistence.CachedShellSnapshot>>();
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: unknown) =>
            Stream.unwrap(
              Effect.gen(function* () {
                const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
                yield* Queue.offer(subs, { input, events });
                return Stream.fromQueue(events);
              }),
            ),
        } as unknown as WsRpcProtocolClient;
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
            Option.some({
              ...session(client),
              initialConfig: Effect.succeed(
                FAMILY_CONFIG,
              ) as unknown as RpcSession.RpcSession["initialConfig"],
            }),
          ),
          prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
            Option.some({ ...PREPARED, descriptor: FAMILY_DESCRIPTOR }),
          ),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });

        const shellState = yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(
            Persistence.EnvironmentCacheStore,
            Persistence.EnvironmentCacheStore.of({
              loadShell: () => Deferred.await(releaseMissing),
              saveShell: () => Effect.void,
              loadThread: () => Effect.succeedNone,
              saveThread: () => Effect.void,
              removeThread: () => Effect.void,
              loadServerConfig: () => Effect.succeedNone,
              saveServerConfig: () => Effect.void,
              loadVcsRefs: () => Effect.succeedNone,
              saveVcsRefs: () => Effect.void,
              removeVcsRefs: () => Effect.void,
              clearVcsRefs: () => Effect.void,
              clear: () => Effect.void,
              readBootSyncCursorSync: () => ({
                shellSequence: CACHED_SEQUENCE,
                origin: originWithIdentities,
              }),
            }),
          ),
          Effect.provideService(
            ShellSnapshotLoader.ShellSnapshotLoader,
            ShellSnapshotLoader.ShellSnapshotLoader.of({ load: () => Effect.succeedNone }),
          ),
        );

        const initialBootSub = yield* Queue.take(subs);
        expect(initialBootSub.input).toMatchObject({ afterSequence: CACHED_SEQUENCE });

        // Server sends a non-authoritative project-only enrichment snapshot (threads: [])
        // plus synchronized while SQLite hydration is still in flight.
        yield* Queue.offerAll(initialBootSub.events, [
          {
            kind: "snapshot",
            snapshot: { ...v2ShellSnapshot, threads: [] },
            resolvedRepositoryIdentityRoots: [],
          },
          { kind: "synchronized" },
        ]);

        // SQLite misses; shell must NOT mark the empty list live and must request a full reload.
        yield* Deferred.succeed(releaseMissing, Option.none());
        const selfHealSub = yield* Queue.take(subs);
        expect(selfHealSub.input).not.toHaveProperty("afterSequence");

        const duringReload = yield* SubscriptionRef.get(shellState);
        expect(duringReload.status).not.toBe("live");
        expect(Option.isNone(duringReload.snapshot)).toBe(true);

        // Full reload arrives and marks the real snapshot live.
        yield* Queue.offerAll(selfHealSub.events, [
          { kind: "snapshot", snapshot: v2ShellSnapshot },
          { kind: "synchronized" },
        ]);
        const live = yield* SubscriptionRef.changes(shellState).pipe(
          Stream.filter((state) => state.status === "live"),
          Stream.runHead,
        );
        expect(Option.isSome(live)).toBe(true);
        expect(Option.getOrThrow(Option.getOrThrow(live).snapshot).threads).toEqual(
          v2ShellSnapshot.threads,
        );
      }),
  );

  it.effect(
    "forces a full reload when hydrated SQLite shell has a missing or mismatched origin vs boot cursor",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const originWithIdentities: Persistence.ShellCacheOrigin = {
          ...RECENT_ORIGIN,
          ...FAMILY_FLAGS,
          knownProjectIdentities: "fp-1",
        };
        const subs = yield* Queue.unbounded<{
          readonly input: unknown;
          readonly events: Queue.Queue<OrchestrationV2ShellStreamItem>;
        }>();
        const releaseCache = yield* Deferred.make<Option.Option<Persistence.CachedShellSnapshot>>();
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: unknown) =>
            Stream.unwrap(
              Effect.gen(function* () {
                const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
                yield* Queue.offer(subs, { input, events });
                return Stream.fromQueue(events);
              }),
            ),
        } as unknown as WsRpcProtocolClient;
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
            Option.some({
              ...session(client),
              initialConfig: Effect.succeed(
                FAMILY_CONFIG,
              ) as unknown as RpcSession.RpcSession["initialConfig"],
            }),
          ),
          prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
            Option.some({ ...PREPARED, descriptor: FAMILY_DESCRIPTOR }),
          ),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });

        const shellState = yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(
            Persistence.EnvironmentCacheStore,
            Persistence.EnvironmentCacheStore.of({
              loadShell: () => Deferred.await(releaseCache),
              saveShell: () => Effect.void,
              loadThread: () => Effect.succeedNone,
              saveThread: () => Effect.void,
              removeThread: () => Effect.void,
              loadServerConfig: () => Effect.succeedNone,
              saveServerConfig: () => Effect.void,
              loadVcsRefs: () => Effect.succeedNone,
              saveVcsRefs: () => Effect.void,
              removeVcsRefs: () => Effect.void,
              clearVcsRefs: () => Effect.void,
              clear: () => Effect.void,
              readBootSyncCursorSync: () => ({
                shellSequence: CACHED_SEQUENCE,
                origin: originWithIdentities,
              }),
            }),
          ),
          Effect.provideService(
            ShellSnapshotLoader.ShellSnapshotLoader,
            ShellSnapshotLoader.ShellSnapshotLoader.of({ load: () => Effect.succeedNone }),
          ),
        );

        const initialBootSub = yield* Queue.take(subs);
        expect(initialBootSub.input).toMatchObject({ afterSequence: CACHED_SEQUENCE });
        yield* Queue.offer(initialBootSub.events, { kind: "synchronized" });

        // Hydrated SQLite row has matching sequence but NO origin (saved before debounced boot snapshot cleared).
        yield* Deferred.succeed(
          releaseCache,
          Option.some({
            ...v2ShellSnapshot,
            snapshotSequence: CACHED_SEQUENCE,
          }),
        );
        const selfHealSub = yield* Queue.take(subs);
        expect(selfHealSub.input).not.toHaveProperty("afterSequence");
        expect((yield* SubscriptionRef.get(shellState)).status).not.toBe("live");
      }),
  );

  it.effect(
    "pipelines subscribeShell on openingSession for a relay route with a valid cached DPoP token",
    () =>
      Effect.gen(function* () {
        const subscriptions = yield* Queue.unbounded<{
          readonly input: unknown;
          readonly events: Queue.Queue<OrchestrationV2ShellStreamItem>;
        }>();
        let httpLoads = 0;
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: unknown) =>
            Stream.unwrap(
              Effect.gen(function* () {
                const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
                yield* Queue.offer(subscriptions, { input, events });
                return Stream.fromQueue(events);
              }),
            ),
        } as unknown as WsRpcProtocolClient;
        const opening: RpcSession.RpcSession = {
          ...session(client),
          initialConfig: Effect.succeed({
            ...FAMILY_CONFIG,
            environment: { ...FAMILY_CONFIG.environment, environmentId: TARGET.environmentId },
          }) as unknown as RpcSession.RpcSession["initialConfig"],
        };
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make(Option.none<RpcSession.RpcSession>()),
          openingSession: yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
            Option.some(opening),
          ),
          prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
            Option.some({
              ...PREPARED,
              target: {
                ...PREPARED.target,
                _tag: "RelayConnectionTarget",
              } as unknown as PreparedConnection["target"],
              httpAuthorization: {
                _tag: "Dpop" as const,
                accessToken: "cached-token",
                expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
              },
              descriptor: FAMILY_DESCRIPTOR,
            }),
          ),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });

        yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(
            Persistence.EnvironmentCacheStore,
            Persistence.EnvironmentCacheStore.of({
              loadShell: () => Effect.succeedNone,
              saveShell: () => Effect.void,
              loadThread: () => Effect.succeedNone,
              saveThread: () => Effect.void,
              removeThread: () => Effect.void,
              loadServerConfig: () => Effect.succeedNone,
              saveServerConfig: () => Effect.void,
              loadVcsRefs: () => Effect.succeedNone,
              saveVcsRefs: () => Effect.void,
              removeVcsRefs: () => Effect.void,
              clearVcsRefs: () => Effect.void,
              clear: () => Effect.void,
            }),
          ),
          Effect.provideService(
            ShellSnapshotLoader.ShellSnapshotLoader,
            ShellSnapshotLoader.ShellSnapshotLoader.of({
              load: () =>
                Effect.sync(() => {
                  httpLoads += 1;
                  return Option.none();
                }),
            }),
          ),
        );

        const pipelined = yield* Queue.take(subscriptions);
        expect(pipelined.input).toEqual({ ...FAMILY_FLAGS, requestCompletionMarker: true });
        expect(httpLoads).toBe(0);
      }),
  );

  it.effect(
    "notifies perf probe when shell synchronized completes on initial sync and seamless replacement session",
    () =>
      Effect.gen(function* () {
        const synced: Array<string> = [];
        const previousProbe = (globalThis as { __t3PerfProbe?: unknown }).__t3PerfProbe;
        (
          globalThis as {
            __t3PerfProbe?: { onShellSynchronized: (environmentId: string) => void };
          }
        ).__t3PerfProbe = {
          onShellSynchronized: (environmentId) => {
            synced.push(environmentId);
          },
        };
        return yield* Effect.gen(function* () {
          const subscriptions = yield* Queue.unbounded<{
            readonly events: Queue.Queue<OrchestrationV2ShellStreamItem>;
          }>();
          const makeSession = () =>
            ({
              initialConfig: Effect.succeed({
                environment: FAMILY_DESCRIPTOR,
                ...FAMILY_FLAGS,
              }),
              ready: Effect.void,
              closed: Effect.never,
              client: {
                [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () =>
                  Stream.unwrap(
                    Effect.gen(function* () {
                      const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
                      yield* Queue.offer(subscriptions, { events });
                      return Stream.fromQueue(events);
                    }),
                  ),
              } as unknown as WsRpcProtocolClient,
            }) as unknown as RpcSession.RpcSession;

          const firstSession = makeSession();
          const replacementSession = makeSession();
          const sessionRef = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
            Option.some(firstSession),
          );
          const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
            target: TARGET,
            state: yield* SubscriptionRef.make<SupervisorConnectionState>({
              ...AVAILABLE_CONNECTION_STATE,
              desired: true,
              phase: "connected",
              generation: 1,
            }),
            session: sessionRef,
            prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
              Option.some({ ...PREPARED, descriptor: FAMILY_DESCRIPTOR }),
            ),
            connect: Effect.void,
            disconnect: Effect.void,
            retryNow: Effect.void,
          });

          const shellState = yield* makeEnvironmentShellState().pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provideService(
              Persistence.EnvironmentCacheStore,
              Persistence.EnvironmentCacheStore.of({
                loadShell: () => Effect.succeedNone,
                saveShell: () => Effect.void,
                loadThread: () => Effect.succeedNone,
                saveThread: () => Effect.void,
                removeThread: () => Effect.void,
                loadServerConfig: () => Effect.succeedNone,
                saveServerConfig: () => Effect.void,
                loadVcsRefs: () => Effect.succeedNone,
                saveVcsRefs: () => Effect.void,
                removeVcsRefs: () => Effect.void,
                clearVcsRefs: () => Effect.void,
                clear: () => Effect.void,
              }),
            ),
            Effect.provideService(
              ShellSnapshotLoader.ShellSnapshotLoader,
              ShellSnapshotLoader.ShellSnapshotLoader.of({ load: () => Effect.succeedNone }),
            ),
          );

          const first = yield* Queue.take(subscriptions);
          yield* Queue.offerAll(first.events, [
            { kind: "snapshot", snapshot: v2ShellSnapshot },
            { kind: "synchronized" },
          ]);
          yield* SubscriptionRef.changes(shellState).pipe(
            Stream.filter((state) => state.status === "live"),
            Stream.runHead,
          );
          expect(synced).toEqual([TARGET.environmentId]);

          // Seamless speculative replacement swaps Some(s1) -> Some(s2) directly.
          yield* SubscriptionRef.set(sessionRef, Option.some(replacementSession));
          const second = yield* Queue.take(subscriptions);
          // Nothing emits before the server's synchronized marker arrives.
          expect(synced).toEqual([TARGET.environmentId]);
          yield* Queue.offer(second.events, { kind: "synchronized" });
          yield* SubscriptionRef.changes(shellState).pipe(
            Stream.filter(
              (state) =>
                state.status === "live" &&
                state.commandHistory?.synchronizedSession === replacementSession,
            ),
            Stream.runHead,
          );
          expect(synced).toEqual([TARGET.environmentId, TARGET.environmentId]);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (previousProbe === undefined) {
                delete (globalThis as { __t3PerfProbe?: unknown }).__t3PerfProbe;
              } else {
                (globalThis as { __t3PerfProbe?: unknown }).__t3PerfProbe = previousProbe;
              }
            }),
          ),
        );
      }),
  );

  it.effect(
    "recovers from a hung subscribeShell without staying stuck in synchronizing on a connected session",
    () =>
      Effect.gen(function* () {
        const subscriptions = yield* Queue.unbounded<{
          readonly input: unknown;
          readonly events: Queue.Queue<OrchestrationV2ShellStreamItem>;
        }>();
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: unknown) =>
            Stream.unwrap(
              Effect.gen(function* () {
                const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
                yield* Queue.offer(subscriptions, { input, events });
                return Stream.fromQueue(events);
              }),
            ),
        } as unknown as WsRpcProtocolClient;
        const activeSession = session(client);
        const supervisorState = yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          network: "online",
          phase: "connected",
          attempt: 1,
          generation: 1,
        });
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: supervisorState,
          session: yield* SubscriptionRef.make(Option.some(activeSession)),
          openingSession: yield* SubscriptionRef.make(Option.none<RpcSession.RpcSession>()),
          prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
        const cache = Persistence.EnvironmentCacheStore.of({
          loadShell: () =>
            Effect.succeedSome({
              ...v2ShellSnapshot,
              snapshotSequence: 3,
              origin: { ...RECENT_ORIGIN, snapshotAt: 0 },
            }),
          saveShell: () => Effect.void,
          loadThread: () => Effect.succeedNone,
          saveThread: () => Effect.void,
          removeThread: () => Effect.void,
          loadServerConfig: () => Effect.succeedNone,
          saveServerConfig: () => Effect.void,
          loadVcsRefs: () => Effect.succeedNone,
          saveVcsRefs: () => Effect.void,
          removeVcsRefs: () => Effect.void,
          clearVcsRefs: () => Effect.void,
          clear: () => Effect.void,
        });
        const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
          load: () => Effect.succeedNone,
        });
        const shellState = yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(Persistence.EnvironmentCacheStore, cache),
          Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
        );

        // First subscription hangs forever without sending `synchronized`.
        yield* Queue.take(subscriptions);
        expect((yield* SubscriptionRef.get(shellState)).status).toBe("synchronizing");

        // After the 30s completion watchdog fires, syncing clears to cached with an error...
        yield* TestClock.adjust("30 seconds");
        const timedOut = yield* SubscriptionRef.get(shellState);
        expect(timedOut.status).toBe("cached");
        expect(Option.isSome(timedOut.error)).toBe(true);

        // ...and after backoff it automatically reloads and reaches live.
        yield* TestClock.adjust("250 millis");
        const retrySub = yield* Queue.take(subscriptions);
        yield* Queue.offerAll(retrySub.events, [
          { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 12 } },
          { kind: "synchronized" },
        ]);
        const live = Option.getOrThrow(
          yield* SubscriptionRef.changes(shellState).pipe(
            Stream.filter((state) => state.status === "live"),
            Stream.runHead,
          ),
        );
        expect(Option.getOrThrow(live.snapshot).snapshotSequence).toBe(12);
        expect(live.error).toEqual(Option.none());
      }),
  );

  it.effect(
    "recovers when subscribeShell ends cleanly before synchronized or sends synchronized without a snapshot",
    () =>
      Effect.gen(function* () {
        let attempt = 0;
        const subscriptions = yield* Queue.unbounded<unknown>();
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: unknown) =>
            Stream.unwrap(
              Effect.gen(function* () {
                attempt += 1;
                yield* Queue.offer(subscriptions, input);
                if (attempt === 1) {
                  // Premature clean EOF before synchronized.
                  return Stream.empty;
                }
                if (attempt === 2) {
                  // Completion marker with no snapshot loaded yet.
                  return Stream.fromIterable<OrchestrationV2ShellStreamItem>([
                    { kind: "synchronized" },
                  ]);
                }
                return Stream.fromIterable<OrchestrationV2ShellStreamItem>([
                  { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 21 } },
                  { kind: "synchronized" },
                ]);
              }),
            ),
        } as unknown as WsRpcProtocolClient;
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make<SupervisorConnectionState>({
            ...AVAILABLE_CONNECTION_STATE,
            desired: true,
            network: "online",
            phase: "connected",
            attempt: 1,
            generation: 1,
          }),
          session: yield* SubscriptionRef.make(Option.some(session(client))),
          openingSession: yield* SubscriptionRef.make(Option.none<RpcSession.RpcSession>()),
          prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
        const cache = Persistence.EnvironmentCacheStore.of({
          loadShell: () => Effect.succeedNone,
          saveShell: () => Effect.void,
          loadThread: () => Effect.succeedNone,
          saveThread: () => Effect.void,
          removeThread: () => Effect.void,
          loadServerConfig: () => Effect.succeedNone,
          saveServerConfig: () => Effect.void,
          loadVcsRefs: () => Effect.succeedNone,
          saveVcsRefs: () => Effect.void,
          removeVcsRefs: () => Effect.void,
          clearVcsRefs: () => Effect.void,
          clear: () => Effect.void,
        });
        const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
          load: () => Effect.succeedNone,
        });
        const shellState = yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(Persistence.EnvironmentCacheStore, cache),
          Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
        );

        // Attempt 1 ends cleanly without synchronized -> recovers after 250ms backoff.
        yield* Queue.take(subscriptions);
        yield* TestClock.adjust("250 millis");
        // Attempt 2 sends synchronized with no snapshot -> immediately reloads.
        yield* Queue.take(subscriptions);
        // Attempt 3 delivers snapshot + synchronized -> transitions to live.
        yield* Queue.take(subscriptions);
        const live = Option.getOrThrow(
          yield* SubscriptionRef.changes(shellState).pipe(
            Stream.filter((state) => state.status === "live"),
            Stream.runHead,
          ),
        );
        expect(Option.getOrThrow(live.snapshot).snapshotSequence).toBe(21);
      }),
  );

  it.effect(
    "preserves the active subscription for a promoted session when prepared updates on a relay route",
    () =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const subscriptions = yield* Queue.unbounded<unknown>();
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: unknown) =>
            Stream.unwrap(
              Queue.offer(subscriptions, input).pipe(Effect.as(Stream.fromQueue(events))),
            ),
        } as unknown as WsRpcProtocolClient;
        const relayPrepared: PreparedConnection = {
          ...PREPARED,
          target: {
            ...PREPARED.target,
            _tag: "RelayConnectionTarget",
          } as unknown as PreparedConnection["target"],
          descriptor: FAMILY_DESCRIPTOR,
        };
        const preparedRef = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
          Option.some(relayPrepared),
        );
        const promotedSession: RpcSession.RpcSession = {
          ...session(client),
          initialConfig: Effect.succeed({
            ...FAMILY_CONFIG,
            environment: {
              ...FAMILY_CONFIG.environment,
              environmentId: TARGET.environmentId,
            },
          } as never),
        };
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make<SupervisorConnectionState>({
            ...AVAILABLE_CONNECTION_STATE,
            desired: true,
            network: "online",
            phase: "connected",
            attempt: 1,
            generation: 1,
          }),
          session: yield* SubscriptionRef.make(Option.some(promotedSession)),
          openingSession: yield* SubscriptionRef.make(Option.none<RpcSession.RpcSession>()),
          prepared: preparedRef,
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
        const cache = Persistence.EnvironmentCacheStore.of({
          loadShell: () => Effect.succeedNone,
          saveShell: () => Effect.void,
          loadThread: () => Effect.succeedNone,
          saveThread: () => Effect.void,
          removeThread: () => Effect.void,
          loadServerConfig: () => Effect.succeedNone,
          saveServerConfig: () => Effect.void,
          loadVcsRefs: () => Effect.succeedNone,
          saveVcsRefs: () => Effect.void,
          removeVcsRefs: () => Effect.void,
          clearVcsRefs: () => Effect.void,
          clear: () => Effect.void,
        });
        const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
          load: () => Effect.succeedNone,
        });
        const shellState = yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(Persistence.EnvironmentCacheStore, cache),
          Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
        );

        yield* Queue.take(subscriptions);
        // Simulate a prepared connection refresh (e.g. different descriptor object reference)
        // while the live session's subscription is awaiting its snapshot and completion marker.
        yield* SubscriptionRef.set(
          preparedRef,
          Option.some({
            ...relayPrepared,
            descriptor: { ...FAMILY_DESCRIPTOR },
          }),
        );
        yield* TestClock.adjust("1 millis");
        yield* Queue.offerAll(events, [
          { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 33 } },
          { kind: "synchronized" },
        ]);
        const live = Option.getOrThrow(
          yield* SubscriptionRef.changes(shellState).pipe(
            Stream.filter((state) => state.status === "live"),
            Stream.runHead,
          ),
        );
        expect(Option.getOrThrow(live.snapshot).snapshotSequence).toBe(33);
      }),
  );
});
