import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  RunId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadFamily,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  makeThreadRequestOutboxStore,
  ThreadRequestOutboxStore,
} from "../platform/threadRequestOutboxStore.ts";
import {
  makeThreadTriageOutboxStore,
  ThreadTriageOutboxStore,
} from "../platform/threadTriageOutboxStore.ts";
import { isBranchPullRequestLinkedElsewhere } from "../threadPullRequests.ts";
import type { EnvironmentShellState, EnvironmentShellStatus } from "./shell.ts";
import {
  applyShellStreamEvent,
  getShellArrayReplacementIndex,
  type ShellStreamEvent,
} from "./shellReducer.ts";
import { v2Projection } from "./orchestrationV2TestFixtures.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE, type EnvironmentThreadState } from "./threadState.ts";
import { createThreadEnvironmentAtoms } from "./threadCommands.ts";
import * as ThreadCommandQueue from "./threadCommandQueue.ts";
import * as EnvironmentShells from "./environmentShells.ts";
import * as EnvironmentThreads from "./environmentThreads.ts";
import type * as ThreadHistoryController from "./threadHistoryController.ts";

const ENVIRONMENT_ID = EnvironmentId.make("remote");
const THREAD_ID = ThreadId.make("thread");
const NOW = DateTime.makeUnsafe("2026-09-12T10:00:00.000Z");
const FUTURE = DateTime.makeUnsafe("2099-01-01T00:00:00.000Z");
const SNAPSHOT: OrchestrationV2ShellSnapshot = {
  snapshotSequence: 1,
  schemaVersion: 2,
  archivedThreads: [],
  projects: [],
  threads: [
    {
      id: THREAD_ID,
      projectId: ProjectId.make("project"),
      title: "Remote thread",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: ProviderInstanceId.make("codex"),
      lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      activeProviderThreadId: null,
      latestRunId: null,
      activeRunId: null,
      status: "idle",
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      itemCount: 0,
      visibleItemCount: 0,
      deletedAt: null,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      pullRequests: [],
      latestUserMessageAt: null,
      hasActionableProposedPlan: false,
    },
  ],
};

let randomCalls = 0;

const makeHarness = Effect.fn("TestThreadCommands.makeHarness")(function* (options?: {
  readonly threadChanges?: Stream.Stream<EnvironmentThreadState>;
  readonly loadEarlier?: () => Effect.Effect<ThreadHistoryController.ThreadHistoryLoadEarlierResult>;
  readonly reconcilePendingWork?: (threadId: ThreadId) => Effect.Effect<void>;
  readonly connected?: boolean;
  /** Shared between harnesses to stand in for a restart. */
  readonly storage?: { value: string | null };
  readonly requestStorage?: { value: string | null };
  /** Another tab's writes to `storage`. */
  readonly changes?: Stream.Stream<void>;
  readonly family?: (input: {
    threadId: ThreadId;
  }) => Effect.Effect<OrchestrationV2ThreadFamily, Error>;
}) {
  const requests = yield* Queue.unbounded<{
    command: OrchestrationV2Command;
    reply: Deferred.Deferred<{ sequence: number }, Error>;
  }>();
  const cancelled: OrchestrationV2Command[] = [];
  const reconciled = yield* Queue.unbounded<ThreadId>();
  const liveSession = Option.some({
    client: {
      [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
        Effect.gen(function* () {
          const reply = yield* Deferred.make<{ sequence: number }, Error>();
          yield* Queue.offer(requests, { command, reply });
          return yield* Deferred.await(reply).pipe(
            Effect.onInterrupt(() => Effect.sync(() => cancelled.push(command))),
          );
        }),
      [ORCHESTRATION_V2_WS_METHODS.getThreadFamily]: (input: { threadId: ThreadId }) =>
        options?.family?.(input) ?? Effect.die("unused"),
    },
  } as unknown as RpcSession);
  const session = yield* SubscriptionRef.make(
    options?.connected === false ? Option.none<RpcSession>() : liveSession,
  );
  const connectionFollowed = yield* Deferred.make<void>();
  const connection = yield* SubscriptionRef.make<SupervisorConnectionState>({
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    phase: "connected",
  });
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: new BearerConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: "Test",
      connectionId: "test",
    }),
    state: connection,
    session,
  } as EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const storage = options?.storage ?? { value: null };
  const store = makeThreadTriageOutboxStore(
    (next) =>
      Effect.sync(() => {
        storage.value = next(storage.value) ?? storage.value;
      }),
    options?.changes,
  );
  const requestStorage = options?.requestStorage ?? { value: null };
  const requestStore = makeThreadRequestOutboxStore(
    (next) =>
      Effect.sync(() => {
        requestStorage.value = next(requestStorage.value) ?? requestStorage.value;
      }),
    options?.changes,
  );
  const snapshotAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<OrchestrationV2ShellSnapshot | null>(SNAPSHOT),
  );
  const statusAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<EnvironmentShellStatus>(options?.connected === false ? "cached" : "live"),
  );
  const history = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<EnvironmentShellState["commandHistory"]>(undefined),
  );
  const registered = yield* SubscriptionRef.make<
    ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
  >(new Map([[ENVIRONMENT_ID, {} as ConnectionCatalogEntry]]));
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  // The environment's shell as the tests set it through the atoms above.
  const shellChanges = (environmentId: EnvironmentId) =>
    AtomRegistry.toStream(
      registry,
      Atom.make((get) => ({
        ...EnvironmentShells.EMPTY_SHELL_STATE,
        snapshot: Option.fromNullishOr(get(snapshotAtom(environmentId))),
        status: get(statusAtom(environmentId)),
        ...Option.match(Option.fromUndefinedOr(get(history(environmentId))), {
          onNone: () => ({}),
          onSome: (commandHistory) => ({ commandHistory }),
        }),
      })),
    );
  const shells = EnvironmentShells.EnvironmentShells.of({
    changes: shellChanges,
  });
  const runtime = Atom.runtime(
    ThreadCommandQueue.layer.pipe(
      Layer.provide(Layer.succeed(EnvironmentShells.EnvironmentShells, shells)),
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
            entries: registered,
            run: (_environmentId, effect) =>
              Effect.provideService(
                effect,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              ),
            followStream: (_environmentId, stream) =>
              Stream.provideService(
                stream,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              ).pipe(Stream.onStart(Deferred.succeed(connectionFollowed, undefined))),
          } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
          Layer.succeed(
            SecureRandom.SecureRandom,
            // Distinct per call, so a resend under a fresh command id would show.
            SecureRandom.make((size) => new Uint8Array(size).fill(++randomCalls % 256)),
          ),
          Layer.succeed(ThreadTriageOutboxStore, store),
          Layer.succeed(ThreadRequestOutboxStore, requestStore),
          Layer.succeed(
            EnvironmentThreads.EnvironmentThreads,
            EnvironmentThreads.EnvironmentThreads.of({
              changes: () => options?.threadChanges ?? Stream.empty,
              loadEarlier: () => options?.loadEarlier?.() ?? Effect.die("unused"),
              saveLatestPage: () => Effect.void,
              forget: () => Effect.void,
              reconcilePendingWork: ({ threadId }) =>
                options?.reconcilePendingWork?.(threadId) ?? Queue.offer(reconciled, threadId),
            }),
          ),
        ),
      ),
    ),
  );
  const commands = createThreadEnvironmentAtoms(runtime, snapshotAtom, history);
  const visibleAtom = commands.snapshotAtom(ENVIRONMENT_ID);
  registry.mount(visibleAtom);
  const pendingSyncAtom = commands.pendingSyncAtom(ENVIRONMENT_ID);
  registry.mount(pendingSyncAtom);
  const queuedRequestsAtom = commands.queuedRequestsAtom;
  registry.mount(queuedRequestsAtom);
  const sentRequestSequencesAtom = commands.sentRequestSequencesAtom;
  registry.mount(sentRequestSequencesAtom);
  const reconnect = (status: EnvironmentShellStatus = "live") =>
    SubscriptionRef.set(session, liveSession).pipe(
      Effect.andThen(Effect.sync(() => registry.set(statusAtom(ENVIRONMENT_ID), status))),
    );
  return {
    registry,
    commands,
    snapshotAtom,
    statusAtom,
    history,
    visibleAtom,
    pendingSyncAtom,
    queuedRequestsAtom,
    sentRequestSequencesAtom,
    reconnect,
    store,
    requestStore,
    registered,
    requests,
    cancelled,
    reconciled,
    connection,
    connectionFollowed,
  };
});

