import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

const INDEX_NAMES = ["workflow_mail_expires_at", "workflow_signals_kept_until"] as const;

layer("141_WorkflowExpiryIndexes", (it) => {
  it.effect("creates expiry indexes on workflow_mail and workflow_signals", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 140 });

      const beforeRows = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'index' AND ${sql.in("name", INDEX_NAMES)}
      `;
      assert.deepEqual(beforeRows, []);

      yield* runMigrations({ toMigrationInclusive: 141 });

      const afterRows = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'index' AND ${sql.in("name", INDEX_NAMES)}
        ORDER BY name
      `;
      assert.deepEqual(
        afterRows.map((row) => row.name),
        [...INDEX_NAMES],
      );
      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 141 }), []);
    }),
  );
});
