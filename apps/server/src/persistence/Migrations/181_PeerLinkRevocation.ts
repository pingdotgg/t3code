import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Which sessions here are links from other environments, and which links from here a peer refused. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE auth_sessions ADD COLUMN peer_link INTEGER NOT NULL DEFAULT 0`;
  // Until now only the signed token said so; the name every link signs in with is what the row has.
  yield* sql`
    UPDATE auth_sessions SET peer_link = 1
    WHERE subject = 'mcp-client' AND client_label LIKE 'T3 Code · %'
  `;
  yield* sql`ALTER TABLE peer_environment_links ADD COLUMN refused INTEGER NOT NULL DEFAULT 0`;
});
