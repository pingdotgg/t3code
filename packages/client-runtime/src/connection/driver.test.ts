import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { probeRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";

import {
  ClientPresentation,
  CloudSession,
  NoiseConnections,
  RelayDeviceIdentity,
  type ApprovedNoiseConnection,
  type NoiseEndpointOverride,
} from "../platform/capabilities.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as TokenStore from "../authorization/tokenStore.ts";
import * as DpopProof from "../relay/dpopProof.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import * as RpcSession from "../rpc/session.ts";
import {
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
} from "./catalog.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
  type PreparedConnection,
} from "./model.ts";
import * as ConnectionResolver from "./resolver.ts";

const makeTestAuthorizationLayer = () => {
  const tokens = new Map<EnvironmentId, TokenStore.RemoteDpopAccessToken>();
  const dpopSignerLayer = DpopProof.layerSigner({
    keyStore: "indexed-db",
    loadOrCreateKey: Effect.succeed({
      publicJwk: {
        kty: "EC",
        crv: "P-256",
        x: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        y: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      },
      sign: () => Effect.succeed(new Uint8Array(64)),
    }),
  }).pipe(Layer.provide(Digest.layerWebCrypto), Layer.provide(SecureRandom.layerWebCrypto));
  const managedRelayLayer = ManagedRelay.layer({
    relayUrl: "",
    clientId: "t3-web",
  }).pipe(Layer.provide(dpopSignerLayer));

  return RemoteEnvironmentAuthorization.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        managedRelayLayer,
        dpopSignerLayer,
        Layer.succeed(CloudSession, {
          identity: Effect.succeedSome({ accountId: "acct-test" }),
          clerkToken: Effect.succeed("clerk-test"),
        }),
        Layer.succeed(RelayDeviceIdentity, {
          deviceId: Effect.succeedSome("device-test"),
        }),
        Layer.succeed(
          ClientPresentation,
          ClientPresentation.of({
            metadata: { label: "T3 Code Test", deviceType: "desktop", os: "test" },
          }),
        ),
        Layer.succeed(
          TokenStore.RemoteDpopAccessTokenStore,
          TokenStore.make({
            get: (id) => Effect.succeed(Option.fromUndefinedOr(tokens.get(id))),
            put: (token) => Effect.sync(() => void tokens.set(token.environmentId, token)),
            remove: (id) => Effect.sync(() => void tokens.delete(id)),
          }),
        ),
        ConnectionCredentialStore.layerMemory(),
      ),
    ),
  );
};

const sshTarget = (connectionId: string) =>
  new SshConnectionTarget({
    environmentId: EnvironmentId.make("environment-1"),
    label: "Test environment",
    connectionId,
  });

const ENTRY: ConnectionCatalogEntry = {
  target: sshTarget("ssh-first"),
  profile: Option.none(),
  enabled: true,
  alternateRoutes: [{ target: sshTarget("ssh-second"), profile: Option.none() }],
};

