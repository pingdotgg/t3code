import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

layer("153_WorkflowStepMessage", (it) => {
  it.effect("keeps existing steps, which no message started", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 152 });
      yield* sql`
        INSERT INTO workflow_steps (run_id, name, kind, status, attempts, started_at, thread_id)
        VALUES ('run', 'fix', 'agent', 'running', 2, '2026-10-01', 'thread')
      `;
      yield* runMigrations();
      assert.deepStrictEqual(
        yield* sql`SELECT name, status, attempts, thread_id, message_id FROM workflow_steps`,
        [{ name: "fix", status: "running", attempts: 2, thread_id: "thread", message_id: null }],
      );
    }),
  );
});
