// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Local test HTTP server exercises redirect behavior.
import * as NodeHttp from "node:http";
import { EnvironmentId } from "@t3tools/contracts";
import { RELAY_MINT_REQUEST_TYP, signRelayJwt } from "@t3tools/shared/relayJwt";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse, HttpServer } from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as NetAddress from "effect/net/NetAddress";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";

import * as EnvironmentKeys from "./environmentKeys.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import * as CliTokenManager from "./CliTokenManager.ts";
import * as CloudLink from "./CloudLink.ts";
import * as ConnectReachability from "./ConnectReachability.ts";
import * as ManagedEndpointRuntime from "./ManagedEndpointRuntime.ts";
import {
  AGENT_ACTIVITY_PENDING_REMOVALS_SECRET,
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
import { makeRelayEnvironmentClient } from "../relay/relayEnvironmentClient.ts";

const encode = (value: string) => new TextEncoder().encode(value);

const cloudMintKeys = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});

const layerTestServerEnvironment = Layer.succeed(
  ServerEnvironment.ServerEnvironment,
  ServerEnvironment.ServerEnvironment.of({
    getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-1")),
    getDescriptor: Effect.succeed({
      environmentId: EnvironmentId.make("environment-1"),
      label: "test-host",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    }),
  }),
);

const layerTestHttpServer = Layer.succeed(
  HttpServer.HttpServer,
  HttpServer.HttpServer.of({
    address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
    serve: () => Effect.void,
  }),
);

const makeEndpointRuntimeLayer = (
  applyConfig: ManagedEndpointRuntime.CloudManagedEndpointRuntime["Service"]["applyConfig"] = () =>
    Effect.succeed({ status: "disabled" }),
) =>
  Layer.succeed(
    ManagedEndpointRuntime.CloudManagedEndpointRuntime,
    ManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
      applyConfig,
      inspectConnector: Effect.succeed(null),
      readinessChanged: Stream.never,
      recoveryRequests: Stream.never,
      requestRecovery: () => Effect.void,
      restartConnector: () => Effect.succeed(false),
      tunnelConnected: Stream.never,
      tunnelWanted: Stream.empty,
      withLinkStateLock: (effect) => effect,
    }),
  );

const makeBaseLayer = (prefix: string, managedPolicy = ManagedPolicy.layerTest()) => {
  const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix }).pipe(
    Layer.provide(NodeServices.layer),
  );
  return Layer.mergeAll(
    NodeServices.layer,
    NodePlatformCrypto.layer,
    layerConfig,
    ServerSettings.ServerSettingsService.layerTest(),
    managedPolicy,
    SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer)),
    ServerEnvironment.layerIdentity.pipe(
      Layer.provide(layerConfig),
      Layer.provide(NodeServices.layer),
      Layer.provide(NodePlatformCrypto.layer),
    ),
  );
};