it.effect.each(["queue", "auto"] as const)(
  "%s releases the next send when the host shows both the queued run and its message",
  (dispatchMode) =>
    Effect.gen(function* () {
      const threadId = v2Projection.thread.id;
      const messageId = MessageId.make("first");
      const queued = {
        id: RunId.make("queued"),
        threadId,
        ordinal: 2,
        providerInstanceId: v2Projection.thread.providerInstanceId,
        modelSelection: v2Projection.thread.modelSelection,
        providerThreadId: null,
        userMessageId: messageId,
        rootNodeId: null,
        activeAttemptId: null,
        status: "queued" as const,
        requestedAt: NOW,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };
      const message = {
        id: messageId,
        threadId,
        runId: queued.id,
        nodeId: null,
        createdBy: "user" as const,
        creationSource: "web" as const,
        role: "user" as const,
        text: "Check the tests",
        attachments: [],
        streaming: false,
        createdAt: NOW,
        updatedAt: NOW,
      };
      const update = (
        sequence: number,
        status: "live" | "cached",
        userMessageId: MessageId,
        runStatus: "queued" | "running" = "queued",
        messages = [message],
      ): EnvironmentThreadState => ({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        sequence,
        status,
        data: Option.some({
          ...v2Projection,
          runs: [{ ...queued, userMessageId, status: runStatus }],
          messages,
        }),
      });
      const ready = yield* Deferred.make<void>();
      const threadChanges = Stream.make(
        update(0, "live", messageId, "running", dispatchMode === "queue" ? [] : [message]),
        update(1, "cached", messageId),
        update(2, "live", MessageId.make("unrelated")),
        update(3, "live", messageId, "queued", []),
        update(4, "live", messageId, dispatchMode === "queue" ? "running" : "queued"),
      ).pipe(Stream.onStart(Deferred.await(ready)));
      const h = yield* makeHarness({ threadChanges });
      const send = (messageId: MessageId) =>
        h.commands.startTurn.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: {
            threadId,
            message: { messageId, role: "user", text: "Check the tests", attachments: [] },
            runtimeMode: "full-access",
            interactionMode: "default",
            dispatchMode,
          },
        });
      const first = yield* Effect.forkChild(send(messageId));
      const pending = yield* Queue.take(h.requests);
      const second = yield* Effect.forkChild(send(MessageId.make("second")));
      yield* Deferred.succeed(ready, undefined);
      expect(yield* Fiber.join(first)).toEqual({ sequence: 4 });
      const next = yield* Queue.take(h.requests);
      expect(next.command).toMatchObject({ type: "message.dispatch", messageId: "second" });
      yield* Deferred.succeed(next.reply, { sequence: 5 });
      expect(yield* Fiber.join(second)).toEqual({ sequence: 5 });
      // The host may still have work to do after the commit that the thread showed.
      expect(h.cancelled).toEqual([]);
      yield* Deferred.succeed(pending.reply, { sequence: 4 });
    }),
);

