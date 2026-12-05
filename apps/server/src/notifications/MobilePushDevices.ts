import type { AuthSessionId, MobilePushRegistration } from "@l3tools/contracts";
import * as NodeSqliteClient from "@l3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { PersistenceSqlError, toPersistenceSqlError } from "../persistence/Errors.ts";

// One batch to Expo. More registrations than this only come from a client misbehaving.
export const MAX_MOBILE_PUSH_DEVICES = 100;

export class MobilePushDevices extends Context.Service<
  MobilePushDevices,
  {
    readonly register: (
      registration: MobilePushRegistration & { readonly sessionId: AuthSessionId },
    ) => Effect.Effect<void, PersistenceSqlError>;
    readonly unregister: (deviceId: string) => Effect.Effect<void, PersistenceSqlError>;
    /** Tokens of devices whose session is still live. */
    readonly listTokens: Effect.Effect<ReadonlyArray<string>, PersistenceSqlError>;
    readonly removeTokens: (
      tokens: ReadonlyArray<string>,
    ) => Effect.Effect<void, PersistenceSqlError>;
  }
>()("l3/notifications/MobilePushDevices") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // A renewable session's expiry moves an hour at a time while it is used, so an idle phone
  // looks expired. Only revocation or removal ends its alerts.
  const listTokenRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ pushToken: Schema.String }),
    execute: () => sql`
      SELECT DISTINCT devices.push_token AS "pushToken"
      FROM mobile_push_devices AS devices
      JOIN auth_sessions AS sessions ON sessions.session_id = devices.session_id
      WHERE sessions.revoked_at IS NULL
    `,
  });

  return MobilePushDevices.of({
    register: Effect.fn("MobilePushDevices.register")(function* (registration) {
      const registeredAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO mobile_push_devices (device_id, push_token, session_id, registered_at)
              VALUES (
                ${registration.deviceId},
                ${registration.pushToken},
                ${registration.sessionId},
                ${registeredAt}
              )
              ON CONFLICT (device_id) DO UPDATE SET
                push_token = excluded.push_token,
                session_id = excluded.session_id,
                registered_at = excluded.registered_at
            `;
            // A reinstall brings a new device id with the same token.
            yield* sql`
              DELETE FROM mobile_push_devices
              WHERE push_token = ${registration.pushToken}
                AND device_id != ${registration.deviceId}
            `;
            yield* sql`
              DELETE FROM mobile_push_devices
              WHERE device_id NOT IN (
                SELECT device_id FROM mobile_push_devices
                ORDER BY registered_at DESC
                LIMIT ${MAX_MOBILE_PUSH_DEVICES}
              )
            `;
          }),
        )
        .pipe(Effect.mapError(toPersistenceSqlError("MobilePushDevices.register")));
    }),
    unregister: Effect.fn("MobilePushDevices.unregister")(function* (deviceId) {
      yield* sql`DELETE FROM mobile_push_devices WHERE device_id = ${deviceId}`.pipe(
        Effect.mapError(toPersistenceSqlError("MobilePushDevices.unregister")),
      );
    }),
    listTokens: listTokenRows(undefined).pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows.map((row) => row.pushToken)),
      Effect.mapError(
        (cause) => new PersistenceSqlError({ operation: "MobilePushDevices.listTokens", cause }),
      ),
      Effect.withSpan("MobilePushDevices.listTokens"),
    ),
    removeTokens: Effect.fn("MobilePushDevices.removeTokens")(function* (tokens) {
      if (tokens.length === 0) return;
      yield* sql`DELETE FROM mobile_push_devices WHERE ${sql.in("push_token", tokens)}`.pipe(
        Effect.mapError(toPersistenceSqlError("MobilePushDevices.removeTokens")),
      );
    }),
  });
});

export const layer = Layer.effect(MobilePushDevices, make);
