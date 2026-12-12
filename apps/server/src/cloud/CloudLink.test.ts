// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";
import { EnvironmentId } from "@t3tools/contracts";
import {
  RELAY_HEALTH_REQUEST_TYP,
  RELAY_MINT_REQUEST_TYP,
  signRelayJwt,
} from "@t3tools/shared/relayJwt";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { HttpClient, HttpClientResponse, HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";

import * as EnvironmentKeys from "./environmentKeys.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AgentAwarenessRelay from "../relay/AgentAwarenessRelay.ts";
import * as CliTokenManager from "./CliTokenManager.ts";
import * as CloudLink from "./CloudLink.ts";
import * as ConnectReachability from "./ConnectReachability.ts";
import * as ManagedEndpointRuntime from "./ManagedEndpointRuntime.ts";
import {
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_HOST_REQUEST_SECRET,
  CLOUD_LINKED_USER_ID,
  CLOUD_MINT_PUBLIC_KEY,
  HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "./config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";

const encode = (value: string) => new TextEncoder().encode(value);

const cloudMintKeys = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});

const withService = <A, E>(
  options: {
    readonly failHoldWrite?: boolean;
    readonly failActivityWrite?: boolean;
    readonly failWriteOf?: string;
    readonly relayFails?: boolean;
    readonly failActivityRead?: boolean;
    readonly failHoldRead?: boolean;
    readonly holdFirstRelayCall?: {
      readonly started: () => void;
      readonly released: Promise<void>;
    };
    readonly onHttpRequest?: (url: string, stored: Map<string, Uint8Array>) => Response;
  },
  body: (input: {
    readonly preferences: { readonly update: CloudLink.CloudLink["Service"]["updatePreferences"] };
    readonly mintCredential: CloudLink.CloudLink["Service"]["mintCredential"];
    readonly answerHealthRequest: CloudLink.CloudLink["Service"]["answerHealthRequest"];
    readonly unlink: CloudLink.CloudLink["Service"]["unlink"];
    readonly applyRelayConfig: CloudLink.CloudLink["Service"]["applyRelayConfig"];
    readonly linkFromHostRequest: CloudLink.CloudLink["Service"]["linkFromHostRequest"];
    readonly stored: Map<string, Uint8Array>;
    readonly relayCalls: Array<boolean>;
    readonly connectCredentialRequests: Array<
      Parameters<EnvironmentAuth.EnvironmentAuth["Service"]["issueConnectCredential"]>[0]
    >;
  }) => Effect.Effect<A, E, never>,
) =>
  Effect.gen(function* () {
    const stored = new Map<string, Uint8Array>([
      [RELAY_URL_SECRET, encode("https://relay.test")],
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encode("credential")],
      [HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET, encode("false")],
      [PUBLISH_AGENT_ACTIVITY_SECRET, encode("false")],
      [
        CLOUD_ENDPOINT_RUNTIME_CONFIG,
        encode(
          JSON.stringify({
            providerKind: "cloudflare_tunnel",
            connectorToken: "test-token",
            tunnelId: "tunnel-1",
          }),
        ),
      ],
      [CLOUD_MINT_PUBLIC_KEY, encode(cloudMintKeys.publicKey)],
      [CLOUD_LINKED_USER_ID, encode("cloud-user-1")],
    ]);
    const relayCalls: Array<boolean> = [];
    const connectCredentialRequests: Array<
      Parameters<EnvironmentAuth.EnvironmentAuth["Service"]["issueConnectCredential"]>[0]
    > = [];
    const fetch: typeof globalThis.fetch = Object.assign(
      (_input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
        const payload = JSON.parse(String(init?.body)) as { holdWebhooksWhileOffline: boolean };
        relayCalls.push(payload.holdWebhooksWhileOffline);
        if (relayCalls.length === 1 && options.holdFirstRelayCall) {
          options.holdFirstRelayCall.started();
          return options.holdFirstRelayCall.released.then(() => Response.json(payload));
        }
        return options.relayFails
          ? Promise.resolve(new Response("unavailable", { status: 503 }))
          : Promise.resolve(Response.json(payload));
      },
      { preconnect: () => {} },
    );
    const layerDependencies = Layer.mergeAll(
      ServerSettings.ServerSettingsService.layerTest(),
      Layer.mock(ServerSecretStore.ServerSecretStore)({
        get: (name) =>
          (options.failActivityRead && name === PUBLISH_AGENT_ACTIVITY_SECRET) ||
          (options.failHoldRead && name === HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET)
            ? Effect.fail(
                new ServerSecretStore.SecretStoreReadError({
                  resource: name,
                  cause: new Error("busy"),
                }),
              )
            : Effect.succeed(Option.fromNullishOr(stored.get(name))),
        set: (name, value) =>
          (options.failHoldWrite && name === HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET) ||
          (options.failActivityWrite && name === PUBLISH_AGENT_ACTIVITY_SECRET) ||
          name === options.failWriteOf
            ? Effect.fail(
                new ServerSecretStore.SecretStorePersistError({
                  resource: name,
                  cause: new Error("read-only"),
                }),
              )
            : Effect.sync(() => void stored.set(name, value)),
        create: (name, value) => Effect.sync(() => void stored.set(name, value)),
        remove: (name) => Effect.sync(() => void stored.delete(name)),
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-1")),
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make("environment-1"),
          label: "test-host",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          capabilities: { repositoryIdentity: false },
        }),
      }),
      Layer.mock(AgentAwarenessRelay.AgentAwarenessRelay)({ requestCatchUp: () => Effect.void }),
      Layer.mock(ManagedEndpointRuntime.CloudManagedEndpointRuntime)({
        withLinkStateLock: (effect) => effect,
        applyConfig: () => Effect.succeed({ state: "idle" } as never),
        inspectConnector: Effect.succeed(null),
      }),
      ManagedPolicy.layerTest(),
      Layer.mock(ConnectReachability.ConnectReachability)({
        latest: () => Effect.succeedNone,
      }),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        issueConnectCredential: (input) =>
          Effect.sync(() => {
            connectCredentialRequests.push(input);
            return { credential: "pairing-credential", expiresAt: DateTime.makeUnsafe(120_000) };
          }),
      }),
      Layer.mock(CliTokenManager.CloudCliTokenManager)({}),
      Layer.mock(HttpServer.HttpServer)({
        address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
      }),
      Layer.mock(ServerConfig.ServerConfig)({} as ServerConfig.ServerConfig["Service"]),
      options.onHttpRequest
        ? Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(
                HttpClientResponse.fromWeb(request, options.onHttpRequest!(request.url, stored)),
              ),
            ),
          )
        : FetchHttpClient.layer,
      NodeServices.layer,
      NodePlatformCrypto.layer,
    );
    return yield* Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      return yield* body({
        preferences: { update: link.updatePreferences },
        mintCredential: link.mintCredential,
        answerHealthRequest: link.answerHealthRequest,
        unlink: link.unlink,
        applyRelayConfig: link.applyRelayConfig,
        linkFromHostRequest: link.linkFromHostRequest,
        stored,
        relayCalls,
        connectCredentialRequests,
      });
    }).pipe(
      Effect.provide(
        CloudLink.layer.pipe(
          // The mocked secret store cannot create a key pair, and no test reads the signature.
          Layer.provide(
            Layer.mock(EnvironmentKeys.EnvironmentSigningKey)({
              publicKey: "",
              sign: () => Effect.succeed("environment-signed-proof"),
            }),
          ),
          Layer.provide(layerDependencies),
        ),
      ),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  });

