import {
  EventId,
  MessageId,
  NodeId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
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

it.effect("only preparing, starting, and running runs keep the machine awake", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = "2026-09-01T00:00:00.000Z";
    const insertRun = (id: string, ordinal: number, status: string) =>
      sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, status, requested_at, payload_json
        ) VALUES (
          ${id}, 'thread-1', ${ordinal}, 'codex', ${status}, ${at}, '{}'
        )
      `;

    yield* insertRun("run-completed", 1, "completed");
    yield* insertRun("run-queued", 2, "queued");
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

it.effect("a restart waits for what it would cut off, and says how much of it needs a person", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = "2026-09-01T00:00:00.000Z";
    const insertRun = Effect.fnUntraced(function* (
      thread: string,
      status: string,
      options: { held?: boolean; archived?: boolean; deleted?: boolean } = {},
    ) {
      yield* sql`INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, archived_at, deleted_at, payload_json
      ) VALUES (${thread}, 'project-1', ${thread}, 'codex', 'full-access', 'default', ${at}, ${at},
        ${options.archived ? at : null}, ${options.deleted ? at : null}, '{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, payload_json
      ) VALUES (${`run-${thread}`}, ${thread}, 1, 'codex', ${status}, ${at},
        ${JSON.stringify({ queueHeld: options.held === true })})`;
    });
    const insertTasks = (thread: string, ...tasks: ReadonlyArray<object>) =>
      sql`INSERT INTO orchestration_v2_projection_provider_threads (
        provider_thread_id, thread_id, provider, status, updated_at, payload_json
      ) VALUES (${`provider-${thread}`}, ${thread}, 'claudeAgent', 'idle', ${at},
        ${JSON.stringify({ pendingBackgroundTasks: tasks })})`;

    // A restart cuts none of these: they ended, do not start by themselves, or nobody waits on them.
    yield* insertRun("finished", "completed");
    yield* insertRun("paused-queue", "queued", { held: true });
    yield* insertRun("archived-queue", "queued", { archived: true });
    yield* insertRun("deleted", "running", { deleted: true });
    yield* insertTasks("dev-server", { kind: "command", taskId: "task-0" });
    expect(yield* KeepAwake.restartBlockers).toEqual({ threads: 0, needsInput: 0 });

    yield* insertRun("queued", "queued");
    yield* insertRun("running", "running");
    // The same thread's background work does not count twice.
    yield* insertTasks("running", { kind: "subagent", taskId: "task-1" });
    expect(yield* KeepAwake.restartBlockers).toEqual({ threads: 2, needsInput: 0 });

    // The turn ended, and its provider reports the subagent only as a subagent.
    yield* insertRun("subagent", "completed");
    yield* sql`INSERT INTO orchestration_v2_projection_subagents (
      subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at, payload_json
    ) VALUES ('subagent-1', 'subagent', 'node-1', 'acpRegistry', 'provider_native', 'running',
      ${at}, '{}')`;
    expect(yield* KeepAwake.restartBlockers).toEqual({ threads: 3, needsInput: 0 });

    yield* insertRun("approval", "running");
    yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests (
      runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json
    ) VALUES ('request-1', 'approval', 'node-1', 'command', 'pending', ${at}, '{}')`;
    yield* insertTasks("sign-in", {
      kind: "command",
      taskId: "task-2",
      awaited: true,
      needsUserAction: true,
    });
    yield* insertRun("secret", "running");
    yield* sql`INSERT INTO orchestration_v2_projection_turn_items (
      turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
    ) VALUES ('item-1', 'secret', 'run-secret', 1, 'secret_request', 'waiting', ${at}, '{}')`;
    expect(yield* KeepAwake.restartBlockers).toEqual({ threads: 6, needsInput: 3 });
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a thread waiting on a person still works while anything else in it goes on", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = "2026-09-01T00:00:00.000Z";
    const insertThread = Effect.fnUntraced(function* (
      thread: string,
      options: {
        run?: string;
        asks?: "agent" | "subagent" | "childThread";
        subagents?: ReadonlyArray<string>;
        /** Pi, Muse and OpenCode run subagents with no thread of their own. */
        childThreads?: boolean;
        tasks?: ReadonlyArray<object>;
      },
    ) {
      yield* sql`INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (${thread}, 'project-1', ${thread}, 'codex', 'full-access', 'default', ${at}, ${at}, '{}')`;
      if (options.run !== undefined) {
        yield* sql`INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, status, requested_at, payload_json
        ) VALUES (${`run-${thread}`}, ${thread}, 1, 'codex', ${options.run}, ${at}, '{}')`;
      }
      for (const id of options.subagents ?? []) {
        yield* sql`INSERT INTO orchestration_v2_projection_subagents (
          subagent_id, thread_id, parent_node_id, provider, origin, status, child_thread_id,
          updated_at, payload_json
        ) VALUES (${`${thread}-${id}`}, ${thread}, ${`root-${thread}`}, 'claudeAgent',
          'provider_native', 'running',
          ${options.childThreads === false ? null : `${thread}-${id}-thread`}, ${at},
          ${JSON.stringify({ nativeTaskRef: { nativeId: id } })})`;
      }
      if (options.asks !== undefined) {
        // The request hangs under the tool that asked, which hangs under the run or the subagent.
        const owner = options.asks === "agent" ? `root-${thread}` : `${thread}-a`;
        for (const [id, parent] of [
          [`request-node-${thread}`, `tool-${thread}`],
          [`tool-${thread}`, owner],
        ]) {
          yield* sql`INSERT INTO orchestration_v2_projection_nodes (
            node_id, thread_id, parent_node_id, root_node_id, kind, status, payload_json
          ) VALUES (${id}, ${thread}, ${options.asks === "childThread" ? null : parent},
            ${`root-${thread}`}, 'tool_call', 'waiting', '{}')`;
        }
        yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests (
          runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json
        ) VALUES (${`request-${thread}`},
          ${options.asks === "childThread" ? `${thread}-a-thread` : thread},
          ${`request-node-${thread}`}, 'command', 'pending', ${at}, '{}')`;
      }
      yield* sql`INSERT INTO orchestration_v2_projection_provider_threads (
        provider_thread_id, thread_id, provider, status, updated_at, payload_json
      ) VALUES (${`provider-${thread}`}, ${thread}, 'claudeAgent', 'idle', ${at},
        ${JSON.stringify({ pendingBackgroundTasks: options.tasks ?? [] })})`;
    });
    const background = (taskId: string) => ({ kind: "subagent", taskId });
    const signIn = { kind: "command", taskId: "sign-in", awaited: true, needsUserAction: true };

    // Everything in these waits on a person.
    yield* insertThread("approval", { run: "running", asks: "agent" });
    yield* insertThread("foreground", { run: "running", asks: "subagent", subagents: ["a"] });
    yield* insertThread("codex", { run: "running", asks: "childThread", subagents: ["a"] });
    yield* insertThread("after-run", {
      asks: "subagent",
      subagents: ["a"],
      tasks: [background("a")],
    });
    yield* insertThread("sign-in", { tasks: [signIn, { kind: "command", taskId: "dev-server" }] });
    expect(yield* KeepAwake.workingThreads).toBe(0);

    const working = {
      plain: { run: "running" },
      "approval-and-subagent": { run: "running", asks: "agent", subagents: ["a"] },
      "subagent-without-thread": { subagents: ["a"], childThreads: false },
      "two-subagents": { run: "running", asks: "subagent", subagents: ["a", "b"] },
      "background-asks": {
        run: "running",
        asks: "subagent",
        subagents: ["a"],
        tasks: [background("a")],
      },
      "sign-in-and-command": {
        tasks: [signIn, { kind: "command", taskId: "tests", awaited: true }],
      },
    } as const;
    for (const [index, [thread, options]] of Object.entries(working).entries()) {
      yield* insertThread(thread, options);
      expect(yield* KeepAwake.workingThreads, thread).toBe(index + 1);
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
