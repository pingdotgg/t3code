import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Digest from "effect/crypto/Digest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import * as CliTokenManager from "./CliTokenManager.ts";

const TEST_ENV = {
  T3CODE_CLERK_PUBLISHABLE_KEY: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==",
  T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_client_test",
  T3CODE_HOSTED_APP_URL: "https://hosted.example.test",
};

interface RecordedTokenRequest {
  readonly url: string;
  readonly params: URLSearchParams;
}

const TestIdTokenHeaderJson = Schema.fromJsonString(Schema.Struct({ alg: Schema.Literal("none") }));
const TestIdTokenPayloadJson = Schema.fromJsonString(Schema.Struct({ email: Schema.String }));
const encodeTestIdTokenHeader = Schema.encodeSync(TestIdTokenHeaderJson);
const encodeTestIdTokenPayload = Schema.encodeSync(TestIdTokenPayloadJson);
const idTokenWithEmail = (() => {
  const header = Base64Url.encode(encodeTestIdTokenHeader({ alg: "none" }));
  const payload = Base64Url.encode(encodeTestIdTokenPayload({ email: "theo@example.test" }));
  return `${header}.${payload}.`;
})();

const TestTokenResponseJson = Schema.fromJsonString(
  Schema.Struct({
    access_token: Schema.String,
    refresh_token: Schema.String,
    id_token: Schema.String,
    expires_in: Schema.Number,
    token_type: Schema.String,
  }),
);
const encodeTestTokenResponse = Schema.encodeSync(TestTokenResponseJson);

const provideTestEnv = Effect.provide(
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: TEST_ENV })),
);

interface DeviceFlowServer {
  readonly requests: Array<RecordedTokenRequest>;
  readonly tokenReplies: Array<{ readonly status: number; readonly body: string }>;
}

const DEVICE_AUTHORIZATION_BODY = JSON.stringify({
  device_code: "device-code-1",
  user_code: "BCDF-GHJK",
  verification_uri: "https://accounts.example.test/device",
  verification_uri_complete: "https://accounts.example.test/device?user_code=BCDF-GHJK",
  expires_in: 600,
  interval: 5,
});

const oauthError = (error: string) => ({ status: 400, body: JSON.stringify({ error }) });
const tokenGranted = {
  status: 200,
  body: encodeTestTokenResponse({
    access_token: "access-token-1",
    refresh_token: "refresh-token-1",
    id_token: idTokenWithEmail,
    expires_in: 3600,
    token_type: "bearer",
  }),
};

const layerDeviceFlow = (server: DeviceFlowServer) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.suspend(() => {
        const body =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
        server.requests.push({ url: request.url, params: new URLSearchParams(body) });
        const reply = request.url.endsWith("/oauth/device_authorization")
          ? { status: 200, body: DEVICE_AUTHORIZATION_BODY }
          : ((server.tokenReplies.length > 1
              ? server.tokenReplies.shift()
              : server.tokenReplies[0]) ?? oauthError("invalid_grant"));
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(reply.body, {
              status: reply.status,
              headers: { "content-type": "application/json" },
            }),
          ),
        );
      }),
    ),
  );

const tokenRequests = (requests: ReadonlyArray<RecordedTokenRequest>) =>
  requests.filter((request) => request.url.endsWith("/oauth/token"));

const expiredStoredToken = new TextEncoder().encode(
  JSON.stringify({ accessToken: "expired", refreshToken: "refresh-token-1", expiresAtEpochMs: 0 }),
);

const layerSeededSecretStore = ServerSecretStore.layer.pipe(
  Layer.tap((context) =>
    Context.get(context, ServerSecretStore.ServerSecretStore).set(
      "cloud-cli-oauth-token",
      expiredStoredToken,
    ),
  ),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-cli-token-manager-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.orDie,
);

const provideRefreshManager = (
  httpClient: HttpClient.HttpClient,
  secrets: Layer.Layer<ServerSecretStore.ServerSecretStore> = layerSeededSecretStore,
) =>
  Effect.provide(
    CliTokenManager.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HttpClient.HttpClient, httpClient),
          secrets,
          ExternalLauncher.layer.pipe(Layer.provide(NodeServices.layer)),
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
      Layer.provideMerge(ConfigProvider.layer(ConfigProvider.fromEnv({ env: TEST_ENV }))),
    ),
  );

