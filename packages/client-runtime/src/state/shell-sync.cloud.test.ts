import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProvisionedChat } from "@t3tools/contracts/environmentControl";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scheduler from "effect/Scheduler";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import type { HostChat } from "../connection/hostBoxSync.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import * as RpcSession from "../rpc/session.ts";
import {
  EMPTY_SHELL_STATE,
  type EnvironmentShellState,
  makeEnvironmentShellState,
} from "./environmentShells.ts";
import { EnvironmentThreads } from "./environmentThreads.ts";
import { v2Project, v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { followHostChat } from "./shellHostChat.ts";
import * as ShellSnapshotLoader from "./shellSnapshotHttp.ts";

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

const HOST_ID = EnvironmentId.make("host-1");

const CHAT_PROJECT: OrchestrationProjectShell = {
  ...v2Project,
  id: ProjectId.make("project-cloud"),
  title: "t3code",
  workspaceRoot: "/workspace/t3code",
};
const CHAT_THREAD: OrchestrationV2ThreadShell = {
  ...v2ThreadShell,
  id: ThreadId.make("thread-cloud-chat"),
  projectId: CHAT_PROJECT.id,
  title: "Fix the flaky test",
};

const CONNECTED_STATE: SupervisorConnectionState = {
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  phase: "connected",
  generation: 1,
};

const EMPTY_CACHE = {
  loadShell: () => Effect.succeedNone,
  saveShell: () => Effect.void,
  loadThread: () => Effect.succeedNone,
  saveThread: () => Effect.void,
  saveThreadIfNewer: () => Effect.succeed(true),
  removeThread: () => Effect.void,
  loadServerConfig: () => Effect.succeedNone,
  saveServerConfig: () => Effect.void,
  loadVcsRefs: () => Effect.succeedNone,
  saveVcsRefs: () => Effect.void,
  removeVcsRefs: () => Effect.void,
  clearVcsRefs: () => Effect.void,
  clear: () => Effect.void,
} satisfies Persistence.EnvironmentCacheStore["Service"];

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
    socketOpened: Effect.void,
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
}

const NOOP_THREADS = EnvironmentThreads.of({
  changes: () => Stream.never,
  loadEarlier: () => Effect.die("unused"),
  saveLatestPage: () => Effect.void,
  forget: () => Effect.void,
  reconcilePendingWork: () => Effect.void,
});

