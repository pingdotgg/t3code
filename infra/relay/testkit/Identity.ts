import { expect } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ConfiguredIdentity from "../src/auth/ConfiguredIdentity.ts";
import * as IdentityJwt from "../src/auth/IdentityJwt.ts";
import * as IdentityProvider from "../src/auth/IdentityProvider.ts";

export const NOW = 1_800_000_000;
export const AUDIENCE = "t3-code-relay";
export const makeKey = (kid: string) =>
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

export const configure = (env: Record<string, string>) =>
  ConfiguredIdentity.load.pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
  );

export const webCrypto = Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));

export const oidcEnv = {
  RELAY_IDENTITY_PROVIDER: "oidc",
  OIDC_ISSUER: "https://login.example.test/team",
  OIDC_JWKS_URL: "https://login.example.test/keys",
  OIDC_USERINFO_URL: "https://login.example.test/userinfo",
  OIDC_AUDIENCE: AUDIENCE,
  OIDC_APP_CLIENT_ID: "app",
  OIDC_CLI_CLIENT_ID: "cli",
};

export const idTokenEnv = {
  RELAY_IDENTITY_PROVIDER: "oidc-id-token",
  OIDC_ISSUER: oidcEnv.OIDC_ISSUER,
  OIDC_AUDIENCE: "t3-app",
};

export const makeOidc = Effect.fnUntraced(function* () {
  yield* TestClock.setTime(NOW * 1000);
  IdentityJwt.__resetKeySetCacheForTest();
  const key = yield* makeKey("key");
  const server = {
    discovery: {
      issuer: oidcEnv.OIDC_ISSUER,
      jwks_uri: oidcEnv.OIDC_JWKS_URL,
      authorization_endpoint: "https://login.example.test/auth",
      token_endpoint: "https://login.example.test/token",
    },
    discoveries: 0,
    keys: [key.jwk],
    user: {} as object,
    userStatus: 200,
    userAuthorization: "",
    keyRequests: 0,
  };
  const client = HttpClient.make((request) => {
    if (request.url === oidcEnv.OIDC_ISSUER + "/.well-known/openid-configuration") {
      expect(request.headers.authorization).toBeUndefined();
      server.discoveries++;
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(server.discovery)));
    }
    if (request.url === oidcEnv.OIDC_JWKS_URL) {
      expect(request.headers.authorization).toBeUndefined();
      server.keyRequests++;
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, Response.json({ keys: server.keys })),
      );
    }
    expect(request.url).toBe(oidcEnv.OIDC_USERINFO_URL);
    server.userAuthorization = request.headers.authorization ?? "";
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json(server.user, { status: server.userStatus }),
      ),
    );
  });
  const build = Effect.fnUntraced(function* (env: Record<string, string> = oidcEnv) {
    const config = yield* configure(env);
    return yield* IdentityProvider.IdentityProvider.pipe(
      Effect.provide(
        config.layer.pipe(
          Layer.provide(webCrypto),
          Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
        ),
        { local: true },
      ),
    );
  });
  const sign = (claims: object = {}, header: object = {}) =>
    key.sign(
      { typ: "at+jwt", ...header },
      { iss: oidcEnv.OIDC_ISSUER, client_id: "app", iat: NOW, jti: "id", ...claims },
    );
  const signId = (claims: object = {}, header: object = {}) =>
    key.sign(header, {
      iss: idTokenEnv.OIDC_ISSUER,
      aud: idTokenEnv.OIDC_AUDIENCE,
      iat: NOW,
      ...claims,
    });
  return { server, sign, signId, build, identity: yield* build() };
});
