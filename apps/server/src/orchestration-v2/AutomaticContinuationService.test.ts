import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as EventSink from "./EventSink.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as AutomaticContinuationService from "./AutomaticContinuationService.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import { AUTOMATIC_CONTINUATION_PREFIX } from "./automaticContinuation.ts";

const decodeCompletionContext = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      messages: Schema.Array(Schema.Struct({ role: Schema.String, text: Schema.String })),
      finalAnswer: Schema.String,
    }),
  ),
);

const projectId = ProjectId.make("project:automatic-continuation");
const threadId = ThreadId.make("thread:automatic-continuation");
const runId = RunId.make("run:automatic-continuation");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "test-model" };
const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Automatic continuation tests do not start providers."),
};

function harness(
  assessTurnCompletion: NonNullable<
    TextGeneration.TextGeneration["Service"]["assessTurnCompletion"]
  >,
  enabled = true,
  maxRetries = 2,
) {
  const database = SqlitePersistence.layerMemory;
  const runtime = ProviderReplayHarness.layerWithRegistry(
    { name: "automatic-continuation" },
    ProviderAdapterRegistry.layerSingle(adapter),
    {
      databaseLayer: database,
      runEffectWorker: false,
      settings: {
        automaticContinuationEnabled: enabled,
        automaticContinuationMaxRetries: maxRetries,
      },
      textGeneration: { assessTurnCompletion },
    },
  );
  return AutomaticContinuationService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        runtime,
        ProjectStore.layer.pipe(Layer.provide(database)),
        ServerSettings.layerTest({
          automaticContinuationEnabled: enabled,
          automaticContinuationMaxRetries: maxRetries,
        }),
      ),
    ),
  );
}

const setup = Effect.gen(function* () {
  const projects = yield* ProjectStore.ProjectStoreV2;
  yield* projects.apply({
    sequence: 0,
    eventId: EventId.make("project-created"),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: "2026-12-01T00:00:00.000Z",
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Project",
      workspaceRoot: "/repo",
      defaultModelSelection: modelSelection,
      scripts: [],
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
  });
  const engine = yield* Orchestrator.OrchestratorV2;
  yield* engine.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create"),
    threadId,
    projectId,
    title: "Continue test",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* recordRun({
    threadId,
    runId,
    ordinal: 1,
    user: "Finish implementing native matching.",
    assistant: "Candidate signatures are ready. The live whitelist is not connected yet.",
  });
  const records = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadRecords(threadId, [
    "runs",
  ]);
  return {
    id: EventId.make("completed"),
    type: "run.updated",
    threadId,
    runId,
    occurredAt: yield* DateTime.now,
    payload: records.runs[0]!,
  } satisfies OrchestrationV2DomainEvent;
});

function recordRun(input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly ordinal: number;
  readonly user: string;
  readonly assistant: string;
  readonly status?: "completed" | "rolled_back" | "cancelled";
  readonly userMessageId?: MessageId;
  readonly manualContinuationOfRunId?: RunId;
  readonly restartContinuationOfRunId?: RunId;
}) {
  return Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make(`${input.threadId}:provider`);
    const message = (role: "user" | "assistant", text: string) => ({
      id: EventId.make(`${input.runId}:${role}`),
      type: "message.updated" as const,
      threadId: input.threadId,
      runId: input.runId,
      occurredAt: now,
      payload: {
        id:
          role === "user"
            ? (input.userMessageId ?? MessageId.make(`${input.runId}:${role}`))
            : MessageId.make(`${input.runId}:${role}`),
        threadId: input.threadId,
        runId: input.runId,
        nodeId: null,
        role,
        text,
        attachments: [],
        streaming: false,
        createdBy:
          role === "user" && !input.userMessageId?.startsWith(AUTOMATIC_CONTINUATION_PREFIX)
            ? ("user" as const)
            : ("agent" as const),
        creationSource: "web" as const,
        createdAt: now,
        updatedAt: now,
      },
    });
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`${input.runId}:created`),
          type: "run.created",
          threadId: input.threadId,
          runId: input.runId,
          occurredAt: now,
          payload: {
            ...(input.manualContinuationOfRunId === undefined
              ? {}
              : { manualContinuationOfRunId: input.manualContinuationOfRunId }),
            ...(input.restartContinuationOfRunId === undefined
              ? {}
              : { restartContinuationOfRunId: input.restartContinuationOfRunId }),
            id: input.runId,
            threadId: input.threadId,
            ordinal: input.ordinal,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: input.userMessageId ?? MessageId.make(`${input.runId}:user`),
            rootNodeId: null,
            activeAttemptId: null,
            status: input.status ?? "completed",
            requestedAt: now,
            startedAt: input.status === "cancelled" ? null : now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
        {
          id: EventId.make(`${input.runId}:provider-thread`),
          type: "provider-thread.updated",
          threadId: input.threadId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver: adapter.driver,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId: null,
            appThreadId: input.threadId,
            ownerNodeId: null,
            nativeThreadRef: { driver: adapter.driver, nativeId: "native", strength: "strong" },
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: 1,
            lastRunOrdinal: input.ordinal,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        message("user", input.user),
        message("assistant", input.assistant),
      ],
    });
  });
}