it.effect("tells the relay before saving the hold setting locally", () =>
  withService({}, ({ preferences, stored, relayCalls }) =>
    Effect.gen(function* () {
      yield* preferences.update({ publishAgentActivity: true, holdWebhooksWhileOffline: true });
      assert.deepEqual(relayCalls, [true]);
      assert.equal(
        new TextDecoder().decode(stored.get(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET)),
        "true",
      );
    }),
  ),
);

it.effect("keeps both settings unchanged when the relay refuses the hold change", () =>
  withService({ relayFails: true }, ({ preferences, stored }) =>
    Effect.gen(function* () {
      yield* preferences
        .update({ publishAgentActivity: true, holdWebhooksWhileOffline: true })
        .pipe(Effect.flip);
      assert.equal(new TextDecoder().decode(stored.get(PUBLISH_AGENT_ACTIVITY_SECRET)), "false");
      assert.equal(
        new TextDecoder().decode(stored.get(HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET)),
        "false",
      );
    }),
  ),
);

it.effect("mints a T3 Connect credential under the host's device approval setting", () =>
  withService({}, ({ mintCredential, connectCredentialRequests, stored }) =>
    Effect.gen(function* () {
      const before = new Set(stored.keys());
      const proof = yield* signRelayJwt({
        privateKey: cloudMintKeys.privateKey,
        typ: RELAY_MINT_REQUEST_TYP,
        payload: {
          iss: "https://relay.test",
          aud: "t3-env:environment-1",
          sub: "cloud-user-1",
          // Longer than a file name can be, and not one: the marker is named by a digest.
          jti: "../mint-jti-1".padEnd(300, "x"),
          iat: 0,
          exp: 60,
          environmentId: "environment-1",
          clientProofKeyThumbprint: "client-jkt",
          cnf: { jkt: "client-jkt" },
          nonce: "mint-nonce-1",
          scope: ["environment:connect"],
        },
      }).pipe(Effect.provide(NodePlatformCrypto.layerSignature));
      yield* mintCredential({ proof });
      assert.deepEqual(connectCredentialRequests, [
        { proofKeyThumbprint: "client-jkt", requireApproval: false },
      ]);
      const markers = [...stored.keys()].filter((name) => !before.has(name)).toSorted();
      assert.lengthOf(markers, 2);
      assert.match(markers[0]!, /^cloud-mint-jti-[0-9a-f]{64}$/);
      assert.match(markers[1]!, /^cloud-mint-nonce-[0-9a-f]{64}$/);
    }),
  ),
);