describe("history loading", () => {
  it.effect("sends a message on the thread while earlier history is loading", () =>
    Effect.gen(function* () {
      const historyStarted = yield* Deferred.make<void>();
      const historyReply =
        yield* Deferred.make<ThreadHistoryController.ThreadHistoryLoadEarlierResult>();
      const h = yield* makeHarness({
        loadEarlier: () =>
          Deferred.succeed(historyStarted, undefined).pipe(
            Effect.andThen(Deferred.await(historyReply)),
          ),
      });
      yield* Effect.addFinalizer(() => Deferred.succeed(historyReply, { _tag: "loaded" }));
      const history = yield* Effect.forkChild(
        Effect.exit(
          h.commands.loadEarlierHistory.run(h.registry, {
            environmentId: ENVIRONMENT_ID,
            input: { threadId: THREAD_ID },
          }),
        ),
        { startImmediately: true },
      );
      yield* Deferred.await(historyStarted);
      const send = yield* Effect.forkChild(
        Effect.exit(
          h.commands.startTurn.run(h.registry, {
            environmentId: ENVIRONMENT_ID,
            input: {
              threadId: THREAD_ID,
              message: {
                messageId: MessageId.make("message"),
                role: "user",
                text: "Send while history loads",
                attachments: [],
              },
              runtimeMode: "full-access",
              interactionMode: "default",
              dispatchMode: "start",
            },
          }),
        ),
        { startImmediately: true },
      );
      // Dispatched after Send on another thread, so it arrives first only if Send is queued.
      const controlThreadId = ThreadId.make("control-thread");
      const control = yield* Effect.forkChild(
        Effect.exit(
          h.commands.interruptTurn.run(h.registry, {
            environmentId: ENVIRONMENT_ID,
            input: { threadId: controlThreadId, runId: RunId.make("control-run") },
          }),
        ),
        { startImmediately: true },
      );
      const first = yield* Queue.take(h.requests);
      yield* Deferred.succeed(first.reply, { sequence: 1 });
      yield* Deferred.succeed(historyReply, { _tag: "loaded" });
      const second = yield* Queue.take(h.requests);
      yield* Deferred.succeed(second.reply, { sequence: 2 });
      const results = yield* Fiber.joinAll([history, send, control]);

      expect(first.command).toMatchObject({ type: "message.dispatch", threadId: THREAD_ID });
      expect(second.command).toMatchObject({ type: "run.interrupt", threadId: controlThreadId });
      expect(results.map((value) => value._tag)).toEqual(["Success", "Success", "Success"]);
    }),
  );
});

describe("interrupt turn", () => {
  // A stale cached item has nothing left to interrupt, so the server can reject Stop.
  it.effect("reconciles pending work when the server rejects the interrupt", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const result = yield* Effect.forkChild(
        Effect.exit(
          h.commands.interruptTurn.run(h.registry, {
            environmentId: ENVIRONMENT_ID,
            input: { threadId: THREAD_ID, runId: RunId.make("finished-run") },
          }),
        ),
        { startImmediately: true },
      );
      const request = yield* Queue.take(h.requests);
      expect(request.command.type).toBe("run.interrupt");
      yield* Deferred.fail(request.reply, new Error("Run is not interruptible"));
      expect((yield* Fiber.join(result))._tag).toBe("Failure");
      expect(yield* Queue.take(h.reconciled)).toBe(THREAD_ID);
    }),
  );

  // Mirrors the thread state's handler: the lookup runs in the thread's scope and is joined.
  const stopWithBlockedLookup = Effect.fn("stopWithBlockedLookup")(function* () {
    const threadScope = yield* Scope.make();
    const asked = yield* Deferred.make<void>();
    const h = yield* makeHarness({
      reconcilePendingWork: () =>
        Deferred.succeed(asked, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.forkIn(threadScope),
          Effect.flatMap(Fiber.join),
        ),
    });
    const result = yield* Effect.forkChild(
      Effect.exit(
        h.commands.interruptTurn.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: { threadId: THREAD_ID, runId: RunId.make("running-run") },
        }),
      ),
      { startImmediately: true },
    );
    const request = yield* Queue.take(h.requests);
    yield* Deferred.succeed(request.reply, { sequence: 1 });
    yield* Deferred.await(asked);
    return { threadScope, result };
  });

  it.effect("resolves Stop without waiting for the pending work lookup", () =>
    Effect.gen(function* () {
      const { threadScope, result } = yield* stopWithBlockedLookup();
      expect((yield* Fiber.join(result))._tag).toBe("Success");
      yield* Scope.close(threadScope, Exit.void);
    }),
  );
});

