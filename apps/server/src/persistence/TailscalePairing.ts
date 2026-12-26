import { PairingDeviceLimit } from "@t3tools/contracts/auth";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { toPersistenceDecodeError, toPersistenceSqlError } from "./Errors.ts";

const Identifier = Schema.NonEmptyString.check(Schema.isTrimmed());
const PairingWindow = Schema.Struct({
  id: Schema.String.check(Schema.isUUID(4)),
  ownerId: Identifier,
  host: Identifier,
  expiresAt: Schema.DateTimeUtcFromMillis,
  remaining: PairingDeviceLimit,
});

const isIdentifier = Schema.is(Identifier);
const isDeviceLimit = Schema.is(PairingDeviceLimit);
const decodeWindow = Schema.decodeUnknownEffect(PairingWindow);

class InvalidTailscalePairingWindowError extends Schema.TaggedError<InvalidTailscalePairingWindowError>()(
  "InvalidTailscalePairingWindowError",
  {},
) {
  override get message(): string {
    return "Tailscale pairing requires an owner, a host, 1–100 devices and an expiration within one hour.";
  }
}

export const openWindow = Effect.fn("TailscalePairing.openWindow")(function* (input: {
  readonly ownerId: string;
  readonly host: string;
  readonly deviceLimit: number;
  readonly expiresAt: DateTime.Utc;
}) {
  const { ownerId, host, deviceLimit, expiresAt } = input;
  const expiresAtMs = DateTime.toEpochMillis(expiresAt);
  const ttl = expiresAtMs - (yield* Clock.currentTimeMillis);
  if (
    !isIdentifier(ownerId) ||
    !isIdentifier(host) ||
    !isDeviceLimit(deviceLimit) ||
    !(ttl > 0 && ttl <= Duration.toMillis(Duration.hours(1)))
  ) {
    return yield* new InvalidTailscalePairingWindowError();
  }
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const id = yield* random.uuidV4();
  yield* sql`
    INSERT OR REPLACE INTO auth_tailscale_pairing_window
      (singleton, id, owner_id, host, expires_at_ms, device_limit)
    VALUES (1, ${id}, ${ownerId}, ${host}, ${expiresAtMs}, ${deviceLimit})
  `.pipe(Effect.mapError(toPersistenceSqlError("TailscalePairing.openWindow")));
  return { id, ownerId, host, expiresAt, remaining: deviceLimit };
});

export const closeWindow = Effect.fn("TailscalePairing.closeWindow")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    DELETE FROM auth_tailscale_pairing_window RETURNING id
  `.pipe(Effect.mapError(toPersistenceSqlError("TailscalePairing.closeWindow")));
  return rows.length === 1;
});

export const readWindow = Effect.fn("TailscalePairing.readWindow")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const [row] = yield* sql`
    SELECT id, owner_id AS ownerId, host, expires_at_ms AS expiresAt,
      device_limit - json_array_length(peer_ids) AS remaining
    FROM auth_tailscale_pairing_window
    WHERE expires_at_ms > ${now} AND json_array_length(peer_ids) < device_limit
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.mapError(toPersistenceSqlError("TailscalePairing.readWindow")),
  );
  if (!row) return Option.none();
  return Option.some(
    yield* decodeWindow(row).pipe(
      Effect.mapError(toPersistenceDecodeError("TailscalePairing.readWindow")),
    ),
  );
});

export const claimDevice = Effect.fn("TailscalePairing.claimDevice")(function* (input: {
  readonly id: string;
  readonly peerId: string;
}) {
  const { id, peerId } = input;
  if (!isIdentifier(peerId)) return false;
  const sql = yield* SqlClient.SqlClient;
  // Take the SQLite write lock before checking the clock. Waiting for another
  // process to finish a write may take a claim past the window's expiration.
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const rows = yield* sql`
          UPDATE auth_tailscale_pairing_window
          SET peer_ids = json_insert(peer_ids, '$[#]', ${peerId})
          WHERE id = ${id} AND expires_at_ms > ${now}
            AND json_array_length(peer_ids) < device_limit
            AND NOT EXISTS (SELECT 1 FROM json_each(peer_ids) WHERE value = ${peerId})
          RETURNING id
        `;
        return rows.length === 1;
      }),
    )
    .pipe(Effect.mapError(toPersistenceSqlError("TailscalePairing.claimDevice")));
});
