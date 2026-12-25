import {
  EventId,
  MessageId,
  NodeId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FfiRs from "ffi-rs";

import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { traceSqlRouting } from "../persistence/testkit/SqliteRouting.ts";
import * as KeepAwake from "./KeepAwake.ts";
import {
  ES_CONTINUOUS,
  ES_CONTINUOUS_SYSTEM_REQUIRED,
  NativeBinding,
  holdWindowsSleepInhibitorNative,
} from "./windowsKeepAwake.ts";

describe("KeepAwake.holdWhileWanted", () => {
  it.effect("keeps one hold across a gap shorter than the grace and releases after it", () =>
    Effect.gen(function* () {
      const wanted = yield* Queue.unbounded<boolean>();
      const transitions = yield* Queue.unbounded<"held" | "released">();
      const hold = Effect.acquireRelease(Queue.offer(transitions, "held"), () =>
        Queue.offer(transitions, "released"),
      ).pipe(Effect.andThen(Effect.never), Effect.scoped);
      yield* KeepAwake.holdWhileWanted(Stream.fromQueue(wanted), hold, "60 seconds").pipe(
        Effect.forkScoped,
      );

      yield* Queue.offer(wanted, true);
      expect(yield* Queue.take(transitions)).toBe("held");

      yield* Queue.offer(wanted, false);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(wanted, true);
      yield* TestClock.adjust("120 seconds");
      expect(yield* Queue.size(transitions)).toBe(0);

      yield* Queue.offer(wanted, false);
      yield* TestClock.adjust("120 seconds");
      expect(yield* Queue.take(transitions)).toBe("released");
      expect(yield* Queue.size(transitions)).toBe(0);
    }),
  );
});

describe("holdWindowsSleepInhibitorNative", () => {
  const binding = (calls: Array<number>, result: (flags: number) => number) =>
    ({
      DataType: FfiRs.DataType,
      load: ({ paramsValue }: { readonly paramsValue: ReadonlyArray<number> }) => {
        calls.push(paramsValue[0]!);
        return result(paramsValue[0]!);
      },
    }) as unknown as typeof FfiRs;

  it.effect(
    "holds until interrupted, then clears it; a rejected hold falls back without clearing",
    () =>
      Effect.gen(function* () {
        const calls: Array<number> = [];
        const acquired = yield* Deferred.make<void>();
        const fiber = yield* holdWindowsSleepInhibitorNative().pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(
            NativeBinding,
            binding(calls, () => {
              Deferred.doneUnsafe(acquired, Effect.void);
              return ES_CONTINUOUS;
            }),
          ),
          Effect.forkScoped,
        );
        yield* Deferred.await(acquired);
        yield* Fiber.interrupt(fiber);
        expect(calls).toEqual([ES_CONTINUOUS_SYSTEM_REQUIRED, ES_CONTINUOUS]);

        const rejected: Array<number> = [];
        const held = yield* holdWindowsSleepInhibitorNative().pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(
            NativeBinding,
            binding(rejected, () => 0),
          ),
        );
        expect(held).toBe(false);
        expect(rejected).toEqual([ES_CONTINUOUS_SYSTEM_REQUIRED]);
      }),
  );
});

