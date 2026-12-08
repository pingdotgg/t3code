import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // One row per session a person got by signing in through the identity gateway. The session's
  // own `expires_at` holds the fixed deadline to resume it; `lease_until` is how long it may be
  // used before the gateway's sign-in is checked again.
  yield* sql`
    CREATE TABLE IF NOT EXISTS auth_proxy_sessions (
      session_id TEXT PRIMARY KEY REFERENCES auth_sessions(session_id) ON DELETE CASCADE,
      principal_id TEXT NOT NULL,
      principal_label TEXT,
      policy_fingerprint TEXT NOT NULL,
      lease_until TEXT NOT NULL
    )
  `;
});
