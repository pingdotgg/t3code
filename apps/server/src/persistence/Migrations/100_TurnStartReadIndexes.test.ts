import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { DEFERRED_COMMAND_MESSAGE_CONDITION } from "../../orchestration-v2/deferredCommandMessage.ts";
import { runMigrations } from "../Migrations.ts";

// Fork: ids run +4 from upstream 062 on (fork-only 63..65 and 033); see Migrations.ts.

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

layer("100_TurnStartReadIndexes", (it) => {
  it.effect("keeps a user message with a malformed payload migratable", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 103 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json
        )
        VALUES
          (
            'malformed', 'thread-1', 'user', 0,
            '2026-11-14T00:00:00.000Z', '2026-11-14T00:00:00.000Z', '{not json'
          ),
          (
            'valid-slash', 'thread-1', 'user', 0,
            '2026-11-14T00:01:00.000Z', '2026-11-14T00:01:00.000Z', '{"text":"/compact"}'
          )
      `;
      yield* runMigrations();

      const deferred = yield* sql<{ readonly message_id: string }>`
        SELECT message_id
        FROM orchestration_v2_projection_messages
        WHERE thread_id = 'thread-1' AND ${sql.literal(DEFERRED_COMMAND_MESSAGE_CONDITION)}
        ORDER BY created_at ASC, message_id ASC
      `;
      assert.deepEqual(
        deferred.map((row) => row.message_id),
        ["valid-slash"],
      );
    }),
  );
});