describe("remote thread lifecycle commands", () => {
  const actions = [
    ["settle", {}, { settledOverride: "settled", pinnedAt: null, snoozedUntil: null }],
    ["unsettle", { reason: "user" }, { settledOverride: "active", settledAt: null }],
    ["snooze", { snoozedUntil: "2099-01-01T00:00:00.000Z" }, { snoozedUntil: FUTURE }],
    ["unsnooze", { reason: "user" }, { snoozedUntil: null, snoozedAt: null }],
    ["pin", { orderKey: "a" }, { pinnedAt: expect.any(Object), pinOrderKey: "a" }],
    ["unpin", {}, { pinnedAt: null, pinOrderKey: null }],
    ["setAutoSettle", { enabled: false }, { autoSettleDisabledAt: expect.any(Object) }],
    ["reorderPin", { orderKey: "b" }, { pinOrderKey: "b" }],
    ["reorderActive", { orderKey: "b" }, { activeOrderKey: "b" }],
    // Hidden, not deleted: `deletedAt` closes the open thread, and the server can still refuse.
    ["delete", {}, { archivedAt: expect.any(Object), deletedAt: null }],
  ] as const;

  it.effect.each(actions)(
    "shows %s before a delayed remote reply and rolls back a rejection",
    ([action, input, expected]) =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const source = h.snapshotAtom(ENVIRONMENT_ID);
        const initial = {
          ...SNAPSHOT,
          threads: [
            {
              ...SNAPSHOT.threads[0]!,
              ...(action === "unsettle" || action === "pin"
                ? { settledOverride: "settled" as const, settledAt: NOW }
                : {}),
              ...(action === "unsnooze" || action === "settle" || action === "pin"
                ? { snoozedUntil: FUTURE, snoozedAt: NOW }
                : {}),
              ...(action === "unpin" || action === "settle"
                ? { pinnedAt: NOW, pinOrderKey: "a" }
                : {}),
              // A captain settles while it works.
              ...(action === "settle"
                ? {
                    captain: { promotedAt: "2026-09-12T12:00:00.000Z" },
                    status: "running" as const,
                  }
                : {}),
            },
          ],
        };
        h.registry.set(source, initial);
        const result = yield* Effect.forkChild(
          Effect.exit(
            h.commands[action].run(h.registry, {
              environmentId: ENVIRONMENT_ID,
              input: {
                threadId: THREAD_ID,
                commandId: CommandId.make(action),
                reason: "user",
                enabled: false,
                orderKey: "a",
                snoozedUntil: "2099-01-01T00:00:00.000Z",
                ...input,
              },
            }),
          ),
          { startImmediately: true },
        );
        expect(h.registry.get(h.visibleAtom)?.threads[0]).toMatchObject(expected);
        const request = yield* Queue.take(h.requests);
        expect(h.registry.get(source)).toBe(initial);
        yield* Deferred.fail(request.reply, new Error("Remote rejected the action"));
        expect((yield* Fiber.join(result))._tag).toBe("Failure");
        expect(h.registry.get(h.visibleAtom)).toBe(initial);
      }),
  );

  // The socket can close before the reply. Callers stay silent about an interrupt, so an action whose
  // row would come back without a word fails with a reason.
  it.effect.each([
    ["archive", "EnvironmentRpcUnavailableError"],
    ["pin", undefined],
  ] as const)("rolls back %s when the connection drops, with the error %s", ([action, error]) =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const result = yield* Effect.forkChild(
        Effect.exit(
          h.commands[action].run(h.registry, {
            environmentId: ENVIRONMENT_ID,
            input: { threadId: THREAD_ID, orderKey: "a" },
          }),
        ),
        { startImmediately: true },
      );
      expect(h.registry.get(h.visibleAtom)).not.toBe(SNAPSHOT);
      yield* Deferred.interrupt((yield* Queue.take(h.requests)).reply);
      const exit = yield* Fiber.join(result);
      expect(
        Exit.isFailure(exit) && Option.getOrUndefined(Cause.findErrorOption(exit.cause))?._tag,
      ).toBe(error);
      expect(h.registry.get(h.visibleAtom)).toBe(SNAPSHOT);
    }),
  );

  it.effect("shows restored placement after resume", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const source = h.snapshotAtom(ENVIRONMENT_ID);
        h.registry.set(source, { ...SNAPSHOT, snapshotSequence: 10 });
        const settle = yield* Effect.forkChild(
          h.commands.settle.run(h.registry, {
            environmentId: ENVIRONMENT_ID,
            input: { threadId: THREAD_ID },
          }),
          { startImmediately: true },
        );
        const request = yield* Queue.take(h.requests);
        expect(h.registry.get(h.visibleAtom)?.threads[0]?.settledOverride).toBe("settled");

        yield* Deferred.succeed(request.reply, { sequence: 11 });
        yield* Fiber.join(settle);

        h.registry.set(h.statusAtom(ENVIRONMENT_ID), "synchronizing");
        h.registry.set(h.history(ENVIRONMENT_ID), { synchronizedSession: {} as RpcSession });
        h.registry.set(h.statusAtom(ENVIRONMENT_ID), "live");

        // The queue drops the rewound update once it reads the shell change.
        yield* waitFor(
          h.registry,
          h.visibleAtom,
          (visible) => visible?.threads[0]?.settledOverride === null,
        );
      }),
    ),
  );

  it.effect("keeps the preview after acknowledgement until the matching shell update arrives", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const result = yield* Effect.forkChild(
        Effect.exit(
          h.commands.settle.run(h.registry, {
            environmentId: ENVIRONMENT_ID,
            input: { threadId: THREAD_ID },
          }),
        ),
        { startImmediately: true },
      );
      const request = yield* Queue.take(h.requests);
      yield* Deferred.succeed(request.reply, { sequence: 3 });
      expect((yield* Fiber.join(result))._tag).toBe("Success");
      const changed = {
        ...SNAPSHOT,
        snapshotSequence: 2,
        threads: [{ ...SNAPSHOT.threads[0]!, title: "Renamed remotely" }],
      };
      h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), changed);
      expect(h.registry.get(h.visibleAtom)?.threads[0]).toMatchObject({
        title: "Renamed remotely",
        settledOverride: "settled",
      });
      const confirmed = {
        ...changed,
        snapshotSequence: 3,
        threads: [
          {
            ...changed.threads[0]!,
            settledOverride: "settled" as const,
            settledAt: DateTime.makeUnsafe("2026-09-12T12:00:00.000Z"),
          },
        ],
      };
      h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), confirmed);
      expect(h.registry.get(h.visibleAtom)).toBe(confirmed);
      h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), { ...SNAPSHOT, snapshotSequence: 4 });
      expect(h.registry.get(h.visibleAtom)?.threads[0]?.settledOverride).toBeNull();
    }),
  );
});