it.effect(
  "pull request watches keep the machine awake only while checks run on a live thread",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const at = "2026-09-01T00:00:00.000Z";
      const insertThread = (
        id: string,
        watch: object | undefined,
        options: { source?: string; archived?: boolean; deleted?: boolean } = {},
      ) =>
        sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            ${id}, 'project-1', ${id}, 'codex', 'full-access', 'default', ${at}, ${at},
            ${options.archived ? at : null}, ${options.deleted ? at : null},
            ${JSON.stringify({
              pullRequests: [
                {
                  host: "github.com",
                  repository: "acme/web",
                  number: 7,
                  source: options.source ?? "manual",
                  ...(watch === undefined ? {} : { watch }),
                },
              ],
            })}
          )
        `;

      yield* insertThread("unwatched", undefined);
      yield* insertThread("waiting-on-review", { checksPending: false });
      yield* insertThread("archived", { checksPending: true }, { archived: true });
      yield* insertThread("deleted", { checksPending: true }, { deleted: true });
      yield* insertThread("dismissed", { checksPending: true }, { source: "stack-dismissed" });
      yield* sql`INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES ('not-json', 'project-1', 'not-json', 'codex', 'full-access', 'default',
        ${at}, ${at}, 'not json')`;
      expect(yield* KeepAwake.hasActiveWork).toBe(false);

      yield* insertThread("checks-unread", {});
      expect(yield* KeepAwake.hasActiveWork).toBe(true);
      yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = 'checks-unread'`;

      yield* insertThread("checks-running", { checksPending: true });
      const { queries, trace } = traceSqlRouting();
      expect(yield* trace(KeepAwake.hasActiveWork)).toBe(true);
      // Idle checks visit only watch candidates, not every linked thread's payload.
      const [check] = queries;
      expect(check).toBeDefined();
      const plan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${check!.query}`,
      );
      expect(plan.map((row) => row.detail).join("\n")).toContain(
        "orchestration_v2_projection_threads_pull_request_watch_idx",
      );
      // A watched pull request runs no provider CLI, so it does not hold back provider updates.
      expect(yield* KeepAwake.hasProviderWork).toBe(false);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a provider thread with background tasks still running keeps the machine awake", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = "2026-09-01T00:00:00.000Z";
    const insertProviderThread = (id: string, pendingBackgroundTasks: ReadonlyArray<object>) =>
      sql`
        INSERT INTO orchestration_v2_projection_provider_threads (
          provider_thread_id, thread_id, provider, status, updated_at, payload_json
        ) VALUES (
          ${id}, ${`thread-${id}`}, 'claudeAgent', 'idle', ${at},
          ${JSON.stringify({ status: "idle", pendingBackgroundTasks })}
        )
      `;

    yield* insertProviderThread("finished", []);
    // A background command the agent does not wait on is usually a dev server.
    yield* insertProviderThread("dev-server", [
      { kind: "command", taskId: "task-0", command: "vp run dev" },
    ]);
    expect(yield* KeepAwake.hasActiveWork).toBe(false);

    yield* insertProviderThread("awaited-command", [
      { kind: "command", taskId: "task-2", command: "sleep 240", awaited: true },
    ]);
    expect(yield* KeepAwake.hasActiveWork).toBe(true);
    yield* sql`DELETE FROM orchestration_v2_projection_provider_threads WHERE provider_thread_id = 'awaited-command'`;
    expect(yield* KeepAwake.hasActiveWork).toBe(false);

    // A deleted thread's tasks are never cleared, since restart recovery skips deleted threads.
    yield* sql`INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, deleted_at, payload_json
    ) VALUES ('thread-deleted-owner', 'project-1', 'deleted', 'claudeAgent', 'full-access',
      'default', ${at}, ${at}, ${at}, '{}')`;
    yield* insertProviderThread("deleted-owner", [
      { kind: "subagent", taskId: "task-3", itemId: "item-3", runId: "run-3" },
    ]);
    expect(yield* KeepAwake.hasActiveWork).toBe(false);

    // The turn has ended (no run), but a Claude background subagent is still running.
    yield* insertProviderThread("background-agent", [
      {
        kind: "subagent",
        taskId: "task-1",
        itemId: "item-1",
        runId: "run-1",
        description: "Background agent",
      },
    ]);
    expect(yield* KeepAwake.hasActiveWork).toBe(true);
    expect(yield* KeepAwake.hasProviderWork).toBe(true);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a native subagent still running after its turn ended keeps the machine awake", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = "2026-09-01T00:00:00.000Z";
    // Claude's running subagents are tracked here, never in pendingBackgroundTasks.
    yield* sql`
      INSERT INTO orchestration_v2_projection_provider_threads (
        provider_thread_id, thread_id, provider, status, updated_at, payload_json
      ) VALUES (
        'provider-thread-1', 'thread-1', 'claudeAgent', 'idle', ${at},
        ${JSON.stringify({ status: "idle", pendingBackgroundTasks: [] })}
      )
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_subagents (
        subagent_id, thread_id, run_id, parent_node_id, provider, provider_thread_id,
        origin, status, started_at, updated_at, payload_json
      ) VALUES (
        'subagent-1', 'thread-1', 'run-1', 'node-1', 'claudeAgent', 'provider-thread-1',
        'provider_native', 'running', ${at}, ${at},
        ${JSON.stringify({ origin: "provider_native", status: "running" })}
      )
    `;
    expect(yield* KeepAwake.hasActiveWork).toBe(true);
    expect(yield* KeepAwake.hasProviderWork).toBe(true);

    // An approval can stay open for days, and the subagent asking for it still reads as running.
    yield* sql`INSERT INTO orchestration_v2_projection_runs (
      run_id, thread_id, ordinal, provider, status, requested_at, payload_json
    ) VALUES ('run-1', 'thread-1', 1, 'claudeAgent', 'waiting', ${at}, '{}')`;
    expect(yield* KeepAwake.hasActiveWork).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed'`;
    expect(yield* KeepAwake.hasActiveWork).toBe(true);

    // After its turn, a nested subagent asks: the request has no run, and its parent waits too.
    const insertSubagent = (id: string, parent: string, thread = "thread-1", childThread = "") =>
      sql`INSERT INTO orchestration_v2_projection_subagents (
        subagent_id, thread_id, parent_node_id, child_thread_id, provider, origin, status,
        updated_at, payload_json
      ) VALUES (${id}, ${thread}, ${parent}, ${childThread}, 'claudeAgent', 'provider_native',
        'running', ${at}, ${childThread === "" ? "{}" : '{"workflow":{}}'})`;
    const ask = (subagentId: string) =>
      Effect.all([
        sql`INSERT INTO orchestration_v2_projection_nodes (
          node_id, thread_id, parent_node_id, root_node_id, kind, status, payload_json
        ) VALUES (${`ask-${subagentId}`}, 'thread-1', ${subagentId}, 'node-1', 'approval_request',
          'waiting', '{}')`,
        sql`INSERT INTO orchestration_v2_projection_runtime_requests (
          runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json
        ) VALUES (${`request-${subagentId}`}, 'thread-1', ${`ask-${subagentId}`}, 'command',
          'pending', ${at}, '{}')`,
      ]);
    yield* insertSubagent("nested", "subagent-1");
    yield* ask("nested");
    expect(yield* KeepAwake.hasActiveWork).toBe(false);
    expect(yield* KeepAwake.hasProviderWork).toBe(true);
    // A workflow's members are in its child thread and count through the workflow.
    yield* insertSubagent("workflow", "node-1", "thread-1", "workflow-thread");
    yield* insertSubagent("member", "workflow-root", "workflow-thread");
    expect(yield* KeepAwake.hasActiveWork).toBe(true);
    yield* ask("workflow");
    expect(yield* KeepAwake.hasActiveWork).toBe(false);
    // A session release ends the workflow's row but not its members'.
    yield* sql`UPDATE orchestration_v2_projection_subagents SET status = 'interrupted'
      WHERE subagent_id = 'workflow'`;
    yield* sql`UPDATE orchestration_v2_projection_runtime_requests SET status = 'cancelled'
      WHERE runtime_request_id = 'request-workflow'`;
    expect(yield* KeepAwake.hasActiveWork).toBe(false);
    // A sibling that is still working keeps the hold.
    yield* insertSubagent("sibling", "node-1");
    expect(yield* KeepAwake.hasActiveWork).toBe(true);
    yield* sql`DELETE FROM orchestration_v2_projection_subagents WHERE subagent_id <> 'subagent-1'`;
    yield* sql`UPDATE orchestration_v2_projection_runtime_requests SET status = 'resolved'`;
    expect(yield* KeepAwake.hasActiveWork).toBe(true);

    yield* sql`UPDATE orchestration_v2_projection_subagents SET status = 'completed',
      completed_at = ${at}, payload_json = '{"origin":"provider_native","status":"completed"}'`;
    expect(yield* KeepAwake.hasActiveWork).toBe(false);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("only preparing, starting, and running runs keep the machine awake", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = "2026-09-01T00:00:00.000Z";
    const insertRun = (id: string, ordinal: number, status: string, payload = "{}") =>
      sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, status, requested_at, payload_json
        ) VALUES (
          ${id}, 'thread-1', ${ordinal}, 'codex', ${status}, ${at}, ${payload}
        )
      `;

    yield* insertRun("run-completed", 1, "completed");
    yield* insertRun("run-queued", 2, "queued", '{"queueHeld":true}');
    // A held message can sit for days, so it must not hold back provider updates.
    expect(yield* KeepAwake.hasProviderWork).toBe(false);
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{"queueHeld":false}'
      WHERE run_id = 'run-queued'`;
    expect(yield* KeepAwake.hasProviderWork).toBe(true);

    yield* insertRun("run-waiting", 3, "waiting");
    expect(yield* KeepAwake.hasActiveWork).toBe(false);

    for (const [index, status] of (["preparing", "starting", "running"] as const).entries()) {
      const id = `run-${status}`;
      yield* insertRun(id, 4 + index, status);
      expect(yield* KeepAwake.hasActiveWork).toBe(true);
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${id}`;
      expect(yield* KeepAwake.hasActiveWork).toBe(false);
    }
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a large unrelated event between work changes does not overflow the work stream", () =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const at = DateTime.formatIso(now);
    const threadId = ThreadId.make("thread-1");
    const streamFailed = yield* Deferred.make<void>();
    const signals = yield* Queue.unbounded<boolean>();
    yield* (yield* KeepAwake.activeWork(KeepAwake.hasActiveWork)).pipe(
      Stream.runForEach((busy) => Queue.offer(signals, busy)),
      Effect.provide(
        Logger.layer(
          [
            Logger.make(
              ({ logLevel }) =>
                logLevel === "Warn" && Deferred.doneUnsafe(streamFailed, Effect.void),
            ),
          ],
          { mergeWithExisting: false },
        ),
      ),
      Effect.forkScoped,
    );
    expect(yield* Queue.take(signals)).toBe(false);

    // Over the live buffer's byte budget on its own.
    const [streaming] = yield* store.appendAgentEvents({
      events: [
        {
          id: EventId.make("event:large-tool-output"),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("tool:large"),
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
            title: "Large command",
            input: "x".repeat(9 * 1024 * 1024),
            startedAt: now,
            completedAt: null,
            updatedAt: now,
          },
        },
      ],
    });
    const runId = RunId.make("run-1");
    const [runCreated] = yield* store.appendAgentEvents({
      events: [
        {
          id: EventId.make("event:run-created"),
          type: "run.created",
          threadId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: ProviderInstanceId.make("codex"),
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            providerThreadId: null,
            userMessageId: MessageId.make("message-1"),
            rootNodeId: NodeId.make("node-1"),
            activeAttemptId: RunAttemptId.make("attempt-1"),
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, payload_json
      ) VALUES (${runId}, ${threadId}, 1, 'codex', 'running', ${at}, '{}')
    `;
    yield* store.publishCommitted([streaming!, runCreated!]);

    const next = yield* Effect.raceFirst(
      Queue.take(signals),
      Deferred.await(streamFailed).pipe(Effect.as("stream failed" as const)),
    );
    expect(next).toBe(true);
  }).pipe(
    Effect.provide(
      OrchestrationEventStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
    ),
  ),
);

