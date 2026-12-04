import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  type PullRequestSummary,
  RunId,
  RuntimeRequestId,
  smartCleanupRevision,
  type SmartCleanupReason,
  ThreadId,
  TurnItemId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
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

/** The turn item that places a reply in the conversation. */
const replyItem = (
  threadId: ThreadId,
  runId: RunId,
  ordinal: number,
  text: string,
  at: DateTime.Utc,
  name = "assistant",
) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* store.apply({
      id: EventId.make(`event:${runId}:${name}-item`),
      type: "turn-item.updated",
      threadId,
      occurredAt: at,
      payload: {
        id: TurnItemId.make(`item:${runId}:${name}`),
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed",
        title: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        type: "assistant_message",
        messageId: MessageId.make(`message:${runId}:${name}`),
        text,
        streaming: false,
      },
    });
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
  // Sent with the user role by an agent, as a wake is: never the user's request.
  const wake = (text: string, at: DateTime.Utc) =>
    store.apply({
      id: EventId.make(`event:${runId}:wake`),
      type: "message.updated",
      threadId,
      occurredAt: at,
      payload: {
        id: MessageId.make(`message:${runId}:wake`),
        threadId,
        runId,
        nodeId: null,
        role: "user",
        text,
        attachments: [],
        streaming: false,
        createdBy: "agent",
        creationSource: "web",
        createdAt: at,
        updatedAt: at,
      },
    });
  yield* message("user", "Fix duplicate uploads", hoursAgo(5));
  yield* wake("A background check finished.", hoursAgo(4));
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
  yield* replyItem(threadId, runId, 1, "Uploads are now deduplicated.", hoursAgo(4));
});

/** A request another agent sent through MCP, as `t3_thread_send` does. */
const agentRequest = Effect.fn(function* (threadId: ThreadId, text: string, at: DateTime.Utc) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  yield* store.apply({
    id: EventId.make(`event:${threadId}:agent-request`),
    type: "message.updated",
    threadId,
    occurredAt: at,
    payload: {
      id: MessageId.make(`message:${threadId}:agent-request`),
      threadId,
      runId: null,
      nodeId: null,
      role: "user",
      text,
      attachments: [],
      streaming: false,
      createdBy: "agent",
      creationSource: "mcp",
      createdAt: at,
      updatedAt: at,
    },
  });
});

