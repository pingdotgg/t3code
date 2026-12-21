import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE swarm_peers ADD COLUMN worktree_removed INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE swarm_inbox ADD COLUMN wake_offset INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE swarm_inbox ADD COLUMN retry_at INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE swarm_inbox ADD COLUMN outgoing TEXT`;
  yield* sql`ALTER TABLE swarm_inbox ADD COLUMN linked_reply TEXT`;
  yield* sql`CREATE INDEX swarm_delivery_due ON swarm_inbox(retry_at,swarm_id) WHERE pending>read_seq`;
});
