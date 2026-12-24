import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const createdAt = "2026-12-01T00:00:00.000Z";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))(
  "182_RefreshHtmlLinkSearchText",
  (it) => {
    it.effect("re-indexes replies with HTML links and leaves what the user typed", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 181 });
        const payload = JSON.stringify({
          text: 'See the <a href="https://example.test/kingfisher">release</a> notes.',
        });
        for (const role of ["assistant", "user"]) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_messages (
              message_id, thread_id, role, streaming, created_at, updated_at, payload_json
            ) VALUES (${role}, 'thread:html', ${role}, 0, ${createdAt}, ${createdAt}, ${payload})
          `;
        }
        const indexed = sql<{ readonly message_id: string }>`
          SELECT messages.message_id
          FROM orchestration_v2_message_search AS search
          INNER JOIN orchestration_v2_projection_messages AS messages
            ON messages.rowid = search.rowid
          WHERE orchestration_v2_message_search MATCH '"kingfisher"'
          ORDER BY messages.message_id
        `.pipe(Effect.map((rows) => rows.map((row) => row.message_id)));
        assert.deepEqual(yield* indexed, ["assistant", "user"]);

        yield* runMigrations({ toMigrationInclusive: 182 });

        assert.deepEqual(yield* indexed, ["user"]);
        const rows = yield* sql<{ readonly search_text: string | null }>`
          SELECT search_text FROM orchestration_v2_projection_messages ORDER BY message_id
        `;
        assert.deepEqual(
          rows.map((row) => row.search_text),
          ["See the release notes.", null],
        );
      }),
    );
  },
);
