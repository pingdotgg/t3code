// What this environment holds for MCP login sync: the newest sealed grant per server, which sign-in
// each came from, the shared sync key, and its own wrap key pair. Keys are only in the secret store,
// and the wrap private key never leaves this environment.
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLoginSyncKeyClaim } from "@t3tools/contracts/environmentHttp";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Base64 from "effect/encoding/Base64";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import type { McpBackupGrant } from "./McpAccountBackup.ts";
import { TrackedSecrets } from "./McpLoginSecrets.ts";
import { generateWrapKeyPair, sha256Hex, wrapPublicKey } from "./McpLoginSyncCrypto.ts";

const WRAP_KEY_SECRET = "mcp-login-sync-wrap-key";
export const SYNC_KEY_SECRET = "mcp-login-sync-key";

export interface McpLoginSyncGrant extends McpBackupGrant {
  /** The environment that sent this version. */
  readonly updatedByEnvironmentId: EnvironmentId;
}

/** A server's login here, apart from the sealed grant. */
export interface McpLoginState {
  /**
   * Set by a sign-out, and when a login that was never shared lapses on a server that has, or had,
   * secrets: a sign-in first shared at `floor` or before it isn't taken back.
   */
  readonly signedOut: boolean;
  /** The newest version seen when signing out; what is shared later goes above it. */
  readonly floor: number;
  readonly signIn:
    | {
        readonly id: string;
        /** None until it is first shared. */
        readonly version: number | undefined;
        readonly at: number;
      }
    | undefined;
  /** What this environment last knew of the server's secrets, to notice one removed here. */
  readonly secrets: TrackedSecrets;
}

const TrackedSecretsJson = Schema.fromJsonString(TrackedSecrets);
const encodeTrackedSecrets = Schema.encodeEffect(TrackedSecretsJson);
const decodeTrackedSecrets = Schema.decodeUnknownEffect(TrackedSecretsJson);

export class McpLoginSyncStoreError extends Schema.TaggedError<McpLoginSyncStoreError>()(
  "McpLoginSyncStoreError",
  {
    operation: Schema.Literals([
      "save",
      "load",
      "remove",
      "login",
      "save-login",
      "pin",
      "pins",
      "sync-key",
      "save-sync-key",
      "wrap-key",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `The MCP login sync store operation '${this.operation}' failed.`;
  }
}

/**
 * What is held for a server. One secret, so the version that decides staleness can never come
 * apart from the bytes it describes; the database row only indexes it and may lag a failed write.
 */
const StoredGrant = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Int,
    revoked: Schema.Boolean,
    sealed: Schema.Uint8ArrayFromBase64,
    updatedByEnvironmentId: EnvironmentId,
  }),
);
const encodeStoredGrant = Schema.encodeEffect(StoredGrant);
const decodeStoredGrant = Schema.decodeUnknownEffect(StoredGrant);

export class McpLoginSyncStore extends Context.Service<
  McpLoginSyncStore,
  {
    /** `stale`, and nothing changes, unless `grant` is newer than what is held. */
    readonly save: (
      grant: McpLoginSyncGrant,
    ) => Effect.Effect<"stored" | "stale", McpLoginSyncStoreError>;
    readonly load: (
      serverKey: string,
    ) => Effect.Effect<Option.Option<McpLoginSyncGrant>, McpLoginSyncStoreError>;
    readonly remove: (serverKey: string) => Effect.Effect<void, McpLoginSyncStoreError>;
    readonly login: (serverKey: string) => Effect.Effect<McpLoginState, McpLoginSyncStoreError>;
    readonly saveLogin: (
      serverKey: string,
      login: McpLoginState,
    ) => Effect.Effect<void, McpLoginSyncStoreError>;
    /** Keeps the wrap public key a linked environment gave over its link. */
    readonly pin: (
      environmentId: EnvironmentId,
      publicKey: Uint8Array,
    ) => Effect.Effect<void, McpLoginSyncStoreError>;
    readonly pins: Effect.Effect<
      ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly publicKey: Uint8Array }>,
      McpLoginSyncStoreError
    >;
    /** A `claim` without a `key`: the key this environment trusts was lost. */
    readonly syncKey: Effect.Effect<
      {
        readonly key: Uint8Array | undefined;
        readonly claim: PeerLoginSyncKeyClaim | undefined;
      },
      McpLoginSyncStoreError
    >;
    readonly saveSyncKey: (
      key: Uint8Array,
      firstUsedAt: number | null,
    ) => Effect.Effect<void, McpLoginSyncStoreError>;
    /** This environment's X25519 key pair, made on first use. */
    readonly wrapKeyPair: Effect.Effect<
      { readonly publicKey: Uint8Array; readonly privateKey: Uint8Array },
      McpLoginSyncStoreError
    >;
  }
