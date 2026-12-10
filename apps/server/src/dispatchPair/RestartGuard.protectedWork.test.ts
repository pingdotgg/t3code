import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DispatchPairState from "./DispatchPairState.ts";
import * as RestartGuard from "./RestartGuard.ts";

const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
const driver = ProviderDriverKind.make("codex");

const layerStore = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const quiet = {
  workingThreads: 0,
  runningParts: 0,
  queuedRuns: 0,
  owedWakes: 0,
  scheduledTasksDue: 0,
  pullRequestWatches: 0,
  heldRuns: 0,
  unreadable: false,
};

const addThread = Effect.fnUntraced(function* (
  name: string,
  runs: ReadonlyArray<{
    readonly status: OrchestrationV2Run["status"];
    readonly extra?: Partial<OrchestrationV2Run>;
  }>,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:${name}`);
  yield* store.apply({
    id: EventId.make(`event:${name}:thread`),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project:guard"),
      title: name,
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
  for (const [index, { status, extra }] of runs.entries()) {
    const runId = RunId.make(`run:${name}:${index}`);
    const nodeId = NodeId.make(`node:${name}:${index}`);
    yield* store.apply({
      id: EventId.make(`event:${name}:run:${index}`),
      type: "run.created",
      threadId,
      runId,
      nodeId,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: runId,
        threadId,
        ordinal: index + 1,
        providerInstanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make(`message:${name}:${index}`),
        rootNodeId: nodeId,
        activeAttemptId: null,
        status,
        requestedAt: now,
        startedAt: status === "completed" ? now : null,
        completedAt: status === "completed" ? now : null,
        checkpointId: null,
        contextHandoffId: null,
        ...extra,
      },
    });
  }
  return threadId;
});

const addUnreadSteer = Effect.fnUntraced(function* (name: string) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:${name}`);
  const runId = RunId.make(`run:${name}:0`);
  const nodeId = NodeId.make(`node:${name}:0`);
  yield* store.apply({
    id: EventId.make(`event:${name}:steer`),
    type: "turn-item.updated",
    threadId,
    runId,
    nodeId,
    driver,
    providerInstanceId,
    occurredAt: now,
    payload: {
      id: TurnItemId.make(`item:${name}:steer`),
      threadId,
      runId,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      title: "steer",
      status: "pending",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "user_message",
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make(`message:${name}:steer`),
      inputIntent: "steer",
      text: "steer",
      attachments: [],
    },
  });
});

const addPullRequestWatch = Effect.fnUntraced(function* (name: string, watching: boolean) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = yield* addThread(name, [{ status: "completed" }]);
  const { thread } = yield* store.getThreadProjection(threadId);
  const now = yield* DateTime.now;
  const timestamp = DateTime.formatIso(now);
  yield* store.apply({
    id: EventId.make(`event:${name}:linked`),
    type: "thread.pull-request-synced",
    threadId,
    occurredAt: now,
    payload: {
      ...thread,
      pullRequests: [
        {
          host: "github.com",
          repository: "owner/repository",
          number: 42,
          url: "https://github.com/owner/repository/pull/42",
          source: "manual",
          linkedAt: timestamp,
          snapshot: null,
          stack: null,
          ...(watching
            ? {
                watch: {
                  startedAt: timestamp,
                  headSha: null,
                  failedChecks: [],
                  passedChecks: [],
                  passed: false,
                  remarksThrough: timestamp,
                  remarkIds: [],
                  conflicting: false,
                  wakes: 0,
                  checksPending: true,
                },
              }
            : {}),
        },
      ],
    },
  });
});

