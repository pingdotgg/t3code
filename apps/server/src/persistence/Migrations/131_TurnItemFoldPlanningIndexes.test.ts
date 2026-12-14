import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

const EXPECTED_INDEXES = [
  "orchestration_v2_projection_nodes_root_idx",
  "orchestration_v2_projection_turn_items_fold_run_idx",
  "orchestration_v2_projection_turn_items_window_ordinal_idx",
] as const;

layer("131_TurnItemFoldPlanningIndexes", (it) => {
  it.effect("creates the turn-item window/fold indexes without payload_json expressions", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 130 });

      const beforeRows = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND ${sql.in("name", EXPECTED_INDEXES)}
      `;
      assert.deepEqual(beforeRows, []);

      yield* runMigrations({ toMigrationInclusive: 131 });

      const afterRows = yield* sql<{ readonly name: string; readonly sql: string | null }>`
        SELECT name, sql FROM sqlite_master
        WHERE type = 'index' AND ${sql.in("name", EXPECTED_INDEXES)}
        ORDER BY name ASC
      `;
      assert.deepEqual(
        afterRows.map((row) => row.name),
        [...EXPECTED_INDEXES],
      );
      const foldSql = afterRows.find(
        (row) => row.name === "orchestration_v2_projection_turn_items_fold_run_idx",
      )?.sql;
      assert.notInclude(foldSql ?? "", "payload_json");

      const foldColumns = yield* sql<{ readonly name: string }>`
        PRAGMA index_info(orchestration_v2_projection_turn_items_fold_run_idx)
      `;
      assert.deepEqual(
        foldColumns.map((row) => row.name),
        [
          "run_id",
          "ordinal",
          "turn_item_id",
          "thread_id",
          "type",
          "status",
          "node_id",
          "parent_item_id",
          "inline_work_output",
        ],
      );
      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 131 }), []);
    }),
  );
});
