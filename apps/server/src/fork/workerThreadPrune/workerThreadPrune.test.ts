import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  GuestShareId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerOwnership from "../../serverOwnership.ts";
import * as ServerRuntimeState from "../../serverRuntimeState.ts";
import {
  isThreadInRecovery,
  planWorkerThreadPrune,
  pruneWorkerThreads,
  verifyLiveSlice1Server,
  withPruneOwnershipFence,
  WorkerThreadPruneOwnershipError,
} from "./workerThreadPrune.ts";
import { getPrunedWorkerRecord } from "./sealedWorkerThreads.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(EventStore.layer, ProjectionStore.layer).pipe(
      Layer.provideMerge(Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer)),
    ),
  ),
);

const at = (iso: string) => DateTime.makeUnsafe(iso);
const NOW = "2026-11-06T12:00:00.000Z";
const OLD = "2026-10-20T12:00:00.000Z";
const THREE_DAYS_AGO = "2026-11-03T12:00:00.000Z";
const RECENT = "2026-11-04T12:00:00.000Z";
const provider = ProviderInstanceId.make("codex");

type Lineage = OrchestrationV2AppThread["lineage"];
const topLevel = (id: string): Lineage => ({
  parentThreadId: null,
  relationshipToParent: null,
  rootThreadId: ThreadId.make(id),
});
const childOf = (parent: string, relationship: "subagent" | "fork"): Lineage => ({
  parentThreadId: ThreadId.make(parent),
  relationshipToParent: relationship,
  rootThreadId: ThreadId.make(parent),
});

