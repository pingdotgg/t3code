import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { and, eq, inArray, isNull, lt, ne, notExists } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";

import * as PermissionOutbox from "../activity/PermissionOutbox.ts";
import * as RelayDb from "../db.ts";
import {
  relayActivityAccounts,
  relayEnvironmentCredentials,
  relayEnvironmentLinks,
} from "../persistence/schema.ts";
import { PLAN_SEPARATELY } from "../persistence/planSeparately.ts";

export class EnvironmentCredentialCreatePersistenceError extends Schema.TaggedError<EnvironmentCredentialCreatePersistenceError>()(
  "EnvironmentCredentialCreatePersistenceError",
  {
    stage: Schema.Literals([
      "generate-credential",
      "hash-token",
      "insert-credential",
      "revoke-previous-credentials",
    ]),
    environmentId: Schema.String,
    credentialId: Schema.optionalKey(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Environment credential creation failed during '${this.stage}' for environment '${this.environmentId}'${this.credentialId === undefined ? "" : `, credential '${this.credentialId}'`}`;
  }
}

export class EnvironmentCredentialAuthenticatePersistenceError extends Schema.TaggedError<EnvironmentCredentialAuthenticatePersistenceError>()(
  "EnvironmentCredentialAuthenticatePersistenceError",
  {
    stage: Schema.Literals(["hash-token", "lookup-credential"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Environment credential authentication failed during '${this.stage}'`;
  }
}

export class EnvironmentCredentialRevokePersistenceError extends Schema.TaggedError<EnvironmentCredentialRevokePersistenceError>()(
  "EnvironmentCredentialRevokePersistenceError",
  {
    environmentId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to revoke credentials for environment '${this.environmentId}'`;
  }
}

export class EnvironmentCredentialPrunePersistenceError extends Schema.TaggedError<EnvironmentCredentialPrunePersistenceError>()(
  "EnvironmentCredentialPrunePersistenceError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to prune revoked environment credentials";
  }
}

export const REVOKED_ENVIRONMENT_CREDENTIAL_RETENTION_DAYS = 30;
const ENVIRONMENT_CREDENTIAL_PRUNE_BATCH_SIZE = 1_000;

export interface EnvironmentCredentialPrincipal {
  readonly credentialId: string;
  readonly environmentId: string;
  readonly environmentPublicKey: string;
  /** The account the environment is linked to, and who sends its activity. */
  readonly userId: string;
  readonly sender: "postgres" | "object";
  /** The account's object already gets copies of its permissions. */
  readonly isCopied: boolean;
  /** Every link issues a new credential, so this is also when the account got the machine. */
  readonly linkedAt: string;
}

/** The principal of the current request, for handlers that need more than the shared contract. */
export const CurrentEnvironmentCredential =
  Context.Reference<EnvironmentCredentialPrincipal | null>(
    "t3code-relay/environments/EnvironmentCredentials/CurrentEnvironmentCredential",
    { defaultValue: () => null },
  );

export class EnvironmentCredentials extends Context.Service<
  EnvironmentCredentials,
  {
    readonly create: (input: {
      readonly environmentId: string;
      readonly environmentPublicKey: string;
    }) => Effect.Effect<string, EnvironmentCredentialCreatePersistenceError>;
    readonly authenticate: (
      token: string,
      /** Asks Postgres even if this isolate accepted the credential a moment ago. */
      options?: { readonly fresh?: boolean },
    ) => Effect.Effect<
      Option.Option<EnvironmentCredentialPrincipal>,
      EnvironmentCredentialAuthenticatePersistenceError
    >;
    readonly revokeForEnvironmentPublicKey: (input: {
      readonly environmentId: string;
      readonly environmentPublicKey: string;
    }) => Effect.Effect<boolean, EnvironmentCredentialRevokePersistenceError>;
    /** Deletes credentials revoked before the retention period; returns how many were removed. */
    readonly pruneRevoked: Effect.Effect<number, EnvironmentCredentialPrunePersistenceError>;
  }
>()("t3code-relay/environments/EnvironmentCredentials") {}

/** Per-isolate TTL cache keyed by credential hash; Maps iterate in insertion order, so a full cache drops its oldest entry. */
function makeIsolateCache<A>(ttlMs: number, limit: number) {
  const entries = new Map<string, { readonly value: A; readonly expiresAt: number }>();
  return {
    get: (key: string, nowMs: number): A | undefined => {
      const entry = entries.get(key);
      if (entry === undefined) return undefined;
      if (entry.expiresAt > nowMs) return entry.value;
      entries.delete(key);
      return undefined;
    },
    set: (key: string, value: A, nowMs: number) => {
      entries.delete(key);
      if (entries.size >= limit) {
        const oldest = entries.keys().next();
        if (!oldest.done) entries.delete(oldest.value);
      }
      entries.set(key, { value, expiresAt: nowMs + ttlMs });
    },
    clear: () => entries.clear(),
  };
}

// A rejected credential never authenticates again: relinking issues a new credential and revokes
// the old one. Revoked hosts retry every thread every minute, so remembering the rejection keeps
// that traffic off Postgres.
const isolateRejectedCredentials = makeIsolateCache<true>(10 * 60_000, 10_000);
// Every host request authenticates; a short positive cache means a revoked credential keeps working
// in an isolate for at most this long after revocation.
const ACCEPTED_CREDENTIAL_TTL_MS = 30_000;
const isolateAcceptedCredentials = makeIsolateCache<EnvironmentCredentialPrincipal>(
  ACCEPTED_CREDENTIAL_TTL_MS,
  10_000,
);

export function __resetCredentialCachesForTest(): void {
  isolateRejectedCredentials.clear();
  isolateAcceptedCredentials.clear();
}

/** Tells a host's credential from an account token. */
export const ENVIRONMENT_CREDENTIAL_PREFIX = "t3env_";

/** The account of the credential's active link. Without one, the credential is worth nothing. */
const ownerOfCredential = new QueryBuilder()
  .select({ userId: relayEnvironmentLinks.userId, mode: relayActivityAccounts.mode })
  .from(relayEnvironmentLinks)
  .leftJoin(relayActivityAccounts, eq(relayActivityAccounts.userId, relayEnvironmentLinks.userId))
  .where(
    and(
      eq(relayEnvironmentLinks.environmentId, relayEnvironmentCredentials.environmentId),
      eq(
        relayEnvironmentLinks.environmentPublicKey,
        relayEnvironmentCredentials.environmentPublicKey,
      ),
      isNull(relayEnvironmentLinks.revokedAt),
    ),
  )
  .offset(PLAN_SEPARATELY)
  .as("owner");

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const hashToken = (token: string) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(token))
      .pipe(Effect.map(Base64Url.encode));
  const randomTokenPart = (segments: number) =>
    Effect.map(Effect.all(Array.from({ length: segments }, () => random.uuidV4())), (values) =>
      values.join("").replaceAll("-", ""),
    );
  const makeCredential = Effect.fnUntraced(function* () {
    const credentialId = yield* randomTokenPart(2);
    const secret = yield* randomTokenPart(3);
    return {
      credentialId,
      token: `${ENVIRONMENT_CREDENTIAL_PREFIX}${credentialId}_${secret}`,
    };
  });

  return EnvironmentCredentials.of({
    create: Effect.fn("relay.environment_credentials.create")(function* (input) {
      yield* Effect.annotateCurrentSpan({ "relay.environment_id": input.environmentId });
      const credential = yield* makeCredential().pipe(
        Effect.mapError(
          (cause) =>
            new EnvironmentCredentialCreatePersistenceError({
              stage: "generate-credential",
              environmentId: input.environmentId,
              cause,
            }),
        ),
      );
      const credentialHash = yield* hashToken(credential.token).pipe(
        Effect.mapError(
          (cause) =>
            new EnvironmentCredentialCreatePersistenceError({
              stage: "hash-token",
              environmentId: input.environmentId,
              credentialId: credential.credentialId,
              cause,
            }),
        ),
      );
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* db
        .insert(relayEnvironmentCredentials)
        .values({
          credentialId: credential.credentialId,
          environmentId: input.environmentId,
          environmentPublicKey: input.environmentPublicKey,
          credentialHash,
          revokedAt: null,
          createdAt: now,
          updatedAt: now,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new EnvironmentCredentialCreatePersistenceError({
                stage: "insert-credential",
                environmentId: input.environmentId,
                credentialId: credential.credentialId,
                cause,
              }),
          ),
        );
      yield* db
        .update(relayEnvironmentCredentials)
        .set({
          revokedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(relayEnvironmentCredentials.environmentId, input.environmentId),
            eq(relayEnvironmentCredentials.environmentPublicKey, input.environmentPublicKey),
            ne(relayEnvironmentCredentials.credentialId, credential.credentialId),
            isNull(relayEnvironmentCredentials.revokedAt),
          ),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new EnvironmentCredentialCreatePersistenceError({
                stage: "revoke-previous-credentials",
                environmentId: input.environmentId,
                credentialId: credential.credentialId,
                cause,
              }),
          ),
        );
      return credential.token;
    }),

    authenticate: Effect.fn("relay.environment_credentials.authenticate")(
      function* (token, options) {
        const credentialHash = yield* hashToken(token).pipe(
          Effect.mapError(
            (cause) =>
              new EnvironmentCredentialAuthenticatePersistenceError({
                stage: "hash-token",
                cause,
              }),
          ),
        );
        const nowMs = yield* Clock.currentTimeMillis;
        if (isolateRejectedCredentials.get(credentialHash, nowMs)) {
          yield* Effect.annotateCurrentSpan({ "relay.auth.rejected_credential_cached": true });
          return Option.none();
        }
        const accepted = isolateAcceptedCredentials.get(credentialHash, nowMs);
        if (accepted !== undefined && options?.fresh !== true) {
          yield* Effect.annotateCurrentSpan({
            "relay.auth.accepted_credential_cached": true,
            "relay.environment_id": accepted.environmentId,
          });
          return Option.some(accepted);
        }
        const rows = yield* db
          .select({
            credentialId: relayEnvironmentCredentials.credentialId,
            environmentId: relayEnvironmentCredentials.environmentId,
            environmentPublicKey: relayEnvironmentCredentials.environmentPublicKey,
            linkedAt: relayEnvironmentCredentials.createdAt,
            userId: ownerOfCredential.userId,
            mode: ownerOfCredential.mode,
          })
          .from(relayEnvironmentCredentials)
          .crossJoinLateral(ownerOfCredential)
          .where(
            and(
              eq(relayEnvironmentCredentials.credentialHash, credentialHash),
              isNull(relayEnvironmentCredentials.revokedAt),
            ),
          )
          .limit(1)
          .pipe(
            Effect.mapError(
              (cause) =>
                new EnvironmentCredentialAuthenticatePersistenceError({
                  stage: "lookup-credential",
                  cause,
                }),
            ),
          );
        const row = rows[0];
        if (!row) {
          isolateRejectedCredentials.set(credentialHash, true, nowMs);
          return Option.none();
        }
        yield* Effect.annotateCurrentSpan({ "relay.environment_id": row.environmentId });
        const principal: EnvironmentCredentialPrincipal = {
          credentialId: row.credentialId,
          environmentId: row.environmentId,
          environmentPublicKey: row.environmentPublicKey,
          userId: row.userId,
          linkedAt: row.linkedAt,
          sender: PermissionOutbox.isSentByObject(row.mode) ? "object" : "postgres",
          isCopied: row.mode !== null && row.mode !== "off",
        };
        isolateAcceptedCredentials.set(credentialHash, principal, nowMs);
        return Option.some(principal);
      },
    ),

    revokeForEnvironmentPublicKey: Effect.fn(
      "relay.environment_credentials.revoke_for_environment_public_key",
    )(function* (input) {
      yield* Effect.annotateCurrentSpan({ "relay.environment_id": input.environmentId });
      const revokedAt = DateTime.formatIso(yield* DateTime.now);
      const rows = yield* db
        .update(relayEnvironmentCredentials)
        .set({
          revokedAt,
          updatedAt: revokedAt,
        })
        .where(
          and(
            eq(relayEnvironmentCredentials.environmentId, input.environmentId),
            eq(relayEnvironmentCredentials.environmentPublicKey, input.environmentPublicKey),
            isNull(relayEnvironmentCredentials.revokedAt),
            notExists(
              new QueryBuilder()
                .select({ userId: relayEnvironmentLinks.userId })
                .from(relayEnvironmentLinks)
                .where(
                  and(
                    eq(relayEnvironmentLinks.environmentId, input.environmentId),
                    eq(relayEnvironmentLinks.environmentPublicKey, input.environmentPublicKey),
                    isNull(relayEnvironmentLinks.revokedAt),
                  ),
                ),
            ),
          ),
        )
        .returning({
          credentialId: relayEnvironmentCredentials.credentialId,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new EnvironmentCredentialRevokePersistenceError({
                environmentId: input.environmentId,
                cause,
              }),
          ),
        );
      return rows.length > 0;
    }),

    pruneRevoked: Effect.gen(function* () {
      const before = DateTime.formatIso(
        DateTime.subtract(yield* DateTime.now, {
          days: REVOKED_ENVIRONMENT_CREDENTIAL_RETENTION_DAYS,
        }),
      );
      yield* Effect.annotateCurrentSpan({ "relay.environment_credentials_prune.before": before });
      const deleted = yield* db
        .delete(relayEnvironmentCredentials)
        .where(
          inArray(
            relayEnvironmentCredentials.credentialId,
            new QueryBuilder()
              .select({ credentialId: relayEnvironmentCredentials.credentialId })
              .from(relayEnvironmentCredentials)
              .where(lt(relayEnvironmentCredentials.revokedAt, before))
              .limit(ENVIRONMENT_CREDENTIAL_PRUNE_BATCH_SIZE),
          ),
        )
        .returning({ credentialId: relayEnvironmentCredentials.credentialId });
      yield* Effect.annotateCurrentSpan({
        "relay.environment_credentials_prune.deleted": deleted.length,
      });
      return deleted.length;
    }).pipe(
      Effect.mapError((cause) => new EnvironmentCredentialPrunePersistenceError({ cause })),
      Effect.withSpan("relay.environment_credentials.prune_revoked"),
    ),
  });
});

export const layer = Layer.effect(EnvironmentCredentials, make);
