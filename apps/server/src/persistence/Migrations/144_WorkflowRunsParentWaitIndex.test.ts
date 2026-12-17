import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

const OLD_INDEX = "workflow_runs_parent";
const NEW_INDEX = "workflow_runs_parent_wait";

layer("144_WorkflowRunsParentWaitIndex", (it) => {
  it.effect("replaces workflow_runs_parent with workflow_runs_parent_wait", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 143 });

      const beforeRows = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (${OLD_INDEX}, ${NEW_INDEX})
      `;
      assert.deepEqual(
        beforeRows.map((row) => row.name),
        [OLD_INDEX],
      );

      yield* runMigrations({ toMigrationInclusive: 144 });

      const afterRows = yield* sql<{ readonly name: string; readonly sql: string | null }>`
        SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name IN (${OLD_INDEX}, ${NEW_INDEX})
      `;
      assert.lengthOf(afterRows, 1);
      assert.equal(afterRows[0]?.name, NEW_INDEX);
      assert.include(afterRows[0]?.sql ?? "", "workflow_runs (parent_run_id, parent_wait)");
      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 144 }), []);
    }),
  );
});
