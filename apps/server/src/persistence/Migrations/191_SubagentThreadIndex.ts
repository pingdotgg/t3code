import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Reads of a thread's provider threads look up the owner of every owned provider thread. This
// answers for a subagent without its table row or its node, which are spread over the whole file.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_id_thread_idx
    ON orchestration_v2_projection_subagents(subagent_id, thread_id)
  `;
});
