import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "question-answer-dispatch" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const createThread = (threadId: ThreadId, runtimeMode: "approval-required" | "full-access") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:question-answer-dispatch"),
      title: "Question test",
      modelSelection: { instanceId, model: "gpt-5" },
      runtimeMode,
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  });

it.layer(layerTest)("QuestionAnswerDispatch", (it) => {
  it.effect("keeps queueHeld false when queueAhead releases and shifts held runs", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("thread:queue-ahead-held");
      const now = DateTime.makeUnsafe("2026-07-29T00:00:00.000Z");

      yield* createThread(threadId, "full-access");

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:active"),
        threadId,
        messageId: MessageId.make("message:active"),
        text: "Active turn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });

      const activeProjection = yield* projections.getThreadProjection(threadId);
      const activeRun = activeProjection?.runs[0];
      assert.isDefined(activeRun);
      if (activeRun!.status !== "running") {
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:activate-run"),
              threadId,
              type: "run.updated",
              occurredAt: now,
              payload: { ...activeRun!, status: "running", startedAt: now },
            },
          ],
        });
      }

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:held"),
        threadId,
        messageId: MessageId.make("message:held"),
        text: "Later follow-up",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });

      const beforeProjection = yield* projections.getThreadProjection(threadId);
      const queuedRun = beforeProjection?.runs.find((run) => run.status === "queued");
      assert.isDefined(queuedRun);

      yield* sink.write({
        events: [
          {
            id: EventId.make("event:hold-run"),
            threadId,
            type: "run.updated",
            occurredAt: now,
            payload: { ...queuedRun!, queueHeld: true },
          },
        ],
      });

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:queue-ahead"),
        threadId,
        messageId: MessageId.make("message:answer"),
        text: "Answer first",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        queueAhead: true,
        createdBy: "user",
        creationSource: "web",
      });

      const projection = yield* projections.getThreadProjection(threadId);
      const queuedRuns = (projection?.runs ?? [])
        .filter((run) => run.status === "queued")
        .toSorted((a, b) => (a.queuePosition ?? 99) - (b.queuePosition ?? 99));

      assert.equal(queuedRuns.length, 2);
      assert.equal(queuedRuns[0]?.userMessageId, MessageId.make("message:answer"));
      assert.equal(queuedRuns[0]?.queuePosition, 1);
      assert.notEqual(queuedRuns[0]?.queueHeld, true);
      assert.equal(queuedRuns[1]?.id, queuedRun!.id);
      assert.equal(queuedRuns[1]?.queuePosition, 2);
      assert.equal(queuedRuns[1]?.queueHeld, false);
    }),
  );

  it.effect("starts a queueAhead answer before a follow-up queued behind an ended run", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("thread:queue-ahead-ended-run");
      const now = DateTime.makeUnsafe("2026-07-29T00:00:00.000Z");

      yield* createThread(threadId, "full-access");

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:ended-active"),
        threadId,
        messageId: MessageId.make("message:ended-active"),
        text: "Active turn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const activeRun = (yield* projections.getThreadProjection(threadId))!.runs[0]!;
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:ended-run-running"),
            threadId,
            type: "run.updated",
            occurredAt: now,
            payload: { ...activeRun, status: "running", startedAt: now },
          },
        ],
      });

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:ended-follow-up"),
        threadId,
        messageId: MessageId.make("message:ended-follow-up"),
        text: "Follow-up B",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });

      // Hold B across the run's completion so the run-end reaction leaves it queued, then release it:
      // the run is checkpointed, but the reaction has not started follow-up B yet.
      const queuedFollowUp = (yield* projections.getThreadProjection(threadId))!.runs.find(
        (run) => run.status === "queued",
      )!;
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:ended-follow-up-held"),
            threadId,
            type: "run.updated",
            occurredAt: now,
            payload: { ...queuedFollowUp, queueHeld: true },
          },
          {
            id: EventId.make("event:ended-run-completed"),
            threadId,
            type: "run.updated",
            occurredAt: now,
            payload: { ...activeRun, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:ended-follow-up-released"),
            threadId,
            type: "run.updated",
            occurredAt: now,
            payload: { ...queuedFollowUp, queueHeld: false },
          },
        ],
      });
      assert.equal(
        (yield* projections.getThreadProjection(threadId))!.runs.find(
          (run) => run.id === queuedFollowUp.id,
        )?.status,
        "queued",
      );

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:ended-answer"),
        threadId,
        messageId: MessageId.make("message:ended-answer"),
        text: "Answer first",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        queueAhead: true,
        createdBy: "user",
        creationSource: "web",
      });

      const runs = (yield* projections.getThreadProjection(threadId))!.runs;
      const answerRun = runs.find((run) => run.userMessageId === "message:ended-answer");
      const followUpRun = runs.find((run) => run.userMessageId === "message:ended-follow-up");
      assert.isDefined(answerRun);
      assert.equal(followUpRun?.status, "queued");
      assert.notEqual(answerRun?.status, "queued");
    }),
  );

  it.effect(
    "dismissUserInputRequestId cancels a live user_input atomically on success and leaves it pending on refusal",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make("thread:atomic-dismiss");
        const requestId = RuntimeRequestId.make("request:live-question");
        const now = DateTime.makeUnsafe("2026-07-29T00:00:00.000Z");

        yield* createThread(threadId, "full-access");

        const sessionId = ProviderSessionId.make("session:live-question");
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:live-session"),
              threadId,
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: instanceId,
              type: "provider-session.attached",
              occurredAt: now,
              payload: {
                id: sessionId,
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: instanceId,
                status: "running",
                cwd: "/workspace",
                model: "gpt-5",
                capabilities: CodexProviderCapabilitiesV2,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
            },
            {
              id: EventId.make("event:live-question"),
              threadId,
              type: "runtime-request.updated",
              occurredAt: now,
              payload: {
                id: requestId,
                nodeId: NodeId.make("node:live-question"),
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "user_input",
                status: "pending",
                responseCapability: {
                  type: "live",
                  providerSessionId: sessionId,
                },
                createdAt: now,
                resolvedAt: null,
              },
            },
          ],
        });

        const refused = yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:refused-takeover"),
            threadId,
            messageId: MessageId.make("message:refused"),
            text: "Takeover blocked by policy",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            dismissUserInputRequestId: requestId,
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(
            Effect.provideService(DispatchModeLimit, {
              runtimeMode: "approval-required",
              interactionMode: "default",
            }),
            Effect.flip,
          );
        assert.equal(refused._tag, "OrchestratorThreadAboveModeLimitError");

        const stillPending = yield* projections.getRuntimeRequest(threadId, requestId);
        assert.equal(stillPending?.status, "pending");

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:accepted-takeover"),
          threadId,
          messageId: MessageId.make("message:accepted"),
          text: "Accepted takeover",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          queueAhead: true,
          dismissUserInputRequestId: requestId,
          createdBy: "user",
          creationSource: "web",
        });

        const resolved = yield* projections.getRuntimeRequest(threadId, requestId);
        assert.equal(resolved?.status, "resolved");
        assert.equal(resolved?.decision, "cancel");

        const projection = yield* projections.getThreadProjection(threadId);
        assert.isTrue(
          projection?.messages.some(
            (message) =>
              message.id === MessageId.make("message:accepted") &&
              message.text === "Accepted takeover",
          ),
        );
        assert.isTrue(
          projection?.runs.some((run) => run.userMessageId === MessageId.make("message:accepted")),
        );
      }),
  );
});
