// oxlint-disable effecttsgo/node-builtin-import -- makes a temp database dir synchronously
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { migrationManifest, runMigrations } from "./Migrations.ts";
import * as SqlitePersistence from "./Sqlite.ts";

describe("Pipeline schema", () => {
  it.effect("creates the pipeline tables on every start without recording a migration id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`
        INSERT INTO pipeline_starter_seeds (starter_key, pipeline_id, seeded_at)
        VALUES ('feature-delivery', 'pipeline-1', '2026-10-29')
      `;
      assert.deepStrictEqual(yield* runMigrations(), []);

      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'pipeline%' ORDER BY name
      `;
      assert.deepStrictEqual(
        tables.map((table) => table.name),
        ["pipeline_run_steps", "pipeline_runs", "pipeline_starter_seeds", "pipelines"],
      );
      assert.strictEqual((yield* sql`SELECT * FROM pipeline_starter_seeds`).length, 1);
      const [latest] = yield* sql<{ readonly migration_id: number }>`
        SELECT MAX(migration_id) AS migration_id FROM effect_sql_migrations
      `;
      assert.strictEqual(latest?.migration_id, migrationManifest.at(-1)?.[0]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("adds later columns to run and step tables created before they existed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        CREATE TABLE pipeline_runs (
          run_id TEXT PRIMARY KEY,
          pipeline_id TEXT,
          definition_json TEXT NOT NULL,
          project_id TEXT NOT NULL,
          parent_thread_id TEXT NOT NULL UNIQUE,
          input TEXT NOT NULL,
          workspace_strategy_json TEXT NOT NULL,
          status TEXT NOT NULL,
          pause_reason TEXT,
          error TEXT,
          current_step_index INTEGER NOT NULL,
          created_by TEXT NOT NULL,
          creation_source TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT
        )
      `;
      yield* sql`
        INSERT INTO pipeline_runs (
          run_id, definition_json, project_id, parent_thread_id, input, workspace_strategy_json,
          status, current_step_index, created_by, creation_source, created_at, updated_at
        )
        VALUES ('run-1', '{}', 'project-1', 'parent-1', 'Fix', '{}', 'running', 0, 'user', 'web', 'now', 'now')
      `;
      yield* sql`
        CREATE TABLE pipeline_run_steps (
          run_id TEXT NOT NULL,
          step_index INTEGER NOT NULL,
          step_id TEXT NOT NULL,
          status TEXT NOT NULL,
          attempt INTEGER NOT NULL,
          child_thread_id TEXT,
          pause_before INTEGER NOT NULL,
          prompt TEXT,
          workspace_strategy_json TEXT,
          start_checkpoint_json TEXT,
          output TEXT,
          error TEXT,
          started_at TEXT,
          completed_at TEXT,
          PRIMARY KEY (run_id, step_index)
        )
      `;
      yield* sql`
        INSERT INTO pipeline_run_steps (run_id, step_index, step_id, status, attempt, pause_before)
        VALUES ('run-1', 0, 'plan', 'running', 1, 0)
      `;
      yield* runMigrations();
      yield* runMigrations();
      const steps = yield* sql<{ readonly handed_off: number; readonly revising: number }>`
        SELECT handed_off, revising FROM pipeline_run_steps
      `;
      assert.deepStrictEqual(steps, [{ handed_off: 0, revising: 0 }]);
      const runs = yield* sql<{ readonly revisions_json: string }>`
        SELECT revisions_json FROM pipeline_runs
      `;
      assert.deepStrictEqual(runs, [{ revisions_json: "[]" }]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("a server start adds fork tables and columns to a database already at the head", () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "j4-fork-schema-"));
    const dbPath = NodePath.join(tempDir, "state.sqlite");
    const open = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
      effect.pipe(
        Effect.provide(
          SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer)),
        ),
      );
    const forkSchema = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const pipelineColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(pipelines)`;
      const objects = yield* sql<{ readonly name: string; readonly sql: string }>`
        SELECT name, sql FROM sqlite_schema
        WHERE name LIKE 'linear_agent%' OR name LIKE 'idx_linear_agent%' OR name LIKE 'pipeline%'
          OR name LIKE 'jira_agent%' OR name LIKE 'idx_jira_agent%'
        ORDER BY name
      `;
      const [head] = yield* sql<{ readonly id: number }>`
        SELECT MAX(migration_id) AS id FROM effect_sql_migrations
      `;
      return { columns: pipelineColumns.map((column) => column.name), objects, head: head?.id };
    });
    return Effect.gen(function* () {
      const created = yield* open(forkSchema);
      yield* open(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DROP TABLE linear_agent_installs`;
          // Takes its indexes with it.
          yield* sql`DROP TABLE jira_agent_sessions`;
          yield* sql`ALTER TABLE pipelines DROP COLUMN prompt_optional`;
          yield* sql`ALTER TABLE pipelines DROP COLUMN default_prompt`;
        }),
      );

      const repaired = yield* open(forkSchema);
      assert.include(
        created.objects.map((object) => object.name),
        "idx_jira_agent_sessions_issue",
      );
      assert.deepStrictEqual(repaired.objects, created.objects);
      assert.deepStrictEqual(repaired.columns, created.columns);
      assert.include(repaired.columns, "prompt_optional");
      assert.include(repaired.columns, "default_prompt");
      assert.strictEqual(repaired.head, migrationManifest.at(-1)?.[0]);

      assert.deepStrictEqual(yield* open(forkSchema), repaired);
    }).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
    );
  });
});
