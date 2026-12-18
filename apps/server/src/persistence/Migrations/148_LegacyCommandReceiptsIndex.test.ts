import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

const INDEX_NAME = "orchestration_command_receipts_legacy_thread_idx";

layer("148_LegacyCommandReceiptsIndex", (it) => {
  it.effect("creates the legacy thread partial index on orchestration_command_receipts", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 147 });

      const beforeRows = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'index' AND name = ${INDEX_NAME}
      `;
      assert.deepEqual(beforeRows, []);

      yield* runMigrations({ toMigrationInclusive: 148 });

      const afterRows = yield* sql<{ readonly name: string; readonly sql: string | null }>`
        SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = ${INDEX_NAME}
      `;
      assert.lengthOf(afterRows, 1);
      assert.include(afterRows[0]?.sql ?? "", "command_type = 'legacy'");
      assert.include(afterRows[0]?.sql ?? "", "aggregate_kind = 'thread'");
      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 148 }), []);
    }),
  );
});
