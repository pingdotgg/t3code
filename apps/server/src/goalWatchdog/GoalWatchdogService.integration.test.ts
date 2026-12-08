import { assert, describe, it } from "@effect/vitest";
import {
  GOAL_COMPLETE_SENTINEL,
  GOAL_WATCHDOG_SINGLE_IDLE_MS,
  GOAL_WATCHDOG_STALL_BACKOFF_MS,
  GOAL_WATCHDOG_SWARM_IDLE_MS,
  ThreadId,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as GoalWatchdogService from "./GoalWatchdogService.ts";

const makeShell = (
  threadId: ThreadId,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell =>
  ({
    id: threadId,
    projectId: "project:1",
    worktreePath: null,
    status: "completed",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    lastErrorClass: null,
    goal: null,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    ...overrides,
  }) as unknown as OrchestrationV2ThreadShell;

const makeTestLayer = (
  dispatched: Ref.Ref<Array<OrchestrationV2ServerCommand>>,
  shells: Ref.Ref<Map<string, OrchestrationV2ThreadShell>>,
) => {
  const sqliteLayer = Sqlite.layerMemory;
  const projectLayer = Layer.mock(ProjectService.ProjectService)({
    getById: () => Effect.succeedNone,
  });
  const projectionLayer = Layer.mock(ProjectionStore.ProjectionStoreV2)({
    getThreadShell: (threadId) =>
      Ref.get(shells).pipe(Effect.map((map) => map.get(threadId) ?? null)),
  });
  const orchestratorLayer = Layer.mock(Orchestrator.OrchestratorV2)({
    streamDomainEvents: Stream.empty,
  });
  const threadManagementLayer = Layer.mock(ThreadManagement.ThreadManagementService)({
    dispatch: (command) =>
      Ref.update(dispatched, (list) => [...list, command]).pipe(Effect.as({} as never)),
  });
  const schedulerLayer = Layer.mock(Scheduler.Scheduler)({
    register: () => Effect.void,
  });

  const serviceLayer = GoalWatchdogService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        sqliteLayer,
        projectLayer,
        projectionLayer,
        orchestratorLayer,
        threadManagementLayer,
        schedulerLayer,
      ),
    ),
  );

  return Layer.mergeAll(sqliteLayer, serviceLayer);
};