const addOutboxRow = Effect.fnUntraced(function* (status: string) {
  const sql = yield* SqlClient.SqlClient;
  const at = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT INTO orchestration_v2_effect_outbox (
      effect_id, command_id, thread_id, effect_type, payload_json, status,
      available_at, created_at, updated_at
    ) VALUES (
      ${`effect:${status}`}, ${`command:${status}`}, 'thread:outbox', 'provider-turn.start', '{}',
      ${status}, ${at}, ${at}, ${at}
    )
  `;
});

const addTask = Effect.fnUntraced(function* (input: {
  readonly id: string;
  readonly enabled: boolean;
  readonly nextRunInMs: number | null;
  readonly lastRunStatus: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* DateTime.now;
  const at = DateTime.formatIso(now);
  const nextRunAt =
    input.nextRunInMs === null
      ? null
      : DateTime.formatIso(DateTime.add(now, { milliseconds: input.nextRunInMs }));
  yield* sql`
    INSERT INTO scheduled_tasks (
      task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
      workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
      created_by, creation_source, created_at, updated_at, next_run_at, last_run_at,
      last_run_status, last_run_error, run_count
    ) VALUES (
      ${input.id}, 'task', 'prompt', ${input.enabled ? 1 : 0}, '{}', 'project:guard', NULL,
      '{}', '{}', 'full-access', 'default',
      'user', 'web', ${at}, ${at}, ${nextRunAt}, NULL,
      ${input.lastRunStatus}, NULL, 0
    )
  `;
});

const addWebhookPending = Effect.fnUntraced(function* (taskId: string, state: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO scheduled_task_webhook_pending (
      delivery_id, task_id, coalesce_key, due_at, state, task_json, request_json, delivery_ids_json
    ) VALUES (${`delivery:${state}`}, ${taskId}, ${`key:${state}`}, 0, ${state}, '{}', '{}', '[]')
  `;
});

const guardWith = (pairs: ReadonlyArray<{ environmentId: string; partsRunning: number }> = []) =>
  RestartGuard.RestartGuard.pipe(
    Effect.provide(
      RestartGuard.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(DispatchPairState.DispatchPairState)({
              latest: Effect.succeed({
                snapshot: {
                  status: "ready",
                  pairs: pairs.map((pair) => ({
                    environmentId: EnvironmentId.make(pair.environmentId),
                    progress: { partsRunning: pair.partsRunning },
                  })),
                },
              } as never),
            }),
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(EnvironmentId.make("env-1")),
            }),
          ),
        ),
      ),
    ),
  );

const protectedWork = guardWith().pipe(Effect.flatMap((guard) => guard.protectedWork));

const protectedWorkOver = (overrides: Partial<ProjectionStore.ProjectionStoreV2Shape>) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    return yield* protectedWork.pipe(
      Effect.provideService(ProjectionStore.ProjectionStoreV2, { ...store, ...overrides }),
    );
  });

const unreadableStore = () =>
  Effect.fail(new ProjectionStore.ProjectionStoreSetupError({ cause: "unreadable" }));

it.effect("reports all zeros, readable and quiet, when every source is empty", () =>
  Effect.gen(function* () {
    const work = yield* protectedWork;
    expect(work).toEqual(quiet);
    expect(RestartGuard.isQuiet(work)).toBe(true);
  }).pipe(Effect.provide(layerStore)),
);

it.effect("counts a thread that is running", () =>
  Effect.gen(function* () {
    yield* addThread("busy", [{ status: "running" }]);
    const work = yield* protectedWork;
    expect(work).toEqual({ ...quiet, workingThreads: 1 });
    expect(RestartGuard.isQuiet(work)).toBe(false);
  }).pipe(Effect.provide(layerStore)),
);

it.effect("counts the running parts of this environment's pairs only", () =>
  Effect.gen(function* () {
    const guard = yield* guardWith([
      { environmentId: "env-1", partsRunning: 2 },
      { environmentId: "env-2", partsRunning: 5 },
    ]);
    const work = yield* guard.protectedWork;
    expect(work).toEqual({ ...quiet, runningParts: 2 });
    expect(RestartGuard.isQuiet(work)).toBe(false);
  }).pipe(Effect.provide(layerStore)),
);

it.effect("counts a queued run that no active run is holding back", () =>
  Effect.gen(function* () {
    yield* addThread("queued", [{ status: "queued" }]);
    const work = yield* protectedWork;
    expect(work).toEqual({ ...quiet, queuedRuns: 1 });
    expect(RestartGuard.isQuiet(work)).toBe(false);
  }).pipe(Effect.provide(layerStore)),
);

