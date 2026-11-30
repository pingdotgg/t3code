import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE kin_client_builds ADD COLUMN os TEXT`;
  yield* sql`ALTER TABLE kin_client_builds ADD COLUMN kin_level INTEGER`;
});