it.effect.each([0, 2])(
  "continues unfinished work once with %i cancelled queued turns and rejects stale verdicts",
  (cancelledTurns) =>
    Effect.gen(function* () {
      const event = yield* setup;
      for (let ordinal = 2; ordinal <= cancelledTurns + 1; ordinal++) {
        yield* TestClock.adjust(1);
        yield* recordRun({
          threadId,
          runId: RunId.make(`run:cancelled:${ordinal}`),
          ordinal,
          status: "cancelled",
          user: "Clarification steered to the running turn.",
          assistant: "",
        });
      }
      yield* TestClock.adjust(1);
      const now = yield* DateTime.now;
      const completed = {
        ...event,
        occurredAt: now,
        payload: { ...event.payload, completedAt: now },
      };
      yield* (yield* EventSink.EventSinkV2).write({ events: [completed] });
      const service = yield* AutomaticContinuationService.AutomaticContinuationService;
      yield* service.handle(completed);
      yield* service.handle(completed);
      const records = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadRecords(threadId, [
        "messages",
        "runs",
      ]);
      assert.strictEqual(
        records.messages.filter((message) => message.id.startsWith(AUTOMATIC_CONTINUATION_PREFIX))
          .length,
        1,
      );
      assert.strictEqual(records.runs.length, cancelledTurns + 2);
      const engine = yield* Orchestrator.OrchestratorV2;
      yield* engine.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("stale-verdict"),
        threadId,
        messageId: MessageId.make("stale-verdict"),
        automaticContinuationOfRunId: runId,
        text: "Continue",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      const after = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadRecords(threadId, [
        "messages",
      ]);
      assert.isFalse(after.messages.some((message) => message.id === "stale-verdict"));
    }).pipe(
      Effect.provide(
        harness(() => Effect.succeed({ continue: true, reason: "Unfinished implementation" })),
      ),
      Effect.scoped,
    ),
);

it.effect("leaves completed answers alone and respects the off switch", () =>
  Effect.gen(function* () {
    const event = yield* setup;
    yield* (yield* AutomaticContinuationService.AutomaticContinuationService).handle(event);
    const records = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadRecords(threadId, [
      "runs",
    ]);
    assert.strictEqual(records.runs.length, 1);
  }).pipe(
    Effect.provide(harness(() => Effect.die("Disabled assessment must not run"), false)),
    Effect.scoped,
  ),
);

