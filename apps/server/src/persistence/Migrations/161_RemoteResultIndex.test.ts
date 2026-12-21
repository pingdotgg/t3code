import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

layer("161_RemoteResultIndex", (it) => {
  it.effect("finds the task that owns a remote answer by index, past unreadable payloads", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 160 });
      const tasks = [
        ["owner", '{"remoteResultRunId":"run-1"}'],
        [
          "shared",
          '{"remoteResultRunId":"run-1","completionDelivery":{"sharedRemoteResult":true}}',
        ],
        ["other", '{"remoteResultRunId":"run-2"}'],
        ["local", "{}"],
        ["broken", "{"],
      ] as const;
      for (const [id, payload] of tasks) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_subagents
            (subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at, payload_json)
          VALUES (${id}, 'thread', 'node', 'codex', 'app_owned', 'completed', '', ${payload})
        `;
      }
      yield* runMigrations({ toMigrationInclusive: 161 });
      const owner = `
        SELECT subagent_id FROM orchestration_v2_projection_subagents
        WHERE thread_id = 'thread'
          AND json_valid(payload_json)
          AND json_extract(payload_json, '$.remoteResultRunId') = 'run-1'
          AND json_extract(payload_json, '$.completionDelivery.sharedRemoteResult') IS NULL
      `;
      assert.deepStrictEqual(yield* sql.unsafe(owner), [{ subagent_id: "owner" }]);
      const plan = yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${owner}`);
      assert.include(
        plan.map((row) => row.detail).join("\n"),
        "orchestration_v2_projection_subagents_remote_result_idx",
      );
    }),
  );
});