const withService = <A, E>(
  options: {
    readonly failWriteOf?: string;
    readonly relayFails?: boolean;
    readonly onHttpRequest?: (
      url: string,
      secrets: ServerSecretStore.ServerSecretStore["Service"],
    ) => Effect.Effect<Response, ServerSecretStore.SecretStoreError>;
  },
  body: (input: {
    readonly preferences: { readonly update: CloudLink.CloudLink["Service"]["updatePreferences"] };
    readonly mintCredential: CloudLink.CloudLink["Service"]["mintCredential"];
    readonly unlink: CloudLink.CloudLink["Service"]["unlink"];
    readonly applyRelayConfig: CloudLink.CloudLink["Service"]["applyRelayConfig"];
    readonly linkFromHostRequest: CloudLink.CloudLink["Service"]["linkFromHostRequest"];
    readonly secrets: ServerSecretStore.ServerSecretStore["Service"];
    readonly listSecretNames: () => Effect.Effect<ReadonlyArray<string>>;
    readonly relayCalls: Array<boolean>;
    readonly awarenessLinkForgets: Array<true>;
    readonly connectCredentialRequests: Array<
      Parameters<EnvironmentAuth.EnvironmentAuth["Service"]["issueConnectCredential"]>[0]
    >;
  }) => Effect.Effect<A, E, never>,
) =>
  Effect.gen(function* () {
    const relayCalls: Array<boolean> = [];
    const awarenessLinkForgets: Array<true> = [];
    const connectCredentialRequests: Array<
      Parameters<EnvironmentAuth.EnvironmentAuth["Service"]["issueConnectCredential"]>[0]
    > = [];
    const layerBase = makeBaseLayer("t3-cloud-link-");
    const layerRealSecrets = ServerSecretStore.layer.pipe(
      Layer.tap((context) => {
        const store = Context.get(context, ServerSecretStore.ServerSecretStore);
        return Effect.forEach(
          [
            [RELAY_URL_SECRET, encode("https://relay.test")],
            [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encode("credential")],
            [HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET, encode("false")],
            [PUBLISH_AGENT_ACTIVITY_SECRET, encode("false")],
            [CLOUD_MINT_PUBLIC_KEY, encode(cloudMintKeys.publicKey)],
            [CLOUD_LINKED_USER_ID, encode("cloud-user-1")],
          ] as const,
          ([name, value]) => store.set(name, value),
        );
      }),
      Layer.provide(layerBase),
    );
    const layerSecrets =
      options.failWriteOf === undefined
        ? layerRealSecrets
        : Layer.effect(
            ServerSecretStore.ServerSecretStore,
            Effect.gen(function* () {
              const real = yield* ServerSecretStore.ServerSecretStore;
              return ServerSecretStore.ServerSecretStore.of({
                ...real,
                set: (name, value) =>
                  name === options.failWriteOf
                    ? Effect.fail(
                        new ServerSecretStore.SecretStorePersistError({
                          resource: name,
                          cause: new Error("read-only"),
                        }),
                      )
                    : real.set(name, value),
              });
            }),
          ).pipe(Layer.provide(layerRealSecrets));
    const layerAuth = Layer.effect(
      EnvironmentAuth.EnvironmentAuth,
      Effect.gen(function* () {
        const real = yield* EnvironmentAuth.EnvironmentAuth;
        return EnvironmentAuth.EnvironmentAuth.of({
          ...real,
          issueConnectCredential: (input) =>
            Effect.sync(() => {
              connectCredentialRequests.push(input);
            }).pipe(Effect.andThen(real.issueConnectCredential(input))),
        });
      }),
    ).pipe(
      Layer.provide(
        EnvironmentAuth.layer.pipe(Layer.provide(layerSecrets), Layer.provide(layerBase)),
      ),
    );
    const layerHttpClient = options.onHttpRequest
      ? Layer.effect(
          HttpClient.HttpClient,
          Effect.gen(function* () {
            const secrets = yield* ServerSecretStore.ServerSecretStore;
            return HttpClient.make((request) =>
              options.onHttpRequest!(request.url, secrets).pipe(
                Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
                Effect.orDie,
              ),
            );
          }),
        ).pipe(Layer.provide(layerSecrets))
      : Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              const bodyText =
                request.body._tag === "Uint8Array"
                  ? new TextDecoder().decode(request.body.body)
                  : "";
              const payload = JSON.parse(bodyText) as { holdWebhooksWhileOffline: boolean };
              relayCalls.push(payload.holdWebhooksWhileOffline);
              return HttpClientResponse.fromWeb(
                request,
                options.relayFails
                  ? new Response("unavailable", { status: 503 })
                  : Response.json(payload),
              );
            }),
          ),
        );
    const layerEndpointRuntime = makeEndpointRuntimeLayer();
    const layerDependencies = Layer.mergeAll(
      layerBase,
      layerSecrets,
      layerTestServerEnvironment,
      layerEndpointRuntime,
      ConnectReachability.layer.pipe(
        Layer.provide(
          Layer.mergeAll(layerEndpointRuntime, layerSecrets, layerHttpClient, layerBase),
        ),
      ),
      layerAuth,
      CliTokenManager.layer.pipe(
        Layer.provide(ExternalLauncher.layer),
        Layer.provide(Layer.mergeAll(layerSecrets, layerHttpClient, layerBase)),
      ),
      layerTestHttpServer,
      layerHttpClient,
    );
    return yield* Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      const listSecretNames = () =>
        fs.readDirectory(config.secretsDir).pipe(
          Effect.map((entries) => entries.map((entry) => entry.replace(/\.bin$/, ""))),
          Effect.orElseSucceed(() => []),
        );
      return yield* body({
        preferences: { update: link.updatePreferences },
        mintCredential: link.mintCredential,
        unlink: link.unlink,
        applyRelayConfig: link.applyRelayConfig,
        linkFromHostRequest: link.linkFromHostRequest,
        secrets,
        listSecretNames,
        relayCalls,
        awarenessLinkForgets,
        connectCredentialRequests,
      });
    }).pipe(
      Effect.provide(
        CloudLink.layerWithAwarenessCatchUp(
          undefined,
          Effect.sync(() => {
            awarenessLinkForgets.push(true);
          }),
        ).pipe(Layer.provideMerge(EnvironmentKeys.layer), Layer.provideMerge(layerDependencies)),
      ),
    );
  });

