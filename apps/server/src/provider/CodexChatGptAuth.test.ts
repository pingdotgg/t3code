// @effect-diagnostics nodeBuiltinImport:off globalFetchInEffect:off - Local mock OAuth server validates the browser callback boundary.
import * as NodeNet from "node:net";
import * as Context from "effect/Context";
import * as Scope from "effect/Scope";
import * as ServerConfig from "../config.ts";
import * as CodexManagedTokenBroker from "./CodexManagedTokenBroker.ts";
import * as NodeHttp from "node:http";
import * as NodeCrypto from "node:crypto";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Fiber from "effect/Fiber";
import * as Deferred from "effect/Deferred";
import { subscribeChatGptHandoff } from "./CodexChatGptHandoff.ts";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProviderCredentialStore from "./ProviderCredentialStore.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import { makeCodexChatGptAuth } from "./CodexChatGptAuth.ts";

const assertSameCallback = (actual: string | null, expected: string | null) => {
  const left = new URL(actual!);
  const right = new URL(expected!);
  assert.strictEqual(left.protocol, right.protocol);
  assert.strictEqual(left.hostname, right.hostname);
  assert.strictEqual(left.pathname, right.pathname);
};
const environmentIds = new WeakMap<Map<string, Uint8Array>, EnvironmentId>();
const instanceId = ProviderInstanceId.make("managed-codex-test");
const makeHarnessFor = Effect.fnUntraced(function* (
  instanceId: ProviderInstanceId,
  bytes: Map<string, Uint8Array> = new Map(),
  failAnalytics = false,
) {
  const environmentId = environmentIds.get(bytes) ?? EnvironmentId.make(NodeCrypto.randomUUID());
  environmentIds.set(bytes, environmentId);
  const environment = ServerEnvironment.ServerEnvironmentIdentity.of({
    getEnvironmentId: Effect.succeed(environmentId),
  });
  const signingKeyFor = (kid: string) => {
    const pair = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    return {
      kid,
      privateKey: pair.privateKey,
      publicJwk: { ...pair.publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" },
    };
  };
  let signingKey = signingKeyFor("test");
  let jwksRequests = 0;
  const untrustedKeys = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const signIdToken = (claims: Record<string, unknown>, privateKey: NodeCrypto.KeyObject) => {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const signingInput = `${encode({ alg: "RS256", kid: signingKey.kid })}.${encode(claims)}`;
    const signature = NodeCrypto.sign("sha256", Buffer.from(signingInput), privateKey);
    return `${signingInput}.${signature.toString("base64url")}`;
  };
  const secrets = ServerSecretStore.ServerSecretStore.of({
    get: (name) => Effect.sync(() => Option.fromUndefinedOr(bytes.get(name))),
    set: (name, value) =>
      Effect.sync(() => {
        bytes.set(name, value);
      }),
    remove: (name) =>
      Effect.sync(() => {
        bytes.delete(name);
      }),
    create: () => Effect.die("unused"),
    getOrCreateRandom: () => Effect.die("Host identity must come from the environment."),
  });
  let authorize: URL | undefined;
  let refreshes = 0;
  let revoked = false;
  let refreshError: string | undefined;
  let revocationStatus = 200;
  let codeError: string | undefined;
  const revocations: URLSearchParams[] = [];
  let transient = false;
  let invalidNonce = false;
  let identityFailure: "issuer" | "audience" | "signature" | undefined;
  let mismatchedState = false;
  let callbackClientId: string | undefined;
  let subject = "user-test";
  let email = "hidden@example.test";
  let grantScope = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
  let origin = "";
  const exchanges: URLSearchParams[] = [];
  const authorizationRequests: URL[] = [];
  const callbackResponses: { body: string; headers: Headers }[] = [];
  let returnUrl = "http://localhost:7001/welcome";
  const server = yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<NodeHttp.Server>((resolve) => {
          const server = NodeHttp.createServer(async (request, response) => {
            response.setHeader("content-type", "application/json");
            if (request.url === "/discovery") {
              response.end(
                JSON.stringify({
                  issuer: origin,
                  authorization_endpoint: `${origin}/authorize`,
                  token_endpoint: `${origin}/token`,
                  jwks_uri: `${origin}/jwks`,
                  revocation_endpoint: `${origin}/revoke`,
                }),
              );
              return;
            }
            if (request.url === "/jwks") {
              jwksRequests += 1;
              response.end(JSON.stringify({ keys: [signingKey.publicJwk] }));
              return;
            }
            if (request.url === "/revoke") {
              let text = "";
              for await (const chunk of request) text += chunk.toString();
              revocations.push(new URLSearchParams(text));
              response.statusCode = revocationStatus;
              response.end();
              return;
            }
            if (request.url === "/token") {
              let text = "";
              for await (const chunk of request) text += chunk.toString();
              assert.strictEqual(
                request.headers["content-type"],
                "application/x-www-form-urlencoded",
              );
              assert.isUndefined(request.headers.authorization);
              const body = new URLSearchParams(text);
              assert.isFalse(body.has("client_secret"));
              assert.strictEqual(body.get("resource"), `${origin}/v1`);
              exchanges.push(body);
              if (body.get("grant_type") === "refresh_token") {
                refreshes++;
                if (transient) {
                  response.statusCode = 503;
                  response.end(JSON.stringify({ error: "temporarily_unavailable" }));
                  return;
                }
                if (revoked || refreshError) {
                  response.statusCode = 400;
                  response.end(JSON.stringify({ error: refreshError ?? "invalid_grant" }));
                  return;
                }
                response.end(
                  JSON.stringify({
                    access_token: `access-${refreshes}`,
                    refresh_token: `refresh-${refreshes}`,
                    token_type: "Bearer",
                    expires_in: 3600,
                    scope: grantScope,
                  }),
                );
                return;
              }
              if (codeError) {
                response.statusCode = 400;
                response.end(JSON.stringify({ error: codeError }));
                return;
              }
              if (!authorize) {
                response.statusCode = 400;
                response.end("{}");
                return;
              }
              assertSameCallback(
                body.get("redirect_uri"),
                authorize.searchParams.get("redirect_uri"),
              );
              assert.strictEqual(
                NodeCrypto.createHash("sha256")
                  .update(body.get("code_verifier")!)
                  .digest("base64url"),
                authorize.searchParams.get("code_challenge"),
              );
              const token = signIdToken(
                {
                  nonce: invalidNonce ? "incorrect" : authorize.searchParams.get("nonce"),
                  email,
                  iss: identityFailure === "issuer" ? "https://untrusted-issuer.test" : origin,
                  aud:
                    identityFailure === "audience"
                      ? "oaiapp_untrusted_audience"
                      : body.get("client_id")!,
                  sub: subject,
                  exp: 4_102_444_800,
                },
                identityFailure === "signature" ? untrustedKeys.privateKey : signingKey.privateKey,
              );
              response.end(
                JSON.stringify({
                  access_token: "initial-access",
                  refresh_token: "initial-refresh",
                  id_token: token,
                  token_type: "Bearer",
                  expires_in: 3600,
                  scope: grantScope,
                }),
              );
              return;
            }
            response.statusCode = 404;
            response.end("{}");
          });
          server.listen(0, "127.0.0.1", () => resolve(server));
        }),
    ),
    (server) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock address");
  origin = `http://127.0.0.1:${address.port}`;
  const analyticsEvents: {
    event: string;
    properties: Readonly<Record<string, unknown>> | undefined;
  }[] = [];
  const analytics = AnalyticsService.AnalyticsService.of({
    record: (event, properties) =>
      failAnalytics
        ? Effect.die("analytics unavailable")
        : Effect.sync(() => {
            analyticsEvents.push({ event, properties });
            return true;
          }),
    flush: Effect.void,
    recordOwners: () => Effect.void,
  });
  const auth = yield* makeCodexChatGptAuth({
    instanceId,
    discoveryUrl: `${origin}/discovery`,
    resource: `${origin}/v1`,
  }).pipe(
    Effect.provideService(AnalyticsService.AnalyticsService, analytics),
    Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
    Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, environment),
  );
  const phase = (phase: string) =>
    auth.controller.subscribe("owner").pipe(
      Stream.filter((state) => state.phase === phase),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  const prepareCallback = (waiting: { authorizationUrl: string | null }) => {
    authorize = new URL(waiting.authorizationUrl!);
    authorizationRequests.push(authorize);
    const callback = new URL(authorize.searchParams.get("redirect_uri")!);
    callback.search = new URLSearchParams({
      code: "authorization-code",
      state: mismatchedState ? "unmatched-state" : authorize.searchParams.get("state")!,
      ...(callbackClientId
        ? { client_id: callbackClientId }
        : authorize.searchParams.get("client_id") === "dynamic_agent_client"
          ? { client_id: "oaiapp_test" }
          : {}),
    }).toString();
    return callback;
  };
  const startRemote = (methodId?: string) =>
    Effect.gen(function* () {
      yield* auth.controller.start("owner", Effect.void, methodId, returnUrl, "client");
      const waiting = yield* phase("waiting");
      return { waiting, callbackUrl: prepareCallback(waiting).toString() };
    });
  const signInWithMethod = (methodId?: string) =>
    Effect.gen(function* () {
      yield* auth.controller.start("owner", Effect.void, methodId, returnUrl);
      const waiting = yield* phase("waiting");
      assert.strictEqual(waiting.interaction?.type, "browser");
      const callback = prepareCallback(waiting);
      yield* Effect.promise(async () => {
        const response = await fetch(callback);
        callbackResponses.push({ body: await response.text(), headers: response.headers });
      });
    });
  const seedExpired = Effect.gen(function* () {
    const stored = yield* auth.read;
    const record = Option.getOrThrow(stored);
    const store = yield* ProviderCredentialStore.make("codex-chatgpt", instanceId).pipe(
      Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
    );
    yield* store.set(new TextEncoder().encode(JSON.stringify({ ...record, expiresAt: 0 })));
  });
  return {
    auth,
    jwksRequests: () => jwksRequests,
    rotateSigningKey: () => {
      signingKey = signingKeyFor("rotated");
    },
    analyticsEvents,
    secrets,
    environmentId,
    bytes,
    handoff: (profile: Parameters<typeof subscribeChatGptHandoff>[0]["profile"]) =>
      subscribeChatGptHandoff(
        {
          instanceId,
          environmentId,
          attemptId: "test-handoff",
          returnUrl,
          profile,
        },
        "owner",
        { discoveryUrl: `${origin}/discovery`, resource: `${origin}/v1` },
      ).pipe(Stream.provideService(AnalyticsService.AnalyticsService, analytics)),
    finishCallback: (state: { authorizationUrl: string | null }) =>
      Effect.promise(() => fetch(prepareCallback(state))),
    destination: Effect.gen(function* () {
      const destinationBytes = new Map<string, Uint8Array>();
      const destinationStore = ServerSecretStore.ServerSecretStore.of({
        ...secrets,
        get: (name) => Effect.sync(() => Option.fromUndefinedOr(destinationBytes.get(name))),
        set: (name, value) =>
          Effect.sync(() => {
            destinationBytes.set(name, value);
          }),
        remove: (name) =>
          Effect.sync(() => {
            destinationBytes.delete(name);
          }),
      });
      const destination = yield* makeCodexChatGptAuth({
        instanceId,
        discoveryUrl: `${origin}/discovery`,
        resource: `${origin}/v1`,
      }).pipe(
        Effect.provideService(AnalyticsService.AnalyticsService, analytics),
        Effect.provideService(ServerSecretStore.ServerSecretStore, destinationStore),
        Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, environment),
      );
      return { auth: destination, bytes: destinationBytes };
    }),
    bindProfile: (expectedProfileKey: string) =>
      makeCodexChatGptAuth({
        instanceId,
        expectedProfileKey,
        discoveryUrl: `${origin}/discovery`,
        resource: `${origin}/v1`,
      }).pipe(
        Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
        Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, environment),
      ),
    recreateAuth: makeCodexChatGptAuth({
      instanceId,
      discoveryUrl: `${origin}/discovery`,
      resource: `${origin}/v1`,
    }).pipe(
      Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
      Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, environment),
    ),
    startRemote,
    signIn: signInWithMethod(),
    changeAccount: signInWithMethod("chatgpt-change-account"),
    reconnectProfile: (clientId: string) => signInWithMethod(`chatgpt-profile:${clientId}`),
    phase,
    seedExpired,
    exchanges,
    authorizationRequests,
    callbackResponses,
    setReturnUrl: (value: string) => {
      returnUrl = value;
    },
    origin,
    storedRecords: () =>
      Array.from(bytes.entries()).flatMap(([, value]) => {
        const record = JSON.parse(new TextDecoder().decode(value));
        return record.sessions ?? [record];
      }),
    revocations,
    setRefreshError: (value: string | undefined) => {
      refreshError = value;
    },
    setRevocationStatus: (value: number) => {
      revocationStatus = value;
    },
    setCodeError: (value: string | undefined) => {
      codeError = value;
    },
    refreshes: () => refreshes,
    setRevoked: () => {
      revoked = true;
    },
    setTransient: (value: boolean) => {
      transient = value;
    },
    setInvalidNonce: () => {
      invalidNonce = true;
    },
    setIdentityFailure: (value: "issuer" | "audience" | "signature") => {
      identityFailure = value;
    },
    mismatchCallbackState: (value = true) => {
      mismatchedState = value;
    },
    setCallbackClientId: (value: string) => {
      callbackClientId = value;
    },
    setIdentity: (newSubject: string, newEmail: string) => {
      subject = newSubject;
      email = newEmail;
    },
    declineSharing: () => {
      grantScope = "openid profile email";
    },
  };
});
const makeHarness = makeHarnessFor(instanceId);
const provision = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(FetchHttpClient.layer, NodeServices.layer, NodePlatformCrypto.layer),
    ),
  );