it.effect("cancels the assessment when the thread resumes and ignores its late answer", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const cancelled = yield* Deferred.make<void>();
    const reply = yield* Deferred.make<{ continue: boolean; reason: string }>();
    yield* Effect.gen(function* () {
      const event = yield* setup;
      const service = yield* AutomaticContinuationService.AutomaticContinuationService;
      yield* service.start();
      yield* (yield* EventSink.EventSinkV2).write({ events: [event] });
      yield* Deferred.await(started);
      yield* (yield* Orchestrator.OrchestratorV2).dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("new-user-message"),
        threadId,
        messageId: MessageId.make("new-user-message"),
        text: "Change direction",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* Deferred.await(cancelled);
      yield* Deferred.succeed(reply, { continue: true, reason: "Late verdict" });
      const records = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadRecords(threadId, [
        "messages",
      ]);
      assert.isFalse(
        records.messages.some((message) => message.id.startsWith(AUTOMATIC_CONTINUATION_PREFIX)),
      );
    }).pipe(
      Effect.provide(
        harness(() =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(reply)),
            Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined)),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect.each([0, 1, 2, 4, 10, 25])(
  "stops at the configured limit of %i automatic retries",
  (maxRetries) =>
    Effect.gen(function* () {
      yield* setup;
      for (let ordinal = 2; ordinal <= maxRetries + 1; ordinal++) {
        yield* recordRun({
          threadId,
          runId: RunId.make(`run:auto:${ordinal}`),
          ordinal,
          userMessageId: MessageId.make(`${AUTOMATIC_CONTINUATION_PREFIX}${ordinal}`),
          user: "Continue",
          assistant: "There is still work to do.",
        });
      }
      const records = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadRecords(threadId, [
        "runs",
      ]);
      const run = records.runs.find((run) => run.ordinal === maxRetries + 1)!;
      yield* (yield* AutomaticContinuationService.AutomaticContinuationService).handle({
        id: EventId.make("cap-completed"),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: yield* DateTime.now,
        payload: run,
      });
      const after = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadRecords(threadId, [
        "runs",
      ]);
      assert.strictEqual(after.runs.length, maxRetries + 1);
    }).pipe(
      Effect.provide(
        harness(() => Effect.die("Retry limit must skip assessment"), true, maxRetries),
      ),
      Effect.scoped,
    ),
);

it.effect.each(["manualContinuationOfRunId", "restartContinuationOfRunId"] as const)(
  "resets the retry allowance after %s",
  (interaction) =>
    Effect.gen(function* () {
      yield* setup;
      for (const ordinal of [2, 3]) {
        yield* recordRun({
          threadId,
          runId: RunId.make(`run:auto:${ordinal}`),
          ordinal,
          userMessageId: MessageId.make(`${AUTOMATIC_CONTINUATION_PREFIX}${ordinal}`),
          user: "Continue",
          assistant: "There is still work to do.",
        });
      }
      const manualRunId = RunId.make("run:manual-resume");
      yield* recordRun({
        threadId,
        runId: manualRunId,
        ordinal: 4,
        [interaction]: RunId.make("run:auto:3"),
        user: "",
        assistant: "Still working on the next step.",
      });
      const records = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadRecords(threadId, [
        "runs",
      ]);
      yield* (yield* AutomaticContinuationService.AutomaticContinuationService).handle({
        id: EventId.make("resumed-completed"),
        type: "run.updated",
        threadId,
        runId: manualRunId,
        occurredAt: yield* DateTime.now,
        payload: records.runs.find((run) => run.id === manualRunId)!,
      });
      const after = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadRecords(threadId, [
        "runs",
      ]);
      assert.strictEqual(after.runs.length, 5);
    }).pipe(
      Effect.provide(harness(() => Effect.succeed({ continue: true, reason: "Still unfinished" }))),
      Effect.scoped,
    ),
);

it.effect("allows more than two retries when the configured cap is higher", () =>
  Effect.gen(function* () {
    yield* setup;
    for (const ordinal of [2, 3, 4]) {
      yield* recordRun({
        threadId,
        runId: RunId.make(`run:auto:${ordinal}`),
        ordinal,
        userMessageId: MessageId.make(`${AUTOMATIC_CONTINUATION_PREFIX}${ordinal}`),
        user: "Continue",
        assistant: "Still unfinished.",
      });
    }
    const records = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadRecords(threadId, [
      "runs",
    ]);
    const run = records.runs.find((run) => run.ordinal === 4)!;
    yield* (yield* AutomaticContinuationService.AutomaticContinuationService).handle({
      id: EventId.make("custom-cap-completed"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: yield* DateTime.now,
      payload: run,
    });
    const after = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadRecords(threadId, [
      "runs",
    ]);
    assert.strictEqual(after.runs.length, 5);
  }).pipe(
    Effect.provide(
      harness(() => Effect.succeed({ continue: true, reason: "Still unfinished" }), true, 4),
    ),
    Effect.scoped,
  ),
);

it.effect("keeps a completed answer stopped when assessment says no", () =>
  Effect.gen(function* () {
    const event = yield* setup;
    yield* (yield* AutomaticContinuationService.AutomaticContinuationService).handle(event);
    const records = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadRecords(threadId, [
      "runs",
    ]);
    assert.strictEqual(records.runs.length, 1);
  }).pipe(
    Effect.provide(harness(() => Effect.succeed({ continue: false, reason: "Finished" }))),
    Effect.scoped,
  ),
);

it.effect("resets an exhausted allowance when a manual message steers the same run", () =>
  Effect.gen(function* () {
    yield* setup;
    for (const ordinal of [2, 3]) {
      yield* recordRun({
        threadId,
        runId: RunId.make(`run:auto:${ordinal}`),
        ordinal,
        userMessageId: MessageId.make(`${AUTOMATIC_CONTINUATION_PREFIX}${ordinal}`),
        user: "Continue",
        assistant: "Still unfinished.",
      });
    }
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    assert.strictEqual(yield* projections.getAutomaticContinuationCount(threadId), 2);
    yield* TestClock.adjust(1);
    const now = yield* DateTime.now;
    const resumedRunId = RunId.make("run:auto:3");
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        {
          id: EventId.make("manual-steer"),
          type: "message.updated",
          threadId,
          runId: resumedRunId,
          occurredAt: now,
          payload: {
            id: MessageId.make("manual-steer"),
            threadId,
            runId: resumedRunId,
            nodeId: null,
            role: "user",
            text: "Keep going with the native approach.",
            attachments: [],
            streaming: false,
            createdBy: "user",
            creationSource: "web",
            createdAt: now,
            updatedAt: now,
          },
        },
      ],
    });
    assert.strictEqual(yield* projections.getAutomaticContinuationCount(threadId), 0);
    const records = yield* projections.getThreadRecords(threadId, ["runs"]);
    yield* (yield* AutomaticContinuationService.AutomaticContinuationService).handle({
      id: EventId.make("steered-completed"),
      type: "run.updated",
      threadId,
      runId: resumedRunId,
      occurredAt: now,
      payload: records.runs.find((run) => run.id === resumedRunId)!,
    });
    const after = yield* projections.getThreadRecords(threadId, ["runs"]);
    assert.strictEqual(after.runs.length, 4);
    assert.strictEqual(yield* projections.getAutomaticContinuationCount(threadId), 1);
  }).pipe(
    Effect.provide(harness(() => Effect.succeed({ continue: true, reason: "Still unfinished" }))),
    Effect.scoped,
  ),
);

