import * as Context from "effect/Context";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { AuthClientMetadata } from "@t3tools/contracts/auth";

import { type AuthPairingLinkRepositoryError, PersistenceSqlError } from "./Errors.ts";

export const AuthConnectDeviceRecord = Schema.Struct({
  proofKeyThumbprint: Schema.String,
  client: Schema.NullOr(Schema.fromJsonString(AuthClientMetadata)),
  approvedAt: Schema.DateTimeUtcFromString,
});
export type AuthConnectDeviceRecord = typeof AuthConnectDeviceRecord.Type;

const TrustInput = Schema.Struct({
  proofKeyThumbprint: Schema.String,
  client: Schema.NullOr(Schema.fromJsonString(AuthClientMetadata)),
  tunnelKey: Schema.NullOr(Schema.String),
  approvedAt: Schema.DateTimeUtcFromString,
});

const TrustFromActiveConnectRequestInput = Schema.Struct({
  pairingLinkId: Schema.String,
  approvedAt: Schema.DateTimeUtcFromString,
});

const ThumbprintInput = Schema.Struct({ proofKeyThumbprint: Schema.String });

const RemoveAllExceptInput = Schema.Struct({
  keepProofKeyThumbprint: Schema.NullOr(Schema.String),
});

/** T3 Connect device keys this environment lets in without asking. A key leaves when revoked. */
export class AuthConnectDeviceRepository extends Context.Service<
  AuthConnectDeviceRepository,
  {
    /** Adds the key, or refreshes an already trusted key's description and tunnel key. */
    readonly trust: (
      input: typeof TrustInput.Type,
    ) => Effect.Effect<void, AuthPairingLinkRepositoryError>;
    /** Atomically trusts the device key only if its approval-waiting pairing link is still active. */
    readonly trustFromActiveConnectRequest: (
      input: typeof TrustFromActiveConnectRequestInput.Type,
    ) => Effect.Effect<boolean, AuthPairingLinkRepositoryError>;
    /** The trusted device with this key, and the tunnel key linked to it. */
    readonly find: (
      proofKeyThumbprint: string,
    ) => Effect.Effect<
      Option.Option<{ readonly tunnelKey: string | null }>,
      AuthPairingLinkRepositoryError
    >;
    readonly list: () => Effect.Effect<
      ReadonlyArray<AuthConnectDeviceRecord>,
      AuthPairingLinkRepositoryError
    >;
    readonly remove: (
      proofKeyThumbprint: string,
    ) => Effect.Effect<boolean, AuthPairingLinkRepositoryError>;
    readonly removeAllExcept: (
      keepProofKeyThumbprint: string | null,
    ) => Effect.Effect<number, AuthPairingLinkRepositoryError>;
  }
>()("t3/persistence/AuthConnectDevices/AuthConnectDeviceRepository") {}

const sqlError = (operation: string) => (cause: unknown) =>
  new PersistenceSqlError({ operation, cause });

