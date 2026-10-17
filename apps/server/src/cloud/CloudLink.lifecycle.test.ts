import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServer from "effect/http/HttpServer";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import { RELAY_LINK_PROOF_TYP, signRelayJwt, verifyRelayJwt } from "@t2code/shared/relayJwt";
import * as NetAddress from "effect/net/NetAddress";

import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import * as EnvironmentKeys from "./environmentKeys.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfigModule from "../config.ts";
import { writeServiceState } from "../serviceLauncher.ts";
import { SERVICE_LAUNCHER_PROTOCOL, SERVICE_STATE_FILE, SERVICE_STOP_MARKER_FILE, type ServiceUpdateRecord } from "./serviceProtocol.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import { CLOUD_CLI_DESIRED_LINK_SECRET } from "./CliState.ts";
import * as CliTokenManager from "./CliTokenManager.ts";
import { RelayEnvironmentLinkProofPayload, RelayManagedEndpointRecoveryRegistrationRequest } from "@t2code/contracts/relay";
import { CLOUD_ENDPOINT_CONFIRMED_ORIGIN, CLOUD_ENDPOINT_RUNTIME_CONFIG, CLOUD_LINK_REVOKED, CLOUD_LINKED_USER_ID, decodeRuntimeConfig, RELAY_ENVIRONMENT_CREDENTIAL_SECRET, RELAY_ISSUER_SECRET, RELAY_URL_SECRET } from "./config.ts";
import * as CloudLink from "./CloudLink.ts";
import * as ConnectReachability from "./ConnectReachability.ts";
import { consumeCloudReplayGuards } from "./CloudLink.ts";
import { pendingServiceUpdateExists } from "./updateHandoff.ts";
import { managedTunnelStartupAction } from "./managedTunnelStartup.ts";
import * as ManagedEndpointRuntime from "./ManagedEndpointRuntime.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";

const idleHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3772),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});

const decodeManagedTunnelRecoveryRegistration = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayManagedEndpointRecoveryRegistrationRequest),
);

describe("consumeCloudReplayGuards", () => {
  it.effect("reports already-created guards as replay conflicts", () =>
    Effect.gen(function* () {
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* secrets.create("cloud-jti", new Uint8Array());
      const consumed = yield* consumeCloudReplayGuards({
        secrets,
        names: ["cloud-jti", "cloud-nonce"],
        value: new Uint8Array(),
      });

      expect(consumed).toBe(false);
    }).pipe(
      Effect.provide(
        ServerSecretStore.layer.pipe(
          Layer.provide(
            ServerConfigModule.layerTest("/", { prefix: "t2-cloud-replay-guard-test-" }),
          ),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.effect("preserves replay-store availability failures", () =>
    Effect.gen(function* () {
      const failure = storeFailure("PermissionDenied");
      const error = yield* Effect.flip(
        consumeCloudReplayGuards({
          secrets: makeSecretStore(() => Effect.fail(failure)),
          names: ["cloud-jti", "cloud-nonce"],
          value: new Uint8Array(),
        }),
      );

      expect(error).toBe(failure);
    }),
  );
});

describe("reconcileDesiredCloudLink", () => {
  it.effect("requires stored CLI authorization without exposing an HTTP endpoint", () =>
    Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const error = yield* Effect.flip(link.reconcileDesiredLink("http://127.0.0.1:3774"));

      expect(error._tag).toBe("CloudLinkAuthorizationMissingError");
    }).pipe(
      Effect.provide(CloudLink.layer),
      Effect.provideService(HttpServer.HttpServer, idleHttpServer),
      Effect.provideService(
        ServerConfigModule.ServerConfig,
        ServerConfigModule.ServerConfig.of({} as ServerConfigModule.ServerConfig["Service"]),
      ),
      Effect.provideService(
        ServerSecretStore.ServerSecretStore,
        makeSecretStore(unusedSecretStoreOperation),
      ),
      Effect.provideService(
        ServerEnvironment.ServerEnvironment,
        ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId: unusedSecretStoreOperation(),
          getDescriptor: unusedSecretStoreOperation(),
          setEnvironmentLabel: () => Effect.void,
        }),
      ),
      Effect.provideService(
        ManagedEndpointRuntime.CloudManagedEndpointRuntime,
        ManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
          applyConfig: unusedSecretStoreOperation,
          recoveryRequests: Stream.empty,
          requestRecovery: () => Effect.void,
          tunnelConnected: Stream.empty,
          withLinkStateLock: (effect) => effect,
        } satisfies ManagedEndpointRuntime.CloudManagedEndpointRuntime["Service"]),
      ),
      Effect.provideService(
        EnvironmentAuth.EnvironmentAuth,
        EnvironmentAuth.EnvironmentAuth.of({} as EnvironmentAuth.EnvironmentAuth["Service"]),
      ),
      Effect.provideService(
        CliTokenManager.CloudCliTokenManager,
        CliTokenManager.CloudCliTokenManager.of({
          get: unusedSecretStoreOperation(),
          getExisting: Effect.succeedNone,
          hasCredential: unusedSecretStoreOperation(),
          store: () => unusedSecretStoreOperation(),
          clear: unusedSecretStoreOperation(),
        }),
      ),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => unusedSecretStoreOperation()),
      ),
      Effect.provideService(AgentAwarenessRelay.AgentAwarenessRelay, idleAwarenessRelay),
      Effect.provide(NodeServices.layer),
    ),
  );
});

