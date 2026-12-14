import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE orchestration_v2_projection_turn_items ADD COLUMN output_json_bytes INTEGER`;
  yield* sql`ALTER TABLE orchestration_v2_projection_turn_items ADD COLUMN output_zstd BLOB`;
});