function threadEvents(
  id: string,
  options: {
    readonly lineage: Lineage;
    readonly creationSource: OrchestrationV2AppThread["creationSource"];
    readonly lastActivity: string;
    readonly runStatus: OrchestrationV2Run["status"];
    readonly createdAt?: string;
    readonly deletedAt?: string | null;
    readonly archivedAt?: string | null;
    readonly forkedFrom?: OrchestrationV2AppThread["forkedFrom"];
    readonly threadOverrides?: Partial<OrchestrationV2AppThread>;
  },
): ReadonlyArray<OrchestrationV2DomainEvent> {
  const threadId = ThreadId.make(id);
  const created = at(options.createdAt ?? OLD);
  const runId = RunId.make(`run:${id}`);
  return [
    {
      type: "thread.created",
      id: EventId.make(`event:${id}:created`),
      threadId,
      occurredAt: created,
      payload: {
        createdBy: options.lineage.parentThreadId === null ? "user" : "agent",
        creationSource: options.creationSource,
        id: threadId,
        projectId: ProjectId.make("project:prune"),
        title: id,
        providerInstanceId: provider,
        modelSelection: { instanceId: provider, model: "gpt-6.1" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: options.lineage,
        forkedFrom: options.forkedFrom ?? null,
        createdAt: created,
        updatedAt: created,
        archivedAt: options.archivedAt == null ? null : at(options.archivedAt),
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: options.deletedAt == null ? null : at(options.deletedAt),
        ...options.threadOverrides,
      },
    },
    {
      type: "run.created",
      id: EventId.make(`event:${id}:run`),
      threadId,
      runId,
      occurredAt: created,
      payload: {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: provider,
        modelSelection: { instanceId: provider, model: "gpt-6.1" },
        providerThreadId: null,
        userMessageId: MessageId.make(`message:${id}:1`),
        rootNodeId: null,
        activeAttemptId: null,
        status: options.runStatus,
        queuePosition: null,
        requestedAt: created,
        startedAt: created,
        completedAt: options.runStatus === "running" ? null : created,
        checkpointId: null,
        contextHandoffId: null,
      },
    },
    message(id, 1, options.lastActivity),
  ];
}

function message(id: string, ordinal: number, time: string): OrchestrationV2DomainEvent {
  const threadId = ThreadId.make(id);
  return {
    type: "message.updated",
    id: EventId.make(`event:${id}:message:${ordinal}`),
    threadId,
    providerInstanceId: provider,
    occurredAt: at(time),
    payload: {
      createdBy: "agent",
      creationSource: "provider",
      id: MessageId.make(`message:${id}:${ordinal}`),
      threadId,
      runId: null,
      nodeId: null,
      role: "assistant",
      text: `reply ${ordinal}`,
      attachments: [],
      streaming: false,
      createdAt: at(time),
      updatedAt: at(time),
    },
  };
}

const idle = { lastActivity: OLD, runStatus: "completed" } as const;
const THREADS = {
  person: threadEvents("person", { lineage: topLevel("person"), creationSource: "web", ...idle }),
  bot: threadEvents("mcp:bot", { lineage: topLevel("mcp:bot"), creationSource: "mcp", ...idle }),
  idleWorker: threadEvents("worker:idle", {
    lineage: childOf("mcp:bot", "subagent"),
    creationSource: "mcp",
    ...idle,
  }),
  idleWorkerChild: threadEvents("worker:idle:child", {
    lineage: childOf("worker:idle", "subagent"),
    creationSource: "mcp",
    ...idle,
  }),
  providerNativeWorker: threadEvents("worker:native", {
    lineage: childOf("person", "subagent"),
    creationSource: "provider",
    ...idle,
  }),
  recentWorker: threadEvents("worker:recent", {
    lineage: childOf("person", "subagent"),
    creationSource: "mcp",
    lastActivity: RECENT,
    runStatus: "completed",
  }),
  runningWorker: threadEvents("worker:running", {
    lineage: childOf("person", "subagent"),
    creationSource: "mcp",
    lastActivity: OLD,
    runStatus: "running",
  }),
  workerWithRecentChild: threadEvents("worker:parent", {
    lineage: childOf("mcp:bot", "subagent"),
    creationSource: "mcp",
    ...idle,
  }),
  recentGrandchild: threadEvents("worker:grandchild", {
    lineage: childOf("worker:parent", "subagent"),
    creationSource: "mcp",
    lastActivity: RECENT,
    runStatus: "completed",
  }),
  forkedWorker: threadEvents("worker:forked", {
    lineage: childOf("person", "subagent"),
    creationSource: "mcp",
    ...idle,
  }),
  personFork: threadEvents("person:fork", {
    lineage: childOf("worker:forked", "fork"),
    creationSource: "web",
    lastActivity: RECENT,
    runStatus: "completed",
  }),
};

const seed = Effect.gen(function* () {
  yield* TestClock.setTime(Date.parse(NOW));
  const sink = yield* EventSink.EventSinkV2;
  yield* sink.write({ events: Object.values(THREADS).flat() });
});

const readThread = (id: string) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const { projection } = yield* store.getThreadSnapshot(ThreadId.make(id));
    return {
      thread: projection.thread,
      runs: projection.runs.length,
      messages: projection.messages.length,
    };
  });

