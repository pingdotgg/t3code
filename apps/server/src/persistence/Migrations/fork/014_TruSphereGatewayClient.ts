import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // TruSphere provisions one personal gateway client per The Hub server, not one per bot, so
  // the per-bot rows of migration 13 never described a real client.
  yield* sql`DROP TABLE IF EXISTS bot_trusphere_gateway`;
  // The one client, for the TruSphere at `base_url`. Its secret is in the secret store only.
  yield* sql`
    CREATE TABLE trusphere_gateway_client (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      base_url TEXT NOT NULL,
      trusphere_bot_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      mcp_url TEXT NOT NULL,
      token_url TEXT NOT NULL,
      subject_token_type TEXT NOT NULL,
      owner_email TEXT,
      provisioned_at TEXT NOT NULL
    )
  `;
});
