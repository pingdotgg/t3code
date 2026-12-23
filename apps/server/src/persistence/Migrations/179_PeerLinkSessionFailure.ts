import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** When a linked environment last answered its reachability check but started no MCP session. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE peer_environment_links ADD COLUMN session_failed_at TEXT`;
});
