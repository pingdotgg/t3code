import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("181_PeerLinkRevocation", (it) => {
  it.effect("marks the sessions of links made before the column", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 180 });
      const insert = (id: string, subject: string, label: string | null) => sql`
        INSERT INTO auth_sessions (
          session_id, subject, scopes, method, client_label, client_device_type, issued_at, expires_at
        ) VALUES (
          ${id}, ${subject}, '[]', 'bearer-access-token', ${label}, 'bot',
          '2026-12-01T00:00:00.000Z', '2026-12-31T00:00:00.000Z'
        )
      `;
      yield* insert("link", "mcp-client", "T3 Code · Laptop");
      yield* insert("outside-agent", "mcp-client", "ChatGPT");
      yield* insert("browser", "browser", "T3 Code · Laptop");
      yield* insert("unnamed", "mcp-client", null);
      yield* runMigrations({ toMigrationInclusive: 181 });
      assert.deepStrictEqual(yield* sql`SELECT session_id FROM auth_sessions WHERE peer_link = 1`, [
        { session_id: "link" },
      ]);
    }),
  );
});