/** A follow-up the user queued and held: the thread's shell still reads as idle. */
const queueHeldRun = Effect.fn(function* (threadId: ThreadId) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const runId = RunId.make(`run:${threadId}:held`);
  yield* store.apply({
    id: EventId.make(`event:${runId}`),
    type: "run.created",
    threadId,
    occurredAt: hoursAgo(3),
    payload: {
      id: runId,
      threadId,
      ordinal: 2,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${runId}`),
      rootNodeId: null,
      activeAttemptId: null,
      status: "queued",
      queueHeld: true,
      requestedAt: hoursAgo(3),
      startedAt: null,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
});

/**
 * A run a monitor's line started, then a follow-up cancelled before it started. The shell shows
 * the follow-up, so only the run table knows the last run to execute was a wake.
 */
const wakeThenCancelledFollowUp = Effect.fn(function* (threadId: ThreadId) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const run = (name: string, ordinal: number, status: "completed" | "cancelled") => {
    const runId = RunId.make(`run:${threadId}:${name}`);
    return store.apply({
      id: EventId.make(`event:${runId}`),
      type: "run.created",
      threadId,
      occurredAt: hoursAgo(3),
      payload: {
        id: runId,
        threadId,
        ordinal,
        providerInstanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make(`message:${runId}`),
        rootNodeId: null,
        activeAttemptId: null,
        status,
        requestedAt: hoursAgo(3),
        startedAt: status === "completed" ? hoursAgo(3) : null,
        completedAt: hoursAgo(3),
        checkpointId: null,
        contextHandoffId: null,
      },
    });
  };
  yield* store.apply({
    id: EventId.make(`event:${threadId}:wake`),
    type: "message.updated",
    threadId,
    occurredAt: hoursAgo(3),
    payload: {
      id: MessageId.make(`message:run:${threadId}:wake`),
      threadId,
      runId: RunId.make(`run:${threadId}:wake`),
      nodeId: null,
      role: "user",
      text: "The monitor printed a line.",
      attachments: [],
      streaming: false,
      createdBy: "agent",
      creationSource: "server",
      notification: { source: { kind: "monitor" }, outcome: "updated", summary: "Monitor updated" },
      createdAt: hoursAgo(3),
      updatedAt: hoursAgo(3),
    },
  });
  yield* run("wake", 2, "completed");
  yield* run("follow-up", 3, "cancelled");
});

/** A later run the user rewound: its reply left the conversation, and so did any card in it. */
const rewindRun = Effect.fn(function* (threadId: ThreadId) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const runId = RunId.make(`run:${threadId}:rewound`);
  yield* store.apply({
    id: EventId.make(`event:${runId}`),
    type: "run.created",
    threadId,
    occurredAt: hoursAgo(3),
    payload: {
      id: runId,
      threadId,
      ordinal: 2,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${runId}:wake`),
      rootNodeId: null,
      activeAttemptId: null,
      status: "rolled_back",
      requestedAt: hoursAgo(3),
      startedAt: hoursAgo(3),
      completedAt: hoursAgo(3),
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  yield* store.apply({
    id: EventId.make(`event:${runId}:assistant`),
    type: "message.updated",
    threadId,
    occurredAt: hoursAgo(3),
    payload: {
      id: MessageId.make(`message:${runId}:assistant`),
      threadId,
      runId,
      nodeId: null,
      role: "assistant",
      text: "A reply the user rewound.",
      attachments: [],
      streaming: false,
      createdBy: "agent",
      creationSource: "web",
      createdAt: hoursAgo(3),
      updatedAt: hoursAgo(3),
    },
  });
  yield* replyItem(threadId, runId, 2, "A reply the user rewound.", hoursAgo(3));
  return runId;
});

/** A card the agent left for the user at `at`, still unanswered after its run ended. */
const leaveCard = Effect.fn(function* (
  threadId: ThreadId,
  card:
    | { readonly type: "handoff_request"; readonly handoffStatus: "pending" }
    | {
        readonly type: "link_request";
        readonly reason: string;
        readonly linkStatus: "pending";
      },
  at: DateTime.Utc,
  runId = RunId.make(`run:${threadId}`),
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const id = TurnItemId.make(`item:${threadId}:card`);
  yield* store.apply({
    id: EventId.make(`event:${id}`),
    type: "turn-item.updated",
    threadId,
    occurredAt: at,
    payload: {
      id,
      threadId,
      runId,
      nodeId: NodeId.make(`node:${threadId}`),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "waiting",
      title: null,
      startedAt: at,
      completedAt: null,
      updatedAt: at,
      ...card,
    },
  });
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
      const move = {
        handoffId: "handoff",
        environmentId: EnvironmentId.make("laptop"),
        label: "Laptop",
      };
      const resetAt = DateTime.formatIso(DateTime.add(now, { hours: 1 }));
      const question = {
        id: RuntimeRequestId.make("question"),
        kind: "user_input",
        createdAt: hoursAgo(5),
      } as const;
      const failedRead = new Map<string, PullRequestSummary | null>([
        [threadPullRequestKeyOf(link("merged")), null],
      ]);
      const confirmedOpen = new Map<string, PullRequestSummary | null>([
        [
          threadPullRequestKeyOf(link("merged")),
          // The host leaves out a draft flag the sync stores as false.
          { state: "open", mergeability: "unknown" } as PullRequestSummary,
        ],
      ]);
      const reopened = new Map<string, PullRequestSummary | null>([
        [threadPullRequestKeyOf(link("merged")), { state: "open" } as PullRequestSummary],
      ]);
      const cases: ReadonlyArray<
        readonly [
          name: string,
          overrides: Partial<OrchestrationV2ThreadShell>,
          expected: SmartCleanupReason,
          extra?: {
            openWork?: Partial<ProjectionStore.ProjectionOpenWorkFacts>;
            fresh?: typeof failedRead;
          },
        ]
      > = [
        ["a finished run proves only that it ended", {}, "no_recorded_outcome"],
        ["the linked change merged after the last request", merged, "pull_request_merged"],
        [
          "a request after the same merge has no recorded result",
          merged,
          "no_recorded_outcome",
          { openWork: { request: { messageId: MessageId.make("later"), at: hoursAgo(1) } } },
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
          "a failure the user snoozed afterwards waits",
          { status: "failed", snoozedAt: now, snoozedUntil: DateTime.add(now, { days: 1 }) },
          "snoozed",
        ],
        [
          "a failure after the snooze wakes the thread",
          {
            status: "failed",
            snoozedAt: hoursAgo(6),
            snoozedUntil: DateTime.add(now, { days: 1 }),
          },
          "failed",
        ],
        [
          "a move or feedback card that waits for an answer blocks the same merge",
          merged,
          "approval",
          { openWork: { waitingCard: true } },
        ],
        [
          "a queued message behind a usage limit waits on the limit, not on the agent",
          { status: "failed", lastErrorClass: "usage_limit", usageLimitResetAt: resetAt },
          "usage_limit",
          { openWork: { queuedRun: true, failedRunAt: hoursAgo(4) } },
        ],
        [
          "a queued message blocks the same merge, and is not called work under way",
          merged,
          "queued",
          { openWork: { queuedRun: true } },
        ],
        [
          "a held message waits for the user, not for a run",
          merged,
          "queue_held",
          { openWork: { heldRun: true } },
        ],
        [
          "a queued message edited a moment ago is still only queued",
          { ...merged, latestUserMessageAt: now },
          "queued",
          { openWork: { queuedRun: true } },
        ],
        [
          "a held message edited a moment ago still starts no run",
          { ...merged, latestUserMessageAt: now },
          "queue_held",
          { openWork: { heldRun: true } },
        ],
        [
          "a failed run behind a cancelled follow-up still needs a repair",
          { ...merged, status: "cancelled" },
          "failed",
          { openWork: { failedRunAt: hoursAgo(4) } },
        ],
        [
          "that hidden failure wakes a thread snoozed before it",
          {
            ...merged,
            status: "cancelled",
            snoozedAt: hoursAgo(6),
            snoozedUntil: DateTime.add(now, { days: 1 }),
          },
          "failed",
          { openWork: { failedRunAt: hoursAgo(4) } },
        ],
        [
          "a snoozed link card does not hold the run that asked without a wait",
          {
            ...merged,
            status: "running",
            snoozedAt: now,
            snoozedUntil: DateTime.add(now, { days: 1 }),
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("link-card"),
              kind: "user_input",
              createdAt: hoursAgo(1),
              blocking: true,
              userOnly: true,
            },
          },
          "running",
          { openWork: { linkRequest: { id: RuntimeRequestId.make("link-card"), rewound: false } } },
        ],
        [
          "a link card in a run the user rewound asks nothing",
          {
            ...merged,
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("link-card"),
              kind: "user_input",
              createdAt: now,
              blocking: true,
              userOnly: true,
            },
          },
          "pull_request_merged",
          { openWork: { linkRequest: { id: RuntimeRequestId.make("link-card"), rewound: true } } },
        ],
        [
          "a rewound link card does not hide the question that is pending under it",
          {
            ...merged,
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("link-card"),
              kind: "user_input",
              createdAt: now,
              blocking: true,
              userOnly: true,
            },
          },
          "question",
          {
            openWork: {
              runtimeRequest: question,
              linkRequest: { id: RuntimeRequestId.make("link-card"), rewound: true },
            },
          },
        ],
        [
          "and that question keeps its own time, so a snooze set after it holds",
          {
            ...merged,
            snoozedAt: hoursAgo(3),
            snoozedUntil: DateTime.add(now, { days: 1 }),
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("link-card"),
              kind: "user_input",
              createdAt: now,
              blocking: true,
              userOnly: true,
            },
          },
          "snoozed",
          {
            openWork: {
              runtimeRequest: question,
              linkRequest: { id: RuntimeRequestId.make("link-card"), rewound: true },
            },
          },
        ],
        [
          "after a rewind the shell reports no background work, so a merge proves nothing",
          { ...merged, status: "rolled_back" },
          "no_recorded_outcome",
        ],
        [
          "a rewound task is not known to be idle, so it does not follow its parent",
          {
            ...merged,
            status: "rolled_back",
            delegatedFrom: {
              environmentId: EnvironmentId.make("laptop"),
              threadId: ThreadId.make("thread:remote-parent"),
              title: "Remote parent",
            },
          },
          "no_recorded_outcome",
        ],
        [
          "a snooze that outlasts the limit reset is what the thread waits for",
          {
            status: "failed",
            lastErrorClass: "usage_limit",
            usageLimitResetAt: resetAt,
            limitRecovery: { runId: base.latestRunId!, resetAt, autoResume: true },
            snoozedAt: now,
            snoozedUntil: DateTime.add(now, { days: 1 }),
          },
          "snoozed",
        ],
        [
          "so is a stored snooze time, when the limit failure itself woke the thread",
          {
            status: "failed",
            lastErrorClass: "usage_limit",
            usageLimitResetAt: resetAt,
            limitRecovery: { runId: base.latestRunId!, resetAt, autoResume: true },
            snoozedAt: hoursAgo(6),
            snoozedUntil: DateTime.add(now, { days: 1 }),
          },
          "snoozed",
        ],
        [
          "a monitor outlives the run that answered its last line",
          {
            ...merged,
            latestRunBackgroundWake: true,
            pendingBackgroundTasks: [{ taskId: "monitor", kind: "monitor" }],
          },
          "background_work",
        ],
        [
          "so does one whose wake run the shell lost behind a cancelled follow-up",
          { ...merged, pendingBackgroundTasks: [{ taskId: "monitor", kind: "monitor" }] },
          "background_work",
          { openWork: { backgroundWakeRun: true } },
        ],
        [
          "a snoozed question that did not block leaves the run at work",
          {
            ...merged,
            status: "running",
            snoozedAt: now,
            snoozedUntil: DateTime.add(now, { days: 1 }),
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("question"),
              kind: "user_input",
              createdAt: hoursAgo(1),
              blocking: false,
            },
          },
          "running",
        ],
        [
          "an accepted move that waits for the turn to end is not Ready",
          { ...merged, handoff: { ...move, state: "pending" } },
          "moving",
        ],
        [
          "a question outranks the move it holds up",
          {
            ...merged,
            handoff: { ...move, state: "pending" },
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("question"),
              kind: "user_input",
              createdAt: now,
            },
          },
          "question",
        ],
        [
          "a thread that continues on another machine is read there",
          { ...merged, handoff: { ...move, state: "departed", threadId: ThreadId.make("there") } },
          "moved",
        ],
        [
          "a usage limit recovery holds its own failed run",
          {
            status: "failed",
            lastErrorClass: "usage_limit",
            usageLimitResetAt: resetAt,
            limitRecovery: { runId: base.latestRunId!, resetAt, autoResume: true },
          },
          "usage_limit_reset",
        ],
        [
          "a recovery does not resume on another provider than the one that failed",
          {
            status: "failed",
            lastErrorClass: "usage_limit",
            usageLimitResetAt: resetAt,
            limitRecovery: { runId: base.latestRunId!, resetAt, autoResume: true },
          },
          "usage_limit",
          {
            openWork: {
              failedRunAt: hoursAgo(4),
              failedRunProvider: ProviderInstanceId.make("claude"),
            },
          },
        ],
        [
          "a recovery left by an earlier run does not hide the merge",
          { ...merged, limitRecovery: { runId: RunId.make("earlier"), resetAt, autoResume: true } },
          "pull_request_merged",
        ],
        [
          "so does a run the shell hides, such as an idle compaction",
          merged,
          "running",
          { openWork: { liveRun: true } },
        ],
        [
          "a snoozed question does not hide a message that is queued",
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
          "queued",
          { openWork: { queuedRun: true } },
        ],
        [
          "a subagent delegated from a linked machine follows its parent too",
          {
            ...merged,
            delegatedFrom: {
              environmentId: EnvironmentId.make("laptop"),
              threadId: ThreadId.make("thread:remote-parent"),
              title: "Remote parent",
            },
          },
          "follows_parent",
        ],
        [
          "a thread that is moving to another machine is not Ready here",
          { ...merged, handoff: { ...move, state: "departing" } },
          "moving",
        ],
        [
          "a usage limit with an unreadable reset time still gets a row",
          { status: "failed", lastErrorClass: "usage_limit", usageLimitResetAt: "soon" },
          "usage_limit",
        ],
        [
          "an approved change that needs a rebase is not ready to merge",
          {
            pullRequests: [
              link("open", {
                reviewDecision: "approved",
                checksState: "passing",
                rebaseRequired: true,
              }),
            ],
          },
          "conflicts",
        ],
        [
          "a nested thread follows its parent even after its change merged",
          {
            ...merged,
            lineage: {
              parentThreadId: ThreadId.make("thread:cleanup:parent"),
              relationshipToParent: "subagent",
              rootThreadId: ThreadId.make("thread:cleanup:parent"),
            },
          },
          "follows_parent",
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
          "a change linked after it merged is a record, not proof",
          { pullRequests: [link("merged", { mergedAt: DateTime.formatIso(hoursAgo(12)) })] },
          "no_recorded_outcome",
        ],
        [
          "a change linked after it closed can reopen, so it still counts",
          { pullRequests: [link("closed", { closedAt: DateTime.formatIso(hoursAgo(12)) })] },
          "pull_request_closed",
        ],
        [
          "an approved draft is not ready to merge, and review will not make it so",
          {
            pullRequests: [
              link("open", { reviewDecision: "approved", checksState: "passing", isDraft: true }),
            ],
          },
          "pull_request_draft",
        ],
        [
          "an unread change does not hide one that needs the user",
          {
            pullRequests: [
              link("open", { checksState: "failing" }),
              { ...link(null), number: 5, url: "https://github.com/acme/app/pull/5" },
            ],
          },
          "checks_failing",
        ],
        [
          "a host answer that differs from the last sync can change back, so it decides nothing",
          { pullRequests: [link("closed", { closedAt: DateTime.formatIso(hoursAgo(12)) })] },
          "pull_request_unsynced",
          { fresh: reopened },
        ],
        [
          "so does one for a change that never synced: nothing confirms it",
          { pullRequests: [link(null)] },
          "pull_request_unsynced",
          { fresh: reopened },
        ],
        [
          "a host answer that agrees with the last sync confirms it",
          { pullRequests: [link("open")] },
          "pull_request_open",
          { fresh: confirmedOpen },
        ],
        [
          "a failed fresh read does not reuse the synced snapshot",
          { pullRequests: [link("open")] },
          "pull_request_unverified",
          { fresh: failedRead },
        ],
        [
          "a recorded merge is final, so an older host answer does not replace it",
          merged,
          "pull_request_merged",
          { fresh: reopened },
        ],
      ];
      for (const [name, overrides, expected, extra] of cases) {
        const row = assessThread({
          thread: { ...base, ...overrides },
          nowMs,
          openWork: {
            queuedRun: false,
            heldRun: false,
            liveRun: false,
            failedRunAt: null,
            failedRunProvider: null,
            backgroundWakeRun: false,
            waitingCard: false,
            runtimeRequest: null,
            linkRequest: null,
            // The base thread's own request, five hours ago.
            request: { messageId: MessageId.make("request"), at: hoursAgo(5) },
            ...extra?.openWork,
          },
          ...(extra?.fresh === undefined ? {} : { freshPullRequests: extra.fresh }),
        });
        assert.equal(row.reason, expected, name);
      }
      // With several links, the row names the one its next step is about.
      const failing = { ...link("open", { checksState: "failing" }), number: 8 };
      const twoOpen = assessThread({
        thread: {
          ...base,
          pullRequests: [
            link("open", { reviewDecision: "approved", checksState: "passing" }),
            { ...failing, url: "https://github.com/acme/app/pull/8" },
          ],
        },
        nowMs,
        openWork: undefined,
      });
      assert.equal(twoOpen.reasonPullRequestUrl, "https://github.com/acme/app/pull/8");
      // A row says when its stored snooze ends, whatever its reason, so a client can tell.
      const wakeAt = DateTime.add(now, { days: 1 });
      const atWork = assessThread({
        thread: { ...base, status: "running", snoozedAt: now, snoozedUntil: wakeAt },
        nowMs,
        openWork: undefined,
      });
      assert.equal(atWork.reason, "running");
      assert.deepEqual(atWork.snoozeEndsAt, wakeAt);
      assert.isUndefined(
        assessThread({
          thread: { ...base, snoozedAt: hoursAgo(3), snoozedUntil: hoursAgo(1) },
          nowMs,
          openWork: undefined,
        }).snoozeEndsAt,
      );
      // A watch names the watched pull request, not another one the thread links.
      const watch: NonNullable<ThreadPullRequestLink["watch"]> = {
        startedAt: DateTime.formatIso(hoursAgo(1)),
        headSha: null,
        failedChecks: [],
        passed: false,
        passedChecks: [],
        remarksThrough: DateTime.formatIso(hoursAgo(1)),
        remarkIds: [],
        conflicting: false,
        wakes: 0,
      };
      const watching = assessThread({
        thread: {
          ...base,
          pullRequests: [
            link("open"),
            { ...link("open"), number: 8, url: "https://github.com/acme/app/pull/8", watch },
          ],
          pendingBackgroundTasks: [{ taskId: "pull-request-watch:8", kind: "background_task" }],
        },
        nowMs,
        openWork: undefined,
      });
      assert.equal(watching.reason, "pull_request_watch");
      assert.equal(watching.reasonPullRequestUrl, "https://github.com/acme/app/pull/8");
      // A reason about the pull requests as a set names the one, when the thread has only one.
      const ready = assessThread({ thread: { ...base, ...merged }, nowMs, openWork: undefined });
      assert.equal(ready.reasonPullRequestUrl, link("merged").url);
      // A recovery made for another run changes the verdict, so it changes the digest.
      const recovery = { resetAt, autoResume: true };
      assert.notEqual(
        smartCleanupRevision({ ...base, limitRecovery: { ...recovery, runId: RunId.make("a") } }),
        smartCleanupRevision({ ...base, limitRecovery: { ...recovery, runId: RunId.make("b") } }),
      );
    }),
  );

  it.effect("counts every unsettled thread once and writes nothing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const cleanup = yield* SmartCleanup.SmartCleanup;
      const parent = yield* createThread("parent", { pullRequests: [link("open")] });
      yield* completeRun(parent);
      const rewound = yield* createThread("rewound", { pullRequests: [link("merged")] });
      yield* completeRun(rewound);
      yield* leaveCard(
        rewound,
        { type: "handoff_request", handoffStatus: "pending" },
        hoursAgo(3),
        yield* rewindRun(rewound),
      );
      const linkRewound = yield* createThread("link-rewound", { pullRequests: [link("merged")] });
      yield* completeRun(linkRewound);
      yield* leaveCard(
        linkRewound,
        { type: "link_request", reason: "Use the laptop", linkStatus: "pending" },
        hoursAgo(3),
        yield* rewindRun(linkRewound),
      );
      const held = yield* createThread("held", { pullRequests: [link("merged")] });
      yield* completeRun(held);
      yield* queueHeldRun(held);
      const asked = yield* createThread("asked", { pullRequests: [link("merged")] });
      yield* completeRun(asked);
      yield* agentRequest(asked, "Also fix the retry path", hoursAgo(1));
      // The answer that follows a progress update at the same time, with an id that sorts first.
      const askedRun = RunId.make(`run:${asked}`);
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* projections.apply({
        id: EventId.make(`event:${askedRun}:answer`),
        type: "message.updated",
        threadId: asked,
        occurredAt: hoursAgo(4),
        payload: {
          id: MessageId.make(`message:${askedRun}:a-final`),
          threadId: asked,
          runId: askedRun,
          nodeId: null,
          role: "assistant",
          text: "The final answer.",
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "web",
          createdAt: hoursAgo(4),
          updatedAt: hoursAgo(4),
        },
      });
      yield* replyItem(asked, askedRun, 2, "The final answer.", hoursAgo(4), "a-final");
      const monitored = yield* createThread("monitored", { pullRequests: [link("merged")] });
      yield* completeRun(monitored);
      yield* wakeThenCancelledFollowUp(monitored);
      const carded = yield* createThread("carded", { pullRequests: [link("merged")] });
      yield* completeRun(carded);
      yield* leaveCard(carded, { type: "handoff_request", handoffStatus: "pending" }, hoursAgo(4));
      const withLinkCard = (name: string, at: DateTime.Utc) =>
        Effect.gen(function* () {
          const threadId = yield* createThread(name, { pullRequests: [link("merged")] });
          yield* completeRun(threadId);
          yield* leaveCard(
            threadId,
            { type: "link_request", reason: "Use the laptop", linkStatus: "pending" },
            at,
          );
          return threadId;
        });
      // The user wrote five hours ago: after the first card, before the second.
      const linkPassed = yield* withLinkCard("link-passed", hoursAgo(6));
      const linkAsks = yield* withLinkCard("link-asks", hoursAgo(4));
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
      // The shell reports this thread as idle; only the run table knows a message waits in it.
      assert.equal(report.rows.find((row) => row.threadId === held)?.reason, "queue_held");
      assert.equal((yield* cleanup.inspect({ threadId: held })).row?.reason, "queue_held");
      // The run ended and its change merged, but a card still waits for the user's answer.
      assert.equal(report.rows.find((row) => row.threadId === carded)?.reason, "approval");
      assert.equal((yield* cleanup.inspect({ threadId: carded })).row?.reason, "approval");
      const reasonOf = (threadId: ThreadId) =>
        report.rows.find((row) => row.threadId === threadId)?.reason;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const facts = yield* store.getOpenWorkFacts([monitored, held, linkRewound]);
      assert.isTrue(facts.get(monitored)?.backgroundWakeRun);
      assert.isFalse(facts.get(held)?.backgroundWakeRun);
      assert.isNull(facts.get(held)?.failedRunProvider);
      // A card in a run the user rewound is gone from the conversation, so it asks nothing. The
      // rewind itself leaves the thread not proven, and its reply is not quoted.
      assert.equal(reasonOf(rewound), "no_recorded_outcome");
      assert.equal(reasonOf(linkRewound), "no_recorded_outcome");
      assert.isTrue(facts.get(linkRewound)?.linkRequest?.rewound);
      assert.equal(
        (yield* cleanup.inspect({ threadId: rewound })).reply?.text,
        "Uploads are now deduplicated.",
      );
      // A link card asks only until the user writes again; its row still says `waiting`.
      assert.equal(reasonOf(linkAsks), "question");
      assert.equal(reasonOf(linkPassed), "pull_request_merged");
      // An agent's request after the merge is a request, so the merge no longer proves done, and
      // the report and inspect agree and quote it.
      assert.equal(
        report.rows.find((row) => row.threadId === asked)?.reason,
        "no_recorded_outcome",
      );
      const askedAgain = yield* cleanup.inspect({ threadId: asked });
      assert.equal(askedAgain.row?.reason, "no_recorded_outcome");
      assert.equal(askedAgain.request?.text, "Also fix the retry path");
      assert.equal(askedAgain.reply?.text, "The final answer.");

      hostAnswers.clear();
      const unreachable = yield* cleanup.inspect({ threadId: parent });
      assert.equal(unreachable.row?.reason, "pull_request_unverified");
      hostAnswers.set("acme/app#7", "merged");
      const fresh = yield* cleanup.inspect({ threadId: parent });
      assert.equal(fresh.row?.reason, "pull_request_merged");
      assert.equal(fresh.request?.text, "Fix duplicate uploads");
      assert.equal(fresh.reply?.text, "Uploads are now deduplicated.");
      assert.isNull((yield* cleanup.inspect({ threadId: settled })).row);

      assert.equal(yield* writes, before);
    }),
  );
});

it.effect("refuses to read while the Labs switch is off", () =>
  Effect.gen(function* () {
    const cleanup = yield* SmartCleanup.SmartCleanup;
    const refused = yield* Effect.flip(cleanup.report);
    assert.equal(refused._tag, "SmartCleanupDisabledError");
    const inspected = yield* Effect.flip(cleanup.inspect({ threadId: ThreadId.make("any") }));
    assert.equal(inspected._tag, "SmartCleanupDisabledError");
  }).pipe(Effect.provide(makeLayer(false))),
);
