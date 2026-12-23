import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { checkMigrationHistory, migrationManifest, runMigrations } from "./Migrations.ts";
import ProjectInstructions from "./Migrations/179_ProjectInstructions.ts";
import ProjectMemories from "./Migrations/180_ProjectMemories.ts";
import ProjectLibrary from "./Migrations/181_ProjectLibrary.ts";
import CoordinatorRollover from "./Migrations/182_CoordinatorRollover.ts";
import ProjectContextDeliveries from "./Migrations/183_ProjectContextDeliveries.ts";
import WorktreeRepositories from "./Migrations/184_WorktreeRepositories.ts";
import ProjectionThreadsWatchdogIndex from "./Migrations/185_ProjectionThreadsWatchdogIndex.ts";
import ProgressiveContextInjection from "./Migrations/186_ProgressiveContextInjection.ts";
import ProjectMemoryLifecycleAndHygiene from "./Migrations/187_ProjectMemoryLifecycleAndHygiene.ts";

const readHistory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const seedLegacyModRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO project_instructions (project_id, instructions, updated_at)
    VALUES ('proj-1', 'Always write tests first', '2026-12-16T08:00:00.000Z')
  `;
  yield* sql`
    INSERT INTO project_memories
      (id, project_id, category, title, content, status, revision, source_json, updated_by_json, created_at, updated_at)
    VALUES
      ('mem-1', 'proj-1', 'decision', 'Keep migrations lossless', 'Never drop Mod tables on upgrade', 'active', 2, '{"kind":"coordinator"}', '{"kind":"coordinator"}', '2026-12-16T08:00:00.000Z', '2026-12-16T09:00:00.000Z')
  `;
  yield* sql`
    INSERT INTO project_library_items
      (id, project_id, kind, origin, title, summary, file_path, url, environment_id, thread_id, archived_at, created_at, updated_at)
    VALUES
      ('lib-1', 'proj-1', 'doc', 'user', 'Architecture Note', 'Summary text', '/repo/docs/arch.md', NULL, NULL, NULL, NULL, '2026-12-16T08:00:00.000Z', '2026-12-16T08:00:00.000Z')
  `;
  yield* sql`
    INSERT INTO coordinator_rolling_summaries
      (thread_id, project_id, summary_text, open_items_json, key_decisions_json, user_preferences_json, last_summarized_run_ordinal, pending_manual_rollover, source, summary_model_json, updated_at)
    VALUES
      ('coord-thread-1', 'proj-1', 'Rolling summary text', '["item-a"]', '["dec-a"]', '["pref-a"]', 5, 0, 'deterministic', NULL, '2026-12-16T08:30:00.000Z')
  `;
  yield* sql`
    INSERT INTO coordinator_rollover_seeds
      (message_id, thread_id, seed_text, reason, before_token_count, after_token_count, created_at)
    VALUES
      ('msg-seed-1', 'coord-thread-1', 'Seed prompt body', 'manual', 120000, 14000, '2026-12-16T08:35:00.000Z')
  `;
  yield* sql`
    INSERT INTO project_context_deliveries
      (delivery_key, project_id, delivered_through_iso, instructions_fingerprint, memories_fingerprint, updated_at)
    VALUES
      ('coord-thread-1:proj-1', 'proj-1', '2026-12-16T08:40:00.000Z', 'fp-inst-1', 'fp-mem-1', '2026-12-16T08:40:00.000Z')
  `;
  yield* sql`
    INSERT INTO worktree_repositories
      (worktree_path, real_worktree_path, project_id, project_root, repository_path, created_at)
    VALUES
      ('/tmp/wt-1', '/tmp/wt-1', 'proj-1', '/repo', '/repo/sub', '2026-12-16T08:45:00.000Z')
  `;
});

const seedLegacyModDatabase = Effect.gen(function* () {
  yield* runMigrations({ toMigrationInclusive: 135 });
  yield* Migrator.make({})({
    loader: Migrator.fromRecord({
      "136_ProjectInstructions": ProjectInstructions,
      "137_ProjectMemories": ProjectMemories,
      "138_ProjectLibrary": ProjectLibrary,
      "139_CoordinatorRollover": CoordinatorRollover,
      "140_ProjectContextDeliveries": ProjectContextDeliveries,
      "141_WorktreeRepositories": WorktreeRepositories,
    }),
  });
  yield* seedLegacyModRows;
});

const seedLegacyModV0118Database = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations({ toMigrationInclusive: 164 });
  yield* Migrator.make({})({
    loader: Migrator.fromRecord({
      "165_ProjectInstructions": ProjectInstructions,
      "166_ProjectMemories": ProjectMemories,
      "167_ProjectLibrary": ProjectLibrary,
      "168_CoordinatorRollover": CoordinatorRollover,
      "169_ProjectContextDeliveries": ProjectContextDeliveries,
      "170_WorktreeRepositories": WorktreeRepositories,
      "171_ProjectionThreadsWatchdogIndex": ProjectionThreadsWatchdogIndex,
      "172_ProgressiveContextInjection": ProgressiveContextInjection,
      "173_ProjectMemoryLifecycleAndHygiene": ProjectMemoryLifecycleAndHygiene,
    }),
  });
  yield* seedLegacyModRows;
  yield* sql`
    UPDATE project_memories
    SET pinned = 1, last_used_at = '2026-12-21T10:00:00.000Z', hit_count = 7
    WHERE id = 'mem-1'
  `;
  yield* sql`
    INSERT INTO project_memories
      (id, project_id, category, title, content, status, pinned, revision, source_json, updated_by_json, archived_at, last_used_at, hit_count, created_at, updated_at)
    VALUES
      ('mem-arch', 'proj-1', 'convention', 'Archived rule', 'Old rule body', 'archived', 0, 1, '{"kind":"coordinator"}', '{"kind":"coordinator"}', '2026-12-20T12:00:00.000Z', '2026-12-19T12:00:00.000Z', 3, '2026-12-18T08:00:00.000Z', '2026-12-20T12:00:00.000Z')
  `;
  yield* sql`
    UPDATE project_context_deliveries
    SET delivered_items_json = '{"mem-1":2}', anchor_state_json = '{"turns":3}'
    WHERE delivery_key = 'coord-thread-1:proj-1'
  `;
  yield* sql`
    INSERT INTO project_memory_audit_state (project_id, last_audit_at)
    VALUES ('proj-1', '2026-12-21T11:00:00.000Z')
  `;
});

describe("legacy Mod migration reconciliation (136..141 & 165..173 -> 179..187)", () => {
  it.effect("migrates a blank database from scratch through upstream 178 and Mod 187", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const executed = yield* runMigrations();
      assert.deepStrictEqual(executed, migrationManifest);
      assert.deepStrictEqual(yield* readHistory, migrationManifest);
      assert.deepStrictEqual(yield* runMigrations(), []);

      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table'
      `;
      const tableNames = new Set(tables.map((row) => row.name));
      for (const expectedTable of [
        "home_widgets",
        "orchestration_v2_projection_turn_item_ordinal_buckets",
        "orchestration_v2_message_cjk_search",
        "provider_auto_update_releases",
        "project_instructions",
        "project_memories",
        "project_memory_audit_state",
        "project_library_items",
        "coordinator_rolling_summaries",
        "coordinator_rollover_seeds",
        "project_context_deliveries",
        "worktree_repositories",
      ]) {
        assert.isTrue(tableNames.has(expectedTable), `missing table ${expectedTable}`);
      }
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "upgrades a legacy Mod v0.1.16 database (136..141) losslessly while applying upstream 136..178",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedLegacyModDatabase;

        const beforeInstructions = yield* sql`SELECT * FROM project_instructions`;
        const beforeMemories = yield* sql`SELECT * FROM project_memories`;
        const beforeLibrary = yield* sql`SELECT * FROM project_library_items`;
        const beforeSummaries = yield* sql`SELECT * FROM coordinator_rolling_summaries`;
        const beforeSeeds = yield* sql`SELECT * FROM coordinator_rollover_seeds`;
        const beforeDeliveries = yield* sql`SELECT * FROM project_context_deliveries`;
        const beforeWorktrees = yield* sql`SELECT * FROM worktree_repositories`;

        const preHistory = (yield* readHistory).map(([id, name]) => ({ id, name }));
        const checkResult = checkMigrationHistory(preHistory);
        assert.isUndefined(checkResult.reason);
        assert.strictEqual(checkResult.latest, 135);
        assert.strictEqual(checkResult.legacyMod, true);

        const executed = yield* runMigrations();
        assert.deepStrictEqual(
          executed,
          migrationManifest.filter(([id]) => id >= 136),
        );
        assert.deepStrictEqual(yield* readHistory, migrationManifest);

        // All legacy Mod business rows must remain 100% intact (with additive default columns from 186 & 187).
        assert.deepStrictEqual(yield* sql`SELECT * FROM project_instructions`, beforeInstructions);
        assert.deepStrictEqual(
          yield* sql`
            SELECT id, project_id, category, title, content, status, pinned, revision, source_json, updated_by_json, archived_at, last_used_at, hit_count, created_at, updated_at
            FROM project_memories
          `,
          beforeMemories.map((row) => ({
            ...row,
            pinned: 0,
            archived_at: null,
            last_used_at: null,
            hit_count: 0,
          })),
        );
        assert.deepStrictEqual(yield* sql`SELECT * FROM project_library_items`, beforeLibrary);
        assert.deepStrictEqual(
          yield* sql`SELECT * FROM coordinator_rolling_summaries`,
          beforeSummaries,
        );
        assert.deepStrictEqual(yield* sql`SELECT * FROM coordinator_rollover_seeds`, beforeSeeds);
        assert.deepStrictEqual(
          yield* sql`
            SELECT delivery_key, project_id, delivered_through_iso, instructions_fingerprint, memories_fingerprint, delivered_items_json, anchor_state_json, updated_at
            FROM project_context_deliveries
          `,
          beforeDeliveries.map((row) => ({
            ...row,
            delivered_items_json: "{}",
            anchor_state_json: "{}",
          })),
        );
        assert.deepStrictEqual(yield* sql`SELECT * FROM worktree_repositories`, beforeWorktrees);

        // Upstream 136..178 schema artifacts must all be applied.
        const tables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table'
        `;
        const tableNames = new Set(tables.map((row) => row.name));
        assert.isTrue(tableNames.has("home_widgets"));
        assert.isTrue(tableNames.has("orchestration_v2_projection_turn_item_ordinal_buckets"));
        assert.isTrue(tableNames.has("orchestration_v2_message_cjk_search"));
        assert.isTrue(tableNames.has("provider_auto_update_releases"));

        const indexes = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'index'
        `;
        const indexNames = new Set(indexes.map((row) => row.name));
        assert.isTrue(indexNames.has("orchestration_v2_projection_provider_threads_native_id_idx"));
        assert.isTrue(indexNames.has("orchestration_v2_projection_threads_pending_handoff_idx"));
        assert.isTrue(indexNames.has("orchestration_v2_projection_threads_watchdog_idx"));
        assert.isTrue(indexNames.has("idx_project_memories_project_updated"));
        assert.isTrue(indexNames.has("idx_worktree_repositories_real_path"));

        const scheduledColumns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(scheduled_tasks)
        `;
        assert.isTrue(scheduledColumns.some((column) => column.name === "send_mode"));
        assert.isTrue(scheduledColumns.some((column) => column.name === "created_from_json"));

        // Subsequent runs (including read-only) must be clean no-ops.
        assert.deepStrictEqual(yield* runMigrations(), []);
        yield* sql`PRAGMA query_only = ON`;
        assert.deepStrictEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "upgrades a legacy Mod v0.1.18-20261221 database (165..173) losslessly while applying upstream 165..178",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedLegacyModV0118Database;

        const beforeInstructions = yield* sql`SELECT * FROM project_instructions`;
        const beforeMemories = yield* sql`SELECT * FROM project_memories ORDER BY id`;
        const beforeAudit = yield* sql`SELECT * FROM project_memory_audit_state`;
        const beforeLibrary = yield* sql`SELECT * FROM project_library_items`;
        const beforeSummaries = yield* sql`SELECT * FROM coordinator_rolling_summaries`;
        const beforeSeeds = yield* sql`SELECT * FROM coordinator_rollover_seeds`;
        const beforeDeliveries = yield* sql`SELECT * FROM project_context_deliveries`;
        const beforeWorktrees = yield* sql`SELECT * FROM worktree_repositories`;

        const preHistory = (yield* readHistory).map(([id, name]) => ({ id, name }));
        const checkResult = checkMigrationHistory(preHistory);
        assert.isUndefined(checkResult.reason);
        assert.strictEqual(checkResult.latest, 164);
        assert.strictEqual(checkResult.legacyMod, true);

        const executed = yield* runMigrations();
        assert.deepStrictEqual(
          executed,
          migrationManifest.filter(([id]) => id >= 165),
        );
        assert.deepStrictEqual(yield* readHistory, migrationManifest);

        // Every Mod business table and row must be preserved verbatim.
        assert.deepStrictEqual(yield* sql`SELECT * FROM project_instructions`, beforeInstructions);
        assert.deepStrictEqual(
          yield* sql`SELECT * FROM project_memories ORDER BY id`,
          beforeMemories,
        );
        assert.deepStrictEqual(yield* sql`SELECT * FROM project_memory_audit_state`, beforeAudit);
        assert.deepStrictEqual(yield* sql`SELECT * FROM project_library_items`, beforeLibrary);
        assert.deepStrictEqual(
          yield* sql`SELECT * FROM coordinator_rolling_summaries`,
          beforeSummaries,
        );
        assert.deepStrictEqual(yield* sql`SELECT * FROM coordinator_rollover_seeds`, beforeSeeds);
        assert.deepStrictEqual(
          yield* sql`SELECT * FROM project_context_deliveries`,
          beforeDeliveries,
        );
        assert.deepStrictEqual(yield* sql`SELECT * FROM worktree_repositories`, beforeWorktrees);

        // Every upstream 165..178 schema artifact (including all 165..173 collided ids) must be applied.
        const tables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table'
        `;
        const tableNames = new Set(tables.map((row) => row.name));
        assert.isTrue(tableNames.has("provider_auto_update_releases")); // 177

        const indexes = yield* sql<{ readonly name: string; readonly sql: string | null }>`
          SELECT name, sql FROM sqlite_master WHERE type = 'index'
        `;
        const indexByName = new Map(indexes.map((row) => [row.name, row.sql ?? ""] as const));
        for (const expectedIndex of [
          "orchestration_v2_projection_provider_turns_usage_idx", // 165
          "orchestration_v2_projection_context_transfers_pending_merge_back_idx", // 166
          "orchestration_v2_projection_subagents_remote_idx", // 167
          "orchestration_v2_projection_runs_model_anchor_idx", // 168
          "orchestration_v2_projection_runs_started_idx", // 168
          "orchestration_v2_projection_runs_turn_start_idx", // 168
          "orchestration_v2_projection_run_attempts_live_idx", // 169
          "orchestration_v2_projection_provider_turns_live_idx", // 169
          "orchestration_v2_projection_provider_turns_node_idx", // 169
          "orchestration_v2_projection_checkpoints_live_idx", // 169
          "orchestration_v2_projection_checkpoints_baseline_idx", // 169
          "orchestration_v2_projection_checkpoints_latest_ready_idx", // 169
          "orchestration_v2_projection_checkpoints_run_idx", // 169
          "orchestration_v2_projection_checkpoints_node_idx", // 169
          "orchestration_v2_projection_threads_deleted_worktree_idx", // 171
          "orchestration_v2_projection_threads_pull_request_watch_idx", // 172
          "orchestration_v2_projection_subagents_remote_result_idx", // 173
          "orchestration_v2_projection_threads_deleted_idx", // 174
          "orchestration_v2_projection_runs_thread_instance_idx", // 175
          "orchestration_v2_projection_threads_active_shell_idx", // 176
          "orchestration_v2_projection_threads_project_settled_idx", // 176
          // Mod 179..187 indexes preserved/present
          "idx_project_memories_project_updated", // 180
          "idx_project_library_project_updated", // 181
          "idx_coordinator_rolling_summaries_project", // 182
          "idx_coordinator_rollover_seeds_thread", // 182
          "idx_project_context_deliveries_project", // 183
          "idx_worktree_repositories_real_path", // 184
          "orchestration_v2_projection_threads_watchdog_idx", // 185
          "idx_project_memories_project_pinned", // 186
          "idx_project_memories_project_status_updated", // 187
        ]) {
          assert.isTrue(indexByName.has(expectedIndex), `missing index ${expectedIndex}`);
        }
        assert.include(
          indexByName.get("orchestration_v2_projection_threads_active_shell_idx") ?? "",
          "workflowStep",
        );
        assert.include(
          indexByName.get("orchestration_v2_projection_threads_project_settled_idx") ?? "",
          "workflowStep",
        );

        const triggers = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'trigger'
        `;
        const triggerNames = new Set(triggers.map((row) => row.name));
        for (const expectedTrigger of [
          "orchestration_v2_run_anchor_insert", // 168
          "orchestration_v2_run_anchor_update", // 168
          "orchestration_v2_prompt_anchor_insert", // 168
          "orchestration_v2_prompt_anchor_update", // 168
          "orchestration_v2_prompt_anchor_delete", // 168
        ]) {
          assert.isTrue(triggerNames.has(expectedTrigger), `missing trigger ${expectedTrigger}`);
        }

        const runColumns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(orchestration_v2_projection_runs)
        `;
        assert.isTrue(runColumns.some((column) => column.name === "model_anchor")); // 168

        const taskFolderColumns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(task_folders)
        `;
        assert.isTrue(taskFolderColumns.some((column) => column.name === "base_branch")); // 170

        const scheduledColumns = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(scheduled_tasks)
        `;
        assert.isTrue(scheduledColumns.some((column) => column.name === "created_from_json")); // 178

        // Subsequent runs (including read-only) must be clean no-ops.
        assert.deepStrictEqual(yield* runMigrations(), []);
        yield* sql`PRAGMA query_only = ON`;
        assert.deepStrictEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a partial legacy Mod v0.1.17 database (165..172) cleanly", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 164 });
      yield* Migrator.make({})({
        loader: Migrator.fromRecord({
          "165_ProjectInstructions": ProjectInstructions,
          "166_ProjectMemories": ProjectMemories,
          "167_ProjectLibrary": ProjectLibrary,
          "168_CoordinatorRollover": CoordinatorRollover,
          "169_ProjectContextDeliveries": ProjectContextDeliveries,
          "170_WorktreeRepositories": WorktreeRepositories,
          "171_ProjectionThreadsWatchdogIndex": ProjectionThreadsWatchdogIndex,
          "172_ProgressiveContextInjection": ProgressiveContextInjection,
        }),
      });
      yield* seedLegacyModRows;

      const executed = yield* runMigrations();
      assert.deepStrictEqual(
        executed,
        migrationManifest.filter(([id]) => id >= 165),
      );
      assert.deepStrictEqual(yield* readHistory, migrationManifest);
      const memoryColumns = yield* sql<{ readonly name: string }>`
        PRAGMA table_info(project_memories)
      `;
      assert.isTrue(memoryColumns.some((column) => column.name === "archived_at"));
      assert.isTrue(memoryColumns.some((column) => column.name === "hit_count"));
      const instructions = yield* sql<{ readonly instructions: string }>`
        SELECT instructions FROM project_instructions WHERE project_id = 'proj-1'
      `;
      assert.deepStrictEqual(instructions, [{ instructions: "Always write tests first" }]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a partial legacy Mod v0.1.16 database (136..138) cleanly", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 135 });
      yield* Migrator.make({})({
        loader: Migrator.fromRecord({
          "136_ProjectInstructions": ProjectInstructions,
          "137_ProjectMemories": ProjectMemories,
          "138_ProjectLibrary": ProjectLibrary,
        }),
      });
      yield* sql`
        INSERT INTO project_instructions (project_id, instructions, updated_at)
        VALUES ('proj-partial', 'Keep me', '2026-12-16T08:00:00.000Z')
      `;

      const executed = yield* runMigrations();
      assert.deepStrictEqual(
        executed,
        migrationManifest.filter(([id]) => id >= 136),
      );
      assert.deepStrictEqual(yield* readHistory, migrationManifest);
      const rows = yield* sql<{ readonly instructions: string }>`
        SELECT instructions FROM project_instructions WHERE project_id = 'proj-partial'
      `;
      assert.deepStrictEqual(rows, [{ instructions: "Keep me" }]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects mixed legacy Mod and unexpected later migrations without altering data", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedLegacyModDatabase;
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (142, 'UnexpectedMixedMigration')
      `;
      const beforeHistory = yield* readHistory;
      const beforeInstructions = yield* sql`SELECT * FROM project_instructions`;

      const exit = yield* Effect.exit(runMigrations());
      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "legacy Mod database");
      assert.deepStrictEqual(yield* readHistory, beforeHistory);
      assert.deepStrictEqual(yield* sql`SELECT * FROM project_instructions`, beforeInstructions);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "rejects mixed legacy Mod v0.1.18 and unexpected later migrations without altering data",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedLegacyModV0118Database;
        yield* sql`
          INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (174, 'UnexpectedMixedMigration')
        `;
        const beforeHistory = yield* readHistory;
        const beforeInstructions = yield* sql`SELECT * FROM project_instructions`;

        const exit = yield* Effect.exit(runMigrations());
        assert.isTrue(Exit.isFailure(exit));
        assert.include(String(exit), "legacy Mod database");
        assert.deepStrictEqual(yield* readHistory, beforeHistory);
        assert.deepStrictEqual(yield* sql`SELECT * FROM project_instructions`, beforeInstructions);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
