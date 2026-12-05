import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Phones that asked this server for Expo push. A device's alerts stop when its session ends.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE mobile_push_devices (
      device_id TEXT PRIMARY KEY,
      push_token TEXT NOT NULL,
      session_id TEXT NOT NULL,
      registered_at TEXT NOT NULL
    )
  `;
});
