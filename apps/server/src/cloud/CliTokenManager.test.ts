import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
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
import * as ExternalLauncher from "../process/externalLauncher.ts";
import * as CliTokenManager from "./CliTokenManager.ts";

const TEST_ENV = {
  T3CODE_RELAY_URL: "https://openconnect.example.test",
  T3CODE_OPENCONNECT_CLI_CLIENT_ID: "oauth_client_test",
};

const DISCOVERY_BODY = JSON.stringify({
  issuer: "https://openconnect.example.test",
  authorization_endpoint: "https://openconnect.example.test/oauth/authorize",
  token_endpoint: "https://openconnect.example.test/oauth/token",
  device_authorization_endpoint: "https://openconnect.example.test/oauth/device_authorization",
});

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
  readonly tokenReplies: Array<{ readonly status: number; readonly body: string } | "stall">;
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
        if (request.url.endsWith("/.well-known/oauth-authorization-server")) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(DISCOVERY_BODY, {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            ),
          );
        }
        const body =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
        server.requests.push({ url: request.url, params: new URLSearchParams(body) });
        const reply = request.url.endsWith("/oauth/device_authorization")
          ? { status: 200, body: DEVICE_AUTHORIZATION_BODY }
          : ((server.tokenReplies.length > 1
              ? server.tokenReplies.shift()
              : server.tokenReplies[0]) ?? oauthError("invalid_grant"));
        if (reply === "stall") return Effect.never;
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

const provideRefreshManager = (
  httpClient: HttpClient.HttpClient,
  secrets = Layer.mock(ServerSecretStore.ServerSecretStore)({
    get: () => Effect.succeedSome(expiredStoredToken),
  }),
) =>
  Effect.provide(
    CliTokenManager.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HttpClient.HttpClient, httpClient),
          secrets,
          Layer.mock(ExternalLauncher.ExternalLauncher)({}),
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
      let stored = expiredStoredToken;
      let reads = 0;
      const httpClient = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (request.url.endsWith("/.well-known/oauth-authorization-server")) {
            return HttpClientResponse.fromWeb(
              request,
              new Response(DISCOVERY_BODY, {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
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
      const secrets = Layer.mock(ServerSecretStore.ServerSecretStore)({
        get: () =>
          Effect.sync(() => {
            reads++;
            return Option.some(stored);
          }),
        set: (_name, value) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(persistStarted, undefined);
            yield* Deferred.await(releasePersist);
            stored = new Uint8Array(value);
          }),
      });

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
              request.url.endsWith("/.well-known/oauth-authorization-server")
                ? new Response(DISCOVERY_BODY, {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  })
                : Response.json(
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

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "CliTokenManager.deviceAuthorizationLogin",
  (it) => {
    it.effect(
      "requests a device code, shows it, and polls until OpenConnect grants the token",
      () =>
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
          assert.equal(
            authorization.url,
            "https://openconnect.example.test/oauth/device_authorization",
          );
          assert.equal(authorization.params.get("client_id"), "oauth_client_test");
          assert.equal(authorization.params.get("scope"), "openid profile email offline_access");

          const polls = tokenRequests(server.requests);
          assert.lengthOf(polls, 2);
          for (const poll of polls) {
            assert.equal(poll.url, "https://openconnect.example.test/oauth/token");
            assert.equal(
              poll.params.get("grant_type"),
              "urn:ietf:params:oauth:grant-type:device_code",
            );
            assert.equal(poll.params.get("device_code"), "device-code-1");
            assert.equal(poll.params.get("client_id"), "oauth_client_test");
          }
        }),
    );

    it.effect("retries a poll that never answers instead of waiting out the device code", () =>
      Effect.gen(function* () {
        const server: DeviceFlowServer = { requests: [], tokenReplies: ["stall", tokenGranted] };

        const fiber = yield* CliTokenManager.deviceAuthorizationLogin(() => Effect.void).pipe(
          Effect.provide(layerDeviceFlow(server)),
          provideTestEnv,
          Effect.forkChild,
        );
        // 5 s interval, a 10 s request timeout, then the 10 s slowed-down interval.
        yield* TestClock.adjust(Duration.seconds(25));

        assert.lengthOf(tokenRequests(server.requests), 2);
        const { token } = yield* Fiber.join(fiber);
        assert.equal(token.accessToken, "access-token-1");
      }),
    );

    it.effect("fails with a denied error when the user rejects the request", () =>
      Effect.gen(function* () {
        const server: DeviceFlowServer = {
          requests: [],
          tokenReplies: [oauthError("access_denied")],
        };

        const fiber = yield* CliTokenManager.deviceAuthorizationLogin(() => Effect.void).pipe(
          Effect.provide(layerDeviceFlow(server)),
          provideTestEnv,
          Effect.flip,
          Effect.forkChild,
        );
        yield* TestClock.adjust(Duration.seconds(5));
        const result = yield* Fiber.join(fiber);

        assert.instanceOf(result, CliTokenManager.CloudCliAuthorizationDeniedError);
        assert.lengthOf(tokenRequests(server.requests), 1);
      }),
    );

    it.effect(
      "discovers OpenConnect OAuth endpoints from T3CODE_RELAY_URL without Clerk keys",
      () =>
        Effect.gen(function* () {
          const requests: Array<string> = [];
          const openConnectHttp = Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.sync(() => {
                requests.push(request.url);
                if (
                  request.url ===
                  "https://openconnect.example.test/.well-known/oauth-authorization-server"
                ) {
                  return HttpClientResponse.fromWeb(
                    request,
                    Response.json({
                      issuer: "https://openconnect.example.test",
                      authorization_endpoint: "https://openconnect.example.test/oauth/authorize",
                      token_endpoint: "https://openconnect.example.test/oauth/token",
                      device_authorization_endpoint:
                        "https://openconnect.example.test/oauth/device_authorization",
                    }),
                  );
                }
                if (request.url === "https://openconnect.example.test/oauth/device_authorization") {
                  return HttpClientResponse.fromWeb(
                    request,
                    new Response(DEVICE_AUTHORIZATION_BODY, { status: 200 }),
                  );
                }
                return HttpClientResponse.fromWeb(
                  request,
                  new Response(tokenGranted.body, {
                    status: tokenGranted.status,
                    headers: { "content-type": "application/json" },
                  }),
                );
              }),
            ),
          );

          const fiber = yield* CliTokenManager.deviceAuthorizationLogin(() => Effect.void).pipe(
            Effect.provide(
              Layer.merge(
                openConnectHttp,
                ConfigProvider.layer(
                  ConfigProvider.fromEnv({
                    env: { T3CODE_RELAY_URL: "https://openconnect.example.test" },
                  }),
                ),
              ),
            ),
            Effect.forkChild,
          );
          yield* TestClock.adjust(Duration.seconds(5));
          const { token } = yield* Fiber.join(fiber);

          assert.equal(token.accessToken, "access-token-1");
          assert.deepEqual(requests, [
            "https://openconnect.example.test/.well-known/oauth-authorization-server",
            "https://openconnect.example.test/oauth/device_authorization",
            "https://openconnect.example.test/oauth/token",
          ]);
        }),
    );
  },
);
