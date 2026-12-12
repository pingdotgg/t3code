import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderTurnId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  type LaunchFenceHold,
  type OrchestrationV2Command,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

import { LaunchFence } from "../launchFence/LaunchFence.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5" };
const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("The admission tests stop before provider execution"),
};

const closed = { state: "closed" } satisfies LaunchFenceHold;
const layerDatabase = SqlitePersistence.layerMemory;
const layerStores = Layer.mergeAll(
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  CommandReceiptStore.layer,
).pipe(Layer.provide(layerDatabase));
const layerReplay = ProviderReplayHarness.layerWithRegistry(
  { name: "launch-fence-admission" },
  ProviderAdapterRegistry.layerFromAdapters([adapter]),
  { databaseLayer: layerDatabase, runEffectWorker: false },
);

const createThread = (threadId: ThreadId) =>
  ({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId: ProjectId.make("project:launch-fence-admission"),
    title: "Fence test",
    modelSelection,
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  }) as const;

type MessageDispatch = Extract<OrchestrationV2Command, { type: "message.dispatch" }>;
const send = (
  threadId: ThreadId,
  text: string,
  dispatchMode: MessageDispatch["dispatchMode"] = { type: "start_immediately" },
): MessageDispatch => ({
  type: "message.dispatch",
  commandId: CommandId.make(`send:${text}`),
  threadId,
  messageId: MessageId.make(`message:${text}`),
  text,
  attachments: [],
  dispatchMode,
  createdBy: "user",
  creationSource: "web",
});

const withFence = Effect.fn("LaunchFenceAdmission.withFence")(function* <A, E, R>(
  test: (hold: Ref.Ref<LaunchFenceHold | null>) => Effect.Effect<A, E, R>,
) {
  const hold = yield* Ref.make<LaunchFenceHold | null>(null);
  const layer = Layer.merge(
    layerStores,
    layerReplay.pipe(
      Layer.provide(Layer.succeed(LaunchFence, { enforced: false, read: Ref.get(hold) })),
    ),
  );
  return yield* test(hold).pipe(Effect.provide(layer));
});

const assertUncommitted = Effect.fn("LaunchFenceAdmission.assertUncommitted")(function* (
  commandId: CommandId,
) {
  const sink = yield* EventSink.EventSinkV2;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  assert.deepEqual(yield* sink.readByCommandId({ commandId }).pipe(Stream.runCollect), []);
  assert.deepEqual(yield* receipts.getByCommandId(commandId), Option.none());
  assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
});

const liveTurn = Effect.fn("LaunchFenceAdmission.liveTurn")(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  yield* orchestrator.dispatch(createThread(threadId));
  yield* orchestrator.dispatch(send(threadId, "active"));
  const projection = yield* orchestrator.getThreadProjection(threadId);
  const run = projection.runs[0]!;
  const attempt = projection.attempts[0]!;
  const providerThread = projection.providerThreads[0]!;
  const sessionId = providerThread.providerSessionId!;
  const turnId = ProviderTurnId.make("provider-turn:live");
  const now = yield* DateTime.now;
  const providerSession = {
    id: sessionId,
    driver,
    providerInstanceId: instanceId,
    status: "ready",
    cwd: "/workspace",
    model: modelSelection.model,
    capabilities: CodexProviderCapabilitiesV2,
    createdAt: now,
    updatedAt: now,
    lastError: null,
  } as const;
  yield* projections.apply({
    id: EventId.make("event:live-session"),
    type: "provider-session.attached",
    threadId,
    occurredAt: now,
    payload: providerSession,
  });
  yield* projections.apply({
    id: EventId.make("event:live-turn"),
    type: "provider-turn.updated",
    threadId,
    runId: run.id,
    occurredAt: now,
    payload: {
      id: turnId,
      providerThreadId: providerThread.id,
      nodeId: run.rootNodeId!,
      runAttemptId: attempt.id,
      nativeTurnRef: { driver, nativeId: "live", strength: "strong" },
      ordinal: 1,
      status: "running",
      startedAt: now,
      completedAt: null,
    },
  });
  yield* projections.apply({
    id: EventId.make("event:live-run"),
    type: "run.updated",
    threadId,
    runId: run.id,
    occurredAt: now,
    payload: { ...run, status: "running", startedAt: now },
  });
  return { run, providerSession, turnId };
});