>()("t3/mcp/loginSync/McpLoginSyncStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const digest = yield* Digest.Digest;
  const lock = yield* Semaphore.make(1);

  // A server key can be too long for a file name, so the secret is named by its digest.
  const secretName = (serverKey: string) =>
    digest.digest(Digest.sha256, new TextEncoder().encode(serverKey)).pipe(
      Effect.orDie,
      Effect.map((bytes) => `mcp-login-sync-grant-${Hex.encode(bytes)}`),
    );

  const read = Effect.fnUntraced(function* (serverKey: string) {
    const stored = yield* secrets.get(yield* secretName(serverKey));
    if (Option.isNone(stored)) return Option.none<McpLoginSyncGrant>();
    const record = yield* decodeStoredGrant(new TextDecoder().decode(stored.value));
    return Option.some<McpLoginSyncGrant>({ serverKey, ...record });
  });

  const save: McpLoginSyncStore["Service"]["save"] = Effect.fn("McpLoginSyncStore.save")(
    function* (grant) {
      const held = yield* read(grant.serverKey);
      if (Option.isSome(held) && held.value.version >= grant.version) return "stale" as const;
      const record = yield* encodeStoredGrant({
        version: grant.version,
        revoked: grant.revoked,
        sealed: grant.sealed,
        updatedByEnvironmentId: grant.updatedByEnvironmentId,
      });
      yield* secrets.set(yield* secretName(grant.serverKey), new TextEncoder().encode(record));
      yield* sql`
        INSERT INTO mcp_login_sync_grants (server_key, version, updated_by_environment_id)
        VALUES (${grant.serverKey}, ${grant.version}, ${grant.updatedByEnvironmentId})
        ON CONFLICT (server_key) DO UPDATE SET
          version = excluded.version,
          updated_by_environment_id = excluded.updated_by_environment_id
      `;
      return "stored" as const;
    },
    lock.withPermits(1),
    Effect.mapError((cause) => new McpLoginSyncStoreError({ operation: "save", cause })),
  );

  const load: McpLoginSyncStore["Service"]["load"] = Effect.fn("McpLoginSyncStore.load")(
    read,
    lock.withPermits(1),
    Effect.mapError((cause) => new McpLoginSyncStoreError({ operation: "load", cause })),
  );

  const wrapKeyPair: McpLoginSyncStore["Service"]["wrapKeyPair"] = Effect.gen(function* () {
    const stored = yield* secrets.get(WRAP_KEY_SECRET);
    if (Option.isSome(stored)) {
      return { publicKey: wrapPublicKey(stored.value), privateKey: stored.value };
    }
    const pair = generateWrapKeyPair();
    // `create`, never `set`: a key peers have pinned must not be replaced.
    yield* secrets.create(WRAP_KEY_SECRET, pair.privateKey);
    return pair;
  }).pipe(
    lock.withPermits(1),
    Effect.mapError((cause) => new McpLoginSyncStoreError({ operation: "wrap-key", cause })),
    Effect.withSpan("McpLoginSyncStore.wrapKeyPair"),
  );

  const locked =
    (operation: McpLoginSyncStoreError["operation"]) =>
    <A, E>(effect: Effect.Effect<A, E>) =>
      effect.pipe(
        lock.withPermits(1),
        Effect.mapError((cause) => new McpLoginSyncStoreError({ operation, cause })),
      );

  const remove: McpLoginSyncStore["Service"]["remove"] = Effect.fn("McpLoginSyncStore.remove")(
    function* (serverKey) {
      yield* secrets.remove(yield* secretName(serverKey));
      yield* sql`DELETE FROM mcp_login_sync_grants WHERE server_key = ${serverKey}`;
    },
    locked("remove"),
  );

  const login: McpLoginSyncStore["Service"]["login"] = Effect.fn("McpLoginSyncStore.login")(
    function* (serverKey) {
      const [row] = yield* sql<{
        readonly signedOut: number;
        readonly floor: number;
        readonly id: string | null;
        readonly version: number | null;
        readonly at: number | null;
        readonly secrets: string;
      }>`
        SELECT signed_out AS "signedOut", floor_version AS "floor", sign_in_id AS "id",
          sign_in_version AS "version", signed_in_at AS "at", secrets
        FROM mcp_login_sync_logins WHERE server_key = ${serverKey}
      `;
      return {
        signedOut: row?.signedOut === 1,
        floor: row?.floor ?? 0,
        signIn:
          row === undefined || row.id === null || row.at === null
            ? undefined
            : { id: row.id, version: row.version ?? undefined, at: row.at },
        secrets: row === undefined ? {} : yield* decodeTrackedSecrets(row.secrets),
      };
    },
    locked("login"),
  );

  const saveLogin: McpLoginSyncStore["Service"]["saveLogin"] = Effect.fn(
    "McpLoginSyncStore.saveLogin",
  )(function* (serverKey, { signedOut, floor, signIn, secrets }) {
    yield* sql`
        INSERT INTO mcp_login_sync_logins
          (server_key, signed_out, floor_version, sign_in_id, sign_in_version, signed_in_at,
            secrets)
        VALUES (${serverKey}, ${signedOut ? 1 : 0}, ${floor}, ${signIn?.id ?? null},
          ${signIn?.version ?? null}, ${signIn?.at ?? null},
          ${yield* encodeTrackedSecrets(secrets)})
        ON CONFLICT (server_key) DO UPDATE SET
          signed_out = excluded.signed_out,
          floor_version = excluded.floor_version,
          sign_in_id = excluded.sign_in_id,
          sign_in_version = excluded.sign_in_version,
          signed_in_at = excluded.signed_in_at,
          secrets = excluded.secrets
      `;
  }, locked("save-login"));

  const pin: McpLoginSyncStore["Service"]["pin"] = Effect.fn("McpLoginSyncStore.pin")(function* (
    environmentId,
    publicKey,
  ) {
    yield* sql`
        INSERT INTO mcp_login_sync_peers (environment_id, wrap_public_key)
        VALUES (${environmentId}, ${Base64.encode(publicKey)})
        ON CONFLICT (environment_id) DO UPDATE SET wrap_public_key = excluded.wrap_public_key
      `;
  }, locked("pin"));

  const pins: McpLoginSyncStore["Service"]["pins"] = Effect.gen(function* () {
    const rows = yield* sql<{ readonly environmentId: string; readonly publicKey: string }>`
      SELECT environment_id AS "environmentId", wrap_public_key AS "publicKey"
      FROM mcp_login_sync_peers ORDER BY environment_id
    `;
    return yield* Effect.forEach(rows, (row) =>
      Effect.fromResult(Base64.decode(row.publicKey)).pipe(
        Effect.map((publicKey) => ({
          environmentId: EnvironmentId.make(row.environmentId),
          publicKey,
        })),
      ),
    );
  }).pipe(locked("pins"), Effect.withSpan("McpLoginSyncStore.pins"));

  const syncKey: McpLoginSyncStore["Service"]["syncKey"] = Effect.gen(function* () {
    const stored = Option.getOrUndefined(yield* secrets.get(SYNC_KEY_SECRET));
    const keyId = stored && sha256Hex(stored);
    const [row] = yield* sql<PeerLoginSyncKeyClaim>`
      SELECT key_id AS "keyId", first_used_at AS "firstUsedAt" FROM mcp_login_sync_key
    `;
    // The key is written before its row. Without a row it is new and unused; under another key's
    // row its adoption was cut short, and it counts as lost until it is adopted again.
    const claim = row ?? (keyId === undefined ? undefined : { keyId, firstUsedAt: null });
    return { key: claim?.keyId === keyId ? stored : undefined, claim };
  }).pipe(locked("sync-key"), Effect.withSpan("McpLoginSyncStore.syncKey"));

  const saveSyncKey: McpLoginSyncStore["Service"]["saveSyncKey"] = Effect.fn(
    "McpLoginSyncStore.saveSyncKey",
  )(function* (key, firstUsedAt) {
    yield* secrets.set(SYNC_KEY_SECRET, key);
    yield* sql`
        INSERT INTO mcp_login_sync_key (id, key_id, first_used_at)
        VALUES (1, ${sha256Hex(key)}, ${firstUsedAt})
        ON CONFLICT (id) DO UPDATE SET
          key_id = excluded.key_id,
          first_used_at = excluded.first_used_at
      `;
  }, locked("save-sync-key"));

  return McpLoginSyncStore.of({
    save,
    load,
    remove,
    login,
    saveLogin,
    pin,
    pins,
    syncKey,
    saveSyncKey,
    wrapKeyPair,
  });
});

export const layer = Layer.effect(McpLoginSyncStore, make);