describe("releaseManagedTunnelOnShutdown", () => {
  const cliToken: CliTokenManager.PersistedToken = {
    accessToken: "cli-access-token",
    refreshToken: "cli-refresh-token",
    expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
  };

  function makeMemorySecretStore(initial: Iterable<readonly [string, string]> = []) {
    const values = new Map<string, Uint8Array>(
      Array.from(initial, ([name, value]) => [name, new TextEncoder().encode(value)] as const),
    );
    const store: ServerSecretStore.ServerSecretStore["Service"] = {
      get: (name) => Effect.sync(() => Option.fromNullishOr(values.get(name))),
      set: (name, value) =>
        Effect.sync(() => {
          values.set(name, value);
        }),
      create: (name, value) =>
        Effect.sync(() => {
          values.set(name, value);
        }),
      getOrCreateRandom: (name, byteLength) =>
        Effect.sync(() => {
          const existing = values.get(name);
          if (existing !== undefined) return existing;
          const created = new Uint8Array(byteLength);
          globalThis.crypto.getRandomValues(created);
          values.set(name, created);
          return created;
        }),
      remove: (name) =>
        Effect.sync(() => {
          values.delete(name);
        }),
    };
    return { store, values };
  }

  const writeLauncherState = (update: ServiceUpdateRecord) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const config = yield* ServerConfigModule.ServerConfig;
      const statePath = path.join(config.baseDir, "runtime", SERVICE_STATE_FILE);
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "0.0.30",
          update,
        }),
      );
    });

  function makeReleaseHarness(
    secrets: Iterable<readonly [string, string]> = [],
    options: {
      readonly onRequest?: () => Effect.Effect<void>;
      readonly respond?: () => Response;
      readonly address?: HttpServer.HttpServer["Service"]["address"];
      readonly forgetAwarenessLink?: Effect.Effect<void>;
      readonly wrapStore?: (
        store: ServerSecretStore.ServerSecretStore["Service"],
      ) => ServerSecretStore.ServerSecretStore["Service"];
    } = {},
  ) {
    const memory = makeMemorySecretStore(secrets);
    const { values } = memory;
    const store = options.wrapStore?.(memory.store) ?? memory.store;
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    const run = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
      const layerSecrets = Layer.effect(
        ServerSecretStore.ServerSecretStore,
        store
          .set("cloud-cli-oauth-token", new TextEncoder().encode(JSON.stringify(cliToken)))
          .pipe(Effect.as(store)),
      );
      const layerManagedPolicy = ManagedPolicy.layerTest();
      const layerHttpClient = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            requests.push(request);
          }).pipe(
            Effect.andThen(options.onRequest?.() ?? Effect.void),
            Effect.andThen(
              Effect.sync(() =>
                HttpClientResponse.fromWeb(
                  request,
                  options.respond?.() ?? Response.json({ ok: true }),
                ),
              ),
            ),
          ),
        ),
      );
      const layerEndpointRuntime = Layer.succeed(
        ManagedEndpointRuntime.CloudManagedEndpointRuntime,
        ManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
          applyConfig: (config) =>
            Effect.sync(() => {
              applyConfigCalls.push(config);
              return config === null
                ? ({
                    status: "disabled",
                  } satisfies ManagedEndpointRuntime.CloudManagedEndpointRuntimeStatus)
                : ({
                    status: "running",
                    providerKind: "cloudflare_tunnel",
                    pid: 123,
                  } satisfies ManagedEndpointRuntime.CloudManagedEndpointRuntimeStatus);
            }),
          recoveryRequests: Stream.empty,
          requestRecovery: () => Effect.void,
          restartConnector: () => Effect.succeed(false),
          tunnelConnected: Stream.empty,
          tunnelWanted: Stream.empty,
          inspectConnector: Effect.succeed(null),
          readinessChanged: Stream.empty,
          withLinkStateLock: (effect) => effect,
        }),
      );
      const layerPlatform = Layer.mergeAll(
        ServerConfigModule.layerTest("/", { prefix: "t2-http-release-test-" }).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { T2CODE_RELAY_URL: "https://relay.example.test" } }),
        ),
      );
      const layerHarnessDeps = Layer.mergeAll(
        layerPlatform,
        layerEndpointRuntime,
        layerSecrets,
        layerHttpClient,
        Layer.succeed(HttpServer.HttpServer, {
          ...idleHttpServer,
          address: options.address ?? idleHttpServer.address,
        }),
        Layer.succeed(
          ServerEnvironment.ServerEnvironment,
          ServerEnvironment.ServerEnvironment.of({
            getEnvironmentId: Effect.succeed(EnvironmentId.make("env_123")),
           // Relay configuration synchronizes the environment label, so the
            // descriptor has to resolve rather than die as an unused call.
            getDescriptor: Effect.succeed({
              environmentId: EnvironmentId.make("env_123"),
              label: "Test Environment",
              platform: { os: "linux", arch: "x64" },
              serverVersion: "0.0.0-test",
              capabilities: { repositoryIdentity: true },
            }),
           setEnvironmentLabel: () => Effect.void,
          }),
        ),
      );
      const layerCloudLink = CloudLink.layerWithAwarenessCatchUp(
        undefined,
        options.forgetAwarenessLink,
      ).pipe(
        Layer.provide(EnvironmentKeys.layer),
        Layer.provide(layerManagedPolicy),
        Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
        Layer.provide(ConnectReachability.layer),
        Layer.provide(CliTokenManager.layer),
        Layer.provide(ExternalLauncher.layer),
        Layer.provide(
          EnvironmentAuth.layer.pipe(
            Layer.provide(layerManagedPolicy),
            Layer.provide(SqlitePersistence.layerMemory),
            Layer.provide(ServerEnvironment.layerIdentity),
          ),
        ),
        Layer.provideMerge(layerHarnessDeps),
      );
      return effect.pipe(Effect.provide(layerCloudLink), Effect.scoped);
    };
    return { store, values, applyConfigCalls, requests, run };
  }

  it.effect.each([
    { direction: "ahead", skewSeconds: 600 },
    { direction: "behind", skewSeconds: -600 },
  ])(
    "signs a link proof accepted at relay time when the host clock is $direction",
    ({ skewSeconds }) => {
      const { store, run } = makeReleaseHarness();
      const relayNow = 1_800_000_000;

      return Effect.gen(function* () {
        yield* TestClock.setTime((relayNow + skewSeconds) * 1_000);
        yield* Effect.gen(function* () {
          const relayIssuer = "https://relay.example.test";
          const relayKeys = yield* EnvironmentKeys.getOrCreateEnvironmentKeyPairFromSecretStore(
            makeMemorySecretStore().store,
          );
          const challenge = yield* signRelayJwt({
            privateKey: relayKeys.privateKey,
            typ: "t2-link-challenge+jwt",
            payload: {
              kind: "environment_link_challenge",
              iss: relayIssuer,
              aud: relayIssuer,
              sub: "user-123",
              jti: "challenge-jti",
              iat: relayNow,
              exp: relayNow + 300,
              notificationsEnabled: true,
              liveActivitiesEnabled: false,
              managedTunnelsEnabled: false,
            },
          });
          const link = yield* CloudLink.CloudLink;
          const proof = yield* link.linkProof({
            challenge,
            relayIssuer,
            endpoint: {
              httpBaseUrl: "http://127.0.0.1:3772",
              wsBaseUrl: "ws://127.0.0.1:3772",
              providerKind: "manual",
            },
            origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
          });
          const environmentKeys =
            yield* EnvironmentKeys.getOrCreateEnvironmentKeyPairFromSecretStore(store);
          yield* TestClock.setTime(relayNow * 1_000);
          const verified = yield* verifyRelayJwt(RelayEnvironmentLinkProofPayload, {
            publicKey: environmentKeys.publicKey,
            token: proof,
            typ: RELAY_LINK_PROOF_TYP,
            issuer: "t3-env:env_123",
            audience: relayIssuer,
          });

          expect(verified).toMatchObject({
            iat: relayNow,
            exp: relayNow + 300,
            challenge,
            environmentId: "env_123",
            scopes: ["agent_activity_notifications"],
            mintKeyAlgorithms: ["EdDSA", "ML-DSA-65"],
          });
        }).pipe(run);
      });
    },
  );

  const linkSecrets = [
    [RELAY_URL_SECRET, "https://relay.example.test"],
    [CLOUD_LINKED_USER_ID, "user-123"],
    [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "environment-credential"],
  ] as const;
  const tunnelConfig = {
    providerKind: "cloudflare_tunnel",
    connectorToken: "existing-token",
    tunnelId: "existing-tunnel",
  } as const;
  const tunnelSecret = [CLOUD_ENDPOINT_RUNTIME_CONFIG, JSON.stringify(tunnelConfig)] as const;
  const confirmedOriginSecret = [
    CLOUD_ENDPOINT_CONFIRMED_ORIGIN,
    JSON.stringify({
      config: tunnelConfig,
      origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
    }),
  ] as const;
  const cloudMintPublicKey =
    "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAqZ2u2LjMoAyG2QTHXmITJ9w6RzZtVUAv394XCcPV0zE=\n-----END PUBLIC KEY-----";

  const managedLinkSecrets = [
    [CLOUD_ENDPOINT_RUNTIME_CONFIG, "runtime-config"],
    [CLOUD_ENDPOINT_CONFIRMED_ORIGIN, "confirmed-origin"],
    [RELAY_URL_SECRET, "https://relay.example.test"],
    [CLOUD_CLI_DESIRED_LINK_SECRET, "managed"],
  ] as const;

  it.effect("does not recreate a link that was unlinked while startup registration retried", () => {
    const { values, applyConfigCalls, requests, run } = makeReleaseHarness(managedLinkSecrets);

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;

      values.delete(CLOUD_CLI_DESIRED_LINK_SECRET);

      expect(yield* link.reconcileDesiredLinkIfStillDesired("http://127.0.0.1:3772")).toBeNull();
      expect(requests).toEqual([]);
      expect(applyConfigCalls).toEqual([]);
    }).pipe(run);
  });

  it.effect("stops the connector, releases the relay tunnel, and drops the dead token", () => {
    const { values, applyConfigCalls, requests, run } = makeReleaseHarness(managedLinkSecrets);

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const released = yield* link.releaseManagedTunnelOnShutdown();

      expect(released).toBe(true);
      expect(applyConfigCalls).toEqual([null]);
      expect(requests).toHaveLength(1);
      const request = requests[0]!;
      expect(request.method).toBe("DELETE");
      expect(request.url).toBe(
        "https://relay.example.test/v1/client/environment-links/env_123/tunnel",
      );
      expect(request.headers.authorization).toBe("Bearer cli-access-token");
      expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(false);
      expect(values.has(CLOUD_ENDPOINT_CONFIRMED_ORIGIN)).toBe(false);
    }).pipe(run);
  });

  it.effect("releases a tunnel only through the configured relay", () => {
    const { store, values } = makeMemorySecretStore(managedLinkSecrets);
    values.set(RELAY_URL_SECRET, new TextEncoder().encode("https://old-relay.example.test"));
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(yield* link.releaseManagedTunnelOnShutdown()).toBe(false);
      expect(applyConfigCalls).toEqual([]);
      expect(requests).toEqual([]);
    }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
  });

  it.effect("leaves the tunnel of a web/mobile-installed link untouched", () => {
    const { values, applyConfigCalls, requests, run } = makeReleaseHarness([
      [CLOUD_ENDPOINT_RUNTIME_CONFIG, "runtime-config"],
      [RELAY_URL_SECRET, "https://relay.example.test"],
    ]);

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const released = yield* link.releaseManagedTunnelOnShutdown();

      expect(released).toBe(false);
      expect(applyConfigCalls).toEqual([]);
      expect(requests).toEqual([]);
      expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(true);
    }).pipe(run);
  });

  it.effect("keeps the tunnel when shutdown hands off to a pending update", () => {
    const { values, applyConfigCalls, requests, run } = makeReleaseHarness(managedLinkSecrets);

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      yield* writeLauncherState({
        id: "update-1",
        fromVersion: "0.0.30",
        targetVersion: "0.0.31",
        dbPath: "/tmp/state.sqlite",
        status: "pending",
      });

      const released = yield* link.releaseManagedTunnelOnShutdown();

      expect(released).toBe(false);
      expect(applyConfigCalls).toEqual([]);
      expect(requests).toEqual([]);
      expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(true);
    }).pipe(run);
  });

  it.effect("still releases a pending update when the launcher is stopping", () => {
    const { store, values } = makeMemorySecretStore(managedLinkSecrets);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      yield* writeLauncherState({
        id: "update-1",
        fromVersion: "0.0.30",
        targetVersion: "0.0.31",
        dbPath: "/tmp/state.sqlite",
        status: "pending",
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfigModule.ServerConfig;
      yield* fs.writeFileString(path.join(config.baseDir, "runtime", SERVICE_STOP_MARKER_FILE), "");

      expect(yield* pendingServiceUpdateExists).toBe(true);
      const released = yield* link.releaseManagedTunnelOnShutdown();

      expect(released).toBe(true);
      expect(requests).toHaveLength(1);
      expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(false);
    }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
  });

  // regression: 808d6853555 keep the managed tunnel across remote update restarts
  it.effect("still releases when the recorded update already settled", () => {
    const { store, values } = makeMemorySecretStore(managedLinkSecrets);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      yield* writeLauncherState({
        id: "update-1",
        fromVersion: "0.0.30",
        targetVersion: "0.0.31",
        status: "committed",
      });

      const released = yield* link.releaseManagedTunnelOnShutdown();

      expect(released).toBe(true);
      expect(requests).toHaveLength(1);
      expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(false);
    }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
  });

  it.effect("keeps a runtime config that a fast restart replaced mid-release", () => {
    const { store, values } = makeMemorySecretStore(managedLinkSecrets);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    const freshConfig = new TextEncoder().encode("fresh-runtime-config");

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const released = yield* link.releaseManagedTunnelOnShutdown();

      expect(released).toBe(true);

      expect(values.get(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(freshConfig);
    }).pipe(
      provideReleaseHarness({
        store,
        applyConfigCalls,
        requests,
        respond: () => {
          values.set(CLOUD_ENDPOINT_RUNTIME_CONFIG, freshConfig);
          return Response.json({ ok: true });
        },
      }),
    );
  });

  it.effect("keeps the stored connector token when the relay skipped the release", () => {
    const { store, values } = makeMemorySecretStore(managedLinkSecrets);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const released = yield* link.releaseManagedTunnelOnShutdown();

      expect(released).toBe(false);
      expect(requests).toHaveLength(1);
      expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(true);
    }).pipe(
      provideReleaseHarness({
        store,
        applyConfigCalls,
        requests,
        respond: () => Response.json({ ok: false }),
      }),
    );
  });

  it.effect("registers an existing tunnel and starts the confirmed connector", () => {
    const { applyConfigCalls, requests, run } = makeReleaseHarness([tunnelSecret, ...linkSecrets], {
      respond: () => Response.json({ status: "ready" }),
    });

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(yield* link.registerManagedTunnelRecovery("http://127.0.0.1:3772")).toMatchObject({
        status: "ready",
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]?.method).toBe("POST");
      expect(requests[0]?.url).toBe(
        "https://relay.example.test/v1/environments/env_123/tunnel/recovery",
      );
      expect(requests[0]?.headers.authorization).toBe("Bearer environment-credential");
      const body = requests[0]?.body;
      expect(body?._tag).toBe("Uint8Array");
      if (body?._tag === "Uint8Array") {
        expect(
          yield* decodeManagedTunnelRecoveryRegistration(new TextDecoder().decode(body.body)),
        ).toMatchObject({
          cloudUserId: "user-123",
          tunnelId: "existing-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3772 },
        });
      }
      expect(applyConfigCalls).toHaveLength(1);
    }).pipe(run);
  });

  it.effect("registers and starts a managed tunnel at the bound IPv6 loopback address", () => {
    const { applyConfigCalls, requests, run } = makeReleaseHarness([], {
      address: NetAddress.inetAddressFromIpStringUnsafe("::1", 4884),
      respond: () => Response.json({ status: "ready" }),
    });

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(
        yield* link.applyRelayConfig({
          relayUrl: "https://relay.example.test",
          cloudUserId: "user-123",
          environmentCredential: "environment-credential",
          cloudMintPublicKey,
          endpointRuntime: tunnelConfig,
        }),
      ).toMatchObject({ ok: true, endpointRuntimeStatus: { status: "running" } });
      expect(requests).toHaveLength(1);
      const body = requests[0]!.body;
      if (body._tag !== "Uint8Array") throw new Error("Expected a JSON recovery request");
      expect(
        yield* decodeManagedTunnelRecoveryRegistration(new TextDecoder().decode(body.body)),
      ).toMatchObject({
        origin: { localHttpHost: "[::1]", localHttpPort: 4884 },
      });
      expect(applyConfigCalls).toEqual([null, tunnelConfig]);
    }).pipe(run);
  });

  it.effect("marks a link the relay rejects as revoked without dropping or replacing it", () => {
    const { values, applyConfigCalls, requests, run } = makeReleaseHarness(
      [tunnelSecret, ...linkSecrets, [CLOUD_CLI_DESIRED_LINK_SECRET, "managed"]],
      {
        respond: () =>
          Response.json(
            {
              _tag: "RelayAuthInvalidError",
              code: "auth_invalid",
              reason: "not_authorized",
              traceId: "trace-revoked",
            },
            { status: 401 },
          ),
      },
    );

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(yield* link.registerManagedTunnelRecovery("http://127.0.0.1:3772")).toEqual({
        status: "revoked",
      });
      expect((yield* link.linkState()).linkRevoked).toBe(true);

      expect(requests).toHaveLength(1);
      expect(applyConfigCalls).toEqual([]);
      expect(values.has(RELAY_ENVIRONMENT_CREDENTIAL_SECRET)).toBe(true);
      expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(true);
    }).pipe(run);
  });

  it.effect("does not mark a link that was replaced while its rejection was in flight", () => {
    const { store, values } = makeMemorySecretStore([
      [
        CLOUD_ENDPOINT_RUNTIME_CONFIG,
        '{"providerKind":"cloudflare_tunnel","connectorToken":"existing-token","tunnelId":"existing-tunnel"}',
      ],
      [RELAY_URL_SECRET, "https://relay.example.test"],
      [CLOUD_LINKED_USER_ID, "user-123"],
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "old-credential"],
    ]);

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(yield* link.registerManagedTunnelRecovery("http://127.0.0.1:3772")).toEqual({
        status: "superseded",
      });
      expect(values.has(CLOUD_LINK_REVOKED)).toBe(false);
    }).pipe(
      provideReleaseHarness({
        store,
        applyConfigCalls: [],
        requests: [],
        respond: () => {
          values.set(
            RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
            new TextEncoder().encode("replacement-credential"),
          );
          return Response.json(
            {
              _tag: "RelayAuthInvalidError",
              code: "auth_invalid",
              reason: "not_authorized",
              traceId: "trace-stale",
            },
            { status: 401 },
          );
        },
      }),
    );
  });


  it.effect("keeps a newer link's revoked flag when a stale recovery succeeds", () => {
    const cfg = '{"providerKind":"cloudflare_tunnel","connectorToken":"t","tunnelId":"old"}';
    const { values, applyConfigCalls, run } = makeReleaseHarness(
      [
        [CLOUD_ENDPOINT_RUNTIME_CONFIG, cfg],
        [RELAY_URL_SECRET, "https://relay.example.test"],
        [CLOUD_LINKED_USER_ID, "user-123"],
        [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "old-credential"],
      ],
      {
        onRequest: () =>
          Effect.sync(() => {
            values.set(
              RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
              new TextEncoder().encode("new-credential"),
            );
            values.set(CLOUD_LINK_REVOKED, new TextEncoder().encode("true"));
          }),
        respond: () => Response.json({ status: "ready" }),
      },
    );
    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const result = yield* link.registerManagedTunnelRecovery("http://127.0.0.1:3773");
      expect(result).toEqual({ status: "superseded" });
      expect(values.has(CLOUD_LINK_REVOKED)).toBe(true);
      expect(applyConfigCalls).toEqual([]);
    }).pipe(run);
  });

  it.effect.each([
    {
      name: "replaces a revoked link to another account",
      revoked: true,
      startup: false,
      cloudUserId: "user-456",
    },
    {
      name: "replaces a revoked link to the same account",
      revoked: true,
      startup: false,
      cloudUserId: "user-123",
    },
    {
      name: "replaces a revoked link after a partial drop removed its user id",
      revoked: true,
      startup: false,
      cloudUserId: "user-456",
      partialDrop: true,
    },
    {
      name: "rejects switching an active link to another account",
      revoked: false,
      startup: false,
      cloudUserId: "user-456",
    },
    {
      name: "keeps a revoked link when startup links another account",
      revoked: true,
      startup: true,
      cloudUserId: "user-456",
    },
  ])("$name", ({ revoked, startup, cloudUserId, partialDrop }) => {
    let awarenessLinkForgets = 0;
    const { values, run } = makeReleaseHarness(
      [
        [RELAY_URL_SECRET, "https://relay.example.test"],
        ...(partialDrop ? [] : [[CLOUD_LINKED_USER_ID, "user-123"] as const]),
        [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "old-credential"],
        ...(revoked ? [[CLOUD_LINK_REVOKED, "true"] as const] : []),
        [CLOUD_CLI_DESIRED_LINK_SECRET, startup ? "publish_only" : "managed"],
      ],
      {
        forgetAwarenessLink: Effect.sync(() => {
          awarenessLinkForgets += 1;
        }),
        respond: () =>
          Response.json({
            challenge: "challenge-1",
            expiresAt: "2099-01-01T00:00:00.000Z",
            ok: true,
            cloudUserId: "user-456",
            environmentId: "env_123",
            endpoint: {
              httpBaseUrl: "http://127.0.0.1:3773",
              wsBaseUrl: "ws://127.0.0.1:3773",
              providerKind: "manual",
            },
            endpointRuntime: null,
            relayIssuer: "https://relay.example.test",
            environmentCredential: "fresh-credential",
            cloudMintPublicKey,
          }),
      },
    );

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect((yield* link.linkState()).linkRevoked).toBe(revoked && !partialDrop);
      const relink = Effect.gen(function* () {
        if (startup) {
          yield* link.reconcileDesiredLinkIfStillDesired("http://127.0.0.1:3772");
        } else {
          yield* link.applyRelayConfig({
            relayUrl: "https://relay.example.test",
            cloudUserId,
            environmentCredential: "fresh-credential",
            cloudMintPublicKey,
            endpointRuntime: null,
          });
        }
      });
      const result = yield* relink.pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { T2CODE_RELAY_URL: "https://relay.example.test" } }),
          ),
        ),
        Effect.flip,
        Effect.option,
      );
      if (revoked && !startup) {
        expect(result).toEqual(Option.none());
        expect(yield* link.linkState()).toMatchObject({
          linked: true,
          linkRevoked: false,
          cloudUserId,
        });
        expect(new TextDecoder().decode(values.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET))).toBe(
          "fresh-credential",
        );
        expect(values.has(CLOUD_CLI_DESIRED_LINK_SECRET)).toBe(cloudUserId === "user-123");
        expect(awarenessLinkForgets).toBe(1);
      } else {
        expect(Option.getOrThrow(result)).toBeInstanceOf(CloudLink.CloudLinkAccountMismatchError);
        expect(yield* link.linkState()).toMatchObject({
          cloudUserId: "user-123",
          linkRevoked: revoked,
        });
        expect(values.has(CLOUD_CLI_DESIRED_LINK_SECRET)).toBe(true);
        expect(awarenessLinkForgets).toBe(0);
      }
    }).pipe(run);
  });

  it.effect("a relink that fails partway leaves the machine unlinked, not half replaced", () => {
    let storageFails = true;
    const { values, run } = makeReleaseHarness(
      [
        [RELAY_URL_SECRET, "https://relay.example.test"],
        [CLOUD_LINKED_USER_ID, "user-123"],
        [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "old-credential"],
      ],
      {
        wrapStore: (store) => ({
          ...store,
          set: (name, value) =>
            storageFails && name === RELAY_ENVIRONMENT_CREDENTIAL_SECRET
              ? Effect.fail(
                  new ServerSecretStore.SecretStorePersistError({
                    resource: name,
                    cause: "disk full",
                  }),
                )
              : store.set(name, value),
        }),
      },
    );
    const config = {
      relayUrl: "https://other-relay.example.test",
      cloudUserId: "user-123",
      environmentCredential: "fresh-credential",
      cloudMintPublicKey:
        "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAqZ2u2LjMoAyG2QTHXmITJ9w6RzZtVUAv394XCcPV0zE=\n-----END PUBLIC KEY-----",
      endpointRuntime: null,
    };
    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      yield* Effect.flip(link.applyRelayConfig(config));
      expect(yield* link.linkState()).toMatchObject({ linked: false });
      // The old credential must not outlive the URL it belonged to.
      expect(values.has(RELAY_ENVIRONMENT_CREDENTIAL_SECRET)).toBe(false);

      storageFails = false;
      yield* link.applyRelayConfig(config);
      expect(yield* link.linkState()).toMatchObject({ linked: true, relayUrl: config.relayUrl });
    }).pipe(run);
  });

  it.effect(
    "starts a connector with a marker for the current origin without contacting relay",
    () => {
      const { applyConfigCalls, requests, run } = makeReleaseHarness([
        tunnelSecret,
        confirmedOriginSecret,
      ]);

      return Effect.gen(function* () {
        const link = yield* CloudLink.CloudLink;
        expect(yield* link.startManagedTunnelIfOriginConfirmed("http://127.0.0.1:3773")).toBe(true);
        expect(applyConfigCalls).toEqual([tunnelConfig]);
        expect(requests).toEqual([]);
      }).pipe(run);
    },
  );
  it.effect("has no mode that starts the stored connector without a confirmed origin", () => {
    const { store } = makeMemorySecretStore([
      [
        CLOUD_ENDPOINT_RUNTIME_CONFIG,
        '{"providerKind":"cloudflare_tunnel","connectorToken":"existing-token","tunnelId":"existing-tunnel"}',
      ],
    ]);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(
        yield* link.startManagedTunnelIfOriginConfirmed(
          "http://127.0.0.1:3772",
          // @ts-expect-error the unconfirmed mode is gone; the relay's ingress could target anything
          { requireConfirmedOrigin: false },
        ),
      ).toBe(false);
      expect(applyConfigCalls).toEqual([]);
      expect(requests).toEqual([]);
    }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
  });


  it.effect.each([
    { name: "missing", marker: [], origin: "http://127.0.0.1:3773" },
    { name: "stale", marker: [confirmedOriginSecret], origin: "http://127.0.0.1:4884" },
    { name: "moved-host", marker: [confirmedOriginSecret], origin: "http://[::1]:3773" },
  ])("does not start a connector with a $name origin marker", ({ marker, origin }) => {
    const { applyConfigCalls, requests, run } = makeReleaseHarness([tunnelSecret, ...marker]);

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(yield* link.startManagedTunnelIfOriginConfirmed(origin)).toBe(false);
      expect(applyConfigCalls).toEqual([]);
      expect(requests).toEqual([]);
    }).pipe(run);
  });

  // regression: an unconfirmed fallback published whatever held the confirmed origin's old port
  it.effect("has no mode that starts the stored connector without a confirmed origin", () => {
    const { applyConfigCalls, requests, run } = makeReleaseHarness([tunnelSecret]);

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(
        yield* link.startManagedTunnelIfOriginConfirmed(
          "http://127.0.0.1:3773",
          // @ts-expect-error the unconfirmed mode is gone; the relay's ingress could target anything
          { requireConfirmedOrigin: false },
        ),
      ).toBe(false);
      expect(applyConfigCalls).toEqual([]);
      expect(requests).toEqual([]);
    }).pipe(run);
  });

  it.effect("requests startup recovery for a legacy config without a recorded tunnel ID", () => {
    const { applyConfigCalls, requests, run } = makeReleaseHarness([
      [
        CLOUD_ENDPOINT_RUNTIME_CONFIG,
        '{"providerKind":"cloudflare_tunnel","connectorToken":"token"}',
      ],
      ...linkSecrets,
    ]);

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const registration = yield* link.registerManagedTunnelRecovery("http://127.0.0.1:3772");
      expect(registration).toEqual({
        status: "recovery_required",
        config: { providerKind: "cloudflare_tunnel", connectorToken: "token" },
      });
      expect(
        managedTunnelStartupAction({
          wantsCliLink: false,
          registration,
        }),
      ).toEqual({
        action: "request_recovery",
        config: { providerKind: "cloudflare_tunnel", connectorToken: "token" },
      });
      expect(requests).toEqual([]);
      expect(applyConfigCalls).toEqual([]);
    }).pipe(run);
  });

  it.effect("recovers a web-linked tunnel and clears its revoked mark", () => {
    const oldConfig =
      '{"providerKind":"cloudflare_tunnel","connectorToken":"old-token","tunnelId":"old-tunnel"}';
    const nextConfig = {
      providerKind: "cloudflare_tunnel",
      connectorToken: "new-token",
      tunnelId: "new-tunnel",
    } as const;
    const { values, applyConfigCalls, requests, run } = makeReleaseHarness(
      [[CLOUD_ENDPOINT_RUNTIME_CONFIG, oldConfig], ...linkSecrets, [CLOUD_LINK_REVOKED, "true"]],
      {
        respond: () =>
          Response.json({
            endpoint: {
              httpBaseUrl: "https://environment.example.test/",
              wsBaseUrl: "wss://environment.example.test/ws",
              providerKind: "cloudflare_tunnel",
            },
            endpointRuntime: nextConfig,
          }),
      },
    );

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(yield* link.recoverManagedTunnel("http://127.0.0.1:3772")).toBe(true);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.method).toBe("POST");
      expect(requests[0]?.url).toBe("https://relay.example.test/v1/environments/env_123/tunnel");
      expect(requests[0]?.headers.authorization).toBe("Bearer environment-credential");
      expect(applyConfigCalls).toEqual([nextConfig]);
      expect(
        Option.getOrNull(
          decodeRuntimeConfig(new TextDecoder().decode(values.get(CLOUD_ENDPOINT_RUNTIME_CONFIG))),
        ),
      ).toEqual(nextConfig);
      expect(values.has(CLOUD_LINK_REVOKED)).toBe(false);
    }).pipe(run);
  });

  it.effect("marks the link revoked when the relay rejects a running host's recovery", () => {
    const { store, values } = makeMemorySecretStore([
      [
        CLOUD_ENDPOINT_RUNTIME_CONFIG,
        '{"providerKind":"cloudflare_tunnel","connectorToken":"old-token","tunnelId":"old-tunnel"}',
      ],
      [RELAY_URL_SECRET, "https://relay.example.test"],
      [CLOUD_LINKED_USER_ID, "user-123"],
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "environment-credential"],
    ]);
    const applyConfigCalls: Array<unknown> = [];

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const error = yield* Effect.flip(link.recoverManagedTunnel("http://127.0.0.1:3772"));
      expect(error).toMatchObject({ _tag: "RelayRequestError", rejection: "unauthorized" });
      expect((yield* link.linkState()).linkRevoked).toBe(true);
      expect(applyConfigCalls).toEqual([]);
      expect(values.has(RELAY_ENVIRONMENT_CREDENTIAL_SECRET)).toBe(true);
    }).pipe(
      provideReleaseHarness({
        store,
        applyConfigCalls,
        requests: [],
        respond: () =>
          Response.json(
            {
              _tag: "RelayAuthInvalidError",
              code: "auth_invalid",
              reason: "not_authorized",
              traceId: "trace-recovery-revoked",
            },
            { status: 401 },
          ),
      }),
    );
  });

  it.effect("allows managed tunnel provisioning to take longer than ten seconds", () =>
    Effect.gen(function* () {
      const oldConfig =
        '{"providerKind":"cloudflare_tunnel","connectorToken":"old-token","tunnelId":"old-tunnel"}';
      const nextConfig = {
        providerKind: "cloudflare_tunnel" as const,
        connectorToken: "new-token",
        tunnelId: "new-tunnel",
      };
      const { store } = makeMemorySecretStore([
        [CLOUD_ENDPOINT_RUNTIME_CONFIG, oldConfig],
        [RELAY_URL_SECRET, "https://relay.example.test"],
        [CLOUD_LINKED_USER_ID, "user-123"],
        [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "environment-credential"],
      ]);
      const applyConfigCalls: Array<unknown> = [];
      const requests: Array<HttpClientRequest.HttpClientRequest> = [];
      const requestStarted = yield* Deferred.make<void>();
      const response = yield* Deferred.make<Response>();
      const recovery = yield* CloudLink.CloudLink.use((link) =>
        link.recoverManagedTunnel("http://127.0.0.1:3772"),
      ).pipe(
        provideReleaseHarness({
          store,
          applyConfigCalls,
          requests,
          onRequest: () => Deferred.succeed(requestStarted, undefined),
          respondEffect: Deferred.await(response),
        }),
        Effect.forkChild({ startImmediately: true }),
      );

      yield* Deferred.await(requestStarted);
      expect(requests).toHaveLength(1);
      yield* TestClock.adjust("11 seconds");
      yield* Effect.yieldNow;
      yield* Deferred.succeed(
        response,
        Response.json({
          endpoint: {
            httpBaseUrl: "https://environment.example.test/",
            wsBaseUrl: "wss://environment.example.test/ws",
            providerKind: "cloudflare_tunnel",
          },
          endpointRuntime: nextConfig,
        }),
      );

      expect(yield* Fiber.join(recovery)).toBe(true);
      expect(requests).toHaveLength(1);
      expect(applyConfigCalls).toEqual([nextConfig]);
    }),
  );

  it.effect("does not recover an environment without a managed tunnel credential", () => {
    const { store } = makeMemorySecretStore([
      [CLOUD_ENDPOINT_RUNTIME_CONFIG, "old-config"],
      [RELAY_URL_SECRET, "https://relay.example.test"],
    ]);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(yield* link.recoverManagedTunnel("http://127.0.0.1:3772")).toBe(false);
      expect(applyConfigCalls).toEqual([]);
      expect(requests).toEqual([]);
    }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
  });

  it.effect("ignores recovery requests for a tunnel that has already been replaced", () => {
    const { applyConfigCalls, requests, run } = makeReleaseHarness([
      [
        CLOUD_ENDPOINT_RUNTIME_CONFIG,
        '{"providerKind":"cloudflare_tunnel","connectorToken":"current-token","tunnelId":"current-tunnel"}',
      ],
      ...linkSecrets,
    ]);

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(
        yield* link.recoverManagedTunnel("http://127.0.0.1:3772", {
          providerKind: "cloudflare_tunnel",
          connectorToken: "old-token",
          tunnelId: "old-tunnel",
        }),
      ).toBe(false);
      expect(requests).toEqual([]);
      expect(applyConfigCalls).toEqual([]);
    }).pipe(run);
  });

  it.effect("reports a recovery relay request only once it contacts the relay", () => {
    const first = {
      providerKind: "cloudflare_tunnel",
      connectorToken: "first-token",
      tunnelId: "first-tunnel",
    } as const;
    const relinked = {
      providerKind: "cloudflare_tunnel",
      connectorToken: "relinked-token",
      tunnelId: "relinked-tunnel",
    } as const;
    const { values, applyConfigCalls, requests, run } = makeReleaseHarness(
      [[CLOUD_ENDPOINT_RUNTIME_CONFIG, JSON.stringify(first)], ...linkSecrets],
      {
        onRequest: () =>
          Effect.sync(() => {
            values.set(
              CLOUD_ENDPOINT_RUNTIME_CONFIG,
              new TextEncoder().encode(JSON.stringify(relinked)),
            );
          }),
        respond: () =>
          Response.json({
            endpoint: {
              httpBaseUrl: "https://environment.example.test/",
              wsBaseUrl: "wss://environment.example.test/ws",
              providerKind: "cloudflare_tunnel",
            },
            endpointRuntime: {
              providerKind: "cloudflare_tunnel",
              connectorToken: "recovered-token",
              tunnelId: "recovered-tunnel",
            },
          }),
      },
    );

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      let relayRequests = 0;
      const onRelayRequest = Effect.sync(() => {
        relayRequests += 1;
      });
      const recover = (config: typeof first | typeof relinked) =>
        link.recoverManagedTunnel("http://127.0.0.1:3773", config, { onRelayRequest });

      expect(yield* recover(relinked)).toBe(false);
      expect(relayRequests).toBe(0);
      expect(requests).toHaveLength(0);

      expect(yield* recover(first)).toBe(false);
      expect(relayRequests).toBe(1);
      expect(requests).toHaveLength(1);
      expect(applyConfigCalls).toEqual([]);
    }).pipe(run);
  });

  it.effect.each([
    {
      status: 401,
      body: {
        _tag: "RelayAuthInvalidError",
        code: "auth_invalid",
        reason: "invalid_bearer",
        traceId: "trace-revoked",
      },
      rejection: "unauthorized",
    },
    { status: 403, body: {}, rejection: "forbidden" },
    { status: 409, body: {}, rejection: "rejected" },
  ])("preserves a permanent $status relay recovery failure", ({ status, body, rejection }) => {
    const { applyConfigCalls, requests, run } = makeReleaseHarness(
      [[CLOUD_ENDPOINT_RUNTIME_CONFIG, "old-config"], ...linkSecrets],
      {
        respond: () => Response.json(body, { status }),
      },
    );

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const error = yield* Effect.flip(link.recoverManagedTunnel("http://127.0.0.1:3772"));

      expect(error).toMatchObject({ _tag: "RelayRequestError", rejection });
      expect(CloudLink.shouldRetryCloudLink(error)).toBe(false);
      expect(requests).toHaveLength(1);
      expect(applyConfigCalls).toEqual([]);
    }).pipe(run);
  });

  it.effect("retries a relay link proof rejected as expired", () => {
    const { run } = makeReleaseHarness(
      [[CLOUD_ENDPOINT_RUNTIME_CONFIG, "old-config"], ...linkSecrets],
      {
        respond: () =>
          Response.json(
            {
              _tag: "RelayEnvironmentLinkProofExpiredError",
              code: "environment_link_proof_expired",
              traceId: "trace-expired",
            },
            { status: 401 },
          ),
      },
    );

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const error = yield* Effect.flip(link.recoverManagedTunnel("http://127.0.0.1:3773"));

      expect(error).toMatchObject({ _tag: "RelayRequestError", rejection: "unavailable" });
      expect(error.message).toContain("Trace ID: trace-expired");
      expect(CloudLink.shouldRetryCloudLink(error)).toBe(true);
    }).pipe(run);
  });

  it.effect("keeps a tunnel configuration replaced during recovery", () => {
    const { store, values } = makeMemorySecretStore([
      [CLOUD_ENDPOINT_RUNTIME_CONFIG, "old-config"],
      [RELAY_URL_SECRET, "https://relay.example.test"],
      [CLOUD_LINKED_USER_ID, "user-123"],
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "environment-credential"],
    ]);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    const freshConfig = new TextEncoder().encode("fresh-config");

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(yield* link.recoverManagedTunnel("http://127.0.0.1:3772")).toBe(false);
      expect(values.get(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(freshConfig);
      expect(applyConfigCalls).toEqual([]);
    }).pipe(
      provideReleaseHarness({
        store,
        applyConfigCalls,
        requests,
        respond: () => {
          values.set(CLOUD_ENDPOINT_RUNTIME_CONFIG, freshConfig);
          return Response.json({
            endpoint: {
              httpBaseUrl: "https://environment.example.test/",
              wsBaseUrl: "wss://environment.example.test/ws",
              providerKind: "cloudflare_tunnel",
            },
            endpointRuntime: {
              providerKind: "cloudflare_tunnel",
              connectorToken: "replacement-token",
            },
          });
        },
      }),
    );
  });

  it.effect("does not report a managed tunnel after a relay config write fails part-way", () => {
    const { store, values } = makeMemorySecretStore([
      [CLOUD_ENDPOINT_RUNTIME_CONFIG, "managed-config"],
      [CLOUD_ENDPOINT_CONFIRMED_ORIGIN, "confirmed-origin"],
      [RELAY_URL_SECRET, "https://relay.example.test"],
      [CLOUD_LINKED_USER_ID, "user-123"],
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "old-credential"],
    ]);
    const failingStore: ServerSecretStore.ServerSecretStore["Service"] = {
      ...store,
      set: (name, value) =>
        name === RELAY_ISSUER_SECRET
          ? Effect.fail(
              new ServerSecretStore.SecretStorePersistError({
                resource: name,
                cause: PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "rename",
                  pathOrDescriptor: `${name}.bin`,
                }),
              }),
            )
          : store.set(name, value),
    };
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    const cloudMintPublicKey =
      "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAMY09Vo5CzEA6aEkhB/0h27t4Qs71SHS1fTSI4K0KvZQ=\n-----END PUBLIC KEY-----\n";

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const error = yield* Effect.flip(
        link.applyRelayConfig({
          relayUrl: "https://relay.example.test",
          cloudUserId: "user-123",
          environmentCredential: "new-credential",
          cloudMintPublicKey,
          endpointRuntime: null,
        }),
      );

      expect(error._tag).toBe("CloudLinkInternalError");
      expect(yield* link.linkState()).toMatchObject({
        linked: true,
        cloudUserId: "user-123",
        managedTunnelActive: false,
      });
      expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(false);
    }).pipe(provideReleaseHarness({ store: failingStore, applyConfigCalls, requests }));
  });

  it.effect("does not report a not-linked check once the managed tunnel config is stored", () => {
    const { store } = makeMemorySecretStore(managedLinkSecrets);
    const notLinked = ConnectReachability.classifyReachability(
      {
        managedTunnelConfigured: false,
        connector: null,
        endpoint: null,
        edgeReachable: null,
        exitNode: null,
      },
      "2026-10-29T00:00:00.000Z",
    );

    return Effect.gen(function* () {
      const state = yield* (yield* CloudLink.CloudLink).linkState();

      expect(state.managedTunnelActive).toBe(true);
      expect(state.reachability?.status === "unreachable" && state.reachability.cause).not.toBe(
        "not_linked",
      );
      // The address shows before any check passes.
      expect(state.tunnelHostname).toBe("prod-abc.t2coderelay.com");
    }).pipe(
      provideReleaseHarness({
        store,
        applyConfigCalls: [],
        requests: [],
        latestReachability: Effect.succeedSome(notLinked),
        connector: {
          pid: 123,
          readyConnections: 0,
          hostname: "prod-abc.t2coderelay.com",
          origin: null,
          protocol: null,
        },
      }),
    );
  });

  it.effect("reports a check that ran after the managed tunnel config was stored", () => {
    const { store } = makeMemorySecretStore(managedLinkSecrets);
    const reachable = {
      status: "reachable" as const,
      checkedAt: "2026-10-29T00:00:00.000Z",
      readyConnections: 4,
      protocol: "quic",
    };

    return Effect.gen(function* () {
      const state = yield* (yield* CloudLink.CloudLink).linkState();

      expect(state.reachability).toEqual(reachable);
    }).pipe(
      provideReleaseHarness({
        store,
        applyConfigCalls: [],
        requests: [],
        latestReachability: Effect.succeedSome(reachable),
      }),
    );
  });
});
