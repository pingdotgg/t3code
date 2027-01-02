import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(auth_pairing_links)
  `;
  const has = (name: string) => columns.some((column) => column.name === name);

  // A T3 Connect request's commit-then-reveal approval: the device's commitment, the host's
  // nonce, then the device's nonce. All NULL for a device that never commits.
  if (!has("connect_approval_commitment")) {
    yield* sql`
      ALTER TABLE auth_pairing_links ADD COLUMN connect_approval_commitment TEXT
    `;
  }
  if (!has("connect_approval_host_nonce")) {
    yield* sql`
      ALTER TABLE auth_pairing_links ADD COLUMN connect_approval_host_nonce TEXT
    `;
  }
  if (!has("connect_approval_device_nonce")) {
    yield* sql`
      ALTER TABLE auth_pairing_links ADD COLUMN connect_approval_device_nonce TEXT
    `;
  }
});