it.effect("unlinks on startup and refuses to link when the policy turns Connect off", () =>
  Effect.gen(function* () {
    const stored = new Map<string, Uint8Array>([
      [CLOUD_LINKED_USER_ID, encode("user-1")],
      [RELAY_URL_SECRET, encode("https://relay.test")],
    ]);
    const appliedConfigs: Array<unknown> = [];
    const layerDependencies = Layer.mergeAll(
      ServerSettings.ServerSettingsService.layerTest(),
      Layer.mock(ServerSecretStore.ServerSecretStore)({
        get: (name) => Effect.succeed(Option.fromNullishOr(stored.get(name))),
        set: (name, value) => Effect.sync(() => void stored.set(name, value)),
        remove: (name) => Effect.sync(() => void stored.delete(name)),
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(AgentAwarenessRelay.AgentAwarenessRelay)({}),
      Layer.mock(ManagedEndpointRuntime.CloudManagedEndpointRuntime)({
        withLinkStateLock: (effect) => effect,
        applyConfig: (config) =>
          Effect.sync(() => {
            appliedConfigs.push(config);
            return { status: "disabled" as const };
          }),
      }),
      ManagedPolicy.layerTest({
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { connect: false },
      }),
      Layer.mock(ConnectReachability.ConnectReachability)({}),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
      Layer.mock(CliTokenManager.CloudCliTokenManager)({}),
      Layer.mock(HttpServer.HttpServer)({
        address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
      }),
      Layer.mock(ServerConfig.ServerConfig)({} as ServerConfig.ServerConfig["Service"]),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("unused")),
      ),
      NodeServices.layer,
      NodePlatformCrypto.layer,
    );
    yield* Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      assert.isFalse(stored.has(CLOUD_LINKED_USER_ID));
      assert.deepEqual(appliedConfigs, [null]);

      const applyError = yield* link.applyRelayConfig({} as never).pipe(Effect.flip);
      const mintError = yield* link.mintCredential({} as never).pipe(Effect.flip);
      assert.equal(applyError.message, "Example Corp's policy does not allow T3 Connect.");
      assert.equal(mintError._tag, "ManagedPolicyRefusedError");
    }).pipe(
      Effect.provide(
        CloudLink.layer.pipe(
          // These tests never sign proofs; the mocked secret store cannot create a key pair.
          Layer.provide(Layer.mock(EnvironmentKeys.EnvironmentSigningKey)({ publicKey: "" })),
          Layer.provide(layerDependencies),
        ),
      ),
    );
  }),
);

