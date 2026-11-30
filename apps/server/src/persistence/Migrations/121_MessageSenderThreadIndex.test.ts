import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));

layer("121_MessageSenderThreadIndex", (it) => {
  it.effect("lists messages by sender in index order and uses the sender index", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 120 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json
        )
        VALUES
          (
            'a-later', 'thread-a2', 'assistant', 0,
            '2026-11-14T00:02:00.000Z', '2026-11-14T00:02:00.000Z', '{"senderThreadId":"sender-a"}'
          ),
          (
            'b-first', 'thread-b1', 'assistant', 0,
            '2026-11-14T00:00:00.000Z', '2026-11-14T00:00:00.000Z', '{"senderThreadId":"sender-b"}'
          ),
          (
            'a-z', 'thread-a1', 'assistant', 0,
            '2026-11-14T00:01:00.000Z', '2026-11-14T00:01:00.000Z', '{"senderThreadId":"sender-a"}'
          ),
          (
            'a-b', 'thread-a0', 'assistant', 0,
            '2026-11-14T00:01:00.000Z', '2026-11-14T00:01:00.000Z', '{"senderThreadId":"sender-a"}'
          ),
          (
            'no-sender', 'thread-none', 'assistant', 0,
            '2026-11-14T00:00:00.000Z', '2026-11-14T00:00:00.000Z', '{}'
          ),
          (
            'invalid-json', 'thread-invalid', 'assistant', 0,
            '2026-11-14T00:00:00.000Z', '2026-11-14T00:00:00.000Z', '{not json'
          )
      `;
      yield* runMigrations();

      const rows = yield* sql<{ readonly thread_id: string; readonly message_id: string }>`
        SELECT thread_id, message_id, created_at
        FROM orchestration_v2_projection_messages
        WHERE json_valid(payload_json) AND json_extract(payload_json,'$.senderThreadId') = ${"sender-a"}
        ORDER BY created_at, message_id
      `;
      assert.deepEqual(
        rows.map((row) => [row.thread_id, row.message_id]),
        [
          ["thread-a0", "a-b"],
          ["thread-a1", "a-z"],
          ["thread-a2", "a-later"],
        ],
      );

      const plan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN
          SELECT thread_id, message_id, created_at
          FROM orchestration_v2_projection_messages
          WHERE json_valid(payload_json) AND json_extract(payload_json,'$.senderThreadId') = ?
          ORDER BY created_at, message_id`,
        ["sender-a"],
      );
      assert.isTrue(
        plan.some((row) =>
          row.detail.includes("orchestration_v2_projection_messages_sender_thread_idx"),
        ),
        `Expected query plan to use sender thread index, got: ${JSON.stringify(plan)}`,
      );
    }),
  );
});
