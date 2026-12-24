import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2Command,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  type RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const driver = ProviderDriverKind.make("codex");
const providerInstanceId = ProviderInstanceId.make("codex-restart-test");
const initialSelection = {
  instanceId: providerInstanceId,
  model: "restart-model-a",
} satisfies ModelSelection;
const replacementSelection = {
  instanceId: providerInstanceId,
  model: "restart-model-b",
} satisfies ModelSelection;
const seedSelection = {
  instanceId: providerInstanceId,
  model: "seed-model",
} satisfies ModelSelection;
type MessageDispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;
const modelSwitches = (projection: OrchestrationV2ThreadProjection) =>
  projection.turnItems.flatMap((item) =>
    item.type === "user_message" && item.modelSwitch !== undefined ? [item.modelSwitch] : [],
  );
const pooledCapabilities: OrchestrationV2ProviderCapabilities = CodexProviderCapabilitiesV2;
const exclusiveCapabilities: OrchestrationV2ProviderCapabilities = {
  ...CodexProviderCapabilitiesV2,
  sessions: {
    ...CodexProviderCapabilitiesV2.sessions,
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: false,
  },
};

interface ActiveTurn {
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly providerTurnId: ProviderTurnId;
}

interface RestartAdapterState {
  readonly activeTurn: ActiveTurn | null;
  readonly opened: ReadonlyArray<{
    readonly model: string | null;
    readonly cwd: string | null;
  }>;
  readonly started: ReadonlyArray<{
    readonly model: string;
    readonly cwd: string | null;
    readonly attemptId: string;
  }>;
  readonly closedSessionCount: number;
  readonly failedReplacementOpen: boolean;
}

function makeRestartAdapter(
  state: Ref.Ref<RestartAdapterState>,
  sessionCapabilities: OrchestrationV2ProviderCapabilities = pooledCapabilities,
  providerInstanceId = initialSelection.instanceId,
): ProviderAdapter.ProviderAdapterV2["Service"] {
  return {
    instanceId: providerInstanceId,
    driver,
    getCapabilities: () => Effect.succeed(sessionCapabilities),
    planSelectionTransition: ({ current, target }) =>
      Effect.succeed(
        current.model === target.model
          ? ({ type: "apply_on_next_turn" } as const)
          : ({ type: "restart_session" } as const),
      ),
    openSession: (sessionInput) =>
      Effect.gen(function* () {
        const failThisOpen = yield* Ref.modify(state, (current) => {
          const shouldFail =
            sessionInput.modelSelection.model === replacementSelection.model &&
            !current.failedReplacementOpen;
          return [
            shouldFail,
            {
              ...current,
              failedReplacementOpen: current.failedReplacementOpen || shouldFail,
              opened: [
                ...current.opened,
                {
                  model: sessionInput.modelSelection.model,
                  cwd: sessionInput.runtimePolicy.cwd,
                },
              ],
            },
          ] as const;
        });
        if (failThisOpen) {
          return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
            driver,
            providerSessionId: sessionInput.providerSessionId,
            cause: "simulated replacement open failure",
          });
        }

        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        const now = yield* DateTime.now;
        const providerSession: OrchestrationV2ProviderSession = {
          id: sessionInput.providerSessionId,
          driver,
          providerInstanceId,
          status: "ready",
          cwd: sessionInput.runtimePolicy.cwd ?? "/fallback",
          model: sessionInput.modelSelection.model,
          capabilities: sessionCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };
        yield* Effect.addFinalizer(() =>
          Ref.update(state, (current) => ({
            ...current,
            closedSessionCount: current.closedSessionCount + 1,
          })),
        );

        const publishTerminal = (active: ActiveTurn, status: "completed" | "interrupted") =>
          Effect.gen(function* () {
            const occurredAt = yield* DateTime.now;
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: active.providerTurnId,
                providerThreadId: active.input.providerThread.id,
                nodeId: active.input.rootNodeId,
                runAttemptId: active.input.attemptId,
                nativeTurnRef: {
                  driver,
                  nativeId: `native:${active.providerTurnId}`,
                  strength: "strong",
                },
                ordinal: active.input.providerTurnOrdinal,
                status,
                startedAt: occurredAt,
                completedAt: occurredAt,
              },
            });
            yield* Queue.offer(events, {
              type: "turn.terminal",
              driver,
              providerThreadId: active.input.providerThread.id,
              providerTurnId: active.providerTurnId,
              runOrdinal: active.input.runOrdinal,
              status,
              failure: null,
              threadDisposition: "reusable",
            });
          });

        return {
          instanceId: providerInstanceId,
          driver,
          providerSessionId: sessionInput.providerSessionId,
          providerSession,
          events: Stream.fromQueue(events),
          ensureThread: (threadInput) =>
            Effect.gen(function* () {
              const createdAt = yield* DateTime.now;
              return {
                id: ProviderThreadId.make(`provider-thread:${threadInput.threadId}`),
                driver,
                providerInstanceId,
                providerSessionId: sessionInput.providerSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver,
                  nativeId: `native-thread:${threadInput.threadId}`,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt,
                updatedAt: createdAt,
              } satisfies OrchestrationV2ProviderThread;
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (input) =>
            Effect.gen(function* () {
              yield* Ref.update(state, (current) => ({
                ...current,
                started: [
                  ...current.started,
                  {
                    model: input.modelSelection.model,
                    cwd: input.runtimePolicy.cwd,
                    attemptId: input.attemptId,
                  },
                ],
              }));
              const active = {
                input,
                providerTurnId: ProviderTurnId.make(`provider-turn:${input.attemptId}`),
              } satisfies ActiveTurn;
              if (input.modelSelection.model === initialSelection.model) {
                const occurredAt = yield* DateTime.now;
                yield* Ref.update(state, (current) => ({ ...current, activeTurn: active }));
                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: {
                    id: active.providerTurnId,
                    providerThreadId: input.providerThread.id,
                    nodeId: input.rootNodeId,
                    runAttemptId: input.attemptId,
                    nativeTurnRef: {
                      driver,
                      nativeId: `native:${active.providerTurnId}`,
                      strength: "strong",
                    },
                    ordinal: input.providerTurnOrdinal,
                    status: "running",
                    startedAt: occurredAt,
                    completedAt: null,
                  },
                });
                return;
              }
              yield* publishTerminal(active, "completed");
            }),
          steerTurn: () => Effect.void,
          interruptTurn: () =>
            Effect.gen(function* () {
              const active = (yield* Ref.get(state)).activeTurn;
              if (active !== null) {
                const updatedAt = yield* DateTime.now;
                yield* Queue.offer(events, {
                  type: "provider_thread.updated",
                  driver,
                  providerThread: {
                    ...active.input.providerThread,
                    status: "idle",
                    updatedAt,
                  },
                });
                yield* publishTerminal(active, "interrupted");
                yield* Ref.update(state, (current) => ({ ...current, activeTurn: null }));
              }
            }),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused readThreadSnapshot"),
          rollbackThread: () => Effect.die("unused rollbackThread"),
          forkThread: () => Effect.die("unused forkThread"),
        };
      }),
  };
}

