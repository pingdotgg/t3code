import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  type PullRequestSummary,
  RunId,
  RuntimeRequestId,
  type SmartCleanupReason,
  ThreadId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { threadPullRequestKeyOf } from "../sourceControl/threadPullRequests.ts";
import { assessThread } from "./assessThread.ts";
import * as SmartCleanup from "./SmartCleanup.ts";

const now = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
const nowMs = DateTime.toEpochMillis(now);
const hoursAgo = (hours: number) => DateTime.subtract(now, { hours });
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "test-model" };
const projectId = ProjectId.make("project:cleanup");

const link = (
  state: "open" | "closed" | "merged" | null,
  snapshot: Partial<NonNullable<ThreadPullRequestLink["snapshot"]>> = {},
): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "acme/app",
  number: 7,
  url: "https://github.com/acme/app/pull/7",
  source: "created",
  linkedAt: DateTime.formatIso(hoursAgo(9)),
  stack: null,
  snapshot:
    state === null
      ? null
      : {
          state,
          title: "Fix uploads",
          headBranch: "fix",
          baseBranch: "main",
          isDraft: false,
          updatedAt: null,
          syncedAt: DateTime.formatIso(hoursAgo(1)),
          ...(state === "merged" ? { mergedAt: DateTime.formatIso(hoursAgo(2)) } : {}),
          ...(state === "closed" ? { closedAt: DateTime.formatIso(hoursAgo(2)) } : {}),
          ...snapshot,
        },
});

const createThread = Effect.fn(function* (
  name: string,
  overrides: Partial<OrchestrationV2AppThread> = {},
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = ThreadId.make(`thread:cleanup:${name}`);
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: name,
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "feature",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: hoursAgo(10),
    updatedAt: hoursAgo(10),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
  yield* store.apply({
    id: EventId.make(`event:${threadId}`),
    type: "thread.created",
    threadId,
    occurredAt: thread.createdAt,
    payload: thread,
  });
  return threadId;
});

const completeRun = Effect.fn(function* (threadId: ThreadId) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const runId = RunId.make(`run:${threadId}`);
  const message = (role: "user" | "assistant", text: string, at: DateTime.Utc) =>
    store.apply({
      id: EventId.make(`event:${runId}:${role}`),
      type: "message.updated",
      threadId,
      occurredAt: at,
      payload: {
        id: MessageId.make(`message:${runId}:${role}`),
        threadId,
        runId,
        nodeId: null,
        role,
        text,
        attachments: [],
        streaming: false,
        createdBy: role === "user" ? "user" : "agent",
        creationSource: "web",
        createdAt: at,
        updatedAt: at,
      },
    });
  yield* message("user", "Fix duplicate uploads", hoursAgo(5));
  yield* store.apply({
    id: EventId.make(`event:${runId}`),
    type: "run.created",
    threadId,
    occurredAt: hoursAgo(5),
    payload: {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${runId}:user`),
      rootNodeId: null,
      activeAttemptId: null,
      status: "completed",
      requestedAt: hoursAgo(5),
      startedAt: hoursAgo(5),
      completedAt: hoursAgo(4),
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  yield* message("assistant", "Uploads are now deduplicated.", hoursAgo(4));
});

/** Fresh reads the fake host answers, by `owner/repo#number`; anything else fails. */
const hostAnswers = new Map<string, PullRequestSummary["state"]>();

const makeLayer = (smartCleanupEnabled: boolean) =>
  SmartCleanup.layer.pipe(
    Layer.provide(
      Layer.succeed(PullRequestService.PullRequestService, {
        summary: (ref: { readonly repository: string; readonly number: number }) => {
          const state = hostAnswers.get(`${ref.repository}#${ref.number}`);
          return state === undefined
            ? Effect.fail({ _tag: "PullRequestProviderError", reason: "unavailable" })
            : Effect.succeed({ state, mergedAt: DateTime.formatIso(hoursAgo(2)) });
        },
      } as unknown as PullRequestService.PullRequestService["Service"]),
    ),
    Layer.provide(ServerSettings.layerTest({ smartCleanupEnabled })),
    Layer.provideMerge(ProjectStore.layer),
    Layer.provideMerge(ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest))),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );

const idleShell = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = yield* createThread("base");
  yield* completeRun(threadId);
  const shell = yield* store.getThreadShell(threadId);
  assert.isNotNull(shell);
  return shell;
});

