import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // The key a device proves when it opens its encrypted tunnel. NULL for browsers, older apps and
  // connections outside the tunnel, which only have their DPoP key.
  for (const table of ["auth_sessions", "auth_connect_devices", "auth_pairing_links"]) {
    const columns = yield* sql<{ readonly name: string }>`
      SELECT name FROM pragma_table_info(${table})
    `;
    if (!columns.some((column) => column.name === "tunnel_key")) {
      yield* sql`ALTER TABLE ${sql(table)} ADD COLUMN tunnel_key TEXT`;
    }
  }
});
