import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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
import {
  RELAY_LINK_PROOF_TYP,
  RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
  signRelayJwt,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";
import * as NetAddress from "effect/net/NetAddress";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as EnvironmentKeys from "./environmentKeys.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfigModule from "../config.ts";
import { writeServiceState } from "../serviceLauncher.ts";
import {
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_STATE_FILE,
  type ServiceUpdateRecord,
} from "./serviceProtocol.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import { CLOUD_CLI_DESIRED_LINK_SECRET, CLOUD_CLI_LINK_REQUESTED_SECRET } from "./CliState.ts";
import * as CliTokenManager from "./CliTokenManager.ts";
import {
  RelayEnvironmentLinkProofPayload,
  RelayManagedEndpointRecoveryProofPayload,
  RelayManagedEndpointRecoveryRegistrationRequest,
  RelayManagedEndpointRecoveryRequest,
} from "@t3tools/contracts/relay";
import {
  CLOUD_ACCESS_WITHOUT_TUNNEL,
  CLOUD_DIRECT_ACCESS,
  CLOUD_ENDPOINT_CONFIRMED_ORIGIN,
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINK_REVOKED,
  CLOUD_LINKED_USER_ID,
  decodeRuntimeConfig,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "./config.ts";
import * as CloudLink from "./CloudLink.ts";
import * as ConnectReachability from "./ConnectReachability.ts";
import { consumeCloudReplayGuards } from "./CloudLink.ts";
import { managedTunnelStartupAction } from "./managedTunnelStartup.ts";
import * as ManagedEndpointRuntime from "./ManagedEndpointRuntime.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";

const idleHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});

