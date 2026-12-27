import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import {
  AUDIENCE,
  NOW,
  configure,
  idTokenEnv,
  makeKey,
  makeOidc,
  oidcEnv,
  webCrypto,
} from "../../testkit/Identity.ts";
import * as IdentityJwt from "./IdentityJwt.ts";
import * as IdentityProvider from "./IdentityProvider.ts";

const SESSION = "cl_B7d4PD111AAA";
const TEMPLATE = "cl_B7d4PD222AAA";
const MACHINE = "cl_B7d4PD333AAA";

const clerkEnv = {
  CLERK_SECRET_KEY: "clerk-secret",
  CLERK_PUBLISHABLE_KEY: "pk_test_test",
  CLERK_JWT_AUDIENCE: AUDIENCE,
};

const makeClerk = Effect.fnUntraced(function* () {
  yield* TestClock.setTime(NOW * 1000);
  IdentityJwt.__resetKeySetCacheForTest();
  const key = yield* makeKey("ins_1");
  const clerk = {
    keys: [key.jwk],
    requests: [] as Array<string>,
    responses: {} as Record<string, object>,
  };
  const config = yield* configure(clerkEnv);
  const layer = config.layer.pipe(
    Layer.provide(webCrypto),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          const path = new URL(request.url).pathname;
          clerk.requests.push(`${request.method} ${request.url}`);
          const body = path === "/v1/jwks" ? { keys: clerk.keys } : clerk.responses[path];
          const authorized = request.headers.authorization === "Bearer clerk-secret";
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json(body ?? {}, { status: !authorized ? 401 : body ? 200 : 404 }),
            ),
          );
        }),
      ),
    ),
  );
  const build = IdentityProvider.IdentityProvider.pipe(Effect.provide(layer, { local: true }));
  return { clerk, key, build, identity: yield* build };
});