const holds: ReadonlyArray<LaunchFenceHold> = [
  closed,
  { state: "stale" },
  { state: "unreadable", reason: "the file is empty" },
];

it.effect.each(holds)(
  "refuses concurrent copies of a send when the fence is $state and accepts the same ID after release",
  (held) =>
    withFence((hold) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("thread:send");
        yield* orchestrator.dispatch(createThread(threadId));
        const command = send(threadId, "first");
        const before = yield* orchestrator.getThreadEventSequence(threadId);
        yield* Ref.set(hold, held);
        const refused = yield* Effect.all(
          [
            orchestrator.dispatch(command).pipe(Effect.flip),
            orchestrator.dispatch(command).pipe(Effect.flip),
          ],
          { concurrency: 2 },
        );
        for (const error of refused) {
          assert.equal(error._tag, "LaunchFenceHeldError");
          if (error._tag === "LaunchFenceHeldError") assert.deepEqual(error.hold, held);
        }
        assert.equal(yield* orchestrator.getThreadEventSequence(threadId), before);
        yield* assertUncommitted(command.commandId);

        yield* Ref.set(hold, null);
        const accepted = yield* orchestrator.dispatch(command);
        assert.lengthOf(
          accepted.storedEvents.filter(({ event }) => event.type === "run.created"),
          1,
        );
        assert.deepEqual(
          (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs.map((run) => run.status),
          ["starting"],
        );

        yield* Ref.set(hold, held);
        const replay = yield* orchestrator.dispatch(command);
        assert.isTrue(replay.replayed);
        assert.equal(replay.sequence, accepted.sequence);
        assert.equal(yield* orchestrator.getThreadEventSequence(threadId), accepted.sequence);
      }),
    ),
);

it.effect("refuses an atomic thread create with its first message", () =>
  withFence((hold) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:atomic");
      const command = {
        ...createThread(threadId),
        initialMessage: {
          messageId: MessageId.make("message:atomic"),
          text: "Start",
          attachments: [],
        },
      };
      yield* Ref.set(hold, closed);
      assert.equal(
        (yield* orchestrator.dispatch(command).pipe(Effect.flip))._tag,
        "LaunchFenceHeldError",
      );
      assert.isNull(yield* orchestrator.getThreadShell(threadId));
      yield* assertUncommitted(command.commandId);

      yield* Ref.set(hold, null);
      const accepted = yield* orchestrator.dispatch(command);
      assert.includeMembers(
        accepted.storedEvents.map(({ event }) => event.type),
        ["thread.created", "run.created"],
      );
    }),
  ),
);

it.effect("retries a refused scheduled dispatch without releasing a held follow-up", () =>
  withFence((hold) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:scheduled");
      const scheduledTaskId = ScheduledTaskId.make("task:scheduled");
      yield* orchestrator.dispatch(createThread(threadId));
      yield* orchestrator.dispatch(send(threadId, "active"));
      yield* orchestrator.dispatch(send(threadId, "follow-up", { type: "queue_after_active" }));
      const [active, queued] = (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs;
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:scheduled-active-completed"),
        type: "run.updated",
        threadId,
        runId: active!.id,
        occurredAt: now,
        payload: { ...active!, status: "completed", completedAt: now },
      });
      const heldFollowUp = { ...queued!, queueHeld: true as const };
      yield* projections.apply({
        id: EventId.make("event:scheduled-follow-up-held"),
        type: "run.updated",
        threadId,
        runId: heldFollowUp.id,
        occurredAt: now,
        payload: heldFollowUp,
      });
      const command = {
        ...send(threadId, "scheduled-prompt", { type: "queue_after_active" }),
        scheduledTaskId,
      };

      yield* Ref.set(hold, closed);
      assert.equal(
        (yield* orchestrator.dispatch(command).pipe(Effect.flip))._tag,
        "LaunchFenceHeldError",
      );
      yield* assertUncommitted(command.commandId);

      yield* Ref.set(hold, null);
      const accepted = yield* orchestrator.dispatch(command);
      const { messages, runs } = yield* orchestrator.getThreadRecords(threadId, [
        "messages",
        "runs",
      ]);
      assert.deepEqual(runs[1], heldFollowUp);
      assert.deepEqual(
        runs.map(({ status }) => status),
        ["completed", "queued", "starting"],
      );
      assert.equal(
        messages.find(({ id }) => id === command.messageId)?.scheduledTaskId,
        scheduledTaskId,
      );
      assert.equal((yield* orchestrator.dispatch(command)).sequence, accepted.sequence);
      assert.equal(yield* orchestrator.getThreadEventSequence(threadId), accepted.sequence);
    }),
  ),
);