it.live("releases a session that was still opening when its thread was deleted", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("delete-while-connecting");
    const opening = yield* Deferred.make<ProviderSessionId>();
    const finishOpening = yield* Deferred.make<void>();
    const state = yield* Ref.make<RestartAdapterState>({
      activeTurn: null,
      opened: [],
      started: [],
      closedSessionCount: 0,
      failedReplacementOpen: false,
    });
    const adapter = makeRestartAdapter(state);
    const registry = ProviderAdapterRegistry.layerSingle({
      ...adapter,
      openSession: (input) =>
        adapter.openSession(input).pipe(
          Effect.tap(() => Deferred.succeed(opening, input.providerSessionId)),
          Effect.tap(() => Deferred.await(finishOpening)),
        ),
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const threadId = ThreadId.make("thread:delete-while-connecting");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:delete-while-connecting:create"),
        threadId,
        projectId: ProjectId.make("project:delete-while-connecting"),
        title: "Delete while connecting",
        modelSelection: initialSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:delete-while-connecting:send"),
        threadId,
        messageId: MessageId.make("message:delete-while-connecting"),
        text: "Review this worktree",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const draining = yield* worker.drain().pipe(Effect.forkScoped);
      const sessionId = yield* Deferred.await(opening);
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:delete-while-connecting:delete"),
        threadId,
      });
      assert.isNotNull((yield* orchestrator.getThreadProjection(threadId)).thread.deletedAt);
      yield* Deferred.succeed(finishOpening, undefined);
      yield* Fiber.join(draining);
      assert.isFalse(yield* sessions.isLive(sessionId));
      assert.equal((yield* Ref.get(state)).closedSessionCount, 1);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry({ name: "delete-while-connecting" }, registry, {
          runEffectWorker: false,
        }),
      ),
    );
  }),
);

it.live("retries a failed selection restart session open before completing", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("selection-restart-lifecycle");
    const threadId = ThreadId.make("thread:selection-restart-lifecycle");
    const state = yield* Ref.make<RestartAdapterState>({
      activeTurn: null,
      opened: [],
      started: [],
      closedSessionCount: 0,
      failedReplacementOpen: false,
    });
    const layerRegistry = ProviderAdapterRegistry.layerSingle(makeRestartAdapter(state));

    const result = yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const eventSink = yield* EventSink.EventSinkV2;

      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:selection-restart:create"),
        threadId,
        projectId: ProjectId.make("project:selection-restart"),
        title: "Selection restart",
        modelSelection: initialSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
      });
      const running = yield* eventSink
        .stream({
          threadId,
          afterSequence: yield* eventSink.latestSequence({ threadId }),
        })
        .pipe(
          Stream.map((stored) => stored.event),
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:selection-restart:first"),
        threadId,
        messageId: MessageId.make("message:selection-restart:first"),
        text: "first",
        attachments: [],
        modelSelection: initialSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* Fiber.join(running);
      yield* worker.drain();
      const activeProjection = yield* orchestrator.getThreadProjection(threadId);
      assert.isTrue(activeProjection.providerTurns.some((turn) => turn.status === "running"));
      const activeRunId = activeProjection.runs[0]?.id;
      if (activeRunId === undefined) {
        return yield* Effect.die("active restart test run is missing");
      }

      const completed = yield* eventSink
        .stream({
          threadId,
          afterSequence: yield* eventSink.latestSequence({ threadId }),
        })
        .pipe(
          Stream.map((stored) => stored.event),
          Stream.filter(
            (event) => event.type === "run.updated" && event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:selection-restart:second"),
        threadId,
        messageId: MessageId.make("message:selection-restart:second"),
        text: "second",
        attachments: [],
        modelSelection: replacementSelection,
        dispatchMode: { type: "restart_active", targetRunId: activeRunId },
      });
      yield* Fiber.join(completed);
      yield* worker.drain();
      return {
        projection: yield* orchestrator.getThreadProjection(threadId),
        captured: yield* Ref.get(state),
      };
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "selection-restart-lifecycle" },
          layerRegistry,
        ),
      ),
    );
    const { projection, captured } = result;

    assert.lengthOf(projection.runs, 1);
    assert.lengthOf(projection.attempts, 2);
    assert.deepEqual(
      projection.attempts.map((attempt) => attempt.status),
      ["superseded", "completed"],
    );
    assert.deepEqual(
      projection.providerTurns.map((turn) => turn.status),
      ["interrupted", "completed"],
    );
    assert.isFalse(
      projection.turnItems.some(
        (item) => item.type === "run_interrupt_request" || item.type === "run_interrupt_result",
      ),
      "selection restart supersede must not project hard-Stop interrupt items",
    );
    assert.equal(projection.runs.at(-1)?.modelSelection.model, replacementSelection.model);
    assert.deepEqual(modelSwitches(projection), [
      { from: initialSelection, to: replacementSelection },
    ]);
    assert.equal(projection.runs.at(-1)?.status, "completed");
    assert.isTrue(captured.failedReplacementOpen);
    assert.equal(captured.closedSessionCount, 0);
    assert.deepEqual(
      captured.opened.map((open) => [open.model, open.cwd]),
      [
        [initialSelection.model, cwd],
        [replacementSelection.model, cwd],
        [replacementSelection.model, cwd],
      ],
    );
    assert.deepEqual(
      captured.started.map((turn) => [turn.model, turn.cwd]),
      [
        [initialSelection.model, cwd],
        [replacementSelection.model, cwd],
      ],
    );
    assert.notEqual(
      projection.providerSessions[0]?.id,
      projection.providerThreads[0]?.providerSessionId,
    );
    assert.equal(
      projection.providerThreads[0]?.providerSessionId,
      projection.providerSessions.find((session) => session.model === replacementSelection.model)
        ?.id,
    );
  }),
);

