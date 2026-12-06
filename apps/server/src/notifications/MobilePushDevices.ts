import type {
  AuthSessionId,
  MobilePushRegistration,
  MobilePushUnregistration,
} from "@l3tools/contracts";
import * as NodeSqliteClient from "@l3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { PersistenceSqlError, toPersistenceSqlError } from "../persistence/Errors.ts";

// A phone registers one device; more only come from reinstalls or a misbehaving client.
export const MAX_MOBILE_PUSH_DEVICES_PER_SESSION = 5;

interface SessionBound {
  readonly sessionId: AuthSessionId;
}

export class MobilePushDevices extends Context.Service<
  MobilePushDevices,
  {
    /** Adds or replaces a device of this session; other sessions' devices are never touched. */
    readonly register: (
      registration: MobilePushRegistration & SessionBound,
    ) => Effect.Effect<void, PersistenceSqlError>;
    readonly unregister: (
      unregistration: MobilePushUnregistration & SessionBound,
    ) => Effect.Effect<void, PersistenceSqlError>;
    /** Tokens of devices whose session is neither revoked nor expired. */
    readonly listTokens: Effect.Effect<ReadonlyArray<string>, PersistenceSqlError>;
    readonly removeTokens: (
      tokens: ReadonlyArray<string>,
    ) => Effect.Effect<void, PersistenceSqlError>;
  }
>()("l3/notifications/MobilePushDevices") {}

/**
 * Fork-only table, created outside the numbered migration ledger shared with upstream, so an
 * upstream migration with the same id can still run on this database. Run in a transaction.
 */
export const createMobilePushDevicesTable = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS l3_mobile_push_devices (
      session_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      push_token TEXT NOT NULL,
      registered_at TEXT NOT NULL,
      PRIMARY KEY (session_id, device_id)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_l3_mobile_push_devices_token
    ON l3_mobile_push_devices(push_token)
  `;
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql
    .withTransaction(createMobilePushDevicesTable)
    .pipe(Effect.mapError(toPersistenceSqlError("MobilePushDevices.createTable")));

  // The session row holds its deadline: a renewable session's renewal window, or a plain
  // session's expiry. Past it the session can no longer read threads, so it gets no alerts.
  const listTokenRows = SqlSchema.findAll({
    Request: Schema.Struct({ now: Schema.String }),
    Result: Schema.Struct({ pushToken: Schema.String }),
    execute: ({ now }) => sql`
      SELECT DISTINCT devices.push_token AS "pushToken"
      FROM l3_mobile_push_devices AS devices
      JOIN auth_sessions AS sessions ON sessions.session_id = devices.session_id
      WHERE sessions.revoked_at IS NULL
        AND sessions.expires_at > ${now}
    `,
  });

  return MobilePushDevices.of({
    register: Effect.fn("MobilePushDevices.register")(function* ({
      deviceId,
      pushToken,
      sessionId,
    }) {
      const registeredAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO l3_mobile_push_devices (session_id, device_id, push_token, registered_at)
              VALUES (${sessionId}, ${deviceId}, ${pushToken}, ${registeredAt})
              ON CONFLICT (session_id, device_id) DO UPDATE SET
                push_token = excluded.push_token,
                registered_at = excluded.registered_at
            `;
            // A reinstall brings a new device id with the same token.
            yield* sql`
              DELETE FROM l3_mobile_push_devices
              WHERE session_id = ${sessionId}
                AND push_token = ${pushToken}
                AND device_id != ${deviceId}
            `;
            yield* sql`
              DELETE FROM l3_mobile_push_devices
              WHERE session_id = ${sessionId}
                AND device_id NOT IN (
                  SELECT device_id FROM l3_mobile_push_devices
                  WHERE session_id = ${sessionId}
                  ORDER BY device_id = ${deviceId} DESC, registered_at DESC
                  LIMIT ${MAX_MOBILE_PUSH_DEVICES_PER_SESSION}
                )
            `;
          }),
        )
        .pipe(Effect.mapError(toPersistenceSqlError("MobilePushDevices.register")));
    }),
    unregister: Effect.fn("MobilePushDevices.unregister")(function* ({ deviceId, sessionId }) {
      yield* sql`
        DELETE FROM l3_mobile_push_devices
        WHERE session_id = ${sessionId} AND device_id = ${deviceId}
      `.pipe(Effect.mapError(toPersistenceSqlError("MobilePushDevices.unregister")));
    }),
    listTokens: DateTime.now.pipe(
      Effect.flatMap((now) => listTokenRows({ now: DateTime.formatIso(now) })),
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows.map((row) => row.pushToken)),
      Effect.mapError(
        (cause) => new PersistenceSqlError({ operation: "MobilePushDevices.listTokens", cause }),
      ),
      Effect.withSpan("MobilePushDevices.listTokens"),
    ),
    removeTokens: Effect.fn("MobilePushDevices.removeTokens")(function* (tokens) {
      if (tokens.length === 0) return;
      yield* sql`DELETE FROM l3_mobile_push_devices WHERE ${sql.in("push_token", tokens)}`.pipe(
        Effect.mapError(toPersistenceSqlError("MobilePushDevices.removeTokens")),
      );
    }),
  });
});

export const layer = Layer.effect(MobilePushDevices, make);
