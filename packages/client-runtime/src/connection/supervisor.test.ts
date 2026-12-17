import {
  EnvironmentId,
  WS_METHODS,
  type ServerConfig,
  type ServerConfigStreamEvent,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { ConnectionCatalogEntry, ConnectionRoute } from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionDriver from "./driver.ts";
import { BearerConnectionProfile } from "./catalog.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  type ConnectionAttemptError,
  type ConnectionTarget,
  type NetworkStatus,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "./model.ts";
import * as RpcSession from "../rpc/session.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionWakeups from "./wakeups.ts";
import {
  connectionRouteId,
  discoveredRoutes,
  entryWithRoutes,
  mergeLearnedRoutes,
} from "./routes.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const RELAY_TARGET = new RelayConnectionTarget({
  environmentId: TARGET.environmentId,
  label: TARGET.label,
});

const PREPARED_CONNECTION: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: "wss://environment.example.test/ws",
  httpAuthorization: null,
  target: TARGET,
};

const TEST_RPC_CLIENT = {} as WsRpcProtocolClient;

const LAN_TARGET = new BearerConnectionTarget({
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  connectionId: "bearer:lan",
});
const LAN_ROUTE = {
  target: LAN_TARGET,
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId: LAN_TARGET.connectionId,
      environmentId: TARGET.environmentId,
      label: TARGET.label,
      httpBaseUrl: "http://192.168.1.10:3773/",
      wsBaseUrl: "ws://192.168.1.10:3773/",
    }),
  ),
} satisfies ConnectionRoute;
const LAN_THEN_RELAY_ENTRY: ConnectionCatalogEntry = {
  target: LAN_ROUTE.target,
  profile: LAN_ROUTE.profile,
  alternateRoutes: [{ target: RELAY_TARGET, profile: Option.none() }],
  enabled: true,
};

const LAN_ENTRY: ConnectionCatalogEntry = {
  target: LAN_ROUTE.target,
  profile: LAN_ROUTE.profile,
  enabled: true,
};

function preparedFor(target: ConnectionTarget): PreparedConnection {
  return { ...PREPARED_CONNECTION, target };
}

function transient(message = "Connection failed.") {
  return new ConnectionTransientError({
    reason: "transport",
    detail: message,
  });
}

function blocked(message = "Authentication required.") {
  return new ConnectionBlockedError({
    reason: "authentication",
    detail: message,
  });
}

