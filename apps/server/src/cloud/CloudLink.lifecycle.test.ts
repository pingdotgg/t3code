import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse, HttpServer, type HttpClientRequest } from "effect/http";
import { RELAY_LINK_PROOF_TYP, signRelayJwt, verifyRelayJwt } from "@t3tools/shared/relayJwt";
import * as NetAddress from "effect/net/NetAddress";

import { EnvironmentId } from "@t3tools/contracts";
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
import * as AgentAwarenessRelay from "../relay/AgentAwarenessRelay.ts";
import {
  CLOUD_CLI_DESIRED_LINK_SECRET,
  CLOUD_CLI_LINK_REQUEST_SECRET,
  dropRevokedCloudLink,
  readCliDesiredLinkMode,
  readCliLinkRequest,
  setCliDesiredCloudLink,
  spendCliLinkRequest,
} from "./CliState.ts";
import * as CliTokenManager from "./CliTokenManager.ts";
import {
  RelayEnvironmentLinkProofPayload,
  RelayManagedEndpointRecoveryRegistrationRequest,
} from "@t3tools/contracts/relay";
import {
  CLOUD_ENDPOINT_CONFIRMED_ORIGIN,
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_ENDPOINT_TUNNEL_RELEASED,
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

const storeFailure = (tag: "AlreadyExists" | "PermissionDenied") =>
  new ServerSecretStore.SecretStorePersistError({
    resource: "cloud replay guard",
    cause: PlatformError.systemError({
      _tag: tag,
      module: "FileSystem",
      method: "open",
      pathOrDescriptor: "cloud-replay-guard.bin",
    }),
  });

const unusedSecretStoreOperation = () => Effect.die("unused secret-store operation");

const idleAwarenessRelay = AgentAwarenessRelay.AgentAwarenessRelay.of({
  publishThread: () => Effect.void,
  drain: Effect.void,
  requestCatchUp: () => Effect.void,
  start: () => Effect.void,
});

const idleHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});

const decodeManagedTunnelRecoveryRegistration = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayManagedEndpointRecoveryRegistrationRequest),
);

function makeSecretStore(
  create: ServerSecretStore.ServerSecretStore["Service"]["create"],
): ServerSecretStore.ServerSecretStore["Service"] {
  return {
    get: unusedSecretStoreOperation,
    set: unusedSecretStoreOperation,
    create,
    getOrCreateRandom: unusedSecretStoreOperation,
    remove: unusedSecretStoreOperation,
  };
}

