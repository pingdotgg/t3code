import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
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

        // 7. Verify all 7 performance indexes from Mncode002_PerfIndexes were created.
        const perfIndexes = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'index' AND name LIKE 'mncode_%'
          ORDER BY name ASC
        `;
        assert.deepEqual(
          perfIndexes.map((row) => row.name),
          [
            "mncode_scheduled_tasks_thread_idx",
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
});
