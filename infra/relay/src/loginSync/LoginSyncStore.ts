// Account backup for MCP logins. Everything stored here is sealed or wrapped on an environment;
// the relay has no key for it. Rows belong to the account the calling environment is linked to.
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  RelayLoginSyncGrant,
  RelayLoginSyncGrantRecord,
  RelayLoginSyncWrappedKeysRequest,
} from "@t3tools/contracts/relay";
import { and, eq, isNull, lt, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as RelayDb from "../db.ts";
import {
  relayEnvironmentLinks,
  relayLoginSyncGrants,
  relayLoginSyncWrapKeys,
} from "../persistence/schema.ts";

export class LoginSyncNotLinked extends Schema.TaggedError<LoginSyncNotLinked>()(
  "LoginSyncNotLinked",
  { environmentId: Schema.String },
) {
  override get message(): string {
    return `Environment '${this.environmentId}' is not linked to an account.`;
  }
}

export class LoginSyncPersistenceError extends Schema.TaggedError<LoginSyncPersistenceError>()(
  "LoginSyncPersistenceError",
  {
    operation: Schema.Literals([
      "put-wrap-key",
      "put-wrapped-keys",
      "get-wrapped-key",
      "put-grant",
      "get-grant",
    ]),
    environmentId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Login sync '${this.operation}' failed for environment '${this.environmentId}'.`;
  }
}

/** The identity an environment credential proves. */
interface Environment {
  readonly environmentId: string;
  readonly environmentPublicKey: string;
}

type LoginSyncError = LoginSyncNotLinked | LoginSyncPersistenceError;

export class LoginSyncStore extends Context.Service<
  LoginSyncStore,
  {
    /** A changed public key drops the wrap made for the old one. */
    readonly putWrapKey: (
      environment: Environment,
      publicKey: string,
    ) => Effect.Effect<void, LoginSyncError>;
    /** Returns the environments stored: those that have published a wrap key. */
    readonly putWrappedKeys: (
      environment: Environment,
      wraps: (typeof RelayLoginSyncWrappedKeysRequest.Type)["wraps"],
    ) => Effect.Effect<ReadonlyArray<EnvironmentId>, LoginSyncError>;
    readonly getWrappedKey: (
      environment: Environment,
    ) => Effect.Effect<string | null, LoginSyncError>;
    /** False, changing nothing, unless `version` is greater than the stored one. */
    readonly putGrant: (
      environment: Environment,
      grant: RelayLoginSyncGrant,
    ) => Effect.Effect<boolean, LoginSyncError>;
    readonly getGrant: (
      environment: Environment,
      serverKey: string,
    ) => Effect.Effect<RelayLoginSyncGrantRecord | null, LoginSyncError>;
  }
>()("t3code-relay/loginSync/LoginSyncStore") {}

const isLoginSyncNotLinked = Schema.is(LoginSyncNotLinked);

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const transactions = yield* RelayDb.RelayTransactions;

  // Linking revokes other accounts' links for the same proven identity, so at most one is active.
  const accountFor = Effect.fnUntraced(function* (environment: Environment) {
    const [link] = yield* db
      .select({ userId: relayEnvironmentLinks.userId })
      .from(relayEnvironmentLinks)
      .where(
        and(
          eq(relayEnvironmentLinks.environmentId, environment.environmentId),
          eq(relayEnvironmentLinks.environmentPublicKey, environment.environmentPublicKey),
          isNull(relayEnvironmentLinks.revokedAt),
        ),
      )
      .limit(1);
    if (!link) {
      return yield* new LoginSyncNotLinked({ environmentId: environment.environmentId });
    }
    return link.userId;
  });

  const mapError =
    (operation: LoginSyncPersistenceError["operation"], environment: Environment) =>
    (cause: unknown): LoginSyncError =>
      isLoginSyncNotLinked(cause)
        ? cause
        : new LoginSyncPersistenceError({
            operation,
            environmentId: environment.environmentId,
            cause,
          });

  // Linking and account deletion take this lock too, so a write cannot land under an account the
  // environment just left, or recreate rows a deletion is removing.
  const write = <A, E>(environment: Environment, run: (userId: string) => Effect.Effect<A, E>) =>
    transactions.withTransaction(
      Effect.gen(function* () {
        yield* db.execute(
          sql`select pg_advisory_xact_lock(hashtext(${environment.environmentId}), hashtext(${environment.environmentPublicKey}))`,
        );
        return yield* run(yield* accountFor(environment));
      }),
    );

  return LoginSyncStore.of({
    putWrapKey: Effect.fn("relay.login_sync.put_wrap_key")(function* (environment, publicKey) {
      yield* write(environment, (userId) =>
        db
          .insert(relayLoginSyncWrapKeys)
          .values({ userId, environmentId: environment.environmentId, publicKey })
          .onConflictDoUpdate({
            target: [relayLoginSyncWrapKeys.userId, relayLoginSyncWrapKeys.environmentId],
            set: {
              publicKey,
              wrappedKey: sql`case when ${relayLoginSyncWrapKeys.publicKey} = excluded.public_key then ${relayLoginSyncWrapKeys.wrappedKey} end`,
            },
          }),
      ).pipe(Effect.mapError(mapError("put-wrap-key", environment)));
    }),

    putWrappedKeys: Effect.fn("relay.login_sync.put_wrapped_keys")(function* (environment, wraps) {
      return yield* write(environment, (userId) =>
        Effect.filter(wraps, (wrap) =>
          db
            .update(relayLoginSyncWrapKeys)
            .set({ wrappedKey: wrap.wrappedKey })
            .where(
              and(
                eq(relayLoginSyncWrapKeys.userId, userId),
                eq(relayLoginSyncWrapKeys.environmentId, wrap.environmentId),
              ),
            )
            .returning({ environmentId: relayLoginSyncWrapKeys.environmentId })
            .pipe(Effect.map((rows) => rows.length > 0)),
        ).pipe(Effect.map((stored) => stored.map((wrap) => wrap.environmentId))),
      ).pipe(Effect.mapError(mapError("put-wrapped-keys", environment)));
    }),

    getWrappedKey: Effect.fn("relay.login_sync.get_wrapped_key")(function* (environment) {
      return yield* Effect.gen(function* () {
        const userId = yield* accountFor(environment);
        const [row] = yield* db
          .select({ wrappedKey: relayLoginSyncWrapKeys.wrappedKey })
          .from(relayLoginSyncWrapKeys)
          .where(
            and(
              eq(relayLoginSyncWrapKeys.userId, userId),
              eq(relayLoginSyncWrapKeys.environmentId, environment.environmentId),
            ),
          )
          .limit(1);
        return row?.wrappedKey ?? null;
      }).pipe(Effect.mapError(mapError("get-wrapped-key", environment)));
    }),

    putGrant: Effect.fn("relay.login_sync.put_grant")(function* (environment, grant) {
      const row = {
        version: grant.version,
        environmentId: environment.environmentId,
        ciphertext: grant.ciphertext,
        revoked: grant.revoked,
        updatedAt: DateTime.formatIso(yield* DateTime.now),
      };
      return yield* write(environment, (userId) =>
        db
          .insert(relayLoginSyncGrants)
          .values({ userId, serverKey: grant.serverKey, ...row })
          // The version check is part of the upsert, so two uploads cannot both pass it.
          .onConflictDoUpdate({
            target: [relayLoginSyncGrants.userId, relayLoginSyncGrants.serverKey],
            set: row,
            setWhere: lt(relayLoginSyncGrants.version, grant.version),
          })
          .returning({ version: relayLoginSyncGrants.version })
          .pipe(Effect.map((rows) => rows.length > 0)),
      ).pipe(Effect.mapError(mapError("put-grant", environment)));
    }),

    getGrant: Effect.fn("relay.login_sync.get_grant")(function* (environment, serverKey) {
      return yield* Effect.gen(function* () {
        const userId = yield* accountFor(environment);
        const [row] = yield* db
          .select({
            serverKey: relayLoginSyncGrants.serverKey,
            version: relayLoginSyncGrants.version,
            environmentId: relayLoginSyncGrants.environmentId,
            ciphertext: relayLoginSyncGrants.ciphertext,
            revoked: relayLoginSyncGrants.revoked,
            updatedAt: relayLoginSyncGrants.updatedAt,
          })
          .from(relayLoginSyncGrants)
          .where(
            and(
              eq(relayLoginSyncGrants.userId, userId),
              eq(relayLoginSyncGrants.serverKey, serverKey),
            ),
          )
          .limit(1);
        return row
          ? {
              ...row,
              environmentId: row.environmentId as RelayLoginSyncGrantRecord["environmentId"],
            }
          : null;
      }).pipe(Effect.mapError(mapError("get-grant", environment)));
    }),
  });
});

export const layer = Layer.effect(LoginSyncStore, make);
