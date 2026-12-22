import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // `scope` is a scheduled task or a workflow hook. Rows never expire: see webhookReplay.ts.
  yield* sql`
    CREATE TABLE mncode_webhook_bodies (
      scope TEXT NOT NULL,
      body_hash TEXT NOT NULL,
      first_seen_at INTEGER NOT NULL,
      accepted_by TEXT,
      PRIMARY KEY (scope, body_hash)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX mncode_webhook_bodies_accepted_idx
    ON mncode_webhook_bodies (accepted_by) WHERE accepted_by IS NOT NULL
  `;
  yield* sql`
    CREATE TABLE mncode_workflow_hook_secrets (
      hook_id TEXT PRIMARY KEY,
      secret TEXT NOT NULL
    )
  `;
});