// regression: #22971 an exclusive session closes on detach; that failed the run and held the queue
it.live.each(["pooled", "exclusive"] as const)(
  "a workspace handoff on a %s session completes its run and starts the queued continuation",
  (mode) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(`workspace-handoff-${mode}`);
      const handoffCwd = yield* checkpointWorkspace(`workspace-handoff-${mode}-target`);
      const threadId = ThreadId.make(`thread:workspace-handoff:${mode}`);
      const state = yield* Ref.make<RestartAdapterState>({
        activeTurn: null,
        opened: [],
        started: [],
        closedSessionCount: 0,
        failedReplacementOpen: false,
      });
      const base = makeRestartAdapter(
        state,
        mode === "pooled" ? pooledCapabilities : exclusiveCapabilities,
      );
      const handoffToolId = TurnItemId.make(`turn-item:workspace-handoff:${mode}:tool`);
      const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
        ...base,
        openSession: (input) =>
          Effect.gen(function* () {
            const session = yield* base.openSession(input);
            const toolEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
            const handoffTurn = yield* Ref.make<ProviderAdapter.ProviderAdapterV2TurnInput | null>(
              null,
            );
            const offerHandoffTool = Effect.fnUntraced(function* (
              turn: ProviderAdapter.ProviderAdapterV2TurnInput,
              status: "running" | "interrupted",
            ) {
              const now = yield* DateTime.now;
              yield* Queue.offer(toolEvents, {
                type: "turn_item.updated",
                driver,
                turnItem: {
                  id: handoffToolId,
                  type: "dynamic_tool",
                  threadId: turn.threadId,
                  runId: turn.runId,
                  nodeId: turn.rootNodeId,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  status,
                  title: "t3_worktree_handoff",
                  toolName:
                    mode === "exclusive"
                      ? "mcp__t3-code__t3_worktree_handoff"
                      : "t3-code.t3_worktree_handoff",
                  input: { branch: "repro-handoff" },
                  output: null,
                  startedAt: now,
                  completedAt: status === "running" ? null : now,
                  updatedAt: now,
                },
              });
            });
            return {
              ...session,
              events: Stream.merge(session.events, Stream.fromQueue(toolEvents)),
              startTurn: (turn) =>
                Effect.gen(function* () {
                  yield* session.startTurn(turn);
                  if (yield* Ref.modify(handoffTurn, (first) => [first === null, first ?? turn]))
                    yield* offerHandoffTool(turn, "running");
                }),
              // A session that closes on detach is never asked to interrupt: Claude's cannot answer.
              // Its turn is inside the handoff's own tool call, which the closed session never ends.
              interruptTurn: (interrupt) =>
                mode === "exclusive"
                  ? Effect.die("an exclusive handoff must not interrupt")
                  : Effect.gen(function* () {
                      const turn = yield* Ref.get(handoffTurn);
                      if (turn !== null) yield* offerHandoffTool(turn, "interrupted");
                      return yield* session.interruptTurn(interrupt);
                    }),
            };
          }),
      };
      const layerRegistry = ProviderAdapterRegistry.layerSingle(adapter);

      const projection = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;

        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:workspace-handoff:create"),
          threadId,
          projectId: ProjectId.make("project:workspace-handoff"),
          title: "Workspace handoff",
          modelSelection: initialSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        const running = yield* eventSink
          .stream({
            threadId,
            afterSequence: yield* eventSink.latestSequence({ threadId }),
          })
          .pipe(
            Stream.map((stored) => stored.event),
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:workspace-handoff:first"),
          threadId,
          messageId: MessageId.make("message:workspace-handoff:first"),
          text: "move to a worktree",
          attachments: [],
          modelSelection: initialSelection,
          dispatchMode: { type: "start_immediately" },
        });
        yield* Fiber.join(running);
        yield* worker.drain();

        const settled = yield* eventSink
          .stream({
            threadId,
            afterSequence: yield* eventSink.latestSequence({ threadId }),
          })
          .pipe(
            Stream.map((stored) => stored.event),
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.status !== "running" &&
                event.payload.status !== "queued" &&
                event.payload.status !== "starting",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        // The continuation starts from an async run.updated reaction, which drain alone does not await.
        const continuationRunning = yield* eventSink
          .stream({
            threadId,
            afterSequence: yield* eventSink.latestSequence({ threadId }),
          })
          .pipe(
            Stream.map((stored) => stored.event),
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        const caller = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        // What t3_worktree_handoff dispatches while the calling turn is still running.
        const bound = yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:workspace-handoff:rebind"),
          threadId,
          branch: "repro-handoff",
          worktreePath: handoffCwd,
          continuation: {
            messageId: MessageId.make("message:workspace-handoff:continuation"),
            resumeRunId: caller.id,
          },
        });
        // The detach can settle the run at once, so its follow-up must exist in the same commit.
        assert.deepEqual(
          bound.storedEvents.flatMap(({ event }) =>
            event.type === "run.created" ? [event.payload.status] : [],
          ),
          ["queued"],
        );
        yield* Fiber.join(settled);
        yield* Fiber.join(continuationRunning);
        yield* worker.drain();
        return yield* orchestrator.getThreadProjection(threadId);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: `workspace-handoff-${mode}` },
            layerRegistry,
          ),
        ),
      );

      assert.equal(projection.thread.worktreePath, handoffCwd);
      assert.equal(projection.runs[0]?.status, "completed");
      assert.isNotNull(projection.runs[0]?.checkpointId ?? null);
      assert.equal(projection.runs[1]?.providerThreadId, projection.runs[0]?.providerThreadId);
      assert.deepEqual(
        projection.turnItems.filter((item) => item.type === "user_message").map(({ text }) => text),
        ["move to a worktree"],
      );
      assert.isFalse(
        projection.turnItems.some(
          (item) => item.type === "run_interrupt_result" || item.type === "error",
        ),
        "an intentional workspace handoff must not project an interrupt result or a failure",
      );
      assert.equal(
        projection.turnItems.find((item) => item.id === handoffToolId)?.status,
        "completed",
      );
      assert.deepEqual(
        (yield* Ref.get(state)).started.map((turn) => turn.cwd),
        [cwd, handoffCwd],
      );
    }),
);