const registryWith = Effect.fnUntraced(function* (
  hostChats: SubscriptionRef.SubscriptionRef<ReadonlyMap<EnvironmentId, HostChat>>,
) {
  return EnvironmentRegistry.EnvironmentRegistry.of({
    entries: yield* SubscriptionRef.make(new Map()),
    hostChats,
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
});

/** The host lists a newer read of this box's chat. */
const offerChat = (
  hostChats: SubscriptionRef.SubscriptionRef<ReadonlyMap<EnvironmentId, HostChat>>,
  chat: ProvisionedChat,
) =>
  SubscriptionRef.set(hostChats, new Map([[TARGET.environmentId, { managerId: HOST_ID, chat }]]));

describe("cloud box shell synchronization", () => {
  const startFollower = Effect.gen(function* () {
    const hostChats = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, HostChat>>(new Map());
    const state = yield* SubscriptionRef.make<EnvironmentShellState>({
      ...EMPTY_SHELL_STATE,
      status: "synchronizing",
      snapshot: Option.some(LIVE_SHELL_SNAPSHOT),
    });
    const origin = yield* Ref.make<Persistence.ShellCacheOrigin | undefined>(undefined);
    const dispatcher = new Scheduler.MixedScheduler("sync").makeDispatcher();
    yield* followHostChat(state, origin).pipe(
      Effect.provideService(Scheduler.Scheduler, {
        executionMode: "sync",
        shouldYield: () => false,
        makeDispatcher: () => dispatcher,
      }),
      Effect.provideService(
        EnvironmentRegistry.EnvironmentRegistry,
        yield* registryWith(hostChats),
      ),
      Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, {
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.none<RpcSession.RpcSession>()),
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      }),
    );
    dispatcher.flush();
    return { state, hostChats, dispatcher };
  });

  it.effect("does not queue shell updates for an environment without a host chat", () =>
    Effect.gen(function* () {
      const { state, dispatcher } = yield* startFollower;
      for (let generation = 1; generation <= 20; generation++) {
        yield* SubscriptionRef.update(state, (shell) => ({ ...shell, generation }));
      }
      dispatcher.flush();
      expect(yield* PubSub.size(state.pubsub)).toBe(0);
    }),
  );

  it.effect("adopts a pending host chat when synchronization stops and follows newer reads", () =>
    Effect.gen(function* () {
      const { state, hostChats, dispatcher } = yield* startFollower;
      const chat = { sequence: 4, project: CHAT_PROJECT, thread: CHAT_THREAD };
      yield* offerChat(hostChats, chat);
      dispatcher.flush();
      const snapshot = () => Option.getOrThrow(SubscriptionRef.getUnsafe(state).snapshot);
      expect(snapshot()).toBe(LIVE_SHELL_SNAPSHOT);

      yield* SubscriptionRef.update(state, (shell) => ({ ...shell, status: "cached" as const }));
      dispatcher.flush();
      expect(snapshot().threads).toEqual([v2ThreadShell, CHAT_THREAD]);

      const renamed = { ...CHAT_THREAD, title: "Fixed" };
      yield* offerChat(hostChats, { ...chat, sequence: 5, thread: renamed });
      dispatcher.flush();
      expect(snapshot().threads).toEqual([v2ThreadShell, renamed]);
    }),
  );

  it.effect(
    "a box's shell takes its host's newer read of the chat until its own stream is live",
    () =>
      Effect.gen(function* () {
        const hostChats = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, HostChat>>(
          new Map(),
        );
        const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(events),
        } as unknown as WsRpcProtocolClient;
        const supervisorState = yield* SubscriptionRef.make<SupervisorConnectionState>(
          AVAILABLE_CONNECTION_STATE,
        );
        const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
          Option.none(),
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
        const shellState = yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(EnvironmentThreads, NOOP_THREADS),
          Effect.provideService(
            EnvironmentRegistry.EnvironmentRegistry,
            yield* registryWith(hostChats),
          ),
          Effect.provideService(
            Persistence.EnvironmentCacheStore,
            Persistence.EnvironmentCacheStore.of({
              ...EMPTY_CACHE,
              loadShell: () => Effect.succeedSome(LIVE_SHELL_SNAPSHOT),
            }),
          ),
          Effect.provideService(
            ShellSnapshotLoader.ShellSnapshotLoader,
            ShellSnapshotLoader.ShellSnapshotLoader.of({ load: () => Effect.succeedNone }),
          ),
        );
        const snapshotAt = (sequence: number) =>
          SubscriptionRef.changes(shellState).pipe(
            Stream.filter((state) =>
              Option.exists(state.snapshot, (snapshot) => snapshot.snapshotSequence === sequence),
            ),
            Stream.runHead,
            Effect.map((state) => Option.getOrThrow(state)),
          );

        yield* offerChat(hostChats, { sequence: 4, project: CHAT_PROJECT, thread: CHAT_THREAD });
        const adopted = yield* snapshotAt(4);
        expect([adopted.status, Option.getOrThrow(adopted.snapshot)]).toEqual([
          "cached",
          {
            ...LIVE_SHELL_SNAPSHOT,
            snapshotSequence: 4,
            projects: [v2Project, CHAT_PROJECT],
            threads: [v2ThreadShell, CHAT_THREAD],
          },
        ]);

        yield* SubscriptionRef.set(activeSession, Option.some(session(client)));
        yield* SubscriptionRef.set(supervisorState, CONNECTED_STATE);
        yield* Queue.offerAll(events, [
          { kind: "snapshot", snapshot: { ...LIVE_SHELL_SNAPSHOT, snapshotSequence: 10 } },
          { kind: "synchronized" },
        ]);
        yield* SubscriptionRef.changes(shellState).pipe(
          Stream.filter((state) => state.status === "live"),
          Stream.runHead,
        );
        yield* offerChat(hostChats, { sequence: 12, project: CHAT_PROJECT, thread: CHAT_THREAD });
        for (let index = 0; index < 10; index += 1) yield* Effect.yieldNow;
        const live = yield* SubscriptionRef.get(shellState);
        expect([live.status, Option.getOrThrow(live.snapshot).snapshotSequence]).toEqual([
          "live",
          10,
        ]);
      }),
  );

  it.effect(
    "a host chat taken after a failed subscription makes the retry reload instead of resuming past it",
    () =>
      Effect.gen(function* () {
        const hostChats = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, HostChat>>(
          new Map(),
        );
        const failNow = yield* Deferred.make<void>();
        const resubscribed = yield* Deferred.make<void>();
        const afterSequences = yield* Ref.make<ReadonlyArray<number | undefined>>([]);
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: {
            readonly afterSequence?: number;
          }) =>
            Stream.unwrap(
              Ref.modify(
                afterSequences,
                (seen) => [seen.length, [...seen, input.afterSequence]] as const,
              ).pipe(
                Effect.flatMap((call): Effect.Effect<Stream.Stream<never, Error>> =>
                  call === 0
                    ? Effect.succeed(
                        Stream.fromEffect(Deferred.await(failNow)).pipe(
                          Stream.flatMap(() =>
                            Stream.fail(new Error("The shell projection failed.")),
                          ),
                        ),
                      )
                    : Deferred.succeed(resubscribed, undefined).pipe(Effect.as(Stream.never)),
                ),
              ),
            ),
        } as unknown as WsRpcProtocolClient;
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make<SupervisorConnectionState>(CONNECTED_STATE),
          session: yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
            Option.some(session(client)),
          ),
          prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
        const loads = yield* Ref.make(0);
        const shellState = yield* makeEnvironmentShellState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(EnvironmentThreads, NOOP_THREADS),
          Effect.provideService(
            EnvironmentRegistry.EnvironmentRegistry,
            yield* registryWith(hostChats),
          ),
          Effect.provideService(
            Persistence.EnvironmentCacheStore,
            Persistence.EnvironmentCacheStore.of(EMPTY_CACHE),
          ),
          Effect.provideService(
            ShellSnapshotLoader.ShellSnapshotLoader,
            ShellSnapshotLoader.ShellSnapshotLoader.of({
              load: () =>
                Ref.updateAndGet(loads, (count) => count + 1).pipe(
                  Effect.map((count) =>
                    Option.some({ ...LIVE_SHELL_SNAPSHOT, snapshotSequence: count * 10 }),
                  ),
                ),
            }),
          ),
        );
        const settle = (predicate: (state: EnvironmentShellState) => boolean) =>
          SubscriptionRef.changes(shellState).pipe(Stream.filter(predicate), Stream.runHead);

        yield* settle((state) =>
          Option.exists(state.snapshot, (shell) => shell.snapshotSequence === 10),
        );
        yield* Deferred.succeed(failNow, undefined);
        yield* settle((state) => state.status === "cached" && Option.isSome(state.error));
        yield* offerChat(hostChats, { sequence: 50, project: CHAT_PROJECT, thread: CHAT_THREAD });
        yield* settle((state) =>
          Option.exists(state.snapshot, (shell) => shell.snapshotSequence === 50),
        );
        // The retry runs 250 ms after the failure, on the same session.
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(resubscribed);

        expect(yield* Ref.get(afterSequences)).toEqual([10, 20]);
      }),
  );
});

