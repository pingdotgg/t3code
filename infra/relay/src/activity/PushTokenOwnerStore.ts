import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export interface TokenHolder {
  readonly userId: string;
  readonly deviceId: string;
}

/** Holds a token that Postgres sends to, which needs no record of whose it is. */
export const NO_OBJECT: TokenHolder = { userId: "", deviceId: "" };

interface OwnerRow {
  readonly user_id: string | null;
  readonly device_id: string | null;
  readonly decided_at: number;
}

export const migrate = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS owner (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      user_id TEXT,
      device_id TEXT,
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
 * Gives the token to the holder that registered it last. False when another holder or a sign-out
 * came later. A copy of an old registration claims with its original time, so it never beats a
 * newer one.
 */
export const claim = Effect.fn("PushTokenOwnerStore.claim")(function* (input: {
  readonly holder: TokenHolder;
  readonly registeredAt: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const { holder, registeredAt } = input;
  const owner = yield* current;
  if (owner !== undefined && owner.decided_at >= registeredAt) {
    return owner.user_id === holder.userId && owner.device_id === holder.deviceId;
  }
  yield* sql`
    INSERT OR REPLACE INTO owner ${sql.insert({
      id: 1,
      user_id: holder.userId,
      device_id: holder.deviceId,
      decided_at: registeredAt,
    })}
  `;
  return true;
});

/** Leaves an empty record, so a copy from before the release can't take the token back. */
export const release = Effect.fn("PushTokenOwnerStore.release")(function* (input: {
  readonly holder: TokenHolder;
  readonly releasedAt: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE owner SET user_id = NULL, device_id = NULL, decided_at = ${input.releasedAt}
    WHERE user_id = ${input.holder.userId}
      AND device_id = ${input.holder.deviceId}
      AND decided_at <= ${input.releasedAt}
  `;
});

export const holder = Effect.map(current, (owner): TokenHolder | null =>
  owner === undefined || owner.user_id === null || owner.device_id === null
    ? null
    : { userId: owner.user_id, deviceId: owner.device_id },
);

export const isHeldBy = Effect.fn("PushTokenOwnerStore.isHeldBy")(function* (
  candidate: TokenHolder,
) {
  const now = yield* holder;
  return now?.userId === candidate.userId && now.deviceId === candidate.deviceId;
});