it.effect("clears and cancels pending host enrollment on unlink and skips stale host links", () => {
  const seenUrls: Array<string> = [];
  return withService(
    {
      onHttpRequest: (url, stored) => {
        seenUrls.push(url);
        if (url.endsWith("/link")) {
          // Simulate CLI `t3 connect unlink` removing the request while `/link` is in flight.
          stored.delete(CLOUD_HOST_REQUEST_SECRET);
          return Response.json({
            ok: true,
            environmentId: "environment-1",
            cloudUserId: "cloud-user-2",
            endpoint: {
              httpBaseUrl: "http://127.0.0.1:3773",
              wsBaseUrl: "ws://127.0.0.1:3773",
              providerKind: "manual",
            },
            endpointRuntime: null,
            relayIssuer: "https://relay.test",
            environmentCredential: "t3env_new_credential",
            cloudMintPublicKey: cloudMintKeys.publicKey,
          });
        }
        return Response.json({
          requestId: "hr_pending_1",
          status: "cancelled",
          expiresAt: "2026-12-12T00:00:00.000Z",
          challenge: null,
        });
      },
    },
    ({ unlink, linkFromHostRequest, stored }) =>
      Effect.gen(function* () {
        const makeRecord = (requestId: string) =>
          encode(
            JSON.stringify({
              requestId,
              relayUrl: "https://relay.test",
              hostKeyThumbprint: "thumbprint",
              maskedAddress: "t***@example.com",
              status: "approved",
              expiresAt: "2026-12-12T00:00:00.000Z",
              lastError: null,
            }),
          );
        stored.set(CLOUD_HOST_REQUEST_SECRET, makeRecord("hr_pending_1"));
        yield* unlink();
        assert.isFalse(stored.has(CLOUD_HOST_REQUEST_SECRET));
        assert.deepEqual(seenUrls, ["https://relay.test/v1/host-requests/hr_pending_1/cancel"]);

        // An in-flight host enrollment step that lost the race to unlink must not contact the relay.
        assert.isFalse(
          yield* linkFromHostRequest("http://127.0.0.1:3773", {
            relayUrl: "https://relay.test",
            requestId: "hr_pending_1",
            challenge: "stale-challenge",
          }),
        );
        assert.deepEqual(seenUrls, ["https://relay.test/v1/host-requests/hr_pending_1/cancel"]);

        // If unlink removes the request while `/link` is in flight, local credentials must not be installed.
        stored.set(CLOUD_HOST_REQUEST_SECRET, makeRecord("hr_pending_2"));
        assert.isFalse(
          yield* linkFromHostRequest("http://127.0.0.1:3773", {
            relayUrl: "https://relay.test",
            requestId: "hr_pending_2",
            challenge: "in-flight-challenge",
          }),
        );
        assert.deepEqual(seenUrls, [
          "https://relay.test/v1/host-requests/hr_pending_1/cancel",
          "https://relay.test/v1/host-requests/hr_pending_2/link",
        ]);
        assert.isFalse(stored.has(CLOUD_LINKED_USER_ID));
        assert.isFalse(stored.has(RELAY_ENVIRONMENT_CREDENTIAL_SECRET));
      }),
  );
});

