import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const createdAt = "2026-12-01T00:00:00.000Z";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("166_RefreshEscapeSearchText", (it) => {
  it.effect("re-indexes escaped prose and leaves code and plain messages alone", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 165 });
      const insertMessage = (messageId: string, text: string, searchText: string | null) => sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json, search_text
        ) VALUES (
          ${messageId}, 'thread:escapes', 'user', 0, ${createdAt}, ${createdAt},
          ${JSON.stringify({ text })}, ${searchText}
        )
      `;
      yield* insertMessage("prose", String.raw`Edit foo\_bar\_baz.py`, null);
      yield* insertMessage("cjk", String.raw`会\_议记录`, null);
      yield* insertMessage("code", "Run `raw\\_span`", null);
      yield* insertMessage("plain", "See notes", null);
      const indexed = (phrase: string) =>
        sql<{ readonly message_id: string }>`
          SELECT messages.message_id
          FROM orchestration_v2_message_search AS search
          INNER JOIN orchestration_v2_projection_messages AS messages
            ON messages.rowid = search.rowid
          WHERE orchestration_v2_message_search MATCH ${phrase}
        `.pipe(Effect.map((rows) => rows.map((row) => row.message_id)));
      assert.deepEqual(yield* indexed('"foo_bar_baz"'), []);

      yield* runMigrations({ toMigrationInclusive: 166 });

      assert.deepEqual(yield* indexed('"foo_bar_baz"'), ["prose"]);
      assert.deepEqual(yield* indexed(String.raw`"raw\_span"`), ["code"]);
      const stored = yield* sql<{
        readonly message_id: string;
        readonly search_text: string | null;
        readonly cjk_bigrams: string | null;
      }>`
        SELECT message_id, search_text, cjk_bigrams
        FROM orchestration_v2_projection_messages ORDER BY message_id
      `;
      assert.deepEqual(stored, [
        { message_id: "cjk", search_text: "会_议记录", cjk_bigrams: "议记 记录" },
        { message_id: "code", search_text: null, cjk_bigrams: null },
        { message_id: "plain", search_text: null, cjk_bigrams: null },
        { message_id: "prose", search_text: "Edit foo_bar_baz.py", cjk_bigrams: null },
      ]);
    }),
  );
});

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))(
  "166_RefreshEscapeSearchText paging",
  (it) => {
    it.effect("pages through every rowid, including nonpositive ones", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 165 });
        const payload = JSON.stringify({ text: String.raw`Release v1\.2` });
        for (const rowid of [-1, 0, ...Array.from({ length: 500 }, (_, index) => index + 1)]) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_messages (
              rowid, message_id, thread_id, role, streaming, created_at, updated_at, payload_json
            ) VALUES (
              ${rowid}, ${`message:${rowid}`}, 'thread:pages', 'user', 0, ${createdAt}, ${createdAt},
              ${payload}
            )
          `;
        }

        yield* runMigrations({ toMigrationInclusive: 166 });

        const [stale] = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_v2_projection_messages
          WHERE thread_id = 'thread:pages' AND search_text IS NOT 'Release v1.2'
        `;
        assert.strictEqual(stale!.count, 0);
      }),
    );
  },
);
