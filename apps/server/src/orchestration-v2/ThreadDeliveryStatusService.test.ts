import { assert, describe, it, vi } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  TextGenerationError,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as EventSink from "./EventSink.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadDeliveryStatus from "./ThreadDeliveryStatusService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";

const projectId = ProjectId.make("project:delivery-status");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in delivery status tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

function makeHarness(
  options: {
    readonly classify?: TextGeneration.TextGeneration["Service"]["classifyThreadDeliveryStatus"];
  } = {},
) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const classifyThreadDeliveryStatus = vi.fn(
    options.classify ??
      (() =>
        Effect.succeed({
          merged: false,
          deployed: false,
          inReview: false,
          awaitingCommit: false,
          awaitingPush: false,
          awaitingMerge: false,
        })),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-delivery-status" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      textGeneration: { classifyThreadDeliveryStatus },
    },
  );
  const createdAt = "2026-06-20T00:00:00.000Z";
  const layerProject = Layer.effectDiscard(
    Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
      projects.apply({
        sequence: 0,
        eventId: EventId.make(`created:${projectId}`),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: createdAt,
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
          createdAt,
          updatedAt: createdAt,
        },
      }),
    ).pipe(Effect.orDie),
  ).pipe(Layer.provide(ProjectStore.layer.pipe(Layer.provide(layerDatabase))));
  return {
    layer: Layer.mergeAll(layerOrchestrator, layerProject, layerDatabase),
    classifyThreadDeliveryStatus,
  };
}

