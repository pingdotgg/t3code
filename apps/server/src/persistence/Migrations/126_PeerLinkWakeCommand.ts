import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(peer_environment_links)
  `;

  // The shell command this environment runs to start the linked machine when it does not answer.
  if (!columns.some((column) => column.name === "wake_command")) {
    yield* sql`ALTER TABLE peer_environment_links ADD COLUMN wake_command TEXT`;
  }
});
