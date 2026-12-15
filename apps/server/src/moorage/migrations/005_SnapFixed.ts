import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Both are null while a Snap is open; `fixed_what` is empty when nobody said what fixed it.
  yield* sql`ALTER TABLE artifacts ADD COLUMN fixed_at INTEGER`;
  yield* sql`ALTER TABLE artifacts ADD COLUMN fixed_what TEXT`;
});