it.effect("reads the fence after a blocked launch acquires the thread lock", () =>
  withFence((hold) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const threadId = ThreadId.make("thread:blocked");
      yield* orchestrator.dispatch(createThread(threadId));
      const command = send(threadId, "blocked", { type: "defer_start" });
      const fiber = yield* executor.withLock(
        threadId,
        Effect.gen(function* () {
          const pending = yield* orchestrator
            .dispatch(command)
            .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
          yield* Ref.set(hold, closed);
          return pending;
        }),
      );
      assert.equal((yield* Fiber.join(fiber))._tag, "LaunchFenceHeldError");
      yield* assertUncommitted(command.commandId);
    }),
  ),
);

it.effect.each(["start_immediately", "queue_after_active", "steer_active"] as const)(
  "refuses a %s submission that would create a queued run behind a starting run",
  (type) =>
    withFence((hold) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("thread:busy");
        yield* orchestrator.dispatch(createThread(threadId));
        yield* orchestrator.dispatch(send(threadId, "busy"));
        const run = (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs[0]!;
        const command = send(
          threadId,
          "follow-up",
          type === "steer_active"
            ? {
                type,
                targetRunId: run.id,
              }
            : { type },
        );
        yield* Ref.set(hold, closed);
        assert.equal(
          (yield* orchestrator.dispatch(command).pipe(Effect.flip))._tag,
          "LaunchFenceHeldError",
        );
        yield* assertUncommitted(command.commandId);
        assert.deepEqual((yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs, [run]);
      }),
    ),
);

it.effect("accepts a live steer and refuses a restart that would add only a run attempt", () =>
  withFence((hold) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:steer");
      const { run, providerSession, turnId } = yield* liveTurn(threadId);
      using _session = vi.spyOn(sessions, "get").mockReturnValue(
        Effect.succeedSome({
          providerSession,
        } as ProviderAdapter.ProviderAdapterV2SessionRuntime),
      );
      yield* Ref.set(hold, closed);

      const steer = send(threadId, "steer", { type: "steer_active", targetRunId: run.id });
      yield* orchestrator.dispatch(steer);
      assert.deepEqual(
        (yield* outbox.listByCommandId(steer.commandId)).map(({ request }) =>
          request.type === "provider-turn.steer" ? request.providerTurnId : request.type,
        ),
        [turnId],
      );

      const restart = send(threadId, "restart", { type: "restart_active", targetRunId: run.id });
      assert.equal(
        (yield* orchestrator.dispatch(restart).pipe(Effect.flip))._tag,
        "LaunchFenceHeldError",
      );
      yield* assertUncommitted(restart.commandId);
      const state = yield* orchestrator.getThreadRecords(threadId, ["runs", "attempts"]);
      assert.lengthOf(state.attempts, 1);
      assert.equal(state.runs[0]?.status, "running");

      yield* Ref.set(hold, null);
      const accepted = yield* orchestrator.dispatch(restart);
      const types = accepted.storedEvents.map(({ event }) => event.type);
      assert.include(types, "run-attempt.created");
      assert.notInclude(types, "run.created");
    }),
  ),
);