it.effect("counts each held run, and not a queued run that is not held", () =>
  Effect.gen(function* () {
    yield* addThread("held", [
      { status: "queued", extra: { queueHeld: true } },
      { status: "queued", extra: { queueHeld: true } },
      { status: "queued" },
    ]);
    const work = yield* protectedWork;
    expect(work).toEqual({ ...quiet, queuedRuns: 1, heldRuns: 2 });
    expect(RestartGuard.isQuiet(work)).toBe(false);
  }).pipe(Effect.provide(layerStore)),
);

it.effect("counts a delegated completion that is still owed", () =>
  Effect.gen(function* () {
    yield* addThread("delegated", [
      {
        status: "completed",
        extra: {
          delegatedCompletion: {
            disposition: "open",
            nextGeneration: 2,
            delivery: {
              generation: 1,
              messageId: MessageId.make("message:delegated:delivery"),
              taskIds: [NodeId.make("node:delegated:task")],
            },
          },
        },
      },
    ]);
    const work = yield* protectedWork;
    expect(work).toEqual({ ...quiet, owedWakes: 1 });
    expect(RestartGuard.isQuiet(work)).toBe(false);
  }).pipe(Effect.provide(layerStore)),
);

it.effect("does not count a delegated completion that has no delivery left", () =>
  Effect.gen(function* () {
    yield* addThread("delivered", [
      {
        status: "completed",
        extra: { delegatedCompletion: { disposition: "open", nextGeneration: 2, delivery: null } },
      },
    ]);
    expect(yield* protectedWork).toEqual(quiet);
  }).pipe(Effect.provide(layerStore)),
);

it.effect("counts an unread steer on a finished run", () =>
  Effect.gen(function* () {
    yield* addThread("steered", [{ status: "completed" }]);
    yield* addUnreadSteer("steered");
    const work = yield* protectedWork;
    expect(work).toEqual({ ...quiet, owedWakes: 1 });
    expect(RestartGuard.isQuiet(work)).toBe(false);
  }).pipe(Effect.provide(layerStore)),
);

it.effect("counts a subagent result that was never handed to its parent", () =>
  Effect.gen(function* () {
    const work = yield* protectedWorkOver({
      getRecoveryThreadIds: (kind) =>
        kind === "subagent-results"
          ? Effect.succeed([ThreadId.make("thread:child")])
          : Effect.succeed([]),
    });
    expect(work).toEqual({ ...quiet, owedWakes: 1 });
    expect(RestartGuard.isQuiet(work)).toBe(false);
  }).pipe(Effect.provide(layerStore)),
);

it.effect("counts a thread a usage limit recovery is armed for", () =>
  Effect.gen(function* () {
    const calls: Array<{ autoResume: boolean; snooze: boolean }> = [];
    const work = yield* protectedWorkOver({
      getLimitRecoveryCandidates: (options) => {
        calls.push({ autoResume: options.autoResume, snooze: options.snooze });
        return Effect.succeed([{ id: ThreadId.make("thread:limited") } as never]);
      },
    });
    expect(work).toEqual({ ...quiet, owedWakes: 1 });
    expect(calls).toEqual([{ autoResume: false, snooze: false }]);
    expect(RestartGuard.isQuiet(work)).toBe(false);
  }).pipe(Effect.provide(layerStore)),
);

it.effect.each(["pending", "running"] as const)("counts a %s effect outbox row", (status) =>
  Effect.gen(function* () {
    yield* addOutboxRow(status);
    const work = yield* protectedWork;
    expect(work).toEqual({ ...quiet, owedWakes: 1 });
    expect(RestartGuard.isQuiet(work)).toBe(false);
  }).pipe(Effect.provide(layerStore)),
);

it.effect.each(["succeeded", "failed"] as const)(
  "does not count a %s effect outbox row",
  (status) =>
    Effect.gen(function* () {
      yield* addOutboxRow(status);
      expect(yield* protectedWork).toEqual(quiet);
    }).pipe(Effect.provide(layerStore)),
);

it.effect("adds up the owed wakes of different sources", () =>
  Effect.gen(function* () {
    yield* addThread("steered", [{ status: "completed" }]);
    yield* addUnreadSteer("steered");
    yield* addOutboxRow("pending");
    yield* addOutboxRow("running");
    expect(yield* protectedWork).toEqual({ ...quiet, owedWakes: 3 });
  }).pipe(Effect.provide(layerStore)),
);

