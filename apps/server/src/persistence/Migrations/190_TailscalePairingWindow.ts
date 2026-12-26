import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS auth_tailscale_pairing_window (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      host TEXT NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      device_limit INTEGER NOT NULL CHECK (device_limit BETWEEN 1 AND 100),
      peer_ids TEXT NOT NULL DEFAULT '[]'
        CHECK (json_type(peer_ids) = 'array' AND json_array_length(peer_ids) <= device_limit)
    ) STRICT
  `;
});