const readSecretText = (secrets: ServerSecretStore.ServerSecretStore["Service"], name: string) =>
  secrets
    .get(name)
    .pipe(
      Effect.map((value) => (Option.isSome(value) ? new TextDecoder().decode(value.value) : null)),
    );

it.effect("tells the relay before saving the hold setting locally", () =>
  withService({}, ({ preferences, secrets, relayCalls }) =>
    Effect.gen(function* () {
      yield* preferences.update({ publishAgentActivity: true, holdWebhooksWhileOffline: true });
      assert.deepEqual(relayCalls, [true]);
      assert.equal(yield* readSecretText(secrets, HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET), "true");
    }),
  ),
);

it.effect("keeps both settings unchanged when the relay refuses the hold change", () =>
  withService({ relayFails: true }, ({ preferences, secrets }) =>
    Effect.gen(function* () {
      yield* preferences
        .update({ publishAgentActivity: true, holdWebhooksWhileOffline: true })
        .pipe(Effect.flip);
      assert.equal(yield* readSecretText(secrets, PUBLISH_AGENT_ACTIVITY_SECRET), "false");
      assert.equal(yield* readSecretText(secrets, HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET), "false");
    }),
  ),
);

it.effect("mints a T3 Connect credential under the host's device approval setting", () =>
  withService({}, ({ mintCredential, connectCredentialRequests, listSecretNames }) =>
    Effect.gen(function* () {
      const before = new Set(yield* listSecretNames());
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
      const markers = (yield* listSecretNames()).filter((name) => !before.has(name)).toSorted();
      assert.lengthOf(markers, 2);
      assert.match(markers[0]!, /^cloud-mint-jti-[0-9a-f]{64}$/);
      assert.match(markers[1]!, /^cloud-mint-nonce-[0-9a-f]{64}$/);
    }),
  ),
);