it.live("Stop during a restart interrupts the turn the restart could not stop", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("selection-restart-stop");
    const threadId = ThreadId.make("thread:selection-restart-stop");
    const state = yield* Ref.make<RestartAdapterState>({
      activeTurn: null,
      opened: [],
      started: [],
      closedSessionCount: 0,
      failedReplacementOpen: false,
    });
    const base = makeRestartAdapter(state);
    // A wedged provider ignores the restart's soft cancel; only Stop ends its turn.
    const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
      ...base,
      openSession: (input) =>
        base.openSession(input).pipe(
          Effect.map((session) => ({
            ...session,
            interruptTurn: (interrupt: ProviderAdapter.ProviderAdapterV2InterruptInput) =>
              interrupt.requestRuntimeRestart === true
                ? session.interruptTurn(interrupt)
                : Effect.never,
          })),
        ),
    };

    const result = yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const running = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:selection-restart-stop:create"),
        threadId,
        projectId: ProjectId.make("project:selection-restart-stop"),
        title: "Stop during restart",
        modelSelection: initialSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:selection-restart-stop:first"),
        threadId,
        messageId: MessageId.make("message:selection-restart-stop:first"),
        text: "first",
        attachments: [],
        modelSelection: initialSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* worker.drain();
      yield* Fiber.join(running);
      const runId = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id;

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:selection-restart-stop:steer"),
        threadId,
        messageId: MessageId.make("message:selection-restart-stop:steer"),
        text: "Are you still going?",
        attachments: [],
        modelSelection: initialSelection,
        dispatchMode: { type: "restart_active", targetRunId: runId },
      });
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("command:selection-restart-stop:stop"),
        threadId,
        runId,
      });
      yield* worker.drain();
      return {
        projection: yield* orchestrator.getThreadProjection(threadId),
        captured: yield* Ref.get(state),
      };
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "selection-restart-stop" },
          ProviderAdapterRegistry.layerSingle(adapter),
        ),
      ),
    );

    assert.isNull(result.captured.activeTurn);
    assert.lengthOf(result.captured.started, 1);
    assert.equal(result.projection.runs[0]?.status, "interrupted");
    assert.deepEqual(
      result.projection.providerTurns.map((turn) => turn.status),
      ["interrupted"],
    );
  }),
);

