import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const createdAt = "2026-12-01T00:00:00.000Z";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))(
  "135_RefreshLinkLabelSearchText",
  (it) => {
    it.effect("re-indexes messages stored before link labels decoded every escape", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 134 });
        // As the previous release stored them: escapes it did not decode left search_text NULL.
        const insertMessage = (messageId: string, text: string, searchText: string | null) => sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, role, streaming, created_at, updated_at, payload_json, search_text
          ) VALUES (
            ${messageId}, 'thread:links', 'user', 0, ${createdAt}, ${createdAt},
            ${JSON.stringify({ text })}, ${searchText}
          )
        `;
        yield* insertMessage("escaped", String.raw`See [v1\.2 \#3](https://release.dev/n)`, null);
        yield* insertMessage(
          "partly-decoded",
          String.raw`Updated [posts.\$postId\_x.tsx](https://example.test/source)`,
          String.raw`Updated posts.\$postId_x.tsx`,
        );
        yield* insertMessage("plain", "See [notes](https://example.test/notes)", null);
        const indexed = (phrase: string) =>
          sql<{ readonly message_id: string }>`
            SELECT messages.message_id
            FROM orchestration_v2_message_search AS search
            INNER JOIN orchestration_v2_projection_messages AS messages
              ON messages.rowid = search.rowid
            WHERE orchestration_v2_message_search MATCH ${phrase}
          `.pipe(Effect.map((rows) => rows.map((row) => row.message_id)));
        assert.deepEqual(yield* indexed('"v1.2 #3"'), []);
        assert.deepEqual(yield* indexed('"posts.$postId_x.tsx"'), []);

        yield* runMigrations({ toMigrationInclusive: 135 });

        assert.deepEqual(yield* indexed('"v1.2 #3"'), ["escaped"]);
        assert.deepEqual(yield* indexed('"posts.$postId_x.tsx"'), ["partly-decoded"]);
        const [plain] = yield* sql<{ readonly search_text: string | null }>`
          SELECT search_text FROM orchestration_v2_projection_messages WHERE message_id = 'plain'
        `;
        assert.isNull(plain!.search_text);
      }),
    );
  },
);

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))(
  "134_RefreshLinkLabelSearchText paging",
  (it) => {
    it.effect("pages through every rowid, including nonpositive ones", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 133 });
        const payload = JSON.stringify({ text: String.raw`See [v1\.2](https://release.dev/n)` });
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

        yield* runMigrations({ toMigrationInclusive: 134 });

        const [stale] = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_v2_projection_messages
          WHERE thread_id = 'thread:pages' AND search_text IS NOT 'See v1.2'
        `;
        assert.strictEqual(stale!.count, 0);
      }),
    );
  },
);
