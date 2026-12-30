import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))(
  "192_FoldRussianYoInMessageSearch",
  (it) => {
    it.effect("indexes messages holding ё again as е, once each", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 191 });
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, role, streaming, created_at, updated_at, payload_json
          )
          SELECT value, 'thread:1', 'user', 0, '2026-12-01T00:00:00.000Z',
            '2026-12-01T00:00:00.000Z', json_object('text', value)
          FROM json_each('["отчёт","ОТЧЁТ","отчет"]')
        `;
        // Databases migrated by an earlier build hold the text as written.
        yield* sql`
          INSERT OR REPLACE INTO orchestration_v2_message_search (rowid, text)
          SELECT rowid, message_id FROM orchestration_v2_projection_messages
        `;
        const hits = (match: string) =>
          sql<{ readonly id: string }>`
            SELECT messages.message_id AS id
            FROM orchestration_v2_message_search AS search
            INNER JOIN orchestration_v2_projection_messages AS messages
              ON messages.rowid = search.rowid
            WHERE orchestration_v2_message_search MATCH ${match}
            ORDER BY messages.rowid
          `.pipe(Effect.map((rows) => rows.map((row) => row.id)));
        assert.deepEqual(yield* hits('"отчет"'), ["отчет"]);

        yield* runMigrations({ toMigrationInclusive: 192 });

        assert.deepEqual(yield* hits('"отчет"'), ["отчёт", "ОТЧЁТ", "отчет"]);
        assert.deepEqual(yield* hits('"отчёт"'), []);
      }),
    );
  },
);