it.effect("accepts an approval answer while held", () =>
  withFence((hold) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:approval");
      const { run, providerSession, turnId } = yield* liveTurn(threadId);
      const requestId = RuntimeRequestId.make("request:approval");
      yield* projections.apply({
        id: EventId.make("event:approval"),
        type: "runtime-request.updated",
        threadId,
        runId: run.id,
        occurredAt: yield* DateTime.now,
        payload: {
          id: requestId,
          nodeId: run.rootNodeId!,
          providerTurnId: turnId,
          nativeRequestRef: null,
          kind: "command",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: providerSession.id },
          createdAt: yield* DateTime.now,
          resolvedAt: null,
        },
      });
      yield* Ref.set(hold, closed);
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer-approval"),
        threadId,
        requestId,
        decision: "accept",
      });
      assert.equal((yield* projections.getRuntimeRequest(threadId, requestId))?.status, "resolved");
    }),
  ),
);

it.effect.each(["run.interrupt", "thread.stop"] as const)("accepts %s while held", (type) =>
  withFence((hold) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:stop");
      yield* orchestrator.dispatch(createThread(threadId));
      yield* orchestrator.dispatch(send(threadId, "to-stop"));
      const [run] = (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs;
      yield* Ref.set(hold, closed);
      const base = { commandId: CommandId.make("stop"), threadId };
      yield* orchestrator.dispatch(
        type === "run.interrupt" ? { ...base, type, runId: run!.id } : { ...base, type },
      );
      assert.equal(
        (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs[0]?.status,
        "interrupted",
      );
    }),
  ),
);

it.effect("accepts an automatic interrupt that reaches an already settled run while held", () =>
  withFence((hold) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:interrupt-settled");
      yield* orchestrator.dispatch(createThread(threadId));
      yield* orchestrator.dispatch(send(threadId, "settle-before-interrupt"));
      const [run] = (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs;
      const interrupt = {
        type: "run.interrupt",
        commandId: CommandId.make("interrupt-first"),
        threadId,
        runId: run!.id,
      } as const;
      const before = yield* orchestrator.dispatch(interrupt);
      yield* Ref.set(hold, closed);
      const result = yield* orchestrator.dispatch({
        ...interrupt,
        commandId: CommandId.make("interrupt-settled"),
        allowAlreadySettled: true,
      });
      assert.deepEqual(result.storedEvents, []);
      assert.equal(result.sequence, before.sequence);
      assert.equal(
        (yield* orchestrator
          .dispatch({
            ...interrupt,
            commandId: CommandId.make("interrupt-strict"),
          })
          .pipe(Effect.flip))._tag,
        "OrchestratorDispatchError",
      );
    }),
  ),
);

it.effect("accepts the edit and cancellation of a queued run while held", () =>
  withFence((hold) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:edit-and-cancel");
      yield* orchestrator.dispatch(createThread(threadId));
      yield* orchestrator.dispatch(send(threadId, "active"));
      yield* orchestrator.dispatch(send(threadId, "waiting", { type: "queue_after_active" }));
      const queued = (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs[1]!;
      yield* Ref.set(hold, closed);

      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("edit"),
        threadId,
        runId: queued.id,
        text: "Edited",
      });
      const afterEdit = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        afterEdit.messages.find((message) => message.id === queued.userMessageId)?.text,
        "Edited",
      );
      assert.equal(afterEdit.runs.find((run) => run.id === queued.id)?.status, "queued");

      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("cancel"),
        threadId,
        runId: queued.id,
      });
      assert.equal(
        (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs[1]?.status,
        "cancelled",
      );
      yield* Ref.set(hold, null);
      yield* orchestrator.resumeQueuedRuns;
      assert.equal(
        (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs[1]?.status,
        "cancelled",
      );
    }),
  ),
);

it.effect("accepts a thread create without a message while held", () =>
  withFence((hold) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:empty");
      yield* Ref.set(hold, closed);
      const accepted = yield* orchestrator.dispatch(createThread(threadId));
      assert.deepEqual(
        accepted.storedEvents.map(({ event }) => event.type),
        ["thread.created"],
      );
      assert.deepEqual((yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs, []);
    }),
  ),
);