it.effect("keeps a new link retryable when the tunnel config cannot be saved", () =>
  withService({ failWriteOf: CLOUD_ENDPOINT_RUNTIME_CONFIG }, ({ applyRelayConfig, stored }) =>
    Effect.gen(function* () {
      stored.clear();
      const error = yield* applyRelayConfig({
        relayUrl: "https://relay.test",
        cloudUserId: "cloud-user-2",
        environmentCredential: "t3env_new_credential",
        cloudMintPublicKey: cloudMintKeys.publicKey,
        endpointRuntime: { providerKind: "cloudflare_tunnel", connectorToken: "test-token" },
      }).pipe(Effect.flip);
      assert.strictEqual(error._tag, "CloudLinkInternalError");
      assert.isTrue(stored.has(RELAY_ENVIRONMENT_CREDENTIAL_SECRET));
      assert.isFalse(stored.has(CLOUD_LINKED_USER_ID));
    }),
  ),
);

it.effect(
  "drops the mint public key and rejects relay mint and health requests in publish_only mode",
  () =>
    withService(
      {},
      ({
        applyRelayConfig,
        mintCredential,
        answerHealthRequest,
        connectCredentialRequests,
        stored,
      }) =>
        Effect.gen(function* () {
          assert.isTrue(stored.has(CLOUD_MINT_PUBLIC_KEY));

          yield* applyRelayConfig({
            relayUrl: "https://relay.test",
            cloudUserId: "cloud-user-1",
            environmentCredential: "t3env_publish_only",
            cloudMintPublicKey: cloudMintKeys.publicKey,
            endpointRuntime: null,
          });

          assert.isFalse(stored.has(CLOUD_ENDPOINT_RUNTIME_CONFIG));
          assert.isFalse(stored.has(CLOUD_MINT_PUBLIC_KEY));

          // Also guard upgraded publish_only installs that still carry a previously saved mint key.
          stored.set(CLOUD_MINT_PUBLIC_KEY, encode(cloudMintKeys.publicKey));

          const mintProof = yield* signRelayJwt({
            privateKey: cloudMintKeys.privateKey,
            typ: RELAY_MINT_REQUEST_TYP,
            payload: {
              iss: "https://relay.test",
              aud: "t3-env:environment-1",
              sub: "cloud-user-1",
              jti: "publish-only-mint-jti",
              iat: 0,
              exp: 60,
              environmentId: "environment-1",
              clientProofKeyThumbprint: "client-jkt",
              cnf: { jkt: "client-jkt" },
              nonce: "publish-only-mint-nonce",
              scope: ["environment:connect"],
            },
          }).pipe(Effect.provide(NodePlatformCrypto.layerSignature));

          const healthProof = yield* signRelayJwt({
            privateKey: cloudMintKeys.privateKey,
            typ: RELAY_HEALTH_REQUEST_TYP,
            payload: {
              iss: "https://relay.test",
              aud: "t3-env:environment-1",
              sub: "cloud-user-1",
              jti: "publish-only-health-jti",
              iat: 0,
              exp: 60,
              environmentId: "environment-1",
              nonce: "publish-only-health-nonce",
              scope: ["environment:status"],
            },
          }).pipe(Effect.provide(NodePlatformCrypto.layerSignature));

          const keysBefore = new Set(stored.keys());
          const mintError = yield* mintCredential({ proof: mintProof }).pipe(Effect.flip);
          const healthError = yield* answerHealthRequest({ proof: healthProof }).pipe(Effect.flip);

          assert.strictEqual(mintError._tag, "CloudLinkManagedTunnelDisabledError");
          assert.strictEqual(healthError._tag, "CloudLinkManagedTunnelDisabledError");
          assert.deepEqual(connectCredentialRequests, []);
          assert.deepEqual([...stored.keys()].toSorted(), [...keysBefore].toSorted());
        }),
    ),
);
