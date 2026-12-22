import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations, skippedV2Migrations } from "./Migrations.ts";
import { mncodeMigrationManifest, runMncodeMigrations } from "./MncodeMigrations.ts";

describe("MncodeMigrations", () => {
  it.effect(
    "isolates fork tables in mncode_migrations so upstream 122+ migrations never collide or get skipped",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        // 1. Apply all upstream migrations (1..121).
        yield* runMigrations();
        const upstreamBefore = yield* sql<{ readonly migration_id: number; readonly name: string }>`
          SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id ASC
        `;
        const maxUpstreamId = Math.max(...upstreamBefore.map((row) => row.migration_id));
        assert.isAtLeast(maxUpstreamId, 121);

        // 2. Apply mncode fork migrations into separate `mncode_migrations` ledger.
        const firstRun = yield* runMncodeMigrations();
        assert.deepEqual(
          firstRun.map(([id, name]) => [id, name]),
          mncodeMigrationManifest.map(([id, name]) => [id, name]),
        );

        // 3. Re-running is strictly idempotent.
        const secondRun = yield* runMncodeMigrations();
        assert.deepEqual(secondRun, []);

        // 4. `effect_sql_migrations` must remain completely untouched by mncode migrations.
        const upstreamAfter = yield* sql<{ readonly migration_id: number; readonly name: string }>`
          SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id ASC
        `;
        assert.deepEqual(upstreamAfter, upstreamBefore);

        // 5. Simulate a future upstream migration (122) landing after mncode migrations ran.
        const syntheticId = maxUpstreamId + 1;
        yield* sql`
          INSERT INTO effect_sql_migrations (migration_id, name, created_at)
          VALUES (${syntheticId}, 'SyntheticUpstream122', '2026-12-01T00:00:00.000Z')
        `;
        const recordedWith122 = yield* sql<{
          readonly migration_id: number;
          readonly name: string;
        }>`
          SELECT migration_id, name FROM effect_sql_migrations
        `;
        const skipped = skippedV2Migrations(
          recordedWith122.map((row) => ({ id: row.migration_id, name: row.name })),
        );
        assert.deepEqual(skipped, []);

        // 6. Verify all bot tables exist and constraints are enforced.
        const botTables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'table' AND name LIKE 'bot%'
          ORDER BY name ASC
        `;
        assert.deepEqual(
          botTables.map((row) => row.name),
          [
            "bot_autonomous_runs",
            "bot_factory_creations",
            "bot_handoffs",
            "bot_inbox_items",
            "bot_router_cursor",
            "bot_schedule_links",
            "bot_settings",
            "bot_thread_links",
            "bots",
          ],
        );

        // 7. Verify all performance indexes from Mncode003_PerfIndexes and Mncode004_BotPerfIndexes were created.
        const perfIndexes = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'index' AND name LIKE 'mncode_%'
          ORDER BY name ASC
        `;
        assert.deepEqual(
          perfIndexes.map((row) => row.name),
          [
            "mncode_bot_handoffs_created_idx",
            "mncode_bot_handoffs_working_idx",
            "mncode_bot_inbox_bot_created_idx",
            "mncode_bot_inbox_created_idx",
            "mncode_bot_inbox_latest_run_idx",
            "mncode_bot_inbox_pending_idx",
            "mncode_bot_inbox_pending_questions_idx",
            "mncode_bot_thread_links_bot_created_idx",
            "mncode_bot_thread_links_bot_idx",
            "mncode_bots_active_updated_idx",
            "mncode_mcp_audit_occurred_id_idx",
            "mncode_projection_messages_search_text_idx",
            "mncode_scheduled_tasks_thread_idx",
            "mncode_stretch_budgets_live_delegates_idx",
            "mncode_stretch_budgets_paused_idx",
            "mncode_stretch_budgets_root_created_idx",
            "mncode_webhook_bodies_accepted_idx",
            "mncode_workflow_mail_expires_idx",
            "mncode_workflow_signals_kept_idx",
            "mncode_workflow_steps_run_status_idx",
            "mncode_workflow_steps_thread_idx",
            "mncode_workflow_waits_deadline_idx",
            "mncode_workflow_waits_woke_idx",
          ],
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("shares the ledger the agent control plane already wrote into live databases", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`
        CREATE TABLE mncode_migrations (
          migration_id INTEGER PRIMARY KEY NOT NULL,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        )
      `;
      yield* sql`
        INSERT INTO mncode_migrations (migration_id, name, applied_at)
        VALUES (1, 'AgentControlPlane', '2026-11-28T00:00:00.000Z')
      `;

      const executed = yield* runMncodeMigrations();
      assert.deepEqual(
        executed.map(([id, name]) => [id, name]),
        [
          [2, "Bots"],
          [3, "PerfIndexes"],
          [4, "BotPerfIndexes"],
          [5, "StretchRunUsage"],
          [6, "StretchRunUsageRunKey"],
          [7, "InferenceRequests"],
          [8, "Training"],
          [9, "StretchDelegateLeases"],
          [10, "HotQueryIndexes"],
          [11, "ThreadContinuity"],
          [12, "ArchivedMessageSearch"],
          [13, "SubagentMessageSearch"],
          [14, "SearchTextLinkIndex"],
          [15, "WebhookSigning"],
          [16, "CommandSearch"],
        ],
      );
      const ledger = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM mncode_migrations ORDER BY migration_id ASC
      `;
      assert.deepEqual(
        ledger.map((row) => [row.migration_id, row.name]),
        [
          [1, "AgentControlPlane"],
          [2, "Bots"],
          [3, "PerfIndexes"],
          [4, "BotPerfIndexes"],
          [5, "StretchRunUsage"],
          [6, "StretchRunUsageRunKey"],
          [7, "InferenceRequests"],
          [8, "Training"],
          [9, "StretchDelegateLeases"],
          [10, "HotQueryIndexes"],
          [11, "ThreadContinuity"],
          [12, "ArchivedMessageSearch"],
          [13, "SubagentMessageSearch"],
          [14, "SearchTextLinkIndex"],
          [15, "WebhookSigning"],
          [16, "CommandSearch"],
        ],
      );
      const continuityTables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name LIKE 'thread_continuity_%'
        ORDER BY name ASC
      `;
      assert.deepEqual(
        continuityTables.map((row) => row.name),
        [
          "thread_continuity_contracts",
          "thread_continuity_decisions",
          "thread_continuity_episodes",
          "thread_continuity_workspace_leases",
        ],
      );
      const botsTable =
        yield* sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bots'`;
      assert.equal(botsTable.length, 1);

      // 8. The run receipt table is keyed by run_id after the rebuild migration.
      const runUsageColumns = yield* sql<{ readonly name: string; readonly pk: number }>`
        SELECT name, pk FROM pragma_table_info('orchestration_v2_stretch_run_usage')
      `;
      assert.deepEqual(
        runUsageColumns.filter((column) => column.pk > 0).map((column) => column.name),
        ["run_id"],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "refuses to boot when another fork branch recorded a different migration under our id",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMncodeMigrations();
        yield* sql`UPDATE mncode_migrations SET name = 'SomethingElse' WHERE migration_id = 2`;

        const exit = yield* Effect.exit(runMncodeMigrations());
        assert.isTrue(Exit.isFailure(exit));
        assert.include(
          String(Cause.squash((exit as Exit.Failure<unknown, unknown>).cause)),
          "SomethingElse",
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
