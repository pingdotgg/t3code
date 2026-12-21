import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE message_swarms (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, coordinator TEXT NOT NULL, status TEXT NOT NULL,
 payload TEXT NOT NULL, activity INTEGER NOT NULL,
 warned INTEGER NOT NULL DEFAULT 0
)`;
  yield* sql`CREATE INDEX message_swarms_active ON message_swarms(status,coordinator)`;
  yield* sql`CREATE TABLE swarm_peers (
 swarm_id TEXT NOT NULL REFERENCES message_swarms(id), name TEXT NOT NULL,
 thread_id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL, activity INTEGER NOT NULL,
 warned INTEGER NOT NULL DEFAULT 0, last_failure TEXT, PRIMARY KEY(swarm_id,name)
)`;
  yield* sql`CREATE TABLE swarm_inbox (
 swarm_id TEXT NOT NULL REFERENCES message_swarms(id), name TEXT NOT NULL,
 read_seq INTEGER NOT NULL DEFAULT 0, pending INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(swarm_id,name)
)`;
  yield* sql`CREATE TABLE swarm_messages (
 swarm_id TEXT NOT NULL REFERENCES message_swarms(id), seq INTEGER NOT NULL,
 id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL, PRIMARY KEY(swarm_id,seq)
)`;
});
