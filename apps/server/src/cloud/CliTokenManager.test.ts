import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Terminal from "effect/Terminal";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { type Cloud, type CloudUser, startCloud } from "../../../cloud/src/testkit/cloudServer.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import * as CliTokenManager from "./CliTokenManager.ts";

const TEST_ENV = {
  T3CODE_RELAY_URL: "https://cloud.example.test",
};

interface RecordedTokenRequest {
  readonly url: string;
  readonly params: URLSearchParams;
}

const TestTokenResponseJson = Schema.fromJsonString(
  Schema.Struct({
    access_token: Schema.String,
    refresh_token: Schema.String,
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
        const reply = request.url.endsWith("/api/auth/device/code")
          ? { status: 200, body: DEVICE_AUTHORIZATION_BODY }
          : request.url.endsWith("/oauth2/userinfo")
            ? { status: 200, body: JSON.stringify({ email: "theo@example.test" }) }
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
  requests.filter((request) => request.url.endsWith("/oauth2/token"));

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
          if (request.url.endsWith("/oauth2/token")) {
            tokenExchangeRequests++;
            if (tokenExchangeRequests > 1) {
              return yield* Effect.die("unexpected second /oauth2/token request");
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
      assert.equal(error.message.includes("cabricode connect login"), requiresLogin);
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

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "CliTokenManager.deviceAuthorizationLogin",
  (it) => {
    it.effect("requests a device code, shows it, and polls until the cloud grants the token", () =>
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
        assert.equal(authorization.url, "https://cloud.example.test/api/auth/device/code");
        assert.equal(authorization.params.get("client_id"), "cabricode-cli");
        assert.equal(authorization.params.get("scope"), "openid profile email offline_access");

        const polls = tokenRequests(server.requests);
        assert.lengthOf(polls, 2);
        for (const poll of polls) {
          assert.equal(poll.url, "https://cloud.example.test/api/auth/oauth2/token");
          assert.equal(
            poll.params.get("grant_type"),
            "urn:ietf:params:oauth:grant-type:device_code",
          );
          assert.equal(poll.params.get("device_code"), "device-code-1");
          assert.equal(poll.params.get("client_id"), "cabricode-cli");
        }
      }),
    );
  },
);

describe("against the real cloud", () => {
  let cloud: Cloud;
  let ada: CloudUser;
  beforeAll(async () => {
    cloud = await startCloud({ allowPublicSignup: true });
    ada = await cloud.signUp("Ada");
  });
  afterAll(() => cloud.stop());

  /** Carries requests for the configured cloud address to the cloud under test. */
  const layerCloudClient = Layer.effect(
    HttpClient.HttpClient,
    Effect.map(HttpClient.HttpClient, (client) =>
      HttpClient.make((request) =>
        client.execute(
          HttpClientRequest.setUrl(
            request,
            request.url.replace(TEST_ENV.T3CODE_RELAY_URL, `http://127.0.0.1:${cloud.port}`),
          ),
        ),
      ),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer));

  const linkedMachines = (accessToken: string) =>
    Effect.promise(async () => {
      const cli = cloud.client({ authorization: `Bearer ${accessToken}` });
      return (await cli("GET", "/v1/environments")).json;
    });

  it.effect("signs in on a machine without a browser", () =>
    Effect.gen(function* () {
      const approved = yield* Deferred.make<void>();
      const login = yield* CliTokenManager.deviceAuthorizationLogin(({ userCode }) =>
        Effect.promise(async () => {
          await ada.auth("GET", `/api/auth/device?user_code=${userCode}`);
          await ada.auth("POST", "/api/auth/device/approve", { userCode });
        }).pipe(Effect.andThen(Deferred.succeed(approved, undefined))),
      ).pipe(Effect.forkChild);
      yield* Effect.raceFirst(Deferred.await(approved), Fiber.join(login));
      yield* TestClock.adjust(Duration.seconds(5));
      const { token, identity } = yield* Fiber.join(login);
      assert.equal(identity, ada.email);
      assert.deepEqual(yield* linkedMachines(token.accessToken), { environments: [] });
    }).pipe(Effect.provide(Layer.merge(layerCloudClient, NodeServices.layer)), provideTestEnv),
  );

  it.live("signs in through the browser, then renews the credential", () => {
    const layerBrowser = Layer.effect(
      ExternalLauncher.ExternalLauncher,
      Effect.map(ExternalLauncher.ExternalLauncher, (launcher) =>
        ExternalLauncher.ExternalLauncher.of({
          ...launcher,
          // A browser that is signed in to the cloud and follows its redirect back to the CLI.
          launchBrowser: (target) =>
            Effect.gen(function* () {
              const { pathname, search } = new URL(target);
              const callback = yield* Effect.promise(async () => {
                const asked = await ada.auth("GET", `${pathname}${search}`);
                const consent = new URL(asked.headers.location ?? asked.json.url);
                assert.equal(consent.pathname, "/oauth/consent");
                const approved = await ada.auth("POST", "/api/auth/oauth2/consent", {
                  accept: true,
                  oauth_query: consent.search.slice(1),
                });
                return approved.json.url as string;
              });
              const page = yield* HttpClient.get(callback);
              assert.equal(page.status, 200);
            }).pipe(Effect.provide(FetchHttpClient.layer), Effect.orDie),
        }),
      ),
    ).pipe(Layer.provide(ExternalLauncher.layer), Layer.provide(NodeServices.layer));
    const layerTerminal = Layer.effect(
      Terminal.Terminal,
      Effect.map(Terminal.Terminal, (terminal) =>
        Terminal.make({
          ...terminal,
          readInput: Effect.gen(function* () {
            const input = yield* Queue.unbounded<Terminal.UserInput>();
            yield* Queue.offer(input, {
              input: Option.none(),
              key: { name: "enter", ctrl: false, meta: false, shift: false },
            });
            return input;
          }),
        }),
      ),
    ).pipe(Layer.provide(NodeServices.layer));
    return Effect.gen(function* () {
      const manager = yield* CliTokenManager.CloudCliTokenManager;
      yield* manager.clear;
      const authorized = yield* manager.get;
      assert.ok(authorized._tag === "Authorized");
      const { token } = authorized;
      assert.equal(token.identity, ada.email);
      assert.deepEqual(yield* linkedMachines(token.accessToken), { environments: [] });

      yield* manager.store({ ...token, expiresAtEpochMs: 0 });
      const renewed = Option.getOrThrow(yield* manager.getExisting);
      assert.notEqual(renewed.refreshToken, token.refreshToken);
      assert.deepEqual(yield* linkedMachines(renewed.accessToken), { environments: [] });
    }).pipe(
      Effect.provide(
        CliTokenManager.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerCloudClient,
              layerSeededSecretStore,
              layerBrowser,
              layerTerminal,
              NodeCrypto.layer,
            ),
          ),
        ),
      ),
      provideTestEnv,
    );
  });
});
