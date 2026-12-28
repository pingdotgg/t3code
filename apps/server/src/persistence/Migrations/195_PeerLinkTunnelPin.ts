import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(peer_environment_links)
  `;

  // The peer's encrypted-tunnel key, pinned on first use. NULL until a peer advertises one.
  if (!columns.some((column) => column.name === "e2ee_pin")) {
    yield* sql`
      ALTER TABLE peer_environment_links ADD COLUMN e2ee_pin TEXT
    `;
  }
});
