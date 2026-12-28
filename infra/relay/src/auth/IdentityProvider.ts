import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Jwks from "effect/jose/Jwks";
import * as Jwt from "effect/jose/Jwt";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as RelayConfiguration from "../Config.ts";
import * as ClerkHttpClient from "./ClerkHttpClient.ts";

export class IdentityProviderError extends Schema.TaggedError<IdentityProviderError>()(
  "IdentityProviderError",
  {
    operation: Schema.Literals([
      "verify_session_token",
      "verify_oauth_token",
      "get_user",
      "find_users",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Identity provider ${this.operation} failed`;
  }
}

export interface IdentityUserEmails {
  readonly primaryEmail: string | null;
  readonly verifiedEmails: ReadonlyArray<string>;
}

export class IdentityProvider extends Context.Service<
  IdentityProvider,
  {
    readonly verifySessionToken: (
      token: string,
    ) => Effect.Effect<{ readonly sub?: string; readonly aud?: unknown }, IdentityProviderError>;
    readonly verifyOAuthToken: (
      token: string,
    ) => Effect.Effect<{ readonly sub: string }, IdentityProviderError>;
    readonly getUserEmails: (
      userId: string,
    ) => Effect.Effect<IdentityUserEmails, IdentityProviderError>;
    /** The accounts that have verified this address. */
    readonly findUserIdsByEmail: (
      email: string,
    ) => Effect.Effect<ReadonlyArray<string>, IdentityProviderError>;
  }
>()("t3code-relay/auth/IdentityProvider") {}

const KEY_SET_TTL_MS = 5 * 60_000;
const UNKNOWN_KEY_REFETCH_MS = 30_000;
const CLOCK_TOLERANCE_MS = 5_000;

// Clerk signs every token kind with the same keys; this header says what a token is for.
const SESSION_TOKEN_CATEGORIES: ReadonlyArray<unknown> = [
  "cl_B7d4PD111AAA", // session token
  "cl_B7d4PD222AAA", // JWT template
];
const SESSION_TOKEN_TYPES: ReadonlyArray<string | undefined> = ["JWT", undefined];
const OAUTH_TOKEN_TYPES: ReadonlyArray<string | undefined> = ["at+jwt", "application/at+jwt"];
const OPAQUE_OAUTH_TOKEN_PREFIX = "oat_";
const MACHINE_SUBJECT_PREFIX = "mch_";

const TokenClaims = Schema.Struct({
  sub: Schema.NonEmptyString,
  iat: Schema.optionalKey(Schema.Finite),
  aud: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
});

const ClerkOAuthToken = Schema.Struct({
  subject: Schema.String,
  revoked: Schema.Boolean,
  expired: Schema.Boolean,
});

const ClerkUser = Schema.Struct({
  primary_email_address_id: Schema.NullOr(Schema.String),
  email_addresses: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      email_address: Schema.String,
      verification: Schema.NullOr(Schema.Struct({ status: Schema.String })),
    }),
  ),
});

const ClerkUserWithId = Schema.Struct({ ...ClerkUser.fields, id: Schema.String });

class ClerkTokenRejected extends Schema.TaggedError<ClerkTokenRejected>()("ClerkTokenRejected", {
  reason: Schema.Literals([
    "wrong_type",
    "unknown_key",
    "issued_in_future",
    "machine_token",
    "inactive",
  ]),
}) {
  override get message(): string {
    return `Clerk token rejected: ${this.reason}`;
  }
}

// The Worker builds its layers for every request, so a cache inside the layer would never hit.
// Requests share only finished key sets: one waiting on another's fetch hangs if that one is dropped.
let isolateKeySet: { readonly keySet: Jwks.KeySet; readonly fetchedAt: number } | undefined;

export function __resetKeySetCacheForTest(): void {
  isolateKeySet = undefined;
}

const makeClerk = Effect.gen(function* () {
  const config = yield* RelayConfiguration.RelayConfiguration;
  const signature = yield* Signature.Signature;
  const clerk = (yield* ClerkHttpClient.ClerkHttpClient).pipe(
    HttpClient.retryTransient({ times: 2 }),
  );

  const loadKeySet = Effect.fn("IdentityProvider.loadKeySet")(function* (kid: string) {
    const now = yield* Clock.currentTimeMillis;
    if (isolateKeySet) {
      const age = now - isolateKeySet.fetchedAt;
      const known = isolateKeySet.keySet.keys.some((key) => key.kid === kid);
      if (age < (known ? KEY_SET_TTL_MS : UNKNOWN_KEY_REFETCH_MS)) return isolateKeySet.keySet;
    }
    const keySet = yield* clerk
      .get("/v1/jwks")
      .pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(Jwks.KeySet)),
        Effect.timeout("10 seconds"),
      );
    isolateKeySet = { keySet, fetchedAt: now };
    return keySet;
  });

  const verifyJwt = Effect.fnUntraced(function* (
    token: string,
    types: ReadonlyArray<string | undefined>,
    audience?: string,
  ) {
    const { protectedHeader } = yield* Jwt.decodeUnverified(token);
    if (!types.includes(protectedHeader.typ)) {
      return yield* new ClerkTokenRejected({ reason: "wrong_type" });
    }
    if (protectedHeader.kid === undefined) {
      return yield* new ClerkTokenRejected({ reason: "unknown_key" });
    }
    const keySet = yield* loadKeySet(protectedHeader.kid);
    const verified = yield* Jwt.verifyWithKeySet(TokenClaims, token, {
      audience,
      algorithms: ["RS256"],
      requiredClaims: ["sub", "exp"],
      clockTolerance: CLOCK_TOLERANCE_MS,
    }).pipe(
      Effect.provideServiceEffect(Jwks.Jwks, Jwks.makeLocal(keySet)),
      Effect.provideService(Signature.Signature, signature),
    );
    const latestIssue = (yield* Clock.currentTimeMillis) + CLOCK_TOLERANCE_MS;
    if (verified.claims.iat !== undefined && verified.claims.iat * 1000 > latestIssue) {
      return yield* new ClerkTokenRejected({ reason: "issued_in_future" });
    }
    return verified;
  });

  const verifyOpaqueOAuthToken = Effect.fnUntraced(function* (token: string) {
    const verified = yield* HttpClientRequest.post("/oauth_applications/access_tokens/verify").pipe(
      HttpClientRequest.bodyJson({ access_token: token }),
      Effect.flatMap(clerk.execute),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(ClerkOAuthToken)),
      Effect.timeout("10 seconds"),
    );
    if (verified.revoked || verified.expired) {
      return yield* new ClerkTokenRejected({ reason: "inactive" });
    }
    return verified.subject;
  });

  return IdentityProvider.of({
    verifySessionToken: Effect.fn("IdentityProvider.verifySessionToken")(
      function* (token) {
        const { claims, protectedHeader } = yield* verifyJwt(
          token,
          SESSION_TOKEN_TYPES,
          config.clerkJwtAudience,
        );
        if (!SESSION_TOKEN_CATEGORIES.includes(protectedHeader.cat)) {
          return yield* new ClerkTokenRejected({ reason: "wrong_type" });
        }
        return claims;
      },
      Effect.mapError(
        (cause) => new IdentityProviderError({ operation: "verify_session_token", cause }),
      ),
    ),
    verifyOAuthToken: Effect.fn("IdentityProvider.verifyOAuthToken")(
      function* (token) {
        if (token.startsWith(OPAQUE_OAUTH_TOKEN_PREFIX)) {
          return { sub: yield* verifyOpaqueOAuthToken(token) };
        }
        const { claims } = yield* verifyJwt(token, OAUTH_TOKEN_TYPES);
        if (claims.sub.startsWith(MACHINE_SUBJECT_PREFIX)) {
          return yield* new ClerkTokenRejected({ reason: "machine_token" });
        }
        return { sub: claims.sub };
      },
      Effect.mapError(
        (cause) => new IdentityProviderError({ operation: "verify_oauth_token", cause }),
      ),
    ),
    findUserIdsByEmail: Effect.fn("IdentityProvider.findUserIdsByEmail")(
      function* (email) {
        const users = yield* clerk
          .get("/v1/users", { urlParams: { email_address: email } })
          .pipe(
            Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Array(ClerkUserWithId))),
            Effect.timeout("10 seconds"),
          );
        return users
          .filter((user) =>
            user.email_addresses.some(
              (address) =>
                address.email_address.toLowerCase() === email.toLowerCase() &&
                address.verification?.status === "verified",
            ),
          )
          .map((user) => user.id);
      },
      Effect.mapError((cause) => new IdentityProviderError({ operation: "find_users", cause })),
    ),
    getUserEmails: Effect.fn("IdentityProvider.getUserEmails")(
      function* (userId) {
        const user = yield* clerk
          .get(`/v1/users/${encodeURIComponent(userId)}`)
          .pipe(
            Effect.flatMap(HttpClientResponse.schemaBodyJson(ClerkUser)),
            Effect.timeout("10 seconds"),
          );
        return {
          primaryEmail:
            user.email_addresses.find((address) => address.id === user.primary_email_address_id)
              ?.email_address ?? null,
          verifiedEmails: user.email_addresses
            .filter((address) => address.verification?.status === "verified")
            .map((address) => address.email_address),
        };
      },
      Effect.mapError((cause) => new IdentityProviderError({ operation: "get_user", cause })),
    ),
  });
});

export const layerClerk = Layer.effect(IdentityProvider, makeClerk);
