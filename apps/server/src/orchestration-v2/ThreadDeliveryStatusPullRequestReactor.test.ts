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
  ThreadId,
  type ThreadPullRequestSnapshot,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerActivation from "../serverActivation.ts";
import type * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadDeliveryStatusPullRequestReactor from "./ThreadDeliveryStatusPullRequestReactor.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const projectId = ProjectId.make("project:delivery-status-pr-reactor");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in PR reactor tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

function makeSnapshot(
  state: ThreadPullRequestSnapshot["state"],
  overrides: Partial<ThreadPullRequestSnapshot> = {},
): ThreadPullRequestSnapshot {
  return {
    state,
    title: "PR title",
    headBranch: "feat/test",
    baseBranch: "main",
    isDraft: false,
    updatedAt: "2026-06-20T00:01:00.000Z",
    syncedAt: "2026-06-20T00:01:05.000Z",
    closedAt: state === "closed" ? "2026-06-20T00:02:00.000Z" : null,
    mergedAt: state === "merged" ? "2026-06-20T00:02:00.000Z" : null,
    ...overrides,
  };
}

function makeHarness(
  options: {
    readonly classify?: TextGeneration.TextGeneration["Service"]["classifyThreadDeliveryStatus"];
  } = {},
) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const activation = Deferred.makeUnsafe<void>();
  const classifyThreadDeliveryStatus = vi.fn(
    options.classify ??
      ((input) => {
        const prs = input.linkedPullRequests ?? [];
        if (prs.length > 0 && prs.every((pr) => pr.state === "merged")) {
          return Effect.succeed({ matchedRuleIds: ["merged"] });
        }
        if (prs.some((pr) => pr.state === "open" && pr.isDraft !== true)) {
          return Effect.succeed({ matchedRuleIds: ["in-review"] });
        }
        return Effect.succeed({ matchedRuleIds: [] });
      }),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-delivery-status-pr-reactor" },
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

  const layerReactor = ThreadDeliveryStatusPullRequestReactor.layer.pipe(
    Layer.provide(layerOrchestrator),
    Layer.provide(Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation))),
  );

  return {
    layer: Layer.mergeAll(
      layerOrchestrator,
      layerProject,
      layerDatabase,
      layerReactor,
      Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
    ),
    activation,
    classifyThreadDeliveryStatus,
  };
}

function createThreadWithReply(thread: string, assistantText = "Opened PR for review.") {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const eventSink = yield* EventSink.EventSinkV2;
    const threadId = ThreadId.make(thread);
    const runId = RunId.make(`run:${thread}`);
    const now = yield* DateTime.now;
    yield* threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${thread}`),
      threadId,
      projectId,
      title: "PR reactor thread",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* eventSink.writeWithEffects({
      events: [
        {
          id: EventId.make(`${runId}:run`),
          type: "run.created",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            providerThreadId: ProviderThreadId.make(`${thread}:provider`),
            userMessageId: MessageId.make(`${runId}:user`),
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
          id: EventId.make(`${runId}:user`),
          type: "message.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: MessageId.make(`${runId}:user`),
            threadId,
            runId,
            nodeId: null,
            role: "user",
            text: "Open PR",
            attachments: [],
            streaming: false,
            createdBy: "user" as const,
            creationSource: "web" as const,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`${runId}:assistant`),
          type: "message.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: MessageId.make(`${runId}:assistant`),
            threadId,
            runId,
            nodeId: null,
            role: "assistant",
            text: assistantText,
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
    return threadId;
  });
}

function linkPullRequest(threadId: ThreadId, number: number, tag: string) {
  return Effect.flatMap(ThreadManagement.ThreadManagementService, (threads) =>
    threads.dispatch({
      type: "thread.pull-request.link",
      commandId: CommandId.make(`link:${threadId}:${number}:${tag}`),
      threadId,
      host: "github.com",
      repository: "kargnas/t3code",
      number,
      url: `https://github.com/kargnas/t3code/pull/${number}`,
      source: "created",
    }),
  );
}

