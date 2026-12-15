import {
  AuthStandardClientScopes,
  EnvironmentId,
  WS_METHODS,
  type ServerConfig,
  type ServerConfigStreamEvent,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { RelayClientTracer } from "@t3tools/shared/relayTracing";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Clock from "effect/Clock";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import * as TokenStore from "../authorization/tokenStore.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import * as RpcHttp from "../rpc/http.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import { fetchEnvironmentSessionState } from "../state/session.ts";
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
  SshConnectionTarget,
  type ConnectionAttemptError,
  type ConnectionTarget,
  type NetworkStatus,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "./model.ts";
import * as RpcSession from "../rpc/session.ts";
import { presentConnectionState } from "./presentation.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionWakeups from "./wakeups.ts";
import { connectionRouteId, entryWithRoutes, isLearned, mergeLearnedRoutes } from "./routes.ts";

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

const TARGET_ENTRY: ConnectionCatalogEntry = {
  target: TARGET,
  profile: Option.none(),
  enabled: true,
};

const RELAY_ENTRY: ConnectionCatalogEntry = {
  target: RELAY_TARGET,
  profile: Option.none(),
  enabled: true,
};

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

const SSH_ENTRY: ConnectionCatalogEntry = {
  target: new SshConnectionTarget({
    environmentId: TARGET.environmentId,
    label: TARGET.label,
    connectionId: "ssh-connection",
  }),
  profile: Option.none(),
  enabled: true,
};

const LAN_ENTRY: ConnectionCatalogEntry = {
  target: LAN_ROUTE.target,
  profile: LAN_ROUTE.profile,
  enabled: true,
};

const PROBE_CAPABLE_CONFIG = {
  environment: { capabilities: { connectionProbe: true } },
} as ServerConfig;

function preparedFor(target: ConnectionTarget): PreparedConnection {
  return { ...PREPARED_CONNECTION, target };
}

// After a mobile resume the second connect is the replacement. Failing it
// leaves the probe and the socket check to decide.
const failingReplacement = (attempt: number, target: ConnectionTarget) =>
  attempt === 2
    ? Effect.fail(transient("Replacement failed."))
    : Effect.succeed(preparedFor(target));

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

function hostRefusal() {
  return new ConnectionBlockedError({
    reason: "authentication",
    detail: "The environment credential is invalid.",
    hop: "server",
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

function recordLogs(logs: Array<unknown>, annotations?: Array<unknown>) {
  return Logger.layer(
    [
      Logger.make(({ message, fiber }) => {
        logs.push(message);
        annotations?.push(fiber.getRef(References.CurrentLogAnnotations));
      }),
    ],
    { mergeWithExisting: false },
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
  readonly awaitRequest?: Effect.Effect<void>;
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
        ...(options?.awaitRequest ? { awaitRequest: options.awaitRequest } : {}),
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
    allowedRouteIds?: ReadonlySet<string>,
  ) {
    yield* reportProgress({ stage: "preparing" });
    return yield* ConnectionDriver.connectOverRoutes(
      entry,
      checkRoute,
      (route) => connectRoute(route.target, reportProgress),
      undefined,
      allowedRouteIds,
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

describe("EnvironmentSupervisor", () => {
  it.effect("does not attempt a connection until it is desired", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY).pipe(
        Effect.provide(harness.dependencies),
      );

      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("available");
      expect(yield* Ref.get(harness.prepareCount)).toBe(0);
    }),
  );

  it.effect("does not let the initial connect signal cancel the first attempt", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY).pipe(
        Effect.provide(harness.dependencies),
      );

      yield* supervisor.connect;
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
    }),
  );

  it.effect("waits while offline and connects immediately when the network returns", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ networkStatus: "offline" });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "offline");
      expect(yield* Ref.get(harness.prepareCount)).toBe(0);

      yield* harness.setNetworkStatus("online");
      const ready = yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      expect(ready).toMatchObject({
        desired: true,
        network: "online",
        phase: "connected",
        attempt: 1,
        generation: 1,
        lastFailure: null,
      });
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
    }),
  );

  it.effect("explicit retry connects while the network still reports offline", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        networkStatus: "offline",
        prepare: () => Effect.sleep("1 second").pipe(Effect.as(PREPARED_CONNECTION)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "offline");
      // The loop wakes on the earlier signal and takes the retry's flag while
      // RetryRequested is still queued, so that signal must not cancel the attempt.
      yield* supervisor.connect;
      yield* supervisor.retryNow;
      yield* TestClock.adjust("1 second");
      const settled = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" || state.phase === "offline",
      );

      expect(settled.phase).toBe("connected");
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
    }),
  );

  it.effect.each([
    { label: "cancels connection setup", retry: false, phase: "offline", sessions: 0 },
  ])("an offline report during setup $label", ({ retry, phase, sessions }) =>
    Effect.gen(function* () {
      const firstAttemptStarted = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        prepare: () =>
          Deferred.succeed(firstAttemptStarted, undefined).pipe(
            Effect.andThen(Effect.sleep("1 second")),
            Effect.as(PREPARED_CONNECTION),
          ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* Deferred.await(firstAttemptStarted);
      if (retry) {
        yield* supervisor.retryNow;
      }
      yield* harness.setNetworkStatus("offline");
      yield* TestClock.adjust("1 second");
      const settled = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" || state.phase === "offline",
      );

      expect(settled.phase).toBe(phase);
      expect(yield* Ref.get(harness.sessionCount)).toBe(sessions);
    }),
  );

  it.effect("connects to the primary environment while the device reports offline", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ networkStatus: "offline" });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      const settled = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" || state.phase === "offline",
      );

      expect(settled).toMatchObject({
        phase: "connected",
        network: "unknown",
        attempt: 1,
        lastFailure: null,
      });
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
    }),
  );

  it.effect("checks back on a pending approval every few seconds instead of backing off", () =>
    Effect.gen(function* () {
      const pending = new ConnectionTransientError({
        reason: "approval-pending",
        detail: "Approve this device on Mac mini. It shows code K7QM-2XFD.",
      });
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          Effect.fail(attempt <= 8 ? pending : transient("Relay connection timed out.")),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      for (let attempt = 1; attempt <= 8; attempt++) {
        const waiting = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "backoff" && state.attempt === attempt,
        );
        expect((waiting.retryAt ?? 0) - (yield* Clock.currentTimeMillis)).toBe(4_000);
        yield* TestClock.adjust("4 seconds");
      }
      // The waits do not count toward backoff, so an outage right after starts at the bottom.
      const failed = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 9,
      );
      expect((failed.retryAt ?? 0) - (yield* Clock.currentTimeMillis)).toBeLessThanOrEqual(2_000);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("converts unexpected driver defects into retryable failures", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1
            ? Effect.die(new Error("Native transport defect."))
            : Effect.succeed(PREPARED_CONNECTION),
      });
      const logs: unknown[] = [];
      const annotations: unknown[] = [];
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(Layer.merge(harness.dependencies, recordLogs(logs, annotations))));

      const failed = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      expect(failed).toMatchObject({
        lastFailure: {
          _tag: "ConnectionTransientError",
          reason: "transport",
          message: "Test environment connection failed unexpectedly.",
        },
      });
      expect(logs).toEqual([["Connection attempt failed with an unexpected defect."]]);
      expect(annotations).toMatchObject([
        { "environment.id": RELAY_TARGET.environmentId, errorName: "Error" },
      ]);

      yield* TestClock.adjust("3 seconds");
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("explicit retry interrupts the current backoff", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1 ? Effect.fail(transient()) : Effect.succeed(PREPARED_CONNECTION),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      yield* supervisor.retryNow;
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
    }),
  );

  it.effect("a network change during failed setup shortens one wait and preserves backoff", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: () => Effect.sleep("100 millis").pipe(Effect.andThen(Effect.fail(transient()))),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      // The harness draws the maximum jitter. Even repeated wakes during setup
      // must leave the third failure on its original rung.
      for (const [index, delay] of [2_000, 2_000, 8_000].entries()) {
        if (index > 0) yield* harness.wake("network-changed");
        yield* TestClock.adjust("100 millis");
        const state = yield* SubscriptionRef.get(supervisor.state);
        expect(state).toMatchObject({
          phase: "backoff",
          attempt: index + 1,
          retryAt: (yield* Clock.currentTimeMillis) + delay,
        });
        yield* TestClock.adjust(delay);
      }
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each([{ label: "fails", cause: Cause.fail(blocked()) }])(
    "keeps a blocked host that $label idle until an external signal requests another attempt",
    ({ cause }) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const driver = yield* ConnectionDriver.ConnectionDriver.pipe(
          Effect.provide(harness.dependencies),
        );
        const connects = yield* Ref.make(0);
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          // The driver keeps only the typed error of a failed route, so the cause is mixed here.
          Effect.provideService(ConnectionDriver.ConnectionDriver, {
            ...driver,
            connect: (entry, reportProgress) =>
              Ref.updateAndGet(connects, (count) => count + 1).pipe(
                Effect.flatMap((count) =>
                  count === 1 ? Effect.failCause(cause) : driver.connect(entry, reportProgress),
                ),
              ),
          }),
          Effect.provide(harness.dependencies),
        );

        const failed = yield* awaitState(supervisor.state, (state) => state.lastFailure !== null);
        expect(failed).toMatchObject({
          phase: "blocked",
          lastFailure: { _tag: "ConnectionBlockedError", detail: "Authentication required." },
        });
        yield* TestClock.adjust("1 hour");
        expect(yield* Ref.get(connects)).toBe(1);

        yield* supervisor.retryNow;
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        expect(yield* Ref.get(connects)).toBe(2);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("retries a blocked connection when platform credentials change", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1 ? Effect.fail(blocked()) : Effect.succeed(PREPARED_CONNECTION),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "blocked");
      yield* harness.wake("credentials-changed");
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
    }),
  );

  it.effect("does not let platform wakeups reset an in-flight attempt", () =>
    Effect.gen(function* () {
      const firstAttemptStarted = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        prepare: () =>
          Deferred.succeed(firstAttemptStarted, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* Deferred.await(firstAttemptStarted);
      yield* Effect.all(
        [
          harness.wake("credentials-changed"),
          harness.wake("application-active"),
          harness.wake("credentials-changed"),
        ],
        { concurrency: "unbounded" },
      );
      yield* Effect.yieldNow;

      expect(yield* Ref.get(harness.prepareCount)).toBe(1);

      yield* TestClock.adjust("15 seconds");
      const retrying = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );

      expect(retrying).toMatchObject({
        lastFailure: {
          _tag: "ConnectionTransientError",
          reason: "timeout",
          message: "Test environment did not respond during connection setup.",
        },
      });
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
      expect(yield* Ref.get(harness.sessionCount)).toBe(0);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("reports a slow SSH preparation failure instead of the setup timeout", () =>
    Effect.gen(function* () {
      const preparationFailure = new ConnectionTransientError({
        reason: "remote-unavailable",
        detail:
          "Could not prepare the SSH environment: curl: (28) Operation timed out after 240003 milliseconds",
      });
      const harness = yield* makeHarness({
        prepare: () =>
          Effect.sleep("4 minutes").pipe(Effect.andThen(Effect.fail(preparationFailure))),
      });
      const supervisor = yield* EnvironmentSupervisor.make(SSH_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connecting" && state.stage === "preparing",
      );
      const firstFailure = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff",
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("4 minutes");

      expect(yield* Fiber.join(firstFailure)).toMatchObject({
        attempt: 1,
        lastFailure: {
          _tag: "ConnectionTransientError",
          reason: "remote-unavailable",
          message: preparationFailure.message,
        },
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("times out an SSH route that stops answering after a slow preparation", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: () => Effect.sleep("4 minutes").pipe(Effect.as(PREPARED_CONNECTION)),
        ready: () => Effect.never,
      });
      const supervisor = yield* EnvironmentSupervisor.make(SSH_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connecting" && state.stage === "preparing",
      );
      yield* TestClock.adjust("4 minutes");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connecting" && state.stage === "synchronizing",
      );
      const firstFailure = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff",
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("90 seconds");

      expect(yield* Fiber.join(firstFailure)).toMatchObject({
        attempt: 1,
        lastFailure: {
          _tag: "ConnectionTransientError",
          reason: "timeout",
          message: "Test environment did not respond during connection setup.",
        },
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("treats an involuntary session close as transient and reconnects", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.closeLatestSession();
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      expect(Option.isNone(yield* SubscriptionRef.get(supervisor.prepared))).toBe(true);

      yield* TestClock.adjust("250 millis");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );

      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      expect(Option.isSome(yield* SubscriptionRef.get(supervisor.prepared))).toBe(true);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("publishes each step of a reconnect once", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      const states = yield* SubscriptionRef.changes(supervisor.state).pipe(
        Stream.takeUntil((state) => state.phase === "connected" && state.generation === 2),
        Stream.map((state) => [state.phase, state.stage]),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );
      // Ends at the lease the disconnect below clears, which every version publishes.
      let cleared = 0;
      const leases = yield* SubscriptionRef.changes(supervisor.prepared).pipe(
        Stream.takeUntil((prepared) => Option.isNone(prepared) && ++cleared === 2),
        Stream.map(Option.isSome),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );

      yield* harness.closeLatestSession();
      yield* TestClock.adjust("250 millis");
      expect(yield* Fiber.join(states)).toEqual([
        ["connected", null],
        ["backoff", null],
        ["connecting", "preparing"],
        ["connecting", "opening"],
        ["connecting", "synchronizing"],
        ["connected", null],
      ]);

      yield* supervisor.disconnect;
      expect(yield* Fiber.join(leases)).toEqual([true, false, true, false]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("does not report a session lost while suspended as a failed connection", () =>
    Effect.gen(function* () {
      const allowReconnect = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 2
            ? Deferred.await(allowReconnect).pipe(Effect.as(PREPARED_CONNECTION))
            : Effect.succeed(PREPARED_CONNECTION),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      // The OS killed the socket while the app was suspended; its close arrives
      // before the app reports it is active again.
      yield* harness.closeLatestSession();
      const waiting = yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      expect(presentConnectionState(waiting)).toEqual({
        phase: "reconnecting",
        error: null,
        traceId: null,
      });

      yield* harness.wake("application-active");
      const replacing = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connecting" && state.stage === "preparing",
      );
      expect(presentConnectionState(replacing).error).toBeNull();

      yield* Deferred.succeed(allowReconnect, undefined);
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("probes the active session without reconnecting on application activation", () =>
    Effect.gen(function* () {
      const probeCount = yield* Ref.make(0);
      const probeCalled = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        probe: () =>
          Ref.update(probeCount, (count) => count + 1).pipe(
            Effect.andThen(Deferred.succeed(probeCalled, undefined)),
          ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active");
      yield* Deferred.await(probeCalled);

      expect(yield* Ref.get(probeCount)).toBe(1);
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connected");
    }),
  );

  it.effect("keeps a live mobile session after a long background resume", () =>
    Effect.gen(function* () {
      const probeCount = yield* Ref.make(0);
      const harness = yield* makeHarness({
        probe: () => Ref.update(probeCount, (count) => count + 1),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active-long");
      yield* TestClock.adjust("5 seconds");

      expect(yield* Ref.get(probeCount)).toBe(1);
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      // Thread lists wait for this answer before they count the socket as current.
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        generation: 1,
        confirmedResumes: 1,
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  const makeSilentSocketHarness = (options?: {
    readonly probe?: (attempt: number) => Effect.Effect<void, ConnectionAttemptError>;
    readonly checkHost?: (check: number) => ConnectionDriver.RouteCheck;
    readonly awaitRequest?: Effect.Effect<void>;
    readonly awaitingReply?: (attempt: number) => boolean;
    readonly replacement?: "fails";
  }) =>
    Effect.gen(function* () {
      const hostChecks = yield* Ref.make<ReadonlyArray<string>>([]);
      const harness = yield* makeHarness({
        prepare:
          options?.replacement === "fails"
            ? failingReplacement
            : (_attempt, target) => Effect.succeed(preparedFor(target)),
        initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
        probe: options?.probe ?? ((attempt) => (attempt === 1 ? Effect.never : Effect.void)),
        // The first socket is the silent one, so what was sent on it stays unanswered.
        awaitingReply: (attempt) =>
          Effect.succeed(options?.awaitingReply?.(attempt) ?? attempt === 1),
        checkHost: (prepared) =>
          Ref.updateAndGet(hostChecks, (checks) => [...checks, prepared.target._tag]).pipe(
            Effect.map((checks) => options?.checkHost?.(checks.length) ?? "answered"),
          ),
      });
      return { ...harness, hostChecks };
    });

  it.effect.each(["application-active-probe"] as const)(
    "replaces a LAN socket that stays silent while its host answers afresh (%s)",
    (wakeup) =>
      Effect.gen(function* () {
        const harness = yield* makeSilentSocketHarness({ replacement: "fails" });
        const supervisor = yield* EnvironmentSupervisor.make(LAN_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        yield* harness.wake(wakeup);
        yield* TestClock.adjust("499 millis");
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);

        yield* TestClock.adjust("1 millis");
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        // The replacement's own check, then the socket check's.
        expect(yield* Ref.get(harness.hostChecks)).toEqual([
          "BearerConnectionTarget",
          "BearerConnectionTarget",
        ]);
        expect(yield* Ref.get(harness.releaseCount)).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["silent", "timeout", "recovered", "frame", "failed"] as const)(
    "races a stalled direct request against a synchronized relay (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const frames = yield* Ref.make(0);
        const checks = yield* Ref.make(0);
        const request = yield* Deferred.make<void>();
        const samples = yield* Ref.make(0);
        const synchronized = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          prepare: (attempt, target) =>
            scenario === "failed" && attempt > 1
              ? Effect.fail(transient("All routes are down."))
              : Effect.succeed(preparedFor(target)),
          initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
          probe: () => (scenario === "recovered" ? Effect.sleep("625 millis") : Effect.never),
          inboundFrames: Ref.get(frames),
          awaitRequest: Deferred.await(request),
          awaitingReply: (attempt) =>
            Ref.update(samples, (n) => n + 1).pipe(Effect.as(attempt === 1)),
          checkHost: () =>
            Ref.updateAndGet(checks, (count) => count + 1).pipe(
              Effect.flatMap((count) =>
                scenario === "timeout"
                  ? Effect.never
                  : Effect.succeed<ConnectionDriver.RouteCheck>(
                      scenario === "recovered" && count > 1 ? "answered" : "silent",
                    ),
              ),
            ),
          ready: (attempt) =>
            attempt === 2 && scenario === "frame" ? Deferred.await(synchronized) : Effect.void,
        });
        const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        yield* TestClock.adjust("10 seconds");
        expect(yield* Ref.get(checks)).toBe(0);

        expect(yield* Ref.get(samples)).toBe(0);
        yield* Deferred.succeed(request, undefined);
        yield* TestClock.adjust("1400 millis");
        if (scenario === "frame") {
          expect(yield* Ref.get(harness.sessionCount)).toBe(2);
          yield* Ref.update(frames, (count) => count + 1);
          yield* Deferred.succeed(synchronized, undefined);
        }
        yield* TestClock.adjust("600 millis");
        const switched = scenario === "silent" || scenario === "timeout";
        expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target).toEqual(
          switched ? RELAY_TARGET : LAN_ROUTE.target,
        );
        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(switched ? 2 : 1);
        if (scenario === "recovered") {
          expect(yield* Ref.get(checks)).toBe(2);
          expect(yield* Ref.get(harness.prepareCount)).toBe(1);
        }
        if (scenario === "failed") expect(yield* Ref.get(harness.sessionCount)).toBe(1);
        expect(yield* Ref.get(harness.releaseCount)).toBe(switched || scenario === "frame" ? 1 : 0);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("rearms backup detection on a network change while offline", () =>
    Effect.gen(function* () {
      const frames = yield* Ref.make(0);
      const harness = yield* makeHarness({
        prepare: (_, target) => Effect.succeed(preparedFor(target)),
        initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
        inboundFrames: Ref.get(frames),
        probe: () => Effect.never,
        checkHost: () => Effect.never,
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.setNetworkStatus("offline");
      yield* TestClock.adjust("50 millis");
      yield* harness.wake("network-changed");
      yield* TestClock.adjust("200 millis");
      yield* Ref.set(frames, 1);
      yield* TestClock.adjust("900 millis");
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target).toEqual(
        RELAY_TARGET,
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("reconnects directly at the deadline when the host recovers during a slow backup", () =>
    Effect.gen(function* () {
      const hostUp = yield* Ref.make(false);
      const harness = yield* makeHarness({
        prepare: (_, target) =>
          target === RELAY_TARGET ? Effect.never : Effect.succeed(preparedFor(target)),
        initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
        probe: () => Effect.never,
        checkHost: () =>
          Ref.get(hostUp).pipe(
            Effect.map((up): ConnectionDriver.RouteCheck => (up ? "answered" : "silent")),
          ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      const original = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
      yield* harness.wake("network-changed");
      yield* TestClock.adjust("800 millis");
      yield* harness.setNetworkStatus("offline");
      yield* TestClock.adjust("200 millis");
      yield* Ref.set(hostUp, true);
      yield* TestClock.adjust("1 second");
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session))).toBe(original);
      yield* TestClock.adjust("3 seconds");
      expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(2);
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target).toEqual(
        LAN_TARGET,
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps the live session visible when HTTP recovers during backup sync", () =>
    Effect.gen(function* () {
      const checks = yield* Ref.make(0);
      const harness = yield* makeHarness({
        prepare: (_, target) => Effect.succeed(preparedFor(target)),
        initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
        probe: () => Effect.never,
        checkHost: () =>
          Ref.updateAndGet(checks, (n) => n + 1).pipe(
            Effect.map((n): ConnectionDriver.RouteCheck => (n <= 2 ? "silent" : "answered")),
          ),
        ready: (attempt) => (attempt === 2 ? Effect.never : Effect.void),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      const original = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
      yield* harness.wake("network-changed");
      yield* TestClock.adjust("2 seconds");
      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connected");
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session))).toBe(original);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["stalled", "recovered", "closed"] as const)(
    "overlaps the relay dial with the remote silence guard (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const frames = yield* Ref.make(0);
        const harness = yield* makeHarness({
          prepare: (_, target) => Effect.succeed(preparedFor(target)),
          initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
          awaitRequest: Effect.void,
          awaitingReply: (attempt) => Effect.succeed(attempt === 1),
          inboundFrames: Ref.get(frames),
          probe: () => Effect.never,
          checkHost: () => Effect.never,
        });
        const supervisor = yield* EnvironmentSupervisor.make(
          {
            ...LAN_THEN_RELAY_ENTRY,
            profile: Option.some(
              new BearerConnectionProfile({
                connectionId: LAN_TARGET.connectionId,
                environmentId: TARGET.environmentId,
                label: TARGET.label,
                httpBaseUrl: "https://environment.example.test/",
                wsBaseUrl: "wss://environment.example.test/",
              }),
            ),
          },
          { initiallyDesired: true },
        ).pipe(Effect.provide(harness.dependencies));
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        yield* TestClock.adjust("1200 millis");
        expect(yield* Ref.get(harness.sessionCount)).toBe(2);
        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
        if (scenario === "recovered") yield* Ref.update(frames, (n) => n + 1);
        if (scenario === "closed") yield* harness.closeLatestSession();
        yield* TestClock.adjust("1500 millis");
        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
        yield* TestClock.adjust("200 millis");
        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(
          scenario === "stalled" ? 2 : 1,
        );
        expect(yield* Ref.get(harness.releaseCount)).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["early", "late", "down"] as const)(
    "briefly rechecks only the failed primary after handover (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const checks = yield* Ref.make(0);
        const harness = yield* makeHarness({
          prepare: (_, target) => Effect.succeed(preparedFor(target)),
          initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
          probe: () => Effect.never,
          checkHost: () => Effect.never,
          preflight: () =>
            Ref.updateAndGet(checks, (n) => n + 1).pipe(
              Effect.map((n): ConnectionDriver.RoutePreflight =>
                scenario === "early" || (scenario === "late" && n >= 3) ? "ready" : "silent",
              ),
            ),
        });
        const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        yield* harness.wake("network-changed");
        yield* TestClock.adjust("1 second");
        expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target).toEqual(
          RELAY_TARGET,
        );
        yield* TestClock.adjust("8 seconds");
        expect(yield* Ref.get(checks)).toBe(1);
        yield* TestClock.adjust("16 seconds");
        expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target).toEqual(
          scenario === "down" ? RELAY_TARGET : LAN_TARGET,
        );
        if (scenario === "down") {
          yield* TestClock.adjust("96 seconds");
          expect(yield* Ref.get(checks)).toBe(8);
        }
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("gives remote sockets time to recover from a slow HTTP response", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (_, target) => Effect.succeed(preparedFor(target)),
        initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
        probe: () => Effect.sleep("1800 millis"),
        checkHost: () => Effect.sleep("650 millis").pipe(Effect.as("answered" as const)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(
        {
          ...LAN_THEN_RELAY_ENTRY,
          profile: Option.some(
            new BearerConnectionProfile({
              connectionId: LAN_TARGET.connectionId,
              environmentId: TARGET.environmentId,
              label: TARGET.label,
              httpBaseUrl: "https://environment.example.test/",
              wsBaseUrl: "wss://environment.example.test/",
            }),
          ),
        },
        { initiallyDesired: true },
      ).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("network-changed");
      yield* TestClock.adjust("3 seconds");
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
      expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("a failed backup does not block the next resume replacement", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: failingReplacement,
        initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
        probe: () => Effect.never,
        checkHost: () => Effect.succeed("silent"),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("network-changed");
      yield* TestClock.adjust("1 second");
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
      yield* harness.wake("application-active-probe");
      yield* TestClock.adjust("1500 millis");
      expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(2);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("resumes host checks after a failed backup and replaces the dead socket", () =>
    Effect.gen(function* () {
      const checks = yield* Ref.make(0);
      const harness = yield* makeHarness({
        prepare: failingReplacement,
        initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
        probe: () => Effect.never,
        checkHost: () =>
          Ref.updateAndGet(checks, (n) => n + 1).pipe(
            Effect.map((n): ConnectionDriver.RouteCheck => (n <= 2 ? "silent" : "answered")),
          ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(
        {
          ...LAN_THEN_RELAY_ENTRY,
          profile: Option.some(
            new BearerConnectionProfile({
              connectionId: LAN_TARGET.connectionId,
              environmentId: TARGET.environmentId,
              label: TARGET.label,
              httpBaseUrl: "https://environment.example.test/",
              wsBaseUrl: "wss://environment.example.test/",
            }),
          ),
        },
        { initiallyDesired: true },
      ).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("network-changed");
      yield* TestClock.adjust("1 second");
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
      yield* TestClock.adjust("4 seconds");
      expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(2);
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target).toEqual(
        LAN_TARGET,
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("validates a learned HTTP route against a pairing excluded from the dial", () =>
    Effect.gen(function* () {
      const connectionId = "learned:environment-1:http://192.168.1.11:3773@bearer:lan";
      const target = new BearerConnectionTarget({ ...LAN_TARGET, connectionId });
      const learned = {
        target,
        profile: Option.some(
          new BearerConnectionProfile({
            connectionId,
            environmentId: TARGET.environmentId,
            label: TARGET.label,
            learned: true,
            httpBaseUrl: "http://192.168.1.11:3773/",
            wsBaseUrl: "ws://192.168.1.11:3773/",
          }),
        ),
      };
      const attempted: ConnectionTarget[] = [];
      yield* ConnectionDriver.connectOverRoutes(
        { ...LAN_ENTRY, alternateRoutes: [learned] },
        () => Effect.succeed("unchecked" as const),
        (route) => {
          attempted.push(route.target);
          return Effect.fail(transient());
        },
        "responsive",
        new Set([connectionId]),
      ).pipe(Effect.flip);
      expect(attempted).toEqual([target]);
    }),
  );

  it.effect("uses a backup learned while the request monitor was parked", () =>
    Effect.gen(function* () {
      const request = yield* Deferred.make<void>();
      const discover = yield* Deferred.make<void>();
      const learned = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        prepare: (_, target) => Effect.succeed(preparedFor(target)),
        initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
        configEvents: Stream.fromEffect(
          Deferred.await(discover).pipe(
            Effect.as({
              version: 1 as const,
              type: "discoveryUpdated" as const,
              payload: {
                directEndpoints: [
                  { kind: "lan" as const, httpBaseUrl: "http://192.168.1.11:3773/" },
                ],
              },
            }),
          ),
        ).pipe(Stream.ensuring(Deferred.succeed(learned, undefined))),
        probe: () => Effect.never,
        awaitRequest: Deferred.await(request),
        awaitingReply: (attempt) => Effect.succeed(attempt === 1),
        checkHost: () => Effect.never,
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_ENTRY, {
        initiallyDesired: true,
        learnRoutes: () => Effect.succeedSome(LAN_THEN_RELAY_ENTRY),
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* Deferred.succeed(discover, undefined);
      yield* Deferred.await(learned);
      yield* Deferred.succeed(request, undefined);
      yield* TestClock.adjust("2 seconds");
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target).toEqual(
        RELAY_TARGET,
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("discards a backup removed during synchronization", () =>
    Effect.gen(function* () {
      const remove = yield* Deferred.make<void>();
      const removed = yield* Deferred.make<void>();
      const synced = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        prepare: (_, target) => Effect.succeed(preparedFor(target)),
        initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
        configEvents: Stream.fromEffect(
          Deferred.await(remove).pipe(
            Effect.as({
              version: 1 as const,
              type: "discoveryUpdated" as const,
              payload: { directEndpoints: [] },
            }),
          ),
        ).pipe(Stream.ensuring(Deferred.succeed(removed, undefined))),
        probe: () => Effect.never,
        awaitRequest: Effect.void,
        ready: (attempt) => (attempt === 2 ? Deferred.await(synced) : Effect.void),
        awaitingReply: (attempt) => Effect.succeed(attempt === 1),
        checkHost: () => Effect.succeed("silent"),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
        learnRoutes: () => Effect.succeedSome(LAN_ENTRY),
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* TestClock.adjust("1300 millis");
      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      yield* Deferred.succeed(remove, undefined);
      yield* Deferred.await(removed);
      yield* Deferred.succeed(synced, undefined);
      yield* TestClock.adjust("100 millis");
      expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("a resume replaces a dead socket without waiting for its probe to time out", () =>
    Effect.gen(function* () {
      // The socket check gives a remote socket 2.5 seconds, and its probe 15.
      const harness = yield* makeSilentSocketHarness();
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      const phases = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* SubscriptionRef.changes(supervisor.state).pipe(
        Stream.runForEach((state) => Ref.update(phases, (seen) => [...seen, state.phase])),
        Effect.forkScoped,
      );
      const sessions = yield* Ref.make(0);
      yield* SubscriptionRef.changes(supervisor.session).pipe(
        Stream.runForEach((session) =>
          Option.isNone(session) ? Ref.update(sessions, (gaps) => gaps + 1) : Effect.void,
        ),
        Effect.forkScoped,
      );

      yield* harness.wake("application-active-probe");
      yield* TestClock.adjust("149 millis");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);

      yield* TestClock.adjust("1 millis");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      // The session on screen never read as disconnected.
      expect(new Set(yield* Ref.get(phases))).toEqual(new Set(["connected"]));
      expect(yield* Ref.get(sessions)).toBe(0);
      yield* TestClock.adjust("1 millis");
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps a live socket that answers before its replacement connects", () =>
    Effect.gen(function* () {
      const finishClose = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        probe: (attempt) => (attempt === 1 ? Effect.sleep("300 millis") : Effect.void),
        ready: (attempt) => (attempt === 1 ? Effect.void : Effect.sleep("1 second")),
        // Interrupting the config subscription can wait a second for the socket to open.
        release: (attempt) => (attempt === 2 ? Deferred.await(finishClose) : Effect.void),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active-probe");
      yield* TestClock.adjust("300 millis");

      const resumed = yield* SubscriptionRef.get(supervisor.state);
      yield* Deferred.succeed(finishClose, undefined);
      expect(resumed).toMatchObject({ generation: 1, confirmedResumes: 1 });
      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("replaces a remote socket only after 2.5 seconds of silence", () =>
    Effect.gen(function* () {
      const harness = yield* makeSilentSocketHarness({ replacement: "fails" });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active-probe");
      yield* TestClock.adjust("2499 millis");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);

      yield* TestClock.adjust("1 millis");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(yield* Ref.get(harness.hostChecks)).toEqual([
        "RelayConnectionTarget",
        "RelayConnectionTarget",
      ]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  // A socket stalls in the foreground (no wakeup, retry or network
  // change) while its host keeps answering fresh requests.
  it.effect(
    "replaces a tailnet socket that goes silent while connected, before the ping timeout",
    () =>
      Effect.gen(function* () {
        const tailnetTarget = new BearerConnectionTarget({
          environmentId: TARGET.environmentId,
          label: TARGET.label,
          connectionId: "bearer:tailnet",
        });
        const entry: ConnectionCatalogEntry = {
          target: tailnetTarget,
          profile: Option.some(
            new BearerConnectionProfile({
              connectionId: tailnetTarget.connectionId,
              environmentId: TARGET.environmentId,
              label: TARGET.label,
              httpBaseUrl: "http://100.100.1.2:3773/",
              wsBaseUrl: "ws://100.100.1.2:3773/",
              network: "tailscale",
            }),
          ),
          enabled: true,
        };
        const harness = yield* makeSilentSocketHarness();
        const supervisor = yield* EnvironmentSupervisor.make(entry, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        // Well under PING_TIMEOUT (15 s), which is all that catches it today.
        yield* TestClock.adjust("10 seconds");

        expect(yield* Ref.get(harness.hostChecks)).toContain("BearerConnectionTarget");
        expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("replaces a silent socket even while the network reports offline", () =>
    Effect.gen(function* () {
      const harness = yield* makeSilentSocketHarness();
      const supervisor = yield* EnvironmentSupervisor.make(LAN_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.setNetworkStatus("offline");
      yield* TestClock.adjust("500 millis");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("checks the host again when one check goes unanswered", () =>
    Effect.gen(function* () {
      const harness = yield* makeSilentSocketHarness({
        replacement: "fails",
        // The replacement makes checks 1, 2 and 4, and the socket check 3 and 5.
        checkHost: (check) => (check <= 4 ? "silent" : "answered"),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active-probe");
      yield* TestClock.adjust("1499 millis");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);

      yield* TestClock.adjust("1 millis");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(yield* Ref.get(harness.hostChecks)).toHaveLength(5);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("leaves a web or desktop foreground probe to its own deadline", () =>
    Effect.gen(function* () {
      const harness = yield* makeSilentSocketHarness({
        probe: (attempt) => (attempt === 1 ? Effect.sleep("4 seconds") : Effect.void),
        // The probe's late answer is a frame, so nothing stays unanswered.
        awaitingReply: () => false,
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active");
      yield* TestClock.adjust("20 seconds");

      expect(yield* Ref.get(harness.hostChecks)).toEqual([]);
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["application-active-probe"] as const)(
    "keeps waiting for the probe when a frame arrives during the host check (%s)",
    (wakeup) =>
      Effect.gen(function* () {
        const frames = yield* Ref.make(0);
        const harness = yield* makeHarness({
          prepare: failingReplacement,
          initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
          probe: (attempt) => (attempt === 1 ? Effect.sleep("2 seconds") : Effect.void),
          inboundFrames: Ref.get(frames),
          checkHost: () => Ref.update(frames, (count) => count + 1).pipe(Effect.as("answered")),
        });
        const supervisor = yield* EnvironmentSupervisor.make(LAN_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        yield* harness.wake(wakeup);
        yield* TestClock.adjust("5 seconds");

        expect(yield* Ref.get(harness.sessionCount)).toBe(1);
        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("waits out a LAN resume probe when the host does not answer a fresh request", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: failingReplacement,
        initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
        probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
        checkHost: () => Effect.succeed("silent"),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active-probe");
      yield* TestClock.adjust("2999 millis");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);

      yield* TestClock.adjust("1 millis");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["application-active-probe"] as const)(
    "gives a live remote socket 15 seconds to answer a %s probe",
    (wakeup) =>
      Effect.gen(function* () {
        // A slow path delays the fresh request as much as the probe.
        const harness = yield* makeSilentSocketHarness({
          replacement: "fails",
          probe: (attempt) => (attempt === 1 ? Effect.sleep("4 seconds") : Effect.void),
          checkHost: () => "silent",
        });
        const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        yield* harness.wake(wakeup);
        yield* TestClock.adjust("20 seconds");

        expect(yield* Ref.get(harness.sessionCount)).toBe(1);
        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("reconnects immediately when the foreground liveness probe fails", () =>
    Effect.gen(function* () {
      const allowReconnect = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 2
            ? Deferred.await(allowReconnect).pipe(Effect.as(PREPARED_CONNECTION))
            : Effect.succeed(PREPARED_CONNECTION),
        probe: (attempt) =>
          attempt === 1 ? Effect.fail(transient("The live session is stale.")) : Effect.void,
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active");
      const reconnecting = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connecting",
      );
      expect(reconnecting.attempt).toBe(1);
      expect(reconnecting.lastFailure).toBeNull();
      expect(Option.isNone(yield* SubscriptionRef.get(supervisor.session))).toBe(true);

      yield* Deferred.succeed(allowReconnect, undefined);
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2 && state.attempt === 1,
      );

      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "keeps a live session when the automatic follow-up to a slow foreground probe answers",
    () =>
      Effect.gen(function* () {
        const probeCount = yield* Ref.make(0);
        const probeStarted = yield* Queue.unbounded<number>();
        const harness = yield* makeHarness({
          probe: () =>
            Ref.updateAndGet(probeCount, (count) => count + 1).pipe(
              Effect.tap((call) => Queue.offer(probeStarted, call)),
              Effect.flatMap((call) => (call === 1 ? Effect.never : Effect.void)),
            ),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 1,
        );
        yield* harness.wake("application-active");
        expect(yield* Queue.take(probeStarted)).toBe(1);
        // A busy server misses the foreground probe deadline once while the
        // socket stays open; the supervisor asks again on its own.
        yield* TestClock.adjust("15 seconds");
        expect(yield* Queue.take(probeStarted)).toBe(2);
        yield* TestClock.adjust("30 seconds");

        expect(yield* Ref.get(harness.releaseCount)).toBe(0);
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);
        expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
          phase: "connected",
          generation: 1,
        });
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("replaces a session when the automatic follow-up probe also goes unanswered", () =>
    Effect.gen(function* () {
      const probeCount = yield* Ref.make(0);
      const harness = yield* makeHarness({
        probe: () =>
          Ref.update(probeCount, (count) => count + 1).pipe(Effect.andThen(Effect.never)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      // One foreground event and no other signal: the follow-up's miss alone
      // replaces the session.
      yield* harness.wake("application-active");
      yield* TestClock.adjust("15 seconds");
      yield* TestClock.adjust("15 seconds");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );

      expect(yield* Ref.get(probeCount)).toBe(2);
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("does not churn a healthy session when credentials change", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("credentials-changed");
      yield* Effect.yieldNow;

      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connected");
    }),
  );

  it.effect("releases and reconnects a relay session when credentials change", () =>
    Effect.gen(function* () {
      const relaySpans: Array<Tracer.NativeSpan> = [];
      const relayTracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          relaySpans.push(span);
          return span;
        },
      });
      const harness = yield* makeHarness({
        prepare: () => Effect.succeed(preparedFor(RELAY_TARGET)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(RelayClientTracer, Option.some(relayTracer)),
      );

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("credentials-changed");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );

      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
      const attempts = relaySpans.filter((span) => span.name === "relay.connection.attempt");
      expect(attempts).toHaveLength(2);
      for (const span of attempts) {
        expect(span.attributes.get("environment.id")).toBe(RELAY_TARGET.environmentId);
        expect(span.attributes.get("environment.target.kind")).toBe(RELAY_TARGET._tag);
        expect(span.attributes.has("environment.label")).toBe(false);
      }
    }),
  );

  it.effect("refreshes HTTP authorization without replacing the active relay session", () =>
    Effect.gen(function* () {
      const endpoint = {
        httpBaseUrl: TARGET.httpBaseUrl,
        wsBaseUrl: TARGET.wsBaseUrl,
        providerKind: "cloudflare_tunnel" as const,
      };
      const token = yield* Ref.make(
        Option.some(
          new TokenStore.RemoteDpopAccessToken({
            environmentId: TARGET.environmentId,
            accountId: "test-account",
            label: TARGET.label,
            endpoint,
            accessToken: "access-token-1",
            expiresAtEpochMs: 3_600_000,
            dpopThumbprint: "test-thumbprint",
          }),
        ),
      );
      const bootstrapFails = yield* Ref.make(false);
      const bootstrapCalls = yield* Ref.make(0);
      const httpPaths: Array<string> = [];
      const sessionAuthorizations: Array<string | null> = [];
      const fetchFn = ((input, init) => {
        const request = new Request(input, init);
        const pathname = new URL(request.url).pathname;
        httpPaths.push(pathname);
        switch (pathname) {
          case "/.well-known/t3/environment":
            return Promise.resolve(
              Response.json({
                environmentId: TARGET.environmentId,
                label: TARGET.label,
                platform: { os: "linux", arch: "x64" },
                serverVersion: "0.0.0-test",
                capabilities: { repositoryIdentity: true },
              }),
            );
          case "/oauth/token":
            return Promise.resolve(
              Response.json({
                access_token: "access-token-2",
                issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
                token_type: "DPoP",
                expires_in: 3_600,
                scope: AuthStandardClientScopes.join(" "),
              }),
            );
          case "/api/auth/websocket-ticket/rpc":
            return Promise.resolve(
              Response.json({
                ticket: "ws-ticket",
                expiresAt: "2026-09-04T01:00:00.000Z",
              }),
            );
          case "/api/auth/session": {
            const authorization = request.headers.get("authorization");
            sessionAuthorizations.push(authorization);
            return Promise.resolve(
              Response.json({
                authenticated: authorization === "DPoP access-token-2",
                auth: {
                  policy: "loopback-browser",
                  bootstrapMethods: ["one-time-token"],
                  sessionMethods: ["dpop-access-token"],
                  sessionCookieName: "t3_session_test",
                },
                scopes: AuthStandardClientScopes,
              }),
            );
          }
          default:
            return Promise.reject(new Error(`Unexpected HTTP request to ${request.url}`));
        }
      }) satisfies typeof fetch;
      const signer = ManagedRelay.ManagedRelayDpopSigner.of({
        thumbprint: Effect.succeed("test-thumbprint"),
        createProof: () => Effect.succeed("test-proof"),
      });
      const unused = () => Effect.die("Unexpected relay operation.");
      const relay = ManagedRelay.ManagedRelayClient.of({
        relayUrl: "https://relay.example.test",
        listEnvironments: unused,
        listDevices: unused,
        createEnvironmentLinkChallenge: unused,
        linkEnvironment: unused,
        unlinkEnvironment: unused,
        getT3ChatLink: unused,
        createT3ChatLinkRequest: unused,
        unlinkT3Chat: unused,
        listHostRequests: unused,
        approveHostRequest: unused,
        rejectHostRequest: unused,
        getEnvironmentStatus: unused,
        connectEnvironment: Effect.fn("TestConnectionHttp.connectEnvironment")(function* () {
          yield* Ref.update(bootstrapCalls, (count) => count + 1);
          if (yield* Ref.get(bootstrapFails)) {
            return yield* new ManagedRelay.ManagedRelayRequestTimeoutError({
              activity: "Relay environment connection",
              timeoutMs: 6_000,
              traceId: null,
            });
          }
          return {
            environmentId: TARGET.environmentId,
            endpoint,
            credential: "relay-bootstrap",
            expiresAt: "2026-09-04T01:00:00.000Z",
          };
        }),
        registerDevice: unused,
        unregisterDevice: unused,
        registerLiveActivity: unused,
        getAgentActivitySnapshot: unused,
        resetTokenCache: Effect.void,
      });
      const layerHttp = RpcHttp.layerRemoteHttpClient(fetchFn);
      const remoteAuthorization = yield* RemoteEnvironmentAuthorization.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            layerHttp,
            Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, signer),
            Layer.succeed(ManagedRelay.ManagedRelayClient, relay),
            Layer.succeed(ClientCapabilities.CloudSession, {
              identity: Effect.succeedSome({ accountId: "test-account" }),
              clerkToken: Effect.succeed("clerk-token"),
            }),
            Layer.succeed(ClientCapabilities.RelayDeviceIdentity, {
              deviceId: Effect.succeedNone,
            }),
            Layer.succeed(TokenStore.RemoteDpopAccessTokenStore, {
              get: () => Ref.get(token),
              put: (value) => Ref.set(token, Option.some(value)),
              remove: () => Ref.set(token, Option.none()),
            }),
            Layer.succeed(ClientCapabilities.ClientPresentation, {
              metadata: { label: "Test client", deviceType: "desktop" },
            }),
            ConnectionCredentialStore.layerMemory(),
          ),
        ),
      );
      const harness = yield* makeHarness({
        prepare: () =>
          remoteAuthorization
            .authorizeDpop({ expectedEnvironmentId: TARGET.environmentId })
            .pipe(Effect.map((prepared) => ({ ...prepared, target: RELAY_TARGET }))),
      });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      const session = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
      const prepared = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared));
      const readSession = fetchEnvironmentSessionState({
        prepared,
        signer: Option.some(signer),
        remoteAuthorization: Option.some(remoteAuthorization),
      }).pipe(Effect.provide(layerHttp));

      yield* TestClock.adjust("2 hours");
      expect((yield* readSession).authenticated).toBe(true);
      expect(sessionAuthorizations).toEqual(["DPoP access-token-2"]);
      expect(yield* Ref.get(bootstrapCalls)).toBe(1);
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session))).toBe(session);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        generation: 1,
      });

      yield* TestClock.adjust("2 hours");
      yield* Ref.set(bootstrapFails, true);
      const failure = yield* readSession.pipe(Effect.flip);
      expect(failure._tag).toBe("RemoteEnvironmentAuthFetchError");
      expect(yield* Ref.get(bootstrapCalls)).toBe(2);
      expect(sessionAuthorizations).toEqual(["DPoP access-token-2"]);
      expect(httpPaths.filter((path) => path === "/api/auth/websocket-ticket/rpc")).toHaveLength(1);
      expect(httpPaths.filter((path) => path === "/oauth/token")).toHaveLength(1);
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session))).toBe(session);
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        generation: 1,
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("does not lose an explicit disconnect among concurrent wakeup signals", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* Effect.all(
        [
          supervisor.disconnect,
          harness.wake("credentials-changed"),
          harness.wake("application-active"),
          harness.wake("credentials-changed"),
        ],
        { concurrency: "unbounded" },
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "available");

      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
      expect(Option.isNone(yield* SubscriptionRef.get(supervisor.session))).toBe(true);
    }),
  );
});

describe("EnvironmentSupervisor routes", () => {
  it.effect("connects over relay before a slow LAN reachability check times out", () =>
    Effect.gen(function* () {
      const checkingLan = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          route.target._tag === "BearerConnectionTarget"
            ? Deferred.succeed(checkingLan, undefined).pipe(
                Effect.andThen(Effect.sleep("2500 millis")),
                Effect.as("silent" as const),
              )
            : Effect.succeed("unchecked"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* Deferred.await(checkingLan);
      yield* TestClock.adjust("500 millis");
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
        "RelayConnectionTarget",
      );
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("still prefers a LAN route that responds within its head start", () =>
    Effect.gen(function* () {
      const checkingLan = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          route.target._tag === "BearerConnectionTarget"
            ? Deferred.succeed(checkingLan, undefined).pipe(
                Effect.andThen(Effect.sleep("100 millis")),
                Effect.as("answered" as const),
              )
            : Effect.succeed("unchecked"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* Deferred.await(checkingLan);
      yield* TestClock.adjust("100 millis");
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
        "BearerConnectionTarget",
      );
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("tries a slow tailnet route that answered before a dead LAN route", () =>
    Effect.gen(function* () {
      const tailnetTarget = new BearerConnectionTarget({
        environmentId: TARGET.environmentId,
        label: TARGET.label,
        connectionId: "bearer:tailnet",
      });
      // No relay: a Tailscale-only client away from the LAN.
      const entry: ConnectionCatalogEntry = {
        ...LAN_THEN_RELAY_ENTRY,
        alternateRoutes: [
          {
            target: tailnetTarget,
            profile: Option.some(
              new BearerConnectionProfile({
                connectionId: tailnetTarget.connectionId,
                environmentId: TARGET.environmentId,
                label: TARGET.label,
                httpBaseUrl: "http://100.100.1.2:3773/",
                wsBaseUrl: "ws://100.100.1.2:3773/",
                network: "tailscale",
              }),
            ),
          },
        ],
      };
      const checking = yield* Ref.make(0);
      const checkingBoth = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          Ref.updateAndGet(checking, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 2 ? Deferred.succeed(checkingBoth, undefined) : Effect.void,
            ),
            Effect.andThen(
              connectionRouteId(route.target) === LAN_TARGET.connectionId
                ? Effect.sleep("2500 millis").pipe(Effect.as("silent" as const))
                : Effect.sleep("700 millis").pipe(Effect.as("answered" as const)),
            ),
          ),
        // The dead LAN address never answers the connection itself either.
        prepare: (_attempt, target) =>
          target._tag === "BearerConnectionTarget" &&
          target.connectionId === LAN_TARGET.connectionId
            ? Effect.never
            : Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(entry, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* Deferred.await(checkingBoth);
      yield* TestClock.adjust("2500 millis");
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(
        connectionRouteId(
          Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target,
        ),
      ).toBe("bearer:tailnet");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("skips a silent LAN route and connects over T3 Connect", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          Effect.succeed(route.target._tag === "BearerConnectionTarget" ? "silent" : "unchecked"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      const prepared = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared));
      expect(prepared.target._tag).toBe("RelayConnectionTarget");
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
    }),
  );

  it.effect("moves to a blocked route's fallback instead of stopping", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        checkRoute: () => Effect.succeed("answered"),
        prepare: (_attempt, target) =>
          target._tag === "BearerConnectionTarget"
            ? Effect.fail(blocked("The environment credential is invalid."))
            : Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      const prepared = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared));
      expect(prepared.target._tag).toBe("RelayConnectionTarget");
    }),
  );

  it.effect("reports a preferred route whose host refuses sign-in once it answers again", () =>
    Effect.gen(function* () {
      const lanReachable = yield* Ref.make(false);
      const lanRefuses = yield* Ref.make(true);
      const checkRoute = (route: ConnectionRoute) =>
        route.target._tag === "BearerConnectionTarget"
          ? Ref.get(lanReachable).pipe(
              Effect.map((reachable): ConnectionDriver.RouteCheck =>
                reachable ? "answered" : "silent",
              ),
            )
          : Effect.succeed<ConnectionDriver.RouteCheck>("unchecked");
      const harness = yield* makeHarness({
        checkRoute,
        preflight: (route) =>
          ConnectionDriver.preflightRoute(
            checkRoute(route),
            Ref.get(lanRefuses).pipe(
              Effect.flatMap((refuses) =>
                refuses && route.target._tag === "BearerConnectionTarget"
                  ? Effect.fail(hostRefusal())
                  : Effect.succeed(preparedFor(route.target)),
              ),
            ),
          ),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      const connected = yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(connected.refusedRouteIds).toEqual([]);

      yield* Ref.set(lanReachable, true);
      yield* harness.wake("network-changed");
      const state = yield* awaitState(
        supervisor.state,
        (value) => value.refusedRouteIds.length > 0,
      );
      expect(state).toMatchObject({
        phase: "connected",
        generation: connected.generation,
        refusedRouteIds: [LAN_TARGET.connectionId],
      });
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
        "RelayConnectionTarget",
      );

      yield* Ref.set(lanRefuses, false);
      yield* harness.wake("network-changed");
      const overLan = yield* awaitState(
        supervisor.state,
        (value) => value.phase === "connected" && value.generation > connected.generation,
      );
      expect(
        connectionRouteId(
          Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target,
        ),
      ).toBe(LAN_TARGET.connectionId);
      expect(overLan.refusedRouteIds).toEqual([]);
    }),
  );

  it.effect("tries every route when none answers the reachability check", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        checkRoute: () => Effect.succeed("silent"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      const prepared = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared));
      expect(prepared.target._tag).toBe("BearerConnectionTarget");
    }),
  );

  it.effect("keeps retrying when one route is blocked and another failed transiently", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        checkRoute: () => Effect.succeed("answered"),
        prepare: (_attempt, target) =>
          target._tag === "RelayConnectionTarget"
            ? Effect.fail(blocked("Sign in to T3 Connect."))
            : Effect.fail(transient("LAN socket refused.")),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      const state = yield* awaitState(supervisor.state, (value) => value.phase === "backoff");
      expect(state.lastFailure?._tag).toBe("ConnectionTransientError");
    }),
  );

  it.effect("moves back to the LAN route when the network changes and it answers again", () =>
    Effect.gen(function* () {
      const lanReachable = yield* Ref.make(false);
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          route.target._tag === "BearerConnectionTarget"
            ? Ref.get(lanReachable).pipe(
                Effect.map((reachable) => (reachable ? "answered" : "silent")),
              )
            : Effect.succeed("unchecked"),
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

      yield* Ref.set(lanReachable, true);
      yield* harness.setNetworkStatus("unknown");
      yield* harness.setNetworkStatus("online");

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
        "BearerConnectionTarget",
      );
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }),
  );

  it.effect.each(["network-changed"] as const)("checks a silent LAN route again on %s", (reason) =>
    Effect.gen(function* () {
      const lanReachable = yield* Ref.make(false);
      const lanChecks = yield* Ref.make(0);
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          route.target._tag === "BearerConnectionTarget"
            ? Ref.update(lanChecks, (count) => count + 1).pipe(
                Effect.andThen(Ref.get(lanReachable)),
                Effect.map((reachable) => (reachable ? "answered" : "silent")),
              )
            : Effect.succeed("unchecked"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      yield* Ref.set(lanChecks, 0);

      // Checked at 1, 3 and 7 minutes instead of every minute.
      for (let minute = 0; minute < 10; minute += 1) {
        yield* TestClock.adjust("60 seconds");
      }
      expect(yield* Ref.get(lanChecks)).toBe(3);

      yield* Ref.set(lanReachable, true);
      yield* harness.wake(reason);
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
        "BearerConnectionTarget",
      );
    }),
  );

  it.effect("moves off a dead LAN socket when the phone switches to cellular", () =>
    Effect.gen(function* () {
      const lanReachable = yield* Ref.make(true);
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          route.target._tag === "BearerConnectionTarget"
            ? Ref.get(lanReachable).pipe(
                Effect.map((reachable) => (reachable ? "answered" : "silent")),
              )
            : Effect.succeed("unchecked"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
        probe: () =>
          Ref.get(lanReachable).pipe(
            Effect.flatMap((reachable) => (reachable ? Effect.void : Effect.never)),
          ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
        "BearerConnectionTarget",
      );

      yield* Ref.set(lanReachable, false);
      yield* harness.wake("network-changed");
      yield* TestClock.adjust("3 seconds");

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
        "RelayConnectionTarget",
      );
    }),
  );

  const directEndpointReports = [
    "initial",
    "late",
    "late-delta",
    "withdrawn",
    "withdrawn-upgrade",
    "omitted",
    "retry",
    "retry-disconnect",
  ] as const;
  it.effect.each(directEndpointReports)(
    "learns the %s direct endpoint over T3 Connect",
    (discovery) =>
      Effect.gen(function* () {
        const relayEntry: ConnectionCatalogEntry =
          discovery.startsWith("withdrawn") || discovery === "omitted"
            ? {
                target: LAN_ROUTE.target,
                profile: Option.some(
                  new BearerConnectionProfile({
                    ...Option.getOrThrow(LAN_ROUTE.profile),
                    ...(discovery === "withdrawn-upgrade"
                      ? {
                          httpBaseUrl: "https://old.example.test/",
                          wsBaseUrl: "wss://old.example.test/",
                        }
                      : {}),
                    learned: true,
                    authorization: "t3-connect",
                  }),
                ),
                alternateRoutes: [{ target: RELAY_TARGET, profile: Option.none() }],
                enabled: true,
              }
            : {
                target: RELAY_TARGET,
                profile: Option.none(),
                enabled: true,
              };
        const initialProcessed = yield* Deferred.make<void>();
        const discoveryProcessed = yield* Deferred.make<void>();
        const discoveryStarted = yield* Deferred.make<void>();
        const finishDiscovery = yield* Deferred.make<void>();
        const retrying = discovery === "retry" || discovery === "retry-disconnect";
        const saveAttempts = yield* Ref.make(0);
        const retryWaiting = yield* Deferred.make<void>();
        const releaseSaveLock = yield* Deferred.make<void>();
        const lateAddress = "https://fixture.tail1234.ts.net/";
        const learned = yield* Ref.make<ReadonlyArray<string>>([]);
        const harness = yield* makeHarness({
          configEvents:
            discovery !== "initial"
              ? Stream.concat(
                  Stream.make({
                    version: 1 as const,
                    type: "snapshot" as const,
                    config: (discovery === "omitted"
                      ? {}
                      : { directEndpoints: [] }) as unknown as ServerConfig,
                  }).pipe(Stream.ensuring(Deferred.succeed(initialProcessed, undefined))),
                  Stream.fromEffect(
                    Deferred.await(finishDiscovery).pipe(
                      Effect.as(
                        discovery === "late-delta"
                          ? ({
                              version: 1 as const,
                              type: "discoveryUpdated" as const,
                              payload: {
                                directEndpoints: [
                                  { kind: "tailnet" as const, httpBaseUrl: lateAddress },
                                ],
                              },
                            } satisfies ServerConfigStreamEvent)
                          : {
                              version: 1 as const,
                              type: "snapshot" as const,
                              config: {
                                directEndpoints: [{ kind: "tailnet", httpBaseUrl: lateAddress }],
                              } as unknown as ServerConfig,
                            },
                      ),
                    ),
                  ),
                ).pipe(
                  Stream.concat(retrying ? Stream.never : Stream.empty),
                  Stream.ensuring(Deferred.succeed(discoveryProcessed, undefined)),
                )
              : undefined,
          checkRoute: (route) =>
            route.target._tag === "BearerConnectionTarget"
              ? Effect.succeed("answered")
              : Effect.succeed("unchecked"),
          prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
          initialConfig: () =>
            Effect.succeed({
              directEndpoints:
                discovery !== "initial"
                  ? []
                  : [{ kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" }],
            } as unknown as ServerConfig),
        });
        const current = yield* Ref.make(relayEntry);
        const supervisor = yield* EnvironmentSupervisor.make(relayEntry, {
          initiallyDesired: true,
          learnRoutes: ({ activeRoute, reported }) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(discoveryStarted, undefined);
              const entry = yield* Ref.get(current);
              const routes = mergeLearnedRoutes({
                entry,
                activeRoute,
                reported,
                allowInsecure: true,
              });
              if (routes === null) return Option.none();
              if (retrying) {
                const attempt = yield* Ref.updateAndGet(saveAttempts, (count) => count + 1);
                if (attempt === 1 || (attempt === 2 && discovery === "retry")) {
                  return yield* transient("Temporary storage failure.");
                }
                if (discovery === "retry-disconnect") {
                  yield* Deferred.succeed(retryWaiting, undefined);
                  yield* Deferred.await(releaseSaveLock);
                }
              }
              const next = entryWithRoutes(entry, routes);
              yield* Ref.set(current, next);
              yield* Ref.update(learned, (all) => [
                ...all,
                ...routes.filter(isLearned).map((route) => connectionRouteId(route.target)),
              ]);
              return Option.some(next);
            }),
        }).pipe(Effect.provide(harness.dependencies));

        if (discovery === "omitted") {
          yield* Deferred.await(initialProcessed);
          expect(yield* Ref.get(current)).toEqual(relayEntry);
          expect(yield* Ref.get(learned)).toEqual([]);
        } else {
          yield* Deferred.await(discoveryStarted);
        }
        yield* Deferred.succeed(finishDiscovery, undefined);
        if (discovery === "retry") {
          yield* TestClock.adjust("5 seconds");
          expect(yield* Ref.get(learned)).toContain(
            `learned:${TARGET.environmentId}:https://fixture.tail1234.ts.net`,
          );
          return;
        }
        if (discovery === "retry-disconnect") {
          yield* TestClock.adjust("2 seconds");
          yield* Deferred.await(retryWaiting);
          yield* supervisor.disconnect;
          yield* TestClock.adjust(0);
          const released = yield* Ref.get(harness.releaseCount);
          yield* Deferred.succeed(releaseSaveLock, undefined);
          expect(released).toBe(1);
          return;
        }
        if (discovery === "withdrawn-upgrade") {
          yield* Deferred.await(discoveryProcessed);
          yield* TestClock.adjust("60 seconds");
          expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(2);
          return;
        }
        if (discovery === "withdrawn" || discovery === "omitted") {
          yield* Deferred.await(discoveryProcessed);
          expect(yield* Ref.get(learned)).toContain(
            `learned:${TARGET.environmentId}:https://fixture.tail1234.ts.net`,
          );
          expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
          return;
        }
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
          "BearerConnectionTarget",
        );
        expect(yield* Ref.get(learned)).toEqual([
          `learned:${TARGET.environmentId}:${discovery !== "initial" ? "https://fixture.tail1234.ts.net" : "http://192.168.1.10:3773"}`,
        ]);
      }),
  );

  it.effect("switches to a ready alternate route when the live HTTP origin stops answering", () =>
    Effect.gen(function* () {
      const staleRoute: ConnectionRoute = {
        target: new BearerConnectionTarget({
          environmentId: TARGET.environmentId,
          label: TARGET.label,
          connectionId: "bearer:tailnet-dns",
        }),
        profile: Option.some(
          new BearerConnectionProfile({
            connectionId: "bearer:tailnet-dns",
            environmentId: TARGET.environmentId,
            label: TARGET.label,
            httpBaseUrl: "https://old-host.tail1234.ts.net:4001/",
            wsBaseUrl: "wss://old-host.tail1234.ts.net:4001/",
            network: "tailscale",
          }),
        ),
      };
      const tailnetIpRoute: ConnectionRoute = {
        target: new BearerConnectionTarget({
          environmentId: TARGET.environmentId,
          label: TARGET.label,
          connectionId: "bearer:tailnet-ip",
        }),
        profile: Option.some(
          new BearerConnectionProfile({
            connectionId: "bearer:tailnet-ip",
            environmentId: TARGET.environmentId,
            label: TARGET.label,
            httpBaseUrl: "http://100.100.1.2:3773/",
            wsBaseUrl: "ws://100.100.1.2:3773/",
            network: "tailscale",
          }),
        ),
      };
      const entry: ConnectionCatalogEntry = {
        target: staleRoute.target,
        profile: staleRoute.profile,
        alternateRoutes: [tailnetIpRoute],
        enabled: true,
      };
      const dnsAlive = yield* Ref.make(true);
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          connectionRouteId(route.target) === "bearer:tailnet-dns"
            ? Ref.get(dnsAlive).pipe(Effect.map((alive) => (alive ? "answered" : "silent")))
            : Effect.succeed("answered"),
        checkHost: (prepared) =>
          connectionRouteId(prepared.target) === "bearer:tailnet-dns"
            ? Ref.get(dnsAlive).pipe(Effect.map((alive) => (alive ? "answered" : "silent")))
            : Effect.succeed("answered"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(entry, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      expect(
        connectionRouteId(
          Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target,
        ),
      ).toBe("bearer:tailnet-dns");

      // The host's DNS name stops resolving while the existing WebSocket stays open.
      yield* Ref.set(dnsAlive, false);
      yield* supervisor.checkHttpOrigin ?? Effect.fail("missing checkHttpOrigin");

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(
        connectionRouteId(
          Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target,
        ),
      ).toBe("bearer:tailnet-ip");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "keeps the live session when the HTTP origin still answers or no alternate route is ready, and throttles repeated checks",
    () =>
      Effect.gen(function* () {
        const primaryRoute: ConnectionRoute = {
          target: new BearerConnectionTarget({
            environmentId: TARGET.environmentId,
            label: TARGET.label,
            connectionId: "bearer:primary",
          }),
          profile: Option.some(
            new BearerConnectionProfile({
              connectionId: "bearer:primary",
              environmentId: TARGET.environmentId,
              label: TARGET.label,
              httpBaseUrl: "https://primary.tail1234.ts.net:4001/",
              wsBaseUrl: "wss://primary.tail1234.ts.net:4001/",
              network: "tailscale",
            }),
          ),
        };
        const backupRoute: ConnectionRoute = {
          target: new BearerConnectionTarget({
            environmentId: TARGET.environmentId,
            label: TARGET.label,
            connectionId: "bearer:backup",
          }),
          profile: Option.some(
            new BearerConnectionProfile({
              connectionId: "bearer:backup",
              environmentId: TARGET.environmentId,
              label: TARGET.label,
              httpBaseUrl: "http://100.100.1.2:3773/",
              wsBaseUrl: "ws://100.100.1.2:3773/",
              network: "tailscale",
            }),
          ),
        };
        const entry: ConnectionCatalogEntry = {
          target: primaryRoute.target,
          profile: primaryRoute.profile,
          alternateRoutes: [backupRoute],
          enabled: true,
        };
        const hostCheck = yield* Ref.make<ConnectionDriver.RouteCheck>("answered");
        const backupCheck = yield* Ref.make<ConnectionDriver.RouteCheck>("answered");
        const hostCheckCount = yield* Ref.make(0);
        const hostChecked = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          checkRoute: (route) =>
            connectionRouteId(route.target) === "bearer:primary"
              ? Effect.succeed("answered")
              : Ref.get(backupCheck),
          checkHost: () =>
            Ref.updateAndGet(hostCheckCount, (count) => count + 1).pipe(
              Effect.tap(() => Deferred.succeed(hostChecked, undefined)),
              Effect.andThen(Ref.get(hostCheck)),
            ),
          prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
        });
        const supervisor = yield* EnvironmentSupervisor.make(entry, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 1,
        );

        // Active HTTP origin still answers: keep the live session and coalesce bursts.
        yield* supervisor.checkHttpOrigin ?? Effect.fail("missing checkHttpOrigin");
        yield* Deferred.await(hostChecked);
        yield* supervisor.checkHttpOrigin ?? Effect.fail("missing checkHttpOrigin");
        yield* TestClock.adjust("1 second");
        expect(yield* Ref.get(hostCheckCount)).toBe(1);
        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);

        // After cooldown, active HTTP origin is silent AND backup is silent: still keep the live session.
        yield* Ref.set(hostCheck, "silent");
        yield* Ref.set(backupCheck, "silent");
        yield* TestClock.adjust("5 seconds");
        yield* supervisor.checkHttpOrigin ?? Effect.fail("missing checkHttpOrigin");
        yield* TestClock.adjust("1 second");
        expect(yield* Ref.get(hostCheckCount)).toBe(2);
        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );
});

describe("EnvironmentSupervisor background fibers", () => {
  it.effect("hears the network return after its connectivity stream died", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const status = yield* SubscriptionRef.make<NetworkStatus>("offline");
      const subscriptions = yield* Ref.make(0);
      const dying = Connectivity.Connectivity.of({
        status: SubscriptionRef.get(status),
        changes: Stream.unwrap(
          Ref.updateAndGet(subscriptions, (count) => count + 1).pipe(
            Effect.map((count) =>
              count === 1
                ? Stream.die(new Error("platform connectivity stream died"))
                : SubscriptionRef.changes(status),
            ),
          ),
        ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provideService(Connectivity.Connectivity, dying),
        Effect.provide(harness.dependencies),
      );
      yield* TestClock.adjust("10 minutes");
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("offline");

      yield* SubscriptionRef.set(status, "online");
      yield* TestClock.adjust("10 minutes");
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connected");
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
