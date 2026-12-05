import {
  EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  type ServerConfigStreamEvent,
  ThreadId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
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
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import * as RpcSession from "../rpc/session.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import { type EnvironmentShellState, makeEnvironmentShellState } from "./shell.ts";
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
    closed: Effect.never,
  };
}

const makePersistenceHarness = Effect.fn("test.makeShellPersistenceHarness")(function* (
  saveShell: Persistence.EnvironmentCacheStore["Service"]["saveShell"],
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
    loadShell: () => Effect.succeedNone,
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
  yield* send({ kind: "snapshot", snapshot: LIVE_SHELL_SNAPSHOT }, () => true);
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
  const PROJECT_HISTORY_CONFIG = { ...FAMILY_CONFIG, shellRecentSettledByProject: true };
  const FAMILY_FLAGS = { omitIdleSubagents: true, omitOlderSettled: true };
  const PROJECT_HISTORY_FLAGS = { ...FAMILY_FLAGS, keepRecentSettledByProject: true } as const;

  const makeColdStart = Effect.fn("test.makeColdStartShell")(function* (
    origin: Persistence.ShellCacheOrigin | undefined,
    // Set for a connection that is prepared but has no session yet.
    // Each held load waits for one `releaseLoads`. An "uninterruptible" hold stands for a load
    // that applies its answer, which an interrupt has to wait for.
    early?: {
      readonly serverResumes: boolean;
      readonly holdLoads?: boolean | "uninterruptible";
      readonly keepRecentSettledByProject?: true;
      readonly legacyDescriptor?: true;
      readonly snapshot?: (count: number) => OrchestrationV2ShellSnapshot;
      readonly cachedSnapshot?: OrchestrationV2ShellSnapshot;
    },
  ) {
    yield* TestClock.setTime(NOW);
    const configUpdates = yield* Queue.unbounded<ServerConfigStreamEvent>();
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
      Option.some(
        early === undefined
          ? PREPARED
          : {
              ...PREPARED,
              descriptor:
                early.keepRecentSettledByProject && !early.legacyDescriptor
                  ? {
                      ...FAMILY_DESCRIPTOR,
                      capabilities: {
                        ...FAMILY_DESCRIPTOR.capabilities,
                        shellRecentSettledByProject: true,
                      },
                    }
                  : FAMILY_DESCRIPTOR,
            },
      ),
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
        Effect.succeedSome({
          ...v2ShellSnapshot,
          snapshotSequence: CACHED_SEQUENCE,
          ...early?.cachedSnapshot,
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
      ...(early?.keepRecentSettledByProject ? { keepRecentSettledByProject: true } : {}),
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
                    snapshotSequence: HTTP_SEQUENCE + count - 1,
                    ...early?.snapshot?.(count),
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
            subscribeServerConfig: () => Stream.fromQueue(configUpdates),
            initialConfig: (configRead === undefined
              ? Effect.void
              : Deferred.succeed(configRead, undefined)
            ).pipe(Effect.as(config as never)),
          }),
        ),
      updateSettings: (settings: object) =>
        Queue.offer(configUpdates, {
          version: 1,
          type: "settingsUpdated",
          payload: { settings: settings as never },
        }),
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
      label: "an older server that can omit settled threads but cannot retain project recents",
      origin: { ...RECENT_ORIGIN, ...FAMILY_FLAGS },
      serverResumes: false,
      config: FAMILY_CONFIG,
      keepRecentSettledByProject: true as const,
      legacyDescriptor: true as const,
      loads: [{ omitIdleSubagents: true, omitOlderSettled: false }],
      subscribes: { afterSequence: HTTP_SEQUENCE, knownProjectIdentities: "identities-1" },
    },
    {
      label: "cached rows from before per-project recent history",
      origin: { ...RECENT_ORIGIN, ...FAMILY_FLAGS },
      serverResumes: false,
      config: PROJECT_HISTORY_CONFIG,
      keepRecentSettledByProject: true as const,
      loads: [PROJECT_HISTORY_FLAGS],
      subscribes: {
        afterSequence: HTTP_SEQUENCE,
        knownProjectIdentities: "identities-1",
        keepRecentSettledByProject: true,
      },
    },
    {
      label: "cached rows with per-project recent history",
      origin: { ...RECENT_ORIGIN, ...PROJECT_HISTORY_FLAGS },
      serverResumes: true,
      config: PROJECT_HISTORY_CONFIG,
      keepRecentSettledByProject: true as const,
      loads: [{ ...PROJECT_HISTORY_FLAGS, resumeFrom: CACHED_SEQUENCE }],
      subscribes: {
        afterSequence: CACHED_SEQUENCE,
        httpSnapshotFallback: true,
        keepRecentSettledByProject: true,
      },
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
    ({
      origin,
      serverResumes,
      config,
      loads,
      subscribes,
      expires,
      keepRecentSettledByProject,
      legacyDescriptor,
    }) =>
      Effect.gen(function* () {
        const h = yield* makeColdStart(origin, {
          serverResumes,
          ...(keepRecentSettledByProject ? { keepRecentSettledByProject } : {}),
          ...(legacyDescriptor ? { legacyDescriptor } : {}),
        });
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
        if (legacyDescriptor) {
          expect(first.input).toHaveProperty("omitIdleSubagents", true);
          expect(first.input).not.toHaveProperty("omitOlderSettled");
        }
        for (const key of [
          "afterSequence",
          "httpSnapshotFallback",
          "keepRecentSettledByProject",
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

  it.effect.each(["in memory", "cached after unarchive"] as const)(
    "reloads the recent project rows once when a replay removes the held rows (%s)",
    (mode) =>
      Effect.gen(function* () {
        const cachedResume = mode === "cached after unarchive";
        const recent = [1, 2, 3, 4].map((index) => ({
          ...v2ThreadShell,
          id: ThreadId.make("project-recent-" + index),
          settledOverride: "settled" as const,
          settledAt: DateTime.makeUnsafe(NOW - (5 - index) * 1_000),
        }));
        const first = {
          ...v2ShellSnapshot,
          snapshotSequence: HTTP_SEQUENCE,
          threads: recent.slice(1),
          olderSettled: {
            before: DateTime.formatIso(DateTime.makeUnsafe(NOW)),
            asOfSequence: HTTP_SEQUENCE,
            counts: [{ projectId: v2ThreadShell.projectId, count: 4 }],
          },
        };
        const unarchived = {
          ...recent[0]!,
          id: ThreadId.make("older-unarchived"),
          settledAt: DateTime.makeUnsafe(NOW - 5_000),
        };
        const resumeSequence = HTTP_SEQUENCE + (cachedResume ? 1 : 0);
        const afterArchive = resumeSequence + 2;
        const reloaded = {
          ...first,
          snapshotSequence: afterArchive,
          threads: [...(cachedResume ? [unarchived] : []), ...recent.slice(0, 2)],
          olderSettled: {
            ...first.olderSettled,
            asOfSequence: afterArchive,
            counts: [{ projectId: v2ThreadShell.projectId, count: cachedResume ? 3 : 2 }],
          },
        };
        const h = yield* makeColdStart(
          cachedResume
            ? {
                ...RECENT_ORIGIN,
                ...PROJECT_HISTORY_FLAGS,
              }
            : undefined,
          {
            keepRecentSettledByProject: true,
            serverResumes: true,
            snapshot: (count) => (count === 1 && !cachedResume ? first : reloaded),
            ...(cachedResume
              ? {
                  cachedSnapshot: {
                    ...first,
                    snapshotSequence: resumeSequence,
                    threads: [unarchived, ...first.threads],
                  },
                }
              : {}),
          },
        );
        expect(yield* Queue.take(h.loadOptions)).toEqual(
          cachedResume
            ? {
                ...PROJECT_HISTORY_FLAGS,
                resumeFrom: resumeSequence,
              }
            : PROJECT_HISTORY_FLAGS,
        );
        if (!cachedResume) {
          yield* h.connect(PROJECT_HISTORY_CONFIG);
          const initial = yield* Queue.take(h.subscriptions);
          yield* Queue.offer(initial.events, { kind: "synchronized" });
          yield* h.liveAt(HTTP_SEQUENCE);
        }
        yield* h.connect(PROJECT_HISTORY_CONFIG);
        const resumed = yield* Queue.take(h.subscriptions);
        expect(resumed.input).toMatchObject({
          afterSequence: resumeSequence,
          httpSnapshotFallback: true,
        });
        yield* Queue.offerAll(resumed.events, [
          ...recent.slice(2).map((thread, index) => ({
            kind: "thread.removed" as const,
            location: "active" as const,
            threadId: thread.id,
            sequence: resumeSequence + index + 1,
          })),
          { kind: "synchronized" },
        ]);
        expect(yield* Queue.take(h.loadOptions)).toEqual(PROJECT_HISTORY_FLAGS);
        const refreshed = yield* Queue.take(h.subscriptions);
        expect(yield* Ref.get(h.httpLoads)).toBe(2);
        expect(refreshed.input).toMatchObject({ afterSequence: afterArchive });
        yield* Queue.offer(refreshed.events, { kind: "synchronized" });
        const live = yield* h.liveAt(afterArchive);
        expect(Option.getOrThrow(live.snapshot).threads.map(({ id }) => id)).toEqual(
          reloaded.threads.map(({ id }) => id),
        );
        expect(yield* Queue.size(h.loadOptions)).toBe(0);
      }),
  );

  it.effect("refreshes the environment shell when the recent history tag filter changes", () =>
    Effect.gen(function* () {
      const h = yield* makeColdStart(undefined, {
        keepRecentSettledByProject: true,
        serverResumes: true,
      });
      expect(yield* Queue.take(h.loadOptions)).toEqual(PROJECT_HISTORY_FLAGS);
      yield* h.connect(PROJECT_HISTORY_CONFIG);
      const initial = yield* Queue.take(h.subscriptions);
      yield* Queue.offer(initial.events, { kind: "synchronized" });
      yield* h.liveAt(HTTP_SEQUENCE);

      yield* h.updateSettings({ hideTaggedThreads: true, hiddenThreadTags: [" private "] });
      const filtered = { ...PROJECT_HISTORY_FLAGS, projectRecentHiddenTags: ["private"] };
      expect(yield* Queue.take(h.loadOptions)).toEqual(filtered);
      const refreshed = yield* Queue.take(h.subscriptions);
      expect(refreshed.input).toMatchObject({ ...filtered, afterSequence: HTTP_SEQUENCE + 1 });
      yield* Queue.offer(refreshed.events, { kind: "synchronized" });
      yield* h.liveAt(HTTP_SEQUENCE + 1);

      yield* h.updateSettings({ hideTaggedThreads: false, hiddenThreadTags: ["private"] });
      expect(yield* Queue.take(h.loadOptions)).toEqual(PROJECT_HISTORY_FLAGS);
      const reset = yield* Queue.take(h.subscriptions);
      expect(reset.input).not.toHaveProperty("projectRecentHiddenTags");
      yield* Queue.offer(reset.events, { kind: "synchronized" });
      yield* h.liveAt(HTTP_SEQUENCE + 2);
      expect(yield* Ref.get(h.httpLoads)).toBe(3);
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

  it.effect("resumes held rows on the socket when the HTTP answer does not come", () =>
    Effect.gen(function* () {
      const h = yield* makeColdStart(
        { ...RECENT_ORIGIN, ...FAMILY_FLAGS },
        { serverResumes: false, holdLoads: true },
      );
      yield* Queue.take(h.loadOptions);
      const claimed = yield* Deferred.make<void>();
      yield* h.connect(FAMILY_CONFIG, claimed);
      yield* Deferred.await(claimed);
      // Lets the subscription run on from its config read to its wait for the load.
      yield* TestClock.adjust("1 millis");
      expect(yield* Queue.size(h.subscriptions)).toBe(0);

      yield* TestClock.adjust("3 seconds");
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
});
