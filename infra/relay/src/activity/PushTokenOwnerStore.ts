import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export interface TokenHolder {
  readonly userId: string;
  readonly deviceId: string;
}

interface OwnerRow {
  readonly user_id: string | null;
  readonly device_id: string | null;
  readonly claim_id: string;
  readonly decided_at: number;
}

export const migrate = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS owner (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      user_id TEXT,
      device_id TEXT,
      claim_id TEXT NOT NULL,
      decided_at INTEGER NOT NULL
    )
  `;
});

const current = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<OwnerRow>`SELECT * FROM owner`;
  return rows[0];
});

/**
 * Gives the token to the holder that registered it last. Returns the claim to check before each
 * send, or null when another holder or a sign-out came later. A copy of an old registration claims
 * with its original time, so it never beats a newer one.
 */
export const claim = Effect.fn("PushTokenOwnerStore.claim")(function* (input: {
  readonly holder: TokenHolder;
  readonly registeredAt: number;
  readonly newClaimId: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const owner = yield* current;
  const { holder, registeredAt } = input;
  const held = owner?.user_id === holder.userId && owner.device_id === holder.deviceId;
  if (held && owner.decided_at >= registeredAt) return owner.claim_id;
  if (owner !== undefined && owner.decided_at >= registeredAt) return null;
  const claimId = held ? owner.claim_id : input.newClaimId;
  yield* sql`
    INSERT OR REPLACE INTO owner ${sql.insert({
      id: 1,
      user_id: holder.userId,
      device_id: holder.deviceId,
      claim_id: claimId,
      decided_at: registeredAt,
    })}
  `;
  return claimId;
});
