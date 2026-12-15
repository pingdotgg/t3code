import {
  CommandId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderInstanceId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Quiescence from "@t3tools/shared/Quiescence";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as Calls from "../../testkit/story/Calls.ts";
import { Provider, Story, Thread } from "../../testkit/story/Story.ts";
import * as StubAdapter from "../../testkit/story/StubAdapter.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

describe("Regressions: Settling a Thread With an Open Question or Approval", () => {
  const story = Story.make({ name: "thread-settle-open-question" });

  it.effect.each(["command", "user_input"] as const)(
    "stops a live turn waiting on a %s request and settles once the interrupt confirms",
    (kind) => {
      const t1 = Thread.ref(`settle-open-${kind}`);
      const requestId = `req-${kind}`;
      return story(
        Story.runningTurn(t1, "ask user"),
        Story.emit(
          kind === "command"
            ? Provider.approvalRequest(t1, { id: requestId })
            : Provider.userInputRequest(t1, { id: requestId, responseMode: "live" }),
        ),

        Story.when(Thread.settle(t1)),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.projection(t1, (p) => {
          assert.isNull(p.thread.settledAt);
          assert.isNotNull(p.thread.pendingSettlement);
          assert.isTrue(p.turnItems.some((item) => item.type === "run_interrupt_request"));
        }),

        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(t1)),
        Story.call(Provider.unloadThread, { threadId: t1 }),
        Story.succeed(Provider.unloadThread),

        Story.runs(t1, ["interrupted"]),
        Story.projection(t1, (p) => {
          assert.equal(
            p.runtimeRequests.find((request) => request.id === requestId)?.status,
            "cancelled",
          );
          assert.equal(p.thread.settledOverride, "settled");
          assert.isNotNull(p.thread.settledAt);
          assert.isNull(p.thread.pendingSettlement ?? null);
        }),
      );
    },
  );

  it.effect(
    "reuses pending settlement for a second settle with a different command id without duplicating Stop",
    () => {
      const t1 = Thread.ref("settle-duplicate-command-id");
      const requestId = "req-dup-settle";
      const firstCommandId = CommandId.make("settle-duplicate-command-id:first");
      const secondCommandId = CommandId.make("settle-duplicate-command-id:second");
      return story(
        Story.runningTurn(t1, "ask user"),
        Story.emit(Provider.approvalRequest(t1, { id: requestId })),

        Story.when(Thread.settle(t1, { commandId: firstCommandId })),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.when(Thread.settle(t1, { commandId: secondCommandId })),
        Story.when(Thread.settle(t1, { expectedLatestRunIndex: 0 })),
        Story.rejected("OrchestratorDispatchError", /is still running\. Stop it before settling/),
        Story.projection(t1, (p) => {
          assert.isNull(p.thread.settledAt);
          assert.equal(p.thread.pendingSettlement?.commandId, firstCommandId);
          assert.lengthOf(
            p.turnItems.filter((item) => item.type === "run_interrupt_request"),
            1,
          );
        }),

        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(t1)),
        Story.call(Provider.unloadThread, { threadId: t1 }),
        Story.succeed(Provider.unloadThread),

        Story.runs(t1, ["interrupted"]),
        Story.projection(t1, (p) => {
          assert.equal(
            p.runtimeRequests.find((request) => request.id === requestId)?.status,
            "cancelled",
          );
          assert.equal(p.thread.settledOverride, "settled");
          assert.isNotNull(p.thread.settledAt);
          assert.isNull(p.thread.pendingSettlement ?? null);
        }),

        Story.when(Thread.unsettle(t1)),
        Story.when(Thread.settle(t1, { commandId: secondCommandId })),
        Story.projection(t1, (p) => {
          assert.equal(p.thread.settledOverride, "active");
          assert.isNull(p.thread.settledAt);
        }),
      );
    },
  );

  it.effect(
    "waits for provider interrupt cleanup before settling when turnInterrupted arrives first",
    () => {
      const t1 = Thread.ref("settle-fast-interrupt");
      const requestId = "req-fast";
      return story(
        Story.runningTurn(t1, "ask user"),
        Story.emit(Provider.approvalRequest(t1, { id: requestId })),

        Story.when(Thread.settle(t1)),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.emit(Provider.turnInterrupted(t1)),
        Story.projection(t1, (p) => {
          assert.isNull(p.thread.settledAt);
          assert.isNotNull(p.thread.pendingSettlement);
        }),
        Story.succeed(Provider.interruptTurn),
        Story.call(Provider.unloadThread, { threadId: t1 }),
        Story.succeed(Provider.unloadThread),

        Story.runs(t1, ["interrupted"]),
        Story.projection(t1, (p) => {
          assert.equal(
            p.runtimeRequests.find((request) => request.id === requestId)?.status,
            "cancelled",
          );
          assert.equal(p.thread.settledOverride, "settled");
          assert.isNotNull(p.thread.settledAt);
          assert.isNull(p.thread.pendingSettlement ?? null);
        }),
      );
    },
  );

  it.effect(
    "waits for background-work cleanup from provider-turn.interrupt before settling",
    () => {
      const t1 = Thread.ref("settle-bg-cleanup");
      const requestId = "req-bg-cleanup";
      return story(
        Story.runningTurn(t1, "ask user"),
        Story.emit(Provider.approvalRequest(t1, { id: requestId })),
        Story.emit(Provider.backgroundTasks(t1, [{ taskId: "bg-agent", kind: "subagent" }])),

        Story.when(Thread.settle(t1)),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.emit(Provider.noWait(Provider.turnInterrupted(t1))),
        Story.projection(t1, (p) => {
          assert.isNull(p.thread.settledAt);
          assert.isNotNull(p.thread.pendingSettlement);
        }),
        Story.succeed(Provider.interruptTurn),
        Story.advance("2 seconds"),
        Story.call(Provider.unloadThread, { threadId: t1 }),
        Story.succeed(Provider.unloadThread),

        Story.runs(t1, ["interrupted"]),
        Story.projection(t1, (p) => {
          assert.equal(p.thread.settledOverride, "settled");
          assert.isNotNull(p.thread.settledAt);
          assert.isNull(p.thread.pendingSettlement ?? null);
          assert.isTrue(
            p.providerThreads.every((pt) => (pt.pendingBackgroundTasks ?? []).length === 0),
          );
        }),
      );
    },
  );

  it.effect("settles when an unconfirmed interrupt times out after 2 seconds", () => {
    const t1 = Thread.ref("settle-timeout-interrupt");
    const requestId = "req-timeout";
    return story(
      Story.runningTurn(t1, "ask user"),
      Story.emit(Provider.userInputRequest(t1, { id: requestId, responseMode: "live" })),

      Story.when(Thread.settle(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.advance("2 seconds"),
      Story.call(Provider.unloadThread, { threadId: t1 }),
      Story.succeed(Provider.unloadThread),

      Story.runs(t1, ["interrupted"]),
      Story.projection(t1, (p) => {
        assert.equal(
          p.runtimeRequests.find((request) => request.id === requestId)?.status,
          "cancelled",
        );
        assert.isNotNull(p.thread.settledAt);
      }),
    );
  });

  it.effect("refuses without stopping the turn when a user message is already queued", () => {
    const t1 = Thread.ref("settle-queued-refused");
    const requestId = "req-queued";
    return story(
      Story.runningTurn(t1, "work"),
      Story.emit(Provider.approvalRequest(t1, { id: requestId })),
      Story.when(Thread.queue(t1, "later")),

      Story.when(Thread.settle(t1)),
      Story.rejected("OrchestratorDispatchError", /is still running\. Stop it before settling/),

      Story.runs(t1, ["running", "queued"]),
      Story.projection(t1, (p) => {
        assert.isNull(p.thread.settledAt);
        assert.isNull(p.thread.pendingSettlement ?? null);
        assert.isFalse(p.turnItems.some((item) => item.type === "run_interrupt_request"));
        assert.equal(
          p.runtimeRequests.find((request) => request.id === requestId)?.status,
          "pending",
        );
      }),
    );
  });

  it.effect("never interrupts a turn for an agent's own guarded settle", () => {
    const t1 = Thread.ref("settle-agent-self-guard");
    const requestId = "req-agent-self";
    return story(
      Story.runningTurn(t1, "work"),
      Story.emit(Provider.userInputRequest(t1, { id: requestId, responseMode: "live" })),

      Story.when(Thread.settle(t1, { expectedLatestRunIndex: 0 })),
      Story.rejected("OrchestratorDispatchError", /is still running\. Stop it before settling/),

      Story.runs(t1, ["running"]),
      Story.projection(t1, (p) => {
        assert.isNull(p.thread.settledAt);
        assert.isNull(p.thread.pendingSettlement ?? null);
        assert.isFalse(p.turnItems.some((item) => item.type === "run_interrupt_request"));
        assert.equal(
          p.runtimeRequests.find((request) => request.id === requestId)?.status,
          "pending",
        );
      }),
    );
  });

  it.effect(
    "cancels an already-queued automatic run and settles once the interrupt finishes",
    () => {
      const t1 = Thread.ref("settle-existing-auto-queue");
      return story(
        Story.runningTurn(t1, "work"),
        Story.emit(Provider.approvalRequest(t1, { id: "req-auto-existing" })),
        Story.when(
          Thread.queue(t1, "scheduled-before-settle", {
            scheduledTaskId: ScheduledTaskId.make("schedule:existing"),
          }),
        ),

        Story.when(Thread.settle(t1)),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(t1)),
        Story.call(Provider.unloadThread, { threadId: t1 }),
        Story.succeed(Provider.unloadThread),

        Story.runs(t1, ["interrupted", "cancelled:held"]),
        Story.projection(t1, (p) => {
          assert.equal(p.thread.settledOverride, "settled");
          assert.isNotNull(p.thread.settledAt);
          assert.isNull(p.thread.pendingSettlement ?? null);
        }),
      );
    },
  );

  it.effect("skips the follow-up settle if a new automatic run arrives during the wait", () => {
    const t1 = Thread.ref("settle-raced-by-auto-arrival");
    return story(
      Story.runningTurn(t1, "work"),
      Story.emit(Provider.approvalRequest(t1, { id: "req-auto-arrival" })),

      Story.when(Thread.settle(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.when(
        Thread.queue(t1, "scheduled-during-wait", {
          scheduledTaskId: ScheduledTaskId.make("schedule:arrival"),
        }),
      ),

      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.turnStarts(t1, /scheduled-during-wait/),

      Story.runs(t1, ["interrupted", "running"]),
      Story.projection(t1, (p) => {
        assert.isNull(p.thread.settledAt);
        assert.isNull(p.thread.pendingSettlement ?? null);
      }),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect("skips the follow-up settle if another run arrives before the interrupt ends", () => {
    const t1 = Thread.ref("settle-raced-by-queue");
    return story(
      Story.runningTurn(t1, "work"),
      Story.emit(Provider.approvalRequest(t1, { id: "req-raced" })),

      Story.when(Thread.settle(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.when(Thread.queue(t1, "keep working")),

      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.turnStarts(t1, "keep working"),

      Story.runs(t1, ["interrupted", "running"]),
      Story.projection(t1, (p) => {
        assert.isNull(p.thread.settledAt);
        assert.isNull(p.thread.pendingSettlement ?? null);
      }),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect.each(["pin", "unsettle"] as const)(
    "aborts pending settlement when the user explicitly triggers thread.%s during the wait",
    (override) => {
      const t1 = Thread.ref(`settle-override-${override}`);
      return story(
        Story.runningTurn(t1, "ask user"),
        Story.emit(Provider.approvalRequest(t1, { id: `req-override-${override}` })),

        Story.when(Thread.settle(t1)),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.when(override === "pin" ? Thread.pin(t1) : Thread.unsettle(t1)),

        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(t1)),

        Story.runs(t1, ["interrupted"]),
        Story.projection(t1, (p) => {
          assert.isNull(p.thread.settledAt);
          assert.isNull(p.thread.pendingSettlement ?? null);
          if (override === "pin") {
            assert.isNotNull(p.thread.pinnedAt);
          } else {
            assert.equal(p.thread.settledOverride, "active");
          }
        }),
      );
    },
  );

  it.effect(
    "explicit thread.pin overrides pending settlement even when already pinned before settle",
    () => {
      const t1 = Thread.ref("settle-repin-during-wait");
      return story(
        Story.runningTurn(t1, "ask user"),
        Story.when(Thread.pin(t1)),
        Story.emit(Provider.approvalRequest(t1, { id: "req-repin" })),

        Story.when(Thread.settle(t1)),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.when(Thread.pin(t1)),

        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(t1)),

        Story.runs(t1, ["interrupted"]),
        Story.projection(t1, (p) => {
          assert.isNull(p.thread.settledAt);
          assert.isNotNull(p.thread.pinnedAt);
          assert.isNull(p.thread.pendingSettlement ?? null);
        }),
      );
    },
  );

  it.effect("allows a new Stop when settling again after clearing pending settlement", () => {
    const t1 = Thread.ref("settle-after-clear");
    const requestId = "req-after-clear";
    const firstCommandId = CommandId.make("settle-after-clear:first");
    const secondCommandId = CommandId.make("settle-after-clear:second");
    return story(
      Story.runningTurn(t1, "ask user"),
      Story.emit(Provider.approvalRequest(t1, { id: requestId })),

      Story.when(Thread.settle(t1, { commandId: firstCommandId })),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.when(Thread.unsettle(t1)),
      Story.when(Thread.settle(t1, { commandId: secondCommandId })),
      Story.projection(t1, (p) => {
        assert.isNull(p.thread.settledAt);
        assert.equal(p.thread.pendingSettlement?.commandId, secondCommandId);
      }),

      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.projection(t1, (p) => {
        assert.isNull(p.thread.settledAt);
        assert.equal(p.thread.pendingSettlement?.commandId, secondCommandId);
      }),
      Story.succeed(Provider.interruptTurn),
      Story.call(Provider.unloadThread, { threadId: t1 }),
      Story.succeed(Provider.unloadThread),

      Story.runs(t1, ["interrupted"]),
      Story.projection(t1, (p) => {
        assert.equal(
          p.runtimeRequests.find((request) => request.id === requestId)?.status,
          "cancelled",
        );
        assert.equal(p.thread.settledOverride, "settled");
        assert.isNotNull(p.thread.settledAt);
        assert.isNull(p.thread.pendingSettlement ?? null);
      }),
    );
  });

  it.effect(
    "recovers pending settlement on startup reconcile without repeating Stop and ignores replay afterwards",
    () => {
      const t1 = Thread.ref("settle-restart-reconcile");
      const settleCommandId = CommandId.make("settle-restart-reconcile:cmd");
      return story(
        Story.runningTurn(t1, "ask user"),
        Story.emit(Provider.approvalRequest(t1, { id: "req-restart" })),
        Story.when(
          Thread.queue(t1, "scheduled-before-restart", {
            scheduledTaskId: ScheduledTaskId.make("schedule:restart"),
          }),
        ),

        Story.when(Thread.settle(t1, { commandId: settleCommandId })),
        Story.call(Provider.interruptTurn, { threadId: t1 }),

        Story.reconcile("startup", { abortInFlightCalls: true }),

        Story.runs(t1, ["cancelled", "cancelled:held"]),
        Story.projection(t1, (p) => {
          assert.equal(p.thread.settledOverride, "settled");
          assert.isNotNull(p.thread.settledAt);
          assert.isNull(p.thread.pendingSettlement ?? null);
        }),

        // Replaying the original command id after unsettle must stay idempotent and never re-settle.
        Story.when(Thread.unsettle(t1)),
        Story.when(Thread.settle(t1, { commandId: settleCommandId })),
        Story.projection(t1, (p) => {
          assert.equal(p.thread.settledOverride, "active");
          assert.isNull(p.thread.settledAt);
        }),
      );
    },
  );

  it.effect(
    "does not settle on startup reconcile if thread.pin or thread.unsettle committed before the crash",
    () => {
      const t1 = Thread.ref("settle-restart-override");
      return story(
        Story.runningTurn(t1, "ask user"),
        Story.emit(Provider.approvalRequest(t1, { id: "req-restart-override" })),

        Story.when(Thread.settle(t1)),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.when(Thread.pin(t1)),

        Story.reconcile("startup", { abortInFlightCalls: true }),

        Story.runs(t1, ["cancelled"]),
        Story.projection(t1, (p) => {
          assert.isNull(p.thread.settledAt);
          assert.isNotNull(p.thread.pinnedAt);
          assert.isNull(p.thread.pendingSettlement ?? null);
        }),
      );
    },
  );

  it.effect("cancels a retained blocking request when settling an idle thread", () => {
    const t1 = Thread.ref("settle-idle-retained");
    const requestId = "req-retained";
    return story(
      Story.runningTurn(t1, "work"),
      Story.emit(Provider.approvalRequest(t1, { id: requestId })),
      Story.emit(Provider.turnCompleted(t1, { retainRequests: [requestId] })),

      Story.when(Thread.settle(t1)),
      Story.call(Provider.unloadThread, { threadId: t1 }),
      Story.succeed(Provider.unloadThread),

      Story.runs(t1, ["completed"]),
      Story.projection(t1, (p) => {
        assert.equal(
          p.runtimeRequests.find((request) => request.id === requestId)?.status,
          "cancelled",
        );
        assert.isNotNull(p.thread.settledAt);
      }),
    );
  });

  const makeHarnessRuntime = (
    name: string,
    databaseLayer: NonNullable<ProviderReplayHarness.ProviderReplayLayerOptions["databaseLayer"]>,
    scope: Scope.Closeable,
    options?: Pick<ProviderReplayHarness.ProviderReplayLayerOptions, "wrapProjectionStore">,
  ) =>
    Effect.gen(function* () {
      const sqlRuntime = yield* Layer.buildWithScope(databaseLayer, scope);
      const sharedDatabaseLayer = Layer.succeed(
        SqlClient.SqlClient,
        Context.get(sqlRuntime, SqlClient.SqlClient),
      );
      const quiescence = Quiescence.makeController();
      const calls = Calls.make(quiescence.tracker);
      const turns = new Map<ThreadId, StubAdapter.StubTurn>();
      const adapter = StubAdapter.make({ key: "codex", config: { driver: "codex" }, calls, turns });
      const runtime = yield* Layer.buildWithScope(
        Layer.merge(
          ProviderReplayHarness.layerWithRegistry(
            { name },
            ProviderAdapterRegistry.layerFromAdapters([adapter]),
            {
              databaseLayer: sharedDatabaseLayer,
              runEffectWorker: false,
              ...(options?.wrapProjectionStore === undefined
                ? {}
                : { wrapProjectionStore: options.wrapProjectionStore }),
              settings: {
                providerInstances: {
                  [adapter.instanceId]: { driver: adapter.driver, enabled: true },
                },
              },
            },
          ),
          CommandReceiptStore.layer.pipe(Layer.provide(sharedDatabaseLayer)),
        ).pipe(Layer.provide(Layer.succeed(Quiescence.Quiescence, quiescence.tracker))),
        scope,
      );
      return { runtime, calls, turns, adapter, quiescence };
    });

  const runOneWorkerTurnStart = (
    harness: {
      readonly runtime: Context.Context<
        EffectWorker.OrchestrationEffectWorkerV2 | Orchestrator.OrchestratorV2
      >;
      readonly calls: Calls.Calls;
      readonly quiescence: Quiescence.QuiescenceController;
    },
    scope: Scope.Closeable,
    threadId: ThreadId,
  ) =>
    Effect.gen(function* () {
      const worker = Context.get(harness.runtime, EffectWorker.OrchestrationEffectWorkerV2);
      const handoff = harness.quiescence.tracker.enqueue();
      const fiber = yield* Effect.forkIn(
        harness.quiescence.tracker
          .busy(Effect.sync(handoff).pipe(Effect.andThen(worker.runOnce())))
          .pipe(
            Effect.provideService(Quiescence.Quiescence, harness.quiescence.tracker),
            Effect.ensuring(Effect.sync(handoff)),
          ),
        scope,
      );
      yield* harness.quiescence.awaitIdle;
      yield* harness.calls.check(Provider.startTurn, { threadId });
      yield* harness.calls.answer(Provider.startTurn, () => Exit.succeed(undefined));
      yield* Fiber.join(fiber);
    });

  const runningProviderTurnEvent = (
    turn: StubAdapter.StubTurn,
  ): Extract<ProviderAdapter.ProviderAdapterEvent, { readonly type: "provider_turn.updated" }> => ({
    type: "provider_turn.updated",
    driver: turn.driver,
    providerTurn: {
      id: turn.providerTurnId,
      providerThreadId: turn.providerThreadId,
      nodeId: turn.rootNodeId,
      runAttemptId: turn.attemptId,
      nativeTurnRef: {
        driver: turn.driver,
        nativeId: `native:${turn.attemptId}`,
        strength: "strong",
      },
      ordinal: turn.ordinal,
      status: "running",
      startedAt: turn.startedAt,
      completedAt: null,
    },
  });

  const emitProviderEventsAndAwait = (
    eventSink: EventSink.EventSinkV2["Service"],
    turn: StubAdapter.StubTurn,
    events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
    until: (event: OrchestrationV2DomainEvent) => boolean,
  ) =>
    Effect.gen(function* () {
      const afterSequence = yield* eventSink.latestSequence({ threadId: turn.threadId });
      yield* Queue.offerAll(turn.session, events);
      yield* eventSink.stream({ threadId: turn.threadId, afterSequence }).pipe(
        Stream.filter((stored) => until(stored.event)),
        Stream.runHead,
      );
    });

  it.effect.each(["command", "user_input"] as const)(
    "cancels a retained %s blocking request along with its execution node and turn item on an idle thread",
    (kind) =>
      Effect.gen(function* () {
        const databaseLayer = SqlitePersistence.layerMemory;
        const scope = yield* Scope.make();
        try {
          const harness = yield* makeHarnessRuntime(
            `settle-idle-node-item-${kind}`,
            databaseLayer,
            scope,
          );
          const orchestrator = Context.get(harness.runtime, Orchestrator.OrchestratorV2);
          const threadId = ThreadId.make(`thread:settle-idle-node-item-${kind}`);
          const projectId = ProjectId.make(`project:settle-idle-node-item-${kind}`);
          const modelSelection = {
            instanceId: ProviderInstanceId.make("codex"),
            model: "test-model",
          };

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`idle-node-${kind}:create`),
            threadId,
            projectId,
            title: "idle-node",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`idle-node-${kind}:send`),
            threadId,
            messageId: MessageId.make(`idle-node-${kind}:msg`),
            text: "work",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* runOneWorkerTurnStart(harness, scope, threadId);

          const turn = harness.turns.get(threadId)!;
          const eventSink = Context.get(harness.runtime, EventSink.EventSinkV2);
          const now = yield* DateTime.now;
          const requestId = RuntimeRequestId.make(`req-idle-node-${kind}`);
          const requestNodeId = NodeId.make(`node:req-${kind}`);
          const requestItemId = TurnItemId.make(`item:req-${kind}`);
          yield* emitProviderEventsAndAwait(
            eventSink,
            turn,
            [
              runningProviderTurnEvent(turn),
              {
                type: "node.updated",
                driver: harness.adapter.driver,
                node: {
                  id: requestNodeId,
                  threadId,
                  runId: turn.runId,
                  parentNodeId: turn.rootNodeId,
                  rootNodeId: turn.rootNodeId,
                  kind: kind === "command" ? "approval_request" : "user_input_request",
                  status: "waiting",
                  countsForRun: false,
                  providerThreadId: turn.providerThreadId,
                  providerTurnId: turn.providerTurnId,
                  nativeItemRef: null,
                  runtimeRequestId: requestId,
                  checkpointScopeId: null,
                  startedAt: now,
                  completedAt: null,
                },
              },
              {
                type: "runtime_request.updated",
                driver: harness.adapter.driver,
                threadId,
                runtimeRequest: {
                  id: requestId,
                  nodeId: requestNodeId,
                  providerTurnId: turn.providerTurnId,
                  nativeRequestRef: {
                    driver: harness.adapter.driver,
                    nativeId: `native:${requestId}`,
                    strength: "strong",
                  },
                  kind,
                  status: "pending",
                  responseCapability: {
                    type: "live",
                    providerSessionId: turn.providerSessionId,
                  },
                  createdAt: now,
                  resolvedAt: null,
                },
              },
              {
                type: "turn_item.updated",
                driver: harness.adapter.driver,
                turnItem:
                  kind === "command"
                    ? {
                        id: requestItemId,
                        threadId,
                        runId: turn.runId,
                        nodeId: requestNodeId,
                        providerThreadId: turn.providerThreadId,
                        providerTurnId: turn.providerTurnId,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal: 50,
                        type: "approval_request",
                        status: "waiting",
                        title: "Approve command",
                        requestId,
                        requestKind: "command",
                        prompt: "echo hi",
                        startedAt: now,
                        completedAt: null,
                        updatedAt: now,
                      }
                    : {
                        id: requestItemId,
                        threadId,
                        runId: turn.runId,
                        nodeId: requestNodeId,
                        providerThreadId: turn.providerThreadId,
                        providerTurnId: turn.providerTurnId,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal: 50,
                        type: "user_input_request",
                        status: "waiting",
                        title: "Need input",
                        requestId,
                        questions: [],
                        startedAt: now,
                        completedAt: null,
                        updatedAt: now,
                      },
              },
              {
                type: "turn.terminal",
                driver: harness.adapter.driver,
                providerThreadId: turn.providerThreadId,
                providerTurnId: turn.providerTurnId,
                runOrdinal: turn.runOrdinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
                retainedRuntimeRequestIds: [requestId],
              },
            ],
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === turn.runId &&
              event.payload.status === "completed",
          );

          const beforeSettle = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(
            beforeSettle.runtimeRequests.find((r) => r.id === requestId)?.status,
            "pending",
          );
          assert.equal(beforeSettle.nodes.find((n) => n.id === requestNodeId)?.status, "waiting");
          assert.equal(
            beforeSettle.turnItems.find((item) => item.id === requestItemId)?.status,
            "waiting",
          );

          yield* orchestrator.dispatch({
            type: "thread.settle",
            commandId: CommandId.make(`idle-node-${kind}:settle`),
            threadId,
          });

          const afterSettle = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(afterSettle.thread.settledOverride, "settled");
          assert.isNotNull(afterSettle.thread.settledAt);
          assert.equal(
            afterSettle.runtimeRequests.find((r) => r.id === requestId)?.status,
            "cancelled",
          );
          assert.equal(afterSettle.nodes.find((n) => n.id === requestNodeId)?.status, "cancelled");
          assert.equal(
            afterSettle.turnItems.find((item) => item.id === requestItemId)?.status,
            "cancelled",
          );
        } finally {
          yield* Scope.close(scope, Exit.void);
        }
      }),
  );

  it.effect(
    "propagates Stop effect cancellation when settling cancels an unstarted turn alongside a retained request",
    () =>
      Effect.gen(function* () {
        const databaseLayer = SqlitePersistence.layerMemory;
        const scope = yield* Scope.make();
        try {
          const harness = yield* makeHarnessRuntime(
            "settle-propagate-cancel",
            databaseLayer,
            scope,
          );
          const orchestrator = Context.get(harness.runtime, Orchestrator.OrchestratorV2);
          const outbox = Context.get(harness.runtime, EffectOutbox.EffectOutboxV2);
          const threadId = ThreadId.make("thread:settle-propagate-cancel");
          const projectId = ProjectId.make("project:settle-propagate-cancel");
          const modelSelection = {
            instanceId: ProviderInstanceId.make("codex"),
            model: "test-model",
          };

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("propagate:create"),
            threadId,
            projectId,
            title: "propagate",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("propagate:send-1"),
            threadId,
            messageId: MessageId.make("propagate:msg-1"),
            text: "first",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* runOneWorkerTurnStart(harness, scope, threadId);

          const turn0 = harness.turns.get(threadId)!;
          const eventSink = Context.get(harness.runtime, EventSink.EventSinkV2);
          const now = yield* DateTime.now;
          const retainedRequestId = RuntimeRequestId.make("req-propagate");
          yield* emitProviderEventsAndAwait(
            eventSink,
            turn0,
            [
              runningProviderTurnEvent(turn0),
              {
                type: "runtime_request.updated",
                driver: harness.adapter.driver,
                threadId,
                runtimeRequest: {
                  id: retainedRequestId,
                  nodeId: turn0.rootNodeId,
                  providerTurnId: turn0.providerTurnId,
                  nativeRequestRef: {
                    driver: harness.adapter.driver,
                    nativeId: `native:${retainedRequestId}`,
                    strength: "strong",
                  },
                  kind: "command",
                  status: "pending",
                  responseCapability: {
                    type: "live",
                    providerSessionId: turn0.providerSessionId,
                  },
                  createdAt: now,
                  resolvedAt: null,
                },
              },
              {
                type: "turn.terminal",
                driver: harness.adapter.driver,
                providerThreadId: turn0.providerThreadId,
                providerTurnId: turn0.providerTurnId,
                runOrdinal: turn0.runOrdinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
                retainedRuntimeRequestIds: [retainedRequestId],
              },
            ],
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === turn0.runId &&
              event.payload.status === "completed",
          );

          const worker = Context.get(harness.runtime, EffectWorker.OrchestrationEffectWorkerV2);
          // Finish run 0's checkpoint capture so run 1 starts immediately with a pending start effect.
          yield* worker.runOnce();

          // Dispatch run 1 so its provider-turn.start effect stays pending in the outbox (unstarted).
          const send2CommandId = CommandId.make("propagate:send-2");
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: send2CommandId,
            threadId,
            messageId: MessageId.make("propagate:msg-2"),
            text: "second",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const beforeEffects = yield* outbox.listByCommandId(send2CommandId);
          const startEffect = beforeEffects.find(
            (effect) => effect.request.type === "provider-turn.start",
          );
          assert.isDefined(startEffect);
          assert.equal(startEffect?.status, "pending");

          // Settling stops the unstarted run synchronously and must propagate Stop's effect cancellation.
          yield* orchestrator.dispatch({
            type: "thread.settle",
            commandId: CommandId.make("propagate:settle"),
            threadId,
          });

          const afterEffects = yield* outbox.listByCommandId(send2CommandId);
          const cancelledStart = afterEffects.find((effect) => effect.id === startEffect?.id);
          assert.equal(cancelledStart?.status, "cancelled");
          const settled = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(settled.thread.settledOverride, "settled");
          assert.isNotNull(settled.thread.settledAt);
          assert.equal(
            settled.runtimeRequests.find((r) => r.id === retainedRequestId)?.status,
            "cancelled",
          );
        } finally {
          yield* Scope.close(scope, Exit.void);
        }
      }),
  );

  it.effect.each(["startup discovery", "command replay"] as const)(
    "recovers pending settlement across a fresh Orchestrator restart via %s without repeating Stop",
    (trigger) =>
      Effect.gen(function* () {
        const dbScope = yield* Scope.make();
        const dbRuntime = yield* Layer.buildWithScope(SqlitePersistence.layerMemory, dbScope);
        const sharedSql = Context.get(dbRuntime, SqlClient.SqlClient);
        const databaseLayer = Layer.succeed(SqlClient.SqlClient, sharedSql);
        const threadId = ThreadId.make("thread:fresh-restart-replay");
        const projectId = ProjectId.make("project:fresh-restart-replay");
        const settleCommandId = CommandId.make("fresh-restart:settle");
        const modelSelection = {
          instanceId: ProviderInstanceId.make("codex"),
          model: "test-model",
        };

        try {
          // Process 1: start a live turn with an open approval, accept thread.settle, then crash.
          const scope1 = yield* Scope.make();
          const process1 = yield* makeHarnessRuntime("fresh-restart-replay", databaseLayer, scope1);
          const orchestrator1 = Context.get(process1.runtime, Orchestrator.OrchestratorV2);
          const outbox1 = Context.get(process1.runtime, EffectOutbox.EffectOutboxV2);

          yield* orchestrator1.dispatch({
            type: "thread.create",
            commandId: CommandId.make("fresh-restart:create"),
            threadId,
            projectId,
            title: "fresh-restart",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator1.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("fresh-restart:send"),
            threadId,
            messageId: MessageId.make("fresh-restart:msg"),
            text: "ask user",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* runOneWorkerTurnStart(process1, scope1, threadId);

          const turn = process1.turns.get(threadId)!;
          const eventSink1 = Context.get(process1.runtime, EventSink.EventSinkV2);
          const now = yield* DateTime.now;
          const restartRequestId = RuntimeRequestId.make("req-fresh-restart");
          yield* emitProviderEventsAndAwait(
            eventSink1,
            turn,
            [
              runningProviderTurnEvent(turn),
              {
                type: "runtime_request.updated",
                driver: process1.adapter.driver,
                threadId,
                runtimeRequest: {
                  id: restartRequestId,
                  nodeId: turn.rootNodeId,
                  providerTurnId: turn.providerTurnId,
                  nativeRequestRef: {
                    driver: process1.adapter.driver,
                    nativeId: `native:${restartRequestId}`,
                    strength: "strong",
                  },
                  kind: "command",
                  status: "pending",
                  responseCapability: {
                    type: "live",
                    providerSessionId: turn.providerSessionId,
                  },
                  createdAt: now,
                  resolvedAt: null,
                },
              },
            ],
            (event) =>
              event.type === "runtime-request.updated" && event.payload.id === restartRequestId,
          );

          const accepted = yield* orchestrator1.dispatch({
            type: "thread.settle",
            commandId: settleCommandId,
            threadId,
          });
          assert.isUndefined(accepted.replayed);
          const stopEffectsBeforeCrash = yield* outbox1.listByCommandId(settleCommandId);
          assert.lengthOf(
            stopEffectsBeforeCrash.filter((e) => e.request.type === "provider-turn.interrupt"),
            1,
          );

          // Close process 1 completely so every in-memory fiber is gone.
          yield* Scope.close(scope1, Exit.void);

          // Process 2: fresh Orchestrator on the same database.
          const scope2 = yield* Scope.make();
          try {
            const process2 = yield* makeHarnessRuntime(
              "fresh-restart-replay",
              databaseLayer,
              scope2,
            );
            const orchestrator2 = Context.get(process2.runtime, Orchestrator.OrchestratorV2);
            const recovery2 = Context.get(
              process2.runtime,
              ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService,
            );
            const outbox2 = Context.get(process2.runtime, EffectOutbox.EffectOutboxV2);

            yield* recovery2.reconcile("startup");
            const before = yield* orchestrator2.getThreadProjection(threadId);
            assert.isNull(before.thread.settledAt);
            assert.equal(before.thread.pendingSettlement?.commandId, settleCommandId);

            if (trigger === "startup discovery") {
              yield* orchestrator2.recoverDelegatedTasks;
            } else {
              const replayed = yield* orchestrator2.dispatch({
                type: "thread.settle",
                commandId: settleCommandId,
                threadId,
              });
              assert.isTrue(replayed.replayed);
            }

            const after = yield* orchestrator2.getThreadProjection(threadId);
            assert.equal(after.thread.settledOverride, "settled");
            assert.isNotNull(after.thread.settledAt);
            assert.isNull(after.thread.pendingSettlement ?? null);
            assert.lengthOf(
              (yield* outbox2.listByCommandId(settleCommandId)).filter(
                (e) => e.request.type === "provider-turn.interrupt",
              ),
              1,
            );
            assert.lengthOf(process2.calls.pending(), 0);
          } finally {
            yield* Scope.close(scope2, Exit.void);
          }
        } finally {
          yield* Scope.close(dbScope, Exit.void);
        }
      }),
  );

  const completeInterruptAndConfirm = (
    harness: {
      readonly runtime: Context.Context<
        | EffectWorker.OrchestrationEffectWorkerV2
        | EventSink.EventSinkV2
        | Orchestrator.OrchestratorV2
      >;
      readonly calls: Calls.Calls;
      readonly quiescence: Quiescence.QuiescenceController;
    },
    scope: Scope.Closeable,
    turn: StubAdapter.StubTurn,
  ) =>
    Effect.gen(function* () {
      const worker = Context.get(harness.runtime, EffectWorker.OrchestrationEffectWorkerV2);
      const eventSink = Context.get(harness.runtime, EventSink.EventSinkV2);
      const handoff = harness.quiescence.tracker.enqueue();
      const fiber = yield* Effect.forkIn(
        harness.quiescence.tracker
          .busy(Effect.sync(handoff).pipe(Effect.andThen(worker.runOnce())))
          .pipe(
            Effect.provideService(Quiescence.Quiescence, harness.quiescence.tracker),
            Effect.ensuring(Effect.sync(handoff)),
          ),
        scope,
      );
      yield* harness.quiescence.awaitIdle;
      yield* harness.calls.check(Provider.interruptTurn, { threadId: turn.threadId });
      yield* harness.calls.answer(Provider.interruptTurn, () => Exit.succeed(undefined));
      yield* emitProviderEventsAndAwait(
        eventSink,
        turn,
        [
          {
            type: "turn.terminal",
            driver: turn.driver,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.providerTurnId,
            runOrdinal: turn.runOrdinal,
            status: "interrupted",
            failure: null,
            threadDisposition: "reusable",
            retainedRuntimeRequestIds: [],
          },
        ],
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === turn.runId &&
          event.payload.status === "interrupted",
      );
      yield* Fiber.join(fiber);
    });

  const startLiveTurnWithPendingApproval = (
    harness: {
      readonly runtime: Context.Context<
        | EffectWorker.OrchestrationEffectWorkerV2
        | EventSink.EventSinkV2
        | Orchestrator.OrchestratorV2
      >;
      readonly calls: Calls.Calls;
      readonly turns: Map<ThreadId, StubAdapter.StubTurn>;
      readonly adapter: ReturnType<typeof StubAdapter.make>;
      readonly quiescence: Quiescence.QuiescenceController;
    },
    scope: Scope.Closeable,
    input: {
      readonly prefix: string;
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly requestId: RuntimeRequestId;
    },
  ) =>
    Effect.gen(function* () {
      const orchestrator = Context.get(harness.runtime, Orchestrator.OrchestratorV2);
      const eventSink = Context.get(harness.runtime, EventSink.EventSinkV2);
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`${input.prefix}:create`),
        threadId: input.threadId,
        projectId: input.projectId,
        title: input.prefix,
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "test-model",
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${input.prefix}:send`),
        threadId: input.threadId,
        messageId: MessageId.make(`${input.prefix}:msg`),
        text: "ask user",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* runOneWorkerTurnStart(harness, scope, input.threadId);

      const turn = harness.turns.get(input.threadId)!;
      const now = yield* DateTime.now;
      yield* emitProviderEventsAndAwait(
        eventSink,
        turn,
        [
          runningProviderTurnEvent(turn),
          {
            type: "runtime_request.updated",
            driver: harness.adapter.driver,
            threadId: input.threadId,
            runtimeRequest: {
              id: input.requestId,
              nodeId: turn.rootNodeId,
              providerTurnId: turn.providerTurnId,
              nativeRequestRef: {
                driver: harness.adapter.driver,
                nativeId: `native:${input.requestId}`,
                strength: "strong",
              },
              kind: "command",
              status: "pending",
              responseCapability: {
                type: "live",
                providerSessionId: turn.providerSessionId,
              },
              createdAt: now,
              resolvedAt: null,
            },
          },
        ],
        (event) => event.type === "runtime-request.updated" && event.payload.id === input.requestId,
      );
      return turn;
    });

  const isSettleDecisionRead = (fields: ReadonlyArray<ProjectionStore.ProjectionRecordField>) =>
    fields.includes("runtimeRequests") && fields.includes("providerThreads");

  it.effect(
    "retries transient projection read errors during after-stop settlement without sealing the follow-up receipt or settling twice",
    () =>
      Effect.gen(function* () {
        const databaseLayer = SqlitePersistence.layerMemory;
        const scope = yield* Scope.make();
        const threadId = ThreadId.make("thread:settle-transient-recovery");
        const projectId = ProjectId.make("project:settle-transient-recovery");
        const settleCommandId = CommandId.make("transient-recovery:settle");
        const afterStopCommandId = CommandId.make(`${settleCommandId}:after-stop`);
        const firstFailureSeen = yield* Deferred.make<void>();
        const secondFailureSeen = yield* Deferred.make<void>();
        let armed = false;
        let failDecisionRecordsRemaining = 1;
        let failProviderContextRemaining = 1;

        try {
          const harness = yield* makeHarnessRuntime(
            "settle-transient-recovery",
            databaseLayer,
            scope,
            {
              wrapProjectionStore: (store) => ({
                ...store,
                getThreadRecords: (id, fields, filter) => {
                  if (
                    armed &&
                    id === threadId &&
                    isSettleDecisionRead(fields) &&
                    failDecisionRecordsRemaining > 0
                  ) {
                    failDecisionRecordsRemaining -= 1;
                    return Deferred.succeed(firstFailureSeen, undefined).pipe(
                      Effect.andThen(
                        Effect.fail(
                          new ProjectionStore.ProjectionStoreReadError({
                            threadId: id,
                            cause: new Error("transient projection read failure"),
                          }),
                        ),
                      ),
                    );
                  }
                  return store.getThreadRecords(id, fields, filter);
                },
                getThreadProviderContext: (id, targetInstanceId) => {
                  if (armed && id === threadId && failProviderContextRemaining > 0) {
                    failProviderContextRemaining -= 1;
                    return Deferred.succeed(secondFailureSeen, undefined).pipe(
                      Effect.andThen(
                        Effect.fail(
                          new ProjectionStore.ProjectionStoreReadError({
                            threadId: id,
                            cause: new Error("transient provider context read failure"),
                          }),
                        ),
                      ),
                    );
                  }
                  return store.getThreadProviderContext(id, targetInstanceId);
                },
              }),
            },
          );
          const orchestrator = Context.get(harness.runtime, Orchestrator.OrchestratorV2);
          const eventSink = Context.get(harness.runtime, EventSink.EventSinkV2);
          const receipts = Context.get(harness.runtime, CommandReceiptStore.CommandReceiptStoreV2);

          const turn = yield* startLiveTurnWithPendingApproval(harness, scope, {
            prefix: "transient-recovery",
            threadId,
            projectId,
            requestId: RuntimeRequestId.make("req-transient-recovery"),
          });

          yield* orchestrator.dispatch({
            type: "thread.settle",
            commandId: settleCommandId,
            threadId,
          });

          const settledStreamFiber = yield* Effect.forkIn(
            eventSink.stream({ threadId }).pipe(
              Stream.filter((stored) => stored.event.type === "thread.settled"),
              Stream.runHead,
            ),
            scope,
          );

          armed = true;
          yield* completeInterruptAndConfirm(harness, scope, turn);

          // First attempt fails on getThreadRecords (OrchestratorProjectionError) without sealing.
          yield* Deferred.await(firstFailureSeen);
          assert.isTrue(Option.isNone(yield* receipts.getByCommandId(afterStopCommandId)));
          const afterFirstFailure = yield* orchestrator.getThreadProjection(threadId);
          assert.isNull(afterFirstFailure.thread.settledAt);
          assert.equal(afterFirstFailure.thread.pendingSettlement?.commandId, settleCommandId);

          // Second attempt runs after the first backoff step and fails on getThreadProviderContext.
          yield* TestClock.adjust("250 millis");
          yield* Deferred.await(secondFailureSeen);
          assert.isTrue(Option.isNone(yield* receipts.getByCommandId(afterStopCommandId)));
          const afterSecondFailure = yield* orchestrator.getThreadProjection(threadId);
          assert.isNull(afterSecondFailure.thread.settledAt);
          assert.equal(afterSecondFailure.thread.pendingSettlement?.commandId, settleCommandId);

          // Third attempt succeeds after the exponential backoff step and settles the thread.
          yield* TestClock.adjust("500 millis");
          const settledEvent = yield* Fiber.join(settledStreamFiber);
          assert.isTrue(Option.isSome(settledEvent));

          const settled = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(settled.thread.settledOverride, "settled");
          assert.isNotNull(settled.thread.settledAt);
          assert.isNull(settled.thread.pendingSettlement ?? null);
          const afterStopReceipt = yield* receipts.getByCommandId(afterStopCommandId);
          assert.isTrue(Option.isSome(afterStopReceipt));
          assert.equal(Option.getOrUndefined(afterStopReceipt)?.status, "accepted");

          // Replaying the original settle and running recovery must not settle a second time.
          const replayed = yield* orchestrator.dispatch({
            type: "thread.settle",
            commandId: settleCommandId,
            threadId,
          });
          assert.isTrue(replayed.replayed);
          yield* orchestrator.recoverDelegatedTasks;

          const throughSequence = yield* eventSink.latestSequence({ threadId });
          const settledEvents = yield* eventSink
            .stream({ threadId, eventType: "thread.settled", throughSequence })
            .pipe(Stream.runCollect);
          assert.lengthOf(Array.from(settledEvents), 1);
        } finally {
          yield* Scope.close(scope, Exit.void);
        }
      }),
  );

  it.effect(
    "cancels pending settlement backoff and never retries when intent is superseded during backoff",
    () =>
      Effect.gen(function* () {
        const databaseLayer = SqlitePersistence.layerMemory;
        const scope = yield* Scope.make();
        const threadId = ThreadId.make("thread:settle-transient-superseded");
        const projectId = ProjectId.make("project:settle-transient-superseded");
        const settleCommandId = CommandId.make("transient-superseded:settle");
        const afterStopCommandId = CommandId.make(`${settleCommandId}:after-stop`);
        const firstFailureSeen = yield* Deferred.make<void>();
        let armed = false;
        let decisionAttempts = 0;

        try {
          const harness = yield* makeHarnessRuntime(
            "settle-transient-superseded",
            databaseLayer,
            scope,
            {
              wrapProjectionStore: (store) => ({
                ...store,
                getThreadRecords: (id, fields, filter) => {
                  if (armed && id === threadId && isSettleDecisionRead(fields)) {
                    decisionAttempts += 1;
                    if (decisionAttempts === 1) {
                      return Deferred.succeed(firstFailureSeen, undefined).pipe(
                        Effect.andThen(
                          Effect.fail(
                            new ProjectionStore.ProjectionStoreReadError({
                              threadId: id,
                              cause: new Error("transient read failure before pin"),
                            }),
                          ),
                        ),
                      );
                    }
                  }
                  return store.getThreadRecords(id, fields, filter);
                },
              }),
            },
          );
          const orchestrator = Context.get(harness.runtime, Orchestrator.OrchestratorV2);
          const eventSink = Context.get(harness.runtime, EventSink.EventSinkV2);
          const receipts = Context.get(harness.runtime, CommandReceiptStore.CommandReceiptStoreV2);

          const turn = yield* startLiveTurnWithPendingApproval(harness, scope, {
            prefix: "transient-superseded",
            threadId,
            projectId,
            requestId: RuntimeRequestId.make("req-transient-superseded"),
          });

          yield* orchestrator.dispatch({
            type: "thread.settle",
            commandId: settleCommandId,
            threadId,
          });

          armed = true;
          yield* completeInterruptAndConfirm(harness, scope, turn);

          yield* Deferred.await(firstFailureSeen);
          assert.equal(decisionAttempts, 1);
          assert.isTrue(Option.isNone(yield* receipts.getByCommandId(afterStopCommandId)));

          // Supersede the pending settlement intent while retry backoff is sleeping.
          yield* orchestrator.dispatch({
            type: "thread.pin",
            commandId: CommandId.make("transient-superseded:pin"),
            threadId,
          });

          yield* TestClock.adjust("5 minutes");

          assert.equal(decisionAttempts, 1);
          const afterPin = yield* orchestrator.getThreadProjection(threadId);
          assert.isNull(afterPin.thread.settledAt);
          assert.isNotNull(afterPin.thread.pinnedAt);
          assert.isNull(afterPin.thread.pendingSettlement ?? null);
          const throughSequence = yield* eventSink.latestSequence({ threadId });
          const settledEvents = yield* eventSink
            .stream({ threadId, eventType: "thread.settled", throughSequence })
            .pipe(Stream.runCollect);
          assert.lengthOf(Array.from(settledEvents), 0);
        } finally {
          yield* Scope.close(scope, Exit.void);
        }
      }),
  );

  it.effect(
    "bounds transient after-stop retries without sealing the receipt and settles on recovery once reads heal",
    () =>
      Effect.gen(function* () {
        const databaseLayer = SqlitePersistence.layerMemory;
        const scope = yield* Scope.make();
        const threadId = ThreadId.make("thread:settle-transient-bounded");
        const projectId = ProjectId.make("project:settle-transient-bounded");
        const settleCommandId = CommandId.make("transient-bounded:settle");
        const afterStopCommandId = CommandId.make(`${settleCommandId}:after-stop`);
        const firstFailureSeen = yield* Deferred.make<void>();
        let failDecisionReads = false;
        let decisionAttempts = 0;

        try {
          const harness = yield* makeHarnessRuntime(
            "settle-transient-bounded",
            databaseLayer,
            scope,
            {
              wrapProjectionStore: (store) => ({
                ...store,
                getThreadRecords: (id, fields, filter) => {
                  if (failDecisionReads && id === threadId && isSettleDecisionRead(fields)) {
                    decisionAttempts += 1;
                    return Deferred.succeed(firstFailureSeen, undefined).pipe(
                      Effect.andThen(
                        Effect.fail(
                          new ProjectionStore.ProjectionStoreReadError({
                            threadId: id,
                            cause: new Error("persistent transient read failure"),
                          }),
                        ),
                      ),
                    );
                  }
                  return store.getThreadRecords(id, fields, filter);
                },
              }),
            },
          );
          const orchestrator = Context.get(harness.runtime, Orchestrator.OrchestratorV2);
          const eventSink = Context.get(harness.runtime, EventSink.EventSinkV2);
          const receipts = Context.get(harness.runtime, CommandReceiptStore.CommandReceiptStoreV2);

          const turn = yield* startLiveTurnWithPendingApproval(harness, scope, {
            prefix: "transient-bounded",
            threadId,
            projectId,
            requestId: RuntimeRequestId.make("req-transient-bounded"),
          });

          yield* orchestrator.dispatch({
            type: "thread.settle",
            commandId: settleCommandId,
            threadId,
          });

          failDecisionReads = true;
          yield* completeInterruptAndConfirm(harness, scope, turn);

          yield* Deferred.await(firstFailureSeen);

          // Step past the entire bounded exponential backoff window.
          for (let step = 0; step < 15; step += 1) {
            yield* TestClock.adjust("30 seconds");
          }
          const exhaustedAttempts = decisionAttempts;
          assert.isAbove(exhaustedAttempts, 1);

          // Advancing further must not trigger unbounded retries.
          yield* TestClock.adjust("10 minutes");
          assert.equal(decisionAttempts, exhaustedAttempts);
          assert.isTrue(Option.isNone(yield* receipts.getByCommandId(afterStopCommandId)));

          // Once reads recover, startup recovery completes settlement without duplicate events.
          failDecisionReads = false;
          yield* orchestrator.recoverDelegatedTasks;

          const settled = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(settled.thread.settledOverride, "settled");
          assert.isNotNull(settled.thread.settledAt);
          assert.isNull(settled.thread.pendingSettlement ?? null);
          const throughSequence = yield* eventSink.latestSequence({ threadId });
          const settledEvents = yield* eventSink
            .stream({ threadId, eventType: "thread.settled", throughSequence })
            .pipe(Stream.runCollect);
          assert.lengthOf(Array.from(settledEvents), 1);
        } finally {
          yield* Scope.close(scope, Exit.void);
        }
      }),
  );
});