const waitFor = <A>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<A>,
  done: (value: A) => boolean,
) =>
  Effect.callback<void>((resume) => {
    if (done(registry.get(atom))) return resume(Effect.void);
    const unsubscribe = registry.subscribe(atom, (value) => {
      if (!done(value)) return;
      unsubscribe();
      resume(Effect.void);
    });
    return Effect.sync(unsubscribe);
  });

// regression: #24532 settle and snooze while the thread's machine is offline
describe("settle and snooze while the environment is offline", () => {
  type Harness = Effect.Success<ReturnType<typeof makeHarness>>;
  const target = { environmentId: ENVIRONMENT_ID, input: { threadId: THREAD_ID } };
  const snooze = {
    environmentId: ENVIRONMENT_ID,
    input: { threadId: THREAD_ID, snoozedUntil: "2099-01-01T00:00:00.000Z" },
  };
  const undo = {
    environmentId: ENVIRONMENT_ID,
    input: { threadId: THREAD_ID, reason: "user" as const },
  };
  const queued = (h: Harness) => h.store.update((stored) => stored);
  const nothingPending = (h: Harness) =>
    waitFor(h.registry, h.pendingSyncAtom, (threads) => threads.size === 0);
  /** Commands on one thread go out in order, so this one arrives first only if no other was sent. */
  const expectNothingSent = Effect.fn("expectNothingSent")(function* (h: Harness) {
    const pin = yield* Effect.forkChild(
      h.commands.pin.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId: THREAD_ID, orderKey: "a" },
      }),
      { startImmediately: true },
    );
    const request = yield* Queue.take(h.requests);
    expect(request.command.type).toBe("thread.pin");
    yield* Deferred.succeed(request.reply, { sequence: 9 });
    yield* Fiber.join(pin);
  });

  it.effect.each([
    ["settle", { settledOverride: "settled" }],
    ["snooze", { snoozedUntil: FUTURE }],
  ] as const)("shows a %s at once and sends it once the shell is live", ([action, shown]) =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ connected: false });
      const run =
        action === "settle"
          ? h.commands.settle.run(h.registry, target)
          : h.commands.snooze.run(h.registry, snooze);
      expect(Exit.isSuccess(yield* Effect.exit(run))).toBe(true);
      expect(h.registry.get(h.visibleAtom)?.threads[0]).toMatchObject(shown);
      expect([...h.registry.get(h.pendingSyncAtom)]).toEqual([THREAD_ID]);
      const entries = yield* queued(h);
      expect(entries).toHaveLength(1);

      yield* h.reconnect();
      const request = yield* Queue.take(h.requests);
      expect(request.command).toMatchObject({
        type: `thread.${action}`,
        threadId: THREAD_ID,
        commandId: entries[0]!.commandId,
      });
      yield* Deferred.succeed(request.reply, { sequence: 2 });
      yield* nothingPending(h);
      expect(yield* queued(h)).toEqual([]);
      yield* expectNothingSent(h);
    }),
  );

  it.effect.each([
    ["new work arrived", {}, { latestRunId: RunId.make("run-2"), itemCount: 3 }],
  ] as const)("drops a queued settle when %s on the server meanwhile", ([, before, after]) =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ connected: false });
      h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), {
        ...SNAPSHOT,
        threads: [{ ...SNAPSHOT.threads[0]!, ...before }],
      });
      yield* Effect.exit(h.commands.settle.run(h.registry, target));
      expect(yield* queued(h)).toHaveLength(1);
      yield* h.reconnect("synchronizing");
      const changed = {
        ...SNAPSHOT,
        snapshotSequence: 5,
        threads: [{ ...SNAPSHOT.threads[0]!, ...after }],
      };
      h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), changed);
      h.registry.set(h.statusAtom(ENVIRONMENT_ID), "live");
      yield* nothingPending(h);
      expect(yield* queued(h)).toEqual([]);
      expect(h.registry.get(h.visibleAtom)).toBe(changed);
      yield* expectNothingSent(h);
    }),
  );

  it.effect("un-settling a queued settle cancels it without contacting the server", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ connected: false });
      yield* Effect.exit(h.commands.settle.run(h.registry, target));
      // The undo plan stops here: the server never cleared the placement or snooze.
      expect(yield* h.commands.unsettle.run(h.registry, undo)).toMatchObject({
        cancelledOnDevice: true,
      });
      expect(h.registry.get(h.pendingSyncAtom).size).toBe(0);
      expect(yield* queued(h)).toEqual([]);
      expect(h.registry.get(h.visibleAtom)).toBe(SNAPSHOT);
      yield* h.reconnect();
      yield* expectNothingSent(h);
    }),
  );

  it.effect("sends a settle queued before a restart", () =>
    Effect.gen(function* () {
      const storage = { value: null as string | null };
      const before = yield* makeHarness({ connected: false, storage });
      yield* Effect.exit(before.commands.settle.run(before.registry, target));
      const [entry] = yield* queued(before);

      const h = yield* makeHarness({ connected: false, storage });
      yield* waitFor(h.registry, h.pendingSyncAtom, (threads) => threads.has(THREAD_ID));
      expect(h.registry.get(h.visibleAtom)?.threads[0]?.settledOverride).toBe("settled");
      yield* h.reconnect();
      const request = yield* Queue.take(h.requests);
      expect(request.command).toMatchObject({
        type: "thread.settle",
        commandId: entry!.commandId,
      });
      yield* Deferred.succeed(request.reply, { sequence: 2 });
      yield* nothingPending(h);
    }),
  );

  it.effect("a live tab sends a settle another tab queued offline", () =>
    Effect.gen(function* () {
      const storage = { value: null as string | null };
      const changes = yield* Queue.unbounded<void>();
      const pulls = yield* Queue.unbounded<void>();
      // The next change is pulled only once the last one is handled.
      const live = yield* makeHarness({
        storage,
        changes: Stream.fromEffectRepeat(
          Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(changes))),
        ),
      });
      const changed = Queue.offer(changes, undefined).pipe(Effect.andThen(Queue.take(pulls)));
      yield* Queue.take(pulls);
      const offline = yield* makeHarness({ connected: false, storage });
      yield* Effect.exit(offline.commands.settle.run(offline.registry, target));
      const [entry] = yield* queued(offline);

      yield* changed;
      const request = yield* Queue.take(live.requests);
      expect(request.command).toMatchObject({
        type: "thread.settle",
        commandId: entry!.commandId,
      });
      // A change with nothing new leaves the send in flight alone.
      yield* changed;
      yield* Deferred.succeed(request.reply, { sequence: 2 });
      yield* nothingPending(live);
      yield* expectNothingSent(live);
    }),
  );
});

