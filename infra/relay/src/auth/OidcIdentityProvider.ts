import * as ConnectOidc from "@t3tools/shared/connectOidc";
import { sha256 } from "@noble/hashes/sha2";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Jwt from "effect/jose/Jwt";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as IdentityJwt from "./IdentityJwt.ts";
import * as IdentityProvider from "./IdentityProvider.ts";

const encodeSubject = Schema.encodeSync(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String])),
);

const AccessToken = Schema.Struct({
  sub: Schema.NonEmptyString,
  client_id: Schema.NonEmptyString,
  iat: Schema.Finite,
  jti: Schema.NonEmptyString,
});

const UserInfo = Schema.Struct({
  sub: Schema.NonEmptyString,
  email: Schema.optionalKey(Schema.NonEmptyString),
  email_verified: Schema.optionalKey(Schema.Boolean),
});

export const layer = (config: {
  readonly issuer: string;
  readonly jwksUrl: string;
  readonly userInfoUrl: string;
  readonly audience: string;
  readonly appClientId: string;
  readonly cliClientId: string;
}) =>
  Layer.effect(
    IdentityProvider.IdentityProvider,
    Effect.gen(function* () {
      const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
      const verifyJwt = yield* IdentityJwt.make(config.issuer, config.jwksUrl).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );

      // The relay stores a single user ID. Subjects are unique only within their issuer.
      const accountId = (sub: string) =>
        `oidc_${Base64Url.encode(sha256(new TextEncoder().encode(encodeSubject([config.issuer, sub]))))}`;

      return IdentityProvider.IdentityProvider.of({
        verifyToken: Effect.fn("IdentityProvider.verifyToken")(
          function* (token) {
            const { protectedHeader } = yield* Jwt.decodeUnverified(token);
            const { claims } = yield* verifyJwt(AccessToken, token, protectedHeader.kid, {
              algorithms: ["RS256"],
              typ: "at+jwt",
              issuer: config.issuer,
              audience: config.audience,
            });
            if (
              claims.client_id !== config.appClientId &&
              claims.client_id !== config.cliClientId
            ) {
              return yield* new IdentityJwt.TokenRejected({ reason: "unknown_client" });
            }
            if (claims.sub === claims.client_id) {
              return yield* new IdentityJwt.TokenRejected({ reason: "machine_token" });
            }
            return {
              sub: accountId(claims.sub),
              kind:
                claims.client_id === config.appClientId ? ("session" as const) : ("oauth" as const),
            };
          },
          Effect.mapError(
            (cause) =>
              new IdentityProvider.IdentityProviderError({ operation: "verify_token", cause }),
          ),
        ),
        getUserEmails: Effect.fn("IdentityProvider.getUserEmails")(
          function* ({ userId, token }) {
            const user = yield* HttpClientRequest.get(config.userInfoUrl).pipe(
              HttpClientRequest.bearerToken(token),
              HttpClientRequest.acceptJson,
              client.execute,
              Effect.flatMap(HttpClientResponse.schemaBodyJson(UserInfo)),
              Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
              Effect.timeout("10 seconds"),
            );
            if (accountId(user.sub) !== userId) {
              return yield* new IdentityJwt.TokenRejected({ reason: "subject_mismatch" });
            }
            return {
              primaryEmail: user.email ?? null,
              verifiedEmails: user.email && user.email_verified === true ? [user.email] : [],
            };
          },
          Effect.mapError(
            (cause) => new IdentityProvider.IdentityProviderError({ operation: "get_user", cause }),
          ),
        ),
      });
    }),
  );

// The self-hosted clients use a single public app registration and the same account
// key on every platform. Never try this verifier as fallback for an OAuth token.
export const layerIdToken = (oidc: { readonly issuer: string; readonly clientId: string }) =>
  Layer.effect(
    IdentityProvider.IdentityProvider,
    Effect.gen(function* () {
      const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
      const verify = yield* IdentityJwt.make(oidc.issuer).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      const claimsSchema = ConnectOidc.idTokenClaims(oidc.issuer, oidc.clientId);
      return IdentityProvider.IdentityProvider.of({
        oidc,
        verifyToken: Effect.fn("IdentityProvider.verifyToken")(
          function* (token) {
            const { protectedHeader } = yield* Jwt.decodeUnverified(token);
            if (protectedHeader.typ !== undefined && protectedHeader.typ !== "JWT") {
              return yield* new IdentityJwt.TokenRejected({ reason: "wrong_type" });
            }
            const { claims } = yield* verify(claimsSchema, token, protectedHeader.kid, {
              algorithms: ["RS256", "ES256", "EdDSA"],
              issuer: oidc.issuer,
              audience: oidc.clientId,
            });
            return { sub: `oidc:${oidc.issuer}|${claims.sub}`, kind: "session" as const };
          },
          Effect.mapError(
            (cause) =>
              new IdentityProvider.IdentityProviderError({ operation: "verify_token", cause }),
          ),
        ),
        // Approval needs a live directory check. An ID token is a snapshot, and must
        // never be forwarded as a UserInfo access token.
        getUserEmails: Effect.fn("IdentityProvider.getUserEmails")(() =>
          Effect.succeed({ primaryEmail: null, verifiedEmails: [] }),
        ),
      });
    }),
  );