it.layer(makeLayer(true))("SmartCleanup", (it) => {
  it.effect("decides a thread from its blockers, the user's choices, then proof", () =>
    Effect.gen(function* () {
      const base = yield* idleShell;
      const merged = { pullRequests: [link("merged")] };
      const failedRead = new Map<string, PullRequestSummary | null>([
        [threadPullRequestKeyOf(link("merged")), null],
      ]);
      const reopened = new Map<string, PullRequestSummary | null>([
        [threadPullRequestKeyOf(link("merged")), { state: "open" } as PullRequestSummary],
      ]);
      const cases: ReadonlyArray<
        readonly [
          name: string,
          overrides: Partial<OrchestrationV2ThreadShell>,
          expected: SmartCleanupReason,
          extra?: { deliveryPending?: boolean; fresh?: typeof failedRead },
        ]
      > = [
        ["a finished run proves only that it ended", {}, "no_recorded_outcome"],
        ["the linked change merged after the last request", merged, "pull_request_merged"],
        [
          "a request after the same merge has no recorded result",
          { ...merged, latestUserAuthoredMessageAt: hoursAgo(1) },
          "no_recorded_outcome",
        ],
        [
          "a later merge does not vouch for one from before the request",
          {
            pullRequests: [
              link("merged"),
              {
                ...link("merged", { mergedAt: DateTime.formatIso(hoursAgo(20)) }),
                number: 6,
                url: "https://github.com/acme/app/pull/6",
                linkedAt: DateTime.formatIso(hoursAgo(30)),
              },
            ],
          },
          "no_recorded_outcome",
        ],
        ["a pin keeps the same merge out of Ready", { ...merged, pinnedAt: now }, "protected"],
        [
          "so does un-settling the thread by hand",
          { ...merged, settledOverride: "active" },
          "protected",
        ],
        [
          "a snooze still waits after the same merge",
          { ...merged, snoozedAt: now, snoozedUntil: DateTime.add(now, { days: 1 }) },
          "snoozed",
        ],
        [
          "a pending question blocks the same merge",
          {
            ...merged,
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("question"),
              kind: "user_input",
              createdAt: now,
            },
          },
          "question",
        ],
        [
          "a question snoozed after it was asked stays snoozed",
          {
            ...merged,
            snoozedAt: now,
            snoozedUntil: DateTime.add(now, { days: 1 }),
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("question"),
              kind: "user_input",
              createdAt: hoursAgo(1),
            },
          },
          "snoozed",
        ],
        ["a failed run needs a repair", { ...merged, status: "failed" }, "failed"],
        [
          "an undelivered result holds the child",
          merged,
          "delivery_pending",
          { deliveryPending: true },
        ],
        [
          "closing without a merge needs a check",
          { pullRequests: [link("closed")] },
          "pull_request_closed",
        ],
        [
          "an open change with failing checks needs the user",
          { pullRequests: [link("open", { checksState: "failing" })] },
          "checks_failing",
        ],
        [
          "a second open change that fails outranks an approved one",
          {
            pullRequests: [
              link("open", { reviewDecision: "approved", checksState: "passing" }),
              {
                ...link("open", { checksState: "failing" }),
                number: 8,
                url: "https://github.com/acme/app/pull/8",
              },
            ],
          },
          "checks_failing",
        ],
        [
          "a closed change is not hidden behind an open one",
          {
            pullRequests: [
              link("open"),
              { ...link("closed"), number: 9, url: "https://github.com/acme/app/pull/9" },
            ],
          },
          "pull_request_closed",
        ],
        ["an open change is a wait", { pullRequests: [link("open")] }, "pull_request_open"],
        ["a change never read is a gap", { pullRequests: [link(null)] }, "pull_request_unverified"],
        [
          "a change linked after it closed does not count",
          { pullRequests: [link("closed", { closedAt: DateTime.formatIso(hoursAgo(12)) })] },
          "no_recorded_outcome",
        ],
        [
          "until a fresh read finds it open again",
          { pullRequests: [link("closed", { closedAt: DateTime.formatIso(hoursAgo(12)) })] },
          "pull_request_open",
          { fresh: reopened },
        ],
        [
          "a failed fresh read does not reuse the synced merge",
          merged,
          "pull_request_unverified",
          { fresh: failedRead },
        ],
      ];
      for (const [name, overrides, expected, extra] of cases) {
        const row = assessThread({
          thread: { ...base, ...overrides },
          nowMs,
          deliveryPending: extra?.deliveryPending ?? false,
          settleRunsScript: false,
          ...(extra?.fresh === undefined ? {} : { freshPullRequests: extra.fresh }),
        });
        assert.equal(row.reason, expected, name);
      }
    }),
  );

  it.effect("counts every unsettled thread once and writes nothing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const cleanup = yield* SmartCleanup.SmartCleanup;
      const parent = yield* createThread("parent", { pullRequests: [link("merged")] });
      yield* completeRun(parent);
      const child = yield* createThread("child", {
        lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
      });
      const reactivated = yield* createThread("reactivated", { settledOverride: "active" });
      const settled = yield* createThread("settled", {
        settledOverride: "settled",
        settledAt: hoursAgo(1),
      });
      yield* createThread("archived", { archivedAt: hoursAgo(1) });
      const expected = (yield* sql<{ thread_id: string }>`
        SELECT thread_id FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL AND archived_at IS NULL
          AND json_extract(payload_json, '$.settledAt') IS NULL
          AND json_extract(payload_json, '$.settledOverride') IS NOT 'settled'
      `).map((row) => row.thread_id);
      const writes = sql<{ changes: number }>`SELECT total_changes() AS changes`.pipe(
        Effect.map((rows) => rows[0]!.changes),
      );
      const before = yield* writes;

      const report = yield* cleanup.report;
      assert.sameMembers(
        report.rows.map((row) => row.threadId),
        expected,
      );
      assert.includeMembers(expected, [parent, child, reactivated]);
      assert.equal(report.rows.find((row) => row.threadId === child)?.parentThreadId, parent);

      hostAnswers.clear();
      const unreachable = yield* cleanup.inspect({ threadId: parent, refreshPullRequests: true });
      assert.equal(unreachable.row?.reason, "pull_request_unverified");
      hostAnswers.set("acme/app#7", "merged");
      const fresh = yield* cleanup.inspect({ threadId: parent, refreshPullRequests: true });
      assert.equal(fresh.row?.reason, "pull_request_merged");
      assert.equal(fresh.request?.text, "Fix duplicate uploads");
      assert.equal(fresh.reply?.text, "Uploads are now deduplicated.");
      assert.isNull(
        (yield* cleanup.inspect({ threadId: settled, refreshPullRequests: false })).row,
      );

      assert.equal(yield* writes, before);
    }),
  );
});

it.effect("refuses to read while the Labs switch is off", () =>
  Effect.gen(function* () {
    const cleanup = yield* SmartCleanup.SmartCleanup;
    const refused = yield* Effect.flip(cleanup.report);
    assert.equal(refused._tag, "SmartCleanupDisabledError");
  }).pipe(Effect.provide(makeLayer(false))),
);
