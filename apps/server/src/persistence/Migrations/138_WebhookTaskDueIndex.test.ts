import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

const INDEX_NAME = "idx_webhook_pending_task_due";

layer("138_WebhookTaskDueIndex", (it) => {
  it.effect("creates the task_id, due_at index on scheduled_task_webhook_pending", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 137 });

      const beforeRows = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'index' AND name = ${INDEX_NAME}
      `;
      assert.deepEqual(beforeRows, []);

      yield* runMigrations({ toMigrationInclusive: 138 });

      const afterRows = yield* sql<{ readonly name: string; readonly sql: string | null }>`
        SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = ${INDEX_NAME}
      `;
      assert.lengthOf(afterRows, 1);
      assert.include(afterRows[0]?.sql ?? "", "scheduled_task_webhook_pending(task_id, due_at)");
      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 138 }), []);
    }),
  );
});