it.effect("unlinks on startup and refuses to link when the policy turns Connect off", () =>
  Effect.gen(function* () {
    const appliedConfigs: Array<unknown> = [];
    const layerBase = makeBaseLayer(
      "t3-cloud-link-policy-",
      ManagedPolicy.layerTest({
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { connect: false },
      }),
    );
    const layerSecrets = ServerSecretStore.layer.pipe(
      Layer.tap((context) => {
        const store = Context.get(context, ServerSecretStore.ServerSecretStore);
        return Effect.all([
          store.set(CLOUD_LINKED_USER_ID, encode("user-1")),
          store.set(RELAY_URL_SECRET, encode("https://relay.test")),
        ]);
      }),
      Layer.provide(layerBase),
    );
    const layerEndpointRuntime = makeEndpointRuntimeLayer((config) =>
      Effect.sync(() => {
        appliedConfigs.push(config);
        return { status: "disabled" as const };
      }),
    );
    const layerHttpClient = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("unused")),
    );
    const layerDependencies = Layer.mergeAll(
      layerBase,
      layerSecrets,
      layerTestServerEnvironment,
      layerEndpointRuntime,
      ConnectReachability.layer.pipe(
        Layer.provide(
          Layer.mergeAll(layerEndpointRuntime, layerSecrets, layerHttpClient, layerBase),
        ),
      ),
      EnvironmentAuth.layer.pipe(Layer.provide(layerSecrets), Layer.provide(layerBase)),
      CliTokenManager.layer.pipe(
        Layer.provide(ExternalLauncher.layer),
        Layer.provide(Layer.mergeAll(layerSecrets, layerHttpClient, layerBase)),
      ),
      layerTestHttpServer,
      layerHttpClient,
    );
    yield* Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      assert.isTrue(Option.isNone(yield* secrets.get(CLOUD_LINKED_USER_ID)));
      assert.deepEqual(appliedConfigs, [null]);

      const applyError = yield* link
        .applyRelayConfig({
          relayUrl: "https://relay.test",
          cloudUserId: "user-1",
          environmentCredential: "credential",
          cloudMintPublicKey: cloudMintKeys.publicKey,
          endpointRuntime: null,
        })
        .pipe(Effect.flip);
      const mintError = yield* link.mintCredential({ proof: "unused-proof" }).pipe(Effect.flip);
      assert.equal(applyError.message, "Example Corp's policy does not allow OpenConnect.");
      assert.equal(mintError._tag, "ManagedPolicyRefusedError");
    }).pipe(
      Effect.provide(
        CloudLink.layerWithAwarenessCatchUp().pipe(
          Layer.provideMerge(EnvironmentKeys.layer),
          Layer.provideMerge(layerDependencies),
        ),
      ),
    );
  }),
);

it.effect("clears and cancels pending host enrollment on unlink and skips stale host links", () => {
  const seenUrls: Array<string> = [];
  return withService(
    {
      onHttpRequest: (url, secrets) =>
        Effect.gen(function* () {
          seenUrls.push(url);
          if (url.endsWith("/link")) {
            // Simulate CLI `t3 connect unlink` removing the request while `/link` is in flight.
            yield* secrets.remove(CLOUD_HOST_REQUEST_SECRET);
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
        }),
    },
    ({ unlink, linkFromHostRequest, secrets, awarenessLinkForgets }) =>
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
        yield* secrets.set(CLOUD_HOST_REQUEST_SECRET, makeRecord("hr_pending_1"));
        yield* secrets.set(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET, encode('["thread-stale"]'));
        yield* unlink();
        assert.isTrue(Option.isNone(yield* secrets.get(CLOUD_HOST_REQUEST_SECRET)));
        assert.isTrue(Option.isNone(yield* secrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET)));
        assert.equal(awarenessLinkForgets.length, 1);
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
        yield* secrets.set(CLOUD_HOST_REQUEST_SECRET, makeRecord("hr_pending_2"));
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
        assert.isTrue(Option.isNone(yield* secrets.get(CLOUD_LINKED_USER_ID)));
        assert.isTrue(Option.isNone(yield* secrets.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET)));
      }),
  );
});

it.effect("keeps a new link retryable when the tunnel config cannot be saved", () =>
  withService({ failWriteOf: CLOUD_ENDPOINT_RUNTIME_CONFIG }, ({ applyRelayConfig, secrets }) =>
    Effect.gen(function* () {
      yield* Effect.forEach(
        [
          RELAY_URL_SECRET,
          RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
          HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,
          PUBLISH_AGENT_ACTIVITY_SECRET,
          CLOUD_MINT_PUBLIC_KEY,
          CLOUD_LINKED_USER_ID,
        ],
        (name) => secrets.remove(name),
      );
      const error = yield* applyRelayConfig({
        relayUrl: "https://relay.test",
        cloudUserId: "cloud-user-2",
        environmentCredential: "t3env_new_credential",
        cloudMintPublicKey: cloudMintKeys.publicKey,
        endpointRuntime: { providerKind: "cloudflare_tunnel", connectorToken: "test-token" },
      }).pipe(Effect.flip);
      assert.strictEqual(error._tag, "CloudLinkInternalError");
      assert.isTrue(Option.isSome(yield* secrets.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET)));
      assert.isTrue(Option.isNone(yield* secrets.get(CLOUD_LINKED_USER_ID)));
    }),
  ),
);