function createThread(thread: string) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const threadId = ThreadId.make(thread);
    yield* threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${thread}`),
      threadId,
      projectId,
      title: "Delivery status thread",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    return threadId;
  });
}

function recordExchange(input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly ordinal: number;
  readonly user: string;
  readonly assistant: string;
}) {
  return Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make(`${input.threadId}:provider`);
    const userMessageId = MessageId.make(`${input.runId}:user`);
    const assistantMessageId = MessageId.make(`${input.runId}:assistant`);
    yield* eventSink.writeWithEffects({
      events: [
        {
          id: EventId.make(`${input.runId}:run`),
          type: "run.created",
          threadId: input.threadId,
          runId: input.runId,
          occurredAt: now,
          payload: {
            id: input.runId,
            threadId: input.threadId,
            ordinal: input.ordinal,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            providerThreadId,
            userMessageId,
            status: "completed",
            activeAttemptId: null,
            rootNodeId: null,
            checkpointId: null,
            contextHandoffId: null,
            requestedAt: now,
            startedAt: now,
            completedAt: now,
          },
        },
        {
          id: EventId.make(`${input.runId}:user`),
          type: "message.updated",
          threadId: input.threadId,
          runId: input.runId,
          occurredAt: now,
          payload: {
            id: userMessageId,
            threadId: input.threadId,
            runId: input.runId,
            nodeId: null,
            role: "user",
            text: input.user,
            attachments: [],
            streaming: false,
            createdBy: "user" as const,
            creationSource: "web" as const,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`${input.runId}:assistant`),
          type: "message.updated",
          threadId: input.threadId,
          runId: input.runId,
          occurredAt: now,
          payload: {
            id: assistantMessageId,
            threadId: input.threadId,
            runId: input.runId,
            nodeId: null,
            role: "assistant",
            text: input.assistant,
            attachments: [],
            streaming: false,
            createdBy: "user" as const,
            creationSource: "web" as const,
            createdAt: now,
            updatedAt: now,
          },
        },
      ],
      effects: [],
    });
    return assistantMessageId;
  });
}

describe("ThreadDeliveryStatusService", () => {
  it.effect(
    "classifies the latest assistant message, passes previous status on updates, and keeps updatedAt unchanged",
    () => {
      const harness = makeHarness({
        classify: (input) =>
          Effect.succeed({
            merged:
              input.assistantMessage.includes("merged") || input.previousStatus?.merged === true,
            deployed: input.assistantMessage.includes("deployed"),
            inReview: input.assistantMessage.includes("in review"),
            awaitingCommit: input.assistantMessage.includes("commit?"),
            awaitingPush: input.assistantMessage.includes("push?"),
            awaitingMerge: input.assistantMessage.includes("merge?"),
          }),
      });
      return Effect.gen(function* () {
        const deliveryStatus = yield* ThreadDeliveryStatus.ThreadDeliveryStatusService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const threadId = yield* createThread("thread:delivery-status-1");
        const firstMessageId = yield* recordExchange({
          threadId,
          runId: RunId.make("run:1"),
          ordinal: 1,
          user: "Merge PR #42",
          assistant: "PR #42 has been merged into main.",
        });
        const beforeFirst = (yield* threads.getThreadProjection(threadId)).thread.updatedAt;

        yield* deliveryStatus.execute({ threadId, messageId: firstMessageId });

        const afterFirst = (yield* threads.getThreadProjection(threadId)).thread;
        assert.deepStrictEqual(
          {
            merged: afterFirst.deliveryStatus?.merged,
            deployed: afterFirst.deliveryStatus?.deployed,
            inReview: afterFirst.deliveryStatus?.inReview,
            awaitingCommit: afterFirst.deliveryStatus?.awaitingCommit,
            awaitingPush: afterFirst.deliveryStatus?.awaitingPush,
            awaitingMerge: afterFirst.deliveryStatus?.awaitingMerge,
            messageId: afterFirst.deliveryStatus?.messageId,
          },
          {
            merged: true,
            deployed: false,
            inReview: false,
            awaitingCommit: false,
            awaitingPush: false,
            awaitingMerge: false,
            messageId: firstMessageId,
          },
        );
        assert.strictEqual(
          DateTime.toEpochMillis(afterFirst.updatedAt),
          DateTime.toEpochMillis(beforeFirst),
        );

        const secondMessageId = yield* recordExchange({
          threadId,
          runId: RunId.make("run:2"),
          ordinal: 2,
          user: "Deploy it now",
          assistant: "Production release deployed cleanly.",
        });
        yield* deliveryStatus.execute({ threadId, messageId: secondMessageId });

        const afterSecond = (yield* threads.getThreadProjection(threadId)).thread;
        assert.deepStrictEqual(
          {
            merged: afterSecond.deliveryStatus?.merged,
            deployed: afterSecond.deliveryStatus?.deployed,
            inReview: afterSecond.deliveryStatus?.inReview,
            awaitingCommit: afterSecond.deliveryStatus?.awaitingCommit,
            awaitingPush: afterSecond.deliveryStatus?.awaitingPush,
            awaitingMerge: afterSecond.deliveryStatus?.awaitingMerge,
            messageId: afterSecond.deliveryStatus?.messageId,
          },
          {
            merged: true,
            deployed: true,
            inReview: false,
            awaitingCommit: false,
            awaitingPush: false,
            awaitingMerge: false,
            messageId: secondMessageId,
          },
        );
        assert.strictEqual(harness.classifyThreadDeliveryStatus.mock.calls.length, 2);
        assert.deepStrictEqual(
          harness.classifyThreadDeliveryStatus.mock.calls[1]?.[0].previousStatus,
          {
            merged: true,
            deployed: false,
          },
        );
        assert.strictEqual(
          harness.classifyThreadDeliveryStatus.mock.calls[1]?.[0].userMessage,
          "Deploy it now",
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("ignores stale classification requests superseded by a newer assistant message", () => {
    const harness = makeHarness({
      classify: () =>
        Effect.succeed({
          merged: true,
          deployed: true,
          inReview: false,
          awaitingCommit: false,
          awaitingPush: false,
          awaitingMerge: false,
        }),
    });
    return Effect.gen(function* () {
      const deliveryStatus = yield* ThreadDeliveryStatus.ThreadDeliveryStatusService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const threadId = yield* createThread("thread:delivery-status-stale");
      const firstMessageId = yield* recordExchange({
        threadId,
        runId: RunId.make("run:stale-1"),
        ordinal: 1,
        user: "Merge it",
        assistant: "Merged PR #1.",
      });
      yield* recordExchange({
        threadId,
        runId: RunId.make("run:stale-2"),
        ordinal: 2,
        user: "Revert it",
        assistant: "Reverted PR #1.",
      });

      yield* deliveryStatus.execute({ threadId, messageId: firstMessageId });

      assert.strictEqual(harness.classifyThreadDeliveryStatus.mock.calls.length, 0);
      assert.isNull((yield* threads.getThreadProjection(threadId)).thread.deliveryStatus ?? null);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("swallows text generation errors without throwing or overwriting prior status", () => {
    const harness = makeHarness({
      classify: () =>
        Effect.fail(
          new TextGenerationError({
            operation: "classifyThreadDeliveryStatus",
            detail: "Model offline",
          }),
        ),
    });
    return Effect.gen(function* () {
      const deliveryStatus = yield* ThreadDeliveryStatus.ThreadDeliveryStatusService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const threadId = yield* createThread("thread:delivery-status-error");
      const messageId = yield* recordExchange({
        threadId,
        runId: RunId.make("run:err-1"),
        ordinal: 1,
        user: "Ship it",
        assistant: "Deployed to production.",
      });

      yield* deliveryStatus.execute({ threadId, messageId });

      assert.strictEqual(harness.classifyThreadDeliveryStatus.mock.calls.length, 1);
      assert.isNull((yield* threads.getThreadProjection(threadId)).thread.deliveryStatus ?? null);
    }).pipe(Effect.provide(harness.layer));
  });
});
