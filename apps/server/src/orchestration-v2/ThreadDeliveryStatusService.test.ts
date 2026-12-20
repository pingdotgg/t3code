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
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import type * as ServerSettings from "../serverSettings.ts";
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
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  } = {},
) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const classifyThreadDeliveryStatus = vi.fn(
    options.classify ?? (() => Effect.succeed({ matchedRuleIds: [] })),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-delivery-status" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      textGeneration: { classifyThreadDeliveryStatus },
      ...(options.settings ? { settings: options.settings } : {}),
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
  readonly runStatus?: "completed" | "running";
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
            status: input.runStatus ?? "completed",
            activeAttemptId: null,
            rootNodeId: null,
            checkpointId: null,
            contextHandoffId: null,
            requestedAt: now,
            startedAt: now,
            completedAt: input.runStatus === "running" ? null : now,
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
    "classifies the latest assistant message against enabled rules, carries persistent ids, and keeps updatedAt unchanged",
    () => {
      const harness = makeHarness({
        classify: (input) => {
          const matched = new Set(input.previousMatchedRuleIds ?? []);
          if (input.assistantMessage.includes("merged")) matched.add("merged");
          if (input.assistantMessage.includes("deployed")) matched.add("deployed");
          if (input.assistantMessage.includes("in review")) matched.add("in-review");
          return Effect.succeed({ matchedRuleIds: [...matched] });
        },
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
          assistant: "PR #42 is in review and has been merged into main.",
        });
        const beforeFirst = (yield* threads.getThreadProjection(threadId)).thread.updatedAt;

        yield* deliveryStatus.execute({ threadId, messageId: firstMessageId });

        const afterFirst = (yield* threads.getThreadProjection(threadId)).thread;
        assert.deepStrictEqual(
          afterFirst.deliveryStatus?.matches.map((match) => match.id),
          ["in-review", "merged"],
        );
        assert.strictEqual(afterFirst.deliveryStatus?.messageId, firstMessageId);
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
          afterSecond.deliveryStatus?.matches.map((match) => match.id),
          ["merged", "deployed"],
        );
        assert.strictEqual(afterSecond.deliveryStatus?.messageId, secondMessageId);
        assert.strictEqual(harness.classifyThreadDeliveryStatus.mock.calls.length, 2);
        // Only persistAcrossTurns rules carry over to the next turn.
        assert.deepStrictEqual(
          harness.classifyThreadDeliveryStatus.mock.calls[1]?.[0].previousMatchedRuleIds,
          ["merged"],
        );
        assert.strictEqual(
          harness.classifyThreadDeliveryStatus.mock.calls[1]?.[0].userMessage,
          "Deploy it now",
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("uses custom configured rules with emoji icons and skips disabled rules", () => {
    const harness = makeHarness({
      settings: {
        threadDeliveryStatusRules: [
          {
            id: "qa-needed",
            label: "QA 필요",
            condition: "When the assistant asks QA to test",
            icon: { kind: "emoji", emoji: "🧪" },
            tone: "blue",
            persistAcrossTurns: false,
            enabled: true,
          },
          {
            id: "disabled-rule",
            label: "Disabled",
            condition: "Never sent",
            icon: { kind: "builtin", name: "tag" },
            tone: "gray",
            persistAcrossTurns: false,
            enabled: false,
          },
        ],
      },
      classify: (input) =>
        Effect.succeed({
          matchedRuleIds: input.rules
            .filter((rule) => input.assistantMessage.includes(rule.id))
            .map((rule) => rule.id),
        }),
    });
    return Effect.gen(function* () {
      const deliveryStatus = yield* ThreadDeliveryStatus.ThreadDeliveryStatusService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const threadId = yield* createThread("thread:delivery-status-custom");
      const messageId = yield* recordExchange({
        threadId,
        runId: RunId.make("run:custom-1"),
        ordinal: 1,
        user: "Check QA",
        assistant: "Flagged qa-needed and disabled-rule.",
      });

      yield* deliveryStatus.execute({ threadId, messageId });

      assert.deepStrictEqual(
        harness.classifyThreadDeliveryStatus.mock.calls[0]?.[0].rules.map((rule) => rule.id),
        ["qa-needed"],
      );
      const stored = (yield* threads.getThreadProjection(threadId)).thread.deliveryStatus;
      assert.deepStrictEqual(stored?.matches, [
        {
          id: "qa-needed",
          label: "QA 필요",
          icon: { kind: "emoji", emoji: "🧪" },
          tone: "blue",
        },
      ]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("ignores stale classification requests superseded by a newer assistant message", () => {
    const harness = makeHarness({
      classify: () => Effect.succeed({ matchedRuleIds: ["merged", "deployed"] }),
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

  it.effect(
    "refresh classifies an already classified reply again and carries its persistent ids",
    () => {
      let matchedRuleIds: ReadonlyArray<string> = ["merged"];
      const harness = makeHarness({ classify: () => Effect.succeed({ matchedRuleIds }) });
      return Effect.gen(function* () {
        const deliveryStatus = yield* ThreadDeliveryStatus.ThreadDeliveryStatusService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const threadId = yield* createThread("thread:delivery-status-refresh");
        const messageId = yield* recordExchange({
          threadId,
          runId: RunId.make("run:refresh-1"),
          ordinal: 1,
          user: "Merge it",
          assistant: "Merged PR #7.",
        });
        yield* deliveryStatus.execute({ threadId, messageId });

        matchedRuleIds = ["merged", "deployed"];
        yield* deliveryStatus.refresh(threadId);
        // The same answer again changes nothing, and must not fail as a repeated command.
        yield* deliveryStatus.refresh(threadId);

        const stored = (yield* threads.getThreadProjection(threadId)).thread.deliveryStatus;
        assert.deepStrictEqual(
          stored?.matches.map((match) => match.id),
          ["merged", "deployed"],
        );
        assert.strictEqual(stored?.messageId, messageId);
        assert.strictEqual(harness.classifyThreadDeliveryStatus.mock.calls.length, 3);
        assert.deepStrictEqual(
          harness.classifyThreadDeliveryStatus.mock.calls[1]?.[0].previousMatchedRuleIds,
          ["merged"],
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("refreshes of one thread share a classification, and a running thread has none", () => {
    const started = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    const harness = makeHarness({
      classify: () =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as({ matchedRuleIds: ["merged"] }),
        ),
    });
    return Effect.gen(function* () {
      const deliveryStatus = yield* ThreadDeliveryStatus.ThreadDeliveryStatusService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const threadId = yield* createThread("thread:delivery-status-shared");
      yield* recordExchange({
        threadId,
        runId: RunId.make("run:shared-1"),
        ordinal: 1,
        user: "Merge it",
        assistant: "Merged PR #8.",
      });
      const runningThreadId = yield* createThread("thread:delivery-status-running");
      yield* recordExchange({
        threadId: runningThreadId,
        runId: RunId.make("run:running-1"),
        ordinal: 1,
        user: "Merge it",
        assistant: "Merging PR #9 now.",
        runStatus: "running",
      });

      assert.isNotNull((yield* threads.getThreadShell(runningThreadId))?.activeRunId ?? null);
      yield* deliveryStatus.refresh(runningThreadId);
      assert.strictEqual(harness.classifyThreadDeliveryStatus.mock.calls.length, 0);

      const first = yield* deliveryStatus.refresh(threadId).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const second = yield* deliveryStatus
        .refresh(threadId)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(second);

      assert.strictEqual(harness.classifyThreadDeliveryStatus.mock.calls.length, 1);
      assert.deepStrictEqual(
        (yield* threads.getThreadProjection(threadId)).thread.deliveryStatus?.matches.map(
          (match) => match.id,
        ),
        ["merged"],
      );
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

  it.effect(
    "passes visible linked PR states into classification, skips repeated PR states, and updates on merge",
    () => {
      const harness = makeHarness({
        classify: (input) => {
          const prs = input.linkedPullRequests ?? [];
          if (prs.length > 0 && prs.every((pr) => pr.state === "merged")) {
            return Effect.succeed({ matchedRuleIds: ["merged"] });
          }
          if (prs.some((pr) => pr.state === "open")) {
            return Effect.succeed({ matchedRuleIds: ["in-review"] });
          }
          return Effect.succeed({ matchedRuleIds: [] });
        },
      });
      return Effect.gen(function* () {
        const deliveryStatus = yield* ThreadDeliveryStatus.ThreadDeliveryStatusService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const threadId = yield* createThread("thread:delivery-status-pr-1");
        const messageId = yield* recordExchange({
          threadId,
          runId: RunId.make("run:pr-1"),
          ordinal: 1,
          user: "Open PR",
          assistant: "Opened PR #42 for review.",
        });

        yield* threads.dispatch({
          type: "thread.pull-request.link",
          commandId: CommandId.make("link:42"),
          threadId,
          host: "github.com",
          repository: "kargnas/t3code",
          number: 42,
          url: "https://github.com/kargnas/t3code/pull/42",
          source: "created",
        });
        yield* threads.dispatch({
          type: "thread.pull-request-link.sync",
          commandId: CommandId.make("sync:42:open"),
          threadId,
          host: "github.com",
          repository: "kargnas/t3code",
          number: 42,
          snapshot: {
            state: "open",
            title: "Add feature",
            headBranch: "feat/add",
            baseBranch: "main",
            isDraft: false,
            updatedAt: "2026-06-20T00:01:00.000Z",
            syncedAt: "2026-06-20T00:01:05.000Z",
            closedAt: null,
            mergedAt: null,
          },
          stack: null,
        });

        yield* deliveryStatus.execute({ threadId, messageId });
        assert.deepStrictEqual(
          (yield* threads.getThreadProjection(threadId)).thread.deliveryStatus?.matches.map(
            (match) => match.id,
          ),
          ["in-review"],
        );
        assert.strictEqual(harness.classifyThreadDeliveryStatus.mock.calls.length, 1);
        assert.strictEqual(
          harness.classifyThreadDeliveryStatus.mock.calls[0]?.[0].linkedPullRequests?.[0]?.state,
          "open",
        );

        // Same PR state must not invoke the model again.
        yield* deliveryStatus.reclassifyForPullRequestChange(threadId);
        assert.strictEqual(harness.classifyThreadDeliveryStatus.mock.calls.length, 1);

        // Once the PR merges, reclassify updates the badge without a new reply.
        yield* threads.dispatch({
          type: "thread.pull-request-link.sync",
          commandId: CommandId.make("sync:42:merged"),
          threadId,
          host: "github.com",
          repository: "kargnas/t3code",
          number: 42,
          snapshot: {
            state: "merged",
            title: "Add feature",
            headBranch: "feat/add",
            baseBranch: "main",
            isDraft: false,
            updatedAt: "2026-06-20T00:05:00.000Z",
            syncedAt: "2026-06-20T00:05:05.000Z",
            closedAt: null,
            mergedAt: "2026-06-20T00:05:00.000Z",
          },
          stack: null,
        });

        yield* deliveryStatus.reclassifyForPullRequestChange(threadId);
        assert.strictEqual(harness.classifyThreadDeliveryStatus.mock.calls.length, 2);
        assert.deepStrictEqual(
          (yield* threads.getThreadProjection(threadId)).thread.deliveryStatus?.matches.map(
            (match) => match.id,
          ),
          ["merged"],
        );

        // Calling again for the same merged state is a no-op.
        yield* deliveryStatus.reclassifyForPullRequestChange(threadId);
        assert.strictEqual(harness.classifyThreadDeliveryStatus.mock.calls.length, 2);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "waits for an in-flight classification and re-runs once if PR state changed meanwhile, and serializes concurrent PR calls",
    () => {
      const firstStarted = Deferred.makeUnsafe<void>();
      const releaseFirst = Deferred.makeUnsafe<void>();
      let callCount = 0;
      let active = 0;
      let maxActive = 0;
      const harness = makeHarness({
        classify: (input) =>
          Effect.gen(function* () {
            callCount += 1;
            const currentCall = callCount;
            active += 1;
            maxActive = Math.max(maxActive, active);
            try {
              if (currentCall === 1) {
                yield* Deferred.succeed(firstStarted, undefined);
                yield* Deferred.await(releaseFirst);
              }
              const prs = input.linkedPullRequests ?? [];
              return {
                matchedRuleIds:
                  prs.length > 0 && prs.every((pr) => pr.state === "merged")
                    ? ["merged"]
                    : ["in-review"],
              };
            } finally {
              active -= 1;
            }
          }),
      });
      return Effect.gen(function* () {
        const deliveryStatus = yield* ThreadDeliveryStatus.ThreadDeliveryStatusService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const threadA = yield* createThread("thread:delivery-status-pr-a");
        const threadB = yield* createThread("thread:delivery-status-pr-b");
        const archivedThread = yield* createThread("thread:delivery-status-pr-archived");

        for (const [index, threadId] of [threadA, threadB, archivedThread].entries()) {
          yield* recordExchange({
            threadId,
            runId: RunId.make(`run:pr-concurrency-${index}`),
            ordinal: 1,
            user: "Open PR",
            assistant: `Opened PR #${index + 1}.`,
          });
          yield* threads.dispatch({
            type: "thread.pull-request.link",
            commandId: CommandId.make(`link:conc:${index}`),
            threadId,
            host: "github.com",
            repository: "kargnas/t3code",
            number: index + 1,
            url: `https://github.com/kargnas/t3code/pull/${index + 1}`,
            source: "created",
          });
          yield* threads.dispatch({
            type: "thread.pull-request-link.sync",
            commandId: CommandId.make(`sync:conc:open:${index}`),
            threadId,
            host: "github.com",
            repository: "kargnas/t3code",
            number: index + 1,
            snapshot: {
              state: "open",
              title: `PR ${index + 1}`,
              headBranch: `feat/${index + 1}`,
              baseBranch: "main",
              isDraft: false,
              updatedAt: "2026-06-20T00:01:00.000Z",
              syncedAt: "2026-06-20T00:01:05.000Z",
              closedAt: null,
              mergedAt: null,
            },
            stack: null,
          });
        }

        yield* threads.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("archive:pr-test"),
          threadId: archivedThread,
        });
        yield* deliveryStatus.reclassifyForPullRequestChange(archivedThread);
        assert.strictEqual(harness.classifyThreadDeliveryStatus.mock.calls.length, 0);

        // Start a PR classification on threadA, then merge its PR and also trigger threadB while in flight.
        const firstA = yield* deliveryStatus
          .reclassifyForPullRequestChange(threadA)
          .pipe(Effect.forkChild);
        yield* Deferred.await(firstStarted);

        yield* threads.dispatch({
          type: "thread.pull-request-link.sync",
          commandId: CommandId.make("sync:conc:merged:0"),
          threadId: threadA,
          host: "github.com",
          repository: "kargnas/t3code",
          number: 1,
          snapshot: {
            state: "merged",
            title: "PR 1",
            headBranch: "feat/1",
            baseBranch: "main",
            isDraft: false,
            updatedAt: "2026-06-20T00:02:00.000Z",
            syncedAt: "2026-06-20T00:02:05.000Z",
            closedAt: null,
            mergedAt: "2026-06-20T00:02:00.000Z",
          },
          stack: null,
        });

        const secondA = yield* deliveryStatus
          .reclassifyForPullRequestChange(threadA)
          .pipe(Effect.forkChild({ startImmediately: true }));
        const firstB = yield* deliveryStatus
          .reclassifyForPullRequestChange(threadB)
          .pipe(Effect.forkChild({ startImmediately: true }));

        yield* Deferred.succeed(releaseFirst, undefined);
        yield* Fiber.join(firstA);
        yield* Fiber.join(secondA);
        yield* Fiber.join(firstB);

        assert.strictEqual(maxActive, 1);
        assert.strictEqual(harness.classifyThreadDeliveryStatus.mock.calls.length, 3);
        assert.deepStrictEqual(
          (yield* threads.getThreadProjection(threadA)).thread.deliveryStatus?.matches.map(
            (match) => match.id,
          ),
          ["merged"],
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );
});
