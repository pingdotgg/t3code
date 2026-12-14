import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

layer("130_ActiveShellIndexDelegatedFrom", (it) => {
  it.effect(
    "rebuilds orchestration_v2_projection_threads_active_shell_idx with delegatedFrom columns",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 129 });

        const beforeIndex = yield* sql<{ readonly sql: string | null }>`
          SELECT sql FROM sqlite_master
          WHERE type = 'index' AND name = 'orchestration_v2_projection_threads_active_shell_idx'
        `;
        assert.notInclude(beforeIndex[0]?.sql ?? "", "$.delegatedFrom.environmentId");

        yield* runMigrations({ toMigrationInclusive: 130 });

        const afterIndex = yield* sql<{ readonly sql: string | null }>`
          SELECT sql FROM sqlite_master
          WHERE type = 'index' AND name = 'orchestration_v2_projection_threads_active_shell_idx'
        `;
        assert.include(afterIndex[0]?.sql ?? "", "$.delegatedFrom.environmentId");
        assert.include(afterIndex[0]?.sql ?? "", "$.delegatedFrom.threadId");
        assert.include(afterIndex[0]?.sql ?? "", "$.delegatedFrom.title");
        assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 130 }), []);
      }),
  );
});