function awaitState(
  state: SubscriptionRef.SubscriptionRef<SupervisorConnectionState>,
  predicate: (value: SupervisorConnectionState) => boolean,
) {
  return SubscriptionRef.changes(state).pipe(
    Stream.filter(predicate),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
}

const makeHarness = Effect.fn("TestConnectionHarness.make")(function* (options?: {
  readonly networkStatus?: NetworkStatus;
  readonly prepare?: (
    attempt: number,
    target: ConnectionTarget,
  ) => Effect.Effect<PreparedConnection, ConnectionAttemptError>;
  readonly ready?: (attempt: number) => Effect.Effect<void, ConnectionAttemptError>;
  readonly release?: (attempt: number) => Effect.Effect<void>;
  readonly probe?: (attempt: number) => Effect.Effect<void, ConnectionAttemptError>;
  readonly configEvents?: Stream.Stream<ServerConfigStreamEvent> | undefined;
  readonly initialConfig?: (attempt: number) => Effect.Effect<ServerConfig, ConnectionAttemptError>;
  readonly serverGetConfig?: (
    attempt: number,
  ) => Effect.Effect<ServerConfig, ConnectionAttemptError>;
  readonly checkRoute?: (route: ConnectionRoute) => Effect.Effect<ConnectionDriver.RouteCheck>;
  readonly checkHost?: (prepared: PreparedConnection) => Effect.Effect<ConnectionDriver.RouteCheck>;
  readonly preflight?: (route: ConnectionRoute) => Effect.Effect<ConnectionDriver.RoutePreflight>;
  readonly inboundFrames?: Effect.Effect<number>;
  readonly awaitingReply?: (attempt: number) => Effect.Effect<boolean>;
}) {
  const networkStatus = yield* SubscriptionRef.make<NetworkStatus>(
    options?.networkStatus ?? "online",
  );
  const prepareCount = yield* Ref.make(0);
  const sessionCount = yield* Ref.make(0);
  const releaseCount = yield* Ref.make(0);
  const wakeups = yield* SubscriptionRef.make<{
    readonly sequence: number;
    readonly reason: ConnectionWakeups.ConnectionWakeup;
  }>({
    sequence: 0,
    reason: "application-active",
  });
  const closedSessions = yield* Ref.make<
    ReadonlyArray<Deferred.Deferred<never, ConnectionTransientError>>
  >([]);

  const connectivity = Connectivity.Connectivity.of({
    status: SubscriptionRef.get(networkStatus),
    changes: SubscriptionRef.changes(networkStatus),
  });

  const prepare = Effect.fn("TestConnectionDriver.prepare")(function* (target: ConnectionTarget) {
    const attempt = yield* Ref.updateAndGet(prepareCount, (count) => count + 1);
    if (options?.prepare) {
      return yield* options.prepare(attempt, target);
    }
    return PREPARED_CONNECTION;
  });

  const checkRoute = (route: ConnectionRoute) =>
    options?.checkRoute?.(route) ?? Effect.succeed<ConnectionDriver.RouteCheck>("unchecked");

  const connectRoute = Effect.fn("TestConnectionDriver.connectRoute")(function* (
    target: ConnectionTarget,
    reportProgress: (progress: ConnectionDriver.ConnectionDriverProgress) => Effect.Effect<void>,
  ) {
    yield* reportProgress({ stage: "preparing" });
    const prepared = yield* prepare(target);
    yield* reportProgress({ stage: "opening", prepared });

    const attempt = yield* Ref.updateAndGet(sessionCount, (count) => count + 1);
    const closed = yield* Deferred.make<never, ConnectionTransientError>();
    yield* Ref.update(closedSessions, (sessions) => [...sessions, closed]);

    const session = yield* Effect.acquireRelease(
      Effect.succeed({
        client: options?.serverGetConfig
          ? ({
              [WS_METHODS.serverGetConfig]: () => options.serverGetConfig!(attempt),
            } as unknown as WsRpcProtocolClient)
          : TEST_RPC_CLIENT,
        initialConfig:
          options?.initialConfig?.(attempt) ??
          Effect.die(new Error("Initial config is not used by supervisor tests.")),
        subscribeServerConfig: () =>
          options?.configEvents ??
          Stream.fromEffect(
            (options?.initialConfig?.(attempt) ?? Effect.never).pipe(Effect.orDie),
          ).pipe(
            Stream.map((config) => ({ version: 1 as const, type: "snapshot" as const, config })),
          ),
        ready: options?.ready?.(attempt) ?? Effect.void,
        probe: options?.probe?.(attempt) ?? Effect.void,
        inboundFrames: options?.inboundFrames ?? Effect.succeed(0),
        awaitingReply: options?.awaitingReply?.(attempt) ?? Effect.succeed(false),
        closed: Deferred.await(closed),
      } satisfies RpcSession.RpcSession),
      () =>
        Ref.update(releaseCount, (count) => count + 1).pipe(
          Effect.andThen(options?.release?.(attempt) ?? Effect.void),
        ),
    );

    yield* reportProgress({ stage: "synchronizing", prepared });
    yield* session.ready;
    return { prepared, session } satisfies ConnectionDriver.RouteConnection;
  });

  const connect = Effect.fn("TestConnectionDriver.connect")(function* (
    entry: ConnectionCatalogEntry,
    reportProgress: (progress: ConnectionDriver.ConnectionDriverProgress) => Effect.Effect<void>,
  ) {
    yield* reportProgress({ stage: "preparing" });
    return yield* ConnectionDriver.connectOverRoutes(entry, checkRoute, (route) =>
      connectRoute(route.target, reportProgress),
    );
  });

  const layerDependencies = Layer.mergeAll(
    Layer.succeed(Random.Random, {
      nextDoubleUnsafe: () => 1 - Number.EPSILON,
      nextIntUnsafe: () => 0,
    }),
    Layer.succeed(Connectivity.Connectivity, connectivity),
    Layer.succeed(
      ConnectionWakeups.ConnectionWakeups,
      ConnectionWakeups.ConnectionWakeups.of({
        changes: SubscriptionRef.changes(wakeups).pipe(
          Stream.drop(1),
          Stream.map((event) => event.reason),
        ),
      }),
    ),
    Layer.succeed(
      ConnectionDriver.ConnectionDriver,
      ConnectionDriver.ConnectionDriver.of({
        mintLanCredential: () => Effect.die("Unexpected LAN credential mint."),
        connect,
        preflight: (_entry, route) =>
          options?.preflight?.(route) ??
          checkRoute(route).pipe(
            Effect.map((check): ConnectionDriver.RoutePreflight =>
              check === "answered" ? "ready" : check,
            ),
          ),
        checkHost: (prepared) =>
          options?.checkHost?.(prepared) ??
          Effect.succeed<ConnectionDriver.RouteCheck>("unchecked"),
      }),
    ),
  );

  return {
    dependencies: layerDependencies,
    prepareCount,
    sessionCount,
    releaseCount,
    setNetworkStatus: (status: NetworkStatus) => SubscriptionRef.set(networkStatus, status),
    wake: (reason: ConnectionWakeups.ConnectionWakeup) =>
      SubscriptionRef.update(wakeups, (event) => ({
        sequence: event.sequence + 1,
        reason,
      })),
    closeLatestSession: Effect.fn("TestConnectionHarness.closeLatestSession")(function* (
      exit: Exit.Exit<never, ConnectionTransientError> = Exit.fail(transient("Session closed.")),
    ) {
      const sessions = yield* Ref.get(closedSessions);
      const latest = sessions.at(-1);
      if (latest) {
        yield* Deferred.done(latest, exit);
      }
    }),
  };
});

describe("EnvironmentSupervisor routes", () => {
  it.effect("reports rejected pairing instead of timeouts on routes sharing that pairing", () =>
    Effect.gen(function* () {
      const routes = mergeLearnedRoutes({
        entry: LAN_ENTRY,
        activeRoute: LAN_ROUTE,
        reported: [{ kind: "lan", httpBaseUrl: "http://192.168.234.1:3773" }],
        allowInsecure: true,
      })!;
      const attempted: string[] = [];
      const harness = yield* makeHarness({
        checkRoute: () => Effect.succeed("answered"),
        prepare: (_attempt, target) => {
          const id = connectionRouteId(target);
          attempted.push(id);
          return Effect.fail(
            id === LAN_TARGET.connectionId
              ? blocked("The environment credential is invalid. Pair again.")
              : transient("Thunderbolt address timed out."),
          );
        },
      });
      const supervisor = yield* EnvironmentSupervisor.make(entryWithRoutes(LAN_ENTRY, routes), {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      const state = yield* awaitState(
        supervisor.state,
        (value) => value.phase === "blocked" || value.phase === "backoff",
      );
      expect(attempted).toHaveLength(2);
      expect(state.phase).toBe("blocked");
      expect(state.lastFailure?.detail).toBe("The environment credential is invalid. Pair again.");
    }),
  );

  it.effect("ignores a discovered route removed while its preflight is pending", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const checked = yield* Deferred.make<void>();
      const probed = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          Effect.succeed(
            route.discovery
              ? "answered"
              : route.target._tag === "RelayConnectionTarget"
                ? "unchecked"
                : "silent",
          ),
        preflight: (route) =>
          route.discovery
            ? Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(finish)),
                Effect.andThen(Deferred.succeed(checked, undefined)),
                Effect.as("ready"),
              )
            : Effect.succeed("silent"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
        probe: () => Deferred.succeed(probed, undefined).pipe(Effect.asVoid),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* supervisor.setDiscoveredRoutes(
        discoveredRoutes(LAN_THEN_RELAY_ENTRY, ["http://192.168.1.22:3773/"]),
      );
      yield* Deferred.await(started);
      yield* supervisor.setDiscoveredRoutes([]);
      yield* Deferred.succeed(finish, undefined);
      yield* Deferred.await(checked);
      yield* supervisor.retryNow;
      yield* Deferred.await(probed);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
        "RelayConnectionTarget",
      );
    }),
  );

  it.effect("keeps upgrading after the active discovered LAN route is withdrawn", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          Effect.succeed(
            route.discovery
              ? "answered"
              : route.target._tag === "RelayConnectionTarget"
                ? "unchecked"
                : "silent",
          ),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
        "RelayConnectionTarget",
      );
      const candidates = discoveredRoutes(LAN_THEN_RELAY_ENTRY, ["http://192.168.1.22:3773/"]);
      yield* supervisor.setDiscoveredRoutes(candidates);
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(
        connectionRouteId(
          Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target,
        ),
      ).toBe(`learned:${TARGET.environmentId}:http://192.168.1.22:3773@bearer:lan`);
      yield* supervisor.setDiscoveredRoutes([]);
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connected");
      yield* supervisor.setDiscoveredRoutes(
        discoveredRoutes(LAN_THEN_RELAY_ENTRY, ["http://192.168.1.23:3773/"]),
      );
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 3,
      );
      expect(
        connectionRouteId(
          Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target,
        ),
      ).toBe(`learned:${TARGET.environmentId}:http://192.168.1.23:3773@bearer:lan`);
      expect(yield* Ref.get(harness.releaseCount)).toBe(2);
    }),
  );

  it.effect("prefers an answering T3 Connect route over a plain HTTP LAN credential", () =>
    Effect.gen(function* () {
      const tailnetTarget = new BearerConnectionTarget({
        environmentId: TARGET.environmentId,
        label: TARGET.label,
        connectionId: "tailnet",
      });
      const tailnetRoute: ConnectionRoute = {
        target: tailnetTarget,
        profile: Option.some(
          new BearerConnectionProfile({
            connectionId: "tailnet",
            environmentId: TARGET.environmentId,
            label: TARGET.label,
            httpBaseUrl: "https://desk.tail1234.ts.net/",
            wsBaseUrl: "wss://desk.tail1234.ts.net/",
          }),
        ),
      };
      const relayRoute: ConnectionRoute = { target: RELAY_TARGET, profile: Option.none() };
      const saved = entryWithRoutes(
        { target: tailnetTarget, profile: tailnetRoute.profile, enabled: true },
        [tailnetRoute, relayRoute],
      );
      const merged = mergeLearnedRoutes({
        entry: saved,
        activeRoute: tailnetRoute,
        reported: [{ kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" }],
        allowInsecure: true,
        lanCredential: true,
      });
      const entry = entryWithRoutes(saved, merged!);
      const harness = yield* makeHarness({
        checkRoute: (route) => {
          if (route.target._tag === "RelayConnectionTarget") return Effect.succeed("answered");
          const profile = Option.getOrNull(route.profile);
          const http = profile?._tag === "BearerConnectionProfile" ? profile.httpBaseUrl : "";
          return Effect.succeed(http.startsWith("https:") ? "silent" : "answered");
        },
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(entry, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
        "RelayConnectionTarget",
      );
    }),
  );
});