const makeUnlinkOrderingLayer = (options: {
  readonly prefix: string;
  readonly events: Array<string>;
  readonly onApplyNull: (
    secrets: ServerSecretStore.ServerSecretStore["Service"],
  ) => Effect.Effect<ManagedEndpointRuntime.CloudManagedEndpointRuntimeStatus>;
  readonly revokeConnectAuthorization: () => Effect.Effect<
    void,
    EnvironmentAuth.ServerAuthInternalError
  >;
}) => {
  const layerBase = makeBaseLayer(options.prefix);
  const layerSecrets = ServerSecretStore.layer.pipe(
    Layer.tap((context) => {
      const store = Context.get(context, ServerSecretStore.ServerSecretStore);
      return Effect.forEach(
        [
          [RELAY_URL_SECRET, encode("https://relay.test")],
          [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encode("credential")],
          [CLOUD_MINT_PUBLIC_KEY, encode(cloudMintKeys.publicKey)],
          [CLOUD_LINKED_USER_ID, encode("cloud-user-1")],
        ] as const,
        ([name, value]) => store.set(name, value),
      );
    }),
    Layer.provide(layerBase),
  );
  const layerEndpointRuntime = Layer.effect(
    ManagedEndpointRuntime.CloudManagedEndpointRuntime,
    Effect.gen(function* () {
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      return ManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
        applyConfig: () => options.onApplyNull(secrets),
        inspectConnector: Effect.succeed(null),
        readinessChanged: Stream.never,
        recoveryRequests: Stream.never,
        requestRecovery: () => Effect.void,
        restartConnector: () => Effect.succeed(false),
        tunnelConnected: Stream.never,
        tunnelWanted: Stream.empty,
        withLinkStateLock: (effect) => effect,
      });
    }),
  ).pipe(Layer.provide(layerSecrets));
  const layerHttpClient = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("unused")),
  );
  const layerAuth = Layer.effect(
    EnvironmentAuth.EnvironmentAuth,
    Effect.gen(function* () {
      const real = yield* EnvironmentAuth.EnvironmentAuth;
      return EnvironmentAuth.EnvironmentAuth.of({
        ...real,
        revokeConnectAuthorization: options.revokeConnectAuthorization,
      });
    }),
  ).pipe(
    Layer.provide(
      EnvironmentAuth.layer.pipe(Layer.provide(layerSecrets), Layer.provide(layerBase)),
    ),
  );
  const layerDependencies = Layer.mergeAll(
    layerBase,
    layerSecrets,
    layerTestServerEnvironment,
    layerEndpointRuntime,
    ConnectReachability.layer.pipe(
      Layer.provide(Layer.mergeAll(layerEndpointRuntime, layerSecrets, layerHttpClient, layerBase)),
    ),
    layerAuth,
    CliTokenManager.layer.pipe(
      Layer.provide(ExternalLauncher.layer),
      Layer.provide(Layer.mergeAll(layerSecrets, layerHttpClient, layerBase)),
    ),
    layerTestHttpServer,
    layerHttpClient,
  );
  return CloudLink.layerWithAwarenessCatchUp().pipe(
    Layer.provideMerge(EnvironmentKeys.layer),
    Layer.provideMerge(layerDependencies),
  );
};

