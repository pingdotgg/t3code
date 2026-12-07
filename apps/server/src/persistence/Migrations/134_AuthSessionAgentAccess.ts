import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * An agent client's access level, which changes without its token. Rows issued before this keep
 * NULL until the client next signs in with its token, whose claims still carry the level.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(auth_sessions)
  `;

  if (!columns.some((column) => column.name === "agent_access")) {
    yield* sql`
      ALTER TABLE auth_sessions
      ADD COLUMN agent_access TEXT
    `;
  }
});