it.live.each([
  { session: "keeps work after an interrupt", closeSessionOnStop: true, stops: 1 },
  { session: "ends its work with the turn", closeSessionOnStop: undefined, stops: 0 },
] as const)(
  "Stop before a steering restart's turn starts reaches the steered turn when its session $session",
  ({ closeSessionOnStop, stops }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const name = `selection-restart-steered-stop-${stops}`;
        const cwd = yield* checkpointWorkspace(name);
        const threadId = ThreadId.make(`thread:${name}`);
        const replacementStarted = yield* Deferred.make<void>();
        const interrupts = yield* Ref.make<ReadonlyArray<string>>([]);
        const state = yield* Ref.make<RestartAdapterState>({
          activeTurn: null,
          opened: [],
          started: [],
          closedSessionCount: 0,
          failedReplacementOpen: false,
        });
        const base = makeRestartAdapter(state);
        const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
          ...base,
          openSession: (input) =>
            base.openSession(input).pipe(
              Effect.map((session) => ({
                ...session,
                ...(closeSessionOnStop === undefined ? {} : { closeSessionOnStop }),
                startTurn: (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
                  turn.providerTurnOrdinal === 1
                    ? session.startTurn(turn)
                    : Deferred.succeed(replacementStarted, undefined).pipe(
                        Effect.andThen(Effect.never),
                      ),
                interruptTurn: (interrupt: ProviderAdapter.ProviderAdapterV2InterruptInput) =>
                  (interrupt.requestRuntimeRestart === true
                    ? Ref.update(interrupts, (seen) => [...seen, interrupt.providerTurnId])
                    : Effect.void
                  ).pipe(Effect.andThen(session.interruptTurn(interrupt))),
              })),
            ),
        };

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const running = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          const send = (key: string, dispatchMode: MessageDispatch["dispatchMode"]) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:${name}:${key}`),
              threadId,
              messageId: MessageId.make(`message:${name}:${key}`),
              text: key,
              attachments: [],
              modelSelection: initialSelection,
              dispatchMode,
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:${name}:create`),
            threadId,
            projectId: ProjectId.make(`project:${name}`),
            title: "Stop during a steering restart",
            modelSelection: initialSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* send("first", { type: "start_immediately" });
          yield* worker.drain();
          yield* Fiber.join(running);
          const steered = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
          const runId = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id;
          yield* send("steer", { type: "restart_active", targetRunId: runId });
          yield* worker.drain().pipe(Effect.forkScoped);
          yield* Deferred.await(replacementStarted);
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make(`command:${name}:stop`),
            threadId,
            runId,
          });
          yield* worker.drain();
          const after = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(after.runs[0]?.status, "interrupted");
          assert.equal(after.providerTurns[0]?.status, "interrupted");
          assert.deepEqual(yield* Ref.get(interrupts), stops === 1 ? [steered.id] : []);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name },
              ProviderAdapterRegistry.layerSingle(adapter),
            ),
          ),
        );
      }),
    ),
);

