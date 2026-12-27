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

    // Claude publishes a running Agent as a native subagent, with an empty task roster.
    yield* insertProviderThread("native", []);
    yield* sql`INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, payload_json
    ) VALUES ('thread-native', 'project-1', 'native', 'claudeAgent', 'full-access',
      'default', ${at}, ${at}, '{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_subagents (
      subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at, payload_json
    ) VALUES ('agent', 'thread-native', 'parent', 'claudeAgent', 'provider_native', 'running', ${at}, '{}')`;
    expect(yield* KeepAwake.hasActiveWork).toBe(true);
    expect(yield* KeepAwake.hasProviderWork).toBe(true);
    yield* sql`UPDATE orchestration_v2_projection_subagents SET status = 'completed' WHERE subagent_id = 'agent'`;
    expect(yield* KeepAwake.hasActiveWork).toBe(false);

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

it.effect("an agent with an open request works until everything in it is quiet", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const quiet = "2026-09-01T00:00:00.000Z";
    const recent = "2026-09-01T00:08:00.000Z";
    yield* TestClock.setTime(Date.parse("2026-09-01T00:10:00.000Z"));
    const insertThread = Effect.fnUntraced(function* (
      thread: string,
      options: {
        changed?: string;
        run?: string;
        /** Where the request is recorded: most providers use the parent, Codex the subagent. */
        asks?: "here" | "subagent";
        /** The agent goes on, and the answer is a message to it. */
        answeredByMessage?: boolean;
        secret?: boolean;
        /** Pi, Muse and OpenCode run subagents with no thread of their own. */
        subagent?: "with-thread" | "without-thread";
        subagentStatus?: string;
        effect?: "checkpoint.capture" | "provider-runtime.continue";
        tasks?: ReadonlyArray<object>;
      },
    ) {
      yield* sql`INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (${thread}, 'project-1', ${thread}, 'codex', 'full-access', 'default', ${quiet},
        ${options.changed ?? quiet}, '{}')`;
      if (options.run !== undefined) {
        yield* sql`INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, status, requested_at, payload_json
        ) VALUES (${`run-${thread}`}, ${thread}, 1, 'codex', ${options.run}, ${quiet}, '{}')`;
      }
      if (options.subagent !== undefined) {
        yield* sql`INSERT INTO orchestration_v2_projection_subagents (
          subagent_id, thread_id, parent_node_id, provider, origin, status, child_thread_id,
          updated_at, payload_json
        ) VALUES (${`subagent-${thread}`}, ${thread}, 'node-1', 'claudeAgent', 'provider_native',
          ${options.subagentStatus ?? "running"},
          ${options.subagent === "with-thread" ? `${thread}/child` : null}, ${quiet}, '{}')`;
      }
      if (options.asks !== undefined) {
        yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests (
          runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json
        ) VALUES (${`request-${thread}`}, ${options.asks === "here" ? thread : `${thread}/child`},
          'node-1', 'command', 'pending', ${quiet},
          ${JSON.stringify({ responseCapability: { type: options.answeredByMessage ? "message" : "live" } })})`;
      }
      if (options.secret) {
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (${`secret-${thread}`}, ${thread}, ${`run-${thread}`}, 1, 'secret_request',
          'waiting', ${quiet}, '{}')`;
      }
      if (options.effect !== undefined) {
        yield* sql`INSERT INTO orchestration_v2_effect_outbox (
          effect_id, command_id, thread_id, effect_type, payload_json, status, available_at,
          created_at, updated_at
        ) VALUES (${`effect-${thread}`}, ${`command-${thread}`}, ${thread}, ${options.effect},
          '{}', 'pending', ${quiet}, ${quiet}, ${quiet})`;
      }
      yield* sql`INSERT INTO orchestration_v2_projection_provider_threads (
        provider_thread_id, thread_id, provider, status, updated_at, payload_json
      ) VALUES (${`provider-${thread}`}, ${thread}, 'claudeAgent', 'idle', ${quiet},
        ${JSON.stringify({ pendingBackgroundTasks: options.tasks ?? [] })})`;
    });
    const signIn = { kind: "command", taskId: "sign-in", awaited: true, needsUserAction: true };

    // Nothing in these goes on without a person.
    yield* insertThread("approval", { run: "running", asks: "here" });
    yield* insertThread("secret", { run: "running", secret: true });
    yield* insertThread("claude", { run: "running", asks: "here", subagent: "with-thread" });
    yield* insertThread("claude/child", {});
    yield* insertThread("codex", { run: "running", asks: "subagent", subagent: "with-thread" });
    yield* insertThread("codex/child", {});
    // The subagent ended, and its own one asks through the thread above both.
    yield* insertThread("nested", {
      asks: "here",
      subagent: "with-thread",
      subagentStatus: "completed",
    });
    yield* insertThread("nested/child", { subagent: "with-thread" });
    yield* insertThread("nested/child/child", {});
    yield* insertThread("sign-in", { tasks: [signIn, { kind: "command", taskId: "dev-server" }] });
    // A usage limit stops a queue without holding it.
    yield* insertThread("usage-limit", { run: "queued" });
    expect(yield* KeepAwake.agentWork).toEqual({ working: 0, needsInput: 6 });

    type Options = Parameters<typeof insertThread>[1];
    const working: Record<string, readonly [own: Options, child?: Options]> = {
      // Without an open request, a command can be silent for any time.
      silent: [{ run: "running" }],
      "question-answered-by-message": [{ run: "running", asks: "here", answeredByMessage: true }],
      "between-two-runs": [{ run: "queued", effect: "checkpoint.capture" }],
      "restart-retry": [{ run: "failed", effect: "provider-runtime.continue" }],
      "subagent-without-thread": [{ subagent: "without-thread" }],
      "sign-in-and-command": [
        { tasks: [signIn, { kind: "command", taskId: "tests", awaited: true }] },
      ],
      "background-command-beside-an-approval": [
        {
          run: "running",
          asks: "here",
          tasks: [{ kind: "command", taskId: "tests", awaited: true }],
        },
      ],
      "busy-beside-a-subagent-that-asks": [
        { changed: recent, run: "running", asks: "subagent", subagent: "with-thread" },
        {},
      ],
      "subagent-busy-beside-an-approval": [
        { run: "running", asks: "here", subagent: "with-thread" },
        { changed: recent },
      ],
    };
    for (const [index, [thread, [own, child]]] of Object.entries(working).entries()) {
      yield* insertThread(thread, own);
      if (child !== undefined) yield* insertThread(`${thread}/child`, child);
      expect(yield* KeepAwake.agentWork, thread).toEqual({ working: index + 1, needsInput: 6 });
    }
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

it.effect(
  "the work stream survives a large unrelated event and follows a background agent to its end",
  () =>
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

      // The run ends with an agent still going: progress is not read again, its end is.
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${runId}`;
      const agentId = NodeId.make("agent-1");
      const publishAgent = (id: string, status: "running" | "completed") =>
        store
          .appendAgentEvents({
            events: [
              {
                id: EventId.make(`event:${id}`),
                type: "subagent.updated",
                threadId,
                occurredAt: now,
                payload: {
                  id: agentId,
                  threadId,
                  runId,
                  parentNodeId: NodeId.make("node-1"),
                  origin: "provider_native",
                  createdBy: "agent",
                  driver: ProviderDriverKind.make("claudeAgent"),
                  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                  providerThreadId: null,
                  childThreadId: null,
                  nativeTaskRef: null,
                  prompt: "",
                  title: null,
                  model: null,
                  status,
                  result: null,
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
              },
            ],
          })
          .pipe(Effect.flatMap(store.publishCommitted));
      yield* sql`INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, payload_json
    ) VALUES (${threadId}, 'project-1', 'agent', 'claudeAgent', 'full-access', 'default',
      ${at}, ${at}, '{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_subagents (
      subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at, payload_json
    ) VALUES (${agentId}, ${threadId}, 'node-1', 'claudeAgent', 'provider_native', 'running', ${at}, '{}')`;
      yield* publishAgent("agent-started", "running");
      expect(yield* Queue.take(signals)).toBe(true);
      yield* publishAgent("agent-progress", "running");
      yield* sql`UPDATE orchestration_v2_projection_subagents SET status = 'completed'
      WHERE subagent_id = ${agentId}`;
      yield* publishAgent("agent-ended", "completed");
      expect(yield* Queue.take(signals)).toBe(false);
      // A read for the progress note would have queued a second false before this.
      yield* sql`UPDATE orchestration_v2_projection_subagents SET status = 'running'
      WHERE subagent_id = ${agentId}`;
      yield* publishAgent("agent-resumed", "running");
      expect(yield* Queue.take(signals)).toBe(true);
    }).pipe(
      Effect.provide(
        OrchestrationEventStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
      ),
    ),
);