it.effect(
  "changing account registers a new user-owned client and then reuses that registration",
  () =>
    provision(
      Effect.gen(function* () {
        const h = yield* makeHarness;
        yield* h.signIn;
        yield* h.phase("succeeded");
        h.setCallbackClientId("oaiapp_other_account");
        h.setIdentity("other-user", "other@example.test");
        yield* h.changeAccount;
        yield* h.phase("succeeded");
        assert.strictEqual(
          h.authorizationRequests[1]!.searchParams.get("client_id"),
          "dynamic_agent_client",
        );
        assert.strictEqual(h.exchanges[1]!.get("client_id"), "oaiapp_other_account");
        const saved = Option.getOrThrow(yield* h.auth.read);
        assert.strictEqual(saved.clientId, "oaiapp_other_account");
        assert.strictEqual(saved.subject, "other-user");
        assert.strictEqual(saved.email, "other@example.test");
        const redirectUri = h.authorizationRequests[1]!.searchParams.get("redirect_uri");
        yield* h.signIn;
        yield* h.phase("succeeded");
        assert.strictEqual(
          h.authorizationRequests[2]!.searchParams.get("client_id"),
          "oaiapp_other_account",
        );
        assertSameCallback(
          h.authorizationRequests[2]!.searchParams.get("redirect_uri"),
          redirectUri,
        );
      }),
    ),
);
it.effect.each(["identity", "sharing"] as const)(
  "failed account change preserves the original credentials and registration: %s",
  (failure) =>
    provision(
      Effect.gen(function* () {
        const h = yield* makeHarness;
        yield* h.signIn;
        yield* h.phase("succeeded");
        const before = h.storedRecords();
        h.setCallbackClientId("oaiapp_other_account");
        if (failure === "identity") h.setInvalidNonce();
        else h.declineSharing();
        yield* h.changeAccount;
        yield* h.phase("failed");
        assert.strictEqual(
          h.authorizationRequests[1]!.searchParams.get("client_id"),
          "dynamic_agent_client",
        );
        if (failure === "sharing") {
          assert.deepEqual(
            Option.getOrThrow(yield* h.auth.read),
            before.find((record) => record.accessToken),
          );
          assert.lengthOf(h.storedRecords().find((record) => record.profiles).profiles, 2);
        } else assert.deepEqual(h.storedRecords(), before);
      }),
    ),
);
it.effect("reauthorizes on an available port when the original callback port is occupied", () =>
  provision(
    Effect.gen(function* () {
      const h = yield* makeHarness;
      yield* h.signIn;
      yield* h.phase("succeeded");
      const port = Number(
        new URL(h.authorizationRequests[0]!.searchParams.get("redirect_uri")!).port,
      );
      yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<NodeHttp.Server>((resolve, reject) => {
              const server = NodeHttp.createServer();
              server.once("error", reject);
              server.listen(port, "127.0.0.1", () => resolve(server));
            }),
        ),
        (server) =>
          Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
      );
      yield* h.signIn;
      yield* h.phase("succeeded");
      assert.notStrictEqual(
        Number(new URL(h.authorizationRequests[1]!.searchParams.get("redirect_uri")!).port),
        port,
      );
      assert.strictEqual(h.authorizationRequests[1]!.searchParams.get("client_id"), "oaiapp_test");
      assert.strictEqual(h.exchanges.length, 2);
    }),
  ),
);
it.effect("reauthorizes a registration without persisting its original port", () =>
  provision(
    Effect.gen(function* () {
      const bytes = new Map<string, Uint8Array>();
      const h = yield* makeHarnessFor(instanceId, bytes);
      yield* h.signIn;
      yield* h.phase("succeeded");
      yield* h.auth.revoke;
      for (const [key, value] of bytes) {
        const record = JSON.parse(new TextDecoder().decode(value));
        if (record.profiles)
          bytes.set(key, new TextEncoder().encode(JSON.stringify({ clientId: "oaiapp_test" })));
      }
      yield* h.signIn;
      yield* h.phase("succeeded");
      assert.strictEqual(h.authorizationRequests[1]!.searchParams.get("client_id"), "oaiapp_test");
      assert.strictEqual(new URL(h.exchanges[1]!.get("redirect_uri")!).hostname, "127.0.0.1");
    }),
  ),
);