describe("fork/workerThreadPrune", () => {
  it.effect(
    "prunes and seals only idle T3-controlled workers in post-order (never provider-native)",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        const ids = Object.values(THREADS).map((events) => events[0]!.threadId);
        const before = yield* Effect.forEach(ids, readThread);

        // Bind a terminal provider session to worker:idle so we verify bindings are deleted on seal.
        const sessionId = ProviderSessionId.make("session:stopped:idle");
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_sessions (
            provider_session_id, thread_id, provider, status, model, updated_at, payload_json
          ) VALUES (
            ${sessionId}, 'worker:idle', 'codex', 'stopped', 'gpt-6.1', ${OLD},
            ${JSON.stringify({ id: sessionId, threadId: "worker:idle", status: "stopped" })}
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_session_bindings (
            provider_session_id, thread_id
          ) VALUES (${sessionId}, 'worker:idle')
        `;

        const pruned = [ThreadId.make("worker:idle:child"), ThreadId.make("worker:idle")];
        const plan = yield* planWorkerThreadPrune();
        assert.deepStrictEqual(plan.threadIds, pruned);
        // 7 T3-controlled workers (worker:native is creationSource="provider" and excluded).
        assert.strictEqual(plan.workerThreadCount, 7);
        // Idle themselves, but a newer child or a person's fork still reads them.
        assert.strictEqual(plan.keptThreadCount, 2);

        const result = yield* pruneWorkerThreads(plan).pipe(TestClock.withLive);
        assert.strictEqual(result.prunedThreadCount, 2);
        assert.strictEqual(result.rows.orchestration_v2_projection_messages, 2);

        const after = yield* Effect.forEach(ids, readThread);
        for (const [index, id] of ids.entries()) {
          const expected = pruned.includes(id)
            ? { ...before[index]!, messages: 0 }
            : before[index]!;
          assert.deepStrictEqual(after[index], expected, id);
        }

        // Pruned T3 workers are sealed in fork_pruned_worker_threads; provider-native worker is not.
        for (const id of pruned) {
          assert.isNotNull(yield* getPrunedWorkerRecord(sql, id));
        }
        assert.isNull(yield* getPrunedWorkerRecord(sql, ThreadId.make("worker:native")));

        // Terminal provider session bindings for sealed worker are deleted.
        const remainingBindings = yield* sql`
          SELECT 1 FROM orchestration_v2_projection_provider_session_bindings
          WHERE thread_id = 'worker:idle'
        `;
        assert.deepEqual(remainingBindings, []);

        assert.deepStrictEqual((yield* planWorkerThreadPrune()).threadIds, []);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "respects configurable idleDays (>= 1) and traverses deleted tombstones in post-order",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [
            ...threadEvents("root", { lineage: topLevel("root"), creationSource: "web", ...idle }),
            ...threadEvents("w1", {
              lineage: childOf("root", "subagent"),
              creationSource: "mcp",
              lastActivity: THREE_DAYS_AGO,
              runStatus: "completed",
              createdAt: OLD,
            }),
            ...threadEvents("d-tombstone", {
              lineage: childOf("w1", "subagent"),
              creationSource: "mcp",
              lastActivity: OLD,
              runStatus: "completed",
              deletedAt: OLD,
            }),
            ...threadEvents("w2", {
              lineage: childOf("d-tombstone", "subagent"),
              creationSource: "mcp",
              lastActivity: THREE_DAYS_AGO,
              runStatus: "completed",
              createdAt: OLD,
            }),
          ],
        });

        // Default 7 days skips 3-day-old workers.
        const plan7 = yield* planWorkerThreadPrune({ idleDays: 7 });
        assert.deepStrictEqual(plan7.threadIds, []);

        // With idleDays: 2, dry-run simulates w2 sealing through tombstone d-tombstone so both w2 and w1 match live prune.
        const plan2 = yield* planWorkerThreadPrune({ idleDays: 2 });
        assert.deepStrictEqual(plan2.threadIds, [ThreadId.make("w2"), ThreadId.make("w1")]);

        // Even if a caller passes [w1, w2] in reverse order, pruneWorkerThreads enforces post-order!
        const result = yield* pruneWorkerThreads({
          ...plan2,
          threadIds: [ThreadId.make("w1"), ThreadId.make("w2")],
        }).pipe(TestClock.withLive);
        assert.strictEqual(result.prunedThreadCount, 2);
        assert.strictEqual(result.skippedThreadCount, 0);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps an idle worker that the server would resume after a restart", () =>
    Effect.gen(function* () {
      yield* seed;
      const threadId = ThreadId.make("worker:idle");
      const sink = yield* EventSink.EventSinkV2;
      // Recovery lists a thread whose command still runs.
      yield* sink.write({
        events: [
          {
            type: "turn-item.updated",
            id: EventId.make("event:worker:idle:command"),
            threadId,
            occurredAt: at(OLD),
            payload: {
              id: TurnItemId.make("item:worker:idle:command"),
              type: "command_execution",
              threadId,
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "running",
              title: null,
              input: "make test",
              startedAt: at(OLD),
              completedAt: null,
              updatedAt: at(OLD),
            },
          },
        ],
      });
      const before = yield* readThread("worker:idle");

      const plan = yield* planWorkerThreadPrune();
      assert.deepStrictEqual(plan.threadIds, [ThreadId.make("worker:idle:child")]);
      assert.strictEqual(plan.keptThreadCount, 3);
      yield* pruneWorkerThreads(plan).pipe(TestClock.withLive);
      assert.deepStrictEqual(yield* readThread("worker:idle"), before);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "keeps workers with holds (handoff, guestShare, titleRegeneration, PR watch, merge_back, active schedules)",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        yield* sink.write({
          events: [
            ...threadEvents("root", { lineage: topLevel("root"), creationSource: "web", ...idle }),
            ...threadEvents("w:handoff", {
              lineage: childOf("root", "subagent"),
              creationSource: "mcp",
              ...idle,
              threadOverrides: {
                handoff: {
                  state: "pending",
                  handoffId: "h-1",
                  environmentId: "env-2" as never,
                  label: "Box",
                  projectId: ProjectId.make("p-2"),
                  acceptedAt: OLD,
                },
              },
            }),
            ...threadEvents("w:guest", {
              lineage: childOf("root", "subagent"),
              creationSource: "mcp",
              ...idle,
              threadOverrides: {
                guestShare: {
                  id: GuestShareId.make("share-1"),
                  host: "example.t3.codes",
                  createdAt: OLD,
                  expiresAt: NOW,
                  guestName: null,
                  messages: [],
                },
              },
            }),
            ...threadEvents("w:title-regen", {
              lineage: childOf("root", "subagent"),
              creationSource: "mcp",
              ...idle,
              threadOverrides: {
                titleRegeneration: {
                  requestId: CommandId.make("cmd:title-regen"),
                  startedAt: at(OLD),
                },
              },
            }),
            ...threadEvents("w:pr-watch", {
              lineage: childOf("root", "subagent"),
              creationSource: "mcp",
              ...idle,
              threadOverrides: {
                pullRequests: [
                  {
                    host: "github.com",
                    repository: "owner/repo",
                    number: 42,
                    url: "https://github.com/owner/repo/pull/42",
                    source: "agent",
                    linkedAt: OLD,
                    snapshot: null,
                    stack: null,
                    watch: {
                      startedAt: OLD,
                      until: "merged",
                      headSha: null,
                      failedChecks: [],
                      passed: false,
                      passedChecks: [],
                      remarksThrough: OLD,
                      remarkIds: [],
                      conflicting: false,
                      wakes: 0,
                      checksPending: true,
                    },
                  },
                ],
              },
            }),
            ...threadEvents("w:merge-back", {
              lineage: childOf("root", "subagent"),
              creationSource: "mcp",
              ...idle,
            }),
            ...threadEvents("w:sched-enabled", {
              lineage: childOf("root", "subagent"),
              creationSource: "mcp",
              ...idle,
            }),
            ...threadEvents("w:sched-running", {
              lineage: childOf("root", "subagent"),
              creationSource: "mcp",
              ...idle,
            }),
            ...threadEvents("w:sched-pending-outcome", {
              lineage: childOf("root", "subagent"),
              creationSource: "mcp",
              ...idle,
            }),
            ...threadEvents("w:sched-disabled-only", {
              lineage: childOf("root", "subagent"),
              creationSource: "mcp",
              ...idle,
            }),
          ],
        });

        yield* sql`
        INSERT INTO orchestration_v2_projection_context_transfers (
          context_transfer_id, source_thread_id, target_thread_id, target_run_id, type, status, updated_at, payload_json
        ) VALUES (
          'xfer-1', 'root', 'w:merge-back', NULL, 'merge_back', 'pending', ${OLD}, '{}'
        )
      `;
        const insertSchedule = (
          id: string,
          threadId: string | null,
          enabled: number,
          status: string,
          pendingOutcomeThreadId: string | null,
        ) => sql`
        INSERT INTO scheduled_tasks (
          task_id, title, prompt, enabled, schedule_json, project_id, thread_id, thread_mode,
          workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
          created_by, creation_source, created_at, updated_at, next_run_at, last_run_at,
          last_run_status, last_run_error, run_count, pending_outcome_thread_id
        ) VALUES (
          ${id}, ${id}, 'hi', ${enabled}, '{"type":"interval","intervalMinutes":60}', 'project:prune',
          ${threadId}, 'continue', '{"type":"root"}', '{"instanceId":"codex","model":"gpt-6.1"}',
          'full-access', 'default', 'user', 'web', ${OLD}, ${OLD}, NULL, NULL, ${status}, NULL, 0,
          ${pendingOutcomeThreadId}
        )
      `;
        yield* insertSchedule("sched-1", "w:sched-enabled", 1, "never", null);
        yield* insertSchedule("sched-2", "w:sched-running", 0, "running", null);
        yield* insertSchedule("sched-3", null, 0, "succeeded", "w:sched-pending-outcome");
        yield* insertSchedule("sched-4", "w:sched-disabled-only", 0, "succeeded", null);

        const plan = yield* planWorkerThreadPrune();
        assert.deepStrictEqual(plan.threadIds, [ThreadId.make("w:sched-disabled-only")]);
        assert.strictEqual(plan.keptThreadCount, 8);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "isThreadInRecovery is a superset of all 6 ProjectionStore recovery kinds plus dormant usage-limit recovery",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const sql = yield* SqlClient.SqlClient;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const now = at(NOW);

        yield* sink.write({
          events: [
            ...threadEvents("root", { lineage: topLevel("root"), creationSource: "web", ...idle }),
            ...threadEvents("w:queued", {
              lineage: childOf("root", "subagent"),
              creationSource: "mcp",
              lastActivity: OLD,
              runStatus: "queued",
            }),
            ...threadEvents("w:steer", {
              lineage: childOf("root", "subagent"),
              creationSource: "mcp",
              ...idle,
            }),
            ...threadEvents("w:deliv", {
              lineage: childOf("root", "subagent"),
              creationSource: "mcp",
              ...idle,
            }),
            ...threadEvents("w:sub-res", {
              lineage: childOf("root", "subagent"),
              creationSource: "mcp",
              ...idle,
              forkedFrom: { type: "node", nodeId: NodeId.make("node:parent:1") },
            }),
            ...threadEvents("w:limit-dormant-archived", {
              lineage: childOf("root", "subagent"),
              creationSource: "mcp",
              lastActivity: OLD,
              runStatus: "failed",
              archivedAt: OLD,
            }),
            ...threadEvents("w:limit-optout", {
              lineage: childOf("root", "subagent"),
              creationSource: "mcp",
              lastActivity: OLD,
              runStatus: "failed",
              threadOverrides: {
                limitRecovery: {
                  requestId: CommandId.make("cmd:optout"),
                  runId: RunId.make("run:w:limit-optout"),
                  resetAt: "2026-11-07T00:00:00.000Z",
                  autoResume: false,
                  snooze: false,
                },
              },
            }),
            ...threadEvents("w:limit-optout-snoozed", {
              lineage: childOf("root", "subagent"),
              creationSource: "mcp",
              lastActivity: OLD,
              runStatus: "failed",
              threadOverrides: {
                snoozedUntil: at("2026-11-08T00:00:00.000Z"),
                limitRecovery: {
                  requestId: CommandId.make("cmd:optout2"),
                  runId: RunId.make("run:w:limit-optout-snoozed"),
                  resetAt: "2026-11-07T00:00:00.000Z",
                  autoResume: false,
                  snooze: false,
                },
              },
            }),
          ],
        });

        // Unread steer item on w:steer
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, type, status, ordinal, payload_json, updated_at
          ) VALUES (
            'item:steer', 'w:steer', 'run:w:steer', NULL, NULL, 'user_message', 'pending', 1,
            ${JSON.stringify({ inputIntent: "steer" })}, ${OLD}
          )
        `;
        // Delegated completion delivery on w:deliv
        yield* sql`
          UPDATE orchestration_v2_projection_runs
          SET payload_json = json_set(payload_json, '$.delegatedCompletion', json('{"disposition":"open","nextGeneration":1,"delivery":{"messageId":"m-1","taskIds":["t-1"]}}'))
          WHERE run_id = 'run:w:deliv'
        `;
        // Usage-limit failures on the 3 limit threads
        for (const tid of [
          "w:limit-dormant-archived",
          "w:limit-optout",
          "w:limit-optout-snoozed",
        ]) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_turn_items (
              turn_item_id, thread_id, run_id, node_id, provider_thread_id, type, status, ordinal, payload_json, updated_at
            ) VALUES (
              ${`err:${tid}`}, ${tid}, ${`run:${tid}`}, NULL, NULL, 'error', 'failed', 1,
              ${JSON.stringify({
                failure: { class: "usage_limit", resetAt: "2026-11-07T00:00:00.000Z" },
              })}, ${OLD}
            )
          `;
        }

        const kinds = [
          "queued-runs",
          "runtime",
          "restart-continuations",
          "subagent-results",
          "delegated-completions",
          "unread-steers",
        ] as const;
        for (const kind of kinds) {
          const ids = yield* projections.getRecoveryThreadIds(kind);
          for (const tid of ids) {
            assert.isTrue(
              yield* isThreadInRecovery(sql, tid, now),
              `Expected isThreadInRecovery(${tid}) to be true for recovery kind ${kind}`,
            );
          }
        }

        // Usage-limit recovery: archived dormant failure preserved, explicit autoResume=0 honored when unsnoozed, snoozedUntil > now preserved.
        assert.isTrue(yield* isThreadInRecovery(sql, "w:limit-dormant-archived", now));
        assert.isFalse(yield* isThreadInRecovery(sql, "w:limit-optout", now));
        assert.isTrue(yield* isThreadInRecovery(sql, "w:limit-optout-snoozed", now));
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "EXPLAIN QUERY PLAN confirms zero table scans on single-thread indexed prune queries",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const queries: ReadonlyArray<{ readonly name: string; readonly sqlText: string }> = [
          {
            name: "fork_threads_parent_idx",
            sqlText: `
              SELECT thread_id, deleted_at
              FROM orchestration_v2_projection_threads
              WHERE json_valid(payload_json)
                AND json_extract(payload_json, '$.lineage.parentThreadId') IS NOT NULL
                AND json_extract(payload_json, '$.lineage.parentThreadId') = 'worker:idle'
            `,
          },
          {
            name: "fork_threads_fork_source_idx",
            sqlText: `
              SELECT thread_id, deleted_at
              FROM orchestration_v2_projection_threads
              WHERE json_valid(payload_json)
                AND json_extract(payload_json, '$.forkedFrom.threadId') IS NOT NULL
                AND json_extract(payload_json, '$.forkedFrom.threadId') = 'worker:idle'
            `,
          },
          {
            name: "idx_fork_scheduled_tasks_thread",
            sqlText: `
              SELECT 1 FROM scheduled_tasks
              WHERE thread_id IS NOT NULL
                AND thread_id = 'worker:idle'
                AND (enabled = 1 OR last_run_status = 'running')
              LIMIT 1
            `,
          },
          {
            name: "idx_fork_scheduled_tasks_pending_outcome",
            sqlText: `
              SELECT 1 FROM scheduled_tasks
              WHERE pending_outcome_thread_id IS NOT NULL
                AND pending_outcome_thread_id = 'worker:idle'
              LIMIT 1
            `,
          },
          {
            name: "fork_pruned_worker_threads_pk",
            sqlText: `
              SELECT thread_id, pruned_at FROM fork_pruned_worker_threads
              WHERE thread_id = 'worker:idle' LIMIT 1
            `,
          },
        ];

        for (const q of queries) {
          const rows = yield* sql.unsafe<{ readonly detail: string }>(
            `EXPLAIN QUERY PLAN ${q.sqlText}`,
          );
          const planText = rows.map((r) => r.detail).join(" | ");
          assert.notMatch(planText, /\bSCAN\b/, `${q.name} unexpectedly scanned: ${planText}`);
          if (q.name !== "fork_pruned_worker_threads_pk") {
            assert.include(planText, q.name, `${q.name} did not use expected index: ${planText}`);
          }
        }
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "ProjectionStore.getRecoveryThreadIds('runtime') excludes sealed workers from Arm 1 and Arm 2",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const sql = yield* SqlClient.SqlClient;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;

        yield* sink.write({
          events: [
            ...threadEvents("a-sealed-worker", {
              lineage: childOf("root", "subagent"),
              creationSource: "mcp",
              ...idle,
            }),
            ...threadEvents("z-live-sibling", {
              lineage: topLevel("z-live-sibling"),
              creationSource: "web",
              ...idle,
            }),
            ...threadEvents("owner-detached", {
              lineage: topLevel("owner-detached"),
              creationSource: "web",
              ...idle,
            }),
          ],
        });

        // Seal a-sealed-worker in ledger (note its thread_id sorts BEFORE z-live-sibling!).
        yield* sql`
          INSERT INTO fork_pruned_worker_threads (thread_id, pruned_at)
          VALUES ('a-sealed-worker', ${NOW})
        `;

        // Arm 1: running session shared by a-sealed-worker (alphabetically first) and z-live-sibling.
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_sessions (
            provider_session_id, thread_id, provider, status, model, updated_at, payload_json
          ) VALUES (
            'sess-arm1', 'a-sealed-worker', 'codex', 'running', 'gpt-6.1', ${OLD},
            '{"id":"sess-arm1","status":"running"}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_session_bindings (provider_session_id, thread_id)
          VALUES ('sess-arm1', 'a-sealed-worker'), ('sess-arm1', 'z-live-sibling')
        `;

        // Arm 2: running session whose only binding is the sealed worker, while sessions.thread_id is owner-detached.
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_sessions (
            provider_session_id, thread_id, provider, status, model, updated_at, payload_json
          ) VALUES (
            'sess-arm2', 'owner-detached', 'codex', 'running', 'gpt-6.1', ${OLD},
            '{"id":"sess-arm2","status":"running"}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_session_bindings (provider_session_id, thread_id)
          VALUES ('sess-arm2', 'a-sealed-worker')
        `;

        const runtimeIds = yield* projections.getRecoveryThreadIds("runtime");
        assert.include(runtimeIds, ThreadId.make("z-live-sibling"));
        assert.include(runtimeIds, ThreadId.make("owner-detached"));
        assert.notInclude(runtimeIds, ThreadId.make("a-sealed-worker"));
      }).pipe(Effect.provide(layer)),
  );

  const WAKE_UPS = {
    "it gets a new message": [message("worker:idle", 2, NOW)],
    "its planned child gets a new message": [message("worker:idle:child", 2, NOW)],
    "a fork of it is made after the plan": threadEvents("person:late-fork", {
      lineage: childOf("worker:idle", "fork"),
      creationSource: "web",
      lastActivity: NOW,
      runStatus: "completed",
      createdAt: NOW,
    }),
  };

  it.effect.each(Object.entries(WAKE_UPS))("keeps a planned worker when %s", ([, events]) =>
    Effect.gen(function* () {
      yield* seed;
      const plan = yield* planWorkerThreadPrune();
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({ events });
      const before = yield* readThread("worker:idle");

      const result = yield* pruneWorkerThreads(plan).pipe(TestClock.withLive);
      assert.isAtLeast(result.skippedThreadCount, 1);
      assert.deepStrictEqual(yield* readThread("worker:idle"), before);
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each([
    ["INCREMENTAL", true],
    ["NONE", false],
  ] as const)(
    "reports whether a running server returns freed pages (auto_vacuum %s)",
    ([mode, incrementalVacuum]) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`PRAGMA auto_vacuum = ${mode}`);
        yield* sql`VACUUM`;
        yield* seed;
        const result = yield* pruneWorkerThreads(yield* planWorkerThreadPrune()).pipe(
          TestClock.withLive,
        );
        assert.strictEqual(result.incrementalVacuum, incrementalVacuum);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "dry-run on readonly SQLite connection succeeds with absent ledger and zero writes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-prune-ro-" });
        const dbPath = path.join(dir, "statev2.sqlite");

        // Initialize DB and drop fork_pruned_worker_threads to simulate pre-Slice-1 DB.
        yield* Effect.gen(function* () {
          yield* seed;
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DROP TABLE IF EXISTS fork_pruned_worker_threads`;
        }).pipe(
          Effect.provide(
            EventSink.layer.pipe(
              Layer.provideMerge(
                Layer.mergeAll(EventStore.layer, ProjectionStore.layer).pipe(
                  Layer.provideMerge(
                    Layer.mergeAll(SqlitePersistence.layerFromPath(dbPath), NodeCrypto.layer),
                  ),
                ),
              ),
            ),
          ),
        );

        // Run planWorkerThreadPrune on a strictly readonly SQLite connection.
        const plan = yield* Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(NOW));
          return yield* planWorkerThreadPrune();
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));

        assert.deepStrictEqual(plan.threadIds, [
          ThreadId.make("worker:idle:child"),
          ThreadId.make("worker:idle"),
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "ownership fence enforces --require-live-server, clears stale offline runtime state, and rejects older servers",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-prune-fence-" });
        const statePath = path.join(dir, "server-runtime.json");

        // 1. --require-live-server with no server fails loudly (never falls back to offline).
        const noServerErr = yield* verifyLiveSlice1Server(statePath).pipe(Effect.flip);
        assert.instanceOf(noServerErr, WorkerThreadPruneOwnershipError);
        assert.strictEqual(noServerErr.reason, "live_server_required");

        // 2. Offline mode acquires lock and deletes stale server-runtime.json with ownerId defined.
        const staleState = yield* ServerRuntimeState.makePersistedServerRuntimeState({
          config: { host: undefined, devUrl: undefined },
          port: 3773,
          sealedPrunedWorkers: true,
        });
        yield* ServerRuntimeState.persistServerRuntimeState({
          path: statePath,
          state: { ...staleState, ownerId: "stale-owner-id" },
        });
        yield* withPruneOwnershipFence(
          { serverRuntimeStatePath: statePath, requireLiveServer: false },
          ({ mode }) =>
            Effect.gen(function* () {
              assert.strictEqual(mode, "offline");
              // Stale runtime file was removed immediately after acquiring offline lock.
              assert.isFalse(yield* fs.exists(statePath));
              // Concurrent --require-live-server probe must fail loudly (not mistake offline lock for live server).
              const probe = yield* verifyLiveSlice1Server(statePath).pipe(Effect.flip);
              assert.instanceOf(probe, WorkerThreadPruneOwnershipError);
            }),
        );

        // 3. Running pre-Slice-1 server (holds lock, no sealedPrunedWorkers: true) is rejected loudly.
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* ServerOwnership.holdServerOwnershipLock(statePath);
            const oldServerState = yield* ServerRuntimeState.makePersistedServerRuntimeState({
              config: { host: undefined, devUrl: undefined },
              port: 3773,
            });
            yield* ServerRuntimeState.persistServerRuntimeState({
              path: statePath,
              state: { ...oldServerState, ownerId: "old-owner" },
            });
            const err = yield* withPruneOwnershipFence(
              { serverRuntimeStatePath: statePath, requireLiveServer: false },
              () => Effect.void,
            ).pipe(Effect.flip);
            assert.instanceOf(err, WorkerThreadPruneOwnershipError);
            assert.strictEqual(err.reason, "incompatible_live_server");

            // 4. Running Slice-1 server (holds lock + sealedPrunedWorkers: true) passes both modes!
            yield* ServerRuntimeState.persistServerRuntimeState({
              path: statePath,
              state: { ...oldServerState, ownerId: "slice1-owner", sealedPrunedWorkers: true },
            });
            const observedMode = yield* withPruneOwnershipFence(
              { serverRuntimeStatePath: statePath, requireLiveServer: true },
              ({ mode, beforeEachTransaction }) => beforeEachTransaction.pipe(Effect.as(mode)),
            );
            assert.strictEqual(observedMode, "live");
          }),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