const decodeManagedTunnelRecoveryRegistration = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayManagedEndpointRecoveryRegistrationRequest),
);
const decodeManagedTunnelRecovery = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayManagedEndpointRecoveryRequest),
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
            ServerConfigModule.layerTest("/", { prefix: "t3-cloud-replay-guard-test-" }),
          ),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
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
      readonly missingConnector?: () => ManagedEndpointRuntime.FailedRuntimeStatus | null;
      readonly connects?: Effect.Effect<boolean>;
      readonly settings?: Parameters<typeof ServerSettings.ServerSettingsService.layerTest>[0];
      readonly wrapStore?: (
        store: ServerSecretStore.ServerSecretStore["Service"],
      ) => ServerSecretStore.ServerSecretStore["Service"];
    } = {},
  ) {
    const memory = makeMemorySecretStore(secrets);
    const { values } = memory;
    const store = options.wrapStore?.(memory.store) ?? memory.store;
    const applyConfigCalls: Array<unknown> = [];
    const accessWanted: Array<boolean> = [];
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
          accessWanted: Stream.empty,
          setAccessWanted: (wanted) => Effect.sync(() => void accessWanted.push(wanted)),
          inspectConnector: Effect.succeed(null),
          prepareConnector: Effect.suspend(() =>
            Effect.succeed(options.missingConnector?.() ?? null),
          ),
          awaitConnected: () => options.connects ?? Effect.succeed(true),
          readinessChanged: Stream.empty,
          withLinkStateLock: (effect) => effect,
        }),
      );
      const layerPlatform = Layer.mergeAll(
        ServerConfigModule.layerTest("/", { prefix: "t3-http-release-test-" }).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { T3CODE_RELAY_URL: "https://relay.example.test" } }),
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
            getDescriptor: Effect.succeed({
              environmentId: EnvironmentId.make("env_123"),
              label: "Test environment",
              platform: { os: "linux", arch: "x64" },
              serverVersion: "0.0.0-test",
              capabilities: { repositoryIdentity: true },
            }),
          }),
        ),
      );
      const layerCloudLink = CloudLink.layerWithAwarenessCatchUp(
        undefined,
        options.forgetAwarenessLink,
      ).pipe(
        Layer.provide(EnvironmentKeys.layer),
        Layer.provide(layerManagedPolicy),
        Layer.provide(ServerSettings.ServerSettingsService.layerTest(options.settings)),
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
    return { store, values, applyConfigCalls, requests, run, accessWanted };
  }

  it.effect.each([{ direction: "ahead", skewSeconds: 600 }])(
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
            typ: "t3-link-challenge+jwt",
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
              httpBaseUrl: "http://127.0.0.1:3773",
              wsBaseUrl: "ws://127.0.0.1:3773",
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

      expect(yield* link.reconcileDesiredLinkIfStillDesired("http://127.0.0.1:3773")).toBeNull();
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

  it.effect("registers an existing tunnel and starts the confirmed connector", () => {
    const { values, applyConfigCalls, requests, run } = makeReleaseHarness(
      [tunnelSecret, ...linkSecrets, [CLOUD_CLI_LINK_REQUESTED_SECRET, "true"]],
      { respond: () => Response.json({ status: "ready" }) },
    );

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(yield* link.registerManagedTunnelRecovery("http://127.0.0.1:3773")).toMatchObject({
        status: "ready",
      });
      // Or that old link command would link the machine again after a later removal.
      expect(values.has(CLOUD_CLI_LINK_REQUESTED_SECRET)).toBe(false);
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
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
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
      expect(yield* link.registerManagedTunnelRecovery("http://127.0.0.1:3773")).toEqual({
        status: "revoked",
      });
      expect((yield* link.linkState()).linkRevoked).toBe(true);

      expect(requests).toHaveLength(1);
      expect(applyConfigCalls).toEqual([]);
      expect(values.has(RELAY_ENVIRONMENT_CREDENTIAL_SECRET)).toBe(true);
      expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(true);

      // Startup links again on "not_linked", which only a link command may cause.
      values.set(CLOUD_CLI_LINK_REQUESTED_SECRET, new TextEncoder().encode("true"));
      expect(yield* link.registerManagedTunnelRecovery("http://127.0.0.1:3773")).toEqual({
        status: "not_linked",
      });
    }).pipe(run);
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
    {
      name: "replaces a revoked link when a link command asked for another account",
      revoked: true,
      startup: true,
      requested: true,
      cloudUserId: "user-456",
    },
  ])("$name", ({ revoked, startup, requested, cloudUserId, partialDrop }) => {
    let awarenessLinkForgets = 0;
    const { values, run } = makeReleaseHarness(
      [
        [RELAY_URL_SECRET, "https://relay.example.test"],
        ...(partialDrop ? [] : [[CLOUD_LINKED_USER_ID, "user-123"] as const]),
        [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "old-credential"],
        ...(revoked ? [[CLOUD_LINK_REVOKED, "true"] as const] : []),
        [CLOUD_CLI_DESIRED_LINK_SECRET, startup ? "publish_only" : "managed"],
        ...(requested ? [[CLOUD_CLI_LINK_REQUESTED_SECRET, "true"] as const] : []),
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
          yield* link.reconcileDesiredLinkIfStillDesired("http://127.0.0.1:3773");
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
            ConfigProvider.fromEnv({ env: { T3CODE_RELAY_URL: "https://relay.example.test" } }),
          ),
        ),
        Effect.flip,
        Effect.option,
      );
      if (revoked && (!startup || requested)) {
        expect(result).toEqual(Option.none());
        expect(yield* link.linkState()).toMatchObject({
          linked: true,
          linkRevoked: false,
          cloudUserId,
        });
        expect(new TextDecoder().decode(values.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET))).toBe(
          "fresh-credential",
        );
        expect(values.has(CLOUD_CLI_DESIRED_LINK_SECRET)).toBe(
          requested === true || cloudUserId === "user-123",
        );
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
        [CLOUD_CLI_LINK_REQUESTED_SECRET, "true"],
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
      // Nor the link command outlive the install, or a restart could undo a later removal.
      expect(values.has(CLOUD_CLI_LINK_REQUESTED_SECRET)).toBe(false);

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
      const registration = yield* link.registerManagedTunnelRecovery("http://127.0.0.1:3773");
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
      expect(
        yield* link.recoverManagedTunnel("http://127.0.0.1:3773", undefined, { dnsMissing: true }),
      ).toBe(true);
      expect(requests).toHaveLength(1);
      const body = requests[0]!.body;
      if (body._tag !== "Uint8Array") return expect.fail("expected a JSON body");
      const { proof } = yield* decodeManagedTunnelRecovery(new TextDecoder().decode(body.body));
      const { publicKey } = yield* EnvironmentKeys.getOrCreateEnvironmentKeyPairFromSecretStore(
        yield* ServerSecretStore.ServerSecretStore,
      );
      // Only this signed claim makes the relay replace its stored DNS record.
      expect(
        yield* verifyRelayJwt(RelayManagedEndpointRecoveryProofPayload, {
          publicKey,
          token: proof,
          typ: RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
          issuer: "t3-env:env_123",
          audience: "https://relay.example.test",
        }),
      ).toMatchObject({ action: "recover", dnsMissing: true });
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

  const sentJson = (body: HttpClientRequest.HttpClientRequest["body"]) =>
    body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(body.body)) : null;
  const manualEndpoint = {
    httpBaseUrl: "https://environment.example.test/",
    wsBaseUrl: "wss://environment.example.test/ws",
    providerKind: "manual",
  };

  it.effect("keeps the link when its tunnel was turned off elsewhere", () => {
    const { values, applyConfigCalls, run } = makeReleaseHarness(
      [...linkSecrets, [CLOUD_CLI_DESIRED_LINK_SECRET, "managed"], tunnelSecret],
      { respond: () => Response.json({ endpoint: manualEndpoint, endpointRuntime: null }) },
    );

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(yield* link.recoverManagedTunnel("http://127.0.0.1:3773")).toBe(false);
      expect(applyConfigCalls).toEqual([null]);
      expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(false);
      expect(yield* link.linkState()).toMatchObject({
        linked: true,
        linkRevoked: false,
        directAccess: true,
        managedTunnelActive: false,
      });
      expect(yield* link.resumeDirectAccess()).toBe(true);
      // The next start must not ask for the tunnel back.
      expect(new TextDecoder().decode(values.get(CLOUD_CLI_DESIRED_LINK_SECRET))).toBe("direct");
    }).pipe(run);
  });

  it.effect("turns a tunnel on only when the account has one left", () => {
    const endpointRuntime = {
      providerKind: "cloudflare_tunnel",
      connectorToken: "token",
      tunnelId: "tunnel",
    };
    let respond = () =>
      Response.json(
        {
          _tag: "RelayEnvironmentLinkLimitExceededError",
          code: "environment_link_limit_exceeded",
          maxTunnels: 3,
          traceId: "trace",
        },
        { status: 403 },
      );
    const { values, applyConfigCalls, run } = makeReleaseHarness(
      [...linkSecrets, [CLOUD_DIRECT_ACCESS, "true"]],
      { respond: () => respond() },
    );

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(yield* link.setTunnel({ enabled: true })).toMatchObject({
        tunnelLimitReached: 3,
        linkState: { linked: true, directAccess: true, managedTunnelActive: false },
      });
      expect(applyConfigCalls).toEqual([]);

      respond = () =>
        Response.json({
          endpoint: { ...manualEndpoint, providerKind: "cloudflare_tunnel" },
          endpointRuntime,
        });
      expect(yield* link.setTunnel({ enabled: true })).toMatchObject({
        linkState: { managedTunnelActive: true },
      });
      expect(applyConfigCalls).toEqual([endpointRuntime]);
      expect(values.has(CLOUD_ENDPOINT_CONFIRMED_ORIGIN)).toBe(true);
    }).pipe(run);
  });

  it.effect.each([
    { shared: true, routes: [{ kind: "lan", httpBaseUrl: "http://192.168.1.4:3773/" }] },
    { shared: false, routes: [] },
  ])(
    "publishes addresses once and stops at a removed link (shared: $shared)",
    ({ shared, routes }) => {
      const address = { kind: "lan", httpBaseUrl: "http://192.168.1.4:3773/" };
      let respond = () => Response.json({ ok: true });
      const { values, requests, accessWanted, run } = makeReleaseHarness(
        [...linkSecrets, [CLOUD_DIRECT_ACCESS, CLOUD_ACCESS_WITHOUT_TUNNEL]],
        { respond: () => respond(), settings: { shareConnectAddresses: shared } },
      );
      const sent = () => requests.map(({ body }) => sentJson(body));

      return Effect.gen(function* () {
        const link = yield* CloudLink.CloudLink;
        // The relay can know the link is gone before it refuses this machine's credential.
        respond = () => Response.json({ ok: false });
        yield* link.publishRoutes([address]);
        yield* TestClock.adjust("2 minutes");
        respond = () => Response.json({ ok: true });
        yield* link.publishRoutes([address]);
        yield* link.publishRoutes([address]);
        expect(sent()).toEqual([{ routes }, { routes }]);

        respond = () =>
          Response.json(
            {
              _tag: "RelayAuthInvalidError",
              code: "auth_invalid",
              reason: "not_authorized",
              traceId: "trace",
            },
            { status: 401 },
          );
        yield* TestClock.adjust("7 hours");
        yield* link.publishRoutes([address]);
        yield* TestClock.adjust("7 hours");
        yield* link.publishRoutes([address]);
        expect(requests).toHaveLength(3);
        expect(values.has(CLOUD_LINK_REVOKED)).toBe(true);
        // Removed from the account, so its devices no longer get in directly either.
        expect(accessWanted).toEqual([false]);
        expect(yield* link.resumeDirectAccess()).toBe(false);
      }).pipe(run);
    },
  );

  it.effect.each([
    { name: "while it has a tunnel", secrets: [tunnelSecret] },
    { name: "from a restart until it has its tunnel back", secrets: [] },
  ])("keeps its addresses to itself $name", ({ secrets }) => {
    const { requests, run } = makeReleaseHarness([
      ...linkSecrets,
      ...secrets,
      [CLOUD_DIRECT_ACCESS, "true"],
    ]);
    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      yield* link.publishRoutes([{ kind: "lan", httpBaseUrl: "http://192.168.1.4:3773/" }]);
      expect(requests.map(({ body }) => sentJson(body))).toEqual([{ routes: [] }]);
    }).pipe(run);
  });

  it.effect.each([
    { name: "installs nothing", missing: true, connects: true, mode: "direct", sent: [] },
    {
      name: "never connects",
      missing: false,
      connects: false,
      mode: "managed",
      sent: [true, false],
    },
    {
      name: "loses the relay's answer",
      missing: false,
      connects: true,
      answerLost: true,
      mode: "managed",
      sent: [true, false],
      error: "RelayRequestError",
    },
    {
      name: "never connects and the relay fails too",
      missing: false,
      connects: false,
      relayFails: true,
      mode: "managed",
      sent: [true, false],
    },
  ])("changes nothing when a swap $name", (test) => {
    const { missing, connects, relayFails, answerLost, mode, sent } = test;
    const { values, requests, run } = makeReleaseHarness(
      [...linkSecrets, [CLOUD_DIRECT_ACCESS, "true"], [CLOUD_CLI_DESIRED_LINK_SECRET, mode]],
      {
        connects: Effect.succeed(connects),
        missingConnector: () =>
          missing
            ? {
                status: "failed",
                providerKind: "cloudflare_tunnel",
                failure: "not-installed",
                reason: "offline",
              }
            : null,
        respond: () =>
          requests.length === 1 && !answerLost
            ? Response.json({
                endpoint: { ...manualEndpoint, providerKind: "cloudflare_tunnel" },
                endpointRuntime: tunnelConfig,
              })
            : relayFails || requests.length === 1
              ? new Response("Bad gateway", { status: 502 })
              : Response.json({ endpoint: manualEndpoint, endpointRuntime: null }),
      },
    );
    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const error = yield* Effect.flip(link.setTunnel({ enabled: true, handover: "handover" }));
      expect(error._tag).toBe(test.error ?? "CloudLinkEndpointUnavailableError");
      expect(requests.map(({ body }) => sentJson(body)?.enabled)).toEqual(sent);
      expect(yield* link.linkState()).toMatchObject({
        directAccess: true,
        managedTunnelActive: false,
      });
      expect(new TextDecoder().decode(values.get(CLOUD_CLI_DESIRED_LINK_SECRET))).toBe(mode);
    }).pipe(run);
  });

  it.effect("finishes a tunnel swap after the phone that asked goes away", () => {
    const connecting = Deferred.makeUnsafe<void>();
    const connected = Deferred.makeUnsafe<boolean>();
    const wanted = Deferred.makeUnsafe<string>();
    const handedOver = Deferred.makeUnsafe<void>();
    const { values, requests, run } = makeReleaseHarness(
      [
        ...linkSecrets,
        [CLOUD_DIRECT_ACCESS, CLOUD_ACCESS_WITHOUT_TUNNEL],
        [CLOUD_CLI_DESIRED_LINK_SECRET, "direct"],
      ],
      {
        connects: Deferred.succeed(connecting, undefined).pipe(
          Effect.andThen(Deferred.await(connected)),
        ),
        respond: () => {
          if (requests.at(-1)?.url.endsWith("/tunnel/handover")) {
            expect(sentJson(requests.at(-1)!.body)).toEqual({ handover: "handover" });
            Deferred.doneUnsafe(handedOver, Effect.void);
            return Response.json({ ok: true });
          }
          return Response.json({
            endpoint: { ...manualEndpoint, providerKind: "cloudflare_tunnel" },
            endpointRuntime: tunnelConfig,
          });
        },
      },
    );
    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const asked = yield* Effect.forkChild(
        link.setTunnel({ enabled: true, handover: "handover" }),
      );
      yield* Deferred.await(connecting);
      yield* Fiber.interrupt(asked);
      const save = values.set.bind(values);
      values.set = (name, value) => {
        if (name === CLOUD_CLI_DESIRED_LINK_SECRET) {
          Deferred.doneUnsafe(wanted, Effect.succeed(new TextDecoder().decode(value)));
        }
        return save(name, value);
      };
      yield* Deferred.succeed(connected, true);
      // Otherwise the next start turns the tunnel off again.
      expect(yield* Deferred.await(wanted)).toBe("managed");
      expect((yield* link.linkState()).managedTunnelActive).toBe(true);
      // The other machine's tunnel goes off without the phone.
      yield* Deferred.await(handedOver);
    }).pipe(run);
  });

  // Startup links again only on "not_linked".
  it.effect.each([
    { name: "stays removed", mode: "direct", marked: true, answer: null, status: "revoked" },
    {
      name: "stays removed when it was off then",
      mode: "managed",
      answer: null,
      status: "revoked",
    },
    {
      name: "is linked by a new link command",
      mode: "managed",
      requested: true,
      status: "not_linked",
    },
    {
      name: "stays removed after an update when its tunnel was turned off too",
      mode: "direct",
      access: null,
      answer: null,
      status: "revoked",
    },
    {
      name: "is linked by a new link command after a crash",
      mode: "managed",
      requested: true,
      crashed: true,
      answer: null,
      status: "not_linked",
    },
    {
      name: "is linked by a new link command without a tunnel after a crash",
      mode: "direct",
      requested: true,
      crashed: true,
      answer: null,
      status: "not_linked",
    },
    {
      name: "needs no old link command once it is linked",
      mode: "managed",
      requested: true,
      crashed: true,
      answer: "tunnel_off",
      status: "tunnel_off",
    },
    {
      name: "comes back after a mistaken mark",
      mode: "direct",
      marked: true,
      answer: "tunnel_off",
      status: "tunnel_off",
    },
    {
      name: "asks for its tunnel again",
      mode: "managed",
      answer: "recovery_required",
      status: "not_linked",
    },
    {
      name: "stays without a tunnel that another device turned off",
      mode: "managed",
      answer: "tunnel_off",
      status: "tunnel_off",
    },
    {
      name: "stays without one after an update to a version that can go without",
      mode: "managed",
      access: null,
      answer: "tunnel_off",
      status: "tunnel_off",
    },
    {
      name: "gets a tunnel that was turned on while it was stopped",
      mode: "managed",
      access: CLOUD_ACCESS_WITHOUT_TUNNEL,
      answer: "tunnel_off",
      status: "not_linked",
    },
  ])("a removed or restarted machine without a tunnel: $name", (test) => {
    const { access = test.mode === "direct" ? CLOUD_ACCESS_WITHOUT_TUNNEL : "true" } = test;
    const { values, requests, run } = makeReleaseHarness(
      [
        ...linkSecrets,
        ...(access === null ? [] : [[CLOUD_DIRECT_ACCESS, access] as const]),
        [CLOUD_CLI_DESIRED_LINK_SECRET, test.mode],
        ...(test.crashed ? [tunnelSecret] : []),
        ...(test.marked ? [[CLOUD_LINK_REVOKED, "true"] as const] : []),
        ...(test.requested ? [[CLOUD_CLI_LINK_REQUESTED_SECRET, "true"] as const] : []),
      ],
      {
        respond: () =>
          test.answer
            ? Response.json({ status: test.answer })
            : Response.json(
                {
                  _tag: "RelayAuthInvalidError",
                  code: "auth_invalid",
                  reason: "not_authorized",
                  traceId: "trace",
                },
                { status: 401 },
              ),
      },
    );
    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(yield* link.resumeDirectAccess()).toBe(test.marked !== true && access !== null);
      const registration = yield* link.registerManagedTunnelRecovery("http://127.0.0.1:3773");
      expect(registration.status).toBe(test.status);
      expect(requests).toHaveLength(test.answer === undefined ? 0 : 1);
      expect(values.has(CLOUD_CLI_LINK_REQUESTED_SECRET)).toBe(
        test.requested === true && test.status === "not_linked",
      );
      expect(yield* link.resumeDirectAccess()).toBe(test.answer !== null);
    }).pipe(run);
  });

  it.effect.each([
    { name: "a restart only renews the link", secrets: [], renewOnly: true },
    {
      name: "a link command makes a new one",
      secrets: [[CLOUD_CLI_LINK_REQUESTED_SECRET, "true"] as const],
      renewOnly: undefined,
    },
  ])("startup does not undo a removal: $name", ({ secrets, renewOnly }) => {
    const { requests, run } = makeReleaseHarness(
      [...linkSecrets, [CLOUD_CLI_DESIRED_LINK_SECRET, "publish_only"], ...secrets],
      {
        respond: () =>
          requests.length === 1
            ? Response.json({ challenge: "challenge-1", expiresAt: "2099-01-01T00:00:00.000Z" })
            : Response.json(
                {
                  _tag: "RelayEnvironmentLinkProofInvalidError",
                  code: "environment_link_proof_invalid",
                  reason: "link_removed",
                  traceId: "trace",
                },
                { status: 400 },
              ),
      },
    );
    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const error = yield* link
        .reconcileDesiredLinkIfStillDesired("http://127.0.0.1:3773")
        .pipe(Effect.flip);
      expect(sentJson(requests[1]!.body)?.renewOnly).toBe(renewOnly);
      expect(CloudLink.shouldRetryCloudLink(error)).toBe(false);
      expect((yield* link.linkState()).linkRevoked).toBe(true);
    }).pipe(run);
  });

  it.effect.each([
    { name: "stopped cleanly", secrets: [[CLOUD_DIRECT_ACCESS, "true"]] },
    {
      name: "crashed",
      secrets: [[CLOUD_DIRECT_ACCESS, "true"], tunnelSecret, confirmedOriginSecret],
    },
    { name: "stopped cleanly for an update", secrets: [] },
  ] as const)("turns a tunnel off that was turned off after the server $name", ({ secrets }) => {
    const { values, applyConfigCalls, requests, run } = makeReleaseHarness(
      [...linkSecrets, ...secrets, [CLOUD_CLI_DESIRED_LINK_SECRET, "direct"]],
      {
        respond: () =>
          Response.json(
            requests.length === 1
              ? { status: "recovery_required" }
              : { endpoint: manualEndpoint, endpointRuntime: null },
          ),
      },
    );
    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(yield* link.startManagedTunnelIfOriginConfirmed("http://127.0.0.1:3773")).toBe(false);
      expect(yield* link.registerManagedTunnelRecovery("http://127.0.0.1:3773")).toEqual({
        status: "tunnel_off",
      });
      expect(requests.map(({ body }) => sentJson(body)?.enabled)).toEqual([undefined, false]);
      expect(applyConfigCalls).toEqual([null]);
      expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(false);
      // Only then does it tell the account its addresses.
      expect(new TextDecoder().decode(values.get(CLOUD_DIRECT_ACCESS))).toBe(
        CLOUD_ACCESS_WITHOUT_TUNNEL,
      );
    }).pipe(run);
  });

  it.effect.each([
    { from: "direct", directAccess: false, to: "publish_only" },
    { from: "managed", directAccess: false, to: "publish_only" },
    { from: "publish_only", directAccess: true, to: "direct" },
  ])("keeps what Settings chose over a $from link command: $to", ({ from, directAccess, to }) => {
    const { values, run } = makeReleaseHarness([
      ...linkSecrets,
      [CLOUD_CLI_DESIRED_LINK_SECRET, from],
      [CLOUD_CLI_LINK_REQUESTED_SECRET, "true"],
    ]);
    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      yield* link.applyRelayConfig({
        relayUrl: "https://relay.example.test",
        cloudUserId: "user-123",
        environmentCredential: "fresh-credential",
        cloudMintPublicKey,
        endpointRuntime: null,
        directAccess,
      });
      expect(new TextDecoder().decode(values.get(CLOUD_CLI_DESIRED_LINK_SECRET))).toBe(to);
      expect(values.has(CLOUD_CLI_LINK_REQUESTED_SECRET)).toBe(false);
      expect(yield* link.resumeDirectAccess()).toBe(directAccess);
    }).pipe(run);
  });

  it.effect("does not let devices in for a link that only publishes activity", () => {
    const { run } = makeReleaseHarness([
      ...linkSecrets,
      [CLOUD_CLI_DESIRED_LINK_SECRET, "publish_only"],
      [CLOUD_ENDPOINT_RUNTIME_CONFIG, "{}"],
    ]);
    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(yield* link.resumeDirectAccess()).toBe(false);
    }).pipe(run);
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
        yield* link.recoverManagedTunnel("http://127.0.0.1:3773", {
          providerKind: "cloudflare_tunnel",
          connectorToken: "old-token",
          tunnelId: "old-tunnel",
        }),
      ).toBe(false);
      expect(requests).toEqual([]);
      expect(applyConfigCalls).toEqual([]);
    }).pipe(run);
  });

  it.effect.each([
    { name: "a recovered tunnel", tunnel: true },
    { name: "that the tunnel is off", tunnel: false },
  ])("keeps a tunnel that replaced the one the relay answers $name for", ({ tunnel }) => {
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
            endpointRuntime: tunnel
              ? {
                  providerKind: "cloudflare_tunnel",
                  connectorToken: "recovered-token",
                  tunnelId: "recovered-tunnel",
                }
              : null,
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
  ])("preserves a permanent $status relay recovery failure", ({ status, body, rejection }) => {
    const { applyConfigCalls, requests, run } = makeReleaseHarness(
      [[CLOUD_ENDPOINT_RUNTIME_CONFIG, "old-config"], ...linkSecrets],
      {
        respond: () => Response.json(body, { status }),
      },
    );

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const error = yield* Effect.flip(link.recoverManagedTunnel("http://127.0.0.1:3773"));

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
});