it.effect("work is read again when a subagent ends, not on its progress", () =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread-1");
    const providerInstanceId = ProviderInstanceId.make("claudeAgent");
    let reads = 0;
    const signals = yield* Queue.unbounded<number>();
    yield* (yield* KeepAwake.activeWork(Effect.sync(() => ++reads > 0))).pipe(
      Stream.runForEach(() => Queue.offer(signals, reads)),
      Effect.forkScoped,
    );
    expect(yield* Queue.take(signals)).toBe(1);

    const publish = Effect.fnUntraced(function* (
      id: string,
      status: "running" | "completed",
      progress?: string,
    ) {
      const nodeId = NodeId.make(id);
      const events = yield* store.appendAgentEvents({
        events: [
          {
            id: EventId.make(`event:${id}:${status}:${progress}`),
            type: "subagent.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: nodeId,
              threadId,
              runId: null,
              parentNodeId: NodeId.make("node-1"),
              origin: "provider_native",
              createdBy: "agent",
              driver: ProviderDriverKind.make("claudeAgent"),
              providerInstanceId,
              providerThreadId: null,
              childThreadId: null,
              nativeTaskRef: null,
              prompt: "",
              title: null,
              model: null,
              status,
              ...(progress === undefined ? {} : { progress }),
              result: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
            },
          },
        ],
      });
      yield* store.publishCommitted(events);
    });
    yield* publish("a", "running");
    yield* publish("a", "running", "Reading");
    yield* publish("a", "completed");
    expect(yield* Queue.take(signals)).toBe(2);
    yield* publish("b", "completed");
    expect(yield* Queue.take(signals)).toBe(3);
  }).pipe(
    Effect.provide(
      OrchestrationEventStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
    ),
  ),
);
