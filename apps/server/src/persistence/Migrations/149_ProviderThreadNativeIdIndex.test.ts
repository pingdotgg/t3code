import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

const INDEX_NAME = "orchestration_v2_projection_provider_threads_native_id_idx";

layer("149_ProviderThreadNativeIdIndex", (it) => {
  it.effect(
    "creates the covering partial index for provider thread nativeId ownership lookups",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 148 });

        const beforeRows = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'index' AND name = ${INDEX_NAME}
      `;
        assert.deepEqual(beforeRows, []);

        yield* runMigrations({ toMigrationInclusive: 149 });

        const afterRows = yield* sql<{ readonly name: string; readonly sql: string | null }>`
        SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = ${INDEX_NAME}
      `;
        assert.lengthOf(afterRows, 1);
        assert.include(afterRows[0]?.sql ?? "", "$.nativeThreadRef.nativeId");
        assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 149 }), []);
      }),
  );
});
