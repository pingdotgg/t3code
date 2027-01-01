import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import * as RelayConfiguration from "../Config.ts";
import * as ClerkHttpClient from "./ClerkHttpClient.ts";
import * as IdentityProvider from "./IdentityProvider.ts";

const NOW = 1_800_000_000;
const AUDIENCE = "t3-code-relay";
const SESSION = "cl_B7d4PD111AAA";
const TEMPLATE = "cl_B7d4PD222AAA";
const MACHINE = "cl_B7d4PD333AAA";

const makeKey = (kid: string) =>
  Effect.promise(async () => {
    const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
    const pair = await crypto.subtle.generateKey(
      { ...algorithm, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
      true,
      ["sign", "verify"],
    );
    const { n, e } = await crypto.subtle.exportKey("jwk", pair.publicKey);
    return {
      jwk: { kty: "RSA", use: "sig", alg: "RS256", kid, n, e },
      sign: (header: object, claims: object) =>
        Effect.promise(async () => {
          const encode = (value: object) =>
            Buffer.from(JSON.stringify(value)).toString("base64url");
          const input = `${encode({ alg: "RS256", kid, typ: "JWT", ...header })}.${encode({
            sub: "user_1",
            aud: AUDIENCE,
            exp: NOW + 60,
            ...claims,
          })}`;
          const signature = await crypto.subtle.sign(
            algorithm.name,
            pair.privateKey,
            Buffer.from(input),
          );
          return `${input}.${Buffer.from(signature).toString("base64url")}`;
        }),
    };
  });

const makeClerk = Effect.fnUntraced(function* () {
  yield* TestClock.setTime(NOW * 1000);
  IdentityProvider.__resetKeySetCacheForTest();
  const key = yield* makeKey("ins_1");
  const clerk = {
    keys: [key.jwk],
    requests: [] as Array<string>,
    responses: {} as Record<string, object>,
  };
  const layer = IdentityProvider.layerClerk.pipe(
    Layer.provide(ClerkHttpClient.layer),
    Layer.provide(
      RelayConfiguration.layer(
        RelayConfiguration.RelayConfiguration.of({
          relayIssuer: "https://relay.example.test/",
          apns: {
            environment: "sandbox",
            teamId: "team-id",
            keyId: "key-id",
            privateKey: Redacted.make("private-key"),
            bundleId: "com.t3tools.t3code.dev",
          },
          apnsDeliveryJobSigningSecret: Redacted.make("unused"),
          managedEndpointConnectorTokenKey: Redacted.make("unused"),
          clerkSecretKey: Redacted.make("clerk-secret"),
          clerkPublishableKey: "pk_test_test",
          clerkJwtAudience: AUDIENCE,
          cloudMintPrivateKey: Redacted.make("unused"),
          cloudMintPublicKey: "unused",
          managedEndpointBaseDomain: undefined,
          managedEndpointNamespace: undefined,
        }),
      ),
    ),
    Layer.provide(Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))),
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

describe("IdentityProvider", () => {
  it.effect("accepts only live session tokens for this relay", () =>
    Effect.gen(function* () {
      const { identity, key } = yield* makeClerk();
      const impostor = yield* makeKey("ins_1");
      const accepts = (token: string) =>
        identity.verifySessionToken(token).pipe(
          Effect.map((claims) => claims.sub === "user_1"),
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
          identity.verifyOAuthToken(token).pipe(
            Effect.map(({ sub }) => sub),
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
        clerk.responses[path] = { ...active, revoked: true };
        expect(yield* verify("oat_1")).toBe("rejected");
        clerk.responses[path] = { ...active, expired: true };
        expect(yield* verify("oat_1")).toBe("rejected");
        expect(clerk.requests).toContain(`POST https://api.clerk.com${path}`);
      }).pipe(Effect.scoped),
  );

  it.effect("names the sign-in of a plain session token only, and asks Clerk if it is live", () =>
    Effect.gen(function* () {
      const { clerk, identity, key } = yield* makeClerk();
      const verify = (header: object, claims: object) =>
        key.sign(header, claims).pipe(
          Effect.flatMap(identity.verifySignInToken),
          Effect.orElseSucceed(() => null),
        );
      const signIn = { userId: "user_1", signInId: "sess_1" };
      const plain = { aud: undefined, sid: "sess_1" };
      expect(yield* verify({ cat: SESSION }, plain)).toEqual(signIn);
      expect(yield* verify({ cat: TEMPLATE }, plain)).toBeNull();
      expect(yield* verify({ cat: SESSION }, { aud: undefined })).toBeNull();
      expect(yield* verify({ cat: SESSION }, { ...plain, exp: NOW - 6 })).toBeNull();

      const path = "/v1/sessions/sess_1";
      const active = {
        id: "sess_1",
        user_id: "user_1",
        status: "active",
        expire_at: (NOW + 60) * 1_000,
        abandon_at: (NOW + 60) * 1_000,
      };
      expect(yield* identity.isSignInLive(signIn)).toBe(false);
      for (const [answer, live] of [
        [active, true],
        [{ ...active, status: "revoked" }, false],
        [{ ...active, status: "ended" }, false],
        [{ ...active, user_id: "user_2" }, false],
        [{ ...active, expire_at: NOW * 1_000 }, false],
        [{ ...active, abandon_at: NOW * 1_000 }, false],
      ] as const) {
        clerk.responses[path] = answer;
        expect(yield* identity.isSignInLive(signIn)).toBe(live);
      }
      // An answer this relay can't read is no proof of a live sign-in.
      clerk.responses[path] = { id: "sess_1" };
      expect((yield* Effect.flip(identity.isSignInLive(signIn))).operation).toBe("get_session");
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
          Effect.flatMap((identity) => identity.verifySessionToken(token)),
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
      expect(yield* identity.getUserEmails("user_1")).toEqual({
        primaryEmail: "b@example.com",
        verifiedEmails: ["b@example.com"],
      });
    }).pipe(Effect.scoped),
  );
});