it.effect(
  "separate Codex accounts register independently and disconnect only their own tokens",
  () =>
    provision(
      Effect.gen(function* () {
        const bytes = new Map<string, Uint8Array>();
        const personal = yield* makeHarnessFor(ProviderInstanceId.make("codex_personal"), bytes);
        const work = yield* makeHarnessFor(ProviderInstanceId.make("codex_work"), bytes);
        yield* personal.signIn;
        yield* personal.phase("succeeded");
        const personalCredentials = Option.getOrThrow(yield* personal.auth.read);
        assert.isTrue(Option.isNone(yield* work.auth.read));
        yield* work.signIn;
        yield* work.phase("succeeded");
        assert.strictEqual(
          work.authorizationRequests[0]!.searchParams.get("client_id"),
          "dynamic_agent_client",
        );
        assert.notStrictEqual(
          personal.auth.controller.credentialBinding?.key,
          work.auth.controller.credentialBinding?.key,
        );
        yield* work.auth.controller.logout(Effect.void);
        assert.isTrue(Option.isNone(yield* work.auth.read));
        assert.deepEqual(Option.getOrThrow(yield* personal.auth.read), personalCredentials);
      }),
    ),
);
it.effect(
  "emits the guide's first-time authorization request and fresh reauthorization values",
  () =>
    provision(
      Effect.gen(function* () {
        const h = yield* makeHarness;
        yield* h.signIn;
        yield* h.phase("succeeded");
        assert.include(
          h.callbackResponses[0]!.body,
          'content="1;url=http://localhost:7001/welcome"',
        );
        const first = h.authorizationRequests[0]!;
        assert.strictEqual(
          first.searchParams.get("ext_agent_host_id"),
          `urn:uuid:${h.environmentId}`,
        );
        assert.strictEqual(first.origin, h.origin);
        assert.strictEqual(first.pathname, "/authorize");
        assert.deepEqual(Array.from(first.searchParams.keys()).sort(), [
          "agent_name_hint",
          "client_id",
          "code_challenge",
          "code_challenge_method",
          "ext_agent_host_id",
          "nonce",
          "redirect_uri",
          "resource",
          "response_type",
          "scope",
          "state",
        ]);
        assert.strictEqual(first.searchParams.get("client_id"), "dynamic_agent_client");
        assert.strictEqual(first.searchParams.get("agent_name_hint"), "T3 Code");
        assert.strictEqual(first.searchParams.get("response_type"), "code");
        assert.strictEqual(
          first.searchParams.get("scope"),
          "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
        );
        assert.strictEqual(first.searchParams.get("resource"), `${h.origin}/v1`);
        assert.strictEqual(first.searchParams.get("code_challenge_method"), "S256");
        const callback = new URL(first.searchParams.get("redirect_uri")!);
        assert.strictEqual(callback.protocol, "http:");
        assert.strictEqual(callback.hostname, "127.0.0.1");
        assert.strictEqual(callback.pathname, "/auth/callback");
        assert.isAbove(Number(callback.port), 0);
        for (const key of ["state", "nonce", "code_challenge"]) {
          assert.match(first.searchParams.get(key)!, /^[A-Za-z0-9_-]{43}$/u);
        }
        assert.notStrictEqual(first.searchParams.get("state"), first.searchParams.get("nonce"));
        const originalIdToken = Option.getOrThrow(yield* h.auth.read).idToken;
        yield* h.signIn;
        yield* h.phase("succeeded");
        const second = h.authorizationRequests[1]!;
        assert.strictEqual(second.searchParams.get("client_id"), "oaiapp_test");
        assert.isFalse(second.searchParams.has("agent_name_hint"));
        assert.strictEqual(second.searchParams.get("login_hint"), "hidden@example.test");
        assert.strictEqual(second.searchParams.get("id_token_hint"), originalIdToken);
        assert.strictEqual(
          second.searchParams.get("ext_agent_host_id"),
          first.searchParams.get("ext_agent_host_id"),
        );
        assertSameCallback(
          second.searchParams.get("redirect_uri"),
          first.searchParams.get("redirect_uri"),
        );
        assert.deepEqual(
          Array.from(second.searchParams.keys()).sort(),
          [
            ...Array.from(first.searchParams.keys()).filter((key) => key !== "agent_name_hint"),
            "login_hint",
            "id_token_hint",
          ].sort(),
        );
        for (const key of ["state", "nonce", "code_challenge"]) {
          assert.notStrictEqual(first.searchParams.get(key), second.searchParams.get(key));
        }
        yield* h.auth.controller.logout(Effect.void);
        yield* h.signIn;
        yield* h.phase("succeeded");
        const reconnect = h.authorizationRequests[2]!;
        assert.strictEqual(reconnect.searchParams.get("client_id"), "oaiapp_test");
        assertSameCallback(
          reconnect.searchParams.get("redirect_uri"),
          first.searchParams.get("redirect_uri"),
        );
        assert.isFalse(reconnect.searchParams.has("agent_name_hint"));
        assert.isFalse(reconnect.searchParams.has("id_token_hint"));
        assert.strictEqual(reconnect.searchParams.get("login_hint"), "hidden@example.test");
        assert.strictEqual(
          reconnect.searchParams.get("ext_agent_host_id"),
          first.searchParams.get("ext_agent_host_id"),
        );
        assert.strictEqual(
          h.exchanges[2]!.get("redirect_uri"),
          reconnect.searchParams.get("redirect_uri"),
        );
        assert.strictEqual(h.jwksRequests(), 1);
        h.rotateSigningKey();
        yield* h.auth.controller.logout(Effect.void);
        yield* h.signIn;
        yield* h.phase("succeeded");
        assert.strictEqual(h.jwksRequests(), 2);
        yield* TestClock.adjust("10 minutes");
        yield* h.auth.controller.logout(Effect.void);
        yield* h.signIn;
        yield* h.phase("succeeded");
        assert.strictEqual(h.jwksRequests(), 3);
      }),
    ),
);
it.effect(
  "returns to the initiating client only after sign-in has verified and saved credentials",
  () =>
    provision(
      Effect.gen(function* () {
        const h = yield* makeHarness;
        h.setReturnUrl(
          "http://localhost:7001/settings/providers?instanceId=codex_work&code=secret-code",
        );
        yield* h.signIn;
        assert.isTrue(Option.isSome(yield* h.auth.read));
        const response = h.callbackResponses[0]!;
        assert.include(response.headers.get("content-type")!, "text/html");
        assert.strictEqual(response.headers.get("cache-control"), "no-store");
        assert.strictEqual(response.headers.get("referrer-policy"), "no-referrer");
        assert.include(response.headers.get("content-security-policy")!, "default-src 'none'");
        assert.include(response.body, "You're signed in".replace("'", "&#39;"));
        assert.include(
          response.body,
          'content="1;url=http://localhost:7001/settings/providers?instanceId=codex_work"',
        );
        assert.notInclude(response.body, "secret-code");
        assert.include(response.body, 'history.replaceState(null,"","/auth/callback")');
        assert.notInclude(response.body, "authorization-code");
        assert.notInclude(response.body, "initial-access");
        assert.notInclude(response.body, "hidden@example.test");
      }),
    ),
);
it.effect(
  "does not redirect to an arbitrary return URL or claim success after verification fails",
  () =>
    provision(
      Effect.gen(function* () {
        const h = yield* makeHarness;
        h.setReturnUrl("https://attacker.example/welcome");
        h.setInvalidNonce();
        yield* h.signIn;
        yield* h.phase("failed");
        const response = h.callbackResponses[0]!;
        assert.include(response.body, "Sign-in couldn&#39;t finish");
        assert.notInclude(response.body, 'http-equiv="refresh"');
        assert.notInclude(response.body, "attacker.example");
        assert.isTrue(Option.isNone(yield* h.auth.read));
      }),
    ),
);
it.effect(
  "verifies registration, PKCE, identity and persists rotating refresh before concurrent access",
  () =>
    provision(
      Effect.gen(function* () {
        const h = yield* makeHarness;
        yield* h.signIn;
        yield* h.phase("succeeded");
        assert.strictEqual(Option.getOrThrow(yield* h.auth.read).subject, "user-test");
        assert.strictEqual(h.exchanges[0]?.get("client_id"), "oaiapp_test");
        // 2 minutes left on the one-hour token: inside the renewal margin ahead of Codex's helper cache.
        yield* TestClock.adjust("3480 seconds");
        const records = yield* Effect.all([h.auth.access, h.auth.access], {
          concurrency: "unbounded",
        });
        assert.strictEqual(h.refreshes(), 1);
        assert.strictEqual(records[0].accessToken, "access-1");
        assert.strictEqual(records[1].refreshToken, "refresh-1");
        assert.isNull(h.exchanges[1]?.get("scope"));
        // An immediate follow-up reuses the freshly renewed token instead of rotating again.
        assert.strictEqual((yield* h.auth.access).accessToken, "access-1");
        assert.strictEqual(h.refreshes(), 1);
        yield* h.auth.controller.logout(Effect.void);
        assert.isTrue(Option.isNone(yield* h.auth.read));
      }),
    ),
);
it.effect("rejects invalid ID token nonce without saving credentials", () =>
  provision(
    Effect.gen(function* () {
      const h = yield* makeHarness;
      h.setInvalidNonce();
      yield* h.signIn;
      assert.include((yield* h.phase("failed")).message!, "could not be verified");
      assert.isTrue(Option.isNone(yield* h.auth.read));
    }),
  ),
);
it.effect("retains identity after declined sharing but never admits inference", () =>
  provision(
    Effect.gen(function* () {
      const h = yield* makeHarness;
      h.declineSharing();
      yield* h.signIn;
      yield* h.phase("failed");
      assert.isTrue(Option.isSome(yield* h.auth.read));
      const result = yield* h.auth.access.pipe(Effect.result);
      assert.strictEqual(result._tag, "Failure");
      assert.strictEqual(h.refreshes(), 0);
    }),
  ),
);
it.effect("clears revoked refresh credentials and does not replay them", () =>
  provision(
    Effect.gen(function* () {
      const h = yield* makeHarness;
      yield* h.signIn;
      yield* h.phase("succeeded");
      yield* h.seedExpired;
      h.setRevoked();
      yield* h.auth.access.pipe(Effect.result);
      yield* h.auth.access.pipe(Effect.result);
      assert.strictEqual(h.refreshes(), 1);
      assert.isTrue(Option.isNone(yield* h.auth.read));
    }),
  ),
);

it.effect(
  "preserves credentials through temporary renewal failure and retries the latest refresh",
  () =>
    provision(
      Effect.gen(function* () {
        const h = yield* makeHarness;
        yield* h.signIn;
        yield* h.phase("succeeded");
        yield* h.seedExpired;
        h.setTransient(true);
        yield* h.auth.access.pipe(Effect.result);
        assert.strictEqual(Option.getOrThrow(yield* h.auth.read).refreshToken, "initial-refresh");
        h.setTransient(false);
        const renewed = yield* h.auth.access;
        assert.strictEqual(renewed.refreshToken, "refresh-2");
        assert.strictEqual(h.exchanges.at(-1)?.get("refresh_token"), "initial-refresh");
      }),
    ),
);

it.effect(
  "returns an unexpired bearer on transient renewal failure inside the margin, but rejects denials, expired fallback, and revoked grants",
  () =>
    provision(
      Effect.gen(function* () {
        const h = yield* makeHarness;
        yield* h.signIn;
        yield* h.phase("succeeded");
        const initial = Option.getOrThrow(yield* h.auth.read);
        // Enter the 3-minute renewal margin with 2 minutes left on the valid bearer.
        yield* TestClock.adjust("58 minutes");
        h.setTransient(true);
        const fallback = yield* h.auth.access;
        assert.strictEqual(fallback.accessToken, initial.accessToken);
        assert.strictEqual(h.refreshes(), 1);
        assert.isTrue(Option.isSome(yield* h.auth.read));

        // Explicit 4xx denials must fail instead of falling back to the old bearer.
        h.setTransient(false);
        for (const code of ["access_denied", "invalid_token"]) {
          h.setRefreshError(code);
          const denied = yield* Effect.flip(h.auth.access);
          assert.strictEqual(denied.operation, "refresh");
          assert.isTrue(Option.isSome(yield* h.auth.read));
        }

        // Permanent grant rejection must still clear credentials and fail even before expiresAt.
        h.setRefreshError(undefined);
        h.setRevoked();
        const revoked = yield* Effect.flip(h.auth.access);
        assert.strictEqual(revoked.operation, "refresh");
        assert.isTrue(Option.isNone(yield* h.auth.read));
      }),
    ),
);

