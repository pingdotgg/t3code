import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

layer("154_ProviderTurnUsageIndex", (it) => {
  it.effect("indexes existing usage, including a time SQLite reads as the current one", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 153 });
      const turns = [
        ["old", '{"tokenUsage":{"updatedAt":"2026-01-01T00:00:00Z"}}'],
        ["new", '{"tokenUsage":{"updatedAt":"2026-02-01T00:00:00Z"}}'],
        ["now", '{"tokenUsage":{"updatedAt":"NOW"}}'],
        ["unused", "{}"],
      ] as const;
      for (const [index, [id, payload]] of turns.entries()) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_turns
            (provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status, payload_json)
          VALUES (${id}, 'app', 'thread', 'node', ${index}, 'completed', ${payload})
        `;
      }
      yield* runMigrations();
      const newest = sql`
        SELECT provider_turn_id FROM orchestration_v2_projection_provider_turns
          INDEXED BY orchestration_v2_projection_provider_turns_usage_idx
        WHERE provider_thread_id = 'thread' AND json_extract(payload_json, '$.tokenUsage') IS NOT NULL
        ORDER BY (CASE
          WHEN lower(json_extract(payload_json, '$.tokenUsage.updatedAt')) = 'now' THEN NULL
          ELSE julianday(json_extract(payload_json, '$.tokenUsage.updatedAt'))
        END) DESC, ordinal
      `;
      assert.deepStrictEqual(yield* newest, [
        { provider_turn_id: "new" },
        { provider_turn_id: "old" },
        { provider_turn_id: "now" },
      ]);
    }),
  );
});
