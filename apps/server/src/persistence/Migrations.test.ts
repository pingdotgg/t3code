import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Ref from "effect/Ref";
import * as Logger from "effect/Logger";
import * as Console from "effect/Console";
import * as NodeUtil from "node:util";
import type { DatabaseMigrationProgress as Progress } from "@t3tools/contracts/server";
import {
  databaseMigrationProgress,
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";

import { BUILD_MIGRATION_HEAD, migrationManifest, runMigrations } from "./Migrations.ts";

const v2Migrations = migrationManifest.filter(([id]) => id >= 55);
const newerMigrationId = BUILD_MIGRATION_HEAD + 1;

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const v2TableCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'orchestration_v2_%'
  `;
  return rows.length;
});

describe("runMigrations", () => {
  it.effect("recovers sidebar history from retained run and session events", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 181 });
      const requested = "2026-12-01T10:00:00.000Z";
      const completed = "2026-12-01T10:10:00.000Z";
      const attached = "2026-12-01T10:20:00.000Z";
      const rollback = "2026-12-01T10:30:00.000Z";
      const corrected = "2026-12-01T10:25:00.000Z";
      const cleared = "2026-12-01T10:40:00.000Z";
      const switchedBack = "2026-12-01T10:45:00.000Z";
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
        VALUES
          ('kept', 'thread', 1, 'codex', 'rolled_back', ${requested}, ${rollback}, '{}'),
          ('pruned', 'thread', 2, 'codex', 'rolled_back', ${requested}, ${rollback}, '{}'),
          ('released', 'thread', 3, 'codex', 'queued', ${requested}, NULL, '{"queueHeld":false}'),
          ('unheld', 'thread', 4, 'codex', 'queued', ${requested}, NULL, '{"queueHeld":false}'),
          ('dispatched', 'thread', 5, 'codex', 'starting', ${requested}, NULL, '{"queueHeld":true}'),
          ('still-held', 'thread', 6, 'codex', 'queued', ${requested}, NULL, '{"queueHeld":true}'),
          ('no-events', 'thread', 7, 'codex', 'queued', ${requested}, NULL, '{"queueHeld":false}'),
          ('pruned-held', 'thread', 8, 'codex', 'queued', ${requested}, NULL, '{"queueHeld":true}'),
          ('later', 'retry', 2, 'codex', 'completed', ${requested}, ${completed}, '{}'),
          ('retried', 'retry', 5, 'codex', 'starting', ${requested}, NULL, '{}'),
          ('setup', 'workspace', 1, 'codex', 'preparing', ${requested}, NULL, '{"workspacePreparation":{"type":"worktree"}}')
      `;
      for (const [version, status, completedAt] of [
        [1, "completed", "2026-12-01T10:12:00.000Z"],
        [2, "interrupted", completed],
        [3, "rolled_back", rollback],
      ] as const) {
        yield* sql`
          INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version,
            event_type, occurred_at, actor_kind, payload_json, metadata_json, application_event_version)
          VALUES (${`event-${version}`}, 'thread', 'thread', ${version}, 'run.updated', ${completedAt},
            'provider', ${JSON.stringify({ id: "kept", status, completedAt })}, '{}', 2)
        `;
      }
      yield* sql`
        INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version,
          event_type, occurred_at, actor_kind, payload_json, metadata_json, application_event_version)
        VALUES ('created', 'thread', 'thread', 0, 'thread.created', ${requested}, 'user',
          '{"providerInstanceId":"codex"}', '{}', 2),
          ('session-error', 'thread', 'thread', 11, 'provider-session.attached', ${completed}, 'provider',
          ${JSON.stringify({ id: "session", providerInstanceId: "codex", updatedAt: requested, lastError: "Session stopped" })}, '{}', 2),
          ('replacement', 'thread', 'thread', 12, 'provider-session.attached', ${attached}, 'provider',
          '{"id":"replacement","providerInstanceId":"codex","lastError":null}', '{}', 2),
          ('detach', 'thread', 'thread', 13, 'provider-session.detached', ${rollback}, 'provider',
          '{"providerSessionId":"replacement"}', '{}', 2),
          ('teardown', 'thread', 'thread', 14, 'provider-session.updated', ${rollback}, 'provider',
          '{"id":"replacement","providerInstanceId":"codex","lastError":null}', '{}', 2),
          ('clear', 'thread', 'peer', 1, 'provider-session.updated', ${corrected}, 'provider',
          ${JSON.stringify({ id: "session", providerInstanceId: "codex", updatedAt: requested, lastError: null })}, '{}', 2),
          ('selected', 'thread', 'thread', 15, 'thread.metadata-updated', ${rollback}, 'user',
          '{"providerInstanceId":"codex"}', '{}', 2),
          ('switch', 'thread', 'thread', 16, 'thread.provider-switched', ${cleared}, 'user',
          '{"providerInstanceId":"other"}', '{}', 2),
          ('held', 'thread', 'thread', 7, 'run.created', ${requested}, 'provider',
          '{"id":"dispatched","ordinal":2,"status":"queued","queueHeld":true}', '{}', 2),
          ('dispatch', 'thread', 'thread', 8, 'run.updated', ${completed}, 'provider',
          '{"id":"dispatched","ordinal":5,"status":"starting","queueHeld":true}', '{}', 2),
          ('prompt', 'thread', 'thread', 17, 'turn-item.updated', ${completed}, 'user',
          ${JSON.stringify({ id: "prompt", runId: "dispatched", type: "user_message", startedAt: completed })}, '{}', 2),
          ('recover', 'thread', 'thread', 18, 'turn-item.updated', ${rollback}, 'system',
          '{"id":"prompt","runId":"dispatched","type":"user_message","startedAt":null}', '{}', 2),
          ('requeued', 'thread', 'thread', 19, 'run.updated', ${rollback}, 'system',
          '{"id":"dispatched","ordinal":5,"status":"queued","queueHeld":true}', '{}', 2),
          ('resumed', 'thread', 'thread', 20, 'run.updated', ${cleared}, 'user',
          '{"id":"dispatched","ordinal":5,"status":"starting","queueHeld":false}', '{}', 2),
          ('redispatch', 'thread', 'thread', 21, 'turn-item.updated', ${cleared}, 'user',
          ${JSON.stringify({ id: "prompt", runId: "dispatched", type: "user_message", startedAt: cleared })}, '{}', 2),
          ('compact-failed', 'thread', 'thread', 22, 'turn-item.updated', ${corrected}, 'provider',
          '{"id":"compact","runId":"kept","type":"compaction","status":"failed"}', '{}', 2),
          ('compact-repeat', 'thread', 'thread', 23, 'turn-item.updated', ${cleared}, 'provider',
          '{"id":"compact","runId":"kept","type":"compaction","status":"failed"}', '{}', 2),
          ('limit-failed', 'thread', 'thread', 24, 'turn-item.updated', ${cleared}, 'provider',
          '{"id":"limit","runId":"kept","type":"error","status":"failed","failure":{"class":"usage_limit"}}', '{}', 2),
          ('compact-after-gap', 'thread', 'retry', 6, 'turn-item.updated', ${cleared}, 'provider',
          '{"id":"pruned-compact","runId":"later","type":"compaction","status":"failed"}', '{}', 2),
          ('checkpoint', 'thread', 'retry', 8, 'run.updated', ${attached}, 'provider',
          ${JSON.stringify({ id: "later", status: "completed", completedAt: completed })}, '{}', 2),
          ('setup-failed', 'thread', 'workspace', 1, 'run.updated', ${attached}, 'provider',
          ${JSON.stringify({ id: "setup", status: "failed", completedAt: completed })}, '{}', 2),
          ('setup-retry', 'thread', 'workspace', 2, 'run.updated', ${rollback}, 'provider',
          '{"id":"setup","status":"preparing"}', '{}', 2),
          ('hold', 'thread', 'thread', 4, 'run.created', ${requested}, 'provider',
          '{"id":"released","status":"queued","queueHeld":true}', '{}', 2),
          ('release', 'thread', 'thread', 5, 'run.updated', ${completed}, 'provider',
          '{"id":"released","status":"queued","queueHeld":false}', '{}', 2),
          ('resume', 'thread', 'thread', 6, 'run.updated', ${completed}, 'provider',
          '{"id":"unheld","status":"queued","queueHeld":false}', '{}', 2),
          ('duplicate', 'thread', 'thread', 9, 'run.updated', ${rollback}, 'provider',
          '{"id":"released","status":"queued","queueHeld":false}', '{}', 2),
          ('reordered', 'thread', 'thread', 10, 'run.updated', ${completed}, 'provider',
          '{"id":"still-held","status":"queued","queueHeld":true}', '{}', 2),
          ('initial', 'thread', 'retry', 1, 'run.created', ${requested}, 'provider',
          '{"id":"retried","ordinal":1,"status":"starting"}', '{}', 2),
          ('requeue', 'thread', 'retry', 2, 'run.updated', ${requested}, 'provider',
          '{"id":"retried","ordinal":1,"status":"queued"}', '{}', 2),
          ('first-move', 'thread', 'retry', 3, 'run.updated', ${completed}, 'provider',
          '{"id":"retried","ordinal":3,"status":"starting"}', '{}', 2),
          ('retry', 'thread', 'retry', 4, 'run.updated', ${completed}, 'provider',
          '{"id":"retried","ordinal":3,"status":"queued"}', '{}', 2),
          ('second-move', 'thread', 'retry', 5, 'run.updated', ${rollback}, 'provider',
          '{"id":"retried","ordinal":5,"status":"starting"}', '{}', 2)
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES ('limit', 'thread', 'kept', 1, 'error', 'failed', ${cleared}, '{"failure":{"class":"usage_limit"}}'),
          ('compact', 'thread', 'kept', 2, 'compaction', 'failed', ${cleared}, '{}'),
          ('pruned-compact', 'retry', 'later', 1, 'compaction', 'failed', ${cleared}, '{}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_sessions
          (provider_session_id, provider, provider_instance_id, status, updated_at, payload_json)
        VALUES ('session', 'codex', 'codex', 'error', ${requested}, '{"lastError":"Latest error"}'),
          ('replacement', 'codex', 'codex', 'error', ${attached}, '{"lastError":"Session stopped"}'),
          ('stable', 'codex', 'codex', 'idle', ${cleared}, '{"lastError":null}')
      `;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_session_bindings VALUES
        ('session','thread'), ('session','peer'), ('replacement','peer'), ('replacement','multi'), ('stable','multi')`;
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider,
          provider_instance_id, runtime_mode, interaction_mode, created_at, updated_at, deleted_at, payload_json)
        VALUES ('thread', 'project', 'Thread', 'codex', 'codex', 'full-access', 'default', ${requested}, ${switchedBack}, NULL, '{}'),
          ('peer', 'project', 'Deleted', 'codex', 'codex', 'full-access', 'default', ${requested}, ${cleared}, ${cleared}, '{}'),
          ('multi', 'project', 'Two sessions', 'codex', 'codex', 'full-access', 'default', ${requested}, ${cleared}, NULL, '{}')
      `;
      yield* runMigrations();
      assert.deepStrictEqual(
        yield* sql`SELECT turn_item_id, event_id FROM orchestration_v2_projection_turn_items
          LEFT JOIN orchestration_events ON sequence = failed_sequence ORDER BY turn_item_id`,
        [
          { turn_item_id: "compact", event_id: "compact-failed" },
          { turn_item_id: "limit", event_id: "limit-failed" },
          { turn_item_id: "pruned-compact", event_id: null },
        ],
      );
      const [session] =
        yield* sql`SELECT last_error_hash FROM orchestration_v2_projection_provider_sessions WHERE provider_session_id = 'replacement'`;
      assert.equal(
        session?.last_error_hash,
        "ca2fc686e1e0feccf5ad2e3d0f3305c749b2fbbfcb63704ff54cdff3191e1432",
      );
      assert.isEmpty(
        yield* sql`SELECT 1 FROM orchestration_v2_projection_session_errors WHERE thread_id IN ('peer', 'multi')`,
      );
      // The thread has a complete stream, but the shared peer is missing version 0.
      const [origin] = yield* sql`
        SELECT json_extract(session_history_since_json, '$[0]') AS since,
          json_extract(session_history_since_json, '$[1]') = (SELECT MAX(sequence) + 1 FROM orchestration_events) AS at_upgrade
        FROM orchestration_v2_projection_threads WHERE thread_id = 'thread'`;
      assert.isString(origin?.since);
      assert.equal(origin?.at_upgrade, 1);
      assert.deepStrictEqual(
        yield* sql`
          SELECT json_extract(selection.value, '$[0]') AS at, json_extract(selection.value, '$[1]') AS provider,
            CASE WHEN json_extract(selection.value, '$[2]') = (SELECT MAX(sequence) + 1 FROM orchestration_events)
              THEN 'upgrade' ELSE event.event_id END AS source
          FROM orchestration_v2_projection_threads, json_each(provider_selections_json) selection
          LEFT JOIN orchestration_events event ON event.sequence = json_extract(selection.value, '$[2]')
          WHERE thread_id = 'thread' ORDER BY selection.key
        `,
        [
          { at: requested, provider: "codex", source: "created" },
          { at: cleared, provider: "other", source: "switch" },
          { at: origin?.since, provider: "codex", source: "upgrade" },
        ],
      );
      assert.deepStrictEqual(
        yield* sql`
        SELECT CASE WHEN history.event_sequence = (SELECT MAX(sequence) + 1 FROM orchestration_events)
          THEN 'upgrade' ELSE event.event_id END AS source, error_hash IS NOT NULL AS has_error
        FROM orchestration_v2_projection_session_errors history
        LEFT JOIN orchestration_events event ON event.sequence = history.event_sequence AND event.occurred_at = history.changed_at
        WHERE history.thread_id = 'thread' ORDER BY history_id
      `,
        [
          { source: "session-error", has_error: 1 },
          { source: "replacement", has_error: 0 },
          { source: "detach", has_error: 1 },
          { source: "clear", has_error: 0 },
          { source: "upgrade", has_error: 1 },
        ],
      );
      const [released, unheld, dispatched, stillHeld, noEvents, prunedHeld] = yield* sql`
        SELECT queue_hold_unknown_until, queue_holds_json,
          json_set(prior_dispatches_json,
            '$[0][2]', (SELECT event_id FROM orchestration_events WHERE sequence = json_extract(prior_dispatches_json, '$[0][2]')),
            '$[0][3]', (SELECT event_id FROM orchestration_events WHERE sequence = json_extract(prior_dispatches_json, '$[0][3]'))
          ) AS dispatches,
          (SELECT event_id FROM orchestration_events WHERE sequence = dispatched_sequence) AS dispatched_by,
          observed_sequence = (SELECT MAX(sequence) + 1 FROM orchestration_events) AS observed_at_upgrade,
          (SELECT event_id FROM orchestration_events WHERE sequence = created_sequence) AS created_by,
          (SELECT event_id FROM orchestration_events WHERE sequence = observed_sequence) AS observed_by
        FROM orchestration_v2_projection_runs
        WHERE thread_id = 'thread' AND status IN ('queued', 'starting') ORDER BY ordinal
      `;
      assert.isNull(unheld?.queue_holds_json);
      assert.equal(unheld?.queue_hold_unknown_until, completed);
      assert.equal(stillHeld?.queue_hold_unknown_until, completed);
      for (const run of [noEvents, prunedHeld]) {
        assert.equal(run?.observed_at_upgrade, 1);
        assert.equal(run?.queue_hold_unknown_until, origin?.since);
        assert.isNull(run?.created_by);
      }
      assert.isNull(released?.queue_hold_unknown_until);
      assert.equal(dispatched?.created_by, "held");
      assert.isNull(unheld?.created_by);
      assert.equal(unheld?.observed_by, "resume");
      assert.deepStrictEqual(
        yield* sql`
          SELECT json_extract(hold.value, '$[0]') AS at, json_extract(hold.value, '$[1]') AS held, event.event_id AS source
          FROM orchestration_v2_projection_runs run, json_each(run.queue_holds_json) hold
          LEFT JOIN orchestration_events event ON event.sequence = json_extract(hold.value, '$[2]')
          WHERE run.run_id IN ('dispatched', 'released') ORDER BY run.run_id, hold.key
        `,
        [
          { at: requested, held: 1, source: "held" },
          { at: completed, held: 0, source: "dispatch" },
          { at: rollback, held: 1, source: "requeued" },
          { at: cleared, held: 0, source: "resumed" },
          { at: requested, held: 1, source: "hold" },
          { at: completed, held: 0, source: "release" },
        ],
      );
      assert.equal(
        dispatched?.dispatches,
        JSON.stringify([[completed, rollback, "recover", "prompt"]]),
      );
      assert.equal(dispatched?.dispatched_by, "resumed");
      const [retried] = yield* sql`
        SELECT queue_holds_json FROM orchestration_v2_projection_runs WHERE run_id = 'retried'
      `;
      assert.isNull(retried?.queue_holds_json);
      assert.deepStrictEqual(
        yield* sql`
          SELECT json_extract(move.value, '$[0]') AS at, json_extract(move.value, '$[1]') AS ordinal,
            event.event_id AS source
          FROM orchestration_v2_projection_runs run, json_each(run.queue_moves_json) move
          LEFT JOIN orchestration_events event ON event.sequence = json_extract(move.value, '$[2]')
          WHERE run.run_id IN ('dispatched', 'retried') ORDER BY run.run_id, move.key
        `,
        [
          { at: completed, ordinal: 2, source: "dispatch" },
          { at: completed, ordinal: 1, source: "first-move" },
          { at: rollback, ordinal: 3, source: "second-move" },
        ],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT completed_sequence, event_id FROM orchestration_v2_projection_runs
          LEFT JOIN orchestration_events ON sequence = completion_observed_sequence WHERE run_id = 'later'`,
        [{ completed_sequence: null, event_id: "checkpoint" }],
      );
      const rows = yield* sql`
        SELECT run_id, completed_at, (SELECT NULLIF(json_group_array(json_set(entry.value,
            '$[3]', event.event_id, '$[4]', previous.event_id, '$[5]', observed.event_id) ORDER BY entry.key), '[]')
          FROM json_each(prior_completions_json) entry
          LEFT JOIN orchestration_events event ON event.sequence = json_extract(entry.value, '$[3]')
          LEFT JOIN orchestration_events previous ON previous.sequence = json_extract(entry.value, '$[4]')
          LEFT JOIN orchestration_events observed ON observed.sequence = json_extract(entry.value, '$[5]')
        ) AS history,
          (SELECT event_id FROM orchestration_events WHERE sequence = completed_sequence) AS completed_by
        FROM orchestration_v2_projection_runs
        WHERE status IN ('rolled_back', 'preparing') ORDER BY run_id
      `;
      assert.deepStrictEqual(rows, [
        {
          run_id: "kept",
          completed_by: "event-3",
          completed_at: rollback,
          history: JSON.stringify([
            [completed, "completed", "2026-12-01T10:12:00.000Z", "event-2", "event-1", "event-1"],
            [rollback, "interrupted", completed, "event-3", "event-2", "event-2"],
          ]),
        },
        { run_id: "pruned", completed_at: rollback, history: null, completed_by: null },
        {
          run_id: "setup",
          completed_by: null,
          completed_at: null,
          history: JSON.stringify([
            [rollback, "failed", completed, "setup-retry", null, "setup-failed"],
          ]),
        },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses to start when another migration took a V2 id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (55, 'FutureMainMigration')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 54 }), []);
      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "55_OrchestrationV2 (recorded: FutureMainMigration)");
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a database at exactly 54, then rechecks it without a write lock", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      const current = yield* Ref.make<Progress | null>(null);
      const steps: Array<Progress | null> = [];
      const loggedSteps: Array<Progress | null> = [];
      let output = "";
      const pretty = Logger.consolePretty({ mode: "tty", colors: false });
      const logger = Logger.make((options) => {
        pretty.log(options);
        if (String(options.message).startsWith(DATABASE_MIGRATION_PROGRESS_MESSAGE)) {
          steps.push(Ref.getUnsafe(current));
          loggedSteps.push(databaseMigrationProgress(output.slice(-4_000)));
        }
      });
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args) => {
              output += `${NodeUtil.format(...args)}\n`;
            },
          }),
        ),
        v2Migrations,
      );
      assert.deepStrictEqual(
        steps.map((step) => step && { current: step.current, total: step.total }),
        v2Migrations.map((_, index) => ({ current: index + 1, total: v2Migrations.length })),
      );
      assert.isTrue(steps.some((step) => step?.long));
      assert.deepStrictEqual(loggedSteps, steps);
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
        [],
      );
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.isAbove(yield* v2TableCount, 0);

      // query_only rejects BEGIN IMMEDIATE, which CLI startup would otherwise take on the live database.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the migrations that finished before a later one failed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 81 });
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_item_counts (thread_id TEXT)`;

      const current = yield* Ref.make<Progress | null>(null);
      const exit = yield* Effect.exit(
        runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
      );

      assert.isTrue(Exit.isFailure(exit));
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* history,
        migrationManifest.filter(([id]) => id <= 84),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects unknown migrations but permits a lower partial target", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 55 }), []);
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'NewerV2Migration')
      `;

      const failure = yield* Effect.flip(runMigrations());
      assert.equal(failure._tag, "MigrationError");
      assert.include(failure.message, `${newerMigrationId}_NewerV2Migration`);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks one webhook task's claimed deliveries in delivery order", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT delivery_id, task_json, request_json, state FROM scheduled_task_webhook_pending
        WHERE task_id = 'task' AND state IN ('dispatching', 'running', 'completed', 'failed')
        ORDER BY due_at, rowid LIMIT 1
      `;
      const details = rows.map((row) => row.detail);
      assert.isTrue(
        details.some(
          (detail) =>
            detail.includes("idx_webhook_pending_task_due") && detail.includes("task_id=?"),
        ),
        details.join("\n"),
      );
      assert.isFalse(
        details.some((detail) => detail.includes("TEMP B-TREE")),
        details.join("\n"),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks the provider thread that owns a native id, past malformed payloads", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 163 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver, provider_instance_id)
        VALUES
          ('owned', 'thread-a', 'codex', 'idle', '2026-01-01', '{"nativeThreadRef":{"nativeId":"n1"}}', 'codex', 'codex'),
          ('broken', 'thread-b', 'codex', 'idle', '2026-01-01', 'not json', 'codex', 'codex')
      `;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT 1 FROM orchestration_v2_projection_provider_threads
        WHERE driver = 'codex'
          AND provider_instance_id = 'codex'
          AND thread_id IS NOT 'thread-c'
          AND (
            CASE
              WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
            END
          ) = 'n1'
        LIMIT 1
      `;
      const details = rows.map((row) => row.detail).join("\n");
      assert.include(details, "orchestration_v2_projection_provider_threads_native_id_idx");
      assert.include(details, "<expr>=?");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("strips image bytes stored before #49136 from tool rows with a viewedImagePath", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 131 });
      const data = "iVBORw0KGgo".padEnd(4096, "A");
      const payload = {
        id: "item-read",
        threadId: "thread-1",
        type: "dynamic_tool",
        status: "completed",
        toolName: "Read",
        viewedImagePath: "/repo/shot.png",
        input: { file_path: "/repo/shot.png" },
        output: {
          content: [{ type: "image", source: { type: "base64", data, media_type: "image/png" } }],
          structuredContent: { type: "image", file: { type: "image/png", sizeBytes: 3072 } },
        },
      };
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
        )
        VALUES (
          'item-read', 'thread-1', 1, 'dynamic_tool', 'completed',
          '2026-12-01T00:00:00.000Z', ${JSON.stringify(payload)}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json,
          application_event_version
        )
        VALUES (
          'event-read', 'thread', 'thread-1', 0, 'turn-item.updated', '2026-12-01T00:00:00.000Z',
          NULL, NULL, NULL, 'provider', ${JSON.stringify(payload)}, '{}', 2
        )
      `;

      yield* runMigrations();

      const [row] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = 'item-read'
      `;
      const source = JSON.parse(row!.payload_json).output.content[0].source;
      assert.isUndefined(source.data);
      assert.strictEqual(source.sizeBytes, 3072);
      const [event] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE event_id = 'event-read'
      `;
      assert.deepStrictEqual(JSON.parse(event!.payload_json), JSON.parse(row!.payload_json));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

// The npm launcher reads the highest migration id from these file names.
it.effect("registers every migration file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, "Migrations");
    const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
      const match = /^(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      files.toSorted(([a], [b]) => a - b),
      migrationManifest,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