it.effect(
  "disconnect retains the remembered account profile while a different account registers afresh",
  () =>
    provision(
      Effect.gen(function* () {
        const h = yield* makeHarness;
        yield* h.signIn;
        yield* h.phase("succeeded");
        assert.strictEqual(
          h.authorizationRequests[0]?.searchParams.get("client_id"),
          "dynamic_agent_client",
        );
        yield* h.auth.controller.logout(Effect.void);
        assert.isTrue(Option.isNone(yield* h.auth.read));
        assert.deepEqual(h.storedRecords(), [
          {
            profiles: [
              {
                clientId: "oaiapp_test",
                connectionLabel: "Connection 1",
                sharingEnabled: true,
                redirectUri: h.authorizationRequests[0]!.searchParams.get("redirect_uri"),
                subject: "user-test",
                email: "hidden@example.test",
              },
            ],
            lastClientId: "oaiapp_test",
          },
        ]);
        const disconnected = yield* h.auth.controller
          .subscribe("owner")
          .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
        assert.include(
          disconnected.methods!.find((method) => method.id === "chatgpt")!.description!,
          "hidden@example.test",
        );
        assert.strictEqual(
          disconnected.methods!.find((method) => method.id === "chatgpt")!.accountEmail,
          "hidden@example.test",
        );
        assert.strictEqual(
          disconnected.methods!.find((method) => method.id === "chatgpt-profile:oaiapp_test")!
            .accountEmail,
          "hidden@example.test",
        );
        assert.strictEqual((yield* h.auth.access.pipe(Effect.result))._tag, "Failure");
        assert.strictEqual(h.refreshes(), 0);
        h.setCallbackClientId("oaiapp_different_workspace");
        h.setIdentity("different-user", "different@example.test");
        yield* h.changeAccount;
        yield* h.phase("succeeded");
        assert.strictEqual(
          h.authorizationRequests[1]?.searchParams.get("client_id"),
          "dynamic_agent_client",
        );
        assert.strictEqual(h.exchanges[1]?.get("client_id"), "oaiapp_different_workspace");
        assert.strictEqual(Option.getOrThrow(yield* h.auth.read).subject, "different-user");
      }),
    ),
);

it.effect("rejects mismatched callback state and keeps waiting for the real redirect", () =>
  provision(
    Effect.gen(function* () {
      const h = yield* makeHarness;
      h.mismatchCallbackState();
      yield* h.signIn;
      assert.include(h.callbackResponses[0]!.body, "does not belong to the active sign-in");
      assert.strictEqual(h.exchanges.length, 0);
      assert.deepEqual(h.storedRecords(), []);
      assert.isTrue(Option.isNone(yield* h.auth.read));
      h.mismatchCallbackState(false);
      const waiting = yield* h.phase("waiting");
      const redirectUri = new URL(waiting.authorizationUrl!).searchParams.get("redirect_uri")!;
      const unparsable = yield* Effect.promise(() => fetch(`${new URL(redirectUri).origin}//`));
      assert.strictEqual(unparsable.status, 404);
      yield* h.finishCallback(waiting);
      yield* h.phase("succeeded");
      assert.strictEqual(h.exchanges.length, 1);
    }),
  ),
);
it.effect.each(["issuer", "audience", "signature"] as const)(
  "rejects ID token %s verification before saving tokens or registration",
  (invalidClaim) =>
    provision(
      Effect.gen(function* () {
        const h = yield* makeHarness;
        h.setIdentityFailure(invalidClaim);
        yield* h.signIn;
        assert.include((yield* h.phase("failed")).message!, "could not be verified");
        assert.strictEqual(h.exchanges.length, 1);
        assert.deepEqual(h.storedRecords(), []);
        assert.isTrue(Option.isNone(yield* h.auth.read));
      }),
    ),
);
it.effect.each([
  { revoked: false, label: "without changing the current account" },
  { revoked: true, label: "after token removal" },
])("rejects conflicting callback client ID on reauthorization $label", ({ revoked }) =>
  provision(
    Effect.gen(function* () {
      const h = yield* makeHarness;
      yield* h.signIn;
      yield* h.phase("succeeded");
      if (revoked) yield* h.auth.revoke;
      const before = h.storedRecords();
      h.setCallbackClientId("oaiapp_untrusted_callback");
      yield* h.signIn;
      assert.include((yield* h.phase("failed")).message!, "registration is incomplete");
      assert.strictEqual(h.authorizationRequests[1]?.searchParams.get("client_id"), "oaiapp_test");
      assert.strictEqual(h.exchanges.length, 1);
      assert.deepEqual(h.storedRecords(), before);
      assert.strictEqual(Option.isNone(yield* h.auth.read), revoked);
    }),
  ),
);

it.effect(
  "completes remote sign-in on the owning environment and reuses its exact callback for reauthorization",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarnessFor(instanceId);
      const first = yield* harness.startRemote();
      assert.isTrue(
        first.waiting.interaction?.type === "browser" && first.waiting.interaction.acceptsCallback,
      );
      yield* harness.auth.controller.complete("owner", {
        flowId: first.waiting.flowId!,
        callbackUrl: first.callbackUrl,
      });
      yield* harness.phase("succeeded");
      assert.strictEqual(Option.getOrThrow(yield* harness.auth.read).email, "hidden@example.test");
      const second = yield* harness.startRemote();
      assertSameCallback(second.callbackUrl, first.callbackUrl);
      assert.strictEqual(
        new URL(second.waiting.authorizationUrl!).searchParams.get("client_id"),
        "oaiapp_test",
      );
      yield* harness.auth.controller.complete("owner", {
        flowId: second.waiting.flowId!,
        callbackUrl: second.callbackUrl,
      });
      yield* harness.phase("succeeded");
      assert.strictEqual(harness.exchanges.length, 2);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer, FetchHttpClient.layer),
      ),
    ),
);

it.effect(
  "rejects foreign clients and malformed remote callbacks without consuming the owner's sign-in",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarnessFor(instanceId);
      const { waiting, callbackUrl } = yield* harness.startRemote();
      assert.isTrue(Option.isNone(yield* harness.auth.read));
      yield* Effect.flip(
        harness.auth.controller.complete("other-client", { flowId: waiting.flowId!, callbackUrl }),
      );
      const wrongPort = new URL(callbackUrl);
      wrongPort.port = wrongPort.port === "65535" ? "65534" : "65535";
      for (const invalid of [
        wrongPort.toString(),
        callbackUrl.replace("/auth/callback", "/other"),
        callbackUrl + "&state=foreign",
        callbackUrl + "&code=duplicate",
        callbackUrl + "&error=access_denied",
        callbackUrl.replace("127.0.0.1", "attacker.example"),
      ]) {
        yield* Effect.flip(
          harness.auth.controller.complete("owner", {
            flowId: waiting.flowId!,
            callbackUrl: invalid,
          }),
        );
      }
      assert.strictEqual(harness.exchanges.length, 0);
      assert.isTrue(Option.isNone(yield* harness.auth.read));
      yield* harness.auth.controller.complete("owner", { flowId: waiting.flowId!, callbackUrl });
      yield* harness.phase("succeeded");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer, FetchHttpClient.layer),
      ),
    ),
);

it.effect("keeps simultaneous remote accounts and environments independent", () =>
  Effect.gen(function* () {
    const first = yield* makeHarnessFor(instanceId);
    const second = yield* makeHarnessFor(instanceId);
    second.setIdentity("other-user", "other@example.test");
    second.setCallbackClientId("oaiapp_other");
    const a = yield* first.startRemote();
    const b = yield* second.startRemote();
    assert.notStrictEqual(
      new URL(a.waiting.authorizationUrl!).searchParams.get("ext_agent_host_id"),
      new URL(b.waiting.authorizationUrl!).searchParams.get("ext_agent_host_id"),
    );
    yield* Effect.flip(
      first.auth.controller.complete("owner", {
        flowId: a.waiting.flowId!,
        callbackUrl: b.callbackUrl,
      }),
    );
    yield* first.auth.controller.complete("owner", {
      flowId: a.waiting.flowId!,
      callbackUrl: a.callbackUrl,
    });
    yield* second.auth.controller.complete("owner", {
      flowId: b.waiting.flowId!,
      callbackUrl: b.callbackUrl,
    });
    yield* first.phase("succeeded");
    yield* second.phase("succeeded");
    assert.strictEqual(Option.getOrThrow(yield* first.auth.read).subject, "user-test");
    assert.strictEqual(Option.getOrThrow(yield* second.auth.read).subject, "other-user");
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer, FetchHttpClient.layer),
    ),
  ),
);

it.effect(
  "reconnects after Disconnect and restart with the same client and host on an available port",
  () =>
    provision(
      Effect.gen(function* () {
        const bytes = new Map<string, Uint8Array>();
        const first = yield* makeHarnessFor(instanceId, bytes);
        yield* first.signIn;
        yield* first.phase("succeeded");
        const redirectUri = first.authorizationRequests[0]!.searchParams.get("redirect_uri");
        yield* first.auth.controller.logout(Effect.void);
        const restarted = yield* makeHarnessFor(instanceId, bytes);
        yield* restarted.signIn;
        yield* restarted.phase("succeeded");
        assert.strictEqual(
          restarted.authorizationRequests[0]!.searchParams.get("client_id"),
          "oaiapp_test",
        );
        assertSameCallback(
          restarted.authorizationRequests[0]!.searchParams.get("redirect_uri"),
          redirectUri,
        );
        assert.strictEqual(
          restarted.exchanges[0]!.get("redirect_uri"),
          restarted.authorizationRequests[0]!.searchParams.get("redirect_uri"),
        );
        assert.strictEqual(Option.getOrThrow(yield* restarted.auth.read).subject, "user-test");
      }),
    ),
);

it.effect.each([
  { disconnected: false, label: "while connected" },
  { disconnected: true, label: "after Disconnect" },
])("rejects a different verified identity during saved-profile reauth $label", ({ disconnected }) =>
  provision(
    Effect.gen(function* () {
      const h = yield* makeHarness;
      yield* h.signIn;
      yield* h.phase("succeeded");
      if (disconnected) yield* h.auth.controller.logout(Effect.void);
      const before = h.storedRecords();
      h.setIdentity("another-user", "another@example.test");
      yield* h.signIn;
      assert.include((yield* h.phase("failed")).message!, "different ChatGPT account");
      assert.deepEqual(h.storedRecords(), before);
      assert.strictEqual(Option.isNone(yield* h.auth.read), disconnected);
    }),
  ),
);