/** @public */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const trustRow = SqlSchema.void({
    Request: TrustInput,
    execute: ({ proofKeyThumbprint, client, tunnelKey, approvedAt }) =>
      sql`
        INSERT INTO auth_connect_devices (proof_key_thumbprint, client_json, approved_at, tunnel_key)
        VALUES (${proofKeyThumbprint}, ${client}, ${approvedAt}, ${tunnelKey})
        ON CONFLICT (proof_key_thumbprint) DO UPDATE
          SET client_json = COALESCE(excluded.client_json, auth_connect_devices.client_json),
            tunnel_key = COALESCE(excluded.tunnel_key, auth_connect_devices.tunnel_key)
      `,
  });

  const trustFromActiveConnectRequestRows = SqlSchema.findAll({
    Request: TrustFromActiveConnectRequestInput,
    Result: Schema.Struct({ proofKeyThumbprint: Schema.String }),
    execute: ({ pairingLinkId, approvedAt }) =>
      sql`
        INSERT INTO auth_connect_devices (proof_key_thumbprint, client_json, approved_at, tunnel_key)
        SELECT proof_key_thumbprint, requested_client_json, ${approvedAt}, tunnel_key
        FROM auth_pairing_links
        WHERE id = ${pairingLinkId}
          AND requires_connect_approval = 1
          AND proof_key_thumbprint IS NOT NULL
          AND revoked_at IS NULL
          AND consumed_at IS NULL
          AND expires_at > ${approvedAt}
          AND requested_client_json IS NOT NULL
          AND (
            connect_approval_commitment IS NULL
            OR connect_approval_device_nonce IS NOT NULL
          )
        ON CONFLICT (proof_key_thumbprint) DO UPDATE
          SET client_json = COALESCE(excluded.client_json, auth_connect_devices.client_json),
            tunnel_key = COALESCE(excluded.tunnel_key, auth_connect_devices.tunnel_key)
        RETURNING proof_key_thumbprint AS "proofKeyThumbprint"
      `,
  });

  const findRow = SqlSchema.findOneOption({
    Request: ThumbprintInput,
    Result: Schema.Struct({ tunnelKey: Schema.NullOr(Schema.String) }),
    execute: ({ proofKeyThumbprint }) =>
      sql`
        SELECT tunnel_key AS "tunnelKey"
        FROM auth_connect_devices
        WHERE proof_key_thumbprint = ${proofKeyThumbprint}
      `,
  });

  const listRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: AuthConnectDeviceRecord,
    execute: () =>
      sql`
        SELECT
          proof_key_thumbprint AS "proofKeyThumbprint",
          client_json AS "client",
          approved_at AS "approvedAt"
        FROM auth_connect_devices
        ORDER BY approved_at DESC, proof_key_thumbprint
      `,
  });

  const removeRows = SqlSchema.findAll({
    Request: ThumbprintInput,
    Result: Schema.Struct({ proofKeyThumbprint: Schema.String }),
    execute: ({ proofKeyThumbprint }) =>
      sql`
        DELETE FROM auth_connect_devices
        WHERE proof_key_thumbprint = ${proofKeyThumbprint}
        RETURNING proof_key_thumbprint AS "proofKeyThumbprint"
      `,
  });

  const removeAllExceptRows = SqlSchema.findAll({
    Request: RemoveAllExceptInput,
    Result: Schema.Struct({ proofKeyThumbprint: Schema.String }),
    execute: ({ keepProofKeyThumbprint }) =>
      sql`
        DELETE FROM auth_connect_devices
        WHERE proof_key_thumbprint IS NOT ${keepProofKeyThumbprint}
        RETURNING proof_key_thumbprint AS "proofKeyThumbprint"
      `,
  });

  const trust: AuthConnectDeviceRepository["Service"]["trust"] = (input) =>
    trustRow(input).pipe(Effect.mapError(sqlError("AuthConnectDeviceRepository.trust")));

  const trustFromActiveConnectRequest: AuthConnectDeviceRepository["Service"]["trustFromActiveConnectRequest"] =
    (input) =>
      trustFromActiveConnectRequestRows(input).pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError(sqlError("AuthConnectDeviceRepository.trustFromActiveConnectRequest")),
      );

  const find: AuthConnectDeviceRepository["Service"]["find"] = (proofKeyThumbprint) =>
    findRow({ proofKeyThumbprint }).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(sqlError("AuthConnectDeviceRepository.find")),
    );

  const list: AuthConnectDeviceRepository["Service"]["list"] = () =>
    listRows(undefined).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(sqlError("AuthConnectDeviceRepository.list")),
    );

  const remove: AuthConnectDeviceRepository["Service"]["remove"] = (proofKeyThumbprint) =>
    removeRows({ proofKeyThumbprint }).pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.mapError(sqlError("AuthConnectDeviceRepository.remove")),
    );

  const removeAllExcept: AuthConnectDeviceRepository["Service"]["removeAllExcept"] = (
    keepProofKeyThumbprint,
  ) =>
    removeAllExceptRows({ keepProofKeyThumbprint }).pipe(
      Effect.map((rows) => rows.length),
      Effect.mapError(sqlError("AuthConnectDeviceRepository.removeAllExcept")),
    );

  return {
    trust,
    trustFromActiveConnectRequest,
    find,
    list,
    remove,
    removeAllExcept,
  } satisfies AuthConnectDeviceRepository["Service"];
});

export const layer = Layer.effect(AuthConnectDeviceRepository, make);
