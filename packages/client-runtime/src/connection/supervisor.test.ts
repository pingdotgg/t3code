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
import * as Scope from "effect/Scope";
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
  readonly checkHost?: (
    prepared: PreparedConnection,
    options?: { readonly timeoutMs?: number },
  ) => Effect.Effect<ConnectionDriver.RouteCheck>;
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
  const committedLeaseCount = yield* Ref.make(0);
  const speculativeConnectCount = yield* Ref.make(0);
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
    connectOptions?: {
      readonly lastRouteId?: string | undefined;
      readonly speculative?: boolean | undefined;
    },
  ) {
    if (connectOptions?.speculative) {
      yield* Ref.update(speculativeConnectCount, (count) => count + 1);
    }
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
        connect,
        commitValidatedLease: () => Ref.update(committedLeaseCount, (count) => count + 1),
        preflight: (_entry, route) =>
          options?.preflight?.(route) ??
          checkRoute(route).pipe(
            Effect.map((check): ConnectionDriver.RoutePreflight =>
              check === "answered" ? "ready" : check,
            ),
          ),
        checkHost: (prepared, checkOptions) =>
          options?.checkHost?.(prepared, checkOptions) ??
          Effect.succeed<ConnectionDriver.RouteCheck>("unchecked"),
      }),
    ),
  );

  return {
    dependencies: layerDependencies,
    prepareCount,
    sessionCount,
    releaseCount,
    committedLeaseCount,
    speculativeConnectCount,
    setNetworkStatus: (status: NetworkStatus) => SubscriptionRef.set(networkStatus, status),
    wake: (reason: ConnectionWakeups.ConnectionWakeup) =>
      SubscriptionRef.update(wakeups, (event) => ({
        sequence: event.sequence + 1,
        reason,
      })),
    closeSession: Effect.fn("TestConnectionHarness.closeSession")(function* (
      index: number,
      exit: Exit.Exit<never, ConnectionTransientError> = Exit.fail(transient("Session closed.")),
    ) {
      const sessions = yield* Ref.get(closedSessions);
      const targetSession = sessions[index];
      if (targetSession) {
        yield* Deferred.done(targetSession, exit);
      }
    }),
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
    { label: "does not cancel an explicit retry", retry: true, phase: "connected", sessions: 1 },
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

  it.effect(
    "keeps a primary attempt through an offline report and restarts it when the network returns",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          prepare: (attempt) =>
            attempt === 1
              ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.succeed(PREPARED_CONNECTION),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* Deferred.await(started);
        yield* harness.setNetworkStatus("offline");
        yield* TestClock.adjust("1 second");
        expect(yield* Ref.get(harness.prepareCount)).toBe(1);

        yield* harness.setNetworkStatus("online");
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        expect(yield* Ref.get(harness.prepareCount)).toBe(2);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps the latest failure visible throughout the next connection attempt", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1 ? Effect.fail(transient("Relay connection timed out.")) : Effect.never,
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      yield* TestClock.adjust("3 seconds");

      const retrying = yield* awaitState(
        supervisor.state,
        (state) =>
          state.phase === "connecting" && state.stage === "preparing" && state.attempt === 2,
      );
      expect(retrying).toMatchObject({
        phase: "connecting",
        stage: "preparing",
        attempt: 2,
        lastFailure: {
          _tag: "ConnectionTransientError",
          reason: "transport",
          message: "Relay connection timed out.",
        },
      });
    }).pipe(Effect.provide(TestClock.layer())),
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

  it.effect("backs off a device nobody approved once its request has expired", () =>
    Effect.gen(function* () {
      const pending = new ConnectionTransientError({
        reason: "approval-pending",
        detail: "Approve this device on Mac mini. It shows code K7QM-2XFD.",
      });
      const harness = yield* makeHarness({ prepare: () => Effect.fail(pending) });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      const delays: number[] = [];
      for (let attempt = 1; attempt <= 156; attempt++) {
        const waiting = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "backoff" && state.attempt === attempt,
        );
        const delay = (waiting.retryAt ?? 0) - (yield* Clock.currentTimeMillis);
        delays.push(delay);
        yield* TestClock.adjust(delay);
      }
      // Ten minutes of 4 s checks, then backoff that never polls faster than that.
      expect(delays.slice(0, 150).every((delay) => delay === 4_000)).toBe(true);
      expect(delays.slice(150).every((delay) => delay >= 4_000)).toBe(true);
      expect(delays.at(-1)).toBeGreaterThanOrEqual(32_000);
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

  it.effect.each([
    {
      label: "the attempt's network-status read dies",
      firstPrepare: Effect.never,
      statusDefect: true,
      log: "Connection attempt failed with an unexpected defect.",
    },
    {
      label: "an attempt interrupts itself",
      firstPrepare: Effect.interrupt,
      statusDefect: false,
      log: "Connection attempt failed with an unexpected interruption.",
    },
  ])("retries after $label", ({ firstPrepare, statusDefect, log }) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) => (attempt === 1 ? firstPrepare : Effect.succeed(PREPARED_CONNECTION)),
      });
      const statusReads = yield* Ref.make(0);
      const logs: unknown[] = [];
      const annotations: Array<Record<string, unknown>> = [];
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provideService(
          Connectivity.Connectivity,
          Connectivity.Connectivity.of({
            // The supervisor reads once at startup; the second read belongs to the first attempt.
            status: Ref.updateAndGet(statusReads, (count) => count + 1).pipe(
              Effect.flatMap((count) =>
                statusDefect && count === 2
                  ? Effect.die(new Error("Platform connectivity defect."))
                  : Effect.succeed("online" as const),
              ),
            ),
            changes: Stream.never,
          }),
        ),
        Effect.provide(Layer.merge(harness.dependencies, recordLogs(logs, annotations))),
      );

      const failed = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      expect(failed).toMatchObject({
        generation: 0,
        lastFailure: { _tag: "ConnectionTransientError", reason: "transport" },
      });
      expect(logs).toEqual([[log]]);
      expect(Object.hasOwn(annotations[0]!, "errorType")).toBe(statusDefect);

      yield* TestClock.adjust("999 millis");
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
      yield* TestClock.adjust("2 seconds");
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each([
    {
      label: "is interrupted",
      closed: Exit.interrupt(),
      releaseDefect: false,
      log: "Connection attempt failed with an unexpected interruption.",
    },
    {
      label: "fails while interrupted",
      closed: Exit.failCause(
        Cause.combine(Cause.fail(transient("Session closed.")), Cause.interrupt()),
      ),
      releaseDefect: false,
      log: null,
    },
    {
      label: "closes while its release defects",
      closed: Exit.fail(transient("Session closed.")),
      releaseDefect: true,
      log: "Connection release failed with an unexpected defect.",
    },
  ])("reconnects soon after a stable session $label", ({ closed, releaseDefect, log }) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1 ? Effect.fail(transient()) : Effect.succeed(PREPARED_CONNECTION),
        release: (session) =>
          releaseDefect && session === 1
            ? Effect.die(new Error("Session release defect."))
            : Effect.void,
      });
      const logs: unknown[] = [];
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(Layer.merge(harness.dependencies, recordLogs(logs))));

      yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      yield* TestClock.adjust("2 seconds");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      yield* TestClock.adjust("1 minute");
      yield* harness.closeLatestSession(closed);
      const lost = yield* awaitState(supervisor.state, (state) => state.phase !== "connected");
      expect(logs).toEqual(log === null ? [] : [[log]]);
      expect(lost).toMatchObject({ phase: "backoff", generation: 1 });
      expect(lost.retryAt).toBeLessThanOrEqual((yield* Clock.currentTimeMillis) + 250);

      yield* TestClock.adjust("250 millis");
      const replaced = yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(replaced.generation).toBe(2);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "does not reuse a live session's generation when its attempt defects after going live",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          prepare: (attempt) =>
            attempt === 1 ? Effect.fail(transient()) : Effect.succeed(PREPARED_CONNECTION),
        });
        let logCalls = 0;
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(
            Layer.merge(
              harness.dependencies,
              Logger.layer(
                [
                  // Logging the lost session's interruption throws, so the attempt itself defects.
                  Logger.make(() => {
                    logCalls += 1;
                    if (logCalls === 1) throw new Error("Logger defect.");
                  }),
                ],
                { mergeWithExisting: false },
              ),
            ),
          ),
        );

        yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
        yield* TestClock.adjust("2 seconds");
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 1,
        );
        yield* harness.closeLatestSession(Exit.interrupt());
        const backoff = yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
        expect(backoff).toMatchObject({ generation: 1, lastFailure: null });

        yield* TestClock.adjust("4 seconds");
        const replaced = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected",
        );
        expect(replaced.generation).toBe(2);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("restarts the loop after a defect outside an attempt", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const logs: unknown[] = [];
      let randomReads = 0;
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provideService(Random.Random, {
          // Both session losses below die here, so the second reaches the restart handler again.
          nextDoubleUnsafe: () => {
            randomReads += 1;
            if (randomReads <= 2) throw new Error("Random defect.");
            return 1 - Number.EPSILON;
          },
          nextIntUnsafe: () => 0,
        }),
        Effect.provide(Layer.merge(harness.dependencies, recordLogs(logs))),
      );

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      yield* harness.closeLatestSession();
      const restarted = yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      expect(logs).toEqual([["Connection loop failed with an unexpected defect."]]);
      expect(restarted).toMatchObject({
        attempt: 1,
        generation: 1,
        lastFailure: { _tag: "ConnectionTransientError", reason: "transport" },
        retryAt: (yield* Clock.currentTimeMillis) + 300_000,
      });

      yield* TestClock.adjust("299999 millis");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      yield* TestClock.adjust("1 millis");
      const reconnected = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected",
      );
      expect(reconnected.generation).toBe(2);

      yield* harness.setNetworkStatus("offline");
      yield* harness.closeLatestSession();
      const offline = yield* awaitState(supervisor.state, (state) => state.phase !== "connected");
      expect(offline).toMatchObject({
        phase: "offline",
        attempt: 1,
        lastFailure: { _tag: "ConnectionTransientError", reason: "transport" },
      });

      yield* supervisor.retryNow;
      const retried = yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(retried.generation).toBe(3);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["connecting", "connected"] as const)(
    "stops attempting when its scope closes while %s",
    (phase) =>
      Effect.gen(function* () {
        const preparing = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          prepare: () =>
            Deferred.succeed(preparing, undefined).pipe(
              Effect.andThen(
                phase === "connected" ? Effect.succeed(PREPARED_CONNECTION) : Effect.never,
              ),
            ),
        });
        const logs: unknown[] = [];
        const scope = yield* Scope.make();
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(Layer.merge(harness.dependencies, recordLogs(logs))),
          Scope.provide(scope),
        );

        yield* Deferred.await(preparing);
        yield* awaitState(supervisor.state, (state) => state.phase === phase);
        // Yielding between finalizers lets the loop run if the queue shuts down before its interrupt.
        yield* Scope.close(scope, Exit.void).pipe(
          Effect.provideService(References.MaxOpsBeforeYield, 1),
        );
        yield* TestClock.adjust("10 minutes");
        expect(logs).toEqual([]);
        expect(yield* Ref.get(harness.prepareCount)).toBe(1);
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

  it.effect.each([
    { label: "fails", cause: Cause.fail(blocked()) },
    {
      label: "fails while interrupted",
      cause: Cause.combine(Cause.fail(blocked()), Cause.interrupt()),
    },
  ])(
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

  it.effect("does not time a second SSH route's slow preparation", () =>
    Effect.gen(function* () {
      const secondSshTarget = new SshConnectionTarget({
        environmentId: TARGET.environmentId,
        label: TARGET.label,
        connectionId: "ssh-connection-2",
      });
      const firstRouteFailure = transient("The first SSH route dropped while synchronizing.");
      const harness = yield* makeHarness({
        prepare: (attempt, target) =>
          attempt === 1
            ? Effect.succeed(preparedFor(target))
            : Effect.sleep("4 minutes").pipe(
                Effect.andThen(
                  Effect.fail(
                    new ConnectionTransientError({
                      reason: "remote-unavailable",
                      detail: "Could not prepare the SSH environment.",
                    }),
                  ),
                ),
              ),
        ready: () => Effect.fail(firstRouteFailure),
      });
      const supervisor = yield* EnvironmentSupervisor.make(
        { ...SSH_ENTRY, alternateRoutes: [{ target: secondSshTarget, profile: Option.none() }] },
        { initiallyDesired: true },
      ).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connecting" && state.stage === "preparing",
      );
      const firstFailure = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff",
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("4 minutes");

      // The driver reports the first transient failure across its routes.
      expect(yield* Fiber.join(firstFailure)).toMatchObject({
        attempt: 1,
        lastFailure: { reason: "transport", message: firstRouteFailure.message },
      });
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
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

  it.effect("restarts the retry ladder when a resume replaces a silent socket", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
        initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
        probe: (attempt) => (attempt === 2 ? Effect.never : Effect.void),
        checkHost: () => Effect.succeed("answered"),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.closeLatestSession();
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      yield* TestClock.adjust("2 seconds");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2 && state.attempt === 2,
      );

      yield* harness.wake("application-active-long");
      yield* TestClock.adjust("500 millis");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 3 && state.attempt === 1,
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("restarts the retry ladder when a long resume interrupts connection setup", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) => (attempt === 2 ? Effect.never : Effect.succeed(PREPARED_CONNECTION)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.closeLatestSession();
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      yield* TestClock.adjust("3 seconds");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connecting" && state.attempt === 2,
      );

      yield* harness.wake("application-active-long");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2 && state.attempt === 1,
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
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        generation: 1,
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  const makeSilentSocketHarness = (options?: {
    readonly probe?: (attempt: number) => Effect.Effect<void, ConnectionAttemptError>;
    readonly checkHost?: (check: number) => ConnectionDriver.RouteCheck;
    readonly awaitingReply?: (attempt: number) => boolean;
  }) =>
    Effect.gen(function* () {
      const hostChecks = yield* Ref.make<ReadonlyArray<string>>([]);
      const harness = yield* makeHarness({
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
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

  it.effect(
    "replaces a LAN socket that stays silent while its host answers afresh (network-changed)",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeSilentSocketHarness();
        const supervisor = yield* EnvironmentSupervisor.make(LAN_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        yield* harness.wake("network-changed");
        yield* TestClock.adjust("499 millis");
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);

        yield* TestClock.adjust("1 millis");
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(yield* Ref.get(harness.hostChecks)).toEqual(["BearerConnectionTarget"]);
        expect(yield* Ref.get(harness.releaseCount)).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("replaces a silent remote socket after the remote silence window", () =>
    Effect.gen(function* () {
      const harness = yield* makeSilentSocketHarness();
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("network-changed");
      yield* TestClock.adjust("2499 millis");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);

      yield* TestClock.adjust("1 millis");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(yield* Ref.get(harness.hostChecks)).toEqual(["RelayConnectionTarget"]);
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

  it.effect("replaces a silent remote socket immediately after a long resume", () =>
    Effect.gen(function* () {
      const harness = yield* makeSilentSocketHarness();
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active-long");
      yield* TestClock.adjust("0 millis");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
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

  it.effect("checks the primary environment's socket when the device reports offline", () =>
    Effect.gen(function* () {
      const harness = yield* makeSilentSocketHarness();
      const target = new PrimaryConnectionTarget({
        ...TARGET,
        httpBaseUrl: "http://127.0.0.1:3773",
        wsBaseUrl: "ws://127.0.0.1:3773",
      });
      const supervisor = yield* EnvironmentSupervisor.make(
        { ...TARGET_ENTRY, target },
        { initiallyDesired: true },
      ).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.setNetworkStatus("offline");
      yield* TestClock.adjust("500 millis");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("replaces a remote socket after a long resume while the network reports offline", () =>
    Effect.gen(function* () {
      const harness = yield* makeSilentSocketHarness();
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.setNetworkStatus("offline");
      yield* harness.wake("application-active-long");
      yield* TestClock.adjust("2500 millis");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("checks the host afresh when the network changes after a frame", () =>
    Effect.gen(function* () {
      const frames = yield* Ref.make(0);
      const harness = yield* makeHarness({
        prepare: (attempt, target) =>
          attempt === 2
            ? Effect.sleep("200 millis").pipe(Effect.as(preparedFor(target)))
            : Effect.succeed(preparedFor(target)),
        initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
        probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
        inboundFrames: Ref.get(frames),
        checkHost: () => Effect.succeed("answered"),
      });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active-probe");
      yield* TestClock.adjust("100 millis");
      yield* harness.wake("network-changed");
      yield* TestClock.adjust("50 millis");
      yield* Ref.update(frames, (count) => count + 1);
      // The frame cancels the in-flight speculative dial at 200 ms, then a fresh default 2500 ms check runs.
      yield* TestClock.adjust("2549 millis");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);

      yield* TestClock.adjust("1 millis");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps a running check's window when the network changes during a long resume", () =>
    Effect.gen(function* () {
      const harness = yield* makeSilentSocketHarness();
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active-long");
      yield* TestClock.adjust("50 millis");
      yield* harness.wake("network-changed");
      yield* harness.setNetworkStatus("offline");
      yield* TestClock.adjust("100 millis");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "retries checkHost once immediately after attempt #1 fails on mobile, then sleeps 1s",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeSilentSocketHarness({
          checkHost: (check) => (check <= 2 ? "silent" : "answered"),
        });
        const supervisor = yield* EnvironmentSupervisor.make(LAN_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              harness.dependencies,
              Layer.succeed(RpcSession.WebSocketUpgradeHeaders, true),
            ),
          ),
        );

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        yield* harness.wake("network-changed");
        yield* TestClock.adjust("200 millis");
        // Attempt #1 and immediate 0ms retry Attempt #2 both ran at 200ms without sleeping.
        expect(yield* Ref.get(harness.hostChecks)).toHaveLength(2);
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);

        yield* TestClock.adjust("999 millis");
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);

        yield* TestClock.adjust("1 millis");
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(yield* Ref.get(harness.hostChecks)).toHaveLength(3);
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

  it.effect("checks the host when a network change arrives during a foreground probe", () =>
    Effect.gen(function* () {
      const harness = yield* makeSilentSocketHarness();
      const supervisor = yield* EnvironmentSupervisor.make(LAN_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active");
      yield* TestClock.adjust("100 millis");
      yield* harness.wake("network-changed");
      yield* TestClock.adjust("499 millis");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);

      yield* TestClock.adjust("1 millis");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps waiting for the probe when a frame arrives during the host check", () =>
    Effect.gen(function* () {
      const frames = yield* Ref.make(0);
      const harness = yield* makeHarness({
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
        initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
        probe: (attempt) => (attempt === 1 ? Effect.sleep("2 seconds") : Effect.void),
        inboundFrames: Ref.get(frames),
        checkHost: () => Ref.update(frames, (count) => count + 1).pipe(Effect.as("answered")),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("network-changed");
      yield* TestClock.adjust("5 seconds");

      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["application-active-probe", "application-active-long"] as const)(
    "keeps waiting for the probe when a frame arrives during speculative wake (%s)",
    (wakeup) =>
      Effect.gen(function* () {
        const frames = yield* Ref.make(0);
        const harness = yield* makeHarness({
          prepare: (attempt, target) =>
            attempt === 1
              ? Effect.succeed(preparedFor(target))
              : Effect.sleep("500 millis").pipe(Effect.as(preparedFor(target))),
          initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
          probe: (attempt) => (attempt === 1 ? Effect.sleep("2 seconds") : Effect.void),
          inboundFrames: Ref.get(frames),
        });
        const supervisor = yield* EnvironmentSupervisor.make(LAN_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        yield* harness.wake(wakeup);
        yield* TestClock.adjust("75 millis");
        yield* Ref.update(frames, (count) => count + 1);
        yield* TestClock.adjust("5 seconds");

        expect(yield* Ref.get(harness.sessionCount)).toBe(1);
        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps a long-resume socket that delivers a frame during a slow speculative dial", () =>
    Effect.gen(function* () {
      const frames = yield* Ref.make(0);
      const harness = yield* makeHarness({
        prepare: (attempt, target) =>
          attempt === 1
            ? Effect.succeed(preparedFor(target))
            : Effect.sleep("500 millis").pipe(Effect.as(preparedFor(target))),
        initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
        probe: (attempt) => (attempt === 1 ? Effect.sleep("2500 millis") : Effect.void),
        inboundFrames: Ref.get(frames),
        checkHost: () => Effect.sleep("2 seconds").pipe(Effect.as("answered")),
      });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active-long");
      yield* TestClock.adjust("75 millis");
      yield* Ref.update(frames, (count) => count + 1);
      yield* TestClock.adjust("5 seconds");

      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("waits out a LAN resume probe when the host does not answer a fresh request", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt, target) =>
          attempt === 2
            ? Effect.fail(transient("Host still unreachable."))
            : Effect.succeed(preparedFor(target)),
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

  it.effect.each(["application-active-probe", "network-changed"] as const)(
    "gives a live remote socket 15 seconds to answer a %s probe",
    (wakeup) =>
      Effect.gen(function* () {
        // A slow path delays both the fresh request and a speculative replacement dial.
        const harness = yield* makeHarness({
          prepare: (attempt, target) =>
            attempt === 1
              ? Effect.succeed(preparedFor(target))
              : Effect.sleep("6 seconds").pipe(Effect.as(preparedFor(target))),
          initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
          probe: (attempt) => (attempt === 1 ? Effect.sleep("4 seconds") : Effect.void),
          checkHost: () => Effect.succeed("silent"),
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

  it.effect("replaces an unanswered long resume probe even while the network reports offline", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt, target) =>
          attempt === 2
            ? Effect.fail(transient("Radio waking up."))
            : Effect.succeed(preparedFor(target)),
        probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active-long");
      yield* harness.setNetworkStatus("offline");
      yield* TestClock.adjust("1499 millis");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);

      yield* TestClock.adjust("1 millis");
      const reconnected = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(reconnected.lastFailure).toBeNull();
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("reconnects immediately when the session closes during a resume probe", () =>
    Effect.gen(function* () {
      const probeStarted = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        probe: (attempt) =>
          attempt === 1
            ? Deferred.succeed(probeStarted, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.void,
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active-probe");
      yield* Deferred.await(probeStarted);
      yield* harness.closeLatestSession();

      const reconnected = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(reconnected.attempt).toBe(1);
      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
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

  it.effect("honors an explicit disconnect while a foreground probe is stalled", () =>
    Effect.gen(function* () {
      const probeStarted = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        probe: () => Deferred.succeed(probeStarted, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active");
      yield* Deferred.await(probeStarted);
      yield* supervisor.disconnect;
      yield* awaitState(supervisor.state, (state) => state.phase === "available");

      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }),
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

  it.effect("replaces a session when a retry lands late in a slow foreground probe", () =>
    Effect.gen(function* () {
      const probeStarted = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        probe: () => Deferred.succeed(probeStarted, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      yield* harness.wake("application-active");
      yield* Deferred.await(probeStarted);
      yield* TestClock.adjust("13 seconds");
      // The retry's own deadline falls after the foreground one, but it still
      // asks for a definite answer, so the first miss is not forgiven.
      yield* supervisor.retryNow;
      yield* TestClock.adjust("5 seconds");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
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
          remoteAuthorization.authorizeDpop({ expectedEnvironmentId: TARGET.environmentId }).pipe(
            Effect.map((prepared) => ({
              ...prepared,
              label: prepared.label ?? RELAY_TARGET.label,
              target: RELAY_TARGET,
            })),
          ),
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

  it.effect("shares one head start across several slow LAN routes", () =>
    Effect.gen(function* () {
      const secondLanTarget = new BearerConnectionTarget({
        environmentId: TARGET.environmentId,
        label: TARGET.label,
        connectionId: "bearer:second-lan",
      });
      const entry: ConnectionCatalogEntry = {
        ...LAN_THEN_RELAY_ENTRY,
        alternateRoutes: [
          {
            target: secondLanTarget,
            profile: Option.some(
              new BearerConnectionProfile({
                connectionId: secondLanTarget.connectionId,
                environmentId: TARGET.environmentId,
                label: TARGET.label,
                httpBaseUrl: "http://192.168.56.1:3773/",
                wsBaseUrl: "ws://192.168.56.1:3773/",
              }),
            ),
          },
          { target: RELAY_TARGET, profile: Option.none() },
        ],
      };
      const checking = yield* Ref.make(0);
      const checkingLans = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          route.target._tag === "BearerConnectionTarget"
            ? Ref.updateAndGet(checking, (count) => count + 1).pipe(
                Effect.flatMap((count) =>
                  count === 2 ? Deferred.succeed(checkingLans, undefined) : Effect.void,
                ),
                Effect.andThen(Effect.sleep("2500 millis")),
                Effect.as("silent" as const),
              )
            : Effect.succeed("unchecked"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(entry, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* Deferred.await(checkingLans);
      yield* TestClock.adjust("500 millis");
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
        "RelayConnectionTarget",
      );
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

  it.effect("still tries a slow LAN route when relay fails", () =>
    Effect.gen(function* () {
      const checkingLan = yield* Deferred.make<void>();
      const attempted: string[] = [];
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          route.target._tag === "BearerConnectionTarget"
            ? Deferred.succeed(checkingLan, undefined).pipe(
                Effect.andThen(Effect.sleep("2500 millis")),
                Effect.as("answered" as const),
              )
            : Effect.succeed("unchecked"),
        prepare: (_attempt, target) => {
          attempted.push(target._tag);
          return target._tag === "RelayConnectionTarget"
            ? Effect.fail(blocked("Sign in to T3 Connect."))
            : Effect.succeed(preparedFor(target));
        },
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* Deferred.await(checkingLan);
      yield* TestClock.adjust("2500 millis");
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(attempted).toEqual(["RelayConnectionTarget", "BearerConnectionTarget"]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("retries instead of waiting on a LAN route that stayed silent after relay failed", () =>
    Effect.gen(function* () {
      const checkingLan = yield* Deferred.make<void>();
      const attempted: string[] = [];
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          route.target._tag === "BearerConnectionTarget"
            ? Deferred.succeed(checkingLan, undefined).pipe(
                Effect.andThen(Effect.sleep("2500 millis")),
                Effect.as("silent" as const),
              )
            : Effect.succeed("unchecked"),
        prepare: (_attempt, target) => {
          attempted.push(target._tag);
          return target._tag === "RelayConnectionTarget"
            ? Effect.fail(transient("Relay socket closed."))
            : Effect.never;
        },
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* Deferred.await(checkingLan);
      yield* TestClock.adjust("2500 millis");
      yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      expect(attempted).toEqual(["RelayConnectionTarget"]);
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

  it.effect("does not report a route that failed before reaching its host's sign-in", () =>
    Effect.gen(function* () {
      const failures = [
        new ConnectionBlockedError({
          reason: "permission",
          detail: "T3 Connect is not enabled on this machine.",
          hop: "tunnel",
          failureCause: "tunnel_not_enabled",
        }),
        new ConnectionBlockedError({
          reason: "authentication",
          detail: "This device's clock is wrong.",
          hop: "server",
          failureCause: "clock_skew",
        }),
      ];
      for (const failure of failures) {
        const harness = yield* makeHarness({
          checkRoute: () => Effect.succeed("answered"),
          prepare: (_attempt, target) =>
            target._tag === "BearerConnectionTarget"
              ? Effect.fail(failure)
              : Effect.succeed(preparedFor(target)),
        });
        const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        const state = yield* awaitState(supervisor.state, (value) => value.phase === "connected");
        expect(state.refusedRouteIds).toEqual([]);
      }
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

  it.effect("keeps reporting a refused route after moving to a better route", () =>
    Effect.gen(function* () {
      const loopbackTarget = new BearerConnectionTarget({
        environmentId: TARGET.environmentId,
        label: TARGET.label,
        connectionId: "bearer:loopback",
      });
      const entry: ConnectionCatalogEntry = {
        target: loopbackTarget,
        profile: Option.some(
          new BearerConnectionProfile({
            connectionId: loopbackTarget.connectionId,
            environmentId: TARGET.environmentId,
            label: TARGET.label,
            httpBaseUrl: "http://127.0.0.1:3773/",
            wsBaseUrl: "ws://127.0.0.1:3773/",
          }),
        ),
        alternateRoutes: [LAN_ROUTE, { target: RELAY_TARGET, profile: Option.none() }],
        enabled: true,
      };
      const lanReachable = yield* Ref.make(false);
      const checkRoute = (route: ConnectionRoute) =>
        connectionRouteId(route.target) === LAN_TARGET.connectionId
          ? Ref.get(lanReachable).pipe(
              Effect.map((reachable): ConnectionDriver.RouteCheck =>
                reachable ? "answered" : "silent",
              ),
            )
          : Effect.succeed<ConnectionDriver.RouteCheck>(
              route.target._tag === "BearerConnectionTarget" ? "answered" : "unchecked",
            );
      const prepare = (target: ConnectionTarget) =>
        connectionRouteId(target) === loopbackTarget.connectionId
          ? Effect.fail(hostRefusal())
          : Effect.succeed(preparedFor(target));
      const harness = yield* makeHarness({
        checkRoute,
        preflight: (route) =>
          ConnectionDriver.preflightRoute(checkRoute(route), prepare(route.target)),
        prepare: (_attempt, target) => prepare(target),
      });
      const supervisor = yield* EnvironmentSupervisor.make(entry, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      const overRelay = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
        "RelayConnectionTarget",
      );
      expect(overRelay.refusedRouteIds).toEqual([loopbackTarget.connectionId]);

      yield* Ref.set(lanReachable, true);
      yield* harness.wake("network-changed");
      const overLan = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(
        connectionRouteId(
          Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target,
        ),
      ).toBe(LAN_TARGET.connectionId);
      expect(overLan.refusedRouteIds).toEqual([loopbackTarget.connectionId]);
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

  it.effect.each(["network-changed", "application-active-probe"] as const)(
    "checks a silent LAN route again on %s",
    (reason) =>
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

  it.effect("keeps checking a LAN route every minute when it answers but cannot be prepared", () =>
    Effect.gen(function* () {
      const lanPreflights = yield* Ref.make(0);
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          Effect.succeed(route.target._tag === "BearerConnectionTarget" ? "silent" : "unchecked"),
        preflight: (route) =>
          route.target._tag === "BearerConnectionTarget"
            ? Ref.update(lanPreflights, (count) => count + 1).pipe(Effect.as("unprepared" as const))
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
      for (let minute = 0; minute < 10; minute += 1) {
        yield* TestClock.adjust("60 seconds");
      }
      expect(yield* Ref.get(lanPreflights)).toBe(10);
    }),
  );

  it.effect("ignores a dead LAN check that was running when the network changed", () =>
    Effect.gen(function* () {
      const lanChecks = yield* Ref.make(0);
      const checkStarted = yield* Deferred.make<void>();
      const finishCheck = yield* Deferred.make<void>();
      const woke = yield* Ref.make(false);
      const wakeupHandled = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          route.target._tag === "BearerConnectionTarget"
            ? Ref.updateAndGet(lanChecks, (count) => count + 1).pipe(
                Effect.flatMap((check) =>
                  check === 1
                    ? Effect.succeed("silent" as const)
                    : check === 2
                      ? Deferred.succeed(checkStarted, undefined).pipe(
                          Effect.andThen(Deferred.await(finishCheck)),
                          Effect.as("silent" as const),
                        )
                      : Effect.succeed("answered" as const),
                ),
              )
            : Effect.succeed("unchecked"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
        // The wakeup probes the session only after it forgets the silent routes.
        probe: () =>
          Ref.get(woke).pipe(
            Effect.flatMap((afterWake) =>
              afterWake ? Deferred.succeed(wakeupHandled, undefined) : Effect.void,
            ),
            Effect.asVoid,
          ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      yield* TestClock.adjust("60 seconds");
      yield* Deferred.await(checkStarted);
      yield* Ref.set(woke, true);
      yield* harness.wake("network-changed");
      yield* Deferred.await(wakeupHandled);
      yield* Deferred.succeed(finishCheck, undefined);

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
                      Effect.as({
                        version: 1 as const,
                        type: "snapshot" as const,
                        config: {
                          directEndpoints: [{ kind: "tailnet", httpBaseUrl: lateAddress }],
                        } as unknown as ServerConfig,
                      }),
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
    "refreshes direct endpoints over the live session and switches to a renamed host when HTTP stops answering",
    () =>
      Effect.gen(function* () {
        const oldRoute: ConnectionRoute = {
          target: new BearerConnectionTarget({
            environmentId: TARGET.environmentId,
            label: TARGET.label,
            connectionId: "bearer:old-dns",
          }),
          profile: Option.some(
            new BearerConnectionProfile({
              connectionId: "bearer:old-dns",
              environmentId: TARGET.environmentId,
              label: TARGET.label,
              httpBaseUrl: "https://old-host.tail1234.ts.net:4001/",
              wsBaseUrl: "wss://old-host.tail1234.ts.net:4001/",
              network: "tailscale",
            }),
          ),
        };
        const entry: ConnectionCatalogEntry = {
          target: oldRoute.target,
          profile: oldRoute.profile,
          enabled: true,
        };
        const renamedUrl = "https://renamed-host.tail1234.ts.net:4001/";
        const current = yield* Ref.make(entry);
        const oldAlive = yield* Ref.make(true);
        const harness = yield* makeHarness({
          initialConfig: () => Effect.succeed({ directEndpoints: [] } as unknown as ServerConfig),
          serverGetConfig: () =>
            Effect.sleep("6 seconds").pipe(
              Effect.as({
                directEndpoints: [{ kind: "tailnet", httpBaseUrl: renamedUrl }],
              } as unknown as ServerConfig),
            ),
          checkRoute: (route) =>
            connectionRouteId(route.target) === "bearer:old-dns"
              ? Ref.get(oldAlive).pipe(Effect.map((alive) => (alive ? "answered" : "silent")))
              : Effect.succeed("answered"),
          checkHost: (prepared) =>
            connectionRouteId(prepared.target) === "bearer:old-dns"
              ? Ref.get(oldAlive).pipe(Effect.map((alive) => (alive ? "answered" : "silent")))
              : Effect.succeed("answered"),
          prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
        });
        const supervisor = yield* EnvironmentSupervisor.make(entry, {
          initiallyDesired: true,
          learnRoutes: ({ activeRoute, reported }) =>
            Effect.gen(function* () {
              const saved = yield* Ref.get(current);
              const routes = mergeLearnedRoutes({
                entry: saved,
                activeRoute,
                reported,
                allowInsecure: false,
              });
              if (routes === null) return Option.none();
              const next = entryWithRoutes(saved, routes);
              yield* Ref.set(current, next);
              return Option.some(next);
            }),
        }).pipe(Effect.provide(harness.dependencies));

        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 1,
        );
        yield* Ref.set(oldAlive, false);
        yield* supervisor.checkHttpOrigin ?? Effect.fail("missing checkHttpOrigin");
        yield* TestClock.adjust("6 seconds");

        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(
          connectionRouteId(
            Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target,
          ),
        ).toBe(
          `learned:${TARGET.environmentId}:https://renamed-host.tail1234.ts.net:4001@bearer:old-dns`,
        );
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

  it.effect(
    "keeps the live session if the active HTTP origin recovers while alternate preflight is pending",
    () =>
      Effect.gen(function* () {
        const primaryRoute: ConnectionRoute = {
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
              httpBaseUrl: "https://host.tail1234.ts.net:4001/",
              wsBaseUrl: "wss://host.tail1234.ts.net:4001/",
              network: "tailscale",
            }),
          ),
        };
        const backupRoute: ConnectionRoute = {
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
          target: primaryRoute.target,
          profile: primaryRoute.profile,
          alternateRoutes: [backupRoute],
          enabled: true,
        };
        const originAlive = yield* Ref.make(true);
        const preflightStarted = yield* Deferred.make<void>();
        const finishPreflight = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          checkRoute: () => Effect.succeed("answered"),
          checkHost: () =>
            Ref.get(originAlive).pipe(Effect.map((alive) => (alive ? "answered" : "silent"))),
          preflight: () =>
            Deferred.succeed(preflightStarted, undefined).pipe(
              Effect.andThen(Deferred.await(finishPreflight)),
              Effect.as("ready" as const),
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
        yield* Ref.set(originAlive, false);
        yield* supervisor.checkHttpOrigin ?? Effect.fail("missing checkHttpOrigin");
        yield* Deferred.await(preflightStarted);

        // DNS recovers before preflight finishes: keep the working session.
        yield* Ref.set(originAlive, true);
        yield* Deferred.succeed(finishPreflight, undefined);
        yield* TestClock.adjust("1 second");

        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
        expect(
          connectionRouteId(
            Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target,
          ),
        ).toBe("bearer:tailnet-dns");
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

  it.effect("replaces a stalled session on return to the app after its wakeup stream died", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ probe: () => Effect.never });
      const returns = yield* SubscriptionRef.make(0);
      const subscriptions = yield* Ref.make(0);
      const dying = ConnectionWakeups.ConnectionWakeups.of({
        changes: Stream.unwrap(
          Ref.updateAndGet(subscriptions, (count) => count + 1).pipe(
            Effect.map((count) =>
              count === 1
                ? Stream.die(new Error("platform wakeup stream died"))
                : SubscriptionRef.changes(returns).pipe(
                    Stream.drop(1),
                    Stream.map(() => "application-active" as const),
                  ),
            ),
          ),
        ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provideService(ConnectionWakeups.ConnectionWakeups, dying),
        Effect.provide(harness.dependencies),
      );
      yield* TestClock.adjust("10 minutes");
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        generation: 1,
      });

      // The user returns to the app; the session's probe never answers.
      yield* SubscriptionRef.update(returns, (count) => count + 1);
      yield* TestClock.adjust("15 seconds");
      yield* TestClock.adjust("15 seconds");
      yield* TestClock.adjust("10 minutes");
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        generation: 2,
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("still moves to a better route after one route check crashed", () =>
    Effect.gen(function* () {
      const lanReachable = yield* Ref.make(false);
      const preflights = yield* Ref.make(0);
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          route.target._tag === "BearerConnectionTarget"
            ? Ref.get(lanReachable).pipe(
                Effect.map((reachable) => (reachable ? "answered" : "silent")),
              )
            : Effect.succeed("unchecked"),
        preflight: () =>
          Ref.updateAndGet(preflights, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Effect.die(new Error("route check threw"))
                : Ref.get(lanReachable).pipe(
                    Effect.map((reachable) => (reachable ? "ready" : "silent")),
                  ),
            ),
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
      yield* TestClock.adjust("60 seconds");
      expect(yield* Ref.get(preflights)).toBeGreaterThanOrEqual(1);

      yield* Ref.set(lanReachable, true);
      for (let minute = 0; minute < 60; minute += 1) {
        yield* TestClock.adjust("60 seconds");
      }
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
        "BearerConnectionTarget",
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "reconnects immediately (0ms delay) when a socket closes within 2s of wake, once per wake",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          probe: () => Effect.void,
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        // Wake succeeds quickly, then the OS closes the suspended socket 100ms later.
        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("100 millis");
        yield* harness.closeLatestSession(
          Exit.fail(
            new ConnectionTransientError({
              reason: "transport",
              detail: "OS killed suspended socket.",
            }),
          ),
        );
        // Zero backoff sleep needed: generation 2 connects immediately without advancing TestClock!
        const reconnected = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(reconnected.attempt).toBe(1);

        // A second immediate drop without a fresh wake uses normal SESSION_LOSS_RETRY_DELAY_MS backoff.
        yield* harness.closeLatestSession(
          Exit.fail(
            new ConnectionTransientError({ reason: "transport", detail: "Dropped again." }),
          ),
        );
        const backingOff = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "backoff",
        );
        expect(backingOff.retryAt).not.toBeNull();
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "emits leaseVerified only when a wake probe succeeds, never when it fails or closes",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          probe: (attempt) => (attempt === 1 ? Effect.void : Effect.never),
        });
        const supervisor = yield* EnvironmentSupervisor.make(LAN_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        const verified = yield* Ref.make<ReadonlyArray<RpcSession.RpcSession>>([]);
        if (supervisor.leaseVerified !== undefined) {
          yield* supervisor.leaseVerified.pipe(
            Stream.runForEach((session) => Ref.update(verified, (all) => [...all, session])),
            Effect.forkScoped,
          );
        }

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        const firstSession = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));

        // Wake probe succeeds -> leaseVerified emits firstSession.
        yield* harness.wake("application-active-long");
        yield* TestClock.adjust("10 millis");
        expect(yield* Ref.get(verified)).toEqual([firstSession]);

        // Replace with session 2 whose probe hangs -> wake times out, leaseVerified does NOT emit.
        yield* harness.closeLatestSession(
          Exit.fail(new ConnectionTransientError({ reason: "transport", detail: "Closed" })),
        );
        yield* TestClock.adjust("1 second");
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        yield* harness.wake("application-active-long");
        yield* TestClock.adjust("200 millis");
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 3,
        );
        expect(yield* Ref.get(verified)).toEqual([firstSession]);
      }).pipe(Effect.provide(TestClock.layer())),
  );
});

describe("EnvironmentSupervisor speculative warm resume and keep-alive eviction", () => {
  it.effect(
    "skips speculative dial when a fast healthy WS answers within the 120ms short-wake grace",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
          probe: () => Effect.sleep("50 millis"),
        });
        const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        const verified = yield* Ref.make<ReadonlyArray<RpcSession.RpcSession>>([]);
        if (supervisor.leaseVerified !== undefined) {
          yield* supervisor.leaseVerified.pipe(
            Stream.runForEach((session) => Ref.update(verified, (all) => [...all, session])),
            Effect.forkScoped,
          );
        }

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        const firstSession = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));

        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("50 millis");
        yield* TestClock.adjust("200 millis");

        expect(yield* Ref.get(harness.prepareCount)).toBe(1);
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);
        expect(yield* Ref.get(harness.releaseCount)).toBe(0);
        expect(yield* Ref.get(verified)).toEqual([firstSession]);
        expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
          phase: "connected",
          generation: 1,
        });
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "races and atomically adopts a single speculative replacement on blackholed application-active-probe, even while offline",
    () =>
      Effect.gen(function* () {
        const spans: Array<Tracer.NativeSpan> = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        const observedPhases: Array<SupervisorConnectionState["phase"]> = [];
        const observedSessions: Array<Option.Option<RpcSession.RpcSession>> = [];
        const rememberedRoutes: Array<string> = [];
        const lanReachable = yield* Ref.make(false);

        const harness = yield* makeHarness({
          checkRoute: (route) =>
            route.target._tag === "BearerConnectionTarget"
              ? Ref.get(lanReachable).pipe(
                  Effect.map((reachable) => (reachable ? "answered" : "silent")),
                )
              : Effect.succeed("unchecked"),
          prepare: (attempt, target) =>
            attempt === 1
              ? Effect.succeed(preparedFor(target))
              : Effect.sleep("80 millis").pipe(Effect.as(preparedFor(target))),
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
        });
        const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
          initiallyDesired: true,
          rememberRoute: (routeId) =>
            Effect.sync(() => {
              rememberedRoutes.push(routeId);
            }),
        }).pipe(Effect.provide(harness.dependencies), Effect.withTracer(tracer));

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        const firstSession = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));

        yield* SubscriptionRef.changes(supervisor.state).pipe(
          Stream.drop(1),
          Stream.runForEach((next) =>
            Effect.sync(() => {
              observedPhases.push(next.phase);
            }),
          ),
          Effect.forkScoped,
        );
        yield* SubscriptionRef.changes(supervisor.session).pipe(
          Stream.drop(1),
          Stream.runForEach((next) =>
            Effect.sync(() => {
              observedSessions.push(next);
            }),
          ),
          Effect.forkScoped,
        );

        // Simulate iOS reporting offline momentarily on wake while LAN is now reachable.
        yield* Ref.set(lanReachable, true);
        yield* harness.setNetworkStatus("offline");
        yield* harness.wake("application-active-probe");

        yield* TestClock.adjust("119 millis");
        expect(yield* Ref.get(harness.prepareCount)).toBe(1);
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);

        // Speculative dial starts at 120ms; existing lease stays live while it dials.
        yield* TestClock.adjust("1 millis");
        expect(yield* Ref.get(harness.prepareCount)).toBe(2);
        expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session))).toBe(
          firstSession,
        );

        // At 200ms (+80ms) speculative dial finishes and swaps atomically without redialing.
        yield* TestClock.adjust("80 millis");
        const swapped = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        const secondSession = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));

        expect(secondSession).not.toBe(firstSession);
        expect(swapped.attempt).toBe(1);
        expect(swapped.lastFailure).toBeNull();
        expect(yield* Ref.get(harness.prepareCount)).toBe(2);
        expect(yield* Ref.get(harness.sessionCount)).toBe(2);
        expect(yield* Ref.get(harness.releaseCount)).toBe(1);
        expect(observedPhases).toEqual(["connected"]);
        expect(observedSessions.every(Option.isSome)).toBe(true);
        expect(rememberedRoutes).toEqual([
          connectionRouteId(RELAY_TARGET),
          connectionRouteId(LAN_TARGET),
        ]);
        expect(
          spans.filter((span) => span.name === "EnvironmentSupervisor.connectionLost"),
        ).toEqual([]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "adopts a winning speculative lease immediately without blocking on slow old-lease teardown",
    () =>
      Effect.gen(function* () {
        const oldReleaseFinished = yield* Ref.make(false);
        const harness = yield* makeHarness({
          prepare: (attempt, target) =>
            attempt === 1
              ? Effect.succeed(preparedFor(target))
              : Effect.sleep("80 millis").pipe(Effect.as(preparedFor(target))),
          // Simulates RpcClient's 1s interrupt timeout on a blackholed half-open socket.
          release: (attempt) =>
            attempt === 1
              ? Effect.sleep("1 second").pipe(Effect.andThen(Ref.set(oldReleaseFinished, true)))
              : Effect.void,
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
        });
        const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        const firstSession = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));

        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("200 millis");

        const swapped = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(swapped.generation).toBe(2);
        expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session))).not.toBe(
          firstSession,
        );
        expect(yield* Ref.get(oldReleaseFinished)).toBe(false);

        yield* TestClock.adjust("1 second");
        expect(yield* Ref.get(oldReleaseFinished)).toBe(true);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "starts speculative replacement immediately (0ms grace) on blackholed application-active-long",
    () =>
      Effect.gen(function* () {
        const spans: Array<Tracer.NativeSpan> = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        const speculativeDialStarted = yield* Deferred.make<number>();
        const harness = yield* makeHarness({
          prepare: (attempt, target) =>
            attempt === 1
              ? Effect.succeed(preparedFor(target))
              : Clock.currentTimeMillis.pipe(
                  Effect.flatMap((now) => Deferred.succeed(speculativeDialStarted, now)),
                  Effect.andThen(Effect.sleep("60 millis")),
                  Effect.as(preparedFor(target)),
                ),
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
        });
        const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies), Effect.withTracer(tracer));

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        const wokeAt = yield* Clock.currentTimeMillis;
        yield* harness.wake("application-active-long");
        const startedAt = yield* Deferred.await(speculativeDialStarted);
        // Speculative dial started at 0ms grace (without advancing TestClock).
        expect(startedAt).toBe(wokeAt);
        expect(yield* Ref.get(harness.prepareCount)).toBe(2);

        yield* TestClock.adjust("60 millis");
        const swapped = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(swapped.attempt).toBe(1);
        expect(yield* Ref.get(harness.sessionCount)).toBe(2);
        expect(yield* Ref.get(harness.releaseCount)).toBe(1);
        expect(
          spans.filter((span) => span.name === "EnvironmentSupervisor.connectionLost"),
        ).toEqual([]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "keeps a slow healthy remote WS answering at 600ms and cancels a 900ms speculative dial cleanly",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
          // Speculative dial acquires session 2 at 120ms and waits 900ms in ready (finishes at 1020ms).
          ready: (attempt) => (attempt === 2 ? Effect.sleep("900 millis") : Effect.void),
          probe: (attempt) => (attempt === 1 ? Effect.sleep("600 millis") : Effect.void),
        });
        const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        const verified = yield* Ref.make<ReadonlyArray<RpcSession.RpcSession>>([]);
        if (supervisor.leaseVerified !== undefined) {
          yield* supervisor.leaseVerified.pipe(
            Stream.runForEach((session) => Ref.update(verified, (all) => [...all, session])),
            Effect.forkScoped,
          );
        }

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        const firstSession = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));

        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("120 millis");
        expect(yield* Ref.get(harness.sessionCount)).toBe(2);
        expect(yield* Ref.get(harness.releaseCount)).toBe(0);

        // Old WS answers probe at 600ms -> speculative session 2 scope is closed, zero reconnect.
        yield* TestClock.adjust("480 millis");
        yield* TestClock.adjust("1 second");

        expect(yield* Ref.get(harness.sessionCount)).toBe(2);
        expect(yield* Ref.get(harness.releaseCount)).toBe(1);
        expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session))).toBe(
          firstSession,
        );
        expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
          phase: "connected",
          generation: 1,
        });
        expect(yield* Ref.get(verified)).toEqual([firstSession]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps the existing WS connected when speculative dial fails and probe answers", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt, target) =>
          attempt === 2
            ? Effect.sleep("80 millis").pipe(
                Effect.andThen(Effect.fail(transient("Radio still waking up."))),
              )
            : Effect.succeed(preparedFor(target)),
        probe: (attempt) => (attempt === 1 ? Effect.sleep("500 millis") : Effect.void),
      });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      const verified = yield* Ref.make<ReadonlyArray<RpcSession.RpcSession>>([]);
      if (supervisor.leaseVerified !== undefined) {
        yield* supervisor.leaseVerified.pipe(
          Stream.runForEach((session) => Ref.update(verified, (all) => [...all, session])),
          Effect.forkScoped,
        );
      }

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      const firstSession = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));

      yield* harness.wake("application-active-probe");
      yield* TestClock.adjust("200 millis");
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        generation: 1,
      });

      yield* TestClock.adjust("300 millis");
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session))).toBe(firstSession);
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
      expect(yield* Ref.get(verified)).toEqual([firstSession]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "replaces cleanly without connectionLost or offline park if short-probe times out after speculative failure",
    () =>
      Effect.gen(function* () {
        const spans: Array<Tracer.NativeSpan> = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        const harness = yield* makeHarness({
          prepare: (attempt, target) =>
            attempt === 2
              ? Effect.fail(transient("Radio still waking up."))
              : Effect.succeed(preparedFor(target)),
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
        });
        const supervisor = yield* EnvironmentSupervisor.make(LAN_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies), Effect.withTracer(tracer));

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        yield* harness.setNetworkStatus("offline");
        yield* harness.wake("application-active-probe");

        yield* TestClock.adjust("3 seconds");
        const replaced = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(replaced.lastFailure).toBeNull();
        expect(
          spans.filter((span) => span.name === "EnvironmentSupervisor.connectionLost"),
        ).toEqual([]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "closes a hung in-flight speculative dial scope cleanly at establishmentTimeout after the existing WS disconnects",
    () =>
      Effect.gen(function* () {
        const speculativeSessionReady = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
          // Attempt 2 is the speculative dial; hold it in ready after session acquisition.
          ready: (attempt) =>
            attempt === 2
              ? Deferred.succeed(speculativeSessionReady, undefined).pipe(
                  Effect.andThen(Effect.never),
                )
              : Effect.void,
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
        });
        const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("120 millis");
        yield* Deferred.await(speculativeSessionReady);
        expect(yield* Ref.get(harness.sessionCount)).toBe(2);

        // Old WS (index 0) disconnects while speculative dial (index 1) is in flight;
        // supervisor keeps waiting for the in-flight replacement up to establishmentTimeout.
        yield* harness.closeSession(0);
        yield* TestClock.adjust("14879 millis");
        expect(yield* Ref.get(harness.sessionCount)).toBe(2);

        // Once establishmentTimeout (15s from wake) elapses, hung speculative scope closes cleanly and session 3 connects.
        yield* TestClock.adjust("1 millis");
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );

        // Sessions 1 (closed) and 2 (aborted speculative) are both released; only session 3 lives.
        expect(yield* Ref.get(harness.sessionCount)).toBe(3);
        expect(yield* Ref.get(harness.releaseCount)).toBe(2);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "keeps a healthy in-flight speculative dial alive when the old WS closes and adopts it without redialing",
    () =>
      Effect.gen(function* () {
        const spans: Array<Tracer.NativeSpan> = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        const harness = yield* makeHarness({
          prepare: (attempt, target) =>
            attempt === 2
              ? Effect.sleep("250 millis").pipe(Effect.as(preparedFor(target)))
              : Effect.succeed(preparedFor(target)),
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
        });
        const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies), Effect.withTracer(tracer));

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        const firstSession = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));

        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("120 millis");
        expect(yield* Ref.get(harness.prepareCount)).toBe(2);
        expect(yield* Ref.get(harness.speculativeConnectCount)).toBe(1);

        // Old WS closes 50ms into the speculative dial; the in-flight replacement must finish and adopt.
        yield* TestClock.adjust("50 millis");
        yield* harness.closeSession(0);
        yield* TestClock.adjust("200 millis");

        const swapped = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session))).not.toBe(
          firstSession,
        );
        expect(swapped.attempt).toBe(1);
        expect(swapped.lastFailure).toBeNull();
        expect(yield* Ref.get(harness.prepareCount)).toBe(2);
        expect(yield* Ref.get(harness.sessionCount)).toBe(2);
        expect(yield* Ref.get(harness.releaseCount)).toBe(1);
        expect(yield* Ref.get(harness.committedLeaseCount)).toBe(1);
        expect(
          spans.filter((span) => span.name === "EnvironmentSupervisor.connectionLost"),
        ).toEqual([]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "keeps an in-flight slow-link speculative dial alive past the 1.5s long-resume probe deadline and adopts it",
    () =>
      Effect.gen(function* () {
        const speculativeDialStarted = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          prepare: (attempt, target) =>
            attempt === 2
              ? Deferred.succeed(speculativeDialStarted, undefined).pipe(
                  Effect.andThen(Effect.sleep("1800 millis")),
                  Effect.as(preparedFor(target)),
                )
              : Effect.succeed(preparedFor(target)),
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
        });
        const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        const firstSession = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));

        yield* harness.wake("application-active-long");
        yield* Deferred.await(speculativeDialStarted);
        expect(yield* Ref.get(harness.prepareCount)).toBe(2);

        // At 1500ms the old probe times out, but the in-flight replacement must NOT be aborted.
        yield* TestClock.adjust("1500 millis");
        expect(yield* Ref.get(harness.prepareCount)).toBe(2);
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);
        expect(yield* Ref.get(harness.committedLeaseCount)).toBe(0);

        // At 1800ms the slow replacement completes and is adopted directly without dialing a 3rd socket.
        yield* TestClock.adjust("300 millis");
        const swapped = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session))).not.toBe(
          firstSession,
        );
        expect(swapped.attempt).toBe(1);
        expect(yield* Ref.get(harness.prepareCount)).toBe(2);
        expect(yield* Ref.get(harness.sessionCount)).toBe(2);
        expect(yield* Ref.get(harness.releaseCount)).toBe(1);
        expect(yield* Ref.get(harness.committedLeaseCount)).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "does not commit validated lease for a losing speculative dial when the existing probe answers",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
          ready: (attempt) => (attempt === 2 ? Effect.sleep("500 millis") : Effect.void),
          probe: (attempt) => (attempt === 1 ? Effect.sleep("300 millis") : Effect.void),
        });
        const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("120 millis");
        expect(yield* Ref.get(harness.speculativeConnectCount)).toBe(1);

        yield* TestClock.adjust("200 millis");
        expect(yield* Ref.get(harness.committedLeaseCount)).toBe(0);
        expect(yield* Ref.get(harness.releaseCount)).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("closes an in-flight speculative dial scope cleanly on explicit disconnect", () =>
    Effect.gen(function* () {
      const speculativeSessionReady = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
        ready: (attempt) =>
          attempt === 2
            ? Deferred.succeed(speculativeSessionReady, undefined).pipe(
                Effect.andThen(Effect.never),
              )
            : Effect.void,
        probe: () => Effect.never,
      });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active-probe");
      yield* TestClock.adjust("120 millis");
      yield* Deferred.await(speculativeSessionReady);
      expect(yield* Ref.get(harness.sessionCount)).toBe(2);

      yield* supervisor.disconnect;
      yield* awaitState(supervisor.state, (state) => state.phase === "available");

      expect(yield* Ref.get(harness.releaseCount)).toBe(2);
      expect(Option.isNone(yield* SubscriptionRef.get(supervisor.session))).toBe(true);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "evicts a stale keep-alive checkHost at 500ms on mobile and retries immediately (0ms sleep) on RequestUnanswered",
    () =>
      Effect.gen(function* () {
        const checkCalls: Array<{ readonly timeoutMs: number | undefined; readonly atMs: number }> =
          [];
        const harness = yield* makeHarness({
          prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
          initialConfig: () => Effect.succeed(PROBE_CAPABLE_CONFIG),
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
          awaitingReply: (attempt) => Effect.succeed(attempt === 1),
          checkHost: (_prepared, checkOptions) =>
            Effect.gen(function* () {
              const atMs = yield* Clock.currentTimeMillis;
              const callIndex = checkCalls.length + 1;
              checkCalls.push({ timeoutMs: checkOptions?.timeoutMs, atMs });
              if (callIndex === 1) {
                // Attempt #1 hangs on a dead pooled HTTP/1.1 keep-alive socket until timeoutMs (500ms).
                return yield* Effect.sleep(checkOptions?.timeoutMs ?? 2_500).pipe(
                  Effect.as("silent" as const),
                );
              }
              // Attempt #2 opens a fresh TCP socket and answers in 50ms.
              return yield* Effect.sleep("50 millis").pipe(Effect.as("answered" as const));
            }),
        });
        const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              harness.dependencies,
              Layer.succeed(RpcSession.WebSocketUpgradeHeaders, true),
            ),
          ),
        );

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        // RequestUnanswered triggers after 2 ticks of UNANSWERED_REQUEST_CHECK_EVERY (2000ms).
        // On mobile: MOBILE_SILENT_SOCKET_CHECK_AFTER (200ms) -> Attempt #1 (500ms timeout) -> 0ms sleep
        // -> Attempt #2 (50ms) = 750ms, then waits out MOBILE_REMOTE_SILENT_SOCKET_AFTER (1200ms).
        yield* TestClock.adjust("2750 millis");
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);
        expect(checkCalls).toHaveLength(2);
        expect(checkCalls[0]?.timeoutMs).toBe(500);
        expect(checkCalls[1]?.timeoutMs).toBeUndefined();
        // Immediate 0ms retry: Attempt #2 started at the exact millisecond Attempt #1 timed out.
        expect(checkCalls[1]!.atMs - checkCalls[0]!.atMs).toBe(500);

        yield* TestClock.adjust("449 millis");
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);

        yield* TestClock.adjust("1 millis");
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "still adopts the winning speculative replacement without leaking when the old WS closes during adoption cleanup",
    () =>
      Effect.gen(function* () {
        const spans: Array<Tracer.NativeSpan> = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        const inboundCalls = yield* Ref.make(0);
        const cleanupEntered = yield* Deferred.make<void>();
        const closeOldSession = yield* Ref.make<Effect.Effect<void>>(Effect.void);

        const harness = yield* makeHarness({
          prepare: (attempt, target) =>
            attempt === 2
              ? Effect.sleep("80 millis").pipe(Effect.as(preparedFor(target)))
              : Effect.succeed(preparedFor(target)),
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
          inboundFrames: Ref.updateAndGet(inboundCalls, (count) => count + 1).pipe(
            Effect.flatMap((call) =>
              // Call #2 is frameWatcher's first tick at 50ms. Hold it open so interrupting
              // frameWatcher inside cleanupProbeCycle deterministically closes session 0
              // before monitorConnectedLease finishes unwinding.
              call === 2
                ? Effect.never.pipe(
                    Effect.onInterrupt(() =>
                      Ref.get(closeOldSession).pipe(
                        Effect.flatten,
                        Effect.andThen(Deferred.succeed(cleanupEntered, undefined)),
                        Effect.andThen(Effect.sleep("1 millis")),
                      ),
                    ),
                  )
                : Effect.succeed(0),
            ),
          ),
        });
        yield* Ref.set(closeOldSession, harness.closeSession(0));

        const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies), Effect.withTracer(tracer));

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        const firstSession = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));

        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("50 millis");
        yield* TestClock.adjust("150 millis");
        yield* Deferred.await(cleanupEntered);
        yield* TestClock.adjust("1 millis");

        const swapped = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session))).not.toBe(
          firstSession,
        );
        expect(swapped.attempt).toBe(1);
        expect(swapped.lastFailure).toBeNull();
        expect(yield* Ref.get(harness.prepareCount)).toBe(2);
        expect(yield* Ref.get(harness.sessionCount)).toBe(2);
        expect(yield* Ref.get(harness.releaseCount)).toBe(1);
        expect(
          spans.filter((span) => span.name === "EnvironmentSupervisor.connectionLost"),
        ).toEqual([]);

        yield* supervisor.disconnect;
        yield* awaitState(supervisor.state, (state) => state.phase === "available");
        expect(yield* Ref.get(harness.releaseCount)).toBe(2);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "cancels a hung pre-suspension speculative dial and starts a fresh 0ms dial on application-active-long",
    () =>
      Effect.gen(function* () {
        const spans: Array<Tracer.NativeSpan> = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        const hungSpeculativeReady = yield* Deferred.make<void>();
        const freshDialStartedAt = yield* Deferred.make<number>();

        const harness = yield* makeHarness({
          prepare: (attempt, target) =>
            attempt === 3
              ? Clock.currentTimeMillis.pipe(
                  Effect.flatMap((now) => Deferred.succeed(freshDialStartedAt, now)),
                  Effect.andThen(Effect.sleep("60 millis")),
                  Effect.as(preparedFor(target)),
                )
              : Effect.succeed(preparedFor(target)),
          ready: (attempt) =>
            attempt === 2
              ? Deferred.succeed(hungSpeculativeReady, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.void,
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
        });
        const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies), Effect.withTracer(tracer));

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        // Wake #1 starts a speculative dial (attempt 2) that hangs across OS suspension.
        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("120 millis");
        yield* Deferred.await(hungSpeculativeReady);
        expect(yield* Ref.get(harness.sessionCount)).toBe(2);
        expect(yield* Ref.get(harness.releaseCount)).toBe(0);

        yield* TestClock.adjust("500 millis");
        const longWakeAt = yield* Clock.currentTimeMillis;
        yield* harness.wake("application-active-long");

        // Hung dial is cancelled and a fresh speculative dial (attempt 3) starts at 0ms.
        expect(yield* Deferred.await(freshDialStartedAt)).toBe(longWakeAt);
        expect(yield* Ref.get(harness.prepareCount)).toBe(3);
        expect(yield* Ref.get(harness.releaseCount)).toBe(1);

        yield* TestClock.adjust("60 millis");
        const swapped = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(swapped.attempt).toBe(1);
        expect(swapped.lastFailure).toBeNull();
        expect(yield* Ref.get(harness.sessionCount)).toBe(3);
        expect(yield* Ref.get(harness.releaseCount)).toBe(2);
        expect(
          spans.filter((span) => span.name === "EnvironmentSupervisor.connectionLost"),
        ).toEqual([]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "resets frame baseline and starts a fresh speculative dial when application-active-probe arrives after an earlier wake saw a frame",
    () =>
      Effect.gen(function* () {
        const spans: Array<Tracer.NativeSpan> = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        const frames = yield* Ref.make(0);
        const harness = yield* makeHarness({
          prepare: (attempt, target) =>
            attempt === 2
              ? Effect.sleep("80 millis").pipe(Effect.as(preparedFor(target)))
              : Effect.succeed(preparedFor(target)),
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
          inboundFrames: Ref.get(frames),
        });
        const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies), Effect.withTracer(tracer));

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        // Wake #1 sees an inbound frame while its probe stays unanswered.
        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("50 millis");
        yield* Ref.update(frames, (count) => count + 1);
        yield* TestClock.adjust("50 millis");
        yield* TestClock.adjust("400 millis");
        expect(yield* Ref.get(harness.prepareCount)).toBe(1);
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);

        // App re-backgrounds and OS kills socket silently; wake #2 must race after 120ms.
        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("119 millis");
        expect(yield* Ref.get(harness.prepareCount)).toBe(1);

        yield* TestClock.adjust("1 millis");
        expect(yield* Ref.get(harness.prepareCount)).toBe(2);

        yield* TestClock.adjust("80 millis");
        const swapped = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(swapped.attempt).toBe(1);
        expect(swapped.lastFailure).toBeNull();
        expect(yield* Ref.get(harness.prepareCount)).toBe(2);
        expect(yield* Ref.get(harness.sessionCount)).toBe(2);
        expect(yield* Ref.get(harness.releaseCount)).toBe(1);
        expect(
          spans.filter((span) => span.name === "EnvironmentSupervisor.connectionLost"),
        ).toEqual([]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "re-arms speculative dial on a fresh application-active-probe after an earlier speculative dial failed",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          prepare: (attempt, target) =>
            attempt === 2
              ? Effect.sleep("50 millis").pipe(
                  Effect.andThen(Effect.fail(transient("Radio still waking up."))),
                )
              : attempt === 3
                ? Effect.sleep("80 millis").pipe(Effect.as(preparedFor(target)))
                : Effect.succeed(preparedFor(target)),
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
        });
        const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        // Wake #1's speculative dial (attempt 2) fails while the radio is waking up.
        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("200 millis");
        expect(yield* Ref.get(harness.prepareCount)).toBe(2);
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);

        // Wake #2 arrives while probe is still pending -> starts fresh speculative dial at +120ms.
        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("119 millis");
        expect(yield* Ref.get(harness.prepareCount)).toBe(2);

        yield* TestClock.adjust("1 millis");
        expect(yield* Ref.get(harness.prepareCount)).toBe(3);

        yield* TestClock.adjust("80 millis");
        const swapped = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(swapped.attempt).toBe(1);
        expect(yield* Ref.get(harness.sessionCount)).toBe(2);
        expect(yield* Ref.get(harness.releaseCount)).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "notifies perf probe on initial connect and seamless speculative adoption without UI phase flash",
    () =>
      Effect.gen(function* () {
        const connected: Array<readonly [string, number]> = [];
        const previousProbe = (globalThis as { __t3PerfProbe?: unknown }).__t3PerfProbe;
        (
          globalThis as {
            __t3PerfProbe?: { onEnvironmentConnected: (id: string, generation: number) => void };
          }
        ).__t3PerfProbe = {
          onEnvironmentConnected: (id, generation) => {
            connected.push([id, generation]);
          },
        };
        return yield* Effect.gen(function* () {
          let probePass = true;
          const harness = yield* makeHarness({
            prepare: (attempt, target) =>
              attempt === 2
                ? Effect.sleep("80 millis").pipe(Effect.as(preparedFor(target)))
                : Effect.succeed(preparedFor(target)),
            probe: () => Effect.suspend(() => (probePass ? Effect.void : Effect.never)),
          });
          const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
            initiallyDesired: true,
          }).pipe(Effect.provide(harness.dependencies));

          yield* awaitState(supervisor.state, (state) => state.phase === "connected");
          expect(connected).toEqual([[RELAY_ENTRY.target.environmentId, 1]]);

          // A healthy wake probe keeps the existing session and does not emit a reconnect mark.
          yield* harness.wake("application-active-probe");
          yield* TestClock.adjust("50 millis");
          expect(connected).toEqual([[RELAY_ENTRY.target.environmentId, 1]]);

          // A blackholed wake races speculative replacement; nothing emits until adoption completes.
          probePass = false;
          yield* harness.wake("application-active-probe");
          yield* TestClock.adjust("120 millis");
          yield* TestClock.adjust("79 millis");
          expect(connected).toEqual([[RELAY_ENTRY.target.environmentId, 1]]);

          yield* TestClock.adjust("1 millis");
          yield* awaitState(
            supervisor.state,
            (state) => state.phase === "connected" && state.generation === 2,
          );
          expect(connected).toEqual([
            [RELAY_ENTRY.target.environmentId, 1],
            [RELAY_ENTRY.target.environmentId, 2],
          ]);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (previousProbe === undefined) {
                delete (globalThis as { __t3PerfProbe?: unknown }).__t3PerfProbe;
              } else {
                (globalThis as { __t3PerfProbe?: unknown }).__t3PerfProbe = previousProbe;
              }
            }),
          ),
        );
      }).pipe(Effect.provide(TestClock.layer())),
  );
});