it.effect(
  "retains both profiles and reuses the original account's client and callback when returning from another account",
  () =>
    provision(
      Effect.gen(function* () {
        const bytes = new Map<string, Uint8Array>();
        const first = yield* makeHarnessFor(instanceId, bytes);
        yield* first.signIn;
        yield* first.phase("succeeded");
        const redirectUri = first.authorizationRequests[0]!.searchParams.get("redirect_uri");
        first.setIdentity("other-user", "other@example.test");
        first.setCallbackClientId("oaiapp_other_account");
        yield* first.changeAccount;
        const changed = yield* first.phase("succeeded");
        assert.isTrue(
          changed.methods!.some((method) => method.id === "chatgpt-profile:oaiapp_test"),
        );
        assert.isTrue(
          changed.methods!.some((method) => method.id === "chatgpt-profile:oaiapp_other_account"),
        );
        yield* first.auth.controller.logout(Effect.void);
        const restarted = yield* makeHarnessFor(instanceId, bytes);
        yield* restarted.reconnectProfile("oaiapp_test");
        yield* restarted.phase("succeeded");
        assert.strictEqual(
          restarted.authorizationRequests[0]!.searchParams.get("client_id"),
          "oaiapp_test",
        );
        assertSameCallback(
          restarted.authorizationRequests[0]!.searchParams.get("redirect_uri"),
          redirectUri,
        );
        assert.strictEqual(Option.getOrThrow(yield* restarted.auth.read).subject, "user-test");
      }),
    ),
);