it.effect(
  "persists rotated credentials under the lock despite shutdown, while queued callers can cancel",
  () =>
    Effect.gen(function* () {
      const requestStarted = yield* Deferred.make<void>();
      const releaseRequest = yield* Deferred.make<void>();
      const persistStarted = yield* Deferred.make<void>();
      const releasePersist = yield* Deferred.make<void>();
      let reads = 0;
      let tokenExchangeRequests = 0;
      const httpClient = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (request.url.endsWith("/oauth/token")) {
            tokenExchangeRequests++;
            if (tokenExchangeRequests > 1) {
              return yield* Effect.die("unexpected second /oauth/token request");
            }
          }
          yield* Deferred.succeed(requestStarted, undefined);
          yield* Deferred.await(releaseRequest);
          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              access_token: "rotated-access",
              refresh_token: "rotated-refresh",
              expires_in: 3600,
              token_type: "bearer",
            }),
          );
        }),
      );
      const secrets = Layer.effect(
        ServerSecretStore.ServerSecretStore,
        Effect.gen(function* () {
          const real = yield* ServerSecretStore.ServerSecretStore;
          return ServerSecretStore.ServerSecretStore.of({
            ...real,
            get: (name) =>
              Effect.sync(() => {
                reads++;
              }).pipe(Effect.andThen(real.get(name))),
            set: (name, value) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(persistStarted, undefined);
                yield* Deferred.await(releasePersist);
                yield* real.set(name, value);
              }),
          });
        }),
      ).pipe(Layer.provide(layerSeededSecretStore));

      yield* Effect.gen(function* () {
        const manager = yield* CliTokenManager.CloudCliTokenManager;
        const refresh = yield* manager.getExisting.pipe(Effect.forkChild);
        assert.isTrue(
          yield* Effect.raceFirst(
            Deferred.await(requestStarted).pipe(Effect.as(true)),
            Fiber.await(refresh).pipe(Effect.as(false)),
          ),
          "refresh failed before reaching the endpoint",
        );
        const waiter = yield* manager.getExisting.pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Fiber.interrupt(waiter);
        assert.equal(reads, 1, "queued caller must not read credentials during refresh");
        const interruption = yield* Fiber.interrupt(refresh).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.succeed(releaseRequest, undefined);
        const reachedPersist = yield* Effect.raceFirst(
          Deferred.await(persistStarted).pipe(Effect.as(true)),
          Fiber.await(refresh).pipe(Effect.as(false)),
        );
        assert.isTrue(reachedPersist, "shutdown discarded the rotated credential");
        const reader = yield* manager.getExisting.pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        assert.equal(reads, 1, "credential lock must cover persistence");
        yield* Deferred.succeed(releasePersist, undefined);
        yield* Fiber.join(interruption);
        const token = Option.getOrThrow(yield* Fiber.join(reader));
        assert.equal(token.refreshToken, "rotated-refresh");
        assert.equal(token.accessToken, "rotated-access");
        assert.equal(tokenExchangeRequests, 1);
        assert.equal(reads, 2);
      }).pipe(
        Effect.ensuring(Deferred.succeed(releaseRequest, undefined)),
        Effect.ensuring(Deferred.succeed(releasePersist, undefined)),
        provideRefreshManager(httpClient, secrets),
      );
    }),
);

it.effect.each([
  { status: 400, code: "invalid_grant", requiresLogin: true, diagnostic: true },
  { status: 403, code: "private-provider-secret", requiresLogin: true, diagnostic: false },
  { status: 429, code: "invalid_grant", requiresLogin: false, diagnostic: false },
])(
  "refresh HTTP $status exposes only a safe login diagnostic",
  ({ status, code, requiresLogin, diagnostic }) =>
    Effect.gen(function* () {
      const manager = yield* CliTokenManager.CloudCliTokenManager;
      const error = yield* manager.getExisting.pipe(Effect.flip);
      assert.instanceOf(error, CliTokenManager.CloudCliCredentialRefreshError);
      assert.equal(error.requiresLogin, requiresLogin);
      assert.equal(error.message.includes("t3 connect login"), requiresLogin);
      assert.equal(error.message.includes("OAuth error: invalid_grant"), diagnostic);
      assert.notInclude(error.message, "private");
      assert.equal(error.message.includes("OAuth error:"), diagnostic);
      assert.isTrue(yield* manager.hasCredential);
    }).pipe(
      provideRefreshManager(
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json(
                {
                  error: code,
                  error_description: "private-description",
                  refresh_token: "private-refresh-token",
                },
                { status },
              ),
            ),
          ),
        ),
      ),
    ),
);