describe("deferred shell pull request links", () => {
  it.effect("fills deferred cached pull request links but not rows the socket sent", () =>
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
      // Unlinked on the server after the cache was saved; its replayed row equals the cached one.
      const unlinkedRow = { ...v2ThreadShell, id: ThreadId.make("thread-unlinked") };
      const cachedSnapshot: OrchestrationV2ShellSnapshot = {
        ...v2ShellSnapshot,
        snapshotSequence: 5,
        threads: [v2ThreadShell, { ...v2ThreadShell, id: otherThreadId }, unlinkedRow],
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
        ...EMPTY_CACHE,
        loadShell: () =>
          Effect.succeedSome({
            ...cachedSnapshot,
            loadPullRequests: Deferred.await(linksReady).pipe(
              Effect.as(
                new Map([
                  [v2ThreadShell.id, [link(1)]],
                  [otherThreadId, [link(2)]],
                  [unlinkedRow.id, [link(3)]],
                ]),
              ),
            ),
          }),
      });
      const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
        load: () => Effect.succeedNone,
      });
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(EnvironmentThreads, NOOP_THREADS),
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
      yield* Queue.offer(events, {
        kind: "thread.updated",
        sequence: 7,
        location: "active",
        thread: { ...unlinkedRow },
      });
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((state) => Option.getOrThrow(state.snapshot).snapshotSequence === 7),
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
      expect(filled[2]?.pullRequests).toBeUndefined();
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
      const cache = Persistence.EnvironmentCacheStore.of(EMPTY_CACHE);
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
        Effect.provideService(EnvironmentThreads, NOOP_THREADS),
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