it.effect("preserves legacy profiles with the same email and subject", () =>
  provision(
    Effect.gen(function* () {
      const bytes = new Map<string, Uint8Array>();
      const h = yield* makeHarnessFor(instanceId, bytes);
      yield* h.signIn;
      yield* h.phase("succeeded");
      const redirectUri = h.authorizationRequests[0]!.searchParams.get("redirect_uri");
      for (const [key, value] of bytes) {
        const record = JSON.parse(new TextDecoder().decode(value));
        if (record.profiles)
          bytes.set(
            key,
            new TextEncoder().encode(
              JSON.stringify({
                ...record,
                profiles: [
                  { ...record.profiles[0], clientId: "oaiapp_old_duplicate" },
                  ...record.profiles,
                ],
              }),
            ),
          );
      }
      const restarted = yield* makeHarnessFor(instanceId, bytes);
      const state = yield* restarted.auth.controller.subscribe("owner").pipe(
        Stream.filter((state) => state.methods != null),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.deepEqual(
        state
          .methods!.filter((method) => method.id.startsWith("chatgpt-profile:"))
          .map((method) => method.id),
        ["chatgpt-profile:oaiapp_test", "chatgpt-profile:oaiapp_old_duplicate"],
      );
      yield* restarted.signIn;
      yield* restarted.phase("succeeded");
      assert.strictEqual(
        restarted.authorizationRequests[0]!.searchParams.get("client_id"),
        "oaiapp_test",
      );
      assertSameCallback(
        restarted.authorizationRequests[0]!.searchParams.get("redirect_uri"),
        redirectUri,
      );
      assert.lengthOf(restarted.storedRecords().find((record) => record.profiles).profiles, 2);
    }),
  ),
);

it.effect("keeps distinct verified identities even when their email matches", () =>
  provision(
    Effect.gen(function* () {
      const h = yield* makeHarness;
      yield* h.signIn;
      yield* h.phase("succeeded");
      h.setIdentity("other-user", "hidden@example.test");
      h.setCallbackClientId("oaiapp_other_account");
      yield* h.changeAccount;
      const changed = yield* h.phase("succeeded");
      assert.lengthOf(
        changed.methods!.filter((method) => method.id.startsWith("chatgpt-profile:")),
        2,
      );
    }),
  ),
);

it.effect(
  "migrates a legacy registration and retains its verified identity when credentials are cleared",
  () =>
    provision(
      Effect.gen(function* () {
        const bytes = new Map<string, Uint8Array>();
        const first = yield* makeHarnessFor(instanceId, bytes);
        yield* first.signIn;
        yield* first.phase("succeeded");
        const redirectUri = first.authorizationRequests[0]!.searchParams.get("redirect_uri");
        for (const [key, value] of bytes) {
          const saved = JSON.parse(new TextDecoder().decode(value));
          if (saved.profiles)
            bytes.set(
              key,
              new TextEncoder().encode(JSON.stringify({ clientId: "oaiapp_test", redirectUri })),
            );
        }
        yield* first.auth.revoke;
        assert.deepEqual(first.storedRecords(), [
          {
            profiles: [
              {
                clientId: "oaiapp_test",
                connectionLabel: "Connection 1",
                redirectUri,
                subject: "user-test",
                email: "hidden@example.test",
              },
            ],
            lastClientId: "oaiapp_test",
          },
        ]);
        const restarted = yield* makeHarnessFor(instanceId, bytes);
        restarted.setIdentity("another-user", "another@example.test");
        yield* restarted.signIn;
        assert.include((yield* restarted.phase("failed")).message!, "different ChatGPT account");
        assert.isTrue(Option.isNone(yield* restarted.auth.read));
        assert.strictEqual(
          restarted.authorizationRequests[0]!.searchParams.get("ext_agent_host_id"),
          first.authorizationRequests[0]!.searchParams.get("ext_agent_host_id"),
        );
      }),
    ),
);

it.effect("declined sharing on an older profile does not replace the active account", () =>
  provision(
    Effect.gen(function* () {
      const h = yield* makeHarness;
      yield* h.signIn;
      yield* h.phase("succeeded");
      h.setIdentity("other-user", "other@example.test");
      h.setCallbackClientId("oaiapp_other_account");
      yield* h.changeAccount;
      yield* h.phase("succeeded");
      const before = h.storedRecords();
      h.setIdentity("user-test", "hidden@example.test");
      h.setCallbackClientId("oaiapp_test");
      h.declineSharing();
      yield* h.reconnectProfile("oaiapp_test");
      assert.include(
        (yield* h.phase("failed")).message!,
        "existing ChatGPT connection is unchanged",
      );
      assert.deepEqual(
        Option.getOrThrow(yield* h.auth.read),
        before.find((record) => record.clientId === "oaiapp_other_account"),
      );
    }),
  ),
);

it.effect.each([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
  "invalid_client",
  "invalid_token",
])("refresh recovery follows the machine-readable code: %s", (code) =>
  provision(
    Effect.gen(function* () {
      const h = yield* makeHarness;
      yield* h.signIn;
      yield* h.phase("succeeded");
      yield* h.seedExpired;
      h.setRefreshError(code);
      yield* Effect.flip(h.auth.access);
      assert.strictEqual(
        Option.isNone(yield* h.auth.read),
        !["invalid_client", "invalid_token"].includes(code),
      );
      assert.isTrue(
        h
          .storedRecords()
          .some((record) =>
            record.profiles?.some(
              (profile: { clientId: string }) => profile.clientId === "oaiapp_test",
            ),
          ),
      );
    }),
  ),
);

it.effect(
  "logout revokes the latest refresh token with the selected client and clears its ID hint",
  () =>
    provision(
      Effect.gen(function* () {
        const h = yield* makeHarness;
        yield* h.signIn;
        yield* h.phase("succeeded");
        const host = h.authorizationRequests[0]!.searchParams.get("ext_agent_host_id");
        assert.match(host!, /^urn:uuid:[0-9a-f-]{36}$/u);
        yield* h.seedExpired;
        yield* h.auth.access;
        const state = yield* h.auth.controller.logout(Effect.void);
        assert.strictEqual(state.message, "Signed out.");
        assert.deepEqual(Array.from(h.revocations[0]!), [
          ["token", "refresh-1"],
          ["token_type_hint", "refresh_token"],
          ["client_id", "oaiapp_test"],
        ]);
        assert.isTrue(Option.isNone(yield* h.auth.read));
        yield* h.signIn;
        yield* h.phase("succeeded");
        assert.isFalse(h.authorizationRequests[1]!.searchParams.has("id_token_hint"));
        assert.strictEqual(h.authorizationRequests[1]!.searchParams.get("ext_agent_host_id"), host);
      }),
    ),
);

it.effect(
  "reauth hints come from the selected profile, including after another profile logs out",
  () =>
    provision(
      Effect.gen(function* () {
        const h = yield* makeHarness;
        yield* h.signIn;
        yield* h.phase("succeeded");
        const personal = Option.getOrThrow(yield* h.auth.read);
        h.setCallbackClientId("oaiapp_work");
        h.setIdentity("work-user", "work@example.test");
        yield* h.changeAccount;
        yield* h.phase("succeeded");
        assert.isFalse(h.authorizationRequests[1]!.searchParams.has("id_token_hint"));
        assert.isFalse(h.authorizationRequests[1]!.searchParams.has("login_hint"));
        yield* h.auth.controller.logout(Effect.void);
        h.setCallbackClientId("oaiapp_test");
        h.setIdentity("user-test", "hidden@example.test");
        yield* h.reconnectProfile("oaiapp_test");
        yield* h.phase("succeeded");
        assert.strictEqual(
          h.authorizationRequests[2]!.searchParams.get("id_token_hint"),
          personal.idToken,
        );
        assert.strictEqual(
          h.authorizationRequests[2]!.searchParams.get("login_hint"),
          personal.email,
        );
      }),
    ),
);

it.effect("an expired initial code retains the issued ID for a fresh authorization", () =>
  provision(
    Effect.gen(function* () {
      const h = yield* makeHarness;
      h.setCodeError("invalid_grant");
      yield* h.signIn;
      const failed = yield* h.phase("failed");
      assert.isTrue(Option.isNone(yield* h.auth.read));
      assert.isTrue(failed.methods!.some((method) => method.id === "chatgpt-profile:oaiapp_test"));
      h.setCodeError(undefined);
      yield* h.reconnectProfile("oaiapp_test");
      yield* h.phase("succeeded");
      assert.strictEqual(h.authorizationRequests[1]!.searchParams.get("client_id"), "oaiapp_test");
      assert.notStrictEqual(
        h.authorizationRequests[0]!.searchParams.get("state"),
        h.authorizationRequests[1]!.searchParams.get("state"),
      );
    }),
  ),
);

it.effect.each([false, true])(
  "removes only the selected incomplete connection across restart (authenticated: %s)",
  (authenticated) =>
    provision(
      Effect.gen(function* () {
        const h = yield* makeHarness;
        if (authenticated) {
          yield* h.signIn;
          yield* h.phase("succeeded");
        }
        const credentials = yield* h.auth.read;
        h.setCallbackClientId("oaiapp_failed");
        h.setCodeError("invalid_grant");
        yield* h.changeAccount;
        const failed = yield* h.phase("failed");
        const methodId = "chatgpt-profile:oaiapp_failed";
        assert.isTrue(failed.methods!.find((method) => method.id === methodId)?.canRemove);
        h.setCallbackClientId("oaiapp_other_failed");
        yield* h.changeAccount;
        yield* h.phase("failed");
        const { waiting } = yield* h.startRemote(methodId);
        const busy = yield* Effect.flip(h.auth.controller.removeMethod!(methodId));
        assert.include(busy.detail, "Finish or cancel");
        yield* h.auth.controller.cancel("owner", waiting.flowId!);
        const removed = yield* h.auth.controller.removeMethod!(methodId);
        assert.isFalse(removed.methods!.some((method) => method.id === methodId));
        assert.isTrue(
          removed.methods!.some((method) => method.id === "chatgpt-profile:oaiapp_other_failed"),
        );
        assert.deepEqual(yield* h.auth.read, credentials);
        h.setCallbackClientId("oaiapp_new_failed");
        yield* h.changeAccount;
        const next = yield* h.phase("failed");
        const profiles = next.methods!.filter((method) => method.id.startsWith("chatgpt-profile:"));
        assert.strictEqual(new Set(profiles.map((method) => method.name)).size, profiles.length);
        yield* h.auth.controller.removeMethod!("chatgpt-profile:oaiapp_new_failed");
        const last = yield* h.auth.controller.removeMethod!("chatgpt-profile:oaiapp_other_failed");
        assert.strictEqual(
          last.methods!.filter((method) => method.id.startsWith("chatgpt-profile:")).length,
          authenticated ? 1 : 0,
        );
        const restarted = yield* h.recreateAuth;
        yield* restarted.controller.refreshMethods!;
        const state = yield* restarted.controller.subscribe("owner").pipe(Stream.runHead);
        assert.deepEqual(Option.getOrThrow(state).methods, last.methods);
        if (authenticated) {
          assert.isFalse(
            last.methods!.find((method) => method.id === "chatgpt-profile:oaiapp_test")?.canRemove,
          );
          yield* Effect.flip(h.auth.controller.removeMethod!("chatgpt-profile:oaiapp_test"));
          yield* h.auth.controller.logout(Effect.void);
        }
        h.setCodeError(undefined);
        h.setCallbackClientId("oaiapp_test");
        yield* h.signIn;
        yield* h.phase("succeeded");
        assert.strictEqual(
          h.authorizationRequests.at(-1)!.searchParams.get("client_id"),
          authenticated ? "oaiapp_test" : "dynamic_agent_client",
        );
      }),
    ),
);

it.effect("identity-only sign-in requests consent on an explicit retry, then rechecks scopes", () =>
  provision(
    Effect.gen(function* () {
      const h = yield* makeHarness;
      h.declineSharing();
      yield* h.signIn;
      yield* h.phase("failed");
      yield* h.reconnectProfile("oaiapp_test");
      yield* h.phase("failed");
      assert.strictEqual(h.authorizationRequests[1]!.searchParams.get("prompt"), "consent");
      assert.isFalse(h.authorizationRequests[1]!.searchParams.has("force_reconsent"));
      assert.include(
        h.authorizationRequests[1]!.searchParams.get("scope")!,
        "chatgpt.tokens.use.direct",
      );
      yield* Effect.flip(h.auth.access);
    }),
  ),
);

it.effect(
  "controller replacement shares refresh serialization for the same environment session",
  () =>
    provision(
      Effect.gen(function* () {
        const h = yield* makeHarness;
        yield* h.signIn;
        yield* h.phase("succeeded");
        const replacement = yield* h.recreateAuth;
        yield* h.seedExpired;
        const records = yield* Effect.all([h.auth.access, replacement.access], {
          concurrency: "unbounded",
        });
        assert.strictEqual(h.refreshes(), 1);
        assert.strictEqual(records[0].refreshToken, "refresh-1");
        assert.deepEqual(records[0], records[1]);
      }),
    ),
);

it.effect(
  "old localhost registrations retain their profile while a new client gets its own identity",
  () =>
    provision(
      Effect.gen(function* () {
        const bytes = new Map<string, Uint8Array>();
        const h = yield* makeHarnessFor(instanceId, bytes);
        yield* h.signIn;
        yield* h.phase("succeeded");
        for (const [key, value] of bytes) {
          const record = JSON.parse(new TextDecoder().decode(value));
          if (record.profiles)
            bytes.set(
              key,
              new TextEncoder().encode(
                JSON.stringify({
                  ...record,
                  profiles: record.profiles.map((profile: { redirectUri: string }) => ({
                    ...profile,
                    redirectUri: profile.redirectUri.replace("127.0.0.1", "localhost"),
                  })),
                }),
              ),
            );
        }
        h.setCallbackClientId("oaiapp_migrated");
        h.setIdentity("new-client-subject", "hidden@example.test");
        yield* h.signIn;
        yield* h.phase("succeeded");
        assert.strictEqual(
          h.authorizationRequests[1]!.searchParams.get("client_id"),
          "dynamic_agent_client",
        );
        assert.strictEqual(
          new URL(h.authorizationRequests[1]!.searchParams.get("redirect_uri")!).hostname,
          "127.0.0.1",
        );
        assert.strictEqual(Option.getOrThrow(yield* h.auth.read).subject, "new-client-subject");
        const profiles = (yield* h.phase("succeeded")).methods!;
        assert.isTrue(profiles.some((profile) => profile.id === "chatgpt-profile:oaiapp_test"));
        assert.isTrue(profiles.some((profile) => profile.id === "chatgpt-profile:oaiapp_migrated"));
        yield* h.signIn;
        yield* h.phase("succeeded");
        assert.strictEqual(
          h.authorizationRequests[2]!.searchParams.get("client_id"),
          "oaiapp_migrated",
        );
        assert.strictEqual(
          h.authorizationRequests[2]!.searchParams.get("login_hint"),
          "hidden@example.test",
        );
        assert.isTrue(h.authorizationRequests[2]!.searchParams.has("id_token_hint"));
      }),
    ),
);

it.effect("primary completes OAuth and destination imports and owns the refresh session", () =>
  provision(
    Effect.gen(function* () {
      const h = yield* makeHarness;
      const destination = yield* h.destination;
      const before = h.bytes.size;
      const waiting = yield* Deferred.make<{ authorizationUrl: string | null }>();
      const transferred = yield* h.handoff(null).pipe(
        Stream.tap((state) =>
          state.phase === "auth" && state.state.phase === "waiting"
            ? Deferred.succeed(waiting, state.state)
            : Effect.void,
        ),
        Stream.filter((state) => state.phase === "finished"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
        Effect.forkChild,
      );
      yield* h.finishCallback(yield* Deferred.await(waiting));
      const result = yield* Fiber.join(transferred);
      assert.strictEqual(result.phase, "finished");
      if (result.phase !== "finished") return;
      assert.strictEqual(h.bytes.size, before);
      assert.isTrue(Option.isNone(yield* h.auth.read));
      let stopped = false;
      const imported = yield* destination.auth.controller.importProfile!(
        result.profile,
        Effect.sync(() => {
          stopped = true;
        }),
      );
      assert.isTrue(stopped);
      assert.strictEqual(imported.phase, "succeeded");
      assert.deepStrictEqual(
        h.analyticsEvents.map(({ event }) => event),
        [
          "chatgpt.auth.started",
          "chatgpt.auth.completed",
          "chatgpt.transfer.started",
          "chatgpt.transfer.completed",
        ],
      );
      assert.isTrue(
        h.analyticsEvents.every(({ properties }) => properties?.flow === "primary_handoff"),
      );
      assert.strictEqual(h.analyticsEvents[1]?.properties?.outcome, "succeeded");
      assert.strictEqual(h.analyticsEvents[3]?.properties?.outcome, "succeeded");
      assert.notProperty(h.analyticsEvents[1]?.properties ?? {}, "connectedAccountCount");
      assert.strictEqual(h.analyticsEvents[1]?.properties?.intent, "different_account");
      assert.strictEqual(h.analyticsEvents[3]?.properties?.connectedAccountCount, 1);
      assert.strictEqual(h.analyticsEvents[3]?.properties?.savedConnectionCount, 1);
      const saved = Option.getOrThrow(yield* destination.auth.read);
      assert.strictEqual(saved.clientId, result.profile.registration.clientId);
      assert.strictEqual(saved.refreshToken, "initial-refresh");
      const reconnect = yield* destination.auth.controller.reconnectProfile!("chatgpt");
      assert.strictEqual(reconnect?.idTokenHint, result.profile.credentials.idToken);
      assert.isFalse("refreshToken" in reconnect!);
      const store = yield* ProviderCredentialStore.make("codex-chatgpt", instanceId).pipe(
        Effect.provideService(
          ServerSecretStore.ServerSecretStore,
          ServerSecretStore.ServerSecretStore.of({
            get: (name) => Effect.sync(() => Option.fromUndefinedOr(destination.bytes.get(name))),
            set: (name, value) =>
              Effect.sync(() => {
                destination.bytes.set(name, value);
              }),
            remove: () => Effect.void,
            create: () => Effect.die("unused"),
            getOrCreateRandom: () => Effect.die("unused"),
          }),
        ),
      );
      yield* store.set(new TextEncoder().encode(JSON.stringify({ ...saved, expiresAt: 0 })));
      yield* destination.auth.access;
      assert.strictEqual(
        h.exchanges.filter((entry) => entry.get("grant_type") === "authorization_code").length,
        1,
      );
      assert.strictEqual(
        h.exchanges.filter((entry) => entry.get("grant_type") === "refresh_token").length,
        1,
      );
    }),
  ),
);

it.effect("transferred profiles reject mismatched identities without overwriting credentials", () =>
  provision(
    Effect.gen(function* () {
      const h = yield* makeHarness;
      yield* h.signIn;
      yield* h.phase("succeeded");
      const profile = yield* h.auth.exportProfile;
      const destination = yield* h.destination;
      yield* destination.auth.controller.importProfile!(profile, Effect.void);
      const original = Option.getOrThrow(yield* destination.auth.read);
      for (const credentials of [
        { ...profile.credentials, subject: "wrong-user" },
        { ...profile.credentials, clientId: "oaiapp_wrong" },
        { ...profile.credentials, idToken: "not-a-jwt" },
        { ...profile.credentials, scopes: ["openid"] },
        { ...profile.credentials, expiresAt: 0 },
      ]) {
        const result = yield* destination.auth.controller.importProfile!(
          { ...profile, credentials },
          Effect.void,
        ).pipe(Effect.result);
        assert.strictEqual(result._tag, "Failure");
        assert.deepEqual(Option.getOrThrow(yield* destination.auth.read), original);
      }
    }),
  ),
);

it.effect("primary handoff reuses the selected registration and ID token hint", () =>
  provision(
    Effect.gen(function* () {
      const h = yield* makeHarness;
      yield* h.signIn;
      yield* h.phase("succeeded");
      const profile = yield* h.auth.controller.reconnectProfile!("chatgpt");
      const waiting = yield* Deferred.make<{ authorizationUrl: string | null }>();
      const resultFiber = yield* h.handoff(profile).pipe(
        Stream.tap((state) =>
          state.phase === "auth" && state.state.phase === "waiting"
            ? Deferred.succeed(waiting, state.state)
            : Effect.void,
        ),
        Stream.runCollect,
        Effect.forkChild,
      );
      const state = yield* Deferred.await(waiting);
      const url = new URL(state.authorizationUrl!);
      assert.strictEqual(url.searchParams.get("client_id"), profile!.clientId);
      assert.strictEqual(url.searchParams.get("id_token_hint"), profile!.idTokenHint);
      assert.strictEqual(url.searchParams.get("login_hint"), profile!.email);
      assert.strictEqual(url.searchParams.get("ext_agent_host_id"), `urn:uuid:${h.environmentId}`);
      yield* h.finishCallback(state);
      const results = yield* Fiber.join(resultFiber);
      assert.strictEqual(results.at(-1)?.phase, "finished");
    }),
  ),
);

it.effect(
  "cancelling primary handoff closes its callback listener without saving credentials",
  () =>
    provision(
      Effect.gen(function* () {
        const h = yield* makeHarness;
        const waiting = yield* Deferred.make<{ authorizationUrl: string | null }>();
        const flow = yield* h.handoff(null).pipe(
          Stream.tap((state) =>
            state.phase === "auth" && state.state.phase === "waiting"
              ? Deferred.succeed(waiting, state.state)
              : Effect.void,
          ),
          Stream.runDrain,
          Effect.forkChild,
        );
        const state = yield* Deferred.await(waiting);
        yield* Fiber.interrupt(flow);
        const callback = new URL(
          new URL(state.authorizationUrl!).searchParams.get("redirect_uri")!,
        );
        const rejected = yield* Effect.promise(() =>
          fetch(callback).then(
            () => false,
            () => true,
          ),
        );
        assert.isTrue(rejected);
        assert.isTrue(Option.isNone(yield* h.auth.read));
      }),
    ),
);

it.effect("telemetry failures do not fail a verified ChatGPT sign-in", () =>
  provision(
    Effect.gen(function* () {
      const h = yield* makeHarnessFor(instanceId, new Map(), true);
      yield* h.signIn;
      const state = yield* h.phase("succeeded");
      assert.strictEqual(state.phase, "succeeded");
      assert.isTrue(Option.isSome(yield* h.auth.read));
    }),
  ),
);
it.effect("a running session renews its bound profile but refuses a replacement sign-in", () =>
  provision(
    Effect.gen(function* () {
      const h = yield* makeHarness;
      yield* h.signIn;
      yield* h.phase("succeeded");
      const profileKey = yield* h.auth.profileKey(Option.getOrThrow(yield* h.auth.read));
      const first = yield* h.bindProfile(profileKey);
      const second = yield* h.bindProfile(profileKey);
      yield* h.seedExpired;
      const renewed = yield* Effect.all([first.access, second.access], {
        concurrency: "unbounded",
      });
      assert.equal(h.refreshes(), 1);
      assert.equal(renewed[0].accessToken, "access-1");
      assert.deepEqual(renewed[0], renewed[1]);
      assert.equal(yield* h.auth.profileKey(renewed[0]), profileKey);

      // Reconnecting the same account replaces its sign-in identity, too.
      yield* h.reconnectProfile("oaiapp_test");
      yield* h.phase("succeeded");
      const replacement = Option.getOrThrow(yield* h.auth.read);
      assert.equal(replacement.clientId, renewed[0].clientId);
      assert.equal(replacement.subject, renewed[0].subject);
      yield* h.seedExpired;
      assert.equal((yield* first.access.pipe(Effect.flip)).operation, "access");
      assert.equal(h.refreshes(), 1);
      yield* h.auth.revoke;
      assert.equal((yield* second.access.pipe(Effect.flip)).operation, "access");
      assert.isTrue(Option.isNone(yield* h.auth.read));
    }),
  ),
);

const makeRenewalBroker = Effect.gen(function* () {
  const oauthEntered = yield* Deferred.make<void>();
  const oauthRelease = yield* Deferred.make<void>();
  let pauseOAuth = false;
  const refreshTokens: string[] = [];
  const credentials = {
    clientId: "oaiapp_broker",
    subject: "broker-user",
    idToken: "broker-sign-in",
    email: null,
    accessToken: "expired-access",
    refreshToken: "single-use-refresh",
    expiresAt: 0,
    earliestRefreshAt: null,
    scopes: ["chatgpt.tokens.use.direct"],
  };
  const environmentId = EnvironmentId.make("00000000-0000-4000-8000-000000000001");
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      if (request.url.endsWith("openid-configuration")) {
        return HttpClientResponse.fromWeb(
          request,
          Response.json({
            issuer: "https://auth.openai.com",
            authorization_endpoint: "https://auth.openai.com/authorize",
            token_endpoint: "https://auth.openai.com/token",
            jwks_uri: "https://auth.openai.com/jwks",
          }),
        );
      }
      assert.equal(request.url, "https://auth.openai.com/token");
      assert.equal(request.body._tag, "Uint8Array");
      if (request.body._tag !== "Uint8Array") return yield* Effect.die("Missing refresh body");
      const body = new URLSearchParams(new TextDecoder().decode(request.body.body));
      refreshTokens.push(body.get("refresh_token")!);
      yield* Deferred.succeed(oauthEntered, undefined);
      if (pauseOAuth) yield* Deferred.await(oauthRelease);
      return HttpClientResponse.fromWeb(
        request,
        Response.json({
          access_token: "renewed-access",
          refresh_token: "rotated-refresh",
          expires_in: 3600,
          token_type: "Bearer",
          scope: "chatgpt.tokens.use.direct",
        }),
      );
    }),
  );
  return yield* Effect.gen(function* () {
    const store = yield* ProviderCredentialStore.make("codex-chatgpt", instanceId);
    yield* store.set(new TextEncoder().encode(JSON.stringify(credentials)));
    const auth = yield* makeCodexChatGptAuth({ instanceId });
    const profileKey = yield* auth.profileKey(credentials);
    const scope = yield* Scope.make();
    yield* Effect.addFinalizer((exit) => Scope.close(scope, exit));
    const context = yield* Layer.buildWithScope(CodexManagedTokenBroker.layer, scope);
    const broker = Context.get(context, CodexManagedTokenBroker.CodexManagedTokenBroker);
    const endpoint = yield* broker.endpoint;
    yield* Effect.addFinalizer(() => Deferred.succeed(oauthRelease, undefined));
    return {
      auth,
      store,
      broker,
      endpoint,
      refreshTokens,
      request: { version: 1, instanceId, environmentId, profileKey },
      oauthEntered,
      oauthRelease,
      pause: () => {
        pauseOAuth = true;
      },
    };
  }).pipe(
    Effect.provide(ServerSecretStore.layer),
    Effect.provideService(HttpClient.HttpClient, http),
    Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  );
});

