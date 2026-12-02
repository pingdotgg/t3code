import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{
    name: string;
  }>`SELECT name FROM pragma_table_info('kin_trigger_inbox')`;
  const names = new Set(columns.map(({ name }) => name));
  if (!names.has("outcome_json"))
    yield* sql`ALTER TABLE kin_trigger_inbox ADD COLUMN outcome_json TEXT NULL`;
  if (!names.has("attempts"))
    yield* sql`ALTER TABLE kin_trigger_inbox ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`;
  if (!names.has("retry_at"))
    yield* sql`ALTER TABLE kin_trigger_inbox ADD COLUMN retry_at INTEGER NULL`;
});