const issuer = "https://login.example.test/tenant";
const oidcEnv = {
  T3CODE_OIDC_ISSUER: issuer,
  T3CODE_OIDC_CLIENT_ID: "t3-app",
  T3CODE_RELAY_URL: "https://relay.example.test",
};
const discovery = {
  issuer,
  authorization_endpoint: issuer + "/authorize",
  token_endpoint: issuer + "/token",
  jwks_uri: issuer + "/keys",
  device_authorization_endpoint: issuer + "/device",
};
const makeOidcProvider = Effect.fnUntraced(function* () {
  // openid-client checks the wall clock and schedules its device polling on JS timers.
  yield* Effect.acquireRelease(
    Effect.sync(() => vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: 0 })),
    () => Effect.sync(() => vi.useRealTimers()),
  );
  const { jwk, alice, bob } = yield* Effect.promise(async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ]);
    const jwk = {
      ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
      kid: "key",
      use: "sig",
      alg: "ES256",
    };
    const sign = async (sub: string) => {
      const header = Base64Url.encode(JSON.stringify({ typ: "JWT", alg: "ES256", kid: "key" }));
      const body = Base64Url.encode(
        JSON.stringify({ iss: issuer, aud: "t3-app", sub, exp: 3600, iat: 0 }),
      );
      const input = header + "." + body;
      const signature = await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        pair.privateKey,
        new TextEncoder().encode(input),
      );
      return input + "." + Base64Url.encode(new Uint8Array(signature));
    };
    return { jwk, alice: await sign("alice"), bob: await sign("bob") };
  });
  const requests: RecordedTokenRequest[] = [];
  const server = {
    idToken: alice,
    issuer,
    error: null as string | null,
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    requests.push({ url, params: new URLSearchParams(String(init?.body ?? "")) });
    if (url === issuer + "/.well-known/openid-configuration") {
      return Response.json({
        ...discovery,
        issuer: server.issuer,
        id_token_signing_alg_values_supported: ["ES256"],
      });
    }
    if (url === discovery.jwks_uri) return Response.json({ keys: [jwk] });
    if (url === discovery.device_authorization_endpoint) {
      return new Response(DEVICE_AUTHORIZATION_BODY, {
        headers: { "content-type": "application/json" },
      });
    }
    assert.equal(url, discovery.token_endpoint);
    if (server.error) return Response.json({ error: server.error }, { status: 400 });
    return Response.json({
      access_token: "opaque",
      id_token: server.idToken,
      expires_in: 300,
      token_type: "Bearer",
    });
  };
  return { requests, server, fetch, alice, bob };
});