const brokerClient = (endpoint: string, request: unknown) =>
  Effect.acquireRelease(
    Effect.callback<{ socket: NodeNet.Socket; response: Promise<string> }, Error>((resume) => {
      const socket = NodeNet.createConnection(endpoint);
      let text = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        text += chunk;
      });
      const response = new Promise<string>((resolve) => socket.once("close", () => resolve(text)));
      socket.on("error", () => {});
      socket.once("error", (error) => resume(Effect.fail(error)));
      socket.once("connect", () => {
        socket.write(JSON.stringify(request) + "\n");
        resume(Effect.succeed({ socket, response }));
      });
      return Effect.sync(() => {
        if (socket.connecting) socket.destroy();
      });
    }),
    ({ socket }) => Effect.sync(() => socket.destroy()),
  );
const provideBroker = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-renewal-test-" }).pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
      ),
    ),
  );

// regression: #16132 a renewal must outlive the Codex helper that asked for it, because the
// refresh token it spends is single-use.
it.effect("server-owned renewal persists rotated credentials after the helper disconnects", () =>
  provideBroker(
    Effect.gen(function* () {
      const h = yield* makeRenewalBroker;
      h.pause();
      const client = yield* brokerClient(h.endpoint, h.request);
      yield* Deferred.await(h.oauthEntered);
      client.socket.destroy();
      yield* Effect.promise(() => client.response);
      assert.equal(Option.getOrThrow(yield* h.auth.read).refreshToken, "single-use-refresh");
      yield* Deferred.succeed(h.oauthRelease, undefined);
      yield* h.broker.awaitIdle;
      const persisted = Option.getOrThrow(yield* h.auth.read);
      assert.equal(persisted.refreshToken, "rotated-refresh");
      assert.equal((yield* h.auth.access).accessToken, "renewed-access");
      assert.deepEqual(h.refreshTokens, ["single-use-refresh"]);
    }),
  ),
);

