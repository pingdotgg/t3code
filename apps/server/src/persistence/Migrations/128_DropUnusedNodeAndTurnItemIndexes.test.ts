import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

const DROPPED_INDEXES = [
  "orchestration_v2_projection_nodes_parent_idx",
  "orchestration_v2_projection_nodes_provider_turn_idx",
  "orchestration_v2_projection_turn_items_provider_turn_idx",
] as const;

layer("128_DropUnusedNodeAndTurnItemIndexes", (it) => {
  it.effect("drops the three unused node and turn-item indexes and stays idempotent", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 127 });

      const beforeIndexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND name IN ${sql.in(DROPPED_INDEXES)}
        ORDER BY name ASC
      `;
      assert.deepEqual(
        beforeIndexes.map((row) => row.name),
        [...DROPPED_INDEXES],
      );

      yield* runMigrations({ toMigrationInclusive: 128 });

      const afterIndexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND name IN ${sql.in(DROPPED_INDEXES)}
      `;
      assert.deepEqual(afterIndexes, []);
      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 128 }), []);
    }),
  );
});
