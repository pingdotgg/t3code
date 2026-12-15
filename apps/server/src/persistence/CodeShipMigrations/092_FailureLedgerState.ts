import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { ledgerStateSchema } from "../../failures/ledger.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of ledgerStateSchema) yield* sql.unsafe(statement);
});