it.live("the private broker refuses another environment, instance, or sign-in profile", () =>
  provideBroker(
    Effect.gen(function* () {
      const h = yield* makeRenewalBroker;
      yield* Effect.forEach(
        [
          {
            ...h.request,
            environmentId: EnvironmentId.make("00000000-0000-4000-8000-000000000002"),
          },
          { ...h.request, instanceId: ProviderInstanceId.make("another-instance") },
          { ...h.request, profileKey: "0".repeat(64) },
        ],
        (request) =>
          Effect.scoped(
            Effect.gen(function* () {
              const client = yield* brokerClient(h.endpoint, request);
              assert.equal(yield* Effect.promise(() => client.response), "");
            }),
          ),
      );
      yield* h.broker.awaitIdle;
      assert.deepEqual(h.refreshTokens, []);
      const client = yield* brokerClient(h.endpoint, h.request);
      assert.deepEqual(JSON.parse(yield* Effect.promise(() => client.response)), {
        token: "renewed-access",
      });
      yield* h.broker.awaitIdle;
      assert.deepEqual(h.refreshTokens, ["single-use-refresh"]);
    }),
  ),
);

it.effect("anchors expiresAt before token exchange latency and respects earliest_refresh_at", () =>
  provideBroker(
    Effect.gen(function* () {
      const h = yield* makeRenewalBroker;
      const before = yield* Clock.currentTimeMillis;
      h.pause();
      const refreshFiber = yield* Effect.forkChild(h.auth.access);
      yield* Deferred.await(h.oauthEntered);
      yield* TestClock.adjust("15 seconds");
      yield* Deferred.succeed(h.oauthRelease, undefined);
      const renewed = yield* Fiber.join(refreshFiber);
      assert.equal(renewed.accessToken, "renewed-access");
      // expires_in=3600 anchored before exchange, not after the 15 s round-trip.
      assert.equal(renewed.expiresAt, before + 3_600_000);

      // Inside the renewal margin while earliestRefreshAt is still in the future:
      // return the still-valid token without hitting OAuth, then renew once allowed.
      const now = yield* Clock.currentTimeMillis;
      const gated = {
        ...renewed,
        expiresAt: now + 120_000,
        earliestRefreshAt: now + 60_000,
      };
      yield* h.store.set(new TextEncoder().encode(JSON.stringify(gated)));
      const beforeGate = yield* h.auth.access;
      assert.equal(beforeGate.accessToken, "renewed-access");
      assert.deepEqual(h.refreshTokens, ["single-use-refresh"]);

      yield* TestClock.adjust("60 seconds");
      const afterGate = yield* h.auth.access;
      assert.equal(afterGate.accessToken, "renewed-access");
      assert.deepEqual(h.refreshTokens, ["single-use-refresh", "rotated-refresh"]);

      // A credential without a refresh token stays usable until expiresAt instead of
      // being deleted 3 minutes early when entering the renewal margin.
      const withoutRefreshNow = yield* Clock.currentTimeMillis;
      const nonRenewable = {
        ...afterGate,
        refreshToken: null,
        expiresAt: withoutRefreshNow + 120_000,
        earliestRefreshAt: null,
      };
      yield* h.store.set(new TextEncoder().encode(JSON.stringify(nonRenewable)));
      const stillValid = yield* h.auth.access;
      assert.equal(stillValid.accessToken, "renewed-access");
      assert.isTrue(Option.isSome(yield* h.auth.read));

      yield* TestClock.adjust("120 seconds");
      const expired = yield* Effect.flip(h.auth.access);
      assert.include(expired.message, "expired");
      assert.isTrue(Option.isNone(yield* h.auth.read));
    }),
  ),
);

it.effect(
  "keeps invalid_grant removal outside the 20 s exchange timeout and rejects malformed or already-expired renewals",
  () =>
    provideBroker(
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("codex-renewal-edge");
        const environmentId = EnvironmentId.make("00000000-0000-4000-8000-000000000002");
        const oauthEntered = yield* Deferred.make<void>();
        const oauthRelease = yield* Deferred.make<void>();
        const removeEntered = yield* Deferred.make<void>();
        const removeRelease = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() => Deferred.succeed(oauthRelease, undefined));
        yield* Effect.addFinalizer(() => Deferred.succeed(removeRelease, undefined));
        let discoveryResponse: () => Response = () =>
          Response.json({
            issuer: "https://auth.openai.com",
            authorization_endpoint: "https://auth.openai.com/authorize",
            token_endpoint: "https://auth.openai.com/token",
            jwks_uri: "https://auth.openai.com/jwks",
          });
        let tokenResponse: () => Response = () => Response.json({});
        let pauseOAuth = false;
        let pauseRemove = false;

        const http = HttpClient.make((request) =>
          Effect.gen(function* () {
            if (request.url.endsWith("openid-configuration")) {
              return HttpClientResponse.fromWeb(request, discoveryResponse());
            }
            if (pauseOAuth) {
              yield* Deferred.succeed(oauthEntered, undefined);
              yield* Deferred.await(oauthRelease);
            }
            return HttpClientResponse.fromWeb(request, tokenResponse());
          }),
        );

        const slowRemoveSecrets = Layer.effect(
          ServerSecretStore.ServerSecretStore,
          Effect.gen(function* () {
            const base = yield* ServerSecretStore.make;
            return {
              ...base,
              remove: (name: string) =>
                Effect.gen(function* () {
                  if (pauseRemove) {
                    yield* Deferred.succeed(removeEntered, undefined);
                    yield* Deferred.await(removeRelease);
                  }
                  return yield* base.remove(name);
                }),
            };
          }),
        );

        yield* Effect.gen(function* () {
          const store = yield* ProviderCredentialStore.make("codex-chatgpt", instanceId);
          const auth = yield* makeCodexChatGptAuth({ instanceId });
          const seedNearExpiry = (expiresInMs: number) =>
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              yield* store.set(
                new TextEncoder().encode(
                  JSON.stringify({
                    clientId: "oaiapp_edge",
                    subject: "edge-user",
                    idToken: "edge-sign-in",
                    email: null,
                    accessToken: "still-valid-access",
                    refreshToken: "single-use-refresh",
                    expiresAt: now + expiresInMs,
                    earliestRefreshAt: null,
                    scopes: ["chatgpt.tokens.use.direct"],
                  }),
                ),
              );
            });

          // 0. Non-transient discovery failures (403, malformed 200) must fail rather than fall back,
          // while a transient 503 discovery outage returns the still-valid bearer.
          yield* seedNearExpiry(120_000);
          discoveryResponse = () => new Response("forbidden", { status: 403 });
          assert.strictEqual((yield* Effect.flip(auth.access)).operation, "refresh");
          discoveryResponse = () => Response.json({});
          assert.strictEqual((yield* Effect.flip(auth.access)).operation, "refresh");
          discoveryResponse = () => new Response("unavailable", { status: 503 });
          assert.strictEqual((yield* auth.access).accessToken, "still-valid-access");
          discoveryResponse = () =>
            Response.json({
              issuer: "https://auth.openai.com",
              authorization_endpoint: "https://auth.openai.com/authorize",
              token_endpoint: "https://auth.openai.com/token",
              jwks_uri: "https://auth.openai.com/jwks",
            });

          // 1. Explicit OAuth denials must fail even on 408/429, while non-OAuth 429 falls back;
          // malformed 200 token responses also fail rather than return the old bearer.
          yield* seedNearExpiry(120_000);
          tokenResponse = () => Response.json({ error: "access_denied" }, { status: 429 });
          assert.strictEqual((yield* Effect.flip(auth.access)).operation, "refresh");
          tokenResponse = () => Response.json({ error: "invalid_token" }, { status: 408 });
          assert.strictEqual((yield* Effect.flip(auth.access)).operation, "refresh");
          tokenResponse = () => Response.json({}, { status: 429 });
          assert.strictEqual((yield* auth.access).accessToken, "still-valid-access");
          tokenResponse = () => Response.json({ access_token: 123 });
          const malformed = yield* Effect.flip(auth.access);
          assert.strictEqual(malformed.operation, "refresh");

          // 2. Transient 503 after expiresAt has already passed must fail rather than return expired bearer.
          yield* seedNearExpiry(10_000);
          yield* TestClock.adjust("10 seconds");
          tokenResponse = () =>
            Response.json({ error: "temporarily_unavailable" }, { status: 503 });
          const expiredTransient = yield* Effect.flip(auth.access);
          assert.strictEqual(expiredTransient.operation, "refresh");

          // 3. Exchange latency longer than expires_in persists the rotated refresh token but fails.
          yield* seedNearExpiry(120_000);
          pauseOAuth = true;
          tokenResponse = () =>
            Response.json({
              access_token: "already-stale-access",
              refresh_token: "rotated-refresh",
              expires_in: 10,
              token_type: "Bearer",
              scope: "chatgpt.tokens.use.direct",
            });
          const shortLivedFiber = yield* Effect.forkChild(auth.access);
          yield* Deferred.await(oauthEntered);
          yield* TestClock.adjust("15 seconds");
          yield* Deferred.succeed(oauthRelease, undefined);
          const shortLived = yield* Effect.flip(Fiber.join(shortLivedFiber));
          assert.strictEqual(shortLived.operation, "refresh");
          assert.strictEqual(Option.getOrThrow(yield* auth.read).refreshToken, "rotated-refresh");

          // 4. Slow credential removal after invalid_grant must NOT trip the 20 s exchange timeout
          // into returning the revoked bearer.
          pauseOAuth = false;
          pauseRemove = true;
          yield* seedNearExpiry(120_000);
          tokenResponse = () => Response.json({ error: "invalid_grant" }, { status: 400 });
          const revokedFiber = yield* Effect.forkChild(auth.access);
          yield* Deferred.await(removeEntered);
          yield* TestClock.adjust("25 seconds");
          yield* Deferred.succeed(removeRelease, undefined);
          const revoked = yield* Effect.flip(Fiber.join(revokedFiber));
          assert.strictEqual(revoked.operation, "refresh");
          assert.isTrue(Option.isNone(yield* auth.read));
        }).pipe(
          Effect.provide(slowRemoveSecrets),
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(environmentId),
          }),
        );
      }),
    ),
);
