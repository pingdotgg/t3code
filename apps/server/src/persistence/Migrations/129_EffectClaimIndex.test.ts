import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

layer("129_EffectClaimIndex", (it) => {
  it.effect(
    "rebuilds orchestration_v2_effect_outbox_claim_idx with created_at and effect_id ordering",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 128 });

        const beforeColumns = yield* sql<{ readonly name: string }>`
        PRAGMA index_info(orchestration_v2_effect_outbox_claim_idx)
      `;
        assert.notDeepEqual(
          beforeColumns.map((row) => row.name),
          ["status", "available_at", "created_at", "effect_id"],
        );

        yield* runMigrations({ toMigrationInclusive: 129 });

        const afterColumns = yield* sql<{ readonly name: string }>`
        PRAGMA index_info(orchestration_v2_effect_outbox_claim_idx)
      `;
        assert.deepEqual(
          afterColumns.map((row) => row.name),
          ["status", "available_at", "created_at", "effect_id"],
        );
        assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 129 }), []);
      }),
  );
});