it.effect(
  "keeps existing credentials isolated across changes to the relay, provider or account",
  () =>
    Effect.gen(function* () {
      const secrets = Layer.succeedContext(yield* Layer.build(layerSeededSecretStore));
      const { fetch, alice, bob, requests, server } = yield* makeOidcProvider();
      const withProvider = (env: Readonly<Record<string, string>>) =>
        Effect.provide(
          CliTokenManager.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                FetchHttpClient.layer,
                secrets,
                ExternalLauncher.layer.pipe(Layer.provide(NodeServices.layer)),
                NodeServices.layer,
                NodeCrypto.layer,
              ),
            ),
            Layer.provideMerge(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
            Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, fetch)),
          ),
        );
      const storeExpired = (manager: CliTokenManager.CloudCliTokenManager["Service"]) =>
        manager.store({
          accessToken: "old",
          refreshToken: "refresh-me",
          expiresAtEpochMs: 0,
          subject: "alice",
        });
      yield* Effect.gen(function* () {
        const manager = yield* CliTokenManager.CloudCliTokenManager;
        assert.isTrue(Option.isNone(yield* manager.getExisting));
        yield* storeExpired(manager);
      }).pipe(withProvider(oidcEnv));
      for (const env of [
        TEST_ENV,
        { ...oidcEnv, T3CODE_RELAY_URL: "https://other.example.test" },
        { ...oidcEnv, T3CODE_OIDC_CLIENT_ID: "other" },
        { ...oidcEnv, T3CODE_OIDC_ISSUER: issuer + "/other" },
      ]) {
        const result = yield* CliTokenManager.CloudCliTokenManager.use((m) => m.getExisting).pipe(
          withProvider(env),
        );
        assert.isTrue(Option.isNone(result));
      }
      assert.deepEqual(requests, []);
      yield* Effect.gen(function* () {
        const manager = yield* CliTokenManager.CloudCliTokenManager;
        const token = Option.getOrThrow(yield* manager.getExisting);
        assert.equal(token.accessToken, alice);
        assert.equal(token.refreshToken, "refresh-me");
        assert.equal(token.expiresAtEpochMs, 3600000);
        yield* storeExpired(manager);
        server.issuer = issuer + "/different";
        const before = requests.length;
        assert.isTrue(yield* Effect.isFailure(manager.getExisting));
        assert.deepEqual(
          requests.slice(before).map((r) => r.url),
          [issuer + "/.well-known/openid-configuration"],
        );
        server.issuer = issuer;
        server.idToken = bob;
        assert.isTrue(yield* Effect.isFailure(manager.getExisting));
        server.idToken = alice.split(".").slice(0, 2).join(".") + "." + bob.split(".")[2];
        assert.isTrue(yield* Effect.isFailure(manager.getExisting));
        server.error = "invalid_grant";
        const failure = yield* Effect.flip(manager.getExisting);
        assert.isTrue(
          CliTokenManager.isCloudCliCredentialRefreshError(failure) && failure.requiresLogin,
        );
      }).pipe(withProvider(oidcEnv));
    }),
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "CliTokenManager.deviceAuthorizationLogin",
  (it) => {
    it.effect("binds the OIDC device code to a PKCE verifier and selects the ID token", () =>
      Effect.gen(function* () {
        const { fetch, alice, requests } = yield* makeOidcProvider();
        const prompt = yield* Deferred.make<void>();
        const fiber = yield* CliTokenManager.deviceAuthorizationLogin(() =>
          Deferred.succeed(prompt, undefined).pipe(Effect.asVoid),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(FetchHttpClient.Fetch, fetch),
              FetchHttpClient.layer,
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: oidcEnv })),
            ),
          ),
          Effect.forkChild,
        );
        yield* Deferred.await(prompt);
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(5000));
        const { token } = yield* Fiber.join(fiber);
        assert.equal(token.accessToken, alice);
        const verifier = requests[2]!.params.get("code_verifier")!;
        const digest = yield* Digest.Digest;
        const challenge = Base64Url.encode(
          yield* digest.digest(Digest.sha256, new TextEncoder().encode(verifier)),
        );
        assert.equal(requests[1]!.params.get("code_challenge_method"), "S256");
        assert.equal(requests[1]!.params.get("code_challenge"), challenge);
      }),
    );

    it.effect("requests a device code, shows it, and polls until Clerk grants the token", () =>
      Effect.gen(function* () {
        const server: DeviceFlowServer = {
          requests: [],
          tokenReplies: [oauthError("authorization_pending"), tokenGranted],
        };
        const prompts: Array<CliTokenManager.DeviceAuthorizationPrompt> = [];

        const fiber = yield* CliTokenManager.deviceAuthorizationLogin((prompt) =>
          Effect.sync(() => {
            prompts.push(prompt);
          }),
        ).pipe(Effect.provide(layerDeviceFlow(server)), provideTestEnv, Effect.forkChild);

        yield* TestClock.adjust(Duration.seconds(10));
        const { token, identity } = yield* Fiber.join(fiber);

        assert.deepEqual(prompts, [
          {
            verificationUri: "https://accounts.example.test/device",
            verificationUriComplete: "https://accounts.example.test/device?user_code=BCDF-GHJK",
            userCode: "BCDF-GHJK",
            expiresIn: Duration.seconds(600),
          },
        ]);
        assert.equal(token.accessToken, "access-token-1");
        assert.equal(token.refreshToken, "refresh-token-1");
        assert.equal(token.identity, "theo@example.test");
        assert.equal(identity, "theo@example.test");

        const authorization = server.requests[0]!;
        assert.equal(authorization.url, "https://clerk.example.test/oauth/device_authorization");
        assert.equal(authorization.params.get("client_id"), "oauth_client_test");
        assert.equal(authorization.params.get("scope"), "openid profile email offline_access");

        const polls = tokenRequests(server.requests);
        assert.lengthOf(polls, 2);
        for (const poll of polls) {
          assert.equal(poll.url, "https://clerk.example.test/oauth/token");
          assert.equal(
            poll.params.get("grant_type"),
            "urn:ietf:params:oauth:grant-type:device_code",
          );
          assert.equal(poll.params.get("device_code"), "device-code-1");
          assert.equal(poll.params.get("client_id"), "oauth_client_test");
        }
      }),
    );
  },
);