function syncPullRequest(
  threadId: ThreadId,
  number: number,
  snapshot: ThreadPullRequestSnapshot,
  tag: string,
) {
  return Effect.flatMap(ThreadManagement.ThreadManagementService, (threads) =>
    threads.dispatch({
      type: "thread.pull-request-link.sync",
      commandId: CommandId.make(`sync:${threadId}:${number}:${tag}`),
      threadId,
      host: "github.com",
      repository: "kargnas/t3code",
      number,
      snapshot,
      stack: null,
    }),
  );
}

describe("ThreadDeliveryStatusPullRequestReactor", () => {
  it.effect(
    "reclassifies on merged, closed, reopened, and draft transitions while ignoring non-state snapshot updates",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const reactor =
          yield* ThreadDeliveryStatusPullRequestReactor.ThreadDeliveryStatusPullRequestReactor;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const threadId = yield* createThreadWithReply("thread:pr-lifecycle");

        // Pre-seed an open PR before reactor starts (simulating a server restart).
        yield* linkPullRequest(threadId, 10, "init");
        yield* syncPullRequest(threadId, 10, makeSnapshot("open"), "init-open");

        yield* reactor.start();
        yield* Deferred.succeed(harness.activation, undefined);

        // Non-state updates (updatedAt / checksState) must not trigger classification.
        yield* syncPullRequest(
          threadId,
          10,
          makeSnapshot("open", {
            updatedAt: "2026-06-20T00:03:00.000Z",
            checksState: "passing",
          }),
          "comment-and-ci",
        );
        yield* TestClock.adjust("4 seconds");
        yield* reactor.drain;
        assert.strictEqual(harness.classifyThreadDeliveryStatus.mock.calls.length, 0);

        // open -> merged triggers one reclassification and updates badge to Merged.
        yield* syncPullRequest(threadId, 10, makeSnapshot("merged"), "merged");
        yield* TestClock.adjust("3 seconds");
        yield* reactor.drain;
        assert.strictEqual(harness.classifyThreadDeliveryStatus.mock.calls.length, 1);
        assert.deepStrictEqual(
          (yield* threads.getThreadProjection(threadId)).thread.deliveryStatus?.matches.map(
            (match) => match.id,
          ),
          ["merged"],
        );

        // Repeated merged sync (e.g. title or metadata refresh) must not reclassify.
        yield* syncPullRequest(
          threadId,
          10,
          makeSnapshot("merged", { title: "Updated title after merge" }),
          "merged-again",
        );
        yield* TestClock.adjust("4 seconds");
        yield* reactor.drain;
        assert.strictEqual(harness.classifyThreadDeliveryStatus.mock.calls.length, 1);

        // closed -> clears labels, reopened -> restores in-review.
        yield* syncPullRequest(threadId, 10, makeSnapshot("closed"), "closed");
        yield* TestClock.adjust("3 seconds");
        yield* reactor.drain;
        assert.strictEqual(harness.classifyThreadDeliveryStatus.mock.calls.length, 2);
        assert.deepStrictEqual(
          (yield* threads.getThreadProjection(threadId)).thread.deliveryStatus?.matches.map(
            (match) => match.id,
          ),
          [],
        );

        yield* syncPullRequest(threadId, 10, makeSnapshot("open"), "reopened");
        yield* TestClock.adjust("3 seconds");
        yield* reactor.drain;
        assert.strictEqual(harness.classifyThreadDeliveryStatus.mock.calls.length, 3);
        assert.deepStrictEqual(
          (yield* threads.getThreadProjection(threadId)).thread.deliveryStatus?.matches.map(
            (match) => match.id,
          ),
          ["in-review"],
        );

        // open -> draft transitions state and reclassifies.
        yield* syncPullRequest(threadId, 10, makeSnapshot("open", { isDraft: true }), "draft");
        yield* TestClock.adjust("3 seconds");
        yield* reactor.drain;
        assert.strictEqual(harness.classifyThreadDeliveryStatus.mock.calls.length, 4);
        assert.deepStrictEqual(
          (yield* threads.getThreadProjection(threadId)).thread.deliveryStatus?.matches.map(
            (match) => match.id,
          ),
          [],
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "coalesces multiple PR state changes on one thread and cancels if state reverts within the debounce window",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const reactor =
          yield* ThreadDeliveryStatusPullRequestReactor.ThreadDeliveryStatusPullRequestReactor;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const threadId = yield* createThreadWithReply("thread:pr-multi");

        yield* linkPullRequest(threadId, 20, "init");
        yield* linkPullRequest(threadId, 21, "init");
        yield* syncPullRequest(threadId, 20, makeSnapshot("open"), "init-20");
        yield* syncPullRequest(threadId, 21, makeSnapshot("open"), "init-21");

        yield* reactor.start();
        yield* Deferred.succeed(harness.activation, undefined);

        // Rapid flip draft -> open within the debounce window cancels classification.
        yield* syncPullRequest(threadId, 20, makeSnapshot("open", { isDraft: true }), "flip-draft");
        yield* TestClock.adjust("1 second");
        yield* syncPullRequest(threadId, 20, makeSnapshot("open", { isDraft: false }), "flip-back");
        yield* TestClock.adjust("4 seconds");
        yield* reactor.drain;
        assert.strictEqual(harness.classifyThreadDeliveryStatus.mock.calls.length, 0);

        // Both stacked PRs merge within 1 second -> only ONE LLM call runs, seeing both merged.
        yield* syncPullRequest(threadId, 20, makeSnapshot("merged"), "merge-20");
        yield* TestClock.adjust("1 second");
        assert.strictEqual(harness.classifyThreadDeliveryStatus.mock.calls.length, 0);

        yield* syncPullRequest(threadId, 21, makeSnapshot("merged"), "merge-21");
        yield* TestClock.adjust("3 seconds");
        yield* reactor.drain;

        assert.strictEqual(harness.classifyThreadDeliveryStatus.mock.calls.length, 1);
        assert.deepStrictEqual(
          harness.classifyThreadDeliveryStatus.mock.calls[0]?.[0].linkedPullRequests?.map((pr) => [
            pr.number,
            pr.state,
          ]),
          [
            [20, "merged"],
            [21, "merged"],
          ],
        );
        assert.deepStrictEqual(
          (yield* threads.getThreadProjection(threadId)).thread.deliveryStatus?.matches.map(
            (match) => match.id,
          ),
          ["merged"],
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "waits for first snapshot on link, reclassifies when unlinking leaves only merged PRs, and drains multi-thread bursts sequentially",
    () => {
      let active = 0;
      let maxActive = 0;
      const harness = makeHarness({
        classify: (input) =>
          Effect.sync(() => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            try {
              const prs = input.linkedPullRequests ?? [];
              return {
                matchedRuleIds:
                  prs.length > 0 && prs.every((pr) => pr.state === "merged")
                    ? ["merged"]
                    : prs.some((pr) => pr.state === "open")
                      ? ["in-review"]
                      : [],
              };
            } finally {
              active -= 1;
            }
          }),
      });
      return Effect.gen(function* () {
        const reactor =
          yield* ThreadDeliveryStatusPullRequestReactor.ThreadDeliveryStatusPullRequestReactor;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const threadA = yield* createThreadWithReply("thread:pr-burst-a");
        const threadB = yield* createThreadWithReply("thread:pr-burst-b");
        const threadC = yield* createThreadWithReply("thread:pr-burst-c");

        yield* reactor.start();
        yield* Deferred.succeed(harness.activation, undefined);

        // Linking with snapshot=null does not classify until the snapshot arrives.
        yield* linkPullRequest(threadA, 30, "new-link");
        yield* TestClock.adjust("4 seconds");
        yield* reactor.drain;
        assert.strictEqual(harness.classifyThreadDeliveryStatus.mock.calls.length, 0);

        // Link PRs on all three threads and sync them in a burst.
        yield* linkPullRequest(threadA, 31, "second-link");
        yield* linkPullRequest(threadB, 32, "link-b");
        yield* linkPullRequest(threadC, 33, "link-c");
        yield* syncPullRequest(threadA, 30, makeSnapshot("merged"), "a-30-merged");
        yield* syncPullRequest(threadA, 31, makeSnapshot("open"), "a-31-open");
        yield* syncPullRequest(threadB, 32, makeSnapshot("merged"), "b-32-merged");
        yield* syncPullRequest(threadC, 33, makeSnapshot("merged"), "c-33-merged");

        yield* TestClock.adjust("3 seconds");
        yield* reactor.drain;

        assert.strictEqual(maxActive, 1);
        assert.strictEqual(harness.classifyThreadDeliveryStatus.mock.calls.length, 3);
        assert.deepStrictEqual(
          (yield* threads.getThreadProjection(threadA)).thread.deliveryStatus?.matches.map(
            (match) => match.id,
          ),
          ["in-review"],
        );
        assert.deepStrictEqual(
          (yield* threads.getThreadProjection(threadB)).thread.deliveryStatus?.matches.map(
            (match) => match.id,
          ),
          ["merged"],
        );

        // Unlinking the open PR #31 leaves only merged PR #30 -> reclassifies threadA to Merged.
        yield* threads.dispatch({
          type: "thread.pull-request.unlink",
          commandId: CommandId.make("unlink:31"),
          threadId: threadA,
          host: "github.com",
          repository: "kargnas/t3code",
          number: 31,
        });
        yield* TestClock.adjust("3 seconds");
        yield* reactor.drain;

        assert.strictEqual(harness.classifyThreadDeliveryStatus.mock.calls.length, 4);
        assert.deepStrictEqual(
          (yield* threads.getThreadProjection(threadA)).thread.deliveryStatus?.matches.map(
            (match) => match.id,
          ),
          ["merged"],
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "still reclassifies settled threads after a PR merge, and cancels pending work when a thread is archived",
    () => {
      const harness = makeHarness();
      return Effect.gen(function* () {
        const reactor =
          yield* ThreadDeliveryStatusPullRequestReactor.ThreadDeliveryStatusPullRequestReactor;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const settledThread = yield* createThreadWithReply("thread:pr-settled");
        const archivedThread = yield* createThreadWithReply("thread:pr-archived");

        yield* linkPullRequest(settledThread, 40, "init");
        yield* syncPullRequest(settledThread, 40, makeSnapshot("open"), "init-open");
        yield* linkPullRequest(archivedThread, 41, "init");
        yield* syncPullRequest(archivedThread, 41, makeSnapshot("open"), "init-open");

        yield* reactor.start();
        yield* Deferred.succeed(harness.activation, undefined);

        // Merge both PRs; settle one and archive the other before the 3s debounce elapses.
        yield* syncPullRequest(settledThread, 40, makeSnapshot("merged"), "merged-40");
        yield* syncPullRequest(archivedThread, 41, makeSnapshot("merged"), "merged-41");
        yield* threads.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("settle:pr-settled"),
          threadId: settledThread,
        });
        yield* threads.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("archive:pr-archived"),
          threadId: archivedThread,
        });

        yield* TestClock.adjust("3 seconds");
        yield* reactor.drain;

        assert.strictEqual(harness.classifyThreadDeliveryStatus.mock.calls.length, 1);
        assert.deepStrictEqual(
          (yield* threads.getThreadProjection(settledThread)).thread.deliveryStatus?.matches.map(
            (match) => match.id,
          ),
          ["merged"],
        );
        assert.isNull(
          (yield* threads.getThreadProjection(archivedThread)).thread.deliveryStatus ?? null,
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );
});
