import {
  EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { Atom, AtomRegistry } from "effect/reactivity";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type NetworkStatus,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import * as Persistence from "../platform/persistence.ts";
import * as RpcSession from "../rpc/session.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import { runAtomCommand } from "./runtime.ts";
import {
  createEnvironmentShellAtoms,
  type EnvironmentShellState,
  makeEnvironmentShellState,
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
    { bufferSize: Infinity, expectedSequences: [51], existingRows: true },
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

  it.effect("reuses unchanged thread rows in an authoritative reconnect snapshot", () =>
    Effect.gen(function* () {
      const h = yield* makePersistenceHarness(() => Effect.void);
      const renamed = { ...v2ThreadShell, id: ThreadId.make("renamed-thread") };
      const linked = {
        ...v2ThreadShell,
        id: ThreadId.make("linked-thread"),
        pullRequests: [{ linked: true }] as never,
      };
      const previous = yield* h.send(
        {
          kind: "snapshot",
          snapshot: {
            ...LIVE_SHELL_SNAPSHOT,
            snapshotSequence: 2,
            threads: [v2ThreadShell, renamed, linked],
          },
        },
        (snapshot) => snapshot.snapshotSequence === 2,
      );

      const replacement = yield* h.send(
        {
          kind: "snapshot",
          snapshot: {
            ...previous,
            snapshotSequence: 3,
            threads: [
              { ...v2ThreadShell, modelSelection: { ...v2ThreadShell.modelSelection } },
              { ...renamed, title: "Renamed on reconnect" },
              { ...linked, pullRequests: undefined },
            ],
          },
        },
        (snapshot) => snapshot.snapshotSequence === 3,
      );

      expect(replacement.threads[0]).toBe(previous.threads[0]);
      expect(replacement.threads[1]).not.toBe(previous.threads[1]);
      expect(replacement.threads[1]?.title).toBe("Renamed on reconnect");
      // Socket rows carry their links, so an omitted field is not filled from the old row.
      expect(replacement.threads[2]?.pullRequests).toBeUndefined();
    }),
  );

  it.effect("publishes only the connection stages that change the shell", () =>
    Effect.gen(function* () {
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
        Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, {
          load: () => Effect.succeedNone,
        }),
      );
      const report = (phase: Pick<SupervisorConnectionState, "phase" | "stage">) =>
        SubscriptionRef.set(supervisorState, {
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          network: "online" as const,
          ...phase,
        });

      yield* report({ phase: "connecting", stage: "synchronizing" });
      yield* Queue.offer(events, { kind: "snapshot", snapshot: LIVE_SHELL_SNAPSHOT });
      yield* Queue.offer(events, { kind: "synchronized" });
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((state) => state.status === "live"),
        Stream.runHead,
      );

      let disconnects = 0;
      const statuses = yield* SubscriptionRef.changes(shellState).pipe(
        Stream.map((state) => state.status),
        Stream.takeUntil((status) => status === "cached" && ++disconnects === 2),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* report({ phase: "connected", stage: null });
      yield* report({ phase: "backoff", stage: null });
      yield* report({ phase: "connecting", stage: "preparing" });
      yield* report({ phase: "connecting", stage: "opening" });
      yield* report({ phase: "connecting", stage: "synchronizing" });
      yield* report({ phase: "backoff", stage: null });

      expect(yield* Fiber.join(statuses)).toEqual(["live", "cached", "synchronizing", "cached"]);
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
  const SHELL_WIRE_FLAGS = {
    compactShell: true,
    compactIds: true,
    acceptShellDeltas: true,
  };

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
      readonly cachedSequence?: number;
      readonly threads?: ReadonlyArray<OrchestrationV2ThreadShell>;
      // Answers HTTP loads with these rows' links deferred to this effect.
      readonly loadPullRequests?: Effect.Effect<ReadonlyMap<ThreadId, ReadonlyArray<never>>>;
    },
  ) {
    yield* TestClock.setTime(NOW);
    const cachedSequence = early?.cachedSequence ?? CACHED_SEQUENCE;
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
              ...(early?.threads === undefined ? {} : { threads: early.threads }),
              snapshotSequence: cachedSequence,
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
                    ...(early?.threads === undefined
                      ? {}
                      : { threads: early.threads.map(({ pullRequests: _links, ...row }) => row) }),
                    ...(early?.loadPullRequests === undefined
                      ? {}
                      : { loadPullRequests: early.loadPullRequests }),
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

  it.effect("keeps a late HTTP link fill off rows a socket snapshot confirmed", () =>
    Effect.gen(function* () {
      const row = { ...v2ThreadShell, pullRequests: [] };
      const linksReady = yield* Deferred.make<void>();
      const h = yield* makeColdStart(
        { ...RECENT_ORIGIN, ...FAMILY_FLAGS },
        {
          serverResumes: false,
          threads: [row],
          loadPullRequests: Deferred.await(linksReady).pipe(
            Effect.as(new Map([[row.id, [{ stale: true }] as never]])),
          ),
        },
      );
      yield* Queue.take(h.loadOptions);
      yield* TestClock.adjust("1 millis");
      yield* h.connect(FAMILY_CONFIG);
      const first = yield* Queue.take(h.subscriptions);
      yield* Queue.offerAll(first.events, [
        {
          kind: "snapshot",
          // A decoded copy, as the socket delivers it.
          snapshot: {
            ...v2ShellSnapshot,
            snapshotSequence: HTTP_SEQUENCE + 1,
            threads: [{ ...row }],
          },
        },
        { kind: "synchronized" },
      ]);
      yield* h.liveAt(HTTP_SEQUENCE + 1);

      // The fill still targets the HTTP rows; an equal socket row must not be one of them.
      // Rows waiting for the fill are never saved, so the first save comes either from a
      // socket snapshot free of fill targets or after the fill has written its links.
      yield* Deferred.succeed(linksReady, undefined);
      yield* TestClock.adjust("500 millis");
      const { snapshot } = yield* Queue.take(h.saved);
      expect(snapshot.snapshotSequence).toBe(HTTP_SEQUENCE + 1);
      expect(snapshot.threads[0]?.pullRequests).toEqual([]);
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
      expect(first.input).toEqual({
        ...FAMILY_FLAGS,
        ...SHELL_WIRE_FLAGS,
        requestCompletionMarker: true,
      });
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
        expect(wrongSub.input).toEqual({
          ...FAMILY_FLAGS,
          ...SHELL_WIRE_FLAGS,
          requestCompletionMarker: true,
        });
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
        expect(liveSub.input).toEqual({ ...SHELL_WIRE_FLAGS, requestCompletionMarker: true });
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
        expect(firstSub.input).toEqual({
          ...FAMILY_FLAGS,
          ...SHELL_WIRE_FLAGS,
          requestCompletionMarker: true,
        });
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
        expect(reloadedSub.input).toEqual({ ...SHELL_WIRE_FLAGS, requestCompletionMarker: true });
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

  it.effect(
    "advances cursor on synchronized throughSequence without rewriting unchanged rows, ignores enrichment, and never regresses",
    () =>
      Effect.gen(function* () {
        const h = yield* makeColdStart(
          { ...RECENT_ORIGIN, ...FAMILY_FLAGS },
          { serverResumes: true, cachedSequence: 10_000, snapshotSequence: 12_000 },
        );
        expect(yield* Queue.take(h.loadOptions)).toEqual({
          ...FAMILY_FLAGS,
          resumeFrom: 10_000,
        });
        yield* h.connect(FAMILY_CONFIG);
        const first = yield* Queue.take(h.subscriptions);
        expect(first.input).toMatchObject({
          afterSequence: 10_000,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        });

        const initialSnapshot = Option.getOrThrow(
          (yield* SubscriptionRef.get(h.shellState)).snapshot,
        );
        expect(initialSnapshot.snapshotSequence).toBe(10_000);

        // Enrichment at 10,900 before completion must not advance the cursor.
        yield* Queue.offer(first.events, {
          kind: "snapshot",
          snapshot: {
            ...initialSnapshot,
            snapshotSequence: 10_900,
            projects: initialSnapshot.projects.map((project) => ({ ...project })),
            threads: [],
            archivedThreads: [],
          },
          resolvedRepositoryIdentityRoots: initialSnapshot.projects.map(
            (project) => project.workspaceRoot,
          ),
        });
        yield* TestClock.adjust("1 millis");
        const afterEnrichment = yield* SubscriptionRef.get(h.shellState);
        expect(afterEnrichment.status).toBe("synchronizing");
        expect(Option.getOrThrow(afterEnrichment.snapshot).snapshotSequence).toBe(10_000);

        // Filtered replay completion marker advances cursor to 10,900 while keeping row references.
        yield* Queue.offer(first.events, { kind: "synchronized", throughSequence: 10_900 });
        const afterFilteredSync = yield* h.liveAt(10_900);
        const syncedSnapshot = Option.getOrThrow(afterFilteredSync.snapshot);
        expect(syncedSnapshot.projects).toBe(initialSnapshot.projects);
        expect(syncedSnapshot.threads).toBe(initialSnapshot.threads);
        expect(syncedSnapshot.archivedThreads).toBe(initialSnapshot.archivedThreads);

        // Unchanged rows must not be rewritten to disk on a cursor-only advance.
        yield* TestClock.adjust("10 seconds");
        expect(yield* Queue.size(h.saved)).toBe(0);

        // Live enrichment after synchronized must not advance the cursor either.
        yield* Queue.offer(first.events, {
          kind: "snapshot",
          snapshot: {
            ...syncedSnapshot,
            snapshotSequence: 11_500,
            projects: syncedSnapshot.projects.map((project) => ({ ...project })),
            threads: [],
            archivedThreads: [],
          },
          resolvedRepositoryIdentityRoots: syncedSnapshot.projects.map(
            (project) => project.workspaceRoot,
          ),
        });
        yield* TestClock.adjust("1 millis");
        expect(
          Option.getOrThrow((yield* SubscriptionRef.get(h.shellState)).snapshot).snapshotSequence,
        ).toBe(10_900);

        // Next reconnect uses the advanced 10,900 cursor for both HTTP resumeFrom and WS afterSequence.
        yield* h.prepareAgain;
        expect(yield* Queue.take(h.loadOptions)).toEqual({
          ...FAMILY_FLAGS,
          resumeFrom: 10_900,
        });
        yield* h.connect(FAMILY_CONFIG);
        const second = yield* Queue.take(h.subscriptions);
        expect(second.input).toMatchObject({
          afterSequence: 10_900,
          httpSnapshotFallback: true,
        });

        // Bundled single-chunk replay applies row deltas before advancing to throughSequence.
        yield* Queue.offerAll(second.events, [
          {
            kind: "thread.updated",
            sequence: 10_950,
            location: "active",
            thread: { ...v2ThreadShell, title: "Updated during replay" },
          },
          { kind: "synchronized", throughSequence: 11_001 },
        ]);
        const afterBundled = yield* h.liveAt(11_001);
        const bundledSnapshot = Option.getOrThrow(afterBundled.snapshot);
        expect(bundledSnapshot.threads[0]?.title).toBe("Updated during replay");

        // Lower throughSequence never regresses the cursor or allocates a new snapshot object.
        yield* h.connect(FAMILY_CONFIG);
        const third = yield* Queue.take(h.subscriptions);
        expect(third.input).toMatchObject({ afterSequence: 11_001 });
        yield* Queue.offer(third.events, { kind: "synchronized", throughSequence: 10_500 });
        const afterLower = yield* h.liveAt(11_001);
        expect(Option.getOrThrow(afterLower.snapshot)).toBe(bundledSnapshot);

        // Old server omitting throughSequence keeps the held cursor and reaches live.
        yield* h.connect(FAMILY_CONFIG);
        const fourth = yield* Queue.take(h.subscriptions);
        expect(fourth.input).toMatchObject({ afterSequence: 11_001 });
        yield* Queue.offer(fourth.events, { kind: "synchronized" });
        const afterLegacy = yield* h.liveAt(11_001);
        expect(Option.getOrThrow(afterLegacy.snapshot)).toBe(bundledSnapshot);

        // Midstream authoritative snapshot with a later cursor followed by an older marker
        // (separate chunks and bundled in one chunk) keeps the snapshot's cursor and rows.
        yield* h.connect(FAMILY_CONFIG);
        const fifth = yield* Queue.take(h.subscriptions);
        expect(fifth.input).toMatchObject({ afterSequence: 11_001 });
        const midstreamSnapshot = {
          ...bundledSnapshot,
          snapshotSequence: 11_500,
          threads: [{ ...v2ThreadShell, title: "Midstream snapshot" }],
        };
        yield* Queue.offer(fifth.events, { kind: "snapshot", snapshot: midstreamSnapshot });
        yield* SubscriptionRef.changes(h.shellState).pipe(
          Stream.filter((state) =>
            Option.exists(state.snapshot, (snapshot) => snapshot.snapshotSequence === 11_500),
          ),
          Stream.runHead,
        );
        yield* Queue.offer(fifth.events, { kind: "synchronized", throughSequence: 11_200 });
        const afterMidstream = yield* h.liveAt(11_500);
        expect(Option.getOrThrow(afterMidstream.snapshot).threads[0]?.title).toBe(
          "Midstream snapshot",
        );
        // Stale delta <= 11_500 is ignored; live delta at 11_501 applies.
        yield* Queue.offerAll(fifth.events, [
          {
            kind: "thread.updated",
            sequence: 11_400,
            location: "active",
            thread: { ...v2ThreadShell, title: "Stale delta" },
          },
          {
            kind: "thread.updated",
            sequence: 11_501,
            location: "active",
            thread: { ...v2ThreadShell, title: "Live after midstream" },
          },
        ]);
        const afterLive = yield* h.liveAt(11_501);
        expect(Option.getOrThrow(afterLive.snapshot).threads[0]?.title).toBe(
          "Live after midstream",
        );

        // Authoritative snapshot + older or higher throughSequence in one chunk never lets
        // throughSequence overwrite the authoritative snapshot's cursor.
        yield* h.connect(FAMILY_CONFIG);
        const sixth = yield* Queue.take(h.subscriptions);
        expect(sixth.input).toMatchObject({ afterSequence: 11_501 });
        yield* Queue.offerAll(sixth.events, [
          {
            kind: "snapshot",
            snapshot: {
              ...bundledSnapshot,
              snapshotSequence: 11_700,
              threads: [{ ...v2ThreadShell, title: "Authoritative rewind" }],
            },
          },
          { kind: "synchronized", throughSequence: 11_900 },
        ]);
        const afterAuthoritativeBundled = yield* h.liveAt(11_700);
        expect(Option.getOrThrow(afterAuthoritativeBundled.snapshot).threads[0]?.title).toBe(
          "Authoritative rewind",
        );
      }),
  );

  it.effect(
    "never advances cursor on partial, failed, snapshot-required, disconnected, timed-out, or stale-attempt streams",
    () =>
      Effect.gen(function* () {
        const cachedStore = (origin: Persistence.ShellCacheOrigin) =>
          Persistence.EnvironmentCacheStore.of({
            loadShell: () =>
              Effect.succeedSome({
                ...v2ShellSnapshot,
                snapshotSequence: 10_000,
                origin,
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
        const matchedFamilyConfig = {
          ...FAMILY_CONFIG,
          environment: { ...FAMILY_CONFIG.environment, environmentId: TARGET.environmentId },
        };
        const bufferedSyncStream = (throughSequence: number, buffered: Deferred.Deferred<void>) =>
          Stream.fromArrays(
            ...Array.from(
              { length: 17 },
              () => [{ kind: "synchronized", throughSequence }] as const,
            ),
          ).pipe(
            Stream.concat(
              Stream.fromEffect(Deferred.succeed(buffered, undefined)).pipe(Stream.drain),
            ),
            Stream.concat(Stream.never),
          );

        // 1. Partial replay + defect advances only to applied deltas, never certifying undelivered rows.
        const h = yield* makeColdStart(
          { ...RECENT_ORIGIN, ...FAMILY_FLAGS },
          {
            serverResumes: true,
            holdLoads: true,
            cachedSequence: 10_000,
            snapshotSequence: 12_000,
          },
        );
        yield* Queue.take(h.loadOptions);
        yield* h.connect(FAMILY_CONFIG);
        const partial = yield* Queue.take(h.subscriptions);
        expect(partial.input).toMatchObject({ afterSequence: 10_000 });
        yield* Queue.offer(partial.events, {
          kind: "thread.updated",
          sequence: 10_100,
          location: "active",
          thread: { ...v2ThreadShell, title: "Partial" },
        });
        yield* SubscriptionRef.changes(h.shellState).pipe(
          Stream.filter((state) =>
            Option.exists(state.snapshot, (snapshot) => snapshot.snapshotSequence === 10_100),
          ),
          Stream.runHead,
        );
        yield* Queue.failCause(partial.events, Cause.die(new Error("replay failed mid-stream")));
        yield* SubscriptionRef.changes(h.shellState).pipe(
          Stream.filter((state) => Option.isSome(state.error)),
          Stream.runHead,
        );
        expect(
          Option.getOrThrow((yield* SubscriptionRef.get(h.shellState)).snapshot).snapshotSequence,
        ).toBe(10_100);

        // 2. snapshot-required + trailing synchronized in one batch never advances cursor before fallback.
        yield* TestClock.adjust("250 millis");
        const refused = yield* Queue.take(h.subscriptions);
        expect(refused.input).toMatchObject({ afterSequence: 10_100, httpSnapshotFallback: true });
        yield* Queue.offerAll(refused.events, [
          { kind: "snapshot-required" },
          { kind: "synchronized", throughSequence: 10_900 },
        ]);
        expect(yield* Queue.take(h.loadOptions)).toEqual(FAMILY_FLAGS);
        const beforeFallback = yield* SubscriptionRef.get(h.shellState);
        expect(Option.getOrThrow(beforeFallback.snapshot).snapshotSequence).toBe(10_100);
        expect(beforeFallback.status).toBe("synchronizing");
        yield* h.releaseLoads;
        const reloaded = yield* Queue.take(h.subscriptions);
        expect(reloaded.input).toMatchObject({ afterSequence: 12_000 });
        expect(reloaded.input).not.toHaveProperty("httpSnapshotFallback");
        yield* Queue.offer(reloaded.events, { kind: "synchronized" });
        yield* h.liveAt(12_000);

        const makeOpeningShell = Effect.fnUntraced(function* (options: {
          readonly initialConfig: RpcSession.RpcSession["initialConfig"];
          readonly firstStream?: (
            buffered: Deferred.Deferred<void>,
          ) => Stream.Stream<OrchestrationV2ShellStreamItem>;
          readonly state?: SupervisorConnectionState;
        }) {
          const buffered = yield* Deferred.make<void>();
          const subs = yield* Queue.unbounded<{
            readonly input: unknown;
            readonly events: Queue.Queue<OrchestrationV2ShellStreamItem>;
          }>();
          const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
          let attempts = 0;
          const client = {
            [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: unknown) =>
              Stream.unwrap(
                Effect.gen(function* () {
                  const attempt = ++attempts;
                  const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
                  yield* Queue.offer(subs, { input, events });
                  return attempt === 1 && options.firstStream !== undefined
                    ? options.firstStream(buffered)
                    : Stream.fromQueue(events);
                }),
              ),
          } as unknown as WsRpcProtocolClient;
          const openingSession: RpcSession.RpcSession = {
            ...session(client),
            initialConfig: options.initialConfig,
          };
          const stateRef = yield* SubscriptionRef.make<SupervisorConnectionState>(
            options.state ?? AVAILABLE_CONNECTION_STATE,
          );
          const readyRef = yield* SubscriptionRef.make(Option.none<RpcSession.RpcSession>());
          const openingRef = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
            Option.some(openingSession),
          );
          const shell = yield* makeEnvironmentShellState().pipe(
            Effect.provideService(
              EnvironmentSupervisor.EnvironmentSupervisor,
              EnvironmentSupervisor.EnvironmentSupervisor.of({
                target: TARGET,
                state: stateRef,
                session: readyRef,
                openingSession: openingRef,
                prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
                  Option.some({ ...PREPARED, descriptor: FAMILY_DESCRIPTOR }),
                ),
                connect: Effect.void,
                disconnect: Effect.void,
                retryNow: Effect.void,
              }),
            ),
            Effect.provideService(
              Persistence.EnvironmentCacheStore,
              cachedStore({ ...RECENT_ORIGIN, ...FAMILY_FLAGS, snapshotAt: NOW - HOUR }),
            ),
            Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, {
              load: () => Effect.succeedNone,
            }),
            Effect.provideService(ConnectionWakeups.ConnectionWakeups, {
              changes: Stream.fromQueue(wakeups),
            }),
          );
          return {
            buffered,
            client,
            openingRef,
            openingSession,
            readyRef,
            setState: (next: SupervisorConnectionState) => SubscriptionRef.set(stateRef, next),
            shell,
            subs,
            wakeups,
          };
        });

        // 3. Stale-attempt synchronized(throughSequence) buffered before same-session replacement is dropped.
        let staleConfigCalls = 0;
        const stale = yield* makeOpeningShell({
          initialConfig: Effect.suspend(() =>
            ++staleConfigCalls === 1 ? Effect.never : Effect.succeed(matchedFamilyConfig as never),
          ),
          firstStream: (buffered) => bufferedSyncStream(12_900, buffered),
        });
        const oldAttempt = yield* Queue.take(stale.subs);
        expect(oldAttempt.input).toMatchObject({ afterSequence: 10_000 });
        yield* Deferred.await(stale.buffered);
        yield* SubscriptionRef.set(stale.readyRef, Option.some(stale.openingSession));
        yield* SubscriptionRef.set(stale.openingRef, Option.none());
        yield* Queue.offer(stale.wakeups, "application-active");
        const newAttempt = yield* Queue.take(stale.subs);
        expect(newAttempt.input).not.toBe(oldAttempt.input);
        expect(newAttempt.input).toMatchObject({ afterSequence: 10_000 });
        yield* Queue.offer(newAttempt.events, { kind: "synchronized", throughSequence: 10_200 });
        const staleResolved = Option.getOrThrow(
          yield* SubscriptionRef.changes(stale.shell).pipe(
            Stream.filter((state) => state.status === "live"),
            Stream.runHead,
          ),
        );
        expect(Option.getOrThrow(staleResolved.snapshot).snapshotSequence).toBe(10_200);

        // 4. Buffered completion after disconnect cannot set shell live or advance cursor.
        const disconnectConfig = yield* Deferred.make<never>();
        const disconnected = yield* makeOpeningShell({
          initialConfig: Deferred.await(disconnectConfig) as never,
          firstStream: (buffered) => bufferedSyncStream(10_900, buffered),
          state: {
            ...AVAILABLE_CONNECTION_STATE,
            desired: true,
            network: "online",
            phase: "connecting",
            stage: "synchronizing",
            attempt: 1,
            generation: 1,
          },
        });
        yield* Queue.take(disconnected.subs);
        yield* Deferred.await(disconnected.buffered);
        yield* SubscriptionRef.set(disconnected.readyRef, Option.some(disconnected.openingSession));
        yield* SubscriptionRef.set(disconnected.openingRef, Option.none());
        const disconnectStates = yield* SubscriptionRef.changes(disconnected.shell).pipe(
          Stream.map((state) => ({
            status: state.status,
            sequence: Option.getOrUndefined(state.snapshot)?.snapshotSequence,
          })),
          Stream.takeUntil((entry) => entry.status === "live" && entry.sequence === 10_300),
          Stream.runCollect,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* SubscriptionRef.set(disconnected.readyRef, Option.none());
        yield* disconnected.setState({
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          network: "online",
          phase: "backoff",
          attempt: 1,
          generation: 1,
        });
        yield* SubscriptionRef.changes(disconnected.shell).pipe(
          Stream.filter((state) => state.status === "cached"),
          Stream.runHead,
        );
        yield* Deferred.succeed(disconnectConfig, matchedFamilyConfig as never);
        yield* TestClock.adjust("1 millis");
        const whileDisconnected = yield* SubscriptionRef.get(disconnected.shell);
        expect(whileDisconnected.status).toBe("cached");
        expect(Option.getOrThrow(whileDisconnected.snapshot).snapshotSequence).toBe(10_000);
        yield* SubscriptionRef.set(
          disconnected.readyRef,
          Option.some({
            ...session(disconnected.client),
            initialConfig: Effect.succeed(matchedFamilyConfig as never),
          }),
        );
        yield* disconnected.setState({
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          network: "online",
          phase: "connected",
          attempt: 2,
          generation: 2,
        });
        const afterReconnect = yield* Queue.take(disconnected.subs);
        expect(afterReconnect.input).toMatchObject({ afterSequence: 10_000 });
        yield* Queue.offer(afterReconnect.events, {
          kind: "synchronized",
          throughSequence: 10_300,
        });
        const observedAfterDisconnect = yield* Fiber.join(disconnectStates);
        expect(observedAfterDisconnect.some((entry) => entry.sequence === 10_900)).toBe(false);
        expect(observedAfterDisconnect.slice(0, -1).some((entry) => entry.status === "live")).toBe(
          false,
        );

        // 5. Timed-out attempt drops late markers, and post-refusal reload keeps its sync watchdog.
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
        const timedOutSessionRef = yield* SubscriptionRef.make(Option.some(activeSession));
        const timedOutShell = yield* makeEnvironmentShellState().pipe(
          Effect.provideService(
            EnvironmentSupervisor.EnvironmentSupervisor,
            EnvironmentSupervisor.EnvironmentSupervisor.of({
              target: TARGET,
              state: yield* SubscriptionRef.make<SupervisorConnectionState>({
                ...AVAILABLE_CONNECTION_STATE,
                desired: true,
                network: "online",
                phase: "connected",
                attempt: 1,
                generation: 1,
              }),
              session: timedOutSessionRef,
              openingSession: yield* SubscriptionRef.make(Option.none<RpcSession.RpcSession>()),
              prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
              connect: Effect.void,
              disconnect: Effect.void,
              retryNow: Effect.void,
            }),
          ),
          Effect.provideService(
            Persistence.EnvironmentCacheStore,
            cachedStore({ ...RECENT_ORIGIN, snapshotAt: NOW - HOUR }),
          ),
          Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, {
            load: () => Effect.succeedNone,
          }),
        );
        const hung = yield* Queue.take(subscriptions);
        expect(hung.input).toMatchObject({ afterSequence: 10_000 });
        yield* TestClock.adjust("30 seconds");
        expect((yield* SubscriptionRef.get(timedOutShell)).status).toBe("cached");
        // Late marker from the timed-out attempt during backoff must be dropped.
        yield* Queue.offer(hung.events, { kind: "synchronized", throughSequence: 10_900 });
        yield* TestClock.adjust("100 millis");
        expect(
          Option.getOrThrow((yield* SubscriptionRef.get(timedOutShell)).snapshot).snapshotSequence,
        ).toBe(10_000);
        expect((yield* SubscriptionRef.get(timedOutShell)).status).toBe("cached");
        yield* TestClock.adjust("150 millis");
        const recovered = yield* Queue.take(subscriptions);
        yield* Queue.offerAll(recovered.events, [
          { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 10_400 } },
          { kind: "synchronized" },
        ]);
        yield* SubscriptionRef.changes(timedOutShell).pipe(
          Stream.filter((state) => state.status === "live"),
          Stream.runHead,
        );
        yield* SubscriptionRef.set(timedOutSessionRef, Option.some(session(client)));
        const refusedForWatchdog = yield* Queue.take(subscriptions);
        expect(refusedForWatchdog.input).toMatchObject({
          afterSequence: 10_400,
          httpSnapshotFallback: true,
        });
        yield* Queue.offer(refusedForWatchdog.events, { kind: "snapshot-required" });
        const hungReplacement = yield* Queue.take(subscriptions);
        expect(hungReplacement.input).not.toHaveProperty("afterSequence");
        yield* TestClock.adjust("30 seconds");
        const replacementTimedOut = yield* SubscriptionRef.get(timedOutShell);
        expect(replacementTimedOut.status).toBe("cached");
        expect(Option.isSome(replacementTimedOut.error)).toBe(true);

        // 6. Wrong-environment opening session cannot advance cached rows.
        const wrongConfig = yield* Deferred.make<never>();
        const wrong = yield* makeOpeningShell({
          initialConfig: Deferred.await(wrongConfig) as never,
          firstStream: (buffered) => bufferedSyncStream(10_900, buffered),
        });
        const wrongSub = yield* Queue.take(wrong.subs);
        expect(wrongSub.input).toMatchObject({ afterSequence: 10_000 });
        yield* Deferred.await(wrong.buffered);
        const wrongStates = yield* SubscriptionRef.changes(wrong.shell).pipe(
          Stream.map((state) => ({
            status: state.status,
            sequence: Option.getOrUndefined(state.snapshot)?.snapshotSequence,
          })),
          Stream.takeUntil((entry) => entry.status === "live" && entry.sequence === 10_300),
          Stream.runCollect,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* Deferred.succeed(wrongConfig, {
          ...FAMILY_CONFIG,
          environment: {
            ...FAMILY_CONFIG.environment,
            environmentId: EnvironmentId.make("environment-other"),
          },
        } as never);
        const validReplacementSession: RpcSession.RpcSession = {
          ...session(wrong.client),
          initialConfig: Effect.succeed(matchedFamilyConfig as never),
        };
        yield* SubscriptionRef.set(wrong.readyRef, Option.some(validReplacementSession));
        yield* SubscriptionRef.set(wrong.openingRef, Option.none());
        const validSub = yield* Queue.take(wrong.subs);
        expect(validSub.input).toMatchObject({ afterSequence: 10_000 });
        yield* Queue.offer(validSub.events, { kind: "synchronized", throughSequence: 10_300 });
        const recordedWrongStates = Array.from(yield* Fiber.join(wrongStates));
        expect(recordedWrongStates.some((entry) => entry.sequence === 10_900)).toBe(false);
        expect(
          Option.getOrThrow((yield* SubscriptionRef.get(wrong.shell)).snapshot).snapshotSequence,
        ).toBe(10_300);
      }),
  );

  it.effect(
    "reloads a full HTTP snapshot after a missing active thread.patched while ignoring stale patches",
    () =>
      Effect.gen(function* () {
        const h = yield* makeColdStart(RECENT_ORIGIN);
        const missingId = ThreadId.make("thread-missing");

        const initial = yield* Queue.take(h.subscriptions);
        expect(initial.input).toMatchObject({
          afterSequence: CACHED_SEQUENCE,
          ...SHELL_WIRE_FLAGS,
        });
        yield* Queue.offer(initial.events, { kind: "synchronized" });
        yield* h.liveAt(CACHED_SEQUENCE);
        expect(yield* Ref.get(h.httpLoads)).toBe(0);

        // Stale patch for an absent thread must not trigger a reload; valid patches still apply.
        yield* Queue.offerAll(initial.events, [
          {
            kind: "thread.patched",
            sequence: CACHED_SEQUENCE,
            location: "active",
            threadId: missingId,
            patch: { title: "Stale ghost" },
          },
          {
            kind: "thread.patched",
            sequence: CACHED_SEQUENCE + 1,
            location: "active",
            threadId: v2ThreadShell.id,
            patch: { title: "Patched title" },
          },
        ]);
        const patchedState = yield* h.liveAt(CACHED_SEQUENCE + 1);
        expect(Option.getOrThrow(patchedState.snapshot).threads[0]?.title).toBe("Patched title");
        expect(yield* Ref.get(h.httpLoads)).toBe(0);
        expect(yield* Queue.size(h.subscriptions)).toBe(0);

        // Live patch for an absent active thread stops cursor advancement and forces a full reload.
        yield* Queue.offerAll(initial.events, [
          {
            kind: "thread.patched",
            sequence: CACHED_SEQUENCE + 2,
            location: "active",
            threadId: missingId,
            patch: { title: "Missing target" },
          },
          { kind: "cursor", sequence: CACHED_SEQUENCE + 3 },
        ]);
        const reloaded = yield* Queue.take(h.subscriptions);
        expect(reloaded.input).toEqual({
          afterSequence: HTTP_SEQUENCE,
          knownProjectIdentities: "identities-1",
          ...SHELL_WIRE_FLAGS,
          requestCompletionMarker: true,
        });
        expect(yield* Ref.get(h.httpLoads)).toBe(1);
        expect(yield* Queue.take(h.loadOptions)).toEqual({
          omitIdleSubagents: false,
          omitOlderSettled: false,
        });
        yield* Queue.offer(reloaded.events, { kind: "synchronized" });
        const recovered = yield* h.liveAt(HTTP_SEQUENCE);
        expect(recovered.generation).toBeGreaterThan(patchedState.generation);
      }),
  );

  it.effect(
    "invalidates a same-chunk missing thread.patched batch before a following synchronized throughSequence advances the cursor",
    () =>
      Effect.gen(function* () {
        const h = yield* makeColdStart(
          { ...RECENT_ORIGIN, ...FAMILY_FLAGS },
          {
            serverResumes: true,
            holdLoads: true,
            cachedSequence: 10_000,
            snapshotSequence: 12_000,
          },
        );
        yield* Queue.take(h.loadOptions);
        yield* h.connect(FAMILY_CONFIG);

        const initial = yield* Queue.take(h.subscriptions);
        expect(initial.input).toMatchObject({
          afterSequence: 10_000,
          httpSnapshotFallback: true,
          ...SHELL_WIRE_FLAGS,
        });
        const missingId = ThreadId.make("thread-missing-in-replay");
        // Same-chunk [validDelta, missingPatch, synchronized(throughSequence)] must reject the
        // whole batch before synchronized can mark live or advance the cursor past 10_000.
        yield* Queue.offerAll(initial.events, [
          {
            kind: "thread.updated",
            sequence: 10_050,
            location: "active",
            thread: { ...v2ThreadShell, title: "Should not commit before missing patch" },
          },
          {
            kind: "thread.patched",
            sequence: 10_100,
            location: "active",
            threadId: missingId,
            patch: { title: "Missing during replay" },
          },
          { kind: "synchronized", throughSequence: 10_900 },
        ]);
        expect(yield* Queue.take(h.loadOptions)).toEqual(FAMILY_FLAGS);

        // Trailing items on the invalidated attempt must also be dropped while reload is pending.
        yield* Queue.offer(initial.events, { kind: "synchronized", throughSequence: 11_500 });
        yield* TestClock.adjust("1 millis");

        const beforeReload = yield* SubscriptionRef.get(h.shellState);
        expect(beforeReload.status).toBe("synchronizing");
        expect(Option.getOrThrow(beforeReload.snapshot).snapshotSequence).toBe(10_000);
        expect(Option.getOrThrow(beforeReload.snapshot).threads[0]?.title).toBe(
          v2ThreadShell.title,
        );

        yield* h.releaseLoads;
        const reloaded = yield* Queue.take(h.subscriptions);
        expect(reloaded.input).toMatchObject({
          afterSequence: 12_000,
          ...SHELL_WIRE_FLAGS,
          requestCompletionMarker: true,
        });
        expect(reloaded.input).not.toHaveProperty("httpSnapshotFallback");
        yield* Queue.offer(reloaded.events, { kind: "synchronized" });
        yield* h.liveAt(12_000);
      }),
  );

  it.effect(
    "applies local archive, unarchive, and delete mutations to mounted and unmounted cached shells",
    () =>
      Effect.gen(function* () {
        const secondaryId = EnvironmentId.make("env-deleted-sandbox");
        const secondaryTarget = new PrimaryConnectionTarget({
          environmentId: secondaryId,
          label: "sbx deleted-box",
          httpBaseUrl: "https://deleted.example.test",
          wsBaseUrl: "wss://deleted.example.test",
        });
        const sideChatId = ThreadId.make("thread-side");
        const secondId = ThreadId.make("thread-second");
        const savedSnapshots: Array<{
          readonly environmentId: EnvironmentId;
          readonly snapshot: OrchestrationV2ShellSnapshot;
          readonly origin: Persistence.ShellCacheOrigin | undefined;
        }> = [];
        const removedThreads: Array<{
          readonly environmentId: EnvironmentId;
          readonly threadId: ThreadId;
        }> = [];

        const initialSnapshot: OrchestrationV2ShellSnapshot = {
          ...v2ShellSnapshot,
          snapshotSequence: 5,
          threads: [
            v2ThreadShell,
            {
              ...v2ThreadShell,
              id: sideChatId,
              lineage: {
                rootThreadId: v2ThreadShell.id,
                parentThreadId: v2ThreadShell.id,
                relationshipToParent: "fork",
                sideChat: true,
              },
            },
            {
              ...v2ThreadShell,
              id: secondId,
              lineage: {
                rootThreadId: secondId,
                parentThreadId: null,
                relationshipToParent: null,
              },
            },
          ],
          archivedThreads: [],
        };
        const storedByEnv = new Map<EnvironmentId, Persistence.CachedShellSnapshot>([
          [
            TARGET.environmentId,
            { ...initialSnapshot, origin: { ...RECENT_ORIGIN, snapshotAt: 1_000 } },
          ],
          [secondaryId, { ...initialSnapshot, origin: { ...RECENT_ORIGIN, snapshotAt: 1_000 } }],
        ]);
        const makeOfflineSupervisor = Effect.fnUntraced(function* (
          target: PrimaryConnectionTarget,
        ) {
          return EnvironmentSupervisor.EnvironmentSupervisor.of({
            target,
            state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
            session: yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
              Option.none(),
            ),
            prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
            connect: Effect.void,
            disconnect: Effect.void,
            retryNow: Effect.void,
          });
        });
        const supervisors = new Map<
          EnvironmentId,
          EnvironmentSupervisor.EnvironmentSupervisor["Service"]
        >([
          [TARGET.environmentId, yield* makeOfflineSupervisor(TARGET)],
          [secondaryId, yield* makeOfflineSupervisor(secondaryTarget)],
        ]);
        const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          entries: yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
            new Map<EnvironmentId, ConnectionCatalogEntry>([
              [TARGET.environmentId, { target: TARGET, profile: Option.none(), enabled: true }],
              [secondaryId, { target: secondaryTarget, profile: Option.none(), enabled: true }],
            ]),
          ),
          networkStatus: yield* SubscriptionRef.make<NetworkStatus>("online"),
          start: Effect.void,
          register: () => Effect.die("unused"),
          relayGeneration: Effect.succeed(0),
          assertKnownAddress: () => Effect.die("unused"),
          reconcilePlatform: () => Effect.die("unused"),
          remove: () => Effect.die("unused"),
          removeRoute: () => Effect.die("unused"),
          reorderRoutes: () => Effect.die("unused"),
          followServerLabel: () => Effect.succeedNone,
          removeRelayEnvironments: () => Effect.die("unused"),
          retryNow: () => Effect.void,
          setEnabled: () => Effect.die("unused"),
          setPinned: () => Effect.die("unused"),
          setCompatibility: () => Effect.die("unused"),
          state: () => Effect.succeed(AVAILABLE_CONNECTION_STATE),
          stateChanges: () => Stream.empty,
          run: (environmentId, effect) =>
            Effect.provideService(
              effect,
              EnvironmentSupervisor.EnvironmentSupervisor,
              supervisors.get(environmentId)!,
            ),
          runStream: (environmentId, stream) =>
            Stream.provideService(
              stream,
              EnvironmentSupervisor.EnvironmentSupervisor,
              supervisors.get(environmentId)!,
            ),
          followStream: (environmentId, stream) =>
            Stream.provideService(
              stream,
              EnvironmentSupervisor.EnvironmentSupervisor,
              supervisors.get(environmentId)!,
            ),
        });
        const cache = Persistence.EnvironmentCacheStore.of({
          loadShell: (environmentId) =>
            Effect.succeed(Option.fromUndefinedOr(storedByEnv.get(environmentId))),
          saveShell: (environmentId, snapshot, origin) =>
            Effect.sync(() => {
              savedSnapshots.push({ environmentId, snapshot, origin });
              storedByEnv.set(environmentId, origin ? { ...snapshot, origin } : snapshot);
            }),
          loadThread: () => Effect.succeedNone,
          saveThread: () => Effect.void,
          removeThread: (environmentId, threadId) =>
            Effect.sync(() => {
              removedThreads.push({ environmentId, threadId });
            }),
          loadServerConfig: () => Effect.succeedNone,
          saveServerConfig: () => Effect.void,
          loadVcsRefs: () => Effect.succeedNone,
          saveVcsRefs: () => Effect.void,
          removeVcsRefs: () => Effect.void,
          clearVcsRefs: () => Effect.void,
          clear: () => Effect.void,
        });
        const runtime = Atom.runtime(
          Layer.mergeAll(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
            Layer.succeed(Persistence.EnvironmentCacheStore, cache),
            Layer.succeed(
              ShellSnapshotLoader.ShellSnapshotLoader,
              ShellSnapshotLoader.ShellSnapshotLoader.of({ load: () => Effect.succeedNone }),
            ),
          ),
        );
        const shellAtoms = createEnvironmentShellAtoms(runtime);
        const registry = yield* Effect.acquireRelease(
          Effect.sync(() => AtomRegistry.make({ defaultIdleTTL: 60_000, timeoutResolution: 1 })),
          (r) => Effect.sync(() => r.dispose()),
        );
        const unmount = registry.mount(shellAtoms.stateAtom(TARGET.environmentId));
        yield* Effect.addFinalizer(() => Effect.sync(unmount));

        // Wait until the mounted shell loads its cached snapshot.
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              if (
                Option.isSome(
                  registry.get(shellAtoms.stateValueAtom(TARGET.environmentId)).snapshot,
                )
              ) {
                resolve();
                return;
              }
              const stop = registry.subscribe(
                shellAtoms.stateValueAtom(TARGET.environmentId),
                (val) => {
                  if (Option.isSome(val.snapshot)) {
                    stop();
                    resolve();
                  }
                },
              );
            }),
        );

        // 1. Mounted archive moves thread to archivedThreads, sets removedAt, and flushes saveShell.
        const archiveRes = yield* Effect.promise(() =>
          runAtomCommand(registry, shellAtoms.archiveLocalThread, {
            environmentId: TARGET.environmentId,
            threadId: secondId,
          }),
        );
        expect(archiveRes._tag).toBe("Success");
        if (archiveRes._tag !== "Success") return;
        expect(archiveRes.value).toEqual({
          remainingThreadCount: 3,
          removedThreadIds: [secondId],
          changed: true,
        });
        const afterArchive = registry.get(shellAtoms.stateValueAtom(TARGET.environmentId));
        expect(Option.getOrThrow(afterArchive.snapshot).threads.map((t) => t.id)).toEqual([
          v2ThreadShell.id,
          sideChatId,
        ]);
        expect(Option.getOrThrow(afterArchive.snapshot).archivedThreads.map((t) => t.id)).toEqual([
          secondId,
        ]);
        expect(afterArchive.removedAt.has(secondId)).toBe(true);
        expect(savedSnapshots.at(-1)?.origin).toBeUndefined();

        // 2. Mounted unarchive restores thread and clears removedAt.
        const unarchiveRes = yield* Effect.promise(() =>
          runAtomCommand(registry, shellAtoms.unarchiveLocalThread, {
            environmentId: TARGET.environmentId,
            threadId: secondId,
          }),
        );
        expect(unarchiveRes._tag).toBe("Success");
        const afterUnarchive = registry.get(shellAtoms.stateValueAtom(TARGET.environmentId));
        expect(Option.getOrThrow(afterUnarchive.snapshot).archivedThreads).toEqual([]);
        expect(afterUnarchive.removedAt.has(secondId)).toBe(false);

        // 3. Mounted cascade delete removes parent + side chat and calls removeThread for each.
        const deleteRes = yield* Effect.promise(() =>
          runAtomCommand(registry, shellAtoms.deleteLocalThread, {
            environmentId: TARGET.environmentId,
            threadId: v2ThreadShell.id,
          }),
        );
        expect(deleteRes._tag).toBe("Success");
        if (deleteRes._tag !== "Success") return;
        expect(deleteRes.value.remainingThreadCount).toBe(1);
        expect(new Set(deleteRes.value.removedThreadIds)).toEqual(
          new Set([v2ThreadShell.id, sideChatId]),
        );
        expect(
          removedThreads
            .filter((entry) => entry.environmentId === TARGET.environmentId)
            .map((e) => e.threadId),
        ).toEqual([v2ThreadShell.id, sideChatId]);

        // 4. Unmounted fallback mutates cached shell directly in EnvironmentCacheStore.
        const unmountedArchive = yield* Effect.promise(() =>
          runAtomCommand(registry, shellAtoms.archiveLocalThread, {
            environmentId: secondaryId,
            threadId: secondId,
          }),
        );
        expect(unmountedArchive._tag).toBe("Success");
        expect(storedByEnv.get(secondaryId)?.archivedThreads.map((t) => t.id)).toEqual([secondId]);

        const unmountedDelete = yield* Effect.promise(() =>
          runAtomCommand(registry, shellAtoms.deleteLocalThread, {
            environmentId: secondaryId,
            threadId: secondId,
          }),
        );
        expect(unmountedDelete._tag).toBe("Success");
        if (unmountedDelete._tag !== "Success") return;
        expect(unmountedDelete.value.remainingThreadCount).toBe(2);
        expect(
          removedThreads.some((e) => e.environmentId === secondaryId && e.threadId === secondId),
        ).toBe(true);
      }),
  );
});