describe("responses while the environment is offline", () => {
  const requestId = RuntimeRequestId.make("req-1");
  const request = { environmentId: ENVIRONMENT_ID, input: { threadId: THREAD_ID, requestId } };
  const lostReply = new RpcClientError.RpcClientError({
    reason: new RpcClientError.RpcClientDefect({ message: "Socket closed", cause: null }),
  });
  const answer = {
    environmentId: ENVIRONMENT_ID,
    input: { threadId: THREAD_ID, requestId, answers: { q1: "Option A" } },
  };

  it.effect("sends the first response once after a restart, under its own command id", () =>
    Effect.gen(function* () {
      const requestStorage = { value: null as string | null };
      const before = yield* makeHarness({ connected: false, requestStorage });
      expect(yield* before.commands.respondToUserInput.run(before.registry, answer)).toMatchObject({
        queuedOffline: true,
      });
      // The queued answer stands: a dismissal must not replace it.
      yield* before.commands.dismissUserInput.run(before.registry, request);

      const h = yield* makeHarness({ connected: false, requestStorage });
      yield* waitFor(h.registry, h.queuedRequestsAtom, (items) => items.length > 0);
      const [entry] = h.registry.get(h.queuedRequestsAtom);
      // The shell can turn live before the session is published; the response waits for it.
      yield* Effect.sync(() => h.registry.set(h.statusAtom(ENVIRONMENT_ID), "live"));
      yield* h.reconnect();
      const sent = yield* Queue.take(h.requests);
      expect(sent.command).toMatchObject({
        type: "runtime-request.respond",
        commandId: entry!.commandId,
        answers: { q1: "Option A" },
      });
      yield* waitFor(h.registry, h.queuedRequestsAtom, (items) => items[0]?.attempted === true);
      expect(yield* h.commands.cancelQueuedRequest.run(h.registry, request)).toBe(false);
      // An app that closes here leaves the claim behind, and must not send it again either.
      const reopened = yield* makeHarness({ requestStorage: { ...requestStorage } });
      yield* Effect.forkChild(reopened.commands.dismissUserInput.run(reopened.registry, request));
      expect((yield* Queue.take(reopened.requests)).command.type).toBe("thread.user-input.dismiss");
      // The server may have acted on it, so a lost reply must not send it again.
      yield* Deferred.fail(sent.reply, lostReply);
      yield* waitFor(h.registry, h.queuedRequestsAtom, (items) => items.length === 0);
      yield* h.reconnect("cached");
      yield* h.reconnect();
      yield* Effect.yieldNow;
      expect(yield* Queue.size(h.requests)).toBe(0);
    }),
  );

  it.effect("knows a queued answer's sequence by the time it leaves the queue", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ connected: false });
      const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
      yield* h.commands.respondToUserInput.run(h.registry, {
        ...answer,
        input: { ...answer.input, modelSelection },
      });
      const atRemoval = yield* Deferred.make<number | undefined>();
      h.registry.subscribe(h.queuedRequestsAtom, (items) => {
        if (items.length > 0) return;
        const sequences = h.registry.get(h.sentRequestSequencesAtom);
        Deferred.doneUnsafe(atRemoval, Effect.succeed(sequences.get(answer.input.requestId)));
      });
      yield* h.reconnect();
      yield* Deferred.succeed((yield* Queue.take(h.requests)).reply, { sequence: 42 });
      expect(yield* Deferred.await(atRemoval)).toBe(42);
    }),
  );

  it.effect("does not queue a decision whose reply was lost", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const sending = yield* Effect.forkChild(
        h.commands.respondToApproval.run(h.registry, {
          ...request,
          input: { ...request.input, decision: "accept" },
        }),
      );
      yield* Deferred.fail((yield* Queue.take(h.requests)).reply, lostReply);
      expect((yield* Fiber.await(sending))._tag).toBe("Failure");
      expect(h.registry.get(h.queuedRequestsAtom)).toEqual([]);
    }),
  );

  it.effect("keeps an unsent response that another tab dropped while it was being sent", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ connected: false });
      yield* h.commands.respondToUserInput.run(h.registry, answer);
      yield* h.reconnect();
      const first = yield* Queue.take(h.requests);
      yield* h.requestStore.update(() => []);
      yield* Deferred.fail(
        first.reply,
        new EnvironmentRpcUnavailableError({
          environmentId: ENVIRONMENT_ID,
          message: "No session",
        }),
      );
      yield* waitFor(h.registry, h.queuedRequestsAtom, (items) => items[0]?.attempted === false);

      yield* h.reconnect("cached");
      yield* h.reconnect();
      const again = yield* Queue.take(h.requests);
      expect(again.command.commandId).toBe(first.command.commandId);
    }),
  );

  it.effect.each(["first", "queued"] as const)(
    "does not store a %s response whose environment was removed while it was being sent",
    (kind) =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ connected: kind === "first" });
        const run = h.commands.respondToUserInput.run(h.registry, answer);
        const sending = yield* kind === "first"
          ? Effect.forkChild(run)
          : Effect.andThen(run, h.reconnect());
        const sent = yield* Queue.take(h.requests);
        // The order of EnvironmentRegistry.remove: unregister, then clear.
        yield* SubscriptionRef.set(h.registered, new Map());
        yield* h.requestStore.clearEnvironment(ENVIRONMENT_ID);
        yield* Deferred.fail(
          sent.reply,
          new EnvironmentRpcUnavailableError({
            environmentId: ENVIRONMENT_ID,
            message: "No session",
          }),
        );
        if (kind === "first") {
          expect((yield* Fiber.await(sending!))._tag).toBe("Failure");
        } else {
          yield* waitFor(h.registry, h.queuedRequestsAtom, (items) => items.length === 0);
        }
        expect(yield* h.requestStore.update((stored) => stored)).toEqual([]);
      }),
  );

  it.effect("never sends a cancelled approval decision", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ connected: false });
      const decide = { ...request, input: { ...request.input, decision: "accept" as const } };
      yield* h.commands.respondToApproval.run(h.registry, decide);
      expect(yield* h.commands.cancelQueuedRequest.run(h.registry, request)).toBe(true);

      yield* h.reconnect();
      yield* Effect.forkChild(
        h.commands.pin.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: { threadId: THREAD_ID, orderKey: "a" },
        }),
      );
      expect((yield* Queue.take(h.requests)).command.type).toBe("thread.pin");
    }),
  );

  it.effect("fails instead of queueing what the composer still holds", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ connected: false });
      const accept = { ...request, input: { ...request.input, decision: "accept" as const } };
      yield* h.commands.respondToApproval.run(h.registry, accept);
      const declined = yield* Effect.exit(
        h.commands.respondToApproval.run(h.registry, {
          ...request,
          input: { ...request.input, decision: "decline", fromComposer: true },
        }),
      );
      const withFile = yield* Effect.exit(
        h.commands.respondToUserInput.run(h.registry, {
          ...answer,
          input: { ...answer.input, attachmentsByQuestionId: { q1: [] } },
        }),
      );
      expect([declined._tag, withFile._tag]).toEqual(["Failure", "Failure"]);
      expect(h.registry.get(h.queuedRequestsAtom)).toMatchObject([
        { action: { type: "approval.respond", decision: "accept" } },
      ]);
    }),
  );
});

