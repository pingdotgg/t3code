import { assert, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { runMigrations } from "../Migrations.ts";

const databaseLayer = NodeSqliteClient.layer({ filename: ":memory:" });
const layer = it.layer(
  Layer.merge(
    databaseLayer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(databaseLayer)),
  ),
);

layer("123_MessageSenderThreadIndex", (it) => {
  it.effect("lists messages by sender in index order and uses the sender index", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      yield* runMigrations({ toMigrationInclusive: 122 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
        )
        VALUES
          (
            'a-later', 'thread-a2', 'run-a-later', 'assistant', 0,
            '2026-11-14T00:02:00.000Z', '2026-11-14T00:02:00.000Z', '{"senderThreadId":"sender-a"}'
          ),
          (
            'b-first', 'thread-b1', 'run-b-first', 'assistant', 0,
            '2026-11-14T00:00:00.000Z', '2026-11-14T00:00:00.000Z', '{"senderThreadId":"sender-b"}'
          ),
          (
            'a-z', 'thread-a1', NULL, 'assistant', 0,
            '2026-11-14T00:01:00.000Z', '2026-11-14T00:01:00.000Z', '{"senderThreadId":"sender-a"}'
          ),
          (
            'a-b', 'thread-a0', 'run-a-b', 'assistant', 0,
            '2026-11-14T00:01:00.000Z', '2026-11-14T00:01:00.000Z', '{"senderThreadId":"sender-a"}'
          ),
          (
            'no-sender', 'thread-none', NULL, 'assistant', 0,
            '2026-11-14T00:00:00.000Z', '2026-11-14T00:00:00.000Z', '{}'
          ),
          (
            'invalid-json', 'thread-invalid', NULL, 'assistant', 0,
            '2026-11-14T00:00:00.000Z', '2026-11-14T00:00:00.000Z', '{not json'
          )
      `;
      yield* runMigrations();

      const sentMessages = yield* store.listMessagesSentBy(ThreadId.make("sender-a"));
      assert.deepEqual(
        sentMessages.map((row) => [
          row.threadId,
          row.messageId,
          DateTime.formatIso(row.createdAt),
          row.runId,
        ]),
        [
          [
            ThreadId.make("thread-a0"),
            MessageId.make("a-b"),
            "2026-11-14T00:01:00.000Z",
            RunId.make("run-a-b"),
          ],
          [ThreadId.make("thread-a1"), MessageId.make("a-z"), "2026-11-14T00:01:00.000Z", null],
          [
            ThreadId.make("thread-a2"),
            MessageId.make("a-later"),
            "2026-11-14T00:02:00.000Z",
            RunId.make("run-a-later"),
          ],
        ],
      );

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
          SELECT thread_id, message_id, created_at, run_id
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