it.effect(
  "assesses the whole conversation with steering and final answers, without progress or automatic messages",
  () =>
    Effect.gen(function* () {
      const captured = yield* Deferred.make<string>();
      const longFinal = "Unfinished native implementation. ".repeat(400);
      yield* Effect.gen(function* () {
        yield* setup;
        for (let ordinal = 2; ordinal <= 20; ordinal++) {
          yield* TestClock.adjust(1);
          yield* recordRun({
            threadId,
            runId: RunId.make(`run:history:${ordinal}`),
            ordinal,
            user: `User instruction ${ordinal}`,
            assistant: `Final answer ${ordinal}`,
          });
        }
        const latestRunId = RunId.make("run:history:20");
        let ordinal = 1;
        for (const entry of [
          { id: "steering", role: "user", createdBy: "user", text: "Use the native route only." },
          {
            id: "automatic-wake",
            role: "user",
            createdBy: "agent",
            text: "Background task completed.",
          },
          {
            id: "progress",
            role: "assistant",
            createdBy: "agent",
            phase: "commentary",
            text: "Investigating.",
          },
          {
            id: "final",
            role: "assistant",
            createdBy: "agent",
            phase: "final_answer",
            text: longFinal,
          },
          {
            id: "late-progress",
            role: "assistant",
            createdBy: "agent",
            phase: "commentary",
            text: "A late progress report.",
          },
        ] as const) {
          yield* TestClock.adjust(1);
          const now = yield* DateTime.now;
          const messageId = MessageId.make(entry.id);
          const events: OrchestrationV2DomainEvent[] = [
            {
              id: EventId.make(entry.id),
              type: "message.updated",
              threadId,
              runId: latestRunId,
              occurredAt: now,
              payload: {
                id: messageId,
                threadId,
                runId: latestRunId,
                nodeId: null,
                role: entry.role,
                text: entry.text,
                createdBy: entry.createdBy,
                creationSource: "web",
                attachments: [],
                streaming: false,
                createdAt: now,
                updatedAt: now,
              },
            },
          ];
          if ("phase" in entry)
            events.push({
              id: EventId.make(`item:${entry.id}`),
              type: "turn-item.updated",
              threadId,
              runId: latestRunId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`item:${entry.id}`),
                type: "assistant_message",
                streaming: false,
                threadId,
                runId: latestRunId,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: ordinal++,
                status: "completed",
                title: null,
                messageId,
                text: entry.text,
                phase: entry.phase,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            });
          yield* (yield* EventSink.EventSinkV2).write({ events });
        }
        const records = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadRecords(
          threadId,
          ["runs"],
          { latestRunLimit: 1 },
        );
        yield* (yield* AutomaticContinuationService.AutomaticContinuationService).handle({
          id: EventId.make("whole-history-completed"),
          type: "run.updated",
          threadId,
          runId: latestRunId,
          occurredAt: yield* DateTime.now,
          payload: records.runs[0]!,
        });
        const context = yield* decodeCompletionContext(yield* Deferred.await(captured));
        assert.strictEqual(context.messages[0]?.text, "Finish implementing native matching.");
        assert.strictEqual(context.messages.length, 41);
        assert.strictEqual(
          context.messages.filter((message) => message.role === "assistant").length,
          20,
        );
        assert.isTrue(
          context.messages.some((message) => message.text === "Use the native route only."),
        );
        assert.isFalse(
          context.messages.some((message) =>
            ["Investigating.", "A late progress report.", "Background task completed."].includes(
              message.text,
            ),
          ),
        );
        assert.strictEqual(context.finalAnswer, longFinal);
        assert.strictEqual(
          context.messages.findLast((message) => message.role === "assistant")?.text,
          longFinal,
        );
      }).pipe(
        Effect.provide(
          harness((input) =>
            Deferred.succeed(captured, input.context).pipe(
              Effect.as({ continue: false, reason: "Test packet captured" }),
            ),
          ),
        ),
      );
    }).pipe(Effect.scoped),
);
