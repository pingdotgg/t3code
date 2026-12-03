import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layer({ filename: ":memory:" })));

layer("113_ScheduledTaskLastRunThreadId", (it) => {
  it.effect("adds a nullable last_run_thread_id and backfills it from bound threads", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 112 });
      const insertRow = (taskId: string, threadId: string | null) =>
        sql`INSERT INTO scheduled_tasks ${sql.insert({
          task_id: taskId,
          title: "task",
          prompt: "Run",
          enabled: 1,
          schedule_json: '{"type":"interval","everyMs":60000}',
          project_id: "project",
          thread_id: threadId,
          thread_mode: "continue",
          workspace_strategy_json: '{"type":"root"}',
          model_selection_json: '{"instanceId":"codex","model":"gpt-5"}',
          runtime_mode: "full-access",
          interaction_mode: "default",
          created_by: "user",
          creation_source: "web",
          created_at: "2026-10-01T00:00:00.000Z",
          updated_at: "2026-10-01T00:00:00.000Z",
          next_run_at: null,
          last_run_at: null,
          last_run_status: "never",
          last_run_error: null,
          run_count: 0,
          webhook_token: null,
          webhook_secret: null,
        })}`;
      yield* insertRow("bound", "thread-1");
      yield* insertRow("unbound", null);
      yield* runMigrations({ toMigrationInclusive: 113 });

      const rows = yield* sql<{
        task_id: string;
        last_run_thread_id: string | null;
      }>`SELECT task_id, last_run_thread_id FROM scheduled_tasks ORDER BY task_id`;
      assert.deepEqual(rows, [
        { task_id: "bound", last_run_thread_id: "thread-1" },
        { task_id: "unbound", last_run_thread_id: null },
      ]);
    }),
  );
});