it.effect("counts a scheduled task whose time has passed", () =>
  Effect.gen(function* () {
    yield* addTask({
      id: "task:due",
      enabled: true,
      nextRunInMs: -3_600_000,
      lastRunStatus: "idle",
    });
    const work = yield* protectedWork;
    expect(work).toEqual({ ...quiet, scheduledTasksDue: 1 });
    expect(RestartGuard.isQuiet(work)).toBe(false);
  }).pipe(Effect.provide(layerStore)),
);

it.effect.each([
  { when: "at the current time", ahead: 0, count: 1 },
  { when: "one millisecond ahead", ahead: 1, count: 0 },
])("counts a scheduled task set $when as $count", ({ ahead, count }) =>
  Effect.gen(function* () {
    yield* addTask({ id: "task:edge", enabled: true, nextRunInMs: ahead, lastRunStatus: "idle" });
    expect((yield* protectedWork).scheduledTasksDue).toBe(count);
  }).pipe(Effect.provide(layerStore)),
);

it.effect("counts a scheduled task that is marked running", () =>
  Effect.gen(function* () {
    yield* addTask({
      id: "task:running",
      enabled: true,
      nextRunInMs: null,
      lastRunStatus: "running",
    });
    const work = yield* protectedWork;
    expect(work).toEqual({ ...quiet, scheduledTasksDue: 1 });
    expect(RestartGuard.isQuiet(work)).toBe(false);
  }).pipe(Effect.provide(layerStore)),
);

it.effect("does not count a scheduled task that is later, disabled or unscheduled", () =>
  Effect.gen(function* () {
    yield* addTask({
      id: "task:later",
      enabled: true,
      nextRunInMs: 3_600_000,
      lastRunStatus: "idle",
    });
    yield* addTask({
      id: "task:disabled",
      enabled: false,
      nextRunInMs: -3_600_000,
      lastRunStatus: "idle",
    });
    yield* addTask({ id: "task:none", enabled: true, nextRunInMs: null, lastRunStatus: "idle" });
    expect(yield* protectedWork).toEqual(quiet);
  }).pipe(Effect.provide(layerStore)),
);

it.effect.each(["pending", "dispatching", "running"] as const)(
  "counts a %s webhook delivery",
  (state) =>
    Effect.gen(function* () {
      yield* addTask({ id: "task:hook", enabled: true, nextRunInMs: null, lastRunStatus: "idle" });
      yield* addWebhookPending("task:hook", state);
      const work = yield* protectedWork;
      expect(work).toEqual({ ...quiet, scheduledTasksDue: 1 });
      expect(RestartGuard.isQuiet(work)).toBe(false);
    }).pipe(Effect.provide(layerStore)),
);

it.effect.each(["completed", "failed"] as const)("does not count a %s webhook delivery", (state) =>
  Effect.gen(function* () {
    yield* addTask({ id: "task:hook", enabled: true, nextRunInMs: null, lastRunStatus: "idle" });
    yield* addWebhookPending("task:hook", state);
    expect(yield* protectedWork).toEqual(quiet);
  }).pipe(Effect.provide(layerStore)),
);

it.effect("counts a pull request watch on an otherwise finished thread", () =>
  Effect.gen(function* () {
    yield* addPullRequestWatch("watching", true);
    const work = yield* protectedWork;
    expect(work).toEqual({ ...quiet, pullRequestWatches: 1 });
    expect(RestartGuard.isQuiet(work)).toBe(false);
  }).pipe(Effect.provide(layerStore)),
);

it.effect("does not count a linked pull request that has no watch", () =>
  Effect.gen(function* () {
    yield* addPullRequestWatch("linked", false);
    expect(yield* protectedWork).toEqual(quiet);
  }).pipe(Effect.provide(layerStore)),
);