it.live(
  "restarts the live session on a model change when a newer stopped session record exists",
  () =>
    Effect.gen(function* () {
      const name = "selection-restart-dead-stopped";
      const cwd = yield* checkpointWorkspace(name);
      const threadId = ThreadId.make(`thread:${name}`);
      const state = yield* Ref.make<RestartAdapterState>({
        activeTurn: null,
        opened: [],
        started: [],
        closedSessionCount: 0,
        failedReplacementOpen: true,
      });
      const layerRegistry = ProviderAdapterRegistry.layerSingle(
        makeRestartAdapter(state, exclusiveCapabilities),
      );

      const result = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const dispatch = (step: string, modelSelection: ModelSelection) =>
          Effect.gen(function* () {
            const terminal = yield* orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (event) => event.type === "run.updated" && event.payload.status === "completed",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`${name}:${step}`),
              threadId,
              messageId: MessageId.make(`${name}:${step}`),
              text: step,
              attachments: [],
              modelSelection,
              dispatchMode: { type: "start_immediately" },
            });
            yield* worker.drain();
            yield* Fiber.join(terminal);
            yield* worker.drain();
            return yield* orchestrator.getThreadProjection(threadId);
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${name}:create`),
          threadId,
          projectId: ProjectId.make(`project:${name}`),
          title: name,
          modelSelection: seedSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        const first = yield* dispatch("first", seedSelection);
        const liveSession = first.providerSessions.find(
          (session) => session.status !== "stopped" && session.status !== "error",
        );
        assert.isDefined(liveSession);

        const deadAt = yield* DateTime.now;
        const deadSession: OrchestrationV2ProviderSession = {
          id: ProviderSessionId.make(`session:${name}:dead`),
          driver,
          providerInstanceId,
          status: "ready",
          cwd,
          model: seedSelection.model,
          capabilities: exclusiveCapabilities,
          createdAt: deadAt,
          updatedAt: deadAt,
          lastError: null,
        };
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`event:${name}:dead-attached`),
              type: "provider-session.attached",
              threadId,
              driver,
              providerInstanceId,
              occurredAt: deadAt,
              payload: deadSession,
            },
            {
              id: EventId.make(`event:${name}:dead-updated`),
              type: "provider-session.updated",
              threadId,
              driver,
              providerInstanceId,
              occurredAt: deadAt,
              payload: {
                ...deadSession,
                status: "stopped",
                updatedAt: deadAt,
                lastError: null,
              },
            },
          ],
        });

        const switchCommandId = CommandId.make(`${name}:switch`);
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: switchCommandId,
          threadId,
          modelSelection: replacementSelection,
        });
        yield* worker.drain();
        const storedSwitchEvents = yield* eventSink
          .readByCommandId({ commandId: switchCommandId })
          .pipe(Stream.runCollect);
        const detachedSessionIds = [...storedSwitchEvents].flatMap((stored) =>
          stored.event.type === "provider-session.detached"
            ? [stored.event.payload.providerSessionId]
            : [],
        );

        const second = yield* dispatch("second", replacementSelection);
        return {
          projection: second,
          captured: yield* Ref.get(state),
          liveSessionId: liveSession.id,
          detachedSessionIds,
        };
      }).pipe(Effect.provide(ProviderReplayHarness.layerWithRegistry({ name }, layerRegistry)));

      const { projection, captured } = result;
      assert.lengthOf(projection.runs, 2);
      assert.equal(projection.runs[1]?.modelSelection.model, replacementSelection.model);
      assert.deepEqual(modelSwitches(projection), [
        { from: seedSelection, to: replacementSelection },
      ]);
      assert.deepEqual(result.detachedSessionIds, [result.liveSessionId]);
      assert.equal(captured.closedSessionCount, 1);
      assert.deepEqual(
        captured.opened.map((open) => open.model),
        [seedSelection.model, replacementSelection.model],
      );
      assert.deepEqual(
        captured.started.map((turn) => turn.model),
        [seedSelection.model, replacementSelection.model],
      );
      const servingSession = projection.providerSessions.find(
        (session) =>
          session.id ===
          projection.providerThreads.find(
            (providerThread) => providerThread.id === projection.thread.activeProviderThreadId,
          )?.providerSessionId,
      );
      assert.equal(servingSession?.model, replacementSelection.model);
    }),
);

const accountSwitchModes = [
  "active",
  "idle",
  "selection-command",
  "pooled",
  "active-pooled",
  "active-unreleased",
  "separate-home",
  "active-separate-home",
] as const;

it.live.each(accountSwitchModes)(
  "preserves native history only for compatible account switches (%s)",
  (mode) =>
    Effect.gen(function* () {
      const name = `shared-home-${mode}`;
      const active = mode.startsWith("active");
      const unreleased = mode === "active-unreleased";
      const pooled = mode === "pooled" || mode === "active-pooled" || unreleased;
      const separateHome = mode === "separate-home" || mode === "active-separate-home";
      const cwd = yield* checkpointWorkspace(name);
      const threadId = ThreadId.make(`thread:${name}`);
      const targetId = ProviderInstanceId.make("codex-shadow-account");
      const state = yield* Ref.make<RestartAdapterState>({
        activeTurn: null,
        opened: [],
        started: [],
        closedSessionCount: 0,
        failedReplacementOpen: true,
      });
      const resumes: Array<{
        instanceId: ProviderInstanceId;
        nativeId: string | null | undefined;
      }> = [];
      const unloads: Array<{ instanceId: ProviderInstanceId; resumesBefore: number }> = [];
      const messages: string[] = [];
      const capabilities = pooled ? pooledCapabilities : exclusiveCapabilities;
      const adapters = [providerInstanceId, targetId].map((instanceId) => {
        const base = makeRestartAdapter(state, capabilities, instanceId);
        return {
          ...base,
          openSession: (input) =>
            base.openSession(input).pipe(
              Effect.map((session) => ({
                ...session,
                resumeThread: (input) =>
                  Effect.gen(function* () {
                    resumes.push({
                      instanceId,
                      nativeId: input.providerThread.nativeThreadRef?.nativeId,
                    });
                    return yield* session.resumeThread(input);
                  }),
                unloadThread: () =>
                  Effect.suspend(() => {
                    unloads.push({ instanceId, resumesBefore: resumes.length });
                    return unreleased && unloads.length === 1
                      ? Effect.fail(
                          new ProviderAdapter.ProviderAdapterProtocolError({
                            driver,
                            detail: "thread not closed",
                          }),
                        )
                      : Effect.void;
                  }),
                startTurn: (input) =>
                  Effect.gen(function* () {
                    messages.push(input.message.text);
                    yield* session.startTurn(input);
                  }),
              })),
            ),
        } satisfies ProviderAdapter.ProviderAdapterV2["Service"];
      });
      const layerRegistry = Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
        get: (instanceId) =>
          Effect.succeed(adapters.find((adapter) => adapter.instanceId === instanceId)!),
        list: () => Effect.succeed([providerInstanceId, targetId]),
        getMetadata: (instanceId) =>
          Effect.succeed({
            driver,
            continuationKey: separateHome ? `codex:home:/${instanceId}` : "codex:home:/shared",
            enabled: true,
            capabilities,
          }),
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const selection = {
          ...initialSelection,
          model: active ? initialSelection.model : "complete",
        };
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`${name}:create`),
          threadId,
          projectId: ProjectId.make(`project:${name}`),
          title: name,
          modelSelection: selection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const dispatch = (step: string, modelSelection: ModelSelection, targetRunId?: RunId) =>
          Effect.gen(function* () {
            const terminal = yield* orchestrator.streamDomainEvents.pipe(
              Stream.filter((event) =>
                active && step === "first"
                  ? event.type === "provider-turn.updated" && event.payload.status === "running"
                  : event.type === "run.updated" &&
                    event.payload.userMessageId === `${name}:${step}` &&
                    (unreleased && step === "second"
                      ? event.payload.status === "failed"
                      : // Until the turn-end capture commits, the next message only queues.
                        event.payload.status === "completed" &&
                        event.payload.checkpointId !== null),
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`${name}:${step}`),
              threadId,
              messageId: MessageId.make(`${name}:${step}`),
              text: step,
              attachments: [],
              modelSelection,
              dispatchMode:
                targetRunId === undefined
                  ? { type: "start_immediately" }
                  : { type: "restart_active", targetRunId },
              createdBy: "user",
              creationSource: "web",
            });
            yield* worker.drain();
            yield* Fiber.join(terminal);
            yield* worker.drain();
            return yield* orchestrator.getThreadProjection(threadId);
          });
        const first = yield* dispatch("first", selection);
        const originalThread = first.providerThreads.find(
          (thread) => thread.id === first.thread.activeProviderThreadId,
        )!;
        const targetSelection = { instanceId: targetId, model: "complete" };
        if (mode === "selection-command") {
          yield* orchestrator.dispatch({
            type: "provider.switch",
            commandId: CommandId.make(`${name}:switch`),
            threadId,
            modelSelection: targetSelection,
          });
          yield* worker.drain();
        }
        const second = yield* dispatch(
          "second",
          targetSelection,
          active ? first.runs[0]!.id : undefined,
        );
        if (unreleased) {
          assert.isEmpty(resumes);
          const retried = yield* dispatch("third", targetSelection);
          assert.deepEqual(
            unloads.map((unload) => unload.instanceId),
            [providerInstanceId, providerInstanceId],
          );
          assert.deepEqual(
            resumes.map((resume) => resume.instanceId),
            [targetId],
          );
          // The failed run's message never reached a provider, so it goes along with this one.
          assert.lengthOf(messages, 2);
          assert.match(messages[1]!, /second[\s\S]*third/);
          assert.deepEqual(
            retried.runs.map((run) => run.status),
            ["failed", "completed"],
          );
          assert.deepEqual(
            retried.providerThreads.map((thread) => thread.providerInstanceId),
            [targetId],
          );
          return;
        }
        const targetThread = second.providerThreads.find(
          (thread) => thread.id === second.thread.activeProviderThreadId,
        )!;
        if (separateHome) {
          assert.notEqual(targetThread.id, originalThread.id);
          assert.lengthOf(second.contextHandoffs, 1);
          assert.deepEqual(
            second.turnItems.flatMap((item) =>
              item.type === "handoff" ? [item.contextHandoffId] : [],
            ),
            [second.contextHandoffs[0]!.id],
          );
          assert.lengthOf(second.contextTransfers, 1);
          assert.isEmpty(resumes);
          assert.notEqual(messages[1], "second");
          return;
        }
        assert.equal(targetThread.id, originalThread.id);
        assert.deepEqual(targetThread.nativeThreadRef, originalThread.nativeThreadRef);
        assert.equal(targetThread.providerInstanceId, targetId);
        assert.notEqual(targetThread.providerSessionId, originalThread.providerSessionId);
        assert.isEmpty(second.contextHandoffs);
        assert.isEmpty(second.contextTransfers);
        assert.deepEqual(resumes, [
          { instanceId: targetId, nativeId: originalThread.nativeThreadRef?.nativeId },
        ]);
        assert.deepEqual(messages, ["first", "second"]);
        assert.equal((yield* Ref.get(state)).closedSessionCount, pooled ? 0 : 1);
        if (pooled) {
          assert.deepEqual(unloads, [{ instanceId: providerInstanceId, resumesBefore: 0 }]);
        }
        if (mode === "pooled") {
          assert.isFalse(
            second.providerSessions.some(
              (session) => session.id === originalThread.providerSessionId,
            ),
          );
        }
        const third = yield* dispatch("third", { ...selection, model: "complete" });
        const returnedThread = third.providerThreads.find(
          (thread) => thread.id === third.thread.activeProviderThreadId,
        )!;
        assert.equal(returnedThread.id, originalThread.id);
        assert.deepEqual(returnedThread.nativeThreadRef, originalThread.nativeThreadRef);
        assert.equal(returnedThread.providerInstanceId, providerInstanceId);
        assert.isEmpty(third.contextHandoffs);
        assert.deepEqual(messages, ["first", "second", "third"]);
      }).pipe(Effect.provide(ProviderReplayHarness.layerWithRegistry({ name }, layerRegistry)));
    }),
);

it.live("keeps the preceding scheduled question through a refused reply until acceptance", () =>
  Effect.gen(function* () {
    const name = "scheduled-question-followup";
    const cwd = yield* checkpointWorkspace(name);
    const threadId = ThreadId.make(`thread:${name}`);
    const selection = {
      instanceId: providerInstanceId,
      model: "complete",
    } satisfies ModelSelection;
    const prompts: string[] = [];
    let threadSeq = 0;
    let refuseNextYes = true;
    const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
      instanceId: providerInstanceId,
      driver,
      getCapabilities: () => Effect.succeed(pooledCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" } as const),
      openSession: (sessionInput) =>
        Effect.gen(function* () {
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          const now = yield* DateTime.now;
          return {
            instanceId: providerInstanceId,
            driver,
            providerSessionId: sessionInput.providerSessionId,
            providerSession: {
              id: sessionInput.providerSessionId,
              driver,
              providerInstanceId,
              status: "ready",
              cwd: sessionInput.runtimePolicy.cwd ?? cwd,
              model: sessionInput.modelSelection.model,
              capabilities: pooledCapabilities,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.fromQueue(events),
            ensureThread: (threadInput) =>
              Effect.gen(function* () {
                const createdAt = yield* DateTime.now;
                const seq = ++threadSeq;
                return {
                  id: ProviderThreadId.make(`provider-thread:${threadInput.threadId}:${seq}`),
                  driver,
                  providerInstanceId,
                  providerSessionId: sessionInput.providerSessionId,
                  appThreadId: threadInput.threadId,
                  ownerNodeId: null,
                  nativeThreadRef: {
                    driver,
                    nativeId: `native-thread:${threadInput.threadId}:${seq}`,
                    strength: "strong",
                  },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt,
                  updatedAt: createdAt,
                } satisfies OrchestrationV2ProviderThread;
              }),
            resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
            startTurn: (input) =>
              Effect.gen(function* () {
                prompts.push(input.message.text);
                if (refuseNextYes && input.message.text.endsWith("yes")) {
                  refuseNextYes = false;
                  return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver,
                    threadId: input.threadId,
                    providerThreadId: input.providerThread.id,
                    runId: input.runId,
                    cause: "rate limit exceeded",
                    refusedBeforePrompt: true,
                  });
                }
                const occurredAt = yield* DateTime.now;
                const providerTurnId = ProviderTurnId.make(`provider-turn:${input.attemptId}`);
                const reply = input.message.text.includes("Check the draft")
                  ? "Should I publish the draft?"
                  : input.message.text.includes("Check the build")
                    ? "Should I retry the build?"
                    : "Which action do you mean?";
                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: {
                    id: providerTurnId,
                    providerThreadId: input.providerThread.id,
                    nodeId: input.rootNodeId,
                    runAttemptId: input.attemptId,
                    nativeTurnRef: {
                      driver,
                      nativeId: `native:${providerTurnId}`,
                      strength: "strong",
                    },
                    ordinal: input.providerTurnOrdinal,
                    status: "completed",
                    startedAt: occurredAt,
                    completedAt: occurredAt,
                  },
                });
                yield* Queue.offer(events, {
                  type: "turn_item.updated",
                  driver,
                  turnItem: {
                    id: TurnItemId.make(`turn-item:assistant:${input.attemptId}`),
                    threadId: input.threadId,
                    runId: input.runId,
                    nodeId: input.rootNodeId,
                    providerThreadId: input.providerThread.id,
                    providerTurnId,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: input.runOrdinal * 10,
                    type: "assistant_message",
                    status: "completed",
                    title: null,
                    messageId: MessageId.make(`assistant:${input.attemptId}`),
                    text: reply,
                    streaming: false,
                    startedAt: occurredAt,
                    completedAt: occurredAt,
                    updatedAt: occurredAt,
                  },
                });
                yield* Queue.offer(events, {
                  type: "turn.terminal",
                  driver,
                  providerThreadId: input.providerThread.id,
                  providerTurnId,
                  runOrdinal: input.runOrdinal,
                  status: "completed",
                  failure: null,
                  threadDisposition: "reusable",
                });
              }),
            steerTurn: () => Effect.void,
            interruptTurn: () => Effect.void,
            respondToRuntimeRequest: () => Effect.die("unused respondToRuntimeRequest"),
            readThreadSnapshot: () => Effect.die("unused readThreadSnapshot"),
            rollbackThread: () => Effect.die("unused rollbackThread"),
            forkThread: () => Effect.die("unused forkThread"),
          };
        }),
    };
    const layerRegistry = Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
      get: () => Effect.succeed(adapter),
      list: () => Effect.succeed([providerInstanceId]),
      getMetadata: () =>
        Effect.succeed({
          driver,
          continuationKey: "codex:home:/scheduled",
          enabled: true,
          capabilities: pooledCapabilities,
        }),
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`${name}:create`),
        threadId,
        projectId: ProjectId.make(`project:${name}`),
        title: name,
        modelSelection: selection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const send = (
        step: string,
        text: string,
        expectedStatus: "completed" | "failed",
        extra?: { readonly freshContext?: boolean; readonly scheduledTaskId?: ScheduledTaskId },
      ) =>
        Effect.gen(function* () {
          const terminal = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.threadId === threadId &&
                event.type === "run.updated" &&
                event.payload.status === expectedStatus,
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`${name}:${step}`),
            threadId,
            messageId: MessageId.make(`${name}:${step}`),
            text,
            attachments: [],
            modelSelection: selection,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
            ...(extra?.freshContext === undefined ? {} : { freshContext: extra.freshContext }),
            ...(extra?.scheduledTaskId === undefined
              ? {}
              : { scheduledTaskId: extra.scheduledTaskId }),
          });
          yield* worker.drain();
          yield* Fiber.join(terminal);
          yield* worker.drain();
          return yield* orchestrator.getThreadProjection(threadId);
        });

      yield* send("1", "Check the draft", "completed");
      yield* send("2", "Check the build", "completed", {
        freshContext: true,
        scheduledTaskId: ScheduledTaskId.make("task:build"),
      });
      yield* send("3", "yes", "failed");
      yield* send("4", "yes", "completed");
      const final = yield* send("5", "Retry the build", "completed");

      assert.lengthOf(prompts, 5);
      assert.match(prompts[2]!, /Should I retry the build\?[\s\S]*User message:\nyes$/);
      assert.match(prompts[3]!, /Should I retry the build\?[\s\S]*yes$/);
      assert.equal(prompts[4], "Retry the build");
      assert.notEqual(final.runs[0]?.providerThreadId, final.runs[1]?.providerThreadId);
      assert.equal(final.runs[0]?.providerThreadId, final.runs[2]?.providerThreadId);
      assert.equal(final.runs[0]?.providerThreadId, final.runs[3]?.providerThreadId);
      assert.equal(final.runs[0]?.providerThreadId, final.runs[4]?.providerThreadId);
    }).pipe(Effect.provide(ProviderReplayHarness.layerWithRegistry({ name }, layerRegistry)));
  }),
);