it.effect("accepts a fork while held", () =>
  withFence((hold) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sourceThreadId = ThreadId.make("thread:source");
      const targetThreadId = ThreadId.make("thread:fork");
      yield* orchestrator.dispatch(createThread(sourceThreadId));
      yield* Ref.set(hold, closed);
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("fork"),
        sourceThreadId,
        targetThreadId,
        sourcePoint: { type: "latest_stable" },
        sideChat: true,
        createdBy: "user",
        creationSource: "web",
      });
      const fork = yield* orchestrator.getThreadRecords(targetThreadId, ["runs"]);
      assert.equal(fork.thread.id, targetThreadId);
      assert.equal(fork.thread.lineage?.parentThreadId, sourceThreadId);
      assert.deepEqual(fork.runs, []);
    }),
  ),
);

it.effect("accepts a rollback while held", () =>
  withFence((hold) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:rollback");
      yield* orchestrator.dispatch(createThread(threadId));
      yield* orchestrator.dispatch(send(threadId, "checkpoint"));
      const scope = (yield* orchestrator.getThreadProjection(threadId)).checkpointScopes[0]!;
      const checkpointId = CheckpointId.make("checkpoint:ready");
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:checkpoint-ready"),
        type: "checkpoint.captured",
        threadId,
        occurredAt: now,
        payload: {
          id: checkpointId,
          threadId,
          scopeId: scope.id,
          runId: null,
          nodeId: scope.nodeId,
          parentCheckpointId: null,
          ordinalWithinScope: 0,
          appRunOrdinal: null,
          ref: CheckpointRef.make("refs/t3/fence-rollback"),
          status: "ready",
          files: [],
          capturedAt: now,
        },
      });

      yield* Ref.set(hold, closed);
      const commandId = CommandId.make("rollback");
      const accepted = yield* orchestrator.dispatch({
        type: "checkpoint.rollback",
        commandId,
        threadId,
        checkpointId,
        scopeId: scope.id,
        restoreFiles: false,
      });
      assert.include(
        accepted.storedEvents.map(({ event }) => event.type),
        "checkpoint.rollback-requested",
      );
      assert.deepEqual(
        (yield* outbox.listByCommandId(commandId)).map(({ request }) => request.type),
        ["provider-thread.rollback"],
      );
    }),
  ),
);