describe("Clerk identity provider", () => {
  it.effect("accepts only live session tokens for this relay", () =>
    Effect.gen(function* () {
      const { identity, key } = yield* makeClerk();
      const impostor = yield* makeKey("ins_1");
      const accepts = (token: string) =>
        identity.verifyToken(token).pipe(
          Effect.map((claims) => claims.kind === "session" && claims.sub === "user_1"),
          Effect.orElseSucceed(() => false),
        );
      const verdict = (header: object, claims: object = {}) =>
        key.sign(header, claims).pipe(Effect.flatMap(accepts));

      expect({
        session: yield* verdict({ cat: SESSION }),
        template: yield* verdict({ cat: TEMPLATE }),
        machine: yield* verdict({ cat: MACHINE }),
        uncategorized: yield* verdict({}),
        oauth: yield* verdict({ typ: "at+jwt" }),
        otherAudience: yield* verdict({ cat: TEMPLATE }, { aud: "someone-else" }),
        noAudience: yield* verdict({ cat: TEMPLATE }, { aud: undefined }),
        expired: yield* verdict({ cat: TEMPLATE }, { exp: NOW - 5 }),
        neverExpires: yield* verdict({ cat: TEMPLATE }, { exp: undefined }),
        notYetValid: yield* verdict({ cat: TEMPLATE }, { nbf: NOW + 6 }),
        noSubject: yield* verdict({ cat: TEMPLATE }, { sub: undefined }),
        otherSigner: yield* impostor.sign({ cat: TEMPLATE }, {}).pipe(Effect.flatMap(accepts)),
        garbage: yield* accepts("not-a-token"),
      }).toEqual({
        session: true,
        template: true,
        machine: false,
        uncategorized: false,
        oauth: false,
        otherAudience: false,
        noAudience: false,
        expired: false,
        neverExpires: false,
        notYetValid: false,
        noSubject: false,
        otherSigner: false,
        garbage: false,
      });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "accepts signed and opaque OAuth tokens, but not revoked, machine or session ones",
    () =>
      Effect.gen(function* () {
        const { clerk, identity, key } = yield* makeClerk();
        const verify = (token: string) =>
          identity.verifyToken(token).pipe(
            Effect.map(({ sub, kind }) => (kind === "oauth" ? sub : "rejected")),
            Effect.orElseSucceed(() => "rejected"),
          );
        const path = "/oauth_applications/access_tokens/verify";
        const active = { subject: "user_2", revoked: false, expired: false };

        expect(yield* verify(yield* key.sign({ typ: "at+jwt" }, {}))).toBe("user_1");
        expect(yield* verify(yield* key.sign({ typ: "at+jwt" }, { exp: NOW - 5 }))).toBe(
          "rejected",
        );
        expect(yield* verify(yield* key.sign({ typ: "at+jwt" }, { sub: "mch_1" }))).toBe(
          "rejected",
        );
        expect(yield* verify(yield* key.sign({ cat: SESSION }, {}))).toBe("rejected");
        expect(yield* verify("oat_unknown")).toBe("rejected");
        clerk.responses[path] = active;
        expect(yield* verify("oat_1")).toBe("user_2");
        clerk.responses[path] = { ...active, subject: "mch_1" };
        expect(yield* verify("oat_1")).toBe("rejected");
        clerk.responses[path] = { ...active, revoked: true };
        expect(yield* verify("oat_1")).toBe("rejected");
        clerk.responses[path] = { ...active, expired: true };
        expect(yield* verify("oat_1")).toBe("rejected");
        expect(clerk.requests).toContain(`POST https://api.clerk.com${path}`);
      }).pipe(Effect.scoped),
  );

  it.effect("picks up rotated keys and forgets retired ones without a fetch per token", () =>
    Effect.gen(function* () {
      const { build, clerk, key } = yield* makeClerk();
      const next = yield* makeKey("ins_2");
      const claims = { exp: NOW + 3600 };
      const oldToken = yield* key.sign({ cat: SESSION }, claims);
      const newToken = yield* next.sign({ cat: SESSION }, claims);
      // The Worker builds the service again for every request.
      const accepts = (token: string) =>
        build.pipe(
          Effect.flatMap((identity) => identity.verifyToken(token)),
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );

      expect(yield* accepts(oldToken)).toBe(true);
      clerk.keys = [next.jwk];
      expect(yield* accepts(newToken)).toBe(false);
      expect(yield* accepts(newToken)).toBe(false);
      expect(clerk.requests).toHaveLength(1);

      yield* TestClock.adjust("30 seconds");
      expect(yield* accepts(newToken)).toBe(true);
      expect(yield* accepts(oldToken)).toBe(false);
      expect(clerk.requests).toHaveLength(2);
    }).pipe(Effect.scoped),
  );

  it.effect("returns the primary address and only the verified ones", () =>
    Effect.gen(function* () {
      const { clerk, identity } = yield* makeClerk();
      const address = (id: string, status: string | null) => ({
        id,
        email_address: `${id}@example.com`,
        verification: status === null ? null : { status },
      });
      clerk.responses["/v1/users/user_1"] = {
        primary_email_address_id: "b",
        email_addresses: [address("a", "unverified"), address("b", "verified"), address("c", null)],
      };
      expect(yield* identity.getUserEmails({ userId: "user_1", token: "session" })).toEqual({
        primaryEmail: "b@example.com",
        verifiedEmails: ["b@example.com"],
      });
    }).pipe(Effect.scoped),
  );
});

describe("OIDC identity provider", () => {
  it.effect(
    "discovers the pinned issuer and accepts only ID tokens for the dedicated registration",
    () =>
      Effect.gen(function* () {
        const { build, signId, server } = yield* makeOidc();
        const identity = yield* build(idTokenEnv);
        const expected = { sub: `oidc:${idTokenEnv.OIDC_ISSUER}|user_1`, kind: "session" };
        for (const typ of [undefined, "jwt", "application/jwt"]) {
          expect(yield* identity.verifyToken(yield* signId({}, { typ }))).toEqual(expected);
        }
        expect(yield* identity.verifyToken(yield* signId({ typ: "ID", azp: "t3-app" }))).toEqual(
          expected,
        );
        expect(
          yield* identity.verifyToken(yield* signId({ type: "id-token", aud: ["t3-app"] })),
        ).toEqual(expected);
        const rebuilt = yield* build(idTokenEnv);
        expect(
          yield* rebuilt.verifyToken(
            yield* signId({ aud: ["t3-app"], tid: "tenant", oid: "user" }),
          ),
        ).toEqual(expected);
        const wrongKey = yield* makeKey("key");
        for (const token of [
          yield* signId({ iss: "https://other.example.test" }),
          yield* signId({ aud: "other-app" }),
          yield* signId({ aud: ["t3-app", "untrusted"] }),
          yield* signId({ azp: "other-app" }),
          yield* signId({ iat: undefined }),
          yield* signId({ exp: NOW - 20 }),
          yield* signId({ typ: "Bearer" }),
          yield* signId({ type: "access-token" }),
          yield* signId({ idtyp: "app" }),
          yield* signId({ events: { "http://schemas.openid.net/event/backchannel-logout": {} } }),
          yield* signId({ scp: "read" }),
          yield* signId({ scope: "openid" }),
          yield* signId({ client_id: "t3-app" }),
          yield* signId({}, { typ: "at+jwt" }),
          yield* wrongKey.sign({}, { iss: idTokenEnv.OIDC_ISSUER, aud: "t3-app", iat: NOW }),
        ]) {
          expect(yield* Effect.isFailure(identity.verifyToken(token))).toBe(true);
        }
        const token = yield* signId({ email: "old@example.test", email_verified: true });
        expect(
          (yield* identity.getUserEmails({ userId: expected.sub, token })).verifiedEmails,
        ).toEqual([]);
        expect(server.userAuthorization).toBe("");
        expect(server.keyRequests).toBe(1);
        expect(server.discoveries).toBe(1);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses mismatched discovery and insecure signing key URLs before fetching any keys",
    () =>
      Effect.gen(function* () {
        const { build, signId, server } = yield* makeOidc();
        const identity = yield* build(idTokenEnv);
        const token = yield* signId();
        server.discovery.issuer += "/different";
        expect(yield* Effect.isFailure(identity.verifyToken(token))).toBe(true);
        server.discovery.issuer = idTokenEnv.OIDC_ISSUER;
        server.discovery.jwks_uri = "http://login.example.test/keys";
        expect(yield* Effect.isFailure(identity.verifyToken(token))).toBe(true);
        expect(server.keyRequests).toBe(0);
        server.discovery.jwks_uri = oidcEnv.OIDC_JWKS_URL;
        expect(yield* Effect.isSuccess(identity.verifyToken(token))).toBe(true);
      }).pipe(Effect.scoped),
  );

  it.effect("requires complete, explicit configuration and disables Clerk integrations", () =>
    Effect.gen(function* () {
      for (const overrides of [
        { RELAY_IDENTITY_PROVIDER: "typo" },
        { OIDC_ISSUER: "http://login.example.test" },
        { OIDC_JWKS_URL: "garbage" },
        { OIDC_USERINFO_URL: "http://login.example.test/userinfo" },
        { OIDC_AUDIENCE: " " },
        { OIDC_CLI_CLIENT_ID: "app" },
      ]) {
        expect(yield* Effect.isFailure(configure({ ...clerkEnv, ...oidcEnv, ...overrides }))).toBe(
          true,
        );
      }
      expect(yield* Effect.isFailure(configure({ RELAY_IDENTITY_PROVIDER: "oidc" }))).toBe(true);
      const integrations = {
        CLERK_WEBHOOK_SIGNING_SECRET: "test-webhook",
        T3CHAT_LINK_SECRET: "test-link",
      };
      const clerk = yield* configure({ ...clerkEnv, ...integrations });
      expect(clerk.settings).toHaveProperty("clerkWebhookSigningSecret");
      expect(clerk.settings).toHaveProperty("t3Chat");
      const oidc = yield* configure({ ...oidcEnv, ...integrations });
      expect(oidc.settings).toEqual({});
    }),
  );

  it.effect(
    "distinguishes app and CLI access tokens and rejects tokens outside the configured trust boundary",
    () =>
      Effect.gen(function* () {
        const { identity, sign } = yield* makeOidc();
        const app = yield* identity.verifyToken(yield* sign({ aud: ["other", AUDIENCE] }));
        expect(app.kind).toBe("session");
        expect(app.sub).not.toBe("user_1");
        expect(
          yield* identity.verifyToken(
            yield* sign({ client_id: "cli" }, { typ: "application/at+jwt" }),
          ),
        ).toEqual({
          sub: app.sub,
          kind: "oauth",
        });
        const invalid = [
          yield* sign({}, { typ: "JWT" }),
          yield* sign({}, { kid: undefined }),
          yield* sign({ iss: "https://login.example.test/another" }),
          yield* sign({ aud: "another" }),
          yield* sign({ aud: undefined }),
          yield* sign({ client_id: "other" }),
          yield* sign({ sub: "app" }),
          yield* sign({ sub: "" }),
          yield* sign({ exp: NOW - 5 }),
          yield* sign({ exp: undefined }),
          yield* sign({ iat: NOW + 6 }),
          yield* sign({ nbf: NOW + 6 }),
          "oat_opaque",
        ];
        for (const token of invalid) {
          expect(yield* Effect.isFailure(identity.verifyToken(token))).toBe(true);
        }
      }).pipe(Effect.scoped),
  );

  it.effect(
    "isolates cached signing keys and account IDs by issuer, even with identical key IDs and subjects",
    () =>
      Effect.gen(function* () {
        const { identity, server, sign, build } = yield* makeOidc();
        const original = yield* identity.verifyToken(yield* sign());
        const iss = "https://login.example.test/another";
        const next = yield* makeKey("key");
        server.keys = [next.jwk];
        const other = yield* build({ ...oidcEnv, OIDC_ISSUER: iss });
        expect(yield* Effect.isFailure(other.verifyToken(yield* sign({ iss })))).toBe(true);
        const token = yield* next.sign(
          { typ: "at+jwt" },
          { iss, iat: NOW, client_id: "app", jti: "id" },
        );
        expect((yield* other.verifyToken(token)).sub).not.toBe(original.sub);
        expect(server.keyRequests).toBe(2);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "fetches current email verification only for the authenticated subject and fails closed on upstream errors",
    () =>
      Effect.gen(function* () {
        const { identity, server, sign } = yield* makeOidc();
        const token = yield* sign();
        const { sub } = yield* identity.verifyToken(token);
        const lookup = identity.getUserEmails({ userId: sub, token });
        const email = "user@example.test";
        server.user = { sub: "user_1", email, email_verified: true };
        expect(yield* lookup).toEqual({ primaryEmail: email, verifiedEmails: [email] });
        expect(server.userAuthorization).toBe(`Bearer ${token}`);
        server.user = { sub: "user_1", email, email_verified: false };
        expect((yield* lookup).verifiedEmails).toEqual([]);
        server.user = { sub: "user_1", email };
        expect((yield* lookup).verifiedEmails).toEqual([]);
        server.user = { sub: "different", email, email_verified: true };
        expect(yield* Effect.isFailure(lookup)).toBe(true);
        server.user = { sub: "user_1", email, email_verified: true };
        server.userStatus = 302;
        expect(yield* Effect.isFailure(lookup)).toBe(true);
        server.userStatus = 401;
        expect(yield* Effect.isFailure(lookup)).toBe(true);
      }).pipe(Effect.scoped),
  );
});
