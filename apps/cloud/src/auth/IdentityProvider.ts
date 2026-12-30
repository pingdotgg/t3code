import type { CabriCodeSignInFacts } from "@t3tools/contracts/cabricodeCloud";
import { and, eq, gt, isNull, type SQL, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { importJWK, jwtVerify } from "jose";

import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import {
  jwks,
  oauthAccessToken,
  oauthRefreshToken,
  session,
  user,
} from "../persistence/auth-schema.ts";
import { CLI_OAUTH_CLIENT_ID, SESSION_JWT_AUDIENCE } from "./auth.ts";
import * as AuthService from "./AuthService.ts";
import { isActiveUser } from "./organizations.ts";
import { keptSignInOf, signInOf } from "./orgAccessPolicy.ts";

export interface Identity {
  readonly userId: string;
  /** Null for a credential that outlives sessions: an API key or the CLI's token. */
  readonly session: {
    readonly id: string;
    /** As stored: the user may have left this org since. */
    readonly activeOrganizationId: string | null;
  } | null;
  /** What the sign-in rules of an org are held against. */
  readonly signIn: CabriCodeSignInFacts;
}

type Verified = Effect.Effect<Option.Option<Identity>, CloudDb.CloudDbError>;

/** Each method returns whom a credential belongs to, or none when it is not valid. */
export class IdentityProvider extends Context.Service<
  IdentityProvider,
  {
    /** The short-lived JWT from `/api/auth/token`. OAuth tokens have another audience. */
    readonly verifySessionJwt: (token: string) => Verified;
    /** The session itself, for tokens minted from it: none once it expired or was signed out. */
    readonly findSession: (input: {
      readonly sessionId: string;
      readonly userId: string;
    }) => Verified;
    /** For the relay's client endpoints: a session JWT, a session token, or the CLI's token. */
    readonly verifyClientToken: (token: string) => Verified;
    /** For the orgs and issues API: a session JWT, a session token, or an API key. */
    readonly verifyCloudToken: (token: string) => Verified;
    /** Addresses the account is proven to own. */
    readonly getVerifiedEmails: (
      userId: string,
    ) => Effect.Effect<ReadonlyArray<string>, CloudDb.CloudDbError>;
  }
>()("@cabricode/cloud/auth/IdentityProvider") {}

const SessionClaims = Schema.Struct({ sub: Schema.NonEmptyString, sid: Schema.NonEmptyString });
const decodeSessionClaims = Schema.decodeUnknownOption(SessionClaims);
const decodeKeyId = Schema.decodeUnknownOption(
  Schema.StringFromBase64Url.pipe(
    Schema.decodeTo(Schema.fromJsonString(Schema.Struct({ kid: Schema.NonEmptyString }))),
  ),
);
const decodePublicKey = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

export const layer = Layer.effect(
  IdentityProvider,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const auth = yield* AuthService.AuthService;
    const { publicOrigin } = yield* CloudConfig.CloudConfig;
    const digest = yield* Digest.Digest;

    const querySession = (match: SQL) =>
      db
        .run("find-session", (tx) =>
          tx
            .select({
              userId: session.userId,
              session: {
                id: session.id,
                activeOrganizationId: session.activeOrganizationId,
              },
              signIn: { createdAt: session.createdAt, authMethod: session.authMethod },
            })
            .from(session)
            .innerJoin(user, eq(user.id, session.userId))
            .where(and(match, gt(session.expiresAt, CloudDb.utcNow), isActiveUser))
            .limit(1),
        )
        .pipe(
          Effect.map((rows) =>
            Option.fromNullishOr(rows[0]).pipe(
              Option.map((row): Identity => ({ ...row, signIn: signInOf(row.signIn) })),
            ),
          ),
        );
    const findSession = Effect.fn("IdentityProvider.findSession")(
      (input: { readonly sessionId: string; readonly userId: string }) =>
        querySession(and(eq(session.id, input.sessionId), eq(session.userId, input.userId))!),
    );

    const verifySessionJwt = Effect.fn("IdentityProvider.verifySessionJwt")(function* (
      token: string,
    ) {
      // Not with `auth.api.verifyJWT`, which calls a token invalid when it could not read the keys.
      const header = decodeKeyId(token.split(".")[0]);
      if (Option.isNone(header)) return Option.none<Identity>();
      const [key] = yield* db.run("find-signing-key", (tx) =>
        tx.select({ publicKey: jwks.publicKey }).from(jwks).where(eq(jwks.id, header.value.kid)),
      );
      if (!key) return Option.none<Identity>();
      const payload = yield* Effect.promise(async () => {
        try {
          const publicKey = await importJWK(decodePublicKey(key.publicKey), "EdDSA");
          const verified = await jwtVerify(token, publicKey, {
            issuer: publicOrigin,
            audience: SESSION_JWT_AUDIENCE,
            algorithms: ["EdDSA"],
          });
          return verified.payload;
        } catch {
          return null;
        }
      });
      const claims = decodeSessionClaims(payload);
      if (Option.isNone(claims)) return Option.none<Identity>();
      // Signing out ends the JWTs of that session at once, not when they expire.
      return yield* findSession({ sessionId: claims.value.sid, userId: claims.value.sub });
    });

    const verifyApiKey = Effect.fn("IdentityProvider.verifyApiKey")(function* (key: string) {
      const verified = yield* Effect.tryPromise({
        try: () => auth.api.verifyApiKey({ body: { key } }),
        catch: (cause) => new CloudDb.CloudDbError({ operation: "verify-api-key", cause }),
      });
      const userId = verified.key?.referenceId;
      if (!verified.valid || userId === undefined) return Option.none<Identity>();
      const rows = yield* db.run("find-user", (tx) =>
        tx
          .select({ userId: user.id })
          .from(user)
          .where(and(eq(user.id, userId), isActiveUser))
          .limit(1),
      );
      return Option.fromNullishOr(rows[0]).pipe(
        Option.map((row): Identity => ({
          userId: row.userId,
          session: null,
          signIn: { at: null, method: null },
        })),
      );
    });

    // The CLI requests no resource, so its access tokens are opaque and stored hashed.
    const verifyCliToken = Effect.fn("IdentityProvider.verifyCliToken")(function* (token: string) {
      const hash = yield* digest
        .digest(Digest.sha256, new TextEncoder().encode(token))
        .pipe(Effect.map(Base64Url.encode), Effect.orDie);
      const rows = yield* db.run("find-oauth-token", (tx) =>
        tx
          .select({
            userId: user.id,
            // Of the session it was approved in, which it may outlive. See `cliSignIn.ts`.
            createdAt:
              sql<Date | null>`coalesce(${oauthRefreshToken.authTime}, ${session.createdAt})`.mapWith(
                session.createdAt,
              ),
            authMethod: sql<
              string | null
            >`coalesce(${oauthRefreshToken.referenceId}, ${session.authMethod})`,
          })
          .from(oauthAccessToken)
          .innerJoin(user, eq(user.id, oauthAccessToken.userId))
          .leftJoin(oauthRefreshToken, eq(oauthRefreshToken.id, oauthAccessToken.refreshId))
          .leftJoin(session, eq(session.id, oauthAccessToken.sessionId))
          .where(
            and(
              eq(oauthAccessToken.token, hash),
              eq(oauthAccessToken.clientId, CLI_OAUTH_CLIENT_ID),
              gt(oauthAccessToken.expiresAt, CloudDb.utcNow),
              isNull(oauthAccessToken.revoked),
              isActiveUser,
            ),
          )
          .limit(1),
      );
      return Option.fromNullishOr(rows[0]).pipe(
        Option.map(({ userId, ...signIn }): Identity => ({
          userId,
          session: null,
          signIn: keptSignInOf(signIn),
        })),
      );
    });

    const isJwt = (token: string) => token.split(".").length === 3;
    // Better Auth hands out `token.signature` to bearer clients; the first part is the token.
    const verifySessionToken = (token: string) =>
      querySession(eq(session.token, token.split(".")[0]!));

    return IdentityProvider.of({
      verifySessionJwt,
      findSession,
      verifyClientToken: Effect.fn("IdentityProvider.verifyClientToken")(function* (token) {
        if (isJwt(token)) return yield* verifySessionJwt(token);
        const viaSession = yield* verifySessionToken(token);
        return Option.isSome(viaSession) ? viaSession : yield* verifyCliToken(token);
      }),
      verifyCloudToken: Effect.fn("IdentityProvider.verifyCloudToken")(function* (token) {
        if (isJwt(token)) return yield* verifySessionJwt(token);
        if (token.startsWith("cabri_")) return yield* verifyApiKey(token);
        return yield* verifySessionToken(token);
      }),
      getVerifiedEmails: Effect.fn("IdentityProvider.getVerifiedEmails")(function* (userId) {
        const rows = yield* db.run("find-verified-email", (tx) =>
          tx
            .select({ email: user.email })
            .from(user)
            .where(and(eq(user.id, userId), eq(user.emailVerified, true), isActiveUser)),
        );
        return rows.map(({ email }) => email);
      }),
    });
  }),
);