describe("ConnectionDriver", () => {
  describe("T3 Connect learned routes", () => {
    const environmentId = ENTRY.target.environmentId;
    const relay = new RelayConnectionTarget({ environmentId, label: "Host" });
    const session = { ready: Effect.void } as unknown as RpcSession.RpcSession;

    const learnedRoute = (connectionId: string, httpBaseUrl: string): ConnectionRoute => ({
      target: new BearerConnectionTarget({ environmentId, label: connectionId, connectionId }),
      profile: Option.some(
        new BearerConnectionProfile({
          connectionId,
          environmentId,
          label: connectionId,
          httpBaseUrl,
          wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
          authorization: "t3-connect",
        }),
      ),
    });

    const entryWith = (route: ConnectionRoute): ConnectionCatalogEntry => ({
      ...route,
      enabled: true,
      alternateRoutes: [{ target: relay, profile: Option.none() }],
    });

    const preparedFor = (entry: ConnectionCatalogEntry): PreparedConnection => ({
      environmentId: entry.target.environmentId,
      label: entry.target.label,
      target: entry.target,
      httpBaseUrl: "http://192.168.0.1:3773",
      socketUrl: "ws://192.168.0.1:3773/ws",
      httpAuthorization: null,
    });

    const descriptorLayer = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              environmentId,
              label: "Host",
              platform: { os: "darwin", arch: "arm64" },
              serverVersion: "0.0.0-test",
              capabilities: { repositoryIdentity: true },
            }),
          ),
        ),
      ),
    );

    it.effect("connects over a real LAN route learned through T3 Connect", () =>
      Effect.gen(function* () {
        const learned = learnedRoute("lan", "http://192.168.0.1:3773");
        let relayCalls = 0;
        const driver = yield* ConnectionDriver.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(NoiseConnections)({
                readPin: () => Effect.succeed(null),
                probeDirectEndpoint: () => Effect.succeed("ready" as const),
                openRelay: (_environmentId: EnvironmentId, endpoint?: NoiseEndpointOverride) =>
                  Effect.sync(() => {
                    if (endpoint === undefined) relayCalls += 1;
                    return null;
                  }),
              }),
              Layer.mock(ConnectionResolver.ConnectionResolver)({
                prepare: (entry) => Effect.succeed(preparedFor(entry)),
              }),
              Layer.mock(RpcSession.RpcSessionFactory)({
                connect: () => Effect.succeed(session),
              }),
              Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({
                rememberCheckedDescriptor: () => Effect.void,
              }),
              descriptorLayer,
            ),
          ),
        );
        const entry = entryWith(learned);
        expect(yield* driver.preflight(entry, learned)).toBe("ready");
        const lease = yield* driver.connect(entry, () => Effect.void).pipe(Effect.scoped);
        expect(lease.prepared.target).toBe(learned.target);
        expect(relayCalls).toBe(0);
      }),
    );

    it.effect("connects Noise over a learned LAN route without preparing a credential", () =>
      Effect.gen(function* () {
        const learned = learnedRoute("lan", "http://192.168.0.1:3773");
        const endpoints: Array<{ httpBaseUrl: string; wsBaseUrl: string } | undefined> = [];
        let prepareCalls = 0;
        const driver = yield* ConnectionDriver.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(NoiseConnections, {
                readPin: () => Effect.succeed(null),
                openRelay: (_environmentId: EnvironmentId, endpoint?: NoiseEndpointOverride) =>
                  Effect.sync(() => {
                    endpoints.push(endpoint);
                    return {
                      key: new Uint8Array(32),
                      connection: {} as ApprovedNoiseConnection,
                    };
                  }),
              } as unknown as NoiseConnections["Service"]),
              Layer.mock(ConnectionResolver.ConnectionResolver)({
                prepare: (entry) =>
                  Effect.sync(() => {
                    prepareCalls += 1;
                    return preparedFor(entry);
                  }),
              }),
              Layer.mock(RpcSession.RpcSessionFactory)({
                connect: () => Effect.succeed(session),
              }),
              Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({
                rememberCheckedDescriptor: () => Effect.void,
              }),
              descriptorLayer,
            ),
          ),
        );
        const entry = entryWith(learned);
        expect(yield* driver.preflight(entry, learned)).toBe("ready");
        const lease = yield* driver.connect(entry, () => Effect.void).pipe(Effect.scoped);
        expect(lease.prepared.transport).toBe("noise");
        expect(lease.prepared.target).toBe(learned.target);
        expect(endpoints).toEqual([
          { httpBaseUrl: "http://192.168.0.1:3773", wsBaseUrl: "ws://192.168.0.1:3773" },
        ]);
        expect(prepareCalls).toBe(0);
      }),
    );

    it.effect("keeps a pinned key on a relay target instead of the catalog route", () =>
      Effect.gen(function* () {
        const pinned = new Uint8Array(32).fill(5);
        const endpoints: Array<NoiseEndpointOverride | undefined> = [];
        const driver = yield* ConnectionDriver.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(NoiseConnections, {
                readPin: () => Effect.succeed(pinned),
                open: (
                  _environmentId: EnvironmentId,
                  _key: Uint8Array,
                  _mode?: "rpc" | "media",
                  endpoint?: NoiseEndpointOverride,
                ) =>
                  Effect.sync(() => {
                    endpoints.push(endpoint);
                    return {
                      socket: {} as never,
                      authSessionState: {} as never,
                    } as ApprovedNoiseConnection;
                  }),
              } as unknown as NoiseConnections["Service"]),
              Layer.mock(ConnectionResolver.ConnectionResolver)({}),
              Layer.mock(RpcSession.RpcSessionFactory)({
                connect: () => Effect.succeed(session),
              }),
              Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({
                rememberCheckedDescriptor: () => Effect.void,
              }),
              FetchHttpClient.layer,
            ),
          ),
        );
        const lease = yield* driver.connect(ENTRY, () => Effect.void).pipe(Effect.scoped);
        expect(lease.prepared.target._tag).toBe("RelayConnectionTarget");
        expect(lease.prepared.target.label).toBe(ENTRY.target.label);
        expect(endpoints).toEqual([undefined]);
      }),
    );

    it.effect("probes a learned LAN host key without redeeming a credential", () =>
      Effect.gen(function* () {
        const learned = learnedRoute("lan", "http://192.168.0.1:3773");
        for (const probe of ["ready", "refused", "unprepared"] as const) {
          let prepareCalls = 0;
          let probeCalls = 0;
          const driver = yield* ConnectionDriver.make.pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.succeed(NoiseConnections, {
                  readPin: () => Effect.succeed(null),
                  probeDirectEndpoint: (_environmentId: EnvironmentId, httpBaseUrl: string) =>
                    Effect.sync(() => {
                      probeCalls += 1;
                      expect(httpBaseUrl).toBe("http://192.168.0.1:3773");
                      return probe;
                    }),
                  openRelay: () => Effect.succeed(null),
                } as unknown as NoiseConnections["Service"]),
                Layer.mock(ConnectionResolver.ConnectionResolver)({
                  prepare: (entry) =>
                    Effect.sync(() => {
                      prepareCalls += 1;
                      return preparedFor(entry);
                    }),
                }),
                Layer.mock(RpcSession.RpcSessionFactory)({}),
                Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({
                  rememberCheckedDescriptor: () => Effect.void,
                }),
                descriptorLayer,
              ),
            ),
          );
          expect(yield* driver.preflight(entryWith(learned), learned)).toBe(probe);
          expect(probeCalls).toBe(1);
          expect(prepareCalls).toBe(0);
        }
      }),
    );

    it.effect("prepares a credential only when the LAN host asks for compatibility", () =>
      Effect.gen(function* () {
        const learned = learnedRoute("lan", "http://192.168.0.1:3773");
        let prepareCalls = 0;
        const driver = yield* ConnectionDriver.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(NoiseConnections, {
                readPin: () => Effect.succeed(null),
                probeDirectEndpoint: () => Effect.succeed("compatibility" as const),
                openRelay: () => Effect.succeed(null),
              } as unknown as NoiseConnections["Service"]),
              Layer.mock(ConnectionResolver.ConnectionResolver)({
                prepare: (entry) =>
                  Effect.sync(() => {
                    prepareCalls += 1;
                    return preparedFor(entry);
                  }),
              }),
              Layer.mock(RpcSession.RpcSessionFactory)({}),
              Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({
                rememberCheckedDescriptor: () => Effect.void,
              }),
              descriptorLayer,
            ),
          ),
        );
        expect(yield* driver.preflight(entryWith(learned), learned)).toBe("ready");
        expect(prepareCalls).toBe(1);
      }),
    );

    it.effect("falls back to the relay when the learned LAN route is unreachable", () =>
      Effect.gen(function* () {
        const learned = learnedRoute("lan", "http://192.168.0.1:3773");
        let relayCalls = 0;
        const unreachableHttp = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response(null, { status: 503 })),
            ),
          ),
        );
        const driver = yield* ConnectionDriver.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(NoiseConnections, {
                readPin: () => Effect.succeed(null),
                openRelay: () =>
                  Effect.sync(() => {
                    relayCalls += 1;
                    return {
                      key: new Uint8Array(32),
                      connection: {} as ApprovedNoiseConnection,
                    };
                  }),
              } as unknown as NoiseConnections["Service"]),
              Layer.mock(ConnectionResolver.ConnectionResolver)({}),
              Layer.mock(RpcSession.RpcSessionFactory)({
                connect: () => Effect.succeed(session),
              }),
              Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({
                rememberCheckedDescriptor: () => Effect.void,
              }),
              unreachableHttp,
            ),
          ),
        );
        const lease = yield* driver
          .connect(entryWith(learned), () => Effect.void)
          .pipe(Effect.scoped);
        expect(lease.prepared.transport).toBe("noise");
        expect(relayCalls).toBe(1);
      }),
    );

    it.effect.each(["unprepared", "refused"] as const)(
      "skips an answered LAN route whose host key probe is %s and surfaces relay approval",
      (probe) =>
        Effect.gen(function* () {
          const learned = learnedRoute("lan", "http://192.168.0.1:3773");
          const lanOpenRelayCalls: Array<NoiseEndpointOverride | undefined> = [];
          let relayCalls = 0;
          const approvalPending = new ConnectionTransientError({
            reason: "approval-pending",
            detail: "Approve this device on the host.",
            verificationCode: "123456",
            approvalMethod: "host-cli",
            hop: "server",
          });
          const driver = yield* ConnectionDriver.make.pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.mock(NoiseConnections)({
                  readPin: () => Effect.succeed(null),
                  probeDirectEndpoint: () => Effect.succeed(probe),
                  openRelay: (_environmentId: EnvironmentId, endpoint?: NoiseEndpointOverride) => {
                    if (endpoint !== undefined) {
                      lanOpenRelayCalls.push(endpoint);
                      return Effect.fail(
                        new ConnectionBlockedError({
                          reason: "configuration",
                          detail: "Noise required",
                          hop: "server",
                        }),
                      );
                    }
                    relayCalls += 1;
                    return Effect.fail(approvalPending);
                  },
                }),
                Layer.mock(ConnectionResolver.ConnectionResolver)({}),
                Layer.mock(RpcSession.RpcSessionFactory)({}),
                Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({
                  rememberCheckedDescriptor: () => Effect.void,
                }),
                descriptorLayer,
              ),
            ),
          );

          expect(
            yield* driver
              .connect(entryWith(learned), () => Effect.void)
              .pipe(Effect.scoped, Effect.flip),
          ).toBe(approvalPending);
          expect(lanOpenRelayCalls).toEqual([]);
          expect(relayCalls).toBe(1);
        }),
    );

    it.effect("keeps T3 Connect encryption for non-LAN learned routes", () =>
      Effect.gen(function* () {
        const error = new ConnectionBlockedError({
          reason: "configuration",
          detail: "Noise required",
        });
        let prepareCalls = 0;
        const driver = yield* ConnectionDriver.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(NoiseConnections)({
                readPin: () => Effect.succeed(null),
                openRelay: () => Effect.fail(error),
              }),
              Layer.mock(ConnectionResolver.ConnectionResolver)({
                prepare: (entry) =>
                  Effect.sync(() => {
                    prepareCalls += 1;
                    return preparedFor(entry);
                  }),
              }),
              Layer.mock(RpcSession.RpcSessionFactory)({}),
              Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({}),
              FetchHttpClient.layer,
            ),
          ),
        );
        for (const route of [
          learnedRoute("mesh", "http://100.96.0.1:3773"),
          learnedRoute("fake-ip", "http://198.18.0.1:3773"),
        ]) {
          const entry = entryWith(route);
          expect(yield* driver.preflight(entry, route)).toBe("unchecked");
          expect(
            yield* driver.connect(entry, () => Effect.void).pipe(Effect.scoped, Effect.flip),
          ).toBe(error);
        }
        expect(prepareCalls).toBe(0);
      }),
    );
  });

  it.effect(
    "never prepares ordinary routes or upgrades to LAN when the device pin or handshake fails",
    () =>
      Effect.gen(function* () {
        const route = {
          target: new PrimaryConnectionTarget({
            environmentId: ENTRY.target.environmentId,
            label: "LAN",
            httpBaseUrl: "https://lan.invalid",
            wsBaseUrl: "wss://lan.invalid",
          }),
          profile: Option.none(),
        };
        const error = new ConnectionBlockedError({ reason: "permission", detail: "Denied" });
        for (const readPin of [
          () => Effect.fail(error),
          () => Effect.succeed(new Uint8Array(32)),
        ]) {
          const driver = yield* ConnectionDriver.make.pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.succeed(NoiseConnections, { readPin, open: () => Effect.fail(error) }),
                Layer.mock(ConnectionResolver.ConnectionResolver)({}),
                Layer.mock(RpcSession.RpcSessionFactory)({}),
                Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({}),
                FetchHttpClient.layer,
              ),
            ),
          );
          expect(
            yield* driver
              .connect({ ...ENTRY, alternateRoutes: [route] }, () => Effect.void)
              .pipe(Effect.scoped, Effect.flip),
          ).toBe(error);
          expect(yield* driver.preflight(ENTRY, route)).toBe("unchecked");
        }
      }),
  );

  it.effect("reports preparing before each route it prepares", () =>
    Effect.gen(function* () {
      const stages = yield* Ref.make<ReadonlyArray<string>>([]);
      const driver = yield* ConnectionDriver.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ConnectionResolver.ConnectionResolver)({
              prepare: (entry) =>
                Effect.succeed({
                  environmentId: entry.target.environmentId,
                  label: entry.target.label,
                  httpBaseUrl: "http://127.0.0.1:1",
                  socketUrl: "ws://127.0.0.1:1/ws",
                  httpAuthorization: null,
                  target: entry.target,
                } satisfies PreparedConnection),
            }),
            Layer.mock(RpcSession.RpcSessionFactory)({
              connect: () =>
                Effect.fail(
                  new ConnectionTransientError({ reason: "transport", detail: "Socket closed." }),
                ),
            }),
            makeTestAuthorizationLayer(),
          ).pipe(
            // SSH routes have no HTTP check, so the driver never sends a request.
            Layer.provideMerge(FetchHttpClient.layer),
          ),
        ),
      );

      yield* driver
        .connect(ENTRY, (progress) => Ref.update(stages, (all) => [...all, progress.stage]))
        .pipe(Effect.scoped, Effect.flip);

      expect(yield* Ref.get(stages)).toEqual([
        "preparing",
        "preparing",
        "opening",
        "preparing",
        "opening",
      ]);
    }),
  );

  it.effect("a silent route's network failure does not hide an answered route's refusal", () =>
    Effect.gen(function* () {
      const refused = new ConnectionBlockedError({
        reason: "authentication",
        hop: "server",
        detail: "Session token revoked.",
      });
      const attempted: Array<string> = [];
      const error = yield* ConnectionDriver.connectOverRoutes(
        ENTRY,
        (route) =>
          Effect.succeed<ConnectionDriver.RouteCheck>(
            route.target === ENTRY.target ? "answered" : "silent",
          ),
        (route) => {
          attempted.push(route.target.label);
          return route.target === ENTRY.target
            ? Effect.fail(refused)
            : Effect.fail(
                new ConnectionTransientError({ reason: "transport", detail: "Timed out." }),
              );
        },
      ).pipe(Effect.scoped, Effect.flip);

      // A refusal does not retry, so the silent route still gets its chance to connect.
      expect(attempted).toHaveLength(2);
      expect(error).toBe(refused);
    }),
  );

  it.effect("connects over a late-answering route without waiting for still-silent routes", () =>
    Effect.gen(function* () {
      const environment = { environmentId: EnvironmentId.make("environment-1"), label: "Host" };
      const dead = new BearerConnectionTarget({ ...environment, connectionId: "dead-tailnet" });
      const slow = new BearerConnectionTarget({ ...environment, connectionId: "slow-lan" });
      const connection = {
        prepared: { target: slow } as PreparedConnection,
        session: {} as RpcSession.RpcSession,
      };
      let deadCheckInterrupted = false;
      const attempted: Array<string> = [];

      const fiber = yield* ConnectionDriver.connectOverRoutes(
        {
          target: dead,
          profile: Option.none(),
          enabled: true,
          alternateRoutes: [{ target: slow, profile: Option.none() }],
        },
        (route) =>
          route.target === dead
            ? Effect.sleep("2500 millis").pipe(
                Effect.as<ConnectionDriver.RouteCheck>("silent"),
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    deadCheckInterrupted = true;
                  }),
                ),
              )
            : Effect.sleep("600 millis").pipe(Effect.as<ConnectionDriver.RouteCheck>("answered")),
        (route) => {
          attempted.push(route.target === dead ? "dead-tailnet" : "slow-lan");
          return Effect.succeed(connection);
        },
      ).pipe(Effect.scoped, Effect.forkChild);

      yield* TestClock.adjust("600 millis");

      const exit = fiber.pollUnsafe();
      expect(exit && Exit.isSuccess(exit) ? exit.value.prepared : undefined).toBe(
        connection.prepared,
      );
      expect(attempted).toEqual(["slow-lan"]);
      expect(deadCheckInterrupted).toBe(true);
    }),
  );

  it.effect.each([
    { routeOrder: "responsive", expected: ["relay", "first-late", "second-late"] },
    { routeOrder: "saved", expected: ["first-late", "second-late"] },
  ] as const)(
    "uses $routeOrder order when preferred routes answer after the head start",
    ({ routeOrder, expected }) =>
      Effect.gen(function* () {
        const environment = { environmentId: EnvironmentId.make("environment-1"), label: "Host" };
        const firstLate = new BearerConnectionTarget({
          ...environment,
          connectionId: "first-late",
        });
        const secondLate = new BearerConnectionTarget({
          ...environment,
          connectionId: "second-late",
        });
        const stillSilent = new BearerConnectionTarget({
          ...environment,
          connectionId: "still-silent",
        });
        const relay = new RelayConnectionTarget(environment);
        const connection = {
          prepared: { target: secondLate } as PreparedConnection,
          session: {} as RpcSession.RpcSession,
        };
        const attempted: Array<string> = [];

        const fiber = yield* ConnectionDriver.connectOverRoutes(
          {
            target: firstLate,
            profile: Option.none(),
            enabled: true,
            alternateRoutes: [
              { target: secondLate, profile: Option.none() },
              { target: stillSilent, profile: Option.none() },
              { target: relay, profile: Option.none() },
            ],
          },
          (route) => {
            if (route.target === relay)
              return Effect.succeed<ConnectionDriver.RouteCheck>("unchecked");
            if (route.target === firstLate)
              return Effect.sleep("600 millis").pipe(
                Effect.as<ConnectionDriver.RouteCheck>("answered"),
              );
            if (route.target === secondLate)
              return Effect.sleep("550 millis").pipe(
                Effect.as<ConnectionDriver.RouteCheck>("answered"),
              );
            return Effect.sleep("2500 millis").pipe(
              Effect.as<ConnectionDriver.RouteCheck>("silent"),
            );
          },
          (route) => {
            if (route.target === relay) {
              attempted.push("relay");
              return Effect.sleep("300 millis").pipe(
                Effect.andThen(
                  Effect.fail(
                    new ConnectionTransientError({
                      reason: "transport",
                      detail: "Relay unavailable.",
                    }),
                  ),
                ),
              );
            }
            if (route.target === firstLate) {
              attempted.push("first-late");
              return Effect.fail(
                new ConnectionTransientError({
                  reason: "transport",
                  detail: "First route failed.",
                }),
              );
            }
            attempted.push("second-late");
            return Effect.succeed(connection);
          },
          routeOrder,
        ).pipe(Effect.scoped, Effect.forkChild);

        yield* TestClock.adjust("800 millis");

        const exit = fiber.pollUnsafe();
        expect(exit && Exit.isSuccess(exit) ? exit.value.prepared : undefined).toBe(
          connection.prepared,
        );
        expect(attempted).toEqual(expected);
      }),
  );

  describe("publish-only relay", () => {
    const environment = { environmentId: EnvironmentId.make("environment-1"), label: "Host" };
    const relay = {
      target: new RelayConnectionTarget(environment),
      profile: Option.none(),
      failure: new ConnectionBlockedError({
        reason: "permission",
        hop: "tunnel",
        failureCause: "tunnel_not_enabled",
        detail: "The host only publishes activity.",
      }),
    };
    const unreachable = {
      target: new BearerConnectionTarget({ ...environment, connectionId: "unreachable" }),
      profile: Option.none(),
      failure: new ConnectionTransientError({
        reason: "transport",
        detail: "The host is restarting.",
      }),
    };

    it.effect.each([
      {
        name: "keeps the refusal when relay is the only route",
        primary: relay,
        alternates: [],
        expected: relay.failure,
      },
      {
        name: "allows retries when a direct route cannot reach the host",
        primary: unreachable,
        alternates: [relay],
        expected: unreachable.failure,
      },
    ])("$name", ({ primary, alternates, expected }) =>
      Effect.gen(function* () {
        const routes = [primary, ...alternates];
        const error = yield* ConnectionDriver.connectOverRoutes(
          {
            target: primary.target,
            profile: primary.profile,
            enabled: true,
            alternateRoutes: alternates,
          },
          (route) =>
            Effect.succeed<ConnectionDriver.RouteCheck>(
              route.target === relay.target ? "unchecked" : "silent",
            ),
          (route) => Effect.fail(routes.find(({ target }) => target === route.target)!.failure),
        ).pipe(Effect.scoped, Effect.flip);

        expect(error).toBe(expected);
      }),
    );

    it.effect("still tries a later silent direct route after the first one fails", () =>
      Effect.gen(function* () {
        const usable = new BearerConnectionTarget({ ...environment, connectionId: "usable" });
        const connection = {
          prepared: { target: usable } as PreparedConnection,
          session: {} as RpcSession.RpcSession,
        };
        const lease = yield* ConnectionDriver.connectOverRoutes(
          {
            target: unreachable.target,
            profile: Option.none(),
            enabled: true,
            alternateRoutes: [{ target: usable, profile: Option.none() }, relay],
          },
          (route) =>
            Effect.succeed<ConnectionDriver.RouteCheck>(
              route.target === relay.target ? "unchecked" : "silent",
            ),
          (route) =>
            route.target === usable
              ? Effect.succeed(connection)
              : Effect.fail(route.target === relay.target ? relay.failure : unreachable.failure),
        ).pipe(Effect.scoped);

        expect(lease.prepared).toBe(connection.prepared);
      }),
    );
  });

  describe("direct-header bearer handshake diagnosis", () => {
    const environmentId = EnvironmentId.make("environment-1");
    const target = new BearerConnectionTarget({
      environmentId,
      label: "Mac mini",
      connectionId: "bearer-1",
    });
    const entry: ConnectionCatalogEntry = {
      target,
      profile: Option.none(),
      enabled: true,
      alternateRoutes: [],
    };
    const transportFailure = new ConnectionTransientError({
      reason: "transport",
      detail: "Mac mini could not establish a WebSocket connection.",
      hop: "server",
      via: "direct",
    });

    const makeDriverLayer = (input: {
      readonly socketHeaders?: Readonly<Record<string, string>>;
      readonly fetchResponse: () => Promise<Response>;
    }) => {
      const fetchCalls: Array<string> = [];
      const prepared: PreparedConnection = {
        environmentId,
        label: "Mac mini",
        httpBaseUrl: "https://host.example.test",
        socketUrl: "wss://host.example.test/ws",
        ...(input.socketHeaders ? { socketHeaders: input.socketHeaders } : {}),
        httpAuthorization: { _tag: "Bearer", token: "legacy-bearer-token" },
        target,
      };
      const layer = ConnectionDriver.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ConnectionResolver.ConnectionResolver, {
              prepare: () => Effect.succeed(prepared),
              prepareForUpdate: () => Effect.die("unused"),
            }),
            Layer.succeed(RpcSession.RpcSessionFactory, {
              connect: () =>
                Effect.succeed({
                  ready: Effect.fail(transportFailure),
                } as unknown as RpcSession.RpcSession),
            }),
            makeTestAuthorizationLayer(),
          ).pipe(
            Layer.provideMerge(
              FetchHttpClient.layer.pipe(
                Layer.provide(
                  Layer.succeed(FetchHttpClient.Fetch, (url) => {
                    fetchCalls.push(String(url));
                    return input.fetchResponse();
                  }),
                ),
              ),
            ),
          ),
        ),
      );
      return { layer, fetchCalls };
    };

    it.effect.each([
      { credentialFailureReason: "session_expired", expectedCause: "session_expired" },
      { credentialFailureReason: "session_revoked", expectedCause: "session_revoked" },
    ] as const)(
      "probes /api/auth/websocket-ticket/rpc on direct-header bearer handshake failure ($credentialFailureReason)",
      ({ credentialFailureReason, expectedCause }) =>
        Effect.gen(function* () {
          const { layer, fetchCalls } = makeDriverLayer({
            socketHeaders: { authorization: "Bearer legacy-bearer-token" },
            fetchResponse: () =>
              Promise.resolve(
                Response.json(
                  {
                    _tag: "EnvironmentAuthInvalidError",
                    code: "auth_invalid",
                    reason: "invalid_credential",
                    credentialFailureReason,
                    traceId: `trace-${credentialFailureReason}`,
                  },
                  { status: 401 },
                ),
              ),
          });

          const error = yield* Effect.gen(function* () {
            const driver = yield* ConnectionDriver.ConnectionDriver;
            return yield* driver.connect(entry, () => Effect.void);
          }).pipe(Effect.scoped, Effect.provide(layer), Effect.flip);

          expect(error).toMatchObject({
            _tag: "ConnectionBlockedError",
            reason: "authentication",
            failureCause: expectedCause,
            hop: "server",
            via: "direct",
            traceId: `trace-${credentialFailureReason}`,
          });
          expect(fetchCalls).toEqual(["https://host.example.test/api/auth/websocket-ticket/rpc"]);
        }),
    );

    it.effect(
      "keeps the transport error when the bearer credential is still valid on the probe",
      () =>
        Effect.gen(function* () {
          const { layer, fetchCalls } = makeDriverLayer({
            socketHeaders: { authorization: "Bearer legacy-bearer-token" },
            fetchResponse: () =>
              Promise.resolve(
                Response.json({
                  ticket: "still-valid-ticket",
                  expiresAt: "2026-06-06T01:00:00.000Z",
                }),
              ),
          });

          const error = yield* Effect.gen(function* () {
            const driver = yield* ConnectionDriver.ConnectionDriver;
            return yield* driver.connect(entry, () => Effect.void);
          }).pipe(Effect.scoped, Effect.provide(layer), Effect.flip);

          expect(error).toBe(transportFailure);
          expect(fetchCalls).toEqual(["https://host.example.test/api/auth/websocket-ticket/rpc"]);
        }),
    );

    it.effect("does not probe on transport failure when socketHeaders are absent", () =>
      Effect.gen(function* () {
        const { layer, fetchCalls } = makeDriverLayer({
          fetchResponse: () => Promise.reject(new Error("unexpected probe")),
        });

        const error = yield* Effect.gen(function* () {
          const driver = yield* ConnectionDriver.ConnectionDriver;
          return yield* driver.connect(entry, () => Effect.void);
        }).pipe(Effect.scoped, Effect.provide(layer), Effect.flip);

        expect(error).toBe(transportFailure);
        expect(fetchCalls).toEqual([]);
      }),
    );

    it.effect("probes unreachable routes without emitting failed descriptor or HTTP spans", () =>
      Effect.gen(function* () {
        const spans: Array<Tracer.NativeSpan> = [];
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        const hangingFetch: typeof fetch = (_input, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        const fiber = yield* probeRemoteEnvironmentDescriptor({
          httpBaseUrl: "http://192.168.31.58:3773",
          timeoutMs: 2_500,
        }).pipe(
          Effect.provide(
            FetchHttpClient.layer.pipe(
              Layer.provide(Layer.succeed(FetchHttpClient.Fetch, hangingFetch)),
            ),
          ),
          Effect.withTracer(tracer),
          Effect.forkChild,
        );

        yield* TestClock.adjust("2500 millis");
        const result = yield* Fiber.await(fiber);
        expect(Exit.isSuccess(result) && Option.isNone(result.value)).toBe(true);
        expect(
          spans.filter((span) => span.status._tag === "Ended" && Exit.isFailure(span.status.exit)),
        ).toEqual([]);
        expect(
          spans.some(
            (span) => span.name === "clientRuntime.environment.fetchRemoteEnvironmentDescriptor",
          ),
        ).toBe(false);
      }),
    );
  });
});