// regression: #65244 settling many threads replaced every waiting row on each change
it.effect.each([
  ["waiting for the server", true],
  ["queued on the device", false],
] as const)("a settle %s keeps its row while another thread is settled", ([, connected]) =>
  Effect.gen(function* () {
    const h = yield* makeHarness({ connected });
    const ids = [ThreadId.make("a"), ThreadId.make("b")];
    h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), {
      ...SNAPSHOT,
      threads: ids.map((id) => ({ ...SNAPSHOT.threads[0]!, id })),
    });
    const settle = (threadId: ThreadId) => {
      const run = h.commands.settle.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId },
      });
      return connected
        ? Effect.forkChild(run, { startImmediately: true }).pipe(
            Effect.andThen(Queue.take(h.requests)),
          )
        : run;
    };
    const rows = () => h.registry.get(h.visibleAtom)!.threads;
    yield* settle(ids[0]!);
    const waiting = rows()[0];
    yield* settle(ids[1]!);
    expect(rows().map((row) => row.settledOverride)).toEqual(["settled", "settled"]);
    expect(rows()[0]).toBe(waiting);
  }),
);

describe("branch pull requests linked elsewhere", () => {
  type Thread = OrchestrationV2ShellSnapshot["threads"][number];
  const PROJECT_ID = ProjectId.make("project");
  const OWNER = ThreadId.make("owner");
  const BYSTANDER = ThreadId.make("bystander");
  const WORKTREE = ThreadId.make("worktree");
  const pr = (number: number) => ({
    projectId: PROJECT_ID,
    repository: "pingdotgg/t3code",
    number,
    url: `https://github.com/pingdotgg/t3code/pull/${number}`,
  });
  const linkTo = (number: number) => ({
    host: "github.com",
    repository: "pingdotgg/t3code",
    number,
    url: `https://github.com/pingdotgg/t3code/pull/${number}`,
    source: "manual" as const,
    linkedAt: "2026-01-01T00:00:00.000Z",
    snapshot: null,
    stack: null,
  });
  const row = (id: ThreadId, fields: Partial<Thread>): Thread => ({
    ...SNAPSHOT.threads[0]!,
    id,
    projectId: PROJECT_ID,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    ...fields,
  });
  // The owner links the shared checkout's branch pull request, so the bystander on that
  // checkout hides it and the thread in its own worktree keeps it.
  const shell = (): OrchestrationV2ShellSnapshot => ({
    ...SNAPSHOT,
    threads: [
      row(OWNER, { pullRequests: [linkTo(100)] }),
      row(BYSTANDER, { branchPullRequest: pr(100) }),
      row(WORKTREE, { branchPullRequest: pr(100), worktreePath: "/worktrees/worktree" }),
    ],
  });
  const patch = (
    sequence: number,
    threadId: ThreadId,
    change: Extract<ShellStreamEvent, { readonly kind: "thread.patched" }>["patch"],
  ): ShellStreamEvent => ({
    kind: "thread.patched",
    sequence,
    location: "active",
    threadId,
    patch: change,
  });
  const expectFullScanResult = (
    source: OrchestrationV2ShellSnapshot,
    visible: OrchestrationV2ShellSnapshot | null,
  ) => {
    // A copy builds its own links index, independent of the one the atom cached.
    const threads = [...source.threads];
    const expected = threads.map((thread) =>
      thread.branchPullRequest &&
      isBranchPullRequestLinkedElsewhere(threads, thread, thread.branchPullRequest)
        ? { ...thread, branchPullRequest: null }
        : thread,
    );
    expect(visible?.threads).toEqual(expected);
  };

  it.effect(
    "keeps the streamed row's replacement while a shared checkout's pull request is hidden",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const source = h.snapshotAtom(ENVIRONMENT_ID);
        let current = shell();
        h.registry.set(source, current);
        const hints = [BYSTANDER, OWNER, BYSTANDER, OWNER].map((threadId, tick) => {
          const before = h.registry.get(h.visibleAtom)!;
          current = applyShellStreamEvent(
            current,
            patch(current.snapshotSequence + 1, threadId, { itemCount: tick + 1 }),
          );
          h.registry.set(source, current);
          return getShellArrayReplacementIndex(
            before.threads,
            h.registry.get(h.visibleAtom)!.threads,
          );
        });
        expect(hints, "replacement hints of streamed ticks").toEqual([1, 0, 1, 0]);
      }),
  );

  it.effect("hides the same branch pull requests as a full scan while rows stream", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const source = h.snapshotAtom(ENVIRONMENT_ID);
      let current = shell();
      h.registry.set(source, current);
      expectFullScanResult(current, h.registry.get(h.visibleAtom));
      const step = (event: ShellStreamEvent | null) => {
        const before = h.registry.get(h.visibleAtom)!;
        current =
          event === null
            ? { ...current, snapshotSequence: current.snapshotSequence + 1 }
            : applyShellStreamEvent(current, event);
        h.registry.set(source, current);
        const after = h.registry.get(h.visibleAtom)!;
        expectFullScanResult(current, after);
        return { before, after };
      };
      const next = () => current.snapshotSequence + 1;

      // A streamed hidden row stays hidden, and its siblings keep their objects.
      const streamed = step(patch(next(), BYSTANDER, { itemCount: 7 }));
      expect(streamed.after.threads[1]?.branchPullRequest).toBeNull();
      expect(streamed.after.threads[2]).toBe(streamed.before.threads[2]);
      // A cursor keeps the shown rows.
      expect(step(null).after.threads).toBe(streamed.after.threads);
      step(patch(next(), OWNER, { itemCount: 3 }));
      // Unlinking shows the bystander's pull request again; relinking hides it.
      expect(
        step(patch(next(), OWNER, { pullRequests: [] })).after.threads[1]?.branchPullRequest,
      ).not.toBeNull();
      step(patch(next(), BYSTANDER, { itemCount: 8 }));
      step(patch(next(), OWNER, { pullRequests: [linkTo(100)] }));
      // The bystander linking the pull request itself keeps it.
      step(patch(next(), BYSTANDER, { pullRequests: [linkTo(100)] }));
      step(patch(next(), BYSTANDER, { pullRequests: [] }));
      step(patch(next(), WORKTREE, { worktreePath: null }));
      // Links that have not arrived yet fall back to the legacy single link.
      const { pullRequests: _, ...deferred } = current.threads[0]!;
      step({
        kind: "thread.updated",
        sequence: next(),
        location: "active",
        thread: { ...deferred, linkedPullRequest: pr(100) },
      });
      step(patch(next(), BYSTANDER, { itemCount: 9 }));
      step({ kind: "thread.removed", sequence: next(), location: "active", threadId: OWNER });
      step(patch(next(), BYSTANDER, { itemCount: 10 }));
      const fresh = shell();
      h.registry.set(source, fresh);
      current = fresh;
      expectFullScanResult(fresh, h.registry.get(h.visibleAtom));
      step(patch(next(), BYSTANDER, { itemCount: 11 }));
    }),
  );
});