describe("GoalWatchdogService (statev2.sqlite integration)", () => {
  it.effect(
    "respects native liveness (pendingBackgroundTasks), 20s idle wake, spaced backoff, audit events, and sentinel stop",
    () =>
      Effect.gen(function* () {
        const dispatched = yield* Ref.make<Array<OrchestrationV2ServerCommand>>([]);
        const threadId = ThreadId.make("thread:int-single");
        const shells = yield* Ref.make(
          new Map<string, OrchestrationV2ThreadShell>([[threadId, makeShell(threadId)]]),
        );
        const layer = makeTestLayer(dispatched, shells);

        yield* Effect.gen(function* () {
          yield* runMigrations();
          const sql = yield* SqlClient.SqlClient;
          const service = yield* GoalWatchdogService.GoalWatchdogService;
          const baseMs = Date.parse("2026-12-08T12:00:00.000Z");

          yield* sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
            ) VALUES (
              ${threadId}, 'project:1', 'Goal Test', 'codex', 'full-access', 'default',
              NULL, '2026-12-08T11:55:00.000Z', '2026-12-08T11:59:00.000Z', NULL, NULL, '{}'
            )
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs (
              run_id, thread_id, ordinal, provider, provider_thread_id, status,
              requested_at, completed_at, payload_json
            ) VALUES (
              'run:1', ${threadId}, 1, 'codex', NULL, 'completed',
              '2026-12-08T11:58:00.000Z', '2026-12-08T11:59:40.000Z', '{"startedAt":"2026-12-08T11:58:01.000Z"}'
            )
          `;

          const enabled = yield* service.set({ threadId, enabled: true });
          assert.equal(enabled.state.enabled, true);
          assert.equal(enabled.state.status, "active");

          // 0. Native background subagent in pendingBackgroundTasks suppresses wake.
          yield* Ref.update(shells, (map) =>
            new Map(map).set(
              threadId,
              makeShell(threadId, {
                pendingBackgroundTasks: [{ taskId: "bg-1", kind: "subagent" }],
              }),
            ),
          );
          yield* service.evaluateThread(threadId, { nowMs: baseMs });
          assert.equal((yield* Ref.get(dispatched)).length, 0);

          // Clear pendingBackgroundTasks -> 20s already elapsed since 11:59:40 -> wakes!
          yield* Ref.update(shells, (map) => new Map(map).set(threadId, makeShell(threadId)));
          yield* service.evaluateThread(threadId, { nowMs: baseMs });
          assert.equal((yield* Ref.get(dispatched)).length, 1);

          // 2. New run with a tool call (progress!) resets consecutive stalls to 0.
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs (
              run_id, thread_id, ordinal, provider, provider_thread_id, status,
              requested_at, completed_at, payload_json
            ) VALUES (
              'run:2', ${threadId}, 2, 'codex', NULL, 'completed',
              '2026-12-08T12:00:10.000Z', '2026-12-08T12:00:20.000Z', '{"startedAt":"2026-12-08T12:00:11.000Z"}'
            )
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_turn_items (
              turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
              parent_item_id, ordinal, type, status, updated_at, payload_json
            ) VALUES (
              'item:tool-1', ${threadId}, 'run:2', NULL, NULL, NULL,
              NULL, 1, 'command_execution', 'completed', '2026-12-08T12:00:15.000Z', '{}'
            )
          `;
          yield* service.evaluateThread(threadId, {
            nowMs: Date.parse("2026-12-08T12:00:20.000Z") + GOAL_WATCHDOG_SINGLE_IDLE_MS,
          });
          assert.equal((yield* Ref.get(dispatched)).length, 2);
          const afterProgress = yield* service.get({ threadId });
          assert.equal(afterProgress.state?.consecutiveStalls, 0);
          assert.equal(afterProgress.state?.continuationCount, 2);

          // 3. Six consecutive identical stalls -> 5 spaced wakes, 6th backs off.
          let cursorMs = Date.parse("2026-12-08T12:01:00.000Z");
          for (let i = 1; i <= 6; i += 1) {
            const runId = `run:stall-${i}`;
            const completedIso = DateTime.formatIso(DateTime.makeUnsafe(cursorMs));
            yield* sql`
              INSERT INTO orchestration_v2_projection_runs (
                run_id, thread_id, ordinal, provider, provider_thread_id, status,
                requested_at, completed_at, payload_json
              ) VALUES (
                ${runId}, ${threadId}, ${2 + i}, 'codex', NULL, 'completed',
                ${completedIso}, ${completedIso}, '{"startedAt":"2026-12-08T12:01:00.000Z"}'
              )
            `;
            const waitMs =
              GOAL_WATCHDOG_STALL_BACKOFF_MS[
                Math.min(i - 1, GOAL_WATCHDOG_STALL_BACKOFF_MS.length - 1)
              ]!;
            yield* service.evaluateThread(threadId, { nowMs: cursorMs + waitMs });
            cursorMs += waitMs + 10_000;
          }
          assert.equal((yield* Ref.get(dispatched)).length, 7);
          const stalled = yield* service.get({ threadId });
          assert.equal(stalled.state?.status, "stalled");
          assert.equal(stalled.state?.enabled, false);
          assert.equal(stalled.state?.consecutiveStalls, 6);

          // Audit events table recorded enabled, wakes, and backoff.
          const events = yield* service.listEvents(threadId, 20);
          assert.isTrue(events.some((e) => e.kind === "enabled"));
          assert.isTrue(events.some((e) => e.kind === "wake"));
          assert.isTrue(events.some((e) => e.kind === "backoff"));

          // 4. Re-enable and emit GOAL_COMPLETE sentinel -> stops automatically.
          yield* service.set({ threadId, enabled: true });
          yield* sql`
            INSERT INTO orchestration_v2_projection_messages (
              message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
            ) VALUES (
              'msg:complete', ${threadId}, 'run:stall-6', NULL, 'assistant', 0,
              '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z',
              ${JSON.stringify({ text: `Everything verified.\n${GOAL_COMPLETE_SENTINEL}` })}
            )
          `;
          yield* service.evaluateThread(threadId, { nowMs: cursorMs + 60_000 });
          const completed = yield* service.get({ threadId });
          assert.equal(completed.state?.status, "completed");
          assert.equal(completed.state?.enabled, false);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "runs 60s swarm idle check and wakes parent once with exact unpicked-up child cause",
    () =>
      Effect.gen(function* () {
        const dispatched = yield* Ref.make<Array<OrchestrationV2ServerCommand>>([]);
        const parentId = ThreadId.make("thread:swarm-parent");
        const childId = ThreadId.make("thread:swarm-child-1");
        const shells = yield* Ref.make(
          new Map<string, OrchestrationV2ThreadShell>([
            [parentId, makeShell(parentId)],
            [childId, makeShell(childId, { status: "failed" })],
          ]),
        );
        const layer = makeTestLayer(dispatched, shells);

        yield* Effect.gen(function* () {
          yield* runMigrations();
          const sql = yield* SqlClient.SqlClient;
          const service = yield* GoalWatchdogService.GoalWatchdogService;
          const baseMs = Date.parse("2026-12-08T13:00:00.000Z");

          yield* sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
            ) VALUES (
              ${parentId}, 'project:1', 'Swarm Parent', 'claudeAgent', 'full-access', 'default',
              NULL, '2026-12-08T12:50:00.000Z', '2026-12-08T12:55:00.000Z', NULL, NULL, '{}'
            )
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs (
              run_id, thread_id, ordinal, provider, provider_thread_id, status,
              requested_at, completed_at, payload_json
            ) VALUES (
              'run:p1', ${parentId}, 1, 'claudeAgent', NULL, 'completed',
              '2026-12-08T12:55:00.000Z', '2026-12-08T12:56:00.000Z', '{"startedAt":"2026-12-08T12:55:01.000Z"}'
            )
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_subagents (
              subagent_id, thread_id, run_id, parent_node_id, provider, provider_thread_id,
              child_thread_id, origin, status, started_at, completed_at, updated_at, payload_json,
              completion_delivery_state
            ) VALUES (
              'sub:c1', ${parentId}, 'run:p1', 'node:1', 'codex', NULL,
              ${childId}, 'app_owned', 'failed', '2026-12-08T12:55:10.000Z', '2026-12-08T12:59:30.000Z',
              '2026-12-08T12:59:30.000Z', '{"title":"Auth Refactor"}', 'pending'
            )
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs (
              run_id, thread_id, ordinal, provider, provider_thread_id, status,
              requested_at, completed_at, payload_json
            ) VALUES (
              'run:c1', ${childId}, 1, 'codex', NULL, 'failed',
              '2026-12-08T12:55:10.000Z', '2026-12-08T12:59:30.000Z', '{}'
            )
          `;

          yield* service.set({ threadId: parentId, enabled: true });

          // At 13:00:00 (only 30s after child finished): should NOT wake yet.
          yield* service.sweep({ nowMs: baseMs });
          assert.equal((yield* Ref.get(dispatched)).length, 0);

          // At 13:00:30 (>= 60s idle since 12:59:30): wakes parent once with exact child ID & status.
          yield* service.sweep({
            nowMs: Date.parse("2026-12-08T12:59:30.000Z") + GOAL_WATCHDOG_SWARM_IDLE_MS,
          });
          const sent = yield* Ref.get(dispatched);
          assert.equal(sent.length, 1);
          const cmd = sent[0];
          assert.equal(cmd?.type, "message.dispatch");
          if (cmd?.type === "message.dispatch") {
            assert.include(cmd.text, childId);
            assert.include(cmd.text, "failed");
            assert.include(cmd.text, "Auth Refactor");
          }
        }).pipe(Effect.provide(layer));
      }),
  );
});
