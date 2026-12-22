import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

layer("163_WorkflowStepThreadIndexes", (it) => {
  it.effect("adds the workflow step to both thread indexes and keeps their other columns", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const columns = Effect.map(
        sql<{ readonly name: string; readonly sql: string }>`
          SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name IN (
            'orchestration_v2_projection_threads_active_shell_idx',
            'orchestration_v2_projection_threads_project_settled_idx'
          ) ORDER BY name`,
        (rows) => rows.map((row) => [row.name, row.sql.match(/'\$[^']+'|\b\w+_(?:id|at)\b/g)]),
      );
      yield* runMigrations({ toMigrationInclusive: 162 });
      const before = yield* columns;
      yield* runMigrations({ toMigrationInclusive: 163 });
      const after = yield* columns;

      assert.lengthOf(after, 2);
      for (const [, fields] of after) assert.include(fields, "'$.lineage.workflowStep'");
      assert.deepEqual(
        after.map(([name, fields]) => [
          name,
          Array.isArray(fields) ? fields.filter((f) => f !== "'$.lineage.workflowStep'") : fields,
        ]),
        before,
      );
      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 163 }), []);
    }),
  );
});
