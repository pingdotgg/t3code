import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  RunId,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2Command,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadFamily,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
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
import * as TestClock from "effect/testing/TestClock";
import { Atom, AtomRegistry } from "effect/reactivity";

import * as EnvironmentRegistry from "../connection/registry.ts";
import { scopedThreadKey } from "../environment/scoped.ts";
import * as ThreadUndo from "./threadUndo.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  makeThreadTriageOutboxStore,
  type ThreadTriageOutboxStorageError,
  ThreadTriageOutboxStore,
  type ThreadTriageOutboxStoreShape,
} from "../platform/threadTriageOutboxStore.ts";
import type { EnvironmentShellState, EnvironmentShellStatus } from "./shell.ts";
import { applyOptimisticThreadUpdates, createThreadEnvironmentAtoms } from "./threadCommands.ts";
import * as ThreadHistoryController from "./threadHistoryController.ts";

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
  readonly loadEarlier?: () => Effect.Effect<ThreadHistoryController.ThreadHistoryLoadEarlierResult>;
  readonly reconcilePendingWork?: (threadId: ThreadId) => Effect.Effect<void>;
  readonly connected?: boolean;
  /** Shared between harnesses to stand in for a restart. */
  readonly storage?: { value: string | null };
  readonly store?: ThreadTriageOutboxStoreShape;
  readonly clock?: Clock.Clock;
  readonly family?: (input: {
    threadId: ThreadId;
  }) => Effect.Effect<OrchestrationV2ThreadFamily, Error>;
}) {
  const requests = yield* Queue.unbounded<{
    command: OrchestrationV2Command;
    reply: Deferred.Deferred<{ sequence: number }, Error>;
  }>();
  const reconciled = yield* Queue.unbounded<ThreadId>();
  const liveSession = Option.some({
    client: {
      [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
        Effect.gen(function* () {
          const reply = yield* Deferred.make<{ sequence: number }, Error>();
          yield* Queue.offer(requests, { command, reply });
          return yield* Deferred.await(reply);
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
  const store =
    options?.store ??
    makeThreadTriageOutboxStore((next) =>
      Effect.sync(() => {
        storage.value = next(storage.value) ?? storage.value;
      }),
    );
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
        run: (_environmentId, effect) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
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
      ...(options?.clock ? [Layer.succeed(Clock.Clock, options.clock)] : []),
      Layer.succeed(
        ThreadHistoryController.ThreadHistoryController,
        ThreadHistoryController.ThreadHistoryController.of({
          register: () => Effect.die("unused"),
          unregister: () => Effect.void,
          loadEarlier: () => options?.loadEarlier?.() ?? Effect.die("unused"),
          reconcilePendingWork: (_environmentId, threadId) =>
            options?.reconcilePendingWork?.(threadId) ?? Queue.offer(reconciled, threadId),
        }),
      ),
    ),
  );
  const snapshotAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<OrchestrationV2ShellSnapshot | null>(SNAPSHOT),
  );
  const statusAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<EnvironmentShellStatus>(options?.connected === false ? "cached" : "live"),
  );
  const history = Atom.family(() => Atom.make<EnvironmentShellState["commandHistory"]>(undefined));
  const commands = createThreadEnvironmentAtoms(runtime, snapshotAtom, statusAtom, history);
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  const visibleAtom = commands.snapshotAtom(ENVIRONMENT_ID);
  registry.mount(visibleAtom);
  const pendingSyncAtom = commands.pendingSyncAtom(ENVIRONMENT_ID);
  registry.mount(pendingSyncAtom);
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
    reconnect,
    store,
    requests,
    reconciled,
    connection,
    connectionFollowed,
  };
});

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

  it.effect.each(["resume"])("shows restored placement after %s", (when) =>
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
        if (when === "late") h.registry.set(source, SNAPSHOT);
        yield* Deferred.succeed(request.reply, { sequence: 11 });
        yield* Fiber.join(settle);

        h.registry.set(h.statusAtom(ENVIRONMENT_ID), "synchronizing");
        if (when !== "resume") h.registry.set(source, SNAPSHOT);
        else h.registry.set(h.history(ENVIRONMENT_ID), { synchronizedSession: {} as RpcSession });
        h.registry.set(h.statusAtom(ENVIRONMENT_ID), "live");

        expect(h.registry.get(h.visibleAtom)?.threads[0]?.settledOverride).toBeNull();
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

  it.effect.each(["settle", "snooze"] as const)(
    "promoting during synchronization cancels a queued %s and still sends the promotion",
    (action) =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ connected: false });
        yield* h.commands[action].run(h.registry, snooze);
        expect(yield* queued(h)).toHaveLength(1);
        yield* h.reconnect("synchronizing");

        const promote = yield* Effect.forkChild(
          h.commands.setWorkflowListed.run(h.registry, {
            ...target,
            input: { ...target.input, listed: true },
          }),
          { startImmediately: true },
        );
        const request = yield* Queue.take(h.requests);
        expect(request.command.type).toBe("thread.workflow-listed.set");
        expect(yield* queued(h)).toEqual([]);
        yield* Deferred.succeed(request.reply, { sequence: 2 });
        yield* Fiber.join(promote);
        h.registry.set(h.statusAtom(ENVIRONMENT_ID), "live");
        yield* nothingPending(h);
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

  it.effect.each(["settle", "snooze"] as const)(
    "replays a queued %s after an offline promotion fails",
    (action) =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ connected: false });
        yield* h.commands[action].run(h.registry, snooze);
        const entries = yield* queued(h);
        expect(
          Exit.isFailure(
            yield* Effect.exit(
              h.commands.setWorkflowListed.run(h.registry, {
                ...target,
                input: { ...target.input, listed: true },
              }),
            ),
          ),
        ).toBe(true);
        expect(yield* queued(h)).toEqual(entries);
        yield* h.reconnect();
        const request = yield* Queue.take(h.requests);
        expect(request.command).toMatchObject({
          type: `thread.${action}`,
          commandId: entries[0]!.commandId,
        });
        yield* Deferred.succeed(request.reply, { sequence: 2 });
        yield* nothingPending(h);
      }),
  );

  it.effect.each([false, true])(
    "preserves queued triage after a rejected promotion (newer entry: %s)",
    (replace) =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ connected: false });
        yield* h.commands.settle.run(h.registry, target);
        const entries = yield* queued(h);
        yield* h.reconnect("synchronizing");
        const promote = yield* Effect.forkChild(
          Effect.exit(
            h.commands.setWorkflowListed.run(h.registry, {
              ...target,
              input: { ...target.input, listed: true },
            }),
          ),
          { startImmediately: true },
        );
        const request = yield* Queue.take(h.requests);
        expect(request.command.type).toBe("thread.workflow-listed.set");
        const expected = replace
          ? [{ ...entries[0]!, commandId: CommandId.make("newer-triage") }]
          : entries;
        if (replace) yield* h.store.update(() => expected);
        yield* Deferred.fail(request.reply, new Error("Promotion rejected"));
        expect((yield* Fiber.join(promote))._tag).toBe("Failure");
        expect(yield* queued(h)).toEqual(expected);
      }),
  );

  it.effect.each(["settle", "snooze"] as const)(
    "replays a restored %s immediately when the shell becomes live before promotion fails",
    (action) =>
      Effect.gen(function* () {
        const storage = { value: null as string | null };
        const baseStore = makeThreadTriageOutboxStore((next) =>
          Effect.sync(() => {
            storage.value = next(storage.value) ?? storage.value;
          }),
        );
        const initialLiveScanSawSuspended = yield* Deferred.make<void>();
        let watchInitialLiveScan = false;
        const store: ThreadTriageOutboxStoreShape = {
          ...baseStore,
          listAbandonedHolds: (environmentId) =>
            baseStore
              .listAbandonedHolds(environmentId)
              .pipe(
                Effect.tap((abandoned) =>
                  watchInitialLiveScan && abandoned.length === 0
                    ? Deferred.succeed(initialLiveScanSawSuspended, undefined)
                    : Effect.void,
                ),
              ),
        };
        const h = yield* makeHarness({ connected: false, store });
        yield* h.commands[action].run(h.registry, snooze);
        const [entry] = yield* queued(h);
        yield* h.reconnect("synchronizing");

        const promote = yield* Effect.forkChild(
          Effect.exit(
            h.commands.setWorkflowListed.run(h.registry, {
              ...target,
              input: { ...target.input, listed: true },
            }),
          ),
          { startImmediately: true },
        );
        const promoteRequest = yield* Queue.take(h.requests);
        expect(promoteRequest.command.type).toBe("thread.workflow-listed.set");

        // Shell becomes live while promotion is in flight; wait until the initial live scan
        // finishes observing the suspended queue before failing promotion.
        watchInitialLiveScan = true;
        h.registry.set(h.statusAtom(ENVIRONMENT_ID), "live");
        yield* Deferred.await(initialLiveScanSawSuspended);

        yield* Deferred.fail(promoteRequest.reply, new Error("Promotion rejected"));
        expect((yield* Fiber.join(promote))._tag).toBe("Failure");

        const replayed = yield* Queue.take(h.requests);
        expect(replayed.command).toMatchObject({
          type: `thread.${action}`,
          commandId: entry!.commandId,
        });
        yield* Deferred.succeed(replayed.reply, { sequence: 2 });
        yield* nothingPending(h);
      }),
  );

  it.effect(
    "does not restore a stale queued settle when another tab already promoted the thread",
    () =>
      Effect.gen(function* () {
        const storage = { value: null as string | null };
        const tabA = yield* makeHarness({ connected: false, storage });
        const tabB = yield* makeHarness({ connected: true, storage });

        yield* tabA.commands.settle.run(tabA.registry, target);
        expect(yield* queued(tabA)).toHaveLength(1);
        yield* tabA.reconnect("synchronizing");

        const promoteA = yield* Effect.forkChild(
          Effect.exit(
            tabA.commands.setWorkflowListed.run(tabA.registry, {
              ...target,
              input: { ...target.input, listed: true },
            }),
          ),
          { startImmediately: true },
        );
        const reqA = yield* Queue.take(tabA.requests);
        expect(reqA.command.type).toBe("thread.workflow-listed.set");

        const promoteB = yield* Effect.forkChild(
          tabB.commands.setWorkflowListed.run(tabB.registry, {
            ...target,
            input: { ...target.input, listed: true },
          }),
          { startImmediately: true },
        );
        const reqB = yield* Queue.take(tabB.requests);
        yield* Deferred.succeed(reqB.reply, { sequence: 2 });
        yield* Fiber.join(promoteB);

        yield* Deferred.fail(reqA.reply, new Error("Connection lost"));
        expect((yield* Fiber.join(promoteA))._tag).toBe("Failure");
        expect(yield* queued(tabA)).toEqual([]);
        tabA.registry.set(tabA.statusAtom(ENVIRONMENT_ID), "live");
        yield* expectNothingSent(tabA);
      }),
  );

  it.effect("does not delete a triage entry queued while promotion is in flight", () =>
    Effect.gen(function* () {
      const storage = { value: null as string | null };
      const tabA = yield* makeHarness({ connected: true, storage });
      const tabB = yield* makeHarness({ connected: false, storage });

      const promote = yield* Effect.forkChild(
        tabA.commands.setWorkflowListed.run(tabA.registry, {
          ...target,
          input: { ...target.input, listed: true },
        }),
        { startImmediately: true },
      );
      const req = yield* Queue.take(tabA.requests);
      expect(req.command.type).toBe("thread.workflow-listed.set");

      yield* tabB.commands.settle.run(tabB.registry, target);
      const newer = yield* queued(tabB);
      expect(newer).toHaveLength(1);
      // Sync storage into tabA's entriesAtom before the promotion reply arrives.
      tabA.registry.set(tabA.statusAtom(ENVIRONMENT_ID), "synchronizing");
      yield* waitFor(tabA.registry, tabA.pendingSyncAtom, (threads) => threads.has(THREAD_ID));

      yield* Deferred.succeed(req.reply, { sequence: 2 });
      yield* Fiber.join(promote);
      expect(yield* queued(tabA)).toEqual(newer);
    }),
  );

  it.effect.each([false, true])(
    "reconciles an abandoned suspension after restart (host promoted: %s)",
    (hostPromoted) =>
      Effect.gen(function* () {
        const storage = { value: null as string | null };
        const hiddenThread = {
          ...SNAPSHOT.threads[0]!,
          lineage: { ...SNAPSHOT.threads[0]!.lineage, workflowStep: true },
        };
        const before = yield* makeHarness({ connected: false, storage });
        before.registry.set(before.snapshotAtom(ENVIRONMENT_ID), {
          ...SNAPSHOT,
          threads: [hiddenThread],
        });
        yield* before.commands.settle.run(before.registry, target);
        const [entry] = yield* queued(before);
        yield* before.reconnect("synchronizing");

        yield* Effect.forkChild(
          before.commands.setWorkflowListed.run(before.registry, {
            ...target,
            input: { ...target.input, listed: true },
          }),
          { startImmediately: true },
        );
        const req = yield* Queue.take(before.requests);
        expect(req.command.type).toBe("thread.workflow-listed.set");
        expect(yield* queued(before)).toEqual([]);

        // Simulate client termination before the promotion reply arrives.
        const restarted = yield* makeHarness({ connected: false, storage });
        const promotedThread = { ...SNAPSHOT.threads[0]!, unsettledAt: NOW };
        restarted.registry.set(restarted.snapshotAtom(ENVIRONMENT_ID), {
          ...SNAPSHOT,
          threads: [hostPromoted ? promotedThread : hiddenThread],
        });
        yield* restarted.reconnect();

        if (hostPromoted) {
          yield* expectNothingSent(restarted);
          expect(yield* restarted.store.listAbandonedHolds(ENVIRONMENT_ID)).toEqual([]);
        } else {
          const replayed = yield* Queue.take(restarted.requests);
          expect(replayed.command).toMatchObject({
            type: "thread.settle",
            commandId: entry!.commandId,
          });
          yield* Deferred.succeed(replayed.reply, { sequence: 2 });
          yield* nothingPending(restarted);
        }
      }),
  );

  it.effect("preserves restore holds when an older tab overwrites the entries key", () =>
    Effect.gen(function* () {
      const entriesStorage = { value: null as string | null };
      const holdsStorage = new Map<string, string>();
      const store = makeThreadTriageOutboxStore(
        (next) =>
          Effect.sync(() => {
            entriesStorage.value = next(entriesStorage.value) ?? entriesStorage.value;
          }),
        {
          holds: {
            list: () => [...holdsStorage.values()],
            put: (token, value) => {
              holdsStorage.set(token, value);
            },
            remove: (token) => {
              holdsStorage.delete(token);
            },
          },
        },
      );
      const h = yield* makeHarness({ connected: false, store });
      yield* h.commands.settle.run(h.registry, target);
      const [entry] = yield* queued(h);
      yield* h.reconnect("synchronizing");

      const promote = yield* Effect.forkChild(
        Effect.exit(
          h.commands.setWorkflowListed.run(h.registry, {
            ...target,
            input: { ...target.input, listed: true },
          }),
        ),
        { startImmediately: true },
      );
      const req = yield* Queue.take(h.requests);

      // Older tab writes only `{ entries }` for an unrelated thread to the main key.
      const unrelated = {
        ...entry!,
        threadId: ThreadId.make("thread-2"),
        commandId: CommandId.make("other-cmd"),
      };
      entriesStorage.value = JSON.stringify({
        entries: [{ ...unrelated, queuedAt: "2026-12-01T12:00:00.000Z" }],
      });

      yield* Deferred.fail(req.reply, new Error("Promotion rejected"));
      expect((yield* Fiber.join(promote))._tag).toBe("Failure");
      expect((yield* queued(h)).map((item) => item.commandId)).toEqual([
        unrelated.commandId,
        entry!.commandId,
      ]);
    }),
  );

  it.effect("does not let an older triage reply clear a newer tab's hold", () =>
    Effect.gen(function* () {
      const storage = { value: null as string | null };
      const tabA = yield* makeHarness({ connected: true, storage });
      const tabB = yield* makeHarness({ connected: false, storage });
      const tabC = yield* makeHarness({ connected: true, storage });

      const snoozeA = yield* Effect.forkChild(tabA.commands.snooze.run(tabA.registry, snooze), {
        startImmediately: true,
      });
      const reqA = yield* Queue.take(tabA.requests);
      expect(reqA.command.type).toBe("thread.snooze");

      yield* tabB.commands.settle.run(tabB.registry, target);
      const [queuedSettle] = yield* queued(tabB);

      const promoteC = yield* Effect.forkChild(
        Effect.exit(
          tabC.commands.setWorkflowListed.run(tabC.registry, {
            ...target,
            input: { ...target.input, listed: true },
          }),
        ),
        { startImmediately: true },
      );
      const reqC = yield* Queue.take(tabC.requests);
      expect(reqC.command.type).toBe("thread.workflow-listed.set");

      // Older snooze reply arrives after tab C created its hold.
      yield* Deferred.succeed(reqA.reply, { sequence: 2 });
      yield* Fiber.join(snoozeA);

      // Tab C's promotion fails; tab B's settle must still be restored.
      yield* Deferred.fail(reqC.reply, new Error("Promotion rejected"));
      expect((yield* Fiber.join(promoteC))._tag).toBe("Failure");
      expect(yield* queued(tabB)).toEqual([queuedSettle!]);
    }),
  );

  it.effect.each(["hide", "promote", "hide-then-promote", "promote-then-hide"] as const)(
    "reconciles queued snooze across workflow visibility change (%s)",
    (transition) =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ connected: false });
        const promotedAt = DateTime.add(NOW, { minutes: 1 });
        const hiddenThread = {
          ...SNAPSHOT.threads[0]!,
          lineage: { ...SNAPSHOT.threads[0]!.lineage, workflowStep: true },
        };
        const listedThread = SNAPSHOT.threads[0]!;
        const initialThread =
          transition === "hide" || transition === "hide-then-promote" ? listedThread : hiddenThread;
        h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), {
          ...SNAPSHOT,
          threads: [initialThread],
        });
        yield* h.commands.snooze.run(h.registry, snooze);
        const [entry] = yield* queued(h);
        // Keep `seen` at the 11-element shape so older tabs sharing the outbox key still match it.
        expect(JSON.parse(entry!.seen)).toHaveLength(11);

        const nextThread =
          transition === "hide"
            ? hiddenThread
            : transition === "promote-then-hide"
              ? { ...hiddenThread, unsettledAt: promotedAt }
              : { ...listedThread, unsettledAt: promotedAt };
        h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), {
          ...SNAPSHOT,
          snapshotSequence: 2,
          threads: [nextThread],
        });
        yield* h.reconnect();

        if (transition === "hide") {
          const req = yield* Queue.take(h.requests);
          expect(req.command).toMatchObject({
            type: "thread.snooze",
            commandId: entry!.commandId,
          });
          yield* Deferred.succeed(req.reply, { sequence: 3 });
          yield* nothingPending(h);
        } else {
          yield* nothingPending(h);
          yield* expectNothingSent(h);
        }
      }),
  );

  it.effect("restores a suspended entry if suspend is interrupted during an async write", () =>
    Effect.gen(function* () {
      let raw: string | null = null;
      let writeQueue: Promise<void> = Promise.resolve();
      let gateWrites = false;
      let writeEntered!: () => void;
      let releaseWrite!: () => void;
      const entered = new Promise<void>((resolve) => {
        writeEntered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      const store = makeThreadTriageOutboxStore((next) =>
        Effect.tryPromise({
          try: () => {
            const run = writeQueue.then(async () => {
              const value = next(raw);
              if (value === null) return;
              if (gateWrites) {
                gateWrites = false;
                writeEntered();
                await gate;
              }
              raw = value;
            });
            writeQueue = run.catch(() => undefined);
            return run;
          },
          catch: (cause) => cause as never,
        }),
      );

      const h = yield* makeHarness({ connected: false, store });
      yield* h.commands.settle.run(h.registry, target);
      const [entry] = yield* queued(h);
      yield* h.reconnect("synchronizing");

      gateWrites = true;
      const promote = yield* Effect.forkChild(
        h.commands.setWorkflowListed.run(h.registry, {
          ...target,
          input: { ...target.input, listed: true },
        }),
        { startImmediately: true },
      );
      yield* Effect.promise(() => entered);
      const interrupting = yield* Effect.forkChild(Fiber.interrupt(promote), {
        startImmediately: true,
      });
      releaseWrite();
      yield* Fiber.join(interrupting);

      expect(yield* queued(h)).toEqual([entry!]);
      yield* expectNothingSent(h);
    }),
  );

  it.effect("revalidates a restored abandoned hold against live shell changes before sending", () =>
    Effect.gen(function* () {
      const storage = { value: null as string | null };
      const hiddenThread = {
        ...SNAPSHOT.threads[0]!,
        lineage: { ...SNAPSHOT.threads[0]!.lineage, workflowStep: true },
      };
      const before = yield* makeHarness({ connected: false, storage });
      before.registry.set(before.snapshotAtom(ENVIRONMENT_ID), {
        ...SNAPSHOT,
        threads: [hiddenThread],
      });
      yield* before.commands.settle.run(before.registry, target);
      yield* before.reconnect("synchronizing");
      yield* Effect.forkChild(
        before.commands.setWorkflowListed.run(before.registry, {
          ...target,
          input: { ...target.input, listed: true },
        }),
        { startImmediately: true },
      );
      yield* Queue.take(before.requests);

      const baseStore = makeThreadTriageOutboxStore((next) =>
        Effect.sync(() => {
          storage.value = next(storage.value) ?? storage.value;
        }),
      );
      const restoreEntered = yield* Deferred.make<void>();
      const releaseRestore = yield* Deferred.make<void>();
      const store: ThreadTriageOutboxStoreShape = {
        ...baseStore,
        restore: (input) =>
          Deferred.succeed(restoreEntered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseRestore)),
            Effect.andThen(baseStore.restore(input)),
          ),
      };
      const restarted = yield* makeHarness({ connected: false, store });
      restarted.registry.set(restarted.snapshotAtom(ENVIRONMENT_ID), {
        ...SNAPSHOT,
        threads: [hiddenThread],
      });
      yield* restarted.reconnect();
      yield* Deferred.await(restoreEntered);

      // A newer server decision (promotion) lands while `store.restore` is completing.
      restarted.registry.set(restarted.snapshotAtom(ENVIRONMENT_ID), {
        ...SNAPSHOT,
        snapshotSequence: 2,
        threads: [{ ...SNAPSHOT.threads[0]!, unsettledAt: NOW }],
      });
      yield* Deferred.succeed(releaseRestore, undefined);

      yield* nothingPending(restarted);
      yield* expectNothingSent(restarted);
    }),
  );

  it.effect.each(["second-fails", "second-succeeds", "first-succeeds"] as const)(
    "keeps a suspended triage co-owned across overlapping promotions (%s)",
    (outcome) =>
      Effect.gen(function* () {
        const storage = { value: null as string | null };
        const activeTokens = new Set<string>();
        const sharedHoldLock = {
          acquire: (token: string) =>
            Effect.sync(() => {
              activeTokens.add(token);
              return () => {
                activeTokens.delete(token);
              };
            }),
          isHeld: (hold: { readonly token: string }) =>
            Effect.sync(() => activeTokens.has(hold.token)),
        };
        const makeSharedStore = () =>
          makeThreadTriageOutboxStore(
            (next) =>
              Effect.sync(() => {
                storage.value = next(storage.value) ?? storage.value;
              }),
            { holdLock: sharedHoldLock },
          );
        const tabA = yield* makeHarness({ connected: false, store: makeSharedStore() });
        const tabB = yield* makeHarness({ connected: true, store: makeSharedStore() });

        yield* tabA.commands.settle.run(tabA.registry, target);
        const [entry] = yield* queued(tabA);
        yield* tabA.reconnect("synchronizing");

        const promoteA = yield* Effect.forkChild(
          Effect.exit(
            tabA.commands.setWorkflowListed.run(tabA.registry, {
              ...target,
              input: { ...target.input, listed: true },
            }),
          ),
          { startImmediately: true },
        );
        const reqA = yield* Queue.take(tabA.requests);

        const promoteB = yield* Effect.forkChild(
          Effect.exit(
            tabB.commands.setWorkflowListed.run(tabB.registry, {
              ...target,
              input: { ...target.input, listed: true },
            }),
          ),
          { startImmediately: true },
        );
        const reqB = yield* Queue.take(tabB.requests);

        if (outcome === "first-succeeds") {
          yield* Deferred.succeed(reqA.reply, { sequence: 2 });
          expect((yield* Fiber.join(promoteA))._tag).toBe("Success");
          yield* Deferred.fail(reqB.reply, new Error("Second promotion failed"));
          expect((yield* Fiber.join(promoteB))._tag).toBe("Failure");
          expect(yield* queued(tabB)).toEqual([]);
          return;
        }

        // First promotion fails while second promotion is still in flight: entry must stay suspended.
        yield* Deferred.fail(reqA.reply, new Error("First promotion failed"));
        expect((yield* Fiber.join(promoteA))._tag).toBe("Failure");
        expect(yield* queued(tabA)).toEqual([]);

        if (outcome === "second-succeeds") {
          yield* Deferred.succeed(reqB.reply, { sequence: 2 });
          expect((yield* Fiber.join(promoteB))._tag).toBe("Success");
          expect(yield* queued(tabB)).toEqual([]);
        } else {
          yield* Deferred.fail(reqB.reply, new Error("Second promotion failed"));
          expect((yield* Fiber.join(promoteB))._tag).toBe("Failure");
          const replayed = yield* Queue.take(tabB.requests);
          expect(replayed.command).toMatchObject({
            type: "thread.settle",
            commandId: entry!.commandId,
          });
          yield* Deferred.succeed(replayed.reply, { sequence: 2 });
          yield* nothingPending(tabB);
        }
      }),
  );

  it.effect.each(["settle", "snooze"] as const)(
    "preserves queued %s on a pinned workflow thread when Hide clears pin state",
    (action) =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ connected: false });
        const pinnedListed = {
          ...SNAPSHOT.threads[0]!,
          pinnedAt: NOW,
          pinOrderKey: "pin-1",
          activeOrderKey: "active-1",
        };
        const hiddenClearedPin = {
          ...SNAPSHOT.threads[0]!,
          lineage: { ...SNAPSHOT.threads[0]!.lineage, workflowStep: true },
          pinnedAt: null,
          pinOrderKey: null,
          activeOrderKey: "active-1",
        };
        h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), {
          ...SNAPSHOT,
          threads: [pinnedListed],
        });
        yield* h.commands[action].run(h.registry, snooze);
        const [entry] = yield* queued(h);

        h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), {
          ...SNAPSHOT,
          snapshotSequence: 2,
          threads: [hiddenClearedPin],
        });
        yield* h.reconnect();

        const req = yield* Queue.take(h.requests);
        expect(req.command).toMatchObject({
          type: `thread.${action}`,
          commandId: entry!.commandId,
        });
        yield* Deferred.succeed(req.reply, { sequence: 3 });
        yield* nothingPending(h);
      }),
  );

  it.effect(
    "schedules recovery for an abandoned hold once its fallback lease expires while live",
    () =>
      Effect.gen(function* () {
        const storage = { value: null as string | null };
        const clock = yield* Clock.Clock;
        const hiddenThread = {
          ...SNAPSHOT.threads[0]!,
          lineage: { ...SNAPSHOT.threads[0]!.lineage, workflowStep: true },
        };
        const before = yield* makeHarness({ connected: false, storage, clock });
        before.registry.set(before.snapshotAtom(ENVIRONMENT_ID), {
          ...SNAPSHOT,
          threads: [hiddenThread],
        });
        yield* before.commands.settle.run(before.registry, target);
        const [entry] = yield* queued(before);
        yield* before.reconnect("synchronizing");
        yield* Effect.forkChild(
          before.commands.setWorkflowListed.run(before.registry, {
            ...target,
            input: { ...target.input, listed: true },
          }),
          { startImmediately: true },
        );
        yield* Queue.take(before.requests);

        const leaseExpiresAt = (yield* Clock.currentTimeMillis) + 30_000;
        const leaseScheduled = yield* Deferred.make<void>();
        const restartedStore = makeThreadTriageOutboxStore(
          (next) =>
            Effect.sync(() => {
              storage.value = next(storage.value) ?? storage.value;
            }),
          {
            holdLock: {
              acquire: () => Effect.succeed(() => undefined),
              isHeld: () => Clock.currentTimeMillis.pipe(Effect.map((now) => now < leaseExpiresAt)),
              nextRecheckDelayMs: () =>
                Clock.currentTimeMillis.pipe(
                  Effect.tap((now) =>
                    now < leaseExpiresAt
                      ? Deferred.succeed(leaseScheduled, undefined)
                      : Effect.void,
                  ),
                  Effect.map((now) => (now < leaseExpiresAt ? leaseExpiresAt - now : undefined)),
                ),
            },
          },
        );
        const restarted = yield* makeHarness({ connected: false, store: restartedStore, clock });
        restarted.registry.set(restarted.snapshotAtom(ENVIRONMENT_ID), {
          ...SNAPSHOT,
          threads: [hiddenThread],
        });
        yield* restarted.reconnect();
        yield* Deferred.await(leaseScheduled);
        yield* expectNothingSent(restarted);

        yield* TestClock.adjust("30 seconds");
        const replayed = yield* Queue.take(restarted.requests);
        expect(replayed.command).toMatchObject({
          type: "thread.settle",
          commandId: entry!.commandId,
        });
        yield* Deferred.succeed(replayed.reply, { sequence: 2 });
        yield* nothingPending(restarted);
      }),
  );

  it.effect(
    "immediately rechecks and recovers a hold that expires between listAbandonedHolds and nextHoldRecheckDelayMs",
    () =>
      Effect.gen(function* () {
        const storage = { value: null as string | null };
        const hiddenThread = {
          ...SNAPSHOT.threads[0]!,
          lineage: { ...SNAPSHOT.threads[0]!.lineage, workflowStep: true },
        };
        const before = yield* makeHarness({ connected: false, storage });
        before.registry.set(before.snapshotAtom(ENVIRONMENT_ID), {
          ...SNAPSHOT,
          threads: [hiddenThread],
        });
        yield* before.commands.settle.run(before.registry, target);
        const [entry] = yield* queued(before);
        yield* before.reconnect("synchronizing");
        yield* Effect.forkChild(
          before.commands.setWorkflowListed.run(before.registry, {
            ...target,
            input: { ...target.input, listed: true },
          }),
          { startImmediately: true },
        );
        yield* Queue.take(before.requests);

        // First `isHeld` (inside `listAbandonedHolds`) reports true; the lease expires before
        // `nextHoldRecheckDelayMs` runs.
        let checks = 0;
        const restartedStore = makeThreadTriageOutboxStore(
          (next) =>
            Effect.sync(() => {
              storage.value = next(storage.value) ?? storage.value;
            }),
          {
            holdLock: {
              acquire: () => Effect.succeed(() => undefined),
              isHeld: () => Effect.sync(() => ++checks === 1),
              nextRecheckDelayMs: () => Effect.succeed(0),
            },
          },
        );
        const restarted = yield* makeHarness({ connected: false, store: restartedStore });
        restarted.registry.set(restarted.snapshotAtom(ENVIRONMENT_ID), {
          ...SNAPSHOT,
          threads: [hiddenThread],
        });
        yield* restarted.reconnect();

        const replayed = yield* Queue.take(restarted.requests);
        expect(replayed.command).toMatchObject({
          type: "thread.settle",
          commandId: entry!.commandId,
        });
        yield* Deferred.succeed(replayed.reply, { sequence: 2 });
        yield* nothingPending(restarted);
      }),
  );

  it.effect("preserves another tab's hold added during a split-storage deferred write", () =>
    Effect.gen(function* () {
      const entriesStorage = { value: null as string | null };
      const holdsStorage = new Map<string, string>();
      const makeSplitStore = (
        onAfterEntriesWrite?: () => Effect.Effect<void, ThreadTriageOutboxStorageError>,
      ) =>
        makeThreadTriageOutboxStore(
          (next) =>
            Effect.sync(() => {
              const updated = next(entriesStorage.value);
              if (updated !== null) entriesStorage.value = updated;
            }).pipe(Effect.andThen(onAfterEntriesWrite ? onAfterEntriesWrite() : Effect.void)),
          {
            holds: {
              list: () => [...holdsStorage.values()],
              put: (token, value) => {
                holdsStorage.set(token, value);
              },
              remove: (token) => {
                holdsStorage.delete(token);
              },
            },
          },
        );

      let injectConcurrentHold = false;
      const storeB = makeSplitStore();
      const storeA = makeSplitStore(() => {
        if (!injectConcurrentHold) return Effect.void;
        injectConcurrentHold = false;
        // Simulate Tab B suspending a different thread's triage between Tab A's read and deferred write.
        return Effect.asVoid(
          storeB.suspend({
            environmentId: ENVIRONMENT_ID,
            threadId: ThreadId.make("thread-b"),
            actionTypes: ["settle"],
            token: "tok-b",
            suspendedAt: NOW,
          }),
        );
      });

      const entryA = {
        environmentId: ENVIRONMENT_ID,
        threadId: THREAD_ID,
        commandId: CommandId.make("cmd-a"),
        action: { type: "settle" as const },
        queuedAt: NOW,
        seen: "seen-a",
      };
      const entryB = {
        environmentId: ENVIRONMENT_ID,
        threadId: ThreadId.make("thread-b"),
        commandId: CommandId.make("cmd-b"),
        action: { type: "settle" as const },
        queuedAt: NOW,
        seen: "seen-b",
      };
      yield* storeA.update(() => [entryA, entryB]);
      yield* storeA.suspend({
        environmentId: ENVIRONMENT_ID,
        threadId: THREAD_ID,
        actionTypes: ["settle"],
        token: "tok-a",
        suspendedAt: NOW,
      });

      injectConcurrentHold = true;
      yield* storeA.settleDecision({
        environmentId: ENVIRONMENT_ID,
        threadId: THREAD_ID,
        commandId: entryA.commandId,
        holdTokens: ["tok-a"],
      });

      // Tab B's hold must survive Tab A's deferred holds write and remain restorable.
      const restoredB = yield* storeB.restore({ token: "tok-b" });
      expect(restoredB.restored).toBe(true);
      expect(restoredB.entries.map((item) => item.commandId)).toEqual([entryB.commandId]);
    }),
  );

  it.effect.each(["both-active", "first-failed-before-unsettle"] as const)(
    "clears co-owned holds when unsettle succeeds for a suspended settle (%s)",
    (timing) =>
      Effect.gen(function* () {
        const storage = { value: null as string | null };
        const activeTokens = new Set<string>();
        const sharedHoldLock = {
          acquire: (token: string) =>
            Effect.sync(() => {
              activeTokens.add(token);
              return () => {
                activeTokens.delete(token);
              };
            }),
          isHeld: (hold: { readonly token: string }) =>
            Effect.sync(() => activeTokens.has(hold.token)),
        };
        const makeSharedStore = () =>
          makeThreadTriageOutboxStore(
            (next) =>
              Effect.sync(() => {
                storage.value = next(storage.value) ?? storage.value;
              }),
            { holdLock: sharedHoldLock },
          );
        const tabA = yield* makeHarness({ connected: false, store: makeSharedStore() });
        const tabB = yield* makeHarness({ connected: true, store: makeSharedStore() });
        const tabC = yield* makeHarness({ connected: true, store: makeSharedStore() });

        yield* tabA.commands.settle.run(tabA.registry, target);
        yield* tabA.reconnect("synchronizing");

        // Tab A suspends the queued settle under tok-a while promoting.
        const promoteA = yield* Effect.forkChild(
          Effect.exit(
            tabA.commands.setWorkflowListed.run(tabA.registry, {
              ...target,
              input: { ...target.input, listed: true },
            }),
          ),
          { startImmediately: true },
        );
        const reqA = yield* Queue.take(tabA.requests);

        // Tab B starts unsettle while only Tab A's hold exists (`entries` is empty).
        const unsettleB = yield* Effect.forkChild(tabB.commands.unsettle.run(tabB.registry, undo), {
          startImmediately: true,
        });
        const reqB = yield* Queue.take(tabB.requests);
        expect(reqB.command.type).toBe("thread.unsettle");

        // Tab C co-owns the same suspended settle under a distinct hold token.
        const promoteC = yield* Effect.forkChild(
          Effect.exit(
            tabC.commands.setWorkflowListed.run(tabC.registry, {
              ...target,
              input: { ...target.input, listed: true },
            }),
          ),
          { startImmediately: true },
        );
        const reqC = yield* Queue.take(tabC.requests);

        if (timing === "first-failed-before-unsettle") {
          yield* Deferred.fail(reqA.reply, new Error("First promotion failed"));
          expect((yield* Fiber.join(promoteA))._tag).toBe("Failure");
        }

        // Unsettle succeeds: every hold for the cancelled settle command must be cleared.
        yield* Deferred.succeed(reqB.reply, { sequence: 2 });
        yield* Fiber.join(unsettleB);

        if (timing === "both-active") {
          yield* Deferred.fail(reqA.reply, new Error("First promotion failed"));
          expect((yield* Fiber.join(promoteA))._tag).toBe("Failure");
        }
        yield* Deferred.fail(reqC.reply, new Error("Second promotion failed"));
        expect((yield* Fiber.join(promoteC))._tag).toBe("Failure");

        expect(yield* queued(tabC)).toEqual([]);
        expect(yield* tabC.store.listAbandonedHolds(ENVIRONMENT_ID)).toEqual([]);
        yield* expectNothingSent(tabC);
      }),
  );

  it.effect(
    "settleDecision clears co-owned holds by resolved commandId when only a hold token is passed",
    () =>
      Effect.gen(function* () {
        const storage = { value: null as string | null };
        const store = makeThreadTriageOutboxStore((next) =>
          Effect.sync(() => {
            storage.value = next(storage.value) ?? storage.value;
          }),
        );
        const entry1 = {
          environmentId: ENVIRONMENT_ID,
          threadId: THREAD_ID,
          commandId: CommandId.make("cmd-1"),
          action: { type: "settle" as const },
          queuedAt: NOW,
          seen: "seen-1",
        };
        yield* store.update(() => [entry1]);
        yield* store.suspend({
          environmentId: ENVIRONMENT_ID,
          threadId: THREAD_ID,
          actionTypes: ["settle"],
          token: "tok-1",
          suspendedAt: NOW,
        });
        yield* store.suspend({
          environmentId: ENVIRONMENT_ID,
          threadId: THREAD_ID,
          actionTypes: ["settle"],
          token: "tok-2",
          suspendedAt: NOW,
        });

        // A newer unrelated command on another thread (or later command on the same thread) stays intact.
        const entryOther = {
          environmentId: ENVIRONMENT_ID,
          threadId: ThreadId.make("thread-other"),
          commandId: CommandId.make("cmd-other"),
          action: { type: "settle" as const },
          queuedAt: NOW,
          seen: "seen-other",
        };
        yield* store.update(() => [entryOther]);
        yield* store.suspend({
          environmentId: ENVIRONMENT_ID,
          threadId: entryOther.threadId,
          actionTypes: ["settle"],
          token: "tok-other",
          suspendedAt: NOW,
        });

        // Pass only tok-1 with commandId undefined: tok-2 shares cmd-1 and must also be cleared.
        yield* store.settleDecision({
          environmentId: ENVIRONMENT_ID,
          threadId: THREAD_ID,
          holdTokens: ["tok-1"],
        });

        expect((yield* store.restore({ token: "tok-1" })).restored).toBe(false);
        expect((yield* store.restore({ token: "tok-2" })).restored).toBe(false);
        const restoredOther = yield* store.restore({ token: "tok-other" });
        expect(restoredOther.restored).toBe(true);
        expect(restoredOther.entries.map((item) => item.commandId)).toEqual([entryOther.commandId]);
      }),
  );

  it.effect.each(["promotion-succeeds", "promotion-fails"] as const)(
    "skips replaying an entry left in entries alongside an active hold (%s)",
    (outcome) =>
      Effect.gen(function* () {
        const entriesStorage = { value: null as string | null };
        const holdsStorage = new Map<string, string>();
        const activeTokens = new Set<string>();
        const sharedHoldLock = {
          acquire: (token: string) =>
            Effect.sync(() => {
              activeTokens.add(token);
              return () => {
                activeTokens.delete(token);
              };
            }),
          isHeld: (hold: { readonly token: string }) =>
            Effect.sync(() => activeTokens.has(hold.token)),
        };
        const makeSplitStore = (onAbandonedScan?: () => Effect.Effect<void>) => {
          const base = makeThreadTriageOutboxStore(
            (next) =>
              Effect.sync(() => {
                const updated = next(entriesStorage.value);
                if (updated !== null) entriesStorage.value = updated;
              }),
            {
              holds: {
                list: () => [...holdsStorage.values()],
                put: (token, value) => {
                  holdsStorage.set(token, value);
                },
                remove: (token) => {
                  holdsStorage.delete(token);
                },
              },
              holdLock: sharedHoldLock,
            },
          );
          if (onAbandonedScan === undefined) return base;
          return {
            ...base,
            listAbandonedHolds: (environmentId: EnvironmentId) =>
              base.listAbandonedHolds(environmentId).pipe(Effect.tap(() => onAbandonedScan())),
          };
        };
        const liveScanCompleted = yield* Deferred.make<void>();
        let watchLiveScan = false;
        const tabA = yield* makeHarness({
          connected: false,
          store: makeSplitStore(() =>
            watchLiveScan ? Deferred.succeed(liveScanCompleted, undefined) : Effect.void,
          ),
        });
        const tabB = yield* makeHarness({ connected: false, store: makeSplitStore() });
        yield* tabA.commands.settle.run(tabA.registry, target);
        const [entry] = yield* queued(tabA);
        const entriesBeforeSuspend = entriesStorage.value;
        yield* tabA.reconnect("synchronizing");

        const promote = yield* Effect.forkChild(
          Effect.exit(
            tabA.commands.setWorkflowListed.run(tabA.registry, {
              ...target,
              input: { ...target.input, listed: true },
            }),
          ),
          { startImmediately: true },
        );
        const promoteReq = yield* Queue.take(tabA.requests);
        expect(promoteReq.command.type).toBe("thread.workflow-listed.set");

        // Simulate a concurrent non-Web-Lock tab overwriting `entries` so the suspended command
        // still appears in `entries` while the promotion hold is active.
        entriesStorage.value = entriesBeforeSuspend;
        watchLiveScan = true;
        tabA.registry.set(tabA.statusAtom(ENVIRONMENT_ID), "live");
        yield* Deferred.await(liveScanCompleted);
        yield* tabB.reconnect();
        yield* expectNothingSent(tabB);

        if (outcome === "promotion-succeeds") {
          yield* Deferred.succeed(promoteReq.reply, { sequence: 2 });
          expect((yield* Fiber.join(promote))._tag).toBe("Success");
          expect(yield* queued(tabA)).toEqual([]);
          yield* expectNothingSent(tabA);
        } else {
          yield* Deferred.fail(promoteReq.reply, new Error("Promotion rejected"));
          expect((yield* Fiber.join(promote))._tag).toBe("Failure");
          const replayed = yield* Queue.take(tabA.requests);
          expect(replayed.command).toMatchObject({
            type: "thread.settle",
            commandId: entry!.commandId,
          });
          yield* Deferred.succeed(replayed.reply, { sequence: 2 });
          yield* nothingPending(tabA);
        }
      }),
  );

  it.effect(
    "filters entries by actionTypes in capturePending and clears holds raced during unsettle",
    () =>
      Effect.gen(function* () {
        const storage = { value: null as string | null };
        const activeTokens = new Set<string>();
        const sharedHoldLock = {
          acquire: (token: string) =>
            Effect.sync(() => {
              activeTokens.add(token);
              return () => {
                activeTokens.delete(token);
              };
            }),
          isHeld: (hold: { readonly token: string }) =>
            Effect.sync(() => activeTokens.has(hold.token)),
        };
        const makeSharedStore = () =>
          makeThreadTriageOutboxStore(
            (next) =>
              Effect.sync(() => {
                storage.value = next(storage.value) ?? storage.value;
              }),
            { holdLock: sharedHoldLock },
          );
        const store = makeSharedStore();
        const tabA = yield* makeHarness({ connected: false, store });
        const tabB = yield* makeHarness({ connected: true, store: makeSharedStore() });
        yield* tabA.commands.settle.run(tabA.registry, target);
        const [entry] = yield* queued(tabA);

        expect(
          (yield* store.capturePending({
            environmentId: ENVIRONMENT_ID,
            threadId: THREAD_ID,
            actionTypes: ["snooze"],
          })).commandId,
        ).toBeUndefined();
        expect(
          (yield* store.capturePending({
            environmentId: ENVIRONMENT_ID,
            threadId: THREAD_ID,
            actionTypes: ["settle"],
          })).commandId,
        ).toBe(entry!.commandId);

        // Simulate a non-Web-Lock concurrent promotion writing a hold for `entry` after
        // `cancelPending` removed it from `entries` and while `unsettle` is in flight.
        const unsettleB = yield* Effect.forkChild(tabB.commands.unsettle.run(tabB.registry, undo), {
          startImmediately: true,
        });
        const reqB = yield* Queue.take(tabB.requests);
        expect(reqB.command.type).toBe("thread.unsettle");

        const staleHold = {
          token: "tok-raced",
          entry: { ...entry!, queuedAt: DateTime.formatIso(entry!.queuedAt) },
          suspendedAt: DateTime.formatIso(NOW),
        };
        storage.value = JSON.stringify({ entries: [], holds: [staleHold] });

        yield* Deferred.succeed(reqB.reply, { sequence: 2 });
        yield* Fiber.join(unsettleB);

        expect((yield* store.restore({ token: "tok-raced" })).restored).toBe(false);
        expect(yield* queued(tabB)).toEqual([]);
      }),
  );

  it.effect(
    "backs off when a live hold lock repeatedly reports a zero recheck delay and recovers once released",
    () =>
      Effect.gen(function* () {
        const storage = { value: null as string | null };
        const clock = yield* Clock.Clock;
        const hiddenThread = {
          ...SNAPSHOT.threads[0]!,
          lineage: { ...SNAPSHOT.threads[0]!.lineage, workflowStep: true },
        };
        const before = yield* makeHarness({ connected: false, storage, clock });
        before.registry.set(before.snapshotAtom(ENVIRONMENT_ID), {
          ...SNAPSHOT,
          threads: [hiddenThread],
        });
        yield* before.commands.settle.run(before.registry, target);
        const [entry] = yield* queued(before);
        yield* before.reconnect("synchronizing");
        yield* Effect.forkChild(
          before.commands.setWorkflowListed.run(before.registry, {
            ...target,
            input: { ...target.input, listed: true },
          }),
          { startImmediately: true },
        );
        yield* Queue.take(before.requests);

        let held = true;
        let checks = 0;
        const backedOff = yield* Deferred.make<void>();
        const restartedStore = makeThreadTriageOutboxStore(
          (next) =>
            Effect.sync(() => {
              storage.value = next(storage.value) ?? storage.value;
            }),
          {
            holdLock: {
              acquire: () => Effect.succeed(() => undefined),
              isHeld: () => Effect.sync(() => held),
              nextRecheckDelayMs: () =>
                Effect.sync(() => {
                  checks += 1;
                  return 0;
                }).pipe(
                  Effect.tap(() =>
                    checks >= 2 ? Deferred.succeed(backedOff, undefined) : Effect.void,
                  ),
                ),
            },
          },
        );
        const restarted = yield* makeHarness({ connected: false, store: restartedStore, clock });
        restarted.registry.set(restarted.snapshotAtom(ENVIRONMENT_ID), {
          ...SNAPSHOT,
          threads: [hiddenThread],
        });
        yield* restarted.reconnect();
        yield* Deferred.await(backedOff);
        // After the first immediate yield + zero-delay retry, replay sleeps instead of tight-spinning.
        expect(checks).toBe(2);

        held = false;
        yield* TestClock.adjust("2 seconds");
        const replayed = yield* Queue.take(restarted.requests);
        expect(replayed.command).toMatchObject({
          type: "thread.settle",
          commandId: entry!.commandId,
        });
        yield* Deferred.succeed(replayed.reply, { sequence: 2 });
        yield* nothingPending(restarted);
      }),
  );

  it.effect("suppresses stale snooze restore in pending pin Undo after promotion", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ connected: true });
      const key = scopedThreadKey({ environmentId: ENVIRONMENT_ID, threadId: THREAD_ID });
      const pendingUnpinPlan = ThreadUndo.planThreadUndo("unpin", {
        pinnedAt: "2026-01-01T00:00:00.000Z",
        pinOrderKey: "saved-pin",
        snoozedUntil: "2099-01-01T00:00:00.000Z",
      });
      const pinUndo = ThreadUndo.begin("pin", key);

      const promote = yield* Effect.forkChild(
        h.commands.setWorkflowListed.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: { threadId: THREAD_ID, listed: true },
        }),
        { startImmediately: true },
      );
      const request = yield* Queue.take(h.requests);
      yield* Deferred.succeed(request.reply, { sequence: 2 });
      yield* Fiber.join(promote);
      expect(pinUndo.isCurrent()).toBe(true);

      const pendingSteps: string[] = [];
      yield* Effect.promise(() =>
        ThreadUndo.executeThreadUndo(
          pendingUnpinPlan,
          async (step) => {
            pendingSteps.push(step.action);
            return true;
          },
          (result) => result,
          key,
        ),
      );
      expect(pendingSteps).toEqual(["pin"]);

      // A new unpin Undo planned after promotion still restores its saved snooze.
      const freshUnpinPlan = ThreadUndo.planThreadUndo("unpin", {
        pinnedAt: "2026-01-01T00:00:00.000Z",
        pinOrderKey: "saved-pin",
        snoozedUntil: "2099-01-01T00:00:00.000Z",
      });
      const freshSteps: string[] = [];
      yield* Effect.promise(() =>
        ThreadUndo.executeThreadUndo(
          freshUnpinPlan,
          async (step) => {
            freshSteps.push(step.action);
            return true;
          },
          (result) => result,
          key,
        ),
      );
      expect(freshSteps).toEqual(["pin", "snooze"]);
    }),
  );

  it.effect(
    "optimistically toggles workflow thread sidebar visibility and reconciles on reply",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ connected: true });
        const workflowThread = {
          ...SNAPSHOT.threads[0]!,
          workflowRun: {
            environmentId: ENVIRONMENT_ID,
            runId: "run-1",
            workflow: "triage",
            step: "fix",
          },
          lineage: { ...SNAPSHOT.threads[0]!.lineage, workflowStep: true },
        };
        h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), {
          ...SNAPSHOT,
          threads: [workflowThread],
        });
        const key = scopedThreadKey({ environmentId: ENVIRONMENT_ID, threadId: THREAD_ID });
        const pinUndo = ThreadUndo.begin("pin", key);
        const promoteSteps: string[] = [];
        let finishPromoteUnsettle!: () => void;
        const promoteUndo = ThreadUndo.executeThreadUndo(
          [
            { action: "unsettle" },
            { action: "pin", orderKey: "saved-pin" },
            { action: "snooze", snoozedUntil: "2099-01-01T00:00:00.000Z" },
          ],
          async (step) => {
            promoteSteps.push(step.action);
            if (step.action === "unsettle") {
              await new Promise<void>((resolve) => {
                finishPromoteUnsettle = resolve;
              });
            }
            return true;
          },
          (result) => result,
          key,
        );

        const promote = yield* Effect.forkChild(
          h.commands.setWorkflowListed.run(h.registry, {
            environmentId: ENVIRONMENT_ID,
            input: { threadId: THREAD_ID, listed: true },
          }),
          { startImmediately: true },
        );
        const request = yield* Queue.take(h.requests);
        expect(request.command).toMatchObject({
          type: "thread.workflow-listed.set",
          threadId: THREAD_ID,
          listed: true,
        });
        expect(h.registry.get(h.visibleAtom)?.threads[0]?.lineage.workflowStep).toBeUndefined();
        expect(pinUndo.isCurrent()).toBe(true);

        const { workflowStep: _workflowStep, ...listedLineage } = workflowThread.lineage;
        h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), {
          ...SNAPSHOT,
          snapshotSequence: 2,
          threads: [{ ...workflowThread, lineage: listedLineage }],
        });
        yield* Deferred.succeed(request.reply, { sequence: 2 });
        yield* Fiber.join(promote);
        expect(h.registry.get(h.visibleAtom)?.threads[0]?.lineage.workflowStep).toBeUndefined();
        finishPromoteUnsettle();
        yield* Effect.promise(() => promoteUndo);
        expect(promoteSteps).toEqual(["unsettle", "pin"]);

        const steps: string[] = [];
        let finishUnsettle!: () => void;
        const undo = ThreadUndo.executeThreadUndo(
          [{ action: "unsettle" }, { action: "pin" }],
          async (step) => {
            steps.push(step.action);
            if (step.action === "unsettle") {
              await new Promise<void>((resolve) => {
                finishUnsettle = resolve;
              });
            }
            return true;
          },
          (result) => result,
          key,
        );
        const hide = yield* Effect.forkChild(
          h.commands.setWorkflowListed.run(h.registry, {
            environmentId: ENVIRONMENT_ID,
            input: { threadId: THREAD_ID, listed: false },
          }),
          { startImmediately: true },
        );
        const hideRequest = yield* Queue.take(h.requests);
        expect(hideRequest.command).toMatchObject({
          type: "thread.workflow-listed.set",
          threadId: THREAD_ID,
          listed: false,
        });
        expect(h.registry.get(h.visibleAtom)?.threads[0]?.lineage.workflowStep).toBe(true);
        expect(pinUndo.isCurrent()).toBe(false);
        finishUnsettle();
        yield* Effect.promise(() => undo);
        expect(steps).toEqual(["unsettle"]);

        h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), {
          ...SNAPSHOT,
          snapshotSequence: 3,
          threads: [workflowThread],
        });
        yield* Deferred.succeed(hideRequest.reply, { sequence: 3 });
        yield* Fiber.join(hide);
        expect(h.registry.get(h.visibleAtom)?.threads[0]?.lineage.workflowStep).toBe(true);
      }),
  );

  it.effect(
    "applies optimistic workflow hide updates to family rows omitted from the shell until the shell catches up",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ connected: true });
        const omittedWorkflowThread = {
          ...SNAPSHOT.threads[0]!,
          workflowRun: {
            environmentId: ENVIRONMENT_ID,
            runId: "run-1",
            workflow: "triage",
            step: "fix",
          },
          settledOverride: "settled" as const,
          settledAt: DateTime.makeUnsafe("2026-08-01T00:00:00.000Z"),
        };
        // Shell snapshot omits the older-settled promoted workflow thread.
        h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), {
          ...SNAPSHOT,
          snapshotSequence: 1,
          threads: [],
        });
        const pendingUpdatesAtom = h.commands.pendingThreadUpdatesAtom(ENVIRONMENT_ID, THREAD_ID);
        expect(h.registry.get(pendingUpdatesAtom)).toEqual([]);

        const hide = yield* Effect.forkChild(
          h.commands.setWorkflowListed.run(h.registry, {
            environmentId: ENVIRONMENT_ID,
            input: { threadId: THREAD_ID, listed: false },
          }),
          { startImmediately: true },
        );
        const request = yield* Queue.take(h.requests);
        expect(request.command).toMatchObject({
          type: "thread.workflow-listed.set",
          threadId: THREAD_ID,
          listed: false,
        });
        // Optimistic update flips the family row immediately while in flight.
        expect(
          applyOptimisticThreadUpdates(omittedWorkflowThread, h.registry.get(pendingUpdatesAtom))
            ?.lineage.workflowStep,
        ).toBe(true);

        // Reply arrives before the shell stream delta: keep the optimistic state so label never flickers back.
        yield* Deferred.succeed(request.reply, { sequence: 2 });
        yield* Fiber.join(hide);
        expect(
          applyOptimisticThreadUpdates(omittedWorkflowThread, h.registry.get(pendingUpdatesAtom))
            ?.lineage.workflowStep,
        ).toBe(true);

        // Once the shell stream delivers the updated row at sequence 2, pending updates clear.
        h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), {
          ...SNAPSHOT,
          snapshotSequence: 2,
          threads: [
            {
              ...omittedWorkflowThread,
              lineage: { ...omittedWorkflowThread.lineage, workflowStep: true },
            },
          ],
        });
        expect(h.registry.get(pendingUpdatesAtom)).toEqual([]);

        // Failed commands roll back pending updates immediately.
        h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), {
          ...SNAPSHOT,
          snapshotSequence: 2,
          threads: [],
        });
        const failingHide = yield* Effect.forkChild(
          Effect.exit(
            h.commands.setWorkflowListed.run(h.registry, {
              environmentId: ENVIRONMENT_ID,
              input: { threadId: THREAD_ID, listed: false },
            }),
          ),
          { startImmediately: true },
        );
        const failRequest = yield* Queue.take(h.requests);
        expect(h.registry.get(pendingUpdatesAtom)).toHaveLength(1);
        yield* Deferred.fail(failRequest.reply, new Error("rejected"));
        expect(Exit.isFailure(yield* Fiber.join(failingHide))).toBe(true);
        expect(h.registry.get(pendingUpdatesAtom)).toEqual([]);
      }),
  );
});