it.effect("reports workInProgress as before, ignoring the other sources", () =>
  Effect.gen(function* () {
    yield* addThread("queued", [{ status: "queued" }]);
    yield* addOutboxRow("pending");
    yield* addPullRequestWatch("watching", true);
    const guard = yield* guardWith();
    expect(yield* guard.workInProgress).toEqual({ workingThreads: 0, runningParts: 0 });
  }).pipe(Effect.provide(layerStore)),
);

it.effect("reads an unreadable store as zero work in workInProgress", () =>
  Effect.gen(function* () {
    const guard = yield* guardWith([{ environmentId: "env-1", partsRunning: 2 }]);
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const work = yield* guard.workInProgress.pipe(
      Effect.provideService(ProjectionStore.ProjectionStoreV2, {
        ...store,
        getRecoveryThreadIds: unreadableStore,
      }),
    );
    expect(work).toEqual({ workingThreads: 0, runningParts: 2 });
  }).pipe(Effect.provide(layerStore)),
);

const failing =
  (
    failing: ProjectionStore.ProjectionRecoveryKind,
  ): ProjectionStore.ProjectionStoreV2Shape["getRecoveryThreadIds"] =>
  (kind) =>
    kind === failing ? unreadableStore() : Effect.succeed([]);

const unreadableCases: ReadonlyArray<{
  readonly source: string;
  readonly overrides: Partial<ProjectionStore.ProjectionStoreV2Shape>;
}> = [
  { source: "the runtime recovery ids", overrides: { getRecoveryThreadIds: failing("runtime") } },
  { source: "the queued run ids", overrides: { getRecoveryThreadIds: failing("queued-runs") } },
  {
    source: "the held runs of a queued thread",
    overrides: {
      getRecoveryThreadIds: (kind) =>
        Effect.succeed(kind === "queued-runs" ? [ThreadId.make("thread:q")] : []),
      getHeldQueuedRuns: unreadableStore,
    },
  },
  {
    source: "the delegated completion ids",
    overrides: { getRecoveryThreadIds: failing("delegated-completions") },
  },
  { source: "the unread steer ids", overrides: { getRecoveryThreadIds: failing("unread-steers") } },
  {
    source: "the subagent result ids",
    overrides: { getRecoveryThreadIds: failing("subagent-results") },
  },
  {
    source: "the usage limit candidates",
    overrides: { getLimitRecoveryCandidates: unreadableStore },
  },
  {
    source: "the pull request threads",
    overrides: { getThreadsWithPullRequests: unreadableStore },
  },
];

it.effect.each(unreadableCases)("reports unreadable when $source cannot be read", ({ overrides }) =>
  Effect.gen(function* () {
    const work = yield* protectedWorkOver(overrides);
    expect(work.unreadable).toBe(true);
    expect(RestartGuard.isQuiet(work)).toBe(false);
  }).pipe(Effect.provide(layerStore)),
);

it.effect.each([
  { source: "the effect outbox", table: "orchestration_v2_effect_outbox" },
  { source: "the webhook deliveries", table: "scheduled_task_webhook_pending" },
  { source: "the scheduled tasks", table: "scheduled_tasks" },
])("reports unreadable when $source cannot be read", ({ table }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    if (table === "scheduled_tasks") yield* sql.unsafe("DROP TABLE scheduled_task_webhook_pending");
    yield* sql.unsafe(`DROP TABLE ${table}`);
    const work = yield* protectedWork;
    expect(work.unreadable).toBe(true);
    expect(RestartGuard.isQuiet(work)).toBe(false);
  }).pipe(Effect.provide(layerStore)),
);

it("is quiet only when every count is zero and the store was readable", () => {
  expect(RestartGuard.isQuiet(quiet)).toBe(true);
  expect(RestartGuard.isQuiet({ ...quiet, unreadable: true })).toBe(false);
  for (const key of [
    "workingThreads",
    "runningParts",
    "queuedRuns",
    "owedWakes",
    "scheduledTasksDue",
    "pullRequestWatches",
    "heldRuns",
  ] as const) {
    expect(RestartGuard.isQuiet({ ...quiet, [key]: 1 })).toBe(false);
  }
});

it.effect("reports all zeros for the idle guard", () =>
  Effect.gen(function* () {
    expect(yield* RestartGuard.idle.protectedWork).toEqual(quiet);
  }),
);
