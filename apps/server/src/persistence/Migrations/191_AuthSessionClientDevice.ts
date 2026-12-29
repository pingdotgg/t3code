import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(auth_sessions)
  `;
  if (!columns.some((column) => column.name === "client_device_id")) {
    yield* sql`
      ALTER TABLE auth_sessions
      ADD COLUMN client_device_id TEXT
    `;
  }
});
