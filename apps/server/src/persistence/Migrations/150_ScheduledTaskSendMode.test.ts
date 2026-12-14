import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

layer("150_ScheduledTaskSendMode", (it) => {
  it.effect(
    "adds send_mode and last_run_queued defaults while preserving existing scheduled tasks",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 149 });

        yield* sql`
          INSERT INTO scheduled_tasks (
            task_id,
            title,
            prompt,
            enabled,
            schedule_json,
            project_id,
            thread_id,
            workspace_strategy_json,
            model_selection_json,
            runtime_mode,
            interaction_mode,
            created_by,
            creation_source,
            created_at,
            updated_at,
            next_run_at,
            last_run_at,
            last_run_status,
            last_run_error,
            run_count
          ) VALUES (
            'task-150',
            'Nightly check',
            'Check tests',
            1,
            '{"type":"interval","everyMs":3600000}',
            'project-1',
            'thread-1',
            '{"type":"root"}',
            '{"instanceId":"codex","model":"gpt-5.4"}',
            'full-access',
            'default',
            'user',
            'web',
            '2026-12-01T00:00:00.000Z',
            '2026-12-01T00:00:00.000Z',
            '2026-12-01T01:00:00.000Z',
            NULL,
            'never',
            NULL,
            0
          )
        `;

        yield* runMigrations({ toMigrationInclusive: 150 });

        const rows = yield* sql<{
          readonly task_id: string;
          readonly title: string;
          readonly send_mode: string;
          readonly last_run_queued: number;
        }>`
          SELECT task_id, title, send_mode, last_run_queued
          FROM scheduled_tasks
          WHERE task_id = 'task-150'
        `;
        assert.deepEqual(rows, [
          {
            task_id: "task-150",
            title: "Nightly check",
            send_mode: "queue",
            last_run_queued: 0,
          },
        ]);
        assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 150 }), []);
      }),
  );
});