describe("consumeCloudReplayGuards", () => {
  it.effect("reports already-created guards as replay conflicts", () =>
    Effect.gen(function* () {
      const consumed = yield* consumeCloudReplayGuards({
        secrets: makeSecretStore(() => Effect.fail(storeFailure("AlreadyExists"))),
        names: ["cloud-jti", "cloud-nonce"],
        value: new Uint8Array(),
      });

      expect(consumed).toBe(false);
    }),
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
      getOrCreateRandom: unusedSecretStoreOperation,
      remove: (name) =>
        Effect.sync(() => {
          values.delete(name);
        }),
    };
    return { store, values };
  }

  interface ReleaseHarness {
    readonly store: ServerSecretStore.ServerSecretStore["Service"];
    readonly applyConfigCalls: Array<unknown>;
    readonly requests: Array<HttpClientRequest.HttpClientRequest>;
    readonly onRequest?: (request: HttpClientRequest.HttpClientRequest) => Effect.Effect<void>;
    readonly respond?: (request: HttpClientRequest.HttpClientRequest) => Response;
    readonly address?: HttpServer.HttpServer["Service"]["address"];
    readonly respondEffect?: Effect.Effect<Response>;
    readonly getExisting?: CliTokenManager.CloudCliTokenManager["Service"]["getExisting"];
    readonly latestReachability?: ConnectReachability.ConnectReachability["Service"]["latest"];
    readonly connector?: ManagedEndpointRuntime.ConnectorFacts;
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

  const provideReleaseHarness =
    (harness: ReleaseHarness) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provide(
          CloudLink.layer.pipe(
            Layer.provide(EnvironmentKeys.layer),
            Layer.provide(ManagedPolicy.layerTest()),
            Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
          ),
        ),
        Effect.provideService(
          ConnectReachability.ConnectReachability,
          ConnectReachability.ConnectReachability.of({
            check: Effect.die("unused"),
            latest: harness.latestReachability ?? (() => Effect.succeedNone),
          }),
        ),
        Effect.provideService(HttpServer.HttpServer, {
          ...idleHttpServer,
          address: harness.address ?? idleHttpServer.address,
        }),
        Effect.provideService(ServerSecretStore.ServerSecretStore, harness.store),
        Effect.provideService(AgentAwarenessRelay.AgentAwarenessRelay, idleAwarenessRelay),
        Effect.provideService(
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
        Effect.provideService(
          ManagedEndpointRuntime.CloudManagedEndpointRuntime,
          ManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
            applyConfig: (config) =>
              Effect.sync(() => {
                harness.applyConfigCalls.push(config);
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
            inspectConnector: Effect.succeed(harness.connector ?? null),
            readinessChanged: Stream.empty,
            withLinkStateLock: (effect) => effect,
          }),
        ),
        Effect.provideService(
          EnvironmentAuth.EnvironmentAuth,
          EnvironmentAuth.EnvironmentAuth.of({} as EnvironmentAuth.EnvironmentAuth["Service"]),
        ),
        Effect.provideService(
          CliTokenManager.CloudCliTokenManager,
          CliTokenManager.CloudCliTokenManager.of({
            get: unusedSecretStoreOperation(),
            getExisting: harness.getExisting ?? Effect.succeedSome(cliToken),
            hasCredential: unusedSecretStoreOperation(),
            store: () => unusedSecretStoreOperation(),
            clear: unusedSecretStoreOperation(),
          }),
        ),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              harness.requests.push(request);
            }).pipe(
              Effect.andThen(harness.onRequest?.(request) ?? Effect.void),
              Effect.andThen(
                harness.respondEffect ??
                  Effect.sync(() =>
                    (harness.respond ?? (() => Response.json({ ok: true })))(request),
                  ),
              ),
              Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
            ),
          ),
        ),

        Effect.provide([
          ServerConfigModule.layerTest("/", { prefix: "t3-http-release-test-" }).pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { T3CODE_RELAY_URL: "https://relay.example.test" } }),
          ),
        ]),
        Effect.scoped,
      );

  it.effect.each([{ direction: "ahead", skewSeconds: 600 }])(
    "signs a link proof accepted at relay time when the host clock is $direction",
    ({ skewSeconds }) => {
      const { store } = makeMemorySecretStore();

      return Effect.gen(function* () {
        const relayNow = 1_800_000_000;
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
        yield* TestClock.setTime((relayNow + skewSeconds) * 1_000);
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
        });
      }).pipe(provideReleaseHarness({ store, applyConfigCalls: [], requests: [] }));
    },
  );

  const managedLinkSecrets = [
    [CLOUD_ENDPOINT_RUNTIME_CONFIG, "runtime-config"],
    [CLOUD_ENDPOINT_CONFIRMED_ORIGIN, "confirmed-origin"],
    [RELAY_URL_SECRET, "https://relay.example.test"],
    [CLOUD_CLI_DESIRED_LINK_SECRET, "managed"],
  ] as const;

  it.effect("does not recreate a link that was unlinked while startup registration retried", () => {
    const { store, values } = makeMemorySecretStore(managedLinkSecrets);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;

      values.delete(CLOUD_CLI_DESIRED_LINK_SECRET);

      expect(yield* link.reconcileDesiredLinkIfStillDesired("http://127.0.0.1:3773")).toBeNull();
      expect(requests).toEqual([]);
      expect(applyConfigCalls).toEqual([]);
    }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
  });

  it.effect("stops the connector, releases the relay tunnel, and drops the dead token", () => {
    const { store, values } = makeMemorySecretStore(managedLinkSecrets);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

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
    }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
  });

  it.effect("leaves the tunnel of a web/mobile-installed link untouched", () => {
    const { store, values } = makeMemorySecretStore([
      [CLOUD_ENDPOINT_RUNTIME_CONFIG, "runtime-config"],
      [RELAY_URL_SECRET, "https://relay.example.test"],
    ]);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const released = yield* link.releaseManagedTunnelOnShutdown();

      expect(released).toBe(false);
      expect(applyConfigCalls).toEqual([]);
      expect(requests).toEqual([]);
      expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(true);
    }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
  });

  it.effect("keeps the tunnel when shutdown hands off to a pending update", () => {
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

      const released = yield* link.releaseManagedTunnelOnShutdown();

      expect(released).toBe(false);
      expect(applyConfigCalls).toEqual([]);
      expect(requests).toEqual([]);
      expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(true);
    }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
  });

  it.effect("registers an existing tunnel and starts the confirmed connector", () => {
    const { store } = makeMemorySecretStore([
      [
        CLOUD_ENDPOINT_RUNTIME_CONFIG,
        '{"providerKind":"cloudflare_tunnel","connectorToken":"existing-token","tunnelId":"existing-tunnel"}',
      ],
      [RELAY_URL_SECRET, "https://relay.example.test"],
      [CLOUD_LINKED_USER_ID, "user-123"],
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "environment-credential"],
    ]);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(yield* link.registerManagedTunnelRecovery("http://127.0.0.1:3773")).toMatchObject({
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
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        });
      }
      expect(applyConfigCalls).toHaveLength(1);
    }).pipe(
      provideReleaseHarness({
        store,
        applyConfigCalls,
        requests,
        respond: () => Response.json({ status: "ready" }),
      }),
    );
  });

  it.effect("registers and starts a managed tunnel at the bound IPv6 loopback address", () => {
    const { store } = makeMemorySecretStore();
    const config = {
      providerKind: "cloudflare_tunnel" as const,
      connectorToken: "existing-token",
      tunnelId: "existing-tunnel",
    };
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(
        yield* link.applyRelayConfig({
          relayUrl: "https://relay.example.test",
          cloudUserId: "user-123",
          environmentCredential: "environment-credential",
          cloudMintPublicKey:
            "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAqZ2u2LjMoAyG2QTHXmITJ9w6RzZtVUAv394XCcPV0zE=\n-----END PUBLIC KEY-----",
          endpointRuntime: config,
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
      expect(applyConfigCalls).toEqual([null, config]);
    }).pipe(
      provideReleaseHarness({
        store,
        applyConfigCalls,
        requests,
        address: NetAddress.inetAddressFromIpStringUnsafe("::1", 4884),
        respond: () => Response.json({ status: "ready" }),
      }),
    );
  });

  it.effect("marks a link the relay rejects as revoked without dropping or replacing it", () => {
    const { store, values } = makeMemorySecretStore([
      [
        CLOUD_ENDPOINT_RUNTIME_CONFIG,
        '{"providerKind":"cloudflare_tunnel","connectorToken":"existing-token","tunnelId":"existing-tunnel"}',
      ],
      [RELAY_URL_SECRET, "https://relay.example.test"],
      [CLOUD_LINKED_USER_ID, "user-123"],
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "environment-credential"],
      [CLOUD_CLI_DESIRED_LINK_SECRET, "managed"],
    ]);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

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
    }).pipe(
      provideReleaseHarness({
        store,
        applyConfigCalls,
        requests,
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
      }),
    );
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
    const { store, values } = makeMemorySecretStore([
      [RELAY_URL_SECRET, "https://relay.example.test"],
      ...(partialDrop ? [] : [[CLOUD_LINKED_USER_ID, "user-123"] as const]),
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "old-credential"],
      ...(revoked ? [[CLOUD_LINK_REVOKED, "true"] as const] : []),
      [CLOUD_CLI_DESIRED_LINK_SECRET, startup ? "publish_only" : "managed"],
      ...(startup ? [[CLOUD_CLI_LINK_REQUEST_SECRET, "publish_only"] as const] : []),
    ]);
    const cloudMintPublicKey =
      "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAqZ2u2LjMoAyG2QTHXmITJ9w6RzZtVUAv394XCcPV0zE=\n-----END PUBLIC KEY-----";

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
      } else {
        expect(Option.getOrThrow(result)).toBeInstanceOf(CloudLink.CloudLinkAccountMismatchError);
        expect(yield* link.linkState()).toMatchObject({
          cloudUserId: "user-123",
          linkRevoked: revoked,
        });
        expect(values.has(CLOUD_CLI_DESIRED_LINK_SECRET)).toBe(true);
      }
    }).pipe(
      provideReleaseHarness({
        store,
        applyConfigCalls: [],
        requests: [],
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
      }),
    );
  });

  it.effect(
    "starts a connector with a marker for the current origin without contacting relay",
    () => {
      const configJson =
        '{"providerKind":"cloudflare_tunnel","connectorToken":"existing-token","tunnelId":"existing-tunnel"}';
      const config = {
        providerKind: "cloudflare_tunnel" as const,
        connectorToken: "existing-token",
        tunnelId: "existing-tunnel",
      };
      const { store } = makeMemorySecretStore([
        [CLOUD_ENDPOINT_RUNTIME_CONFIG, configJson],
        [
          CLOUD_ENDPOINT_CONFIRMED_ORIGIN,
          `{"config":${configJson},"origin":{"localHttpHost":"127.0.0.1","localHttpPort":3773}}`,
        ],
      ]);
      const applyConfigCalls: Array<unknown> = [];
      const requests: Array<HttpClientRequest.HttpClientRequest> = [];

      return Effect.gen(function* () {
        const link = yield* CloudLink.CloudLink;
        expect(yield* link.startManagedTunnelIfOriginConfirmed("http://127.0.0.1:3773")).toBe(true);
        expect(applyConfigCalls).toEqual([config]);
        expect(requests).toEqual([]);
      }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
    },
  );

  it.effect.each([
    { name: "missing", marker: undefined, origin: "http://127.0.0.1:3773" },
    {
      name: "stale",
      marker:
        '{"config":{"providerKind":"cloudflare_tunnel","connectorToken":"existing-token","tunnelId":"existing-tunnel"},"origin":{"localHttpHost":"127.0.0.1","localHttpPort":3773}}',
      origin: "http://127.0.0.1:4884",
    },
    {
      name: "moved-host",
      marker:
        '{"config":{"providerKind":"cloudflare_tunnel","connectorToken":"existing-token","tunnelId":"existing-tunnel"},"origin":{"localHttpHost":"127.0.0.1","localHttpPort":3773}}',
      origin: "http://[::1]:3773",
    },
  ])("does not start a connector with a $name origin marker", ({ marker, origin }) => {
    const entries: Array<readonly [string, string]> = [
      [
        CLOUD_ENDPOINT_RUNTIME_CONFIG,
        '{"providerKind":"cloudflare_tunnel","connectorToken":"existing-token","tunnelId":"existing-tunnel"}',
      ],
    ];
    if (marker !== undefined) entries.push([CLOUD_ENDPOINT_CONFIRMED_ORIGIN, marker]);
    const { store } = makeMemorySecretStore(entries);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(yield* link.startManagedTunnelIfOriginConfirmed(origin)).toBe(false);
      expect(applyConfigCalls).toEqual([]);
      expect(requests).toEqual([]);
    }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
  });

  // regression: an unconfirmed fallback published whatever held the confirmed origin's old port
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
          "http://127.0.0.1:3773",
          // @ts-expect-error the unconfirmed mode is gone; the relay's ingress could target anything
          { requireConfirmedOrigin: false },
        ),
      ).toBe(false);
      expect(applyConfigCalls).toEqual([]);
      expect(requests).toEqual([]);
    }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
  });

  it.effect("requests startup recovery for a legacy config without a recorded tunnel ID", () => {
    const { store } = makeMemorySecretStore([
      [
        CLOUD_ENDPOINT_RUNTIME_CONFIG,
        '{"providerKind":"cloudflare_tunnel","connectorToken":"token"}',
      ],
      [RELAY_URL_SECRET, "https://relay.example.test"],
      [CLOUD_LINKED_USER_ID, "user-123"],
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "environment-credential"],
    ]);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const registration = yield* link.registerManagedTunnelRecovery("http://127.0.0.1:3773");
      expect(registration).toEqual({
        status: "recovery_required",
        config: { providerKind: "cloudflare_tunnel", connectorToken: "token" },
      });
      expect(
        managedTunnelStartupAction({
          linkRequest: null,
          registration,
        }),
      ).toEqual({
        action: "request_recovery",
        config: { providerKind: "cloudflare_tunnel", connectorToken: "token" },
      });
      expect(requests).toEqual([]);
      expect(applyConfigCalls).toEqual([]);
    }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
  });

  it.effect("recovers a web-linked tunnel and clears its revoked mark", () => {
    const oldConfig =
      '{"providerKind":"cloudflare_tunnel","connectorToken":"old-token","tunnelId":"old-tunnel"}';
    const nextConfig = {
      providerKind: "cloudflare_tunnel",
      connectorToken: "new-token",
      tunnelId: "new-tunnel",
    } as const;
    const { store, values } = makeMemorySecretStore([
      [CLOUD_ENDPOINT_RUNTIME_CONFIG, oldConfig],
      [RELAY_URL_SECRET, "https://relay.example.test"],
      [CLOUD_LINKED_USER_ID, "user-123"],
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "environment-credential"],
      [CLOUD_LINK_REVOKED, "true"],
    ]);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      expect(yield* link.recoverManagedTunnel("http://127.0.0.1:3773")).toBe(true);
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
    }).pipe(
      provideReleaseHarness({
        store,
        applyConfigCalls,
        requests,
        respond: () =>
          Response.json({
            endpoint: {
              httpBaseUrl: "https://environment.example.test/",
              wsBaseUrl: "wss://environment.example.test/ws",
              providerKind: "cloudflare_tunnel",
            },
            endpointRuntime: nextConfig,
          }),
      }),
    );
  });

  it.effect("ignores recovery requests for a tunnel that has already been replaced", () => {
    const { store } = makeMemorySecretStore([
      [
        CLOUD_ENDPOINT_RUNTIME_CONFIG,
        '{"providerKind":"cloudflare_tunnel","connectorToken":"current-token","tunnelId":"current-tunnel"}',
      ],
      [RELAY_URL_SECRET, "https://relay.example.test"],
      [CLOUD_LINKED_USER_ID, "user-123"],
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "environment-credential"],
    ]);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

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
    }).pipe(provideReleaseHarness({ store, applyConfigCalls, requests }));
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
    const { store } = makeMemorySecretStore([
      [CLOUD_ENDPOINT_RUNTIME_CONFIG, "old-config"],
      [RELAY_URL_SECRET, "https://relay.example.test"],
      [CLOUD_LINKED_USER_ID, "user-123"],
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "environment-credential"],
    ]);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const error = yield* Effect.flip(link.recoverManagedTunnel("http://127.0.0.1:3773"));

      expect(error).toMatchObject({ _tag: "RelayRequestError", rejection });
      expect(CloudLink.shouldRetryCloudLink(error)).toBe(false);
      expect(requests).toHaveLength(1);
      expect(applyConfigCalls).toEqual([]);
    }).pipe(
      provideReleaseHarness({
        store,
        applyConfigCalls,
        requests,
        respond: () => Response.json(body, { status }),
      }),
    );
  });

  it.effect("retries a relay link proof rejected as expired", () => {
    const { store } = makeMemorySecretStore([
      [CLOUD_ENDPOINT_RUNTIME_CONFIG, "old-config"],
      [RELAY_URL_SECRET, "https://relay.example.test"],
      [CLOUD_LINKED_USER_ID, "user-123"],
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "environment-credential"],
    ]);
    const applyConfigCalls: Array<unknown> = [];
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];

    return Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const error = yield* Effect.flip(link.recoverManagedTunnel("http://127.0.0.1:3773"));

      expect(error).toMatchObject({ _tag: "RelayRequestError", rejection: "unavailable" });
      expect(error.message).toContain("Trace ID: trace-expired");
      expect(CloudLink.shouldRetryCloudLink(error)).toBe(true);
    }).pipe(
      provideReleaseHarness({
        store,
        applyConfigCalls,
        requests,
        respond: () =>
          Response.json(
            {
              _tag: "RelayEnvironmentLinkProofExpiredError",
              code: "environment_link_proof_expired",
              traceId: "trace-expired",
            },
            { status: 401 },
          ),
      }),
    );
  });

  describe("startup link intent", () => {
    const origin = "http://127.0.0.1:3773";
    const relayUrl = "https://relay.example.test";
    const cloudMintPublicKey =
      "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAqZ2u2LjMoAyG2QTHXmITJ9w6RzZtVUAv394XCcPV0zE=\n-----END PUBLIC KEY-----";
    const tunnelRuntime = {
      providerKind: "cloudflare_tunnel",
      connectorToken: "token_test_2",
      tunnelId: "tunnel_test_2",
    } as const;
    const tunnelEndpoint = {
      httpBaseUrl: "https://env-test.example.test/",
      wsBaseUrl: "wss://env-test.example.test/ws",
      providerKind: "cloudflare_tunnel",
    } as const;
    const unauthorized = () =>
      Response.json(
        {
          _tag: "RelayAuthInvalidError",
          code: "auth_invalid",
          reason: "not_authorized",
          traceId: "trace_test",
        },
        { status: 401 },
      );
    const releasedManagedLink = [
      [RELAY_URL_SECRET, relayUrl],
      [CLOUD_LINKED_USER_ID, "user_test_a"],
      [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "credential_test_1"],
      [CLOUD_CLI_DESIRED_LINK_SECRET, "managed"],
    ] as const;

    const enrollmentCalls = (requests: ReadonlyArray<HttpClientRequest.HttpClientRequest>) =>
      requests.filter(
        (request) =>
          request.method === "POST" && request.url.includes("/v1/client/environment-link"),
      );

    const signChallenge = (sub: string) =>
      Effect.gen(function* () {
        const relayKeys = yield* EnvironmentKeys.getOrCreateEnvironmentKeyPairFromSecretStore(
          makeMemorySecretStore().store,
        );
        return yield* signRelayJwt({
          privateKey: relayKeys.privateKey,
          typ: "t3-link-challenge+jwt",
          payload: {
            kind: "environment_link_challenge",
            iss: relayUrl,
            aud: relayUrl,
            sub,
            jti: "challenge_test",
            iat: 1_800_000_000,
            exp: 1_800_000_300,
            notificationsEnabled: true,
            liveActivitiesEnabled: true,
            managedTunnelsEnabled: true,
          },
        });
      });

    /** A relay that enrolls `user_test_a` with the challenge in `state` and rejects recovery. */
    const enrollingRelay =
      (state: { challenge: string }, managed: boolean) =>
      (request: HttpClientRequest.HttpClientRequest) =>
        request.url.endsWith("/v1/client/environment-link-challenges")
          ? Response.json({ challenge: state.challenge, expiresAt: "2099-01-01T00:00:00.000Z" })
          : request.url.endsWith("/v1/client/environment-links")
            ? Response.json({
                ok: true,
                cloudUserId: "user_test_a",
                environmentId: "env_123",
                endpoint: managed
                  ? tunnelEndpoint
                  : {
                      httpBaseUrl: origin,
                      wsBaseUrl: "ws://127.0.0.1:3773",
                      providerKind: "manual",
                    },
                endpointRuntime: managed ? tunnelRuntime : null,
                relayIssuer: relayUrl,
                environmentCredential: "credential_test_2",
                cloudMintPublicKey,
              })
            : request.url.endsWith("/tunnel/recovery")
              ? Response.json({ status: "ready" })
              : unauthorized();

    /** One server start, deciding as server.ts does. Returns the action it took. */
    const restart = Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const linkRequest = yield* readCliLinkRequest;
      const registration =
        (yield* readCliDesiredLinkMode) === "publish_only"
          ? ({ status: "not_linked" } as const)
          : yield* link.registerManagedTunnelRecovery(origin);
      const startup = managedTunnelStartupAction({ linkRequest, registration });
      if (startup.action === "recover_released") {
        yield* link.recoverManagedTunnel(origin, null).pipe(Effect.ignore);
      }
      if (startup.action === "spend_request") {
        yield* spendCliLinkRequest("managed");
      }
      if (startup.action === "reconcile_link") {
        yield* link.reconcileDesiredLinkIfStillDesired(origin);
      }
      return startup.action;
    });

    const encode = (value: string) => new TextEncoder().encode(value);
    /** What the separate CLI process writes while the server waits on the challenge. */
    const cliWrites = {
      publishOnly: (values: Map<string, Uint8Array>) => {
        values.set(CLOUD_CLI_DESIRED_LINK_SECRET, encode("publish_only"));
        values.set(CLOUD_CLI_LINK_REQUEST_SECRET, encode("publish_only"));
      },
      unlink: (values: Map<string, Uint8Array>) => {
        values.set(CLOUD_CLI_LINK_REQUEST_SECRET, encode("none"));
        values.delete(CLOUD_CLI_DESIRED_LINK_SECRET);
      },
    };
    it.effect(
      "recovers a released CLI tunnel by credential after an outage, never enrolling",
      () => {
        // No request secret: this home linked on a version from before link requests.
        const { store, values } = makeMemorySecretStore(releasedManagedLink);
        const applyConfigCalls: Array<unknown> = [];
        const requests: Array<HttpClientRequest.HttpClientRequest> = [];
        let relayDown = true;

        return Effect.gen(function* () {
          const link = yield* CloudLink.CloudLink;
          expect(yield* readCliLinkRequest).toBeNull();
          const registration = yield* link.registerManagedTunnelRecovery(origin);
          expect(managedTunnelStartupAction({ linkRequest: null, registration })).toEqual({
            action: "recover_released",
          });

          const outage = yield* Effect.flip(link.recoverManagedTunnel(origin, null));
          expect(outage).toMatchObject({ _tag: "RelayRequestError", rejection: "unavailable" });
          expect(CloudLink.shouldRetryCloudLink(outage)).toBe(true);
          expect(values.has(CLOUD_LINK_REVOKED)).toBe(false);

          relayDown = false;
          expect(yield* link.recoverManagedTunnel(origin, null)).toBe(true);
          expect(applyConfigCalls).toEqual([tunnelRuntime]);
          expect(
            Option.getOrNull(
              decodeRuntimeConfig(
                new TextDecoder().decode(values.get(CLOUD_ENDPOINT_RUNTIME_CONFIG)),
              ),
            ),
          ).toEqual(tunnelRuntime);
          expect(requests.map((request) => `${request.method} ${request.url}`)).toEqual([
            `POST ${relayUrl}/v1/environments/env_123/tunnel`,
            `POST ${relayUrl}/v1/environments/env_123/tunnel`,
          ]);
          expect(requests[1]?.headers.authorization).toBe("Bearer credential_test_1");
        }).pipe(
          provideReleaseHarness({
            store,
            applyConfigCalls,
            requests,
            respond: () =>
              relayDown
                ? Response.json({}, { status: 503 })
                : Response.json({ endpoint: tunnelEndpoint, endpointRuntime: tunnelRuntime }),
          }),
        );
      },
    );

    it.effect("keeps a removed host removed across restarts and shutdowns", () => {
      // A request secret is present, so only the release marker can make it `released`.
      const { store, values } = makeMemorySecretStore([
        ...releasedManagedLink,
        [CLOUD_ENDPOINT_RUNTIME_CONFIG, JSON.stringify(tunnelRuntime)],
        [CLOUD_CLI_LINK_REQUEST_SECRET, "none"],
      ]);
      const requests: Array<HttpClientRequest.HttpClientRequest> = [];
      const tunnelCalls = () =>
        requests.filter((request) => request.url.endsWith("/v1/environments/env_123/tunnel"));

      return Effect.gen(function* () {
        const link = yield* CloudLink.CloudLink;
        expect(yield* restart).toBe("none");
        expect(values.has(CLOUD_LINK_REVOKED)).toBe(false);
        expect(yield* link.releaseManagedTunnelOnShutdown()).toBe(true);
        expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(false);

        // Removed from the account while stopped: the credential recovery's 401 marks it.
        expect(yield* restart).toBe("recover_released");
        expect(tunnelCalls()).toHaveLength(1);
        expect(values.has(CLOUD_LINK_REVOKED)).toBe(true);
        expect(yield* link.releaseManagedTunnelOnShutdown()).toBe(false);
        expect(yield* restart).toBe("recover_released");

        expect(enrollmentCalls(requests)).toEqual([]);
        expect((yield* link.linkState()).linkRevoked).toBe(true);
        expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(false);
      }).pipe(
        provideReleaseHarness({
          store,
          applyConfigCalls: [],
          requests,
          respond: (request) =>
            request.method === "DELETE"
              ? Response.json({ ok: true })
              : request.url.endsWith("/tunnel/recovery")
                ? Response.json({ status: "ready" })
                : unauthorized(),
        }),
      );
    });

    it.effect("keeps an activity-only link working after a failed switch to managed", () => {
      const { store, values } = makeMemorySecretStore([
        [RELAY_URL_SECRET, relayUrl],
        [CLOUD_LINKED_USER_ID, "user_test_a"],
        [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "credential_test_1"],
        [CLOUD_CLI_DESIRED_LINK_SECRET, "publish_only"],
        [CLOUD_CLI_LINK_REQUEST_SECRET, "none"],
      ]);
      const requests: Array<HttpClientRequest.HttpClientRequest> = [];
      const relay = { challenge: "" };
      const enroll = enrollingRelay(relay, true);

      return Effect.gen(function* () {
        const link = yield* CloudLink.CloudLink;
        relay.challenge = yield* signChallenge("user_test_a");
        yield* setCliDesiredCloudLink(true, "managed");
        // The link POST fails after the request is spent.
        yield* Effect.flip(link.reconcileDesiredLinkIfStillDesired(origin));
        const callsBefore = requests.length;

        expect(yield* restart).toBe("none");
        expect(requests).toHaveLength(callsBefore);
        expect(values.has(CLOUD_LINK_REVOKED)).toBe(false);
        expect(new TextDecoder().decode(values.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET))).toBe(
          "credential_test_1",
        );
      }).pipe(
        provideReleaseHarness({
          store,
          applyConfigCalls: [],
          requests,
          respond: (request) =>
            request.url.endsWith("/v1/client/environment-links")
              ? Response.json({}, { status: 503 })
              : enroll(request),
        }),
      );
    });

    it.effect.each([
      { name: "switch to activity-only", cli: "publishOnly", pending: "publish_only" },
      { name: "unlink", cli: "unlink", pending: null },
    ] as const)(
      "a released-tunnel recovery started before a CLI $name stores and starts nothing",
      ({ cli, pending }) => {
        const { store, values } = makeMemorySecretStore([
          ...releasedManagedLink,
          [CLOUD_CLI_LINK_REQUEST_SECRET, "none"],
          [CLOUD_ENDPOINT_TUNNEL_RELEASED, "true"],
        ]);
        const applyConfigCalls: Array<unknown> = [];

        return Effect.gen(function* () {
          const link = yield* CloudLink.CloudLink;
          expect(yield* link.recoverManagedTunnel(origin, null)).toBe(false);
          expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(false);
          expect(applyConfigCalls).toEqual([]);
          expect(yield* readCliLinkRequest).toBe(pending);
        }).pipe(
          provideReleaseHarness({
            store,
            applyConfigCalls,
            requests: [],
            onRequest: () => Effect.sync(() => cliWrites[cli](values)),
            respond: () =>
              Response.json({ endpoint: tunnelEndpoint, endpointRuntime: tunnelRuntime }),
          }),
        );
      },
    );

    it.effect("discards a released-tunnel recovery when the link is removed meanwhile", () => {
      const { store, values } = makeMemorySecretStore(releasedManagedLink);
      const applyConfigCalls: Array<unknown> = [];

      return Effect.gen(function* () {
        const link = yield* CloudLink.CloudLink;
        expect(yield* link.recoverManagedTunnel(origin, null)).toBe(false);
        expect(values.has(CLOUD_ENDPOINT_RUNTIME_CONFIG)).toBe(false);
        expect(applyConfigCalls).toEqual([]);
      }).pipe(
        provideReleaseHarness({
          store,
          applyConfigCalls,
          requests: [],
          // An unlink lands while the relay provisions.
          onRequest: () =>
            Effect.sync(() => {
              values.delete(CLOUD_LINKED_USER_ID);
              values.delete(RELAY_ENVIRONMENT_CREDENTIAL_SECRET);
            }),
          respond: () =>
            Response.json({ endpoint: tunnelEndpoint, endpointRuntime: tunnelRuntime }),
        }),
      );
    });

    it.effect.each([
      {
        name: "re-add after removal",
        initial: [
          ...releasedManagedLink,
          [CLOUD_LINK_REVOKED, "true"],
          [CLOUD_CLI_LINK_REQUEST_SECRET, "none"],
        ],
        mode: "managed",
      },
      {
        name: "managed to publish-only",
        initial: [
          ...releasedManagedLink,
          [CLOUD_ENDPOINT_RUNTIME_CONFIG, JSON.stringify(tunnelRuntime)],
          [CLOUD_CLI_LINK_REQUEST_SECRET, "none"],
        ],
        mode: "publish_only",
      },
      {
        name: "publish-only to managed",
        initial: [
          [RELAY_URL_SECRET, relayUrl],
          [CLOUD_LINKED_USER_ID, "user_test_a"],
          [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "credential_test_1"],
          [CLOUD_CLI_DESIRED_LINK_SECRET, "publish_only"],
          [CLOUD_CLI_LINK_REQUEST_SECRET, "none"],
        ],
        mode: "managed",
      },
    ] as const)("a fresh CLI request enrolls once, then stops: $name", ({ initial, mode }) => {
      const { store } = makeMemorySecretStore(initial);
      const requests: Array<HttpClientRequest.HttpClientRequest> = [];
      const relay = { challenge: "" };

      return Effect.gen(function* () {
        const link = yield* CloudLink.CloudLink;
        relay.challenge = yield* signChallenge("user_test_a");
        // Without a request, a restart leaves the link (or its removal) alone.
        expect(yield* restart).not.toBe("reconcile_link");
        expect(enrollmentCalls(requests)).toEqual([]);

        // What `t3 connect link` writes.
        yield* setCliDesiredCloudLink(true, mode);
        yield* dropRevokedCloudLink;
        expect(yield* restart).toBe("reconcile_link");
        expect(yield* restart).not.toBe("reconcile_link");

        const calls = enrollmentCalls(requests);
        expect(calls.map((request) => request.url)).toEqual([
          `${relayUrl}/v1/client/environment-link-challenges`,
          `${relayUrl}/v1/client/environment-links`,
        ]);
        const linkBody = calls[1]?.body;
        if (linkBody?._tag !== "Uint8Array") throw new Error("Expected a JSON link request");
        expect(JSON.parse(new TextDecoder().decode(linkBody.body))).toMatchObject({
          managedTunnelsEnabled: mode === "managed",
        });
        expect(yield* link.linkState()).toMatchObject({ linked: true, linkRevoked: false });
        expect(yield* readCliLinkRequest).toBeNull();
      }).pipe(
        provideReleaseHarness({
          store,
          applyConfigCalls: [],
          requests,
          respond: enrollingRelay(relay, mode === "managed"),
        }),
      );
    });

    it.effect("never moves a link to the CLI's other account", () => {
      const { store, values } = makeMemorySecretStore([
        ...releasedManagedLink,
        [CLOUD_CLI_LINK_REQUEST_SECRET, "managed"],
      ]);
      const requests: Array<HttpClientRequest.HttpClientRequest> = [];
      const relay = { challenge: "" };

      return Effect.gen(function* () {
        const link = yield* CloudLink.CloudLink;
        relay.challenge = yield* signChallenge("user_test_b");
        const error = yield* Effect.flip(link.reconcileDesiredLinkIfStillDesired(origin));

        expect(error).toBeInstanceOf(CloudLink.CloudLinkAccountMismatchError);
        expect(enrollmentCalls(requests).map((request) => request.url)).toEqual([
          `${relayUrl}/v1/client/environment-link-challenges`,
        ]);
        expect(new TextDecoder().decode(values.get(CLOUD_LINKED_USER_ID))).toBe("user_test_a");
        expect(new TextDecoder().decode(values.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET))).toBe(
          "credential_test_1",
        );
        expect(yield* readCliLinkRequest).toBeNull();
      }).pipe(
        provideReleaseHarness({
          store,
          applyConfigCalls: [],
          requests,
          respond: enrollingRelay(relay, true),
        }),
      );
    });

    it.effect("spends a managed request a ready tunnel satisfies, without enrolling", () => {
      const { store } = makeMemorySecretStore([
        ...releasedManagedLink,
        [CLOUD_ENDPOINT_RUNTIME_CONFIG, JSON.stringify(tunnelRuntime)],
        [CLOUD_CLI_LINK_REQUEST_SECRET, "none"],
      ]);
      const requests: Array<HttpClientRequest.HttpClientRequest> = [];
      const relay = { challenge: "" };
      let removed = false;

      return Effect.gen(function* () {
        relay.challenge = yield* signChallenge("user_test_a");
        // `t3 connect link` again on a healthy host.
        yield* setCliDesiredCloudLink(true, "managed");
        expect(yield* restart).toBe("spend_request");
        expect(yield* readCliLinkRequest).toBeNull();

        // Removed from the account later: the stale request must not re-add it.
        removed = true;
        expect(yield* restart).toBe("none");
        expect(enrollmentCalls(requests)).toEqual([]);
      }).pipe(
        provideReleaseHarness({
          store,
          applyConfigCalls: [],
          requests,
          respond: (request) => (removed ? unauthorized() : enrollingRelay(relay, true)(request)),
        }),
      );
    });

    it.effect("keeps a request the CLI wrote while startup waited to spend the old one", () => {
      const { store } = makeMemorySecretStore([
        ...releasedManagedLink,
        [CLOUD_ENDPOINT_RUNTIME_CONFIG, JSON.stringify(tunnelRuntime)],
        [CLOUD_CLI_LINK_REQUEST_SECRET, "managed"],
      ]);
      const requests: Array<HttpClientRequest.HttpClientRequest> = [];
      const relay = { challenge: "" };

      return Effect.gen(function* () {
        const link = yield* CloudLink.CloudLink;
        relay.challenge = yield* signChallenge("user_test_a");
        const registration = yield* link.registerManagedTunnelRecovery(origin);
        expect(
          managedTunnelStartupAction({ linkRequest: yield* readCliLinkRequest, registration }),
        ).toEqual({ action: "spend_request" });

        // `t3 connect link --publish-only` lands before the spend runs.
        yield* setCliDesiredCloudLink(true, "publish_only");
        expect(yield* spendCliLinkRequest("managed")).toBe(false);
        expect(yield* readCliLinkRequest).toBe("publish_only");

        expect(yield* restart).toBe("reconcile_link");
        const linkCalls = enrollmentCalls(requests).filter((request) =>
          request.url.endsWith("/v1/client/environment-links"),
        );
        expect(linkCalls).toHaveLength(1);
        const linkBody = linkCalls[0]?.body;
        if (linkBody?._tag !== "Uint8Array") throw new Error("Expected a JSON link request");
        expect(JSON.parse(new TextDecoder().decode(linkBody.body))).toMatchObject({
          managedTunnelsEnabled: false,
        });
      }).pipe(
        provideReleaseHarness({
          store,
          applyConfigCalls: [],
          requests,
          respond: enrollingRelay(relay, false),
        }),
      );
    });

    const firstLinkRequest = [
      [CLOUD_CLI_DESIRED_LINK_SECRET, "managed"],
      [CLOUD_CLI_LINK_REQUEST_SECRET, "managed"],
    ] as const;

    it.effect.each([
      {
        name: "superseded by publish-only",
        initial: firstLinkRequest,
        account: "user_test_a",
        cli: "publishOnly",
        first: null,
        pending: "publish_only",
        next: "enrolls",
      },
      {
        name: "withdrawn by unlink",
        initial: firstLinkRequest,
        account: "user_test_a",
        cli: "unlink",
        first: null,
        pending: null,
        next: "nothing",
      },
      {
        name: "newer request during an account mismatch",
        initial: [...releasedManagedLink, [CLOUD_CLI_LINK_REQUEST_SECRET, "managed"]],
        account: "user_test_b",
        cli: "publishOnly",
        first: "mismatch",
        pending: "publish_only",
        next: null,
      },
    ] as const)(
      "a request the CLI changes during the challenge is not sent stale: $name",
      (row) => {
        const { store, values } = makeMemorySecretStore(row.initial);
        const requests: Array<HttpClientRequest.HttpClientRequest> = [];
        const relay = { challenge: "" };
        let cliWritePending = true;
        const linkPosts = () =>
          requests.filter((request) => request.url.endsWith("/v1/client/environment-links"));

        return Effect.gen(function* () {
          const link = yield* CloudLink.CloudLink;
          relay.challenge = yield* signChallenge(row.account);
          const first = yield* link.reconcileDesiredLinkIfStillDesired(origin).pipe(
            Effect.catchTags({
              CloudLinkAccountMismatchError: () => Effect.succeed("mismatch" as const),
            }),
          );
          expect(first).toBe(row.first);
          expect(linkPosts()).toEqual([]);
          expect(yield* readCliLinkRequest).toBe(row.pending);
          if (row.next === null) return;

          const callsBefore = requests.length;
          yield* link.reconcileDesiredLinkIfStillDesired(origin);
          if (row.next === "nothing") {
            expect(requests).toHaveLength(callsBefore);
            expect(values.has(CLOUD_LINKED_USER_ID)).toBe(false);
            return;
          }
          expect(linkPosts()).toHaveLength(1);
          const linkBody = linkPosts()[0]?.body;
          if (linkBody?._tag !== "Uint8Array") throw new Error("Expected a JSON link request");
          expect(JSON.parse(new TextDecoder().decode(linkBody.body))).toMatchObject({
            managedTunnelsEnabled: false,
          });
        }).pipe(
          provideReleaseHarness({
            store,
            applyConfigCalls: [],
            requests,
            onRequest: (request) =>
              Effect.sync(() => {
                if (cliWritePending && request.url.endsWith("/environment-link-challenges")) {
                  cliWritePending = false;
                  cliWrites[row.cli](values);
                }
              }),
            respond: enrollingRelay(relay, false),
          }),
        );
      },
    );

    it.effect("retries a request before its link POST, never after it", () => {
      const { store } = makeMemorySecretStore([
        [CLOUD_CLI_DESIRED_LINK_SECRET, "managed"],
        [CLOUD_CLI_LINK_REQUEST_SECRET, "managed"],
      ]);
      const requests: Array<HttpClientRequest.HttpClientRequest> = [];
      const relay = { challenge: "" };
      let failing: "challenge" | "link" = "challenge";
      const enroll = enrollingRelay(relay, false);

      return Effect.gen(function* () {
        const link = yield* CloudLink.CloudLink;
        relay.challenge = yield* signChallenge("user_test_a");

        const challengeOutage = yield* Effect.flip(link.reconcileDesiredLinkIfStillDesired(origin));
        expect(CloudLink.shouldRetryCloudLink(challengeOutage)).toBe(true);
        expect(yield* readCliLinkRequest).toBe("managed");

        // The CLI changes the mode before the next attempt; the relay commits but the answer is lost.
        yield* setCliDesiredCloudLink(true, "publish_only");
        failing = "link";
        const linkOutage = yield* Effect.flip(link.reconcileDesiredLinkIfStillDesired(origin));
        expect(CloudLink.shouldRetryCloudLink(linkOutage)).toBe(true);
        expect(yield* link.reconcileDesiredLinkIfStillDesired(origin)).toBeNull();

        const calls = enrollmentCalls(requests);
        expect(calls.map((request) => request.url)).toEqual([
          `${relayUrl}/v1/client/environment-link-challenges`,
          `${relayUrl}/v1/client/environment-link-challenges`,
          `${relayUrl}/v1/client/environment-links`,
        ]);
        const linkBody = calls[2]?.body;
        if (linkBody?._tag !== "Uint8Array") throw new Error("Expected a JSON link request");
        expect(JSON.parse(new TextDecoder().decode(linkBody.body))).toMatchObject({
          managedTunnelsEnabled: false,
        });
      }).pipe(
        provideReleaseHarness({
          store,
          applyConfigCalls: [],
          requests,
          respond: (request) =>
            request.url.endsWith(
              failing === "challenge" ? "/environment-link-challenges" : "/environment-links",
            )
              ? Response.json({}, { status: 503 })
              : enroll(request),
        }),
      );
    });
  });
});