it.effect(
  "commits secret and Connect authorization revocation before stopping the endpoint runtime on unlink",
  () =>
    Effect.gen(function* () {
      const events: Array<string> = [];
      let secretsClearedBeforeStop = false;
      const layer = makeUnlinkOrderingLayer({
        prefix: "t3-cloud-link-unlink-order-",
        events,
        revokeConnectAuthorization: () =>
          Effect.sync(() => {
            events.push("revokeConnectAuthorization");
          }),
        onApplyNull: (secrets) =>
          Effect.gen(function* () {
            events.push("applyConfig(null)");
            const linkedUser = yield* secrets.get(CLOUD_LINKED_USER_ID);
            const mintKey = yield* secrets.get(CLOUD_MINT_PUBLIC_KEY);
            secretsClearedBeforeStop = Option.isNone(linkedUser) && Option.isNone(mintKey);
            return yield* Effect.die("delayed shutdown failure");
          }).pipe(Effect.orDie),
      });
      const exit = yield* Effect.gen(function* () {
        const link = yield* CloudLink.CloudLink;
        return yield* Effect.exit(link.unlink());
      }).pipe(Effect.provide(layer));
      assert.strictEqual(exit._tag, "Failure");
      assert.isTrue(secretsClearedBeforeStop);
      assert.deepEqual(events, ["revokeConnectAuthorization", "applyConfig(null)"]);
    }),
);

it.effect(
  "still stops the endpoint runtime on unlink even when revokeConnectAuthorization fails",
  () =>
    Effect.gen(function* () {
      const events: Array<string> = [];
      let secretsClearedBeforeStop = false;
      const layer = makeUnlinkOrderingLayer({
        prefix: "t3-cloud-link-unlink-fail-",
        events,
        revokeConnectAuthorization: () =>
          Effect.sync(() => {
            events.push("revokeConnectAuthorization");
          }).pipe(
            Effect.andThen(
              Effect.fail(
                new EnvironmentAuth.ServerAuthConnectDevicesError({
                  cause: new Error("revocation store unavailable"),
                }),
              ),
            ),
          ),
        onApplyNull: (secrets) =>
          Effect.gen(function* () {
            events.push("applyConfig(null)");
            const linkedUser = yield* secrets.get(CLOUD_LINKED_USER_ID);
            const mintKey = yield* secrets.get(CLOUD_MINT_PUBLIC_KEY);
            secretsClearedBeforeStop = Option.isNone(linkedUser) && Option.isNone(mintKey);
            return { status: "disabled" } as const;
          }).pipe(Effect.orDie),
      });
      const error = yield* Effect.gen(function* () {
        const link = yield* CloudLink.CloudLink;
        return yield* Effect.flip(link.unlink());
      }).pipe(Effect.provide(layer));
      assert.isTrue(EnvironmentAuth.isServerAuthInternalError(error));
      assert.isTrue(secretsClearedBeforeStop);
      assert.deepEqual(events, ["revokeConnectAuthorization", "applyConfig(null)"]);
    }),
);

it.live("makeRelayEnvironmentClient refuses HTTP 3xx redirects", () =>
  Effect.scoped(
    Effect.gen(function* () {
      let followed = false;
      const server = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<{ server: NodeHttp.Server; url: string }>((resolve) => {
              const s = NodeHttp.createServer((req, res) => {
                if (req.url === "/redirected-target") {
                  followed = true;
                  res.writeHead(200, { "content-type": "application/json" });
                  res.end(JSON.stringify({ pending: false }));
                  return;
                }
                res.writeHead(307, { location: "/redirected-target" });
                res.end();
              });
              s.listen(0, "127.0.0.1", () => {
                const address = s.address();
                const port = typeof address === "object" && address ? address.port : 0;
                resolve({ server: s, url: `http://127.0.0.1:${port}` });
              });
            }),
        ),
        ({ server: s }) =>
          Effect.promise(() => new Promise<void>((resolve) => s.close(() => resolve()))),
      );
      const client = yield* makeRelayEnvironmentClient({
        url: server.url,
        environmentCredential: "env-cred-secret",
      });
      const result = yield* Effect.result(
        client.server.wakeHeldHooks({ params: { environmentId: EnvironmentId.make("env_1") } }),
      );
      assert.strictEqual(result._tag, "Failure");
      assert.isFalse(followed);
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  ),
);