it.effect("leaves an eligible run queued across recovery attempts until release", () =>
  withFence((hold) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:queue");
      yield* orchestrator.dispatch(createThread(threadId));
      yield* orchestrator.dispatch(send(threadId, "active"));
      yield* orchestrator.dispatch(send(threadId, "waiting", { type: "queue_after_active" }));
      const [active, queued] = (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs;
      const now = yield* DateTime.now;
      yield* Ref.set(hold, closed);
      yield* projections.apply({
        id: EventId.make("event:active-completed"),
        type: "run.updated",
        threadId,
        runId: active!.id,
        occurredAt: now,
        payload: { ...active!, status: "completed", completedAt: now },
      });

      const startId = CommandId.make(`command:system:start-queued:${queued!.id}`);
      const start = {
        type: "queued-run.start",
        commandId: CommandId.make("start-waiting"),
        threadId,
        runId: queued!.id,
      } as const;
      for (const held of holds) {
        yield* Ref.set(hold, held);
        yield* orchestrator.resumeQueuedRuns;
        assert.deepEqual(
          (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs[1],
          queued,
        );
      }
      yield* Ref.set(hold, closed);
      yield* orchestrator.dispatch(start);
      assert.equal(
        (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs[1]?.status,
        "queued",
      );
      assert.deepEqual(yield* outbox.listByCommandId(startId), []);

      yield* Ref.set(hold, null);
      yield* orchestrator.resumeQueuedRuns;
      yield* orchestrator.resumeQueuedRuns;
      assert.equal(
        (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs[1]?.status,
        "starting",
      );
      assert.deepEqual(
        (yield* outbox.listByCommandId(startId)).map(({ request }) => request),
        [{ type: "provider-turn.start", runId: queued!.id }],
      );
    }),
  ),
);

it.effect.each([
  ...holds.map((held) => ({ name: held.state, held, retry: false })),
  { name: "open", held: null, retry: false },
  { name: "closed after preparation retry", held: closed, retry: true },
])("releases a prepared run with the fence $name", ({ held, retry }) =>
  withFence((hold) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:prepared");
      yield* orchestrator.dispatch(createThread(threadId));
      yield* orchestrator.dispatch(
        send(threadId, "prepare", {
          type: "defer_start",
          workspaceStrategy: {
            type: "existing_worktree",
            worktreePath: "/workspace",
            branch: "feature",
          },
        }),
      );
      const [prepared] = (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs;
      const runId = prepared!.id;
      const hasLaterMessage = held !== null && !retry;
      if (hasLaterMessage) {
        yield* orchestrator.dispatch(send(threadId, "next", { type: "queue_after_active" }));
      }
      if (retry) {
        yield* orchestrator.dispatch({
          type: "prepared-run.fail",
          commandId: CommandId.make("preparation-failed"),
          threadId,
          runId,
          failure: {
            class: "validation_error",
            message: "Setup failed",
            code: null,
            retryable: true,
          },
        });
        yield* Ref.set(hold, closed);
        const retryId = CommandId.make("preparation-retry");
        yield* orchestrator.dispatch({
          type: "prepared-run.retry",
          commandId: retryId,
          threadId,
          runId,
        });
        assert.equal(
          (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs[0]?.status,
          "preparing",
        );
        assert.deepEqual(yield* outbox.listByCommandId(retryId), []);
      }
      yield* Ref.set(hold, held);
      const commandId = CommandId.make("preparation-release");
      const release = { type: "prepared-run.release", commandId, threadId, runId } as const;
      yield* orchestrator.dispatch(release);
      const replay = yield* orchestrator.dispatch(release);
      assert.isTrue(replay.replayed);
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        projection.turnItems.find((item) => item.type === "command_execution")?.status,
        "completed",
      );
      assert.equal(projection.attempts[0]?.status, "pending");
      if (held === null) {
        assert.equal(projection.runs[0]?.status, "starting");
        assert.deepEqual(
          (yield* outbox.listByCommandId(commandId)).map(({ request }) => request),
          [{ type: "provider-turn.start", runId }],
        );
        return;
      }
      assert.equal(projection.runs[0]?.status, "queued");
      assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
      yield* orchestrator.resumeQueuedRuns;
      assert.equal(
        (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs[0]?.status,
        "queued",
      );

      yield* Ref.set(hold, null);
      yield* orchestrator.resumeQueuedRuns;
      assert.deepEqual(
        (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs.map((run) => run.status),
        hasLaterMessage ? ["starting", "queued"] : ["starting"],
      );
      const startId = CommandId.make(`command:system:start-queued:${runId}`);
      assert.deepEqual(
        (yield* outbox.listByCommandId(startId)).map(({ request }) => request),
        [{ type: "provider-turn.start", runId }],
      );
    }),
  ),
);

it.effect("starts a prepared run when the fence opens before its queued state commits", () =>
  withFence((hold) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:prepared-during-release");
      yield* orchestrator.dispatch(createThread(threadId));
      yield* orchestrator.dispatch(send(threadId, "prepare", { type: "defer_start" }));
      const runId = (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs[0]!.id;
      const commandId = CommandId.make("preparation-release");
      const commitCommand = sink.commitCommand;
      using _commit = vi
        .spyOn(sink, "commitCommand")
        .mockImplementation((input) =>
          input.commandId === commandId
            ? Ref.set(hold, null).pipe(
                Effect.andThen(orchestrator.resumeQueuedRuns.pipe(Effect.orDie)),
                Effect.andThen(commitCommand(input)),
              )
            : commitCommand(input),
        );

      yield* Ref.set(hold, closed);
      yield* orchestrator.dispatch({ type: "prepared-run.release", commandId, threadId, runId });
      assert.equal(
        (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs[0]?.status,
        "starting",
      );
      const startId = CommandId.make(`command:system:start-queued:${runId}`);
      assert.deepEqual(
        (yield* outbox.listByCommandId(startId)).map(({ request }) => request),
        [{ type: "provider-turn.start", runId }],
      );
    }),
  ),
);
