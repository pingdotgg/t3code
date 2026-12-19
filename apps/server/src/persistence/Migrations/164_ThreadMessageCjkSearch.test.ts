import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const createdAt = "2026-12-01T00:00:00.000Z";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("164_ThreadMessageCjkSearch", (it) => {
  it.effect("indexes the CJK pairs of messages stored before it", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 163 });
      const insertMessage = (messageId: string, text: string, searchText: string | null) => sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json, search_text
        ) VALUES (
          ${messageId}, 'thread:cjk', 'user', 0, ${createdAt}, ${createdAt},
          ${JSON.stringify({ text })}, ${searchText}
        )
      `;
      yield* insertMessage("han", "明天部署到生产环境", null);
      yield* insertMessage("kana", "がんばって検索します", null);
      yield* insertMessage("latin", "plain résumé text", null);

      yield* runMigrations({ toMigrationInclusive: 164 });

      const indexed = (bigram: string) =>
        sql<{ readonly message_id: string }>`
          SELECT messages.message_id
          FROM orchestration_v2_message_cjk_search AS search
          INNER JOIN orchestration_v2_projection_messages AS messages
            ON messages.rowid = search.rowid
          WHERE orchestration_v2_message_cjk_search MATCH ${`"${bigram}"`}
        `.pipe(Effect.map((rows) => rows.map((row) => row.message_id)));
      assert.deepEqual(yield* indexed("部署"), ["han"]);
      assert.deepEqual(yield* indexed("検索"), ["kana"]);
      const [latin] = yield* sql<{ readonly cjk_bigrams: string | null }>`
        SELECT cjk_bigrams FROM orchestration_v2_projection_messages WHERE message_id = 'latin'
      `;
      assert.isNull(latin!.cjk_bigrams);
    }),
  );
});
