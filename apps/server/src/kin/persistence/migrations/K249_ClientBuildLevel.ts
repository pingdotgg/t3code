import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const existing = new Set(
    (yield* sql<{ name: string }>`SELECT name FROM pragma_table_info('kin_client_builds')`).map(
      (column) => column.name,
    ),
  );
  if (!existing.has("os")) yield* sql`ALTER TABLE kin_client_builds ADD COLUMN os TEXT`;
  if (!existing.has("kin_level"))
    yield* sql`ALTER TABLE kin_client_builds ADD COLUMN kin_level INTEGER`;
  // Who Kin resolved the session to when it connected: an owner's paired phone has no binding.
  if (!existing.has("person_id"))
    yield* sql`ALTER TABLE kin_client_builds ADD COLUMN person_id TEXT`;
});
