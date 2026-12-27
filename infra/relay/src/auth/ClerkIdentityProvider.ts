import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Jwt from "effect/jose/Jwt";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as ClerkHttpClient from "./ClerkHttpClient.ts";
import * as IdentityJwt from "./IdentityJwt.ts";
import * as IdentityProvider from "./IdentityProvider.ts";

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
});

const ClerkOAuthToken = Schema.Struct({
  subject: Schema.NonEmptyString,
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

export const layer = (config: {
  readonly secretKey: Redacted.Redacted<string>;
  readonly publishableKey: string;
  readonly audience: string;
}) =>
  Layer.effect(
    IdentityProvider.IdentityProvider,
    Effect.gen(function* () {
      const clerk = (yield* ClerkHttpClient.make(config.secretKey)).pipe(
        HttpClient.retryTransient({ times: 2 }),
      );
      const verifyJwt = yield* IdentityJwt.make(`clerk:${config.publishableKey}`, "/v1/jwks").pipe(
        Effect.provideService(HttpClient.HttpClient, clerk),
      );

      const verifyOpaqueOAuthToken = Effect.fnUntraced(function* (token: string) {
        const verified = yield* HttpClientRequest.post(
          "/oauth_applications/access_tokens/verify",
        ).pipe(
          HttpClientRequest.bodyJson({ access_token: token }),
          Effect.flatMap(clerk.execute),
          Effect.flatMap(HttpClientResponse.schemaBodyJson(ClerkOAuthToken)),
          Effect.timeout("10 seconds"),
        );
        if (verified.revoked || verified.expired) {
          return yield* new IdentityJwt.TokenRejected({ reason: "inactive" });
        }
        return verified.subject;
      });

      return IdentityProvider.IdentityProvider.of({
        verifyToken: Effect.fn("IdentityProvider.verifyToken")(
          function* (token) {
            if (token.startsWith(OPAQUE_OAUTH_TOKEN_PREFIX)) {
              const sub = yield* verifyOpaqueOAuthToken(token);
              if (sub.startsWith(MACHINE_SUBJECT_PREFIX)) {
                return yield* new IdentityJwt.TokenRejected({ reason: "machine_token" });
              }
              return { sub, kind: "oauth" as const };
            }
            const { protectedHeader: header } = yield* Jwt.decodeUnverified(token);
            const oauth = OAUTH_TOKEN_TYPES.includes(header.typ);
            if (
              !oauth &&
              (!SESSION_TOKEN_TYPES.includes(header.typ) ||
                !SESSION_TOKEN_CATEGORIES.includes(header.cat))
            ) {
              return yield* new IdentityJwt.TokenRejected({ reason: "wrong_type" });
            }
            const { claims } = yield* verifyJwt(TokenClaims, token, header.kid, {
              algorithms: ["RS256"],
              audience: oauth ? undefined : config.audience,
            });
            if (claims.sub.startsWith(MACHINE_SUBJECT_PREFIX)) {
              return yield* new IdentityJwt.TokenRejected({ reason: "machine_token" });
            }
            return { sub: claims.sub, kind: oauth ? ("oauth" as const) : ("session" as const) };
          },
          Effect.mapError(
            (cause) =>
              new IdentityProvider.IdentityProviderError({ operation: "verify_token", cause }),
          ),
        ),
        getUserEmails: Effect.fn("IdentityProvider.getUserEmails")(
          function* ({ userId }) {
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
          Effect.mapError(
            (cause) => new IdentityProvider.IdentityProviderError({ operation: "get_user", cause }),
          ),
        ),
      });
    }),
  );
