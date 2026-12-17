import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The workflow expiry sweep runs every 15 seconds; without these it reads every buffered signal
// and every signal receipt even when nothing is due.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS workflow_mail_expires_at
    ON workflow_mail (expires_at)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS workflow_signals_kept_until
    ON workflow_signals (kept_until)
  `;
});
