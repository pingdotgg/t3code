import { WS_METHODS } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Tracer from "effect/Tracer";

import type { ConnectionCatalogEntry, ConnectionRoute } from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  type ConnectionAttemptError,
  type ConnectionTarget,
  ConnectionTransientError,
  type NetworkStatus,
  NO_REFUSED_ROUTES,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "./model.ts";
import * as RpcSession from "../rpc/session.ts";
import type { ConnectionPersistenceError } from "../platform/persistence.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import { NETWORK_BLOCKING_HINT } from "../errors/network.ts";
import * as ConnectionWakeups from "./wakeups.ts";
import {
  connectionRouteId,
  connectionRouteKind,
  connectionRoutes,
  type ConnectionRouteKind,
  entryWithRoutes,
  insertRoute,
  usableRoutes,
  type ReportedEndpoint,
} from "./routes.ts";

const RETRY_BASE_DELAY_MS = 1_000;
const LEARNED_ROUTE_SAVE_RETRY_DELAY_MS = 1_000;
const RETRY_MAX_DELAY_MS = 300_000;
const SESSION_LOSS_RETRY_DELAY_MS = 250;
// Someone is approving this device on the host; check back soon rather than climbing the ladder.
const APPROVAL_PENDING_RETRY_DELAY_MS = 4_000;
// A request lives 10 minutes; past that nobody is approving, so a forgotten device backs off.
const APPROVAL_PENDING_FAST_RETRIES = 150;
// A cold server with a large database can take longer than 15 seconds to
// answer, and that is not a reason to drop a working connection.
const CONNECTION_ESTABLISHMENT_TIMEOUT = "15 seconds";
const establishmentTimeout = Duration.fromInputUnsafe(CONNECTION_ESTABLISHMENT_TIMEOUT);
const synchronizationTimeout = Duration.fromInputUnsafe("75 seconds");
const CONNECTION_PROBE_TIMEOUT = "15 seconds";
const QUICK_CONNECTION_PROBE_TIMEOUT = "3 seconds";
// After a long suspension pooled connections are often dead too, so we race a
// fresh replacement immediately while still giving a live slow socket time to reply.
const LONG_RESUME_PROBE_TIMEOUT = "1500 millis";
// Short mobile resume waits briefly for a live socket to answer or deliver a frame
// before racing a fresh replacement connection in parallel.
const SPECULATIVE_REPLACE_GRACE_SHORT = Duration.millis(120);
// Non-wake probes wait briefly before checking the host with a fresh HTTP request.
const SILENT_SOCKET_CHECK_AFTER = "500 millis";
const MOBILE_SILENT_SOCKET_CHECK_AFTER = "200 millis";
// On mobile, Attempt #1 uses a short timeout so a dead pooled HTTP/1.1 keep-alive socket is
// evicted quickly before an immediate retry opens a fresh TCP connection.
const FIRST_CHECK_HOST_TIMEOUT_MS = 500;
const SILENT_SOCKET_RECHECK_EVERY = "1 second";
const FRAME_CHECK_EVERY = "50 millis";
// A request no frame has followed for this long checks the socket, which the
// ping timeout would otherwise leave stalled for 15 seconds or more.
const UNANSWERED_REQUEST_CHECK_EVERY = "1 second";
// Off the LAN one lost packet can stall a live socket briefly, so a non-wake
// remote silent-socket check waits this long after the host answers afresh.
const REMOTE_SILENT_SOCKET_AFTER = Duration.millis(2500);
const MOBILE_REMOTE_SILENT_SOCKET_AFTER = Duration.millis(1200);
// A socket close right after AppState -> active wake is an OS-killed suspended socket,
// so reconnect immediately (0ms) instead of sleeping through SESSION_LOSS_RETRY_DELAY_MS.
const POST_WAKE_FAST_RECONNECT_WINDOW_NS = Duration.toNanosUnsafe("2 seconds");
const BACKOFF_RESET_AFTER_MS = 30_000;
const BETTER_ROUTE_CHECK_INTERVAL_MS = 60_000;
// Each check of a dead route can wait out the full probe timeout, so a route
// that keeps failing is checked half as often each time, until the network
// changes and it may answer again.
const SILENT_ROUTE_BACKOFF_MAX_MS = 1_800_000;
// A better route that answered the check but then failed to connect is not
// tried again for this long, so a flaky LAN cannot bounce the connection.
const BETTER_ROUTE_COOLDOWN_MS = 300_000;
const HTTP_ORIGIN_CHECK_COOLDOWN_MS = 5_000;
// Server config discovery runs sequential 5s timeouts (editors -> file manager), so wait past both.
const HTTP_ORIGIN_CONFIG_REFRESH_TIMEOUT = "15 seconds";

interface GlobalConnectionPerfProbe {
  readonly onEnvironmentConnected?: (environmentId: string, generation: number) => void;
}

function notifyEnvironmentConnected(environmentId: string, generation: number): void {
  (
    globalThis as { readonly __t3PerfProbe?: GlobalConnectionPerfProbe }
  ).__t3PerfProbe?.onEnvironmentConnected?.(environmentId, generation);
}

interface SupervisorIntent {
  readonly desired: boolean;
  readonly network: NetworkStatus;
}

type SupervisorSignal =
  | { readonly _tag: "ConnectRequested" }
  | { readonly _tag: "DisconnectRequested" }
  | { readonly _tag: "RetryRequested" }
  | { readonly _tag: "NetworkChanged"; readonly network: NetworkStatus }
  | { readonly _tag: "Wakeup"; readonly reason: ConnectionWakeups.ConnectionWakeup }
  | { readonly _tag: "BetterRouteAvailable"; readonly routeId: string };

// What a connected lease reacts to: a queued signal, or its own check finding
// a request that the socket never answered.
type ConnectedLeaseSignal = SupervisorSignal | { readonly _tag: "RequestUnanswered" };

interface PendingRetryTrace {
  readonly previousAttempt: Tracer.Span;
  readonly failureCount: number;
  readonly delayMs: number;
  readonly reason: ConnectionAttemptError["reason"];
}

type ConnectedLease = ConnectionDriver.EnvironmentConnectionLease & {
  readonly activeRoute: ConnectionRoute | undefined;
  readonly generation: number;
  readonly applyReportedEndpoints?: (
    reported: ReadonlyArray<ReportedEndpoint>,
  ) => Effect.Effect<void>;
};

function mergeRefusedRoutes(
  known: ReadonlyArray<string>,
  refused: ReadonlyArray<string>,
  keep: (routeId: string) => boolean,
): ReadonlyArray<string> {
  const next = [...new Set([...known, ...refused])].filter(keep);
  return next.length === known.length && next.every((id, index) => id === known[index])
    ? known
    : next;
}

interface TracedAttemptFailure {
  readonly error: ConnectionAttemptError;
  readonly attemptSpan: Option.Option<Tracer.Span>;
}

interface EstablishedLease {
  readonly attemptSpan: Option.Option<Tracer.Span>;
  readonly lease: ConnectionDriver.EnvironmentConnectionLease;
}

interface SpeculativeReplacement {
  readonly active: EstablishedLease;
  readonly scope: Scope.Closeable;
}

type MonitorLeaseResult =
  | { readonly _tag: "End"; readonly resetRetry: boolean }
  | { readonly _tag: "Adopted"; readonly replacement: SpeculativeReplacement };

type AttemptOutcome =
  | {
      readonly _tag: "Interrupted";
      readonly established: boolean;
      readonly stable: boolean;
      readonly resetRetry: boolean;
    }
  | {
      readonly _tag: "Replaced";
      readonly stable: boolean;
      readonly replacement: SpeculativeReplacement;
    }
  | {
      readonly _tag: "Failure";
      readonly established: boolean;
      readonly stable: boolean;
      readonly failure: TracedAttemptFailure;
    };

type EstablishmentEvent =
  | {
      readonly _tag: "Completed";
      readonly exit: Exit.Exit<EstablishedLease, TracedAttemptFailure>;
    }
  | { readonly _tag: "Interrupted"; readonly resetRetry: boolean }
  | { readonly _tag: "TimedOut" };

export interface EnvironmentSupervisorOptions {
  readonly initiallyDesired?: boolean;
  /** The status the caller already read, so a new supervisor does not read it again. */
  readonly initialNetwork?: NetworkStatus;
  /** The route that last reached a validated session, saved by `rememberRoute`. */
  readonly lastRouteId?: string | undefined;
  readonly rememberRoute?: (routeId: string) => Effect.Effect<void>;
  readonly learnRoutes?: (input: {
    readonly activeRoute: ConnectionRoute;
    readonly reported: ReadonlyArray<ReportedEndpoint>;
  }) => Effect.Effect<
    Option.Option<ConnectionCatalogEntry>,
    ConnectionAttemptError | ConnectionPersistenceError
  >;
}

function retryDelayMs(failureCount: number, random: number): number {
  const ceiling = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** (failureCount + 1));
  return Math.round(ceiling / 2 + (ceiling / 2) * random);
}

interface SilentRoute {
  readonly failures: number;
  readonly until: bigint;
}

function backOffSilentRoute(previous: SilentRoute | undefined, now: bigint): SilentRoute {
  const failures = (previous?.failures ?? 0) + 1;
  const delayMs = Math.min(
    SILENT_ROUTE_BACKOFF_MAX_MS,
    BETTER_ROUTE_CHECK_INTERVAL_MS * 2 ** failures,
  );
  return { failures, until: now + BigInt(delayMs) * 1_000_000n };
}

function annotateTarget(target: ConnectionTarget) {
  return Effect.annotateCurrentSpan({
    "environment.id": target.environmentId,
    "environment.label": target.label,
    "environment.target.kind": target._tag,
  });
}

function availableState(intent: SupervisorIntent, generation: number): SupervisorConnectionState {
  return {
    desired: false,
    network: intent.network,
    phase: "available",
    stage: null,
    attempt: 0,
    generation,
    lastFailure: null,
    retryAt: null,
    refusedRouteIds: NO_REFUSED_ROUTES,
  };
}

function offlineState(
  intent: SupervisorIntent,
  generation: number,
  attempt: number,
  lastFailure: ConnectionAttemptError | null,
): SupervisorConnectionState {
  return {
    desired: true,
    network: intent.network,
    phase: "offline",
    stage: null,
    attempt,
    generation,
    lastFailure,
    retryAt: null,
    refusedRouteIds: NO_REFUSED_ROUTES,
  };
}

function connectingState(
  intent: SupervisorIntent,
  generation: number,
  attempt: number,
  lastFailure: ConnectionAttemptError | null,
  stage: SupervisorConnectionState["stage"] = "preparing",
): SupervisorConnectionState {
  return {
    desired: true,
    network: intent.network,
    phase: "connecting",
    stage,
    attempt,
    generation,
    lastFailure,
    retryAt: null,
    refusedRouteIds: NO_REFUSED_ROUTES,
  };
}

function failureFromCause(
  target: ConnectionTarget,
  cause: Cause.Cause<TracedAttemptFailure>,
  established: boolean,
  stable: boolean,
) {
  return {
    _tag: "Failure",
    established,
    stable,
    failure: cause.reasons.find(Cause.isFailReason)?.error ?? unexpectedFailure(target),
  } satisfies AttemptOutcome;
}

function unexpectedFailure(target: ConnectionTarget): TracedAttemptFailure {
  return {
    error: new ConnectionTransientError({
      reason: "transport",
      ...translatableDetail(msg`${{ host: target.label }} connection failed unexpectedly.`),
    }),
    attemptSpan: Option.none(),
  };
}

export class EnvironmentSupervisor extends Context.Service<
  EnvironmentSupervisor,
  {
    readonly target: ConnectionTarget;
    readonly state: SubscriptionRef.SubscriptionRef<SupervisorConnectionState>;
    readonly session: SubscriptionRef.SubscriptionRef<Option.Option<RpcSession.RpcSession>>;
    /** Socket that is synchronizing initial config; lets shell sync pipeline on open. */
    readonly openingSession?: SubscriptionRef.SubscriptionRef<Option.Option<RpcSession.RpcSession>>;
    /**
     * Emits the current live session after a wakeup probe confirms it is still healthy, so
     * shell/thread subscriptions wait for verification instead of resubscribing onto a dead lease.
     */
    readonly leaseVerified?: Stream.Stream<RpcSession.RpcSession>;
    readonly prepared: SubscriptionRef.SubscriptionRef<Option.Option<PreparedConnection>>;
    readonly connect: Effect.Effect<void>;
    readonly disconnect: Effect.Effect<void>;
    readonly retryNow: Effect.Effect<void>;
    /** Verifies the live session's HTTP origin and switches to a ready alternate route if it stopped answering. */
    readonly checkHttpOrigin?: Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/connection/supervisor/EnvironmentSupervisor") {}

export const make = Effect.fn("EnvironmentSupervisor.make")(function* (
  entry: ConnectionCatalogEntry,
  options?: EnvironmentSupervisorOptions,
): Effect.fn.Return<
  EnvironmentSupervisor["Service"],
  never,
  | Connectivity.Connectivity
  | ConnectionDriver.ConnectionDriver
  | Scope.Scope
  | ConnectionWakeups.ConnectionWakeups
> {
  const target = entry.target;
  const usesRelay = connectionRoutes(entry).some(
    (route) => route.target._tag === "RelayConnectionTarget",
  );
  const setupTimeout = msg`${{ host: target.label }} did not respond during connection setup.`;
  const setupTimeoutDetail = usesRelay
    ? translatableDetail(setupTimeout, NETWORK_BLOCKING_HINT)
    : translatableDetail(setupTimeout);
  yield* annotateTarget(target);

  const connectivity = yield* Connectivity.Connectivity;
  const driver = yield* ConnectionDriver.ConnectionDriver;
  const wakeups = yield* ConnectionWakeups.ConnectionWakeups;
  const upgradeHeaders = yield* RpcSession.WebSocketUpgradeHeaders;
  const supervisorScope = yield* Scope.Scope;
  // The primary environment served this client or runs beside it on loopback,
  // so the device reporting offline (often wrongly) never parks it. The report
  // still probes its live session, like any other network change.
  const targetNetwork = (network: NetworkStatus): NetworkStatus =>
    network === "offline" && target._tag === "PrimaryConnectionTarget" ? "unknown" : network;
  const initialIntent: SupervisorIntent = {
    desired: options?.initiallyDesired ?? false,
    network: targetNetwork(options?.initialNetwork ?? (yield* connectivity.status)),
  };
  const intent = yield* Ref.make(initialIntent);
  const signals = yield* Queue.unbounded<SupervisorSignal>();
  const resetRetryState = yield* Ref.make(false);
  const probeUnanswered = yield* Ref.make(false);
  const lastWakeAtNanos = yield* Ref.make<bigint | undefined>(undefined);
  const leaseVerifiedPubSub = yield* PubSub.sliding<RpcSession.RpcSession>(16);
  const state = yield* SubscriptionRef.make<SupervisorConnectionState>(
    !initialIntent.desired
      ? availableState(initialIntent, 0)
      : initialIntent.network === "offline"
        ? offlineState(initialIntent, 0, 0, null)
        : connectingState(initialIntent, 0, 1, null),
  );
  const session = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(Option.none());
  const openingSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
    Option.none(),
  );
  const prepared = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none());
  const activeLease = yield* Ref.make<Option.Option<ConnectedLease>>(Option.none());
  const lastHttpOriginCheck = yield* Ref.make<
    { readonly session: RpcSession.RpcSession; readonly at: bigint } | undefined
  >(undefined);
  // Learned routes arrive while a session is live, so the route list is read
  // fresh by each attempt and check instead of being fixed at creation.
  const currentEntry = yield* Ref.make(entry);
  const currentRoutes = Ref.get(currentEntry).pipe(Effect.map(connectionRoutes));
  const preferredRouteId = yield* Ref.make(Option.none<string>());
  const lastRouteId = yield* Ref.make(options?.lastRouteId);
  const routeCooldowns = yield* Ref.make<ReadonlyMap<string, bigint>>(new Map());
  // Outlives sessions so a reconnect shows a refusal seen earlier; a route leaves once it connects.
  const refusedRoutes = yield* Ref.make(NO_REFUSED_ROUTES);
  // The generation keeps a check that started before a reset from recording
  // its stale failures after it.
  const silentRoutes = yield* Ref.make({
    generation: 0,
    routes: new Map<string, SilentRoute>() as ReadonlyMap<string, SilentRoute>,
  });
  const forgetSilentRoutes = Ref.update(silentRoutes, ({ generation }) => ({
    generation: generation + 1,
    routes: new Map(),
  }));

  const attemptEntry = Effect.gen(function* () {
    const latest = yield* Ref.get(currentEntry);
    const routes = connectionRoutes(latest);
    const preferred = yield* Ref.getAndSet(preferredRouteId, Option.none());
    if (Option.isNone(preferred)) return latest;
    const route = routes.find(
      (candidate) => connectionRouteId(candidate.target) === preferred.value,
    );
    return route === undefined
      ? latest
      : entryWithRoutes(latest, [route, ...routes.filter((candidate) => candidate !== route)]);
  });

  const makeRouteLearner = Effect.fnUntraced(function* (
    learn: NonNullable<EnvironmentSupervisorOptions["learnRoutes"]>,
    lease: ConnectedLease,
    activeRoute: ConnectionRoute,
  ) {
    const scope = yield* Scope.Scope;
    const lock = yield* Semaphore.make(1);
    let handled: string | undefined;
    let pendingRetry:
      | {
          cancel: Deferred.Deferred<void>;
          fiber: Fiber.Fiber<void>;
          requestUpgrade: boolean;
          requestHttpOriginCheck: boolean;
        }
      | undefined;
    const save = Effect.fnUntraced(function* (
      reported: ReadonlyArray<ReportedEndpoint>,
      fingerprint: string,
      requestUpgrade: boolean,
    ) {
      const updated = yield* learn({ activeRoute, reported }).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      handled = updated === undefined ? undefined : fingerprint;
      if (updated === undefined) return false;
      if (Option.isSome(updated)) {
        if (!(yield* isLiveLease(lease))) return true;
        yield* Ref.set(currentEntry, updated.value);
        if (requestUpgrade) {
          yield* requestBetterRouteCheck(lease);
        }
      }
      return true;
    });
    const applyReport = Effect.fnUntraced(function* (
      reported: ReadonlyArray<ReportedEndpoint>,
      options: {
        readonly requestUpgrade: boolean;
        readonly requestHttpOriginCheck: boolean;
      },
    ) {
      let retryRequestUpgrade = options.requestUpgrade;
      let pendingHttpOriginCheck = false;
      if (pendingRetry !== undefined) {
        retryRequestUpgrade = retryRequestUpgrade || pendingRetry.requestUpgrade;
        pendingHttpOriginCheck = pendingRetry.requestHttpOriginCheck;
        // Cancel the delay, or wait for an in-flight save without adopting its interruption.
        yield* Deferred.succeed(pendingRetry.cancel, undefined);
        yield* Fiber.await(pendingRetry.fiber);
        pendingRetry = undefined;
      }
      if (!(yield* isLiveLease(lease))) return;
      const fingerprint = reported
        .map((endpoint) => `${endpoint.kind ?? ""}\0${endpoint.httpBaseUrl}`)
        .join("\n");
      if (fingerprint === handled) {
        if (pendingHttpOriginCheck && !options.requestHttpOriginCheck) {
          yield* retryHttpOriginCheck(lease);
        }
        return;
      }
      if (yield* save(reported, fingerprint, retryRequestUpgrade)) {
        if (pendingHttpOriginCheck && !options.requestHttpOriginCheck) {
          yield* retryHttpOriginCheck(lease);
        }
        return;
      }
      const retryRequestHttpOriginCheck = options.requestHttpOriginCheck || pendingHttpOriginCheck;
      const cancel = yield* Deferred.make<void>();
      const fiber = yield* Effect.gen(function* () {
        let delay = LEARNED_ROUTE_SAVE_RETRY_DELAY_MS;
        while (true) {
          const canceled = yield* Deferred.await(cancel).pipe(Effect.timeoutOption(delay));
          if (Option.isSome(canceled)) return;
          if (yield* save(reported, fingerprint, retryRequestUpgrade)) {
            if (retryRequestHttpOriginCheck) {
              yield* retryHttpOriginCheck(lease);
            }
            return;
          }
          delay = Math.min(delay * 2, RETRY_MAX_DELAY_MS);
        }
      }).pipe(Effect.forkIn(scope));
      pendingRetry = {
        cancel,
        fiber,
        requestUpgrade: retryRequestUpgrade,
        requestHttpOriginCheck: retryRequestHttpOriginCheck,
      };
    }, lock.withPermits(1));

    const subscribe = lease.session.subscribeServerConfig().pipe(
      Stream.filter((event) => event.type === "snapshot"),
      Stream.map((event) => event.config.directEndpoints),
      Stream.filter((reported) => reported !== undefined),
      Stream.runForEach((reported) =>
        applyReport(reported, { requestUpgrade: true, requestHttpOriginCheck: false }),
      ),
      Effect.ignoreCause({ log: true }),
    );
    const applyNow = (reported: ReadonlyArray<ReportedEndpoint>) =>
      applyReport(reported, { requestUpgrade: false, requestHttpOriginCheck: true });
    return { subscribe, applyNow };
  });

  const routeIndex = (lease: ConnectedLease) =>
    currentRoutes.pipe(
      Effect.map((routes) => {
        const activeId = connectionRouteId(lease.prepared.target);
        const index = routes.findIndex((route) => connectionRouteId(route.target) === activeId);
        return index === -1 && lease.activeRoute !== undefined
          ? insertRoute(routes, lease.activeRoute).findIndex(
              (route) => connectionRouteId(route.target) === activeId,
            )
          : index;
      }),
    );

  const isLiveLease = (lease: ConnectedLease) =>
    SubscriptionRef.get(session).pipe(
      Effect.map((live) => Option.isSome(live) && live.value === lease.session),
    );

  const recordRefusedRoutes = Effect.fnUntraced(function* (
    lease: ConnectedLease,
    candidates: ReadonlyArray<ConnectionRoute>,
    results: ReadonlyArray<ConnectionDriver.RoutePreflight>,
  ) {
    const refused = candidates
      .filter((_route, position) => results[position] === "refused")
      .map((route) => connectionRouteId(route.target));
    if (refused.length === 0) return;
    const known = yield* Ref.updateAndGet(refusedRoutes, (current) =>
      mergeRefusedRoutes(current, refused, () => true),
    );
    yield* SubscriptionRef.updateSome(state, (current) =>
      current.phase === "connected" &&
      current.generation === lease.generation &&
      current.refusedRouteIds !== known
        ? Option.some({ ...current, refusedRouteIds: known })
        : Option.none(),
    );
  });

  const checkBetterRoutes = Effect.fnUntraced(function* (lease: ConnectedLease) {
    const latest = yield* Ref.get(currentEntry);
    const current = yield* routeIndex(lease);
    if (current <= 0) return;
    const now = yield* Clock.monotonicTimeNanos;
    const cooldowns = yield* Ref.get(routeCooldowns);
    const silent = yield* Ref.get(silentRoutes);
    const better = connectionRoutes(latest)
      .slice(0, current)
      .filter((route) => {
        const id = connectionRouteId(route.target);
        return (cooldowns.get(id) ?? 0n) <= now && (silent.routes.get(id)?.until ?? 0n) <= now;
      });
    const results = yield* Effect.forEach(
      better,
      (route: ConnectionRoute) => driver.preflight(latest, route),
      { concurrency: "unbounded" },
    );
    yield* Ref.update(silentRoutes, (previous) => {
      if (previous.generation !== silent.generation) return previous;
      const routes = new Map(previous.routes);
      for (const [position, route] of better.entries()) {
        const id = connectionRouteId(route.target);
        if (results[position] !== "silent") routes.delete(id);
        else routes.set(id, backOffSilentRoute(previous.routes.get(id), now));
      }
      return { generation: previous.generation, routes };
    });
    if (!(yield* isLiveLease(lease))) return;
    yield* recordRefusedRoutes(lease, better, results);
    const index = results.indexOf("ready");
    if (index === -1) return;
    yield* signal({
      _tag: "BetterRouteAvailable",
      routeId: connectionRouteId(better[index]!.target),
    });
  });

  const checkHttpOriginForLease = Effect.fnUntraced(function* (lease: ConnectedLease) {
    if (lease.prepared.target._tag === "PrimaryConnectionTarget") return;
    if (!(yield* isLiveLease(lease))) return;
    const now = yield* Clock.monotonicTimeNanos;
    const last = yield* Ref.get(lastHttpOriginCheck);
    if (
      last !== undefined &&
      last.session === lease.session &&
      now - last.at < BigInt(HTTP_ORIGIN_CHECK_COOLDOWN_MS) * 1_000_000n
    ) {
      return;
    }
    yield* Ref.set(lastHttpOriginCheck, { session: lease.session, at: now });
    if ((yield* driver.checkHost(lease.prepared)) !== "silent") return;
    if (!(yield* isLiveLease(lease))) return;

    // A renamed host can keep an open socket alive after its old DNS name stops resolving.
    if (
      lease.applyReportedEndpoints !== undefined &&
      typeof lease.session.client[WS_METHODS.serverGetConfig] === "function"
    ) {
      const refreshed = yield* lease.session.client[WS_METHODS.serverGetConfig]({}).pipe(
        Effect.map((config) => config.directEndpoints),
        Effect.timeoutOption(HTTP_ORIGIN_CONFIG_REFRESH_TIMEOUT),
        Effect.catchCause(() => Effect.succeedNone),
      );
      if (!(yield* isLiveLease(lease))) return;
      if (Option.isSome(refreshed) && refreshed.value !== undefined && refreshed.value.length > 0) {
        yield* lease.applyReportedEndpoints(refreshed.value);
      }
    }

    const latest = yield* Ref.get(currentEntry);
    const activeId = connectionRouteId(lease.prepared.target);
    const checkNow = yield* Clock.monotonicTimeNanos;
    const cooldowns = yield* Ref.get(routeCooldowns);
    const alternates = usableRoutes(latest).filter((route) => {
      const id = connectionRouteId(route.target);
      return id !== activeId && (cooldowns.get(id) ?? 0n) <= checkNow;
    });
    if (alternates.length === 0) return;
    const results = yield* Effect.forEach(
      alternates,
      (route: ConnectionRoute) => driver.preflight(latest, route),
      { concurrency: "unbounded" },
    );
    if (!(yield* isLiveLease(lease))) return;
    yield* recordRefusedRoutes(lease, alternates, results);
    const pickReadyRouteId = () =>
      Ref.get(currentEntry).pipe(
        Effect.map((entry) => {
          const usableIds = new Set(
            usableRoutes(entry).map((route) => connectionRouteId(route.target)),
          );
          const candidate = alternates.find(
            (route, position) =>
              results[position] === "ready" && usableIds.has(connectionRouteId(route.target)),
          );
          return candidate === undefined ? undefined : connectionRouteId(candidate.target);
        }),
      );
    if ((yield* pickReadyRouteId()) === undefined) return;
    // Recheck after discovery/preflight so a transient DNS blip never closes a recovered origin.
    if ((yield* driver.checkHost(lease.prepared)) !== "silent") return;
    if (!(yield* isLiveLease(lease))) return;
    const readyRouteId = yield* pickReadyRouteId();
    if (readyRouteId === undefined) return;
    yield* signal({
      _tag: "BetterRouteAvailable",
      routeId: readyRouteId,
    });
  });

  const betterRouteChecks = yield* Queue.dropping<ConnectedLease>(1);
  const httpOriginChecks = yield* Queue.sliding<ConnectedLease>(1);
  const requestBetterRouteCheck = (lease: ConnectedLease) =>
    routeIndex(lease).pipe(
      Effect.flatMap((index) =>
        index > 0 ? Queue.offer(betterRouteChecks, lease).pipe(Effect.asVoid) : Effect.void,
      ),
    );
  const retryHttpOriginCheck = (lease: ConnectedLease) =>
    isLiveLease(lease).pipe(
      Effect.flatMap((live) =>
        live
          ? Ref.update(lastHttpOriginCheck, (last) =>
              last?.session === lease.session ? undefined : last,
            ).pipe(Effect.andThen(Queue.offer(httpOriginChecks, lease)), Effect.asVoid)
          : Effect.void,
      ),
    );

  const clearLease = Effect.all(
    [
      Ref.set(activeLease, Option.none()),
      SubscriptionRef.set(session, Option.none()),
      SubscriptionRef.set(openingSession, Option.none()),
      SubscriptionRef.set(prepared, Option.none()),
    ],
    { discard: true },
  );

  const setState = Effect.fn("EnvironmentSupervisor.setState")(function* (
    next: SupervisorConnectionState,
  ) {
    yield* SubscriptionRef.set(state, next);
  });

  const signal = Effect.fn("EnvironmentSupervisor.signal")(function* (next: SupervisorSignal) {
    yield* Queue.offer(signals, next);
  });

  const logManagedRelayAccountChange = Effect.logInfo(
    "Managed relay account changed; restarting the environment connection.",
  ).pipe(
    Effect.annotateLogs({
      "environment.id": target.environmentId,
      "environment.label": target.label,
    }),
  );

  const logUnexpectedFailure = (
    failed: "attempt" | "release" | "loop",
    cause: Cause.Cause<TracedAttemptFailure>,
  ) => {
    const died = cause.reasons.find(Cause.isDieReason);
    if (!died && cause.reasons.some(Cause.isFailReason)) return Effect.void;
    return Effect.logError(
      `Connection ${failed} failed with an unexpected ${died ? "defect" : "interruption"}.`,
    ).pipe(
      Effect.annotateLogs({
        "environment.id": target.environmentId,
        "environment.label": target.label,
        "cause.reason_count": cause.reasons.length,
        ...(died ? safeErrorLogAttributes(died.defect) : {}),
      }),
    );
  };

  // Tracks every active or speculative lease scope so handover, disconnects, and
  // supervisor shutdown never leak a socket or background fiber.
  const ownedScopes = new Set<Scope.Closeable>();
  const acquireLeaseScope = Effect.uninterruptible(
    Scope.make().pipe(
      Effect.tap((scope) =>
        Effect.sync(() => {
          ownedScopes.add(scope);
        }),
      ),
    ),
  );
  const releaseLeaseScope = (scope: Scope.Closeable, exit: Exit.Exit<unknown, unknown>) =>
    Effect.uninterruptible(
      Scope.close(scope, exit).pipe(
        Effect.catchCause((cause) => logUnexpectedFailure("release", cause)),
        Effect.ensuring(
          Effect.sync(() => {
            ownedScopes.delete(scope);
          }),
        ),
      ),
    );
  const forkReleaseLeaseScope = (scope: Scope.Closeable, exit: Exit.Exit<unknown, unknown>) =>
    releaseLeaseScope(scope, exit).pipe(
      Effect.forkIn(supervisorScope, { startImmediately: true }),
      Effect.asVoid,
    );
  const closeOwnedScopes = Effect.suspend(() => {
    const scopes = Array.from(ownedScopes);
    ownedScopes.clear();
    return Effect.forEach(scopes, (scope) => releaseLeaseScope(scope, Exit.void), {
      discard: true,
    });
  });

  const reportProgress = Effect.fn("EnvironmentSupervisor.reportProgress")(function* (
    attempt: number,
    nextGeneration: number,
    lastFailure: ConnectionAttemptError | null,
    progress: ConnectionDriver.ConnectionDriverProgress,
  ) {
    if ("prepared" in progress) {
      yield* SubscriptionRef.set(prepared, Option.some(progress.prepared));
      yield* SubscriptionRef.set(
        openingSession,
        progress.stage === "synchronizing"
          ? Option.fromUndefinedOr(progress.session)
          : Option.none(),
      );
    } else {
      yield* SubscriptionRef.set(openingSession, Option.none());
    }
    yield* setState(
      connectingState(yield* Ref.get(intent), nextGeneration, attempt, lastFailure, progress.stage),
    );
  });

  const establishConnection = Effect.fnUntraced(function* (
    attempt: number,
    nextGeneration: number,
    lastFailure: ConnectionAttemptError | null,
    synchronizedRoutes: Ref.Ref<number>,
  ) {
    // A switch to a better route that answered must not also dial the route it leaves.
    const switching = Option.isSome(yield* Ref.get(preferredRouteId));
    return yield* driver.connect(
      yield* attemptEntry,
      (progress) =>
        (progress.stage === "synchronizing"
          ? Ref.update(synchronizedRoutes, (count) => count + 1)
          : Effect.void
        ).pipe(Effect.andThen(reportProgress(attempt, nextGeneration, lastFailure, progress))),
      { lastRouteId: switching ? undefined : yield* Ref.get(lastRouteId) },
    );
  });

  // Low-cardinality dimensions for time-to-connected dashboards; the error
  // detail stays in the span status, never in an attribute.
  const annotateAttemptOutcome = Effect.fnUntraced(function* (
    exit: Exit.Exit<ConnectionDriver.EnvironmentConnectionLease, ConnectionAttemptError>,
  ) {
    if (Exit.isSuccess(exit)) {
      const leaseTarget = exit.value.prepared.target;
      const route = (yield* currentRoutes).find(
        (candidate) => connectionRouteId(candidate.target) === connectionRouteId(leaseTarget),
      );
      return yield* Effect.annotateCurrentSpan({
        "connection.outcome": "connected",
        "connection.route": connectionRouteKind(
          route ?? { target: leaseTarget, profile: Option.none() },
        ),
      });
    }
    if (Cause.hasInterruptsOnly(exit.cause)) {
      return yield* Effect.annotateCurrentSpan("connection.outcome", "interrupted");
    }
    const failure = exit.cause.reasons.find(Cause.isFailReason)?.error;
    yield* Effect.annotateCurrentSpan({
      "connection.outcome": "failed",
      "connection.failure.tag": failure?._tag ?? "defect",
      "connection.failure.reason": failure?.reason ?? "defect",
    });
  });

  const traceRelayEstablishment = (
    effect: Effect.Effect<
      ConnectionDriver.EnvironmentConnectionLease,
      ConnectionAttemptError,
      Scope.Scope
    >,
    attempt: number,
    nextGeneration: number,
    pendingRetry: Option.Option<PendingRetryTrace>,
  ) => {
    // The span must end with the ConnectionAttemptError itself: the exporter
    // can only describe an Error-like failure, and a TracedAttemptFailure
    // wrapper reached it as "[object Object]". The wrapper is added outside.
    let attemptSpan = Option.none<Tracer.Span>();
    const traced = Effect.gen(function* () {
      attemptSpan = Option.some(yield* Effect.currentSpan.pipe(Effect.orDie));
      yield* Effect.annotateCurrentSpan({
        "environment.id": target.environmentId,
        "environment.target.kind": target._tag,
        "connection.attempt": attempt,
        "connection.generation": nextGeneration,
        "connection.retry.failure_count": Option.match(pendingRetry, {
          onNone: () => 0,
          onSome: (retry) => retry.failureCount,
        }),
      });
      return yield* effect.pipe(Effect.onExit(annotateAttemptOutcome));
    }).pipe(Effect.withSpan("relay.connection.attempt", { root: true }));

    return Option.match(pendingRetry, {
      onNone: () => traced,
      onSome: (retry) =>
        traced.pipe(
          Effect.linkSpans(retry.previousAttempt, {
            "connection.retry.delay_ms": retry.delayMs,
            "connection.retry.reason": retry.reason,
          }),
        ),
    }).pipe(
      Effect.map((lease) => ({ attemptSpan, lease })),
      Effect.mapError((error): TracedAttemptFailure => ({ error, attemptSpan })),
      withRelayClientTracing,
    );
  };

  const establishTracedConnection = Effect.fnUntraced(function* (
    attempt: number,
    nextGeneration: number,
    lastFailure: ConnectionAttemptError | null,
    pendingRetry: Option.Option<PendingRetryTrace>,
    synchronizedRoutes: Ref.Ref<number>,
  ) {
    if (usesRelay) {
      return yield* traceRelayEstablishment(
        establishConnection(attempt, nextGeneration, lastFailure, synchronizedRoutes),
        attempt,
        nextGeneration,
        pendingRetry,
      );
    }
    return yield* establishConnection(
      attempt,
      nextGeneration,
      lastFailure,
      synchronizedRoutes,
    ).pipe(
      Effect.map((lease) => ({
        attemptSpan: Option.none<Tracer.Span>(),
        lease,
      })),
      Effect.mapError((error): TracedAttemptFailure => ({
        error,
        attemptSpan: Option.none(),
      })),
    );
  });

  const establishSpeculativeConnection = Effect.fnUntraced(function* (nextGeneration: number) {
    const dial = Effect.gen(function* () {
      const entryForDial = yield* Ref.get(currentEntry);
      // Omit lastRouteId on warm-resume replacement so checkRoute evicts blackholed keep-alives
      // across routes instead of early-dialing onto a dead pooled socket.
      return yield* driver.connect(entryForDial, () => Effect.void, { speculative: true });
    });
    if (usesRelay) {
      return yield* traceRelayEstablishment(dial, 1, nextGeneration, Option.none());
    }
    return yield* dial.pipe(
      Effect.map((lease): EstablishedLease => ({
        attemptSpan: Option.none(),
        lease,
      })),
      Effect.mapError((error): TracedAttemptFailure => ({
        error,
        attemptSpan: Option.none(),
      })),
    );
  });

  const isSessionClosed = (candidate: RpcSession.RpcSession) =>
    Effect.raceFirst(
      candidate.closed.pipe(Effect.match({ onFailure: () => true, onSuccess: () => true })),
      Effect.succeed(false),
    );

  const waitForEstablishmentInterrupt = Effect.fnUntraced(function* (ignoreOffline: boolean) {
    // A primary attempt keeps running through an offline report, so the
    // network returning restarts it in case it stalled meanwhile.
    let deviceOffline = (yield* connectivity.status) === "offline";
    for (;;) {
      const next = yield* Queue.take(signals);
      switch (next._tag) {
        case "DisconnectRequested":
          return false;
        case "RetryRequested":
          // Once the loop has taken this retry's flag, the running attempt is
          // the one the retry asked for.
          if (yield* Ref.get(resetRetryState)) {
            return false;
          }
          break;
        case "NetworkChanged":
          if (target._tag !== "PrimaryConnectionTarget") {
            if (next.network === "offline" && !ignoreOffline) {
              return false;
            }
          } else if (next.network === "offline") {
            deviceOffline = true;
          } else if (deviceOffline) {
            return true;
          }
          break;
        case "ConnectRequested":
        case "BetterRouteAvailable":
          break;
        case "Wakeup":
          // An attempt that ran into a long suspension is likely stuck.
          if (next.reason === "application-active-long") {
            return true;
          }
          if (next.reason === "credentials-changed" && usesRelay) {
            yield* logManagedRelayAccountChange;
            return false;
          }
          break;
      }
    }
  });

  const isRelayLease = (lease: ConnectionDriver.EnvironmentConnectionLease) =>
    lease.prepared.target._tag === "RelayConnectionTarget";

  const connectedLeaseEnd = Effect.fnUntraced(function* (
    next: ConnectedLeaseSignal,
    lease: ConnectionDriver.EnvironmentConnectionLease,
  ) {
    if (next._tag === "DisconnectRequested") {
      return "end" as const;
    }
    if (next._tag === "BetterRouteAvailable") {
      const stillUsable = usableRoutes(yield* Ref.get(currentEntry)).some(
        (route) => connectionRouteId(route.target) === next.routeId,
      );
      if (!stillUsable) return undefined;
      yield* Ref.set(preferredRouteId, Option.some(next.routeId));
      return "reset" as const;
    }
    // Only a session over T3 Connect holds the old account's credential.
    if (next._tag === "Wakeup" && next.reason === "credentials-changed" && isRelayLease(lease)) {
      yield* logManagedRelayAccountChange;
      return "end" as const;
    }
    return undefined;
  });

  const leaseRouteKind = (lease: ConnectionDriver.EnvironmentConnectionLease) =>
    currentRoutes.pipe(
      Effect.map((routes) => {
        const route = routes.find(
          (candidate) =>
            connectionRouteId(candidate.target) === connectionRouteId(lease.prepared.target),
        );
        return route === undefined ? undefined : connectionRouteKind(route);
      }),
    );

  const isLongResume = (signal: ConnectedLeaseSignal) =>
    signal._tag === "Wakeup" && signal.reason === "application-active-long";

  const isShortResumeProbe = (signal: ConnectedLeaseSignal) =>
    signal._tag === "Wakeup" && signal.reason === "application-active-probe";

  const isApplicationActiveSignal = (signal: ConnectedLeaseSignal) =>
    signal._tag === "Wakeup" && ConnectionWakeups.isApplicationActiveWakeup(signal.reason);

  const answersQuickly = (routeKind: ConnectionRouteKind | undefined) =>
    routeKind === "loopback" || routeKind === "lan";

  const probeTimeoutFor = (
    next: ConnectedLeaseSignal,
    routeKind: ConnectionRouteKind | undefined,
  ): Duration.Input | undefined => {
    switch (next._tag) {
      case "RetryRequested":
        return QUICK_CONNECTION_PROBE_TIMEOUT;
      case "NetworkChanged":
        return next.network === "offline" ? QUICK_CONNECTION_PROBE_TIMEOUT : undefined;
      case "Wakeup":
        if (next.reason === "application-active") {
          return CONNECTION_PROBE_TIMEOUT;
        }
        if (next.reason === "application-active-long") {
          return LONG_RESUME_PROBE_TIMEOUT;
        }
        if (next.reason !== "application-active-probe" && next.reason !== "network-changed") {
          return undefined;
        }
        // Only loopback and LAN answer within 3 seconds reliably. A tailnet
        // over DERP, a VPN, or the relay can spike past it on a live socket;
        // a dead one is caught by the speculative race or silent-socket check.
        return answersQuickly(routeKind)
          ? QUICK_CONNECTION_PROBE_TIMEOUT
          : CONNECTION_PROBE_TIMEOUT;
      case "RequestUnanswered":
        return CONNECTION_PROBE_TIMEOUT;
      case "ConnectRequested":
      case "DisconnectRequested":
      case "BetterRouteAvailable":
        return undefined;
    }
  };

  const isForegroundProbe = (next: ConnectedLeaseSignal) =>
    next._tag === "Wakeup" && next.reason === "application-active";

  // Ends "silent" when the host answers a fresh request while the socket
  // delivers nothing, as when a socket stalls without a close event, and
  // "alive" once the socket delivers a frame. A slow or unreachable host never ends it.
  const awaitSilentSocket = Effect.fn("EnvironmentSupervisor.awaitSilentSocket")(function* (
    lease: ConnectedLease,
    routeKind: ConnectionRouteKind | undefined,
  ) {
    const startedAt = yield* Clock.monotonicTimeNanos;
    yield* Effect.sleep(
      upgradeHeaders ? MOBILE_SILENT_SOCKET_CHECK_AFTER : SILENT_SOCKET_CHECK_AFTER,
    );
    const configLoaded = yield* lease.session.initialConfig.pipe(
      Effect.as(true),
      Effect.catchCause(() => Effect.succeed(false)),
    );
    if (!configLoaded) return yield* Effect.never;
    // Frames that queued while the app was suspended have drained by now, so
    // a later frame shows the path still works.
    const framesBefore = yield* lease.session.inboundFrames;
    const socketSilent = lease.session.inboundFrames.pipe(
      Effect.map((frames) => frames === framesBefore),
    );
    // The session only counts frames, so a host check slower than the probe
    // deadline would otherwise hide a frame until after the socket is replaced.
    const frameArrives = Effect.sleep(FRAME_CHECK_EVERY).pipe(
      Effect.andThen(socketSilent),
      Effect.repeat({ while: (silent) => silent }),
      Effect.as("alive" as const),
    );
    const minSilence = answersQuickly(routeKind)
      ? undefined
      : upgradeHeaders
        ? MOBILE_REMOTE_SILENT_SOCKET_AFTER
        : REMOTE_SILENT_SOCKET_AFTER;
    const hostAnswersWhileSilent = Effect.gen(function* () {
      let checkAttempt = 0;
      for (;;) {
        checkAttempt += 1;
        // On mobile, Attempt #1 uses a short timeout to evict a dead pooled HTTP/1.1 keep-alive
        // socket, then retries once immediately on a fresh TCP socket before sleeping.
        const fastEvictAttempt = upgradeHeaders && checkAttempt === 1;
        const check = yield* driver.checkHost(
          lease.prepared,
          fastEvictAttempt ? { timeoutMs: FIRST_CHECK_HOST_TIMEOUT_MS } : undefined,
        );
        if (check === "answered") break;
        if (!fastEvictAttempt) {
          yield* Effect.sleep(SILENT_SOCKET_RECHECK_EVERY);
        }
      }
      if (minSilence !== undefined) {
        const silentFor = (yield* Clock.monotonicTimeNanos) - startedAt;
        const remaining = Duration.toNanosUnsafe(minSilence) - silentFor;
        if (remaining > 0n) yield* Effect.sleep(Duration.nanos(remaining));
      }
      return (yield* socketSilent) ? ("silent" as const) : ("alive" as const);
    });
    return yield* Effect.race(hostAnswersWhileSilent, frameArrives);
  });

  // Returning to the app, an explicit retry, and the network reporting offline
  // all probe the live session instead of replacing it, so a healthy socket is
  // not torn down (the offline report is often wrong, for example for a
  // loopback server).
  const monitorConnectedLease = Effect.fnUntraced(function* (
    lease: ConnectedLease,
    onAdopt: (replacement: SpeculativeReplacement) => void,
  ): Effect.fn.Return<MonitorLeaseResult, ConnectionAttemptError, Scope.Scope> {
    // A probe answers an explicit retry here, so the retry must not also reset
    // the backoff of a later, unrelated failure.
    const takeSignal = Queue.take(signals).pipe(
      Effect.tap((next) =>
        next._tag === "RetryRequested" ? Ref.set(resetRetryState, false) : Effect.void,
      ),
    );
    // Ticks always run: the check skips the preferred route itself, and the
    // route list can grow while connected (learned routes).
    yield* Stream.tick(Duration.millis(BETTER_ROUTE_CHECK_INTERVAL_MS)).pipe(
      Stream.drop(1),
      Stream.runForEach(() => requestBetterRouteCheck(lease)),
      Effect.forkScoped,
    );
    const routeKind = yield* leaseRouteKind(lease);
    // Ends once a request sent before one check still has no frame after the
    // next, so an idle socket is never checked.
    const requestUnanswered = Effect.gen(function* () {
      let awaitingAtFrames: number | undefined;
      for (;;) {
        yield* Effect.sleep(UNANSWERED_REQUEST_CHECK_EVERY);
        const frames = yield* lease.session.inboundFrames;
        if (awaitingAtFrames === frames) {
          return { _tag: "RequestUnanswered" } as const;
        }
        awaitingAtFrames = (yield* lease.session.awaitingReply) ? frames : undefined;
      }
    });
    const waitForInboundFrame = (framesBefore: number) =>
      Effect.sleep(FRAME_CHECK_EVERY).pipe(
        Effect.andThen(lease.session.inboundFrames),
        Effect.repeat({ while: (frames) => frames === framesBefore }),
        Effect.asVoid,
      );
    for (;;) {
      const next = yield* Effect.raceAllFirst([
        takeSignal,
        requestUnanswered,
        Effect.exit(lease.session.closed).pipe(
          Effect.map((exit) => ({ _tag: "SessionClosed" as const, exit })),
        ),
      ]);
      if (next._tag === "SessionClosed") {
        return yield* next.exit;
      }
      const end = yield* connectedLeaseEnd(next, lease);
      if (end !== undefined) {
        return { _tag: "End", resetRetry: end === "reset" } as const;
      }
      if (
        (next._tag === "NetworkChanged" && next.network !== "offline") ||
        (next._tag === "Wakeup" && ConnectionWakeups.resetsRetryBackoff(next.reason))
      ) {
        yield* requestBetterRouteCheck(lease);
      }
      const probeTimeout = probeTimeoutFor(next, routeKind);
      if (probeTimeout === undefined) {
        continue;
      }
      const probeOutcome = yield* Effect.gen(function* () {
        yield* Ref.set(probeUnanswered, true);
        let framesAtStart = yield* lease.session.inboundFrames;
        let probe: Fiber.Fiber<void, ConnectionAttemptError> | undefined = yield* Effect.forkScoped(
          lease.session.probe,
        );
        // A busy server can miss one foreground probe while the socket is still
        // healthy, so the first miss asks again and only the follow-up's miss
        // replaces the session.
        let toleratesMiss = isForegroundProbe(next);
        let notifyVerifiedOnProbeSuccess = isApplicationActiveSignal(next);
        let silentSocket: Fiber.Fiber<"silent" | "alive"> | undefined;
        // A signal during a running check, such as a network change that kills
        // the socket, needs a fresh check only if the running one sees a frame.
        let recheck = false;
        let longResume = isLongResume(next);
        let shortProbe = isShortResumeProbe(next);
        let frameSeenSinceWake = false;
        let speculativeStarted = false;
        let speculativeGraceTimer: Fiber.Fiber<void> | undefined;
        let frameWatcher: Fiber.Fiber<void> | undefined;
        let speculative:
          | {
              readonly scope: Scope.Closeable;
              readonly fiber: Fiber.Fiber<EstablishedLease, TracedAttemptFailure>;
            }
          | undefined;
        let adopted = false;
        let awaitingSpeculativeOnly = false;

        const cancelSpeculative = Effect.uninterruptible(
          Effect.suspend(() => {
            const current = speculative;
            speculative = undefined;
            if (current === undefined) return Effect.void;
            return Fiber.interrupt(current.fiber).pipe(
              Effect.andThen(releaseLeaseScope(current.scope, Exit.void)),
            );
          }),
        );

        const cancelGraceAndFrameWatcher = Effect.suspend(() =>
          Effect.all(
            [
              speculativeGraceTimer ? Fiber.interrupt(speculativeGraceTimer) : Effect.void,
              frameWatcher ? Fiber.interrupt(frameWatcher) : Effect.void,
            ],
            { discard: true },
          ).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                speculativeGraceTimer = undefined;
                frameWatcher = undefined;
              }),
            ),
          ),
        );

        const startSilentSocketCheck = Effect.gen(function* () {
          silentSocket = yield* Effect.forkChild(awaitSilentSocket(lease, routeKind));
          recheck = false;
        });

        const ensureFrameWatcher = Effect.gen(function* () {
          if (frameWatcher !== undefined || frameSeenSinceWake) return;
          frameWatcher = yield* Effect.forkChild(waitForInboundFrame(framesAtStart));
        });

        const startSpeculativeDial = Effect.uninterruptible(
          Effect.gen(function* () {
            if (speculativeStarted || frameSeenSinceWake) return;
            if (probe?.pollUnsafe() !== undefined) return;
            if ((yield* lease.session.inboundFrames) !== framesAtStart) {
              frameSeenSinceWake = true;
              return;
            }
            speculativeStarted = true;
            const scope = yield* acquireLeaseScope;
            const fiber = yield* establishSpeculativeConnection(lease.generation + 1).pipe(
              Scope.provide(scope),
              Effect.forkChild,
            );
            speculative = { scope, fiber };
          }),
        );

        const armSpeculativeRace = Effect.fnUntraced(function* (immediate: boolean) {
          if (frameSeenSinceWake) return;
          if (probe?.pollUnsafe() !== undefined) return;
          yield* ensureFrameWatcher;
          if (speculativeStarted) return;
          // Speculative replacement supersedes any running silent-socket check so
          // checkHost cannot prematurely abort an in-flight replacement dial.
          if (silentSocket !== undefined) {
            const runningSilent = silentSocket;
            silentSocket = undefined;
            yield* Fiber.interrupt(runningSilent);
          }
          if (immediate) {
            if (speculativeGraceTimer !== undefined) {
              const timer = speculativeGraceTimer;
              speculativeGraceTimer = undefined;
              yield* Fiber.interrupt(timer);
            }
            // Yield once (0ms) so an already-ready probe or subscriber runs before dialing.
            speculativeGraceTimer = yield* Effect.forkChild(Effect.yieldNow);
          } else if (speculativeGraceTimer === undefined) {
            speculativeGraceTimer = yield* Effect.forkChild(
              Effect.sleep(SPECULATIVE_REPLACE_GRACE_SHORT),
            );
          }
        });

        // The web and desktop foreground probe allows a busy host 15 seconds,
        // and a busy host can answer a fresh request before a queued probe.
        const armSilentSocketCheck = Effect.fnUntraced(function* (signal: ConnectedLeaseSignal) {
          if (isForegroundProbe(signal)) return;
          if (isLongResume(signal)) {
            yield* armSpeculativeRace(true);
            return;
          }
          if (isShortResumeProbe(signal)) {
            yield* armSpeculativeRace(false);
            return;
          }
          if (
            speculative !== undefined ||
            speculativeGraceTimer !== undefined ||
            silentSocket !== undefined
          ) {
            recheck = true;
            return;
          }
          yield* startSilentSocketCheck;
        });

        const cleanupProbeCycle = Effect.suspend(() =>
          Effect.all(
            [
              speculativeGraceTimer ? Fiber.interrupt(speculativeGraceTimer) : Effect.void,
              frameWatcher ? Fiber.interrupt(frameWatcher) : Effect.void,
              silentSocket ? Fiber.interrupt(silentSocket) : Effect.void,
              // When adopting a winning replacement, avoid waiting on a blackholed socket's
              // 1s RpcClient interrupt timeout; oldScope teardown completes probe cleanup.
              probe
                ? adopted
                  ? Fiber.interrupt(probe).pipe(
                      Effect.forkIn(supervisorScope, { startImmediately: true }),
                      Effect.asVoid,
                    )
                  : Fiber.interrupt(probe)
                : Effect.void,
              adopted ? Effect.void : cancelSpeculative,
            ],
            { discard: true },
          ),
        );

        return yield* Effect.gen(function* () {
          yield* armSilentSocketCheck(next);
          let wakeProbeStartedAt = yield* Clock.monotonicTimeNanos;
          let deadline = wakeProbeStartedAt + Duration.toNanosUnsafe(probeTimeout);
          const enterSpeculativeOnly = Effect.gen(function* () {
            awaitingSpeculativeOnly = true;
            toleratesMiss = false;
            yield* cancelGraceAndFrameWatcher;
            if (silentSocket !== undefined) {
              const runningSilent = silentSocket;
              silentSocket = undefined;
              yield* Fiber.interrupt(runningSilent);
            }
            if (probe !== undefined) {
              const runningProbe = probe;
              probe = undefined;
              // Avoid waiting on a dead socket's 1s RpcClient interrupt timeout;
              // old-lease teardown will finish closing the socket.
              yield* Fiber.interrupt(runningProbe).pipe(
                Effect.forkIn(supervisorScope, { startImmediately: true }),
              );
            }
            const speculativeDeadline =
              wakeProbeStartedAt + Duration.toNanosUnsafe(establishmentTimeout);
            if (speculativeDeadline > deadline) {
              deadline = speculativeDeadline;
            }
          });
          for (;;) {
            const remaining = deadline - (yield* Clock.monotonicTimeNanos);
            const probeEvent = yield* Effect.raceAllFirst([
              (probe ? Fiber.await(probe) : Effect.never).pipe(
                Effect.map((exit) => ({ _tag: "ProbeCompleted" as const, exit })),
              ),
              (!awaitingSpeculativeOnly ? Effect.exit(lease.session.closed) : Effect.never).pipe(
                Effect.map((exit) => ({ _tag: "SessionClosed" as const, exit })),
              ),
              takeSignal.pipe(Effect.map((signal) => ({ _tag: "Signal" as const, signal }))),
              (frameWatcher ? Fiber.join(frameWatcher) : Effect.never).pipe(
                Effect.as({ _tag: "FrameArrived" as const }),
              ),
              (speculative ? Fiber.await(speculative.fiber) : Effect.never).pipe(
                Effect.map((exit) => ({ _tag: "SpeculativeCompleted" as const, exit })),
              ),
              (silentSocket ? Fiber.join(silentSocket) : Effect.never).pipe(
                Effect.map((check) =>
                  check === "silent"
                    ? { _tag: "SocketSilent" as const }
                    : { _tag: "SocketAlive" as const },
                ),
              ),
              (speculativeGraceTimer ? Fiber.join(speculativeGraceTimer) : Effect.never).pipe(
                Effect.as({ _tag: "SpeculativeGraceElapsed" as const }),
              ),
              Effect.sleep(Duration.nanos(remaining > 0n ? remaining : 0n)).pipe(
                Effect.as({ _tag: "TimedOut" as const }),
              ),
            ]);

            if (probeEvent._tag === "SessionClosed") {
              // Keep an already-running speculative dial alive instead of cancelling it and redialing.
              if (speculative !== undefined) {
                yield* enterSpeculativeOnly;
                continue;
              }
              return yield* probeEvent.exit;
            }
            if (probeEvent._tag === "FrameArrived") {
              frameWatcher = undefined;
              frameSeenSinceWake = true;
              yield* cancelGraceAndFrameWatcher;
              yield* cancelSpeculative;
              if (longResume) {
                const aliveDeadline =
                  wakeProbeStartedAt + Duration.toNanosUnsafe(QUICK_CONNECTION_PROBE_TIMEOUT);
                if (aliveDeadline > deadline) deadline = aliveDeadline;
              }
              if (recheck && silentSocket === undefined) {
                yield* startSilentSocketCheck;
              }
              continue;
            }
            if (probeEvent._tag === "SpeculativeGraceElapsed") {
              speculativeGraceTimer = undefined;
              yield* startSpeculativeDial;
              if (frameSeenSinceWake) {
                yield* cancelGraceAndFrameWatcher;
                if (recheck && silentSocket === undefined) {
                  yield* startSilentSocketCheck;
                }
              }
              continue;
            }
            if (probeEvent._tag === "SpeculativeCompleted") {
              const completed = speculative!;
              if (Exit.isSuccess(probeEvent.exit)) {
                const candidate = probeEvent.exit.value;
                const probeExit = probe?.pollUnsafe();
                if (
                  (probeExit !== undefined && Exit.isSuccess(probeExit)) ||
                  (yield* isSessionClosed(candidate.lease.session))
                ) {
                  yield* Effect.uninterruptible(
                    Effect.sync(() => {
                      speculative = undefined;
                    }).pipe(Effect.andThen(releaseLeaseScope(completed.scope, Exit.void))),
                  );
                  if (probeExit !== undefined && Exit.isSuccess(probeExit)) {
                    probe = undefined;
                    yield* Ref.set(probeUnanswered, false);
                    if (notifyVerifiedOnProbeSuccess) {
                      yield* PubSub.publish(leaseVerifiedPubSub, lease.session);
                    }
                    return undefined;
                  }
                  if (awaitingSpeculativeOnly) {
                    return { _tag: "End", resetRetry: true } as const satisfies MonitorLeaseResult;
                  }
                  if (!frameSeenSinceWake && silentSocket === undefined) {
                    yield* startSilentSocketCheck;
                  }
                  continue;
                }
                const replacement: SpeculativeReplacement = {
                  active: candidate,
                  scope: completed.scope,
                };
                yield* Effect.uninterruptible(
                  Effect.sync(() => {
                    speculative = undefined;
                    adopted = true;
                    onAdopt(replacement);
                  }),
                );
                return {
                  _tag: "Adopted",
                  replacement,
                } as const satisfies MonitorLeaseResult;
              }
              yield* logUnexpectedFailure("attempt", probeEvent.exit.cause);
              yield* Effect.uninterruptible(
                Effect.sync(() => {
                  speculative = undefined;
                }).pipe(Effect.andThen(releaseLeaseScope(completed.scope, probeEvent.exit))),
              );
              if (awaitingSpeculativeOnly) {
                return { _tag: "End", resetRetry: true } as const satisfies MonitorLeaseResult;
              }
              if (!frameSeenSinceWake && silentSocket === undefined) {
                yield* startSilentSocketCheck;
              }
              continue;
            }
            if (probeEvent._tag === "SocketAlive") {
              silentSocket = undefined;
              frameSeenSinceWake = true;
              yield* cancelGraceAndFrameWatcher;
              yield* cancelSpeculative;
              // A frame proves the socket still works, so its probe gets the full resume timeout.
              if (longResume) {
                const aliveDeadline =
                  wakeProbeStartedAt + Duration.toNanosUnsafe(QUICK_CONNECTION_PROBE_TIMEOUT);
                if (aliveDeadline > deadline) deadline = aliveDeadline;
              }
              if (recheck) {
                yield* startSilentSocketCheck;
              }
              continue;
            }
            if (probeEvent._tag === "SocketSilent") {
              silentSocket = undefined;
              // The host is reachable, so replace the socket at once, even while
              // the network reports offline.
              return { _tag: "End", resetRetry: true } as const satisfies MonitorLeaseResult;
            }
            if (probeEvent._tag === "TimedOut") {
              if (toleratesMiss && !awaitingSpeculativeOnly) {
                toleratesMiss = false;
                yield* Fiber.interrupt(probe!);
                probe = yield* Effect.forkScoped(lease.session.probe);
                deadline = (yield* Clock.monotonicTimeNanos) + Duration.toNanosUnsafe(probeTimeout);
                continue;
              }
              // Give an already-running replacement dial the normal establishment budget
              // instead of aborting it at the short probe deadline on a slow link.
              if (
                (longResume || shortProbe) &&
                speculative !== undefined &&
                !awaitingSpeculativeOnly
              ) {
                yield* enterSpeculativeOnly;
                continue;
              }
              // A resume probe timeout leaves the socket suspect even when the network
              // reports offline, so it is replaced cleanly without logging connectionLost.
              if (longResume || shortProbe) {
                return { _tag: "End", resetRetry: true } as const satisfies MonitorLeaseResult;
              }
              return yield* new ConnectionTransientError({
                reason: "timeout",
                ...translatableDetail(
                  msg`${{ host: target.label }} did not respond to a connection health check.`,
                ),
              });
            }
            if (probeEvent._tag === "ProbeCompleted") {
              probe = undefined;
              if (Exit.isSuccess(probeEvent.exit)) {
                yield* Ref.set(probeUnanswered, false);
                if (notifyVerifiedOnProbeSuccess) {
                  yield* PubSub.publish(leaseVerifiedPubSub, lease.session);
                }
                return undefined;
              }
              if (speculative !== undefined) {
                yield* enterSpeculativeOnly;
                continue;
              }
              yield* probeEvent.exit;
              return undefined;
            }
            const endDuringProbe = yield* connectedLeaseEnd(probeEvent.signal, lease);
            if (endDuringProbe !== undefined) {
              return {
                _tag: "End",
                resetRetry: endDuringProbe === "reset",
              } as const satisfies MonitorLeaseResult;
            }
            if (awaitingSpeculativeOnly) {
              if (isLongResume(probeEvent.signal) || probeEvent.signal._tag === "RetryRequested") {
                return { _tag: "End", resetRetry: true } as const satisfies MonitorLeaseResult;
              }
              continue;
            }
            const signalTimeout = probeTimeoutFor(probeEvent.signal, routeKind);
            if (signalTimeout !== undefined) {
              // A retry or network signal wants a definite answer, even when its
              // own deadline lands after the foreground one.
              if (!isForegroundProbe(probeEvent.signal)) toleratesMiss = false;
              if (isApplicationActiveSignal(probeEvent.signal)) {
                notifyVerifiedOnProbeSuccess = true;
              }
              const freshLongResume = isLongResume(probeEvent.signal);
              const freshShortProbe = isShortResumeProbe(probeEvent.signal);
              if (freshLongResume || freshShortProbe) {
                framesAtStart = yield* lease.session.inboundFrames;
                frameSeenSinceWake = false;
                if (frameWatcher !== undefined) {
                  const watcher = frameWatcher;
                  frameWatcher = undefined;
                  yield* Fiber.interrupt(watcher);
                }
                if (freshLongResume) {
                  longResume = true;
                  shortProbe = false;
                  wakeProbeStartedAt = yield* Clock.monotonicTimeNanos;
                  yield* cancelSpeculative;
                  speculativeStarted = false;
                } else {
                  longResume = false;
                  shortProbe = true;
                  wakeProbeStartedAt = yield* Clock.monotonicTimeNanos;
                  if (speculative === undefined) {
                    speculativeStarted = false;
                  }
                }
              }
              yield* armSilentSocketCheck(probeEvent.signal);
              const signalDeadline =
                (yield* Clock.monotonicTimeNanos) + Duration.toNanosUnsafe(signalTimeout);
              if (freshLongResume || freshShortProbe || signalDeadline < deadline) {
                deadline = signalDeadline;
              }
            }
          }
        }).pipe(Effect.ensuring(cleanupProbeCycle));
      });
      if (probeOutcome !== undefined) {
        return probeOutcome;
      }
    }
  });

  // Advanced as a session goes live and kept across loop restarts, so no two sessions share one.
  let generation = 0;
  const runAttempt = Effect.fnUntraced(function* (
    attempt: number,
    nextGeneration: number,
    lastFailure: ConnectionAttemptError | null,
    pendingRetry: Option.Option<PendingRetryTrace>,
    ignoreOffline: boolean,
    adoptedActive?: EstablishedLease,
    releasePrevious?: Effect.Effect<void>,
  ) {
    let active: EstablishedLease;
    if (adoptedActive !== undefined) {
      active = adoptedActive;
    } else {
      const switchingTo = yield* Ref.get(preferredRouteId);
      yield* SubscriptionRef.set(prepared, Option.none());
      const synchronizedRoutes = yield* Ref.make(0);
      const establishment = yield* Effect.raceAllFirst([
        Effect.exit(
          establishTracedConnection(
            attempt,
            nextGeneration,
            lastFailure,
            pendingRetry,
            synchronizedRoutes,
          ),
        ).pipe(
          Effect.map((exit): EstablishmentEvent => ({
            _tag: "Completed",
            exit,
          })),
        ),
        waitForEstablishmentInterrupt(ignoreOffline).pipe(
          Effect.map((resetRetry): EstablishmentEvent => ({
            _tag: "Interrupted",
            resetRetry,
          })),
        ),
        // Each route may use the full setup time before the next is tried, and
        // each route that reaches synchronizing adds its own snapshot budget, so
        // a route that fails late does not eat the next route's time.
        Effect.gen(function* () {
          const routes = connectionRoutes(yield* Ref.get(currentEntry));
          const setup = Duration.toNanosUnsafe(Duration.times(establishmentTimeout, routes.length));
          // The desktop bounds SSH preparation, which may download a server
          // release, so for SSH-only entries the clock stops while preparing.
          const pausesWhilePreparing = routes.every(
            (route) => connectionRouteKind(route) === "ssh",
          );
          const preparing = (expected: boolean) =>
            SubscriptionRef.changes(state).pipe(
              Stream.filter((current) => (current.stage === "preparing") === expected),
              Stream.runHead,
            );
          let spent = 0n;
          while (true) {
            if (pausesWhilePreparing) yield* preparing(false);
            const synchronized = BigInt(yield* Ref.get(synchronizedRoutes));
            const remaining =
              setup + synchronized * Duration.toNanosUnsafe(synchronizationTimeout) - spent;
            if (remaining <= 0n) {
              return { _tag: "TimedOut" } as const satisfies EstablishmentEvent;
            }
            const resumedAt = yield* Clock.monotonicTimeNanos;
            const sleep = Effect.sleep(Duration.nanos(remaining));
            yield* pausesWhilePreparing ? Effect.raceFirst(sleep, preparing(true)) : sleep;
            spent += (yield* Clock.monotonicTimeNanos) - resumedAt;
          }
        }),
      ]);

      if (establishment._tag === "Interrupted") {
        return {
          _tag: "Interrupted",
          established: false,
          stable: false,
          resetRetry: establishment.resetRetry,
        } satisfies AttemptOutcome;
      }
      if (establishment._tag === "TimedOut") {
        return {
          _tag: "Failure",
          established: false,
          stable: false,
          failure: {
            error: new ConnectionTransientError({
              reason: "timeout",
              ...setupTimeoutDetail,
            }),
            attemptSpan: Option.none(),
          },
        } satisfies AttemptOutcome;
      }
      if (Exit.isFailure(establishment.exit)) {
        yield* logUnexpectedFailure("attempt", establishment.exit.cause);
        return failureFromCause(target, establishment.exit.cause, false, false);
      }

      active = establishment.exit.value;
      if (Option.isSome(switchingTo)) {
        const landed = connectionRouteId(active.lease.prepared.target);
        if (landed !== switchingTo.value) {
          const until =
            (yield* Clock.monotonicTimeNanos) + BigInt(BETTER_ROUTE_COOLDOWN_MS) * 1_000_000n;
          yield* Ref.update(routeCooldowns, (current) =>
            new Map(current).set(switchingTo.value, until),
          );
        }
      }
    }
    const currentIntent = yield* Ref.get(intent);
    if (!currentIntent.desired || (currentIntent.network === "offline" && !ignoreOffline)) {
      return {
        _tag: "Interrupted",
        established: false,
        stable: false,
        resetRetry: false,
      } satisfies AttemptOutcome;
    }

    const routes = yield* currentRoutes;
    const activeRouteId = connectionRouteId(active.lease.prepared.target);
    const activeRoute = routes.find((route) => connectionRouteId(route.target) === activeRouteId);
    const baseLease: ConnectedLease = {
      ...active.lease,
      activeRoute,
      generation: nextGeneration,
    };
    const learner =
      options?.learnRoutes !== undefined && activeRoute !== undefined
        ? yield* makeRouteLearner(options.learnRoutes, baseLease, activeRoute)
        : undefined;
    const connectedLease: ConnectedLease =
      learner === undefined
        ? baseLease
        : { ...baseLease, applyReportedEndpoints: learner.applyNow };
    const refusedRouteIds = yield* Ref.updateAndGet(refusedRoutes, (known) =>
      mergeRefusedRoutes(
        known,
        active.lease.refusedRouteIds,
        (id) =>
          id !== activeRouteId && routes.some((route) => connectionRouteId(route.target) === id),
      ),
    );
    const connectedAt = yield* Clock.currentTimeMillis;
    generation = nextGeneration;
    yield* Ref.set(activeLease, Option.some(connectedLease));
    yield* SubscriptionRef.set(prepared, Option.some(connectedLease.prepared));
    yield* SubscriptionRef.set(session, Option.some(connectedLease.session));
    yield* SubscriptionRef.set(openingSession, Option.none());
    if (learner !== undefined) {
      yield* learner.subscribe.pipe(Effect.forkScoped);
    }
    if (releasePrevious !== undefined) {
      yield* releasePrevious;
    }
    yield* Effect.sync(() => {
      notifyEnvironmentConnected(target.environmentId, nextGeneration);
    });
    yield* setState({
      desired: true,
      network: currentIntent.network,
      phase: "connected",
      stage: null,
      attempt,
      generation: nextGeneration,
      lastFailure: null,
      retryAt: null,
      refusedRouteIds,
    });
    // Persist the remembered route and launch hint only after this lease wins selection.
    if ((yield* Ref.getAndSet(lastRouteId, activeRouteId)) !== activeRouteId) {
      yield* options?.rememberRoute?.(activeRouteId) ?? Effect.void;
    }
    if (adoptedActive !== undefined) {
      yield* driver.commitValidatedLease?.(connectedLease) ?? Effect.void;
    }

    let pendingAdoption: SpeculativeReplacement | undefined;
    return yield* Effect.gen(function* () {
      const connectedExit = yield* monitorConnectedLease(connectedLease, (replacement) => {
        pendingAdoption = replacement;
      }).pipe(
        Effect.mapError((error): TracedAttemptFailure => ({
          error,
          attemptSpan: active.attemptSpan,
        })),
        Effect.exit,
      );
      const connectedForMs = (yield* Clock.currentTimeMillis) - connectedAt;
      if (pendingAdoption !== undefined) {
        const replacement = pendingAdoption;
        pendingAdoption = undefined;
        return {
          _tag: "Replaced",
          stable: connectedForMs >= BACKOFF_RESET_AFTER_MS,
          replacement,
        } satisfies AttemptOutcome;
      }
      if (Exit.isSuccess(connectedExit)) {
        if (connectedExit.value._tag === "Adopted") {
          return {
            _tag: "Replaced",
            stable: connectedForMs >= BACKOFF_RESET_AFTER_MS,
            replacement: connectedExit.value.replacement,
          } satisfies AttemptOutcome;
        }
        return {
          _tag: "Interrupted",
          established: true,
          stable: connectedForMs >= BACKOFF_RESET_AFTER_MS,
          resetRetry: connectedExit.value.resetRetry,
        } satisfies AttemptOutcome;
      }
      yield* logUnexpectedFailure("attempt", connectedExit.cause);
      const outcome = failureFromCause(
        target,
        connectedExit.cause,
        true,
        connectedForMs >= BACKOFF_RESET_AFTER_MS,
      );
      yield* Effect.void.pipe(
        Effect.withSpan("EnvironmentSupervisor.connectionLost", {
          root: true,
          attributes: {
            "environment.id": target.environmentId,
            "environment.label": target.label,
            "environment.target.kind": target._tag,
            "connection.connected_ms": connectedForMs,
            "connection.failure.reason": outcome.failure.error.reason,
            "connection.failure.detail": outcome.failure.error.detail,
          },
        }),
      );
      return outcome;
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          const orphaned = pendingAdoption;
          pendingAdoption = undefined;
          return orphaned === undefined
            ? Effect.void
            : releaseLeaseScope(orphaned.scope, Exit.void);
        }),
      ),
    );
  });

  const waitForRetrySignal = Effect.fnUntraced(function* (delayMs: number) {
    // @effect-diagnostics-next-line raceFirstWithSleepToTimeout:off - the sleep is the retry delay (false), not a timeout around the signal loop
    return yield* Effect.raceFirst(
      Effect.sleep(delayMs).pipe(Effect.as(false)),
      Effect.gen(function* () {
        for (;;) {
          const next = yield* Queue.take(signals);
          switch (next._tag) {
            case "Wakeup":
              return ConnectionWakeups.resetsRetryBackoff(next.reason);
            case "ConnectRequested":
            case "DisconnectRequested":
            case "RetryRequested":
            case "NetworkChanged":
              return false;
            case "BetterRouteAvailable":
              break;
          }
        }
      }),
    );
  });

  const waitForSignal = Queue.take(signals).pipe(
    Effect.repeat({ while: (next) => next._tag === "BetterRouteAvailable" }),
    Effect.map(
      (next) => next._tag === "Wakeup" && ConnectionWakeups.resetsRetryBackoff(next.reason),
    ),
  );

  const run = Effect.fnUntraced(
    function* () {
      let failureCount = 0;
      // Approval waits count as attempts but not toward backoff, so a later outage starts low.
      let backoffFailures = 0;
      let approvalWaits = 0;
      let latestFailure: ConnectionAttemptError | null = null;
      let pendingRetry = Option.none<PendingRetryTrace>();
      const resetRetryLadder = () => {
        failureCount = 0;
        backoffFailures = 0;
        approvalWaits = 0;
        pendingRetry = Option.none();
      };
      let replacing = false;
      let handedOff:
        | { readonly replacement: SpeculativeReplacement; readonly previousScope: Scope.Closeable }
        | undefined;

      for (;;) {
        const adoption = handedOff;
        handedOff = undefined;
        const retryRequested = yield* Ref.getAndSet(resetRetryState, false);
        if (retryRequested) {
          failureCount = 0;
          backoffFailures = 0;
          approvalWaits = 0;
          latestFailure = null;
          pendingRetry = Option.none();
        }
        const currentIntent = yield* Ref.get(intent);
        if (!currentIntent.desired) {
          if (adoption !== undefined) {
            yield* releaseLeaseScope(adoption.replacement.scope, Exit.void);
            yield* releaseLeaseScope(adoption.previousScope, Exit.void);
          }
          resetRetryLadder();
          latestFailure = null;
          yield* clearLease;
          yield* setState(availableState(currentIntent, generation));
          yield* waitForSignal;
          continue;
        }
        // The platform's offline report can stay wrong after the network is back,
        // so an explicit retry or a winning speculative replacement still proceeds.
        const ignoreOffline = replacing || retryRequested || adoption !== undefined;
        if (currentIntent.network === "offline" && !ignoreOffline) {
          yield* clearLease;
          yield* setState(offlineState(currentIntent, generation, failureCount + 1, latestFailure));
          const applicationActivated = yield* waitForSignal;
          if (applicationActivated) {
            resetRetryLadder();
          }
          continue;
        }

        const attempt = adoption !== undefined ? 1 : failureCount + 1;
        const nextGeneration = generation + 1;
        const scope =
          adoption !== undefined ? adoption.replacement.scope : yield* acquireLeaseScope;
        let previousReleased = false;
        const releasePrevious =
          adoption === undefined
            ? undefined
            : Effect.suspend(() => {
                if (previousReleased) return Effect.void;
                previousReleased = true;
                return forkReleaseLeaseScope(adoption.previousScope, Exit.void);
              });
        const outcome: AttemptOutcome = yield* runAttempt(
          attempt,
          nextGeneration,
          latestFailure,
          pendingRetry,
          ignoreOffline,
          adoption?.replacement.active,
          releasePrevious,
        ).pipe(
          Scope.provide(scope),
          Effect.catchCause((cause) =>
            logUnexpectedFailure("attempt", cause).pipe(
              Effect.as(failureFromCause(target, cause, generation === nextGeneration, false)),
            ),
          ),
        );
        if (releasePrevious !== undefined) {
          yield* releasePrevious;
        }
        if (outcome._tag === "Replaced") {
          resetRetryLadder();
          latestFailure = null;
          yield* Ref.set(probeUnanswered, false);
          yield* Ref.set(lastWakeAtNanos, undefined);
          handedOff = { replacement: outcome.replacement, previousScope: scope };
          replacing = false;
          continue;
        }
        yield* clearLease;
        yield* releaseLeaseScope(scope, Exit.void);
        replacing = false;
        const wokeAt = yield* Ref.get(lastWakeAtNanos);
        const closedNearWake =
          outcome.established &&
          wokeAt !== undefined &&
          (yield* Clock.monotonicTimeNanos) - wokeAt <= POST_WAKE_FAST_RECONNECT_WINDOW_NS;
        if (closedNearWake) {
          yield* Ref.set(lastWakeAtNanos, undefined);
        }
        const failedProbe = (yield* Ref.getAndSet(probeUnanswered, false)) || closedNearWake;
        if (outcome.established) {
          // A session came up, so no earlier failure describes the connection.
          // Losing a live session is not a failed connection either, for example
          // a socket the OS killed while the app was suspended: its replacement
          // reports no failure until it fails itself.
          latestFailure = null;
          if (outcome.stable) {
            resetRetryLadder();
          }
        }
        if (outcome._tag === "Interrupted") {
          if (outcome.resetRetry) {
            resetRetryLadder();
            replacing = true;
          }
          continue;
        }

        const attemptSpan: Option.Option<Tracer.Span> = outcome.failure.attemptSpan;
        const error: ConnectionAttemptError = outcome.failure.error;
        if (!outcome.established) {
          latestFailure = error;
        }
        if (error._tag === "ConnectionBlockedError") {
          const blockedIntent = yield* Ref.get(intent);
          yield* setState({
            desired: blockedIntent.desired,
            network: blockedIntent.network,
            phase: "blocked",
            stage: null,
            attempt,
            generation,
            lastFailure: error,
            retryAt: null,
            refusedRouteIds: NO_REFUSED_ROUTES,
          });
          const applicationActivated = yield* waitForSignal;
          if (applicationActivated) {
            resetRetryLadder();
          }
          continue;
        }

        if (failedProbe) {
          resetRetryLadder();
          yield* setState(connectingState(yield* Ref.get(intent), generation, 1, latestFailure));
          continue;
        }

        // The first loss of a live session retries almost at once; the ladder
        // still counts it, so a host that keeps dropping sessions backs off.
        const firstLoss = outcome.established && failureCount === 0;
        failureCount += 1;
        if (error.reason === "approval-pending") approvalWaits += 1;
        const awaitingApproval =
          error.reason === "approval-pending" && approvalWaits <= APPROVAL_PENDING_FAST_RETRIES;
        if (!awaitingApproval) backoffFailures += 1;
        const delayMs = awaitingApproval
          ? APPROVAL_PENDING_RETRY_DELAY_MS
          : firstLoss
            ? Math.round(SESSION_LOSS_RETRY_DELAY_MS * (0.5 + (yield* Random.next) / 2))
            : error.reason === "approval-pending"
              ? Math.max(
                  APPROVAL_PENDING_RETRY_DELAY_MS,
                  retryDelayMs(backoffFailures - 1, yield* Random.next),
                )
              : retryDelayMs(backoffFailures - 1, yield* Random.next);
        pendingRetry = Option.map(attemptSpan, (previousAttempt) => ({
          previousAttempt,
          failureCount,
          delayMs,
          reason: error.reason,
        }));
        const failedIntent = yield* Ref.get(intent);
        yield* setState({
          desired: failedIntent.desired,
          network: failedIntent.network,
          phase: "backoff",
          stage: null,
          attempt,
          generation,
          lastFailure: latestFailure,
          retryAt: (yield* Clock.currentTimeMillis) + delayMs,
          refusedRouteIds: NO_REFUSED_ROUTES,
        });
        const applicationActivated = yield* waitForRetrySignal(delayMs);
        if (applicationActivated) {
          resetRetryLadder();
        }
      }
    },
    Effect.ensuring(closeOwnedScopes.pipe(Effect.andThen(clearLease))),
  );

  // Registered before the fibers below so closing the scope interrupts them first.
  // A loop still running when the queue shuts down would report that as a failure.
  yield* Effect.addFinalizer(() =>
    Queue.shutdown(signals).pipe(
      Effect.andThen(PubSub.shutdown(leaseVerifiedPubSub)),
      Effect.andThen(clearLease),
    ),
  );
  // A defect in a background listener would otherwise end it for good, silently.
  // Untraced: a span here would stay open for the supervisor's whole lifetime.
  const keepRunning = Effect.fnUntraced(
    function* (task: string, effect: Effect.Effect<void>, onRestart?: Effect.Effect<void>) {
      let current = effect;
      while (true) {
        const exit = yield* Effect.exit(current);
        if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return yield* exit;
        yield* Effect.logError("Connection supervisor task failed; restarting it.").pipe(
          Effect.annotateLogs({
            "environment.id": target.environmentId,
            "environment.label": target.label,
            task,
            ...safeErrorLogAttributes(exit.cause.reasons.find(Cause.isDieReason)?.defect),
          }),
        );
        yield* Effect.sleep(RETRY_BASE_DELAY_MS);
        current = onRestart ? onRestart.pipe(Effect.andThen(effect)) : effect;
      }
    },
    (self) => Effect.forkScoped(self, { startImmediately: true }),
  );

  const applyNetwork = (network: NetworkStatus) =>
    Ref.modify(intent, (current) => {
      const next = targetNetwork(network);
      return current.network === next
        ? [false, current]
        : ([true, { ...current, network: next }] as const);
    }).pipe(
      Effect.flatMap((changed) =>
        changed
          ? (network === "offline" ? Effect.void : forgetSilentRoutes).pipe(
              Effect.andThen(signal({ _tag: "NetworkChanged", network })),
            )
          : Effect.void,
      ),
    );
  // A restarted listener may have missed changes while it was down.
  yield* keepRunning(
    "network-listener",
    connectivity.changes.pipe(Stream.runForEach(applyNetwork)),
    connectivity.status.pipe(Effect.flatMap(applyNetwork)),
  );
  yield* keepRunning(
    "wakeup-listener",
    wakeups.changes.pipe(
      Stream.filter(ConnectionWakeups.reachesConnectionSupervisor),
      Stream.runForEach((reason) =>
        Effect.gen(function* () {
          if (ConnectionWakeups.isApplicationActiveWakeup(reason)) {
            yield* Ref.set(lastWakeAtNanos, yield* Clock.monotonicTimeNanos);
          }
          // A mobile app switch can hide a network change even after a brief suspension.
          if (
            reason === "network-changed" ||
            reason === "application-active-probe" ||
            reason === "application-active-long"
          ) {
            yield* forgetSilentRoutes;
          }
          yield* signal({ _tag: "Wakeup", reason });
        }),
      ),
    ),
  );
  yield* keepRunning(
    "better-route-checker",
    Queue.take(betterRouteChecks).pipe(Effect.flatMap(checkBetterRoutes), Effect.forever),
  );
  yield* keepRunning(
    "http-origin-checker",
    Queue.take(httpOriginChecks).pipe(Effect.flatMap(checkHttpOriginForLease), Effect.forever),
  );
  // A restarted loop has forgotten its retry ladder, so it waits out the
  // ladder's ceiling unless a signal cuts the wait short.
  yield* run().pipe(
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        yield* logUnexpectedFailure("loop", cause);
        const currentIntent = yield* Ref.get(intent);
        const lastFailure = unexpectedFailure(target).error;
        yield* setState(
          !currentIntent.desired
            ? availableState(currentIntent, generation)
            : currentIntent.network === "offline"
              ? offlineState(currentIntent, generation, 1, lastFailure)
              : {
                  desired: true,
                  network: currentIntent.network,
                  phase: "backoff",
                  stage: null,
                  attempt: 1,
                  generation,
                  lastFailure,
                  retryAt: (yield* Clock.currentTimeMillis) + RETRY_MAX_DELAY_MS,
                  refusedRouteIds: NO_REFUSED_ROUTES,
                },
        );
        yield* waitForRetrySignal(RETRY_MAX_DELAY_MS);
      }),
    ),
    Effect.forever,
    Effect.forkScoped({ startImmediately: true }),
  );

  const connect = Ref.update(intent, (current) => ({
    ...current,
    desired: true,
  })).pipe(
    Effect.andThen(signal({ _tag: "ConnectRequested" })),
    Effect.withSpan("EnvironmentSupervisor.connect"),
  );

  const disconnect = Ref.update(intent, (current) => ({
    ...current,
    desired: false,
  })).pipe(
    Effect.andThen(signal({ _tag: "DisconnectRequested" })),
    Effect.withSpan("EnvironmentSupervisor.disconnect"),
  );

  const retryNow = Ref.set(resetRetryState, true).pipe(
    Effect.andThen(signal({ _tag: "RetryRequested" })),
    Effect.withSpan("EnvironmentSupervisor.retryNow"),
  );

  const checkHttpOrigin = Ref.get(activeLease).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (lease) => Queue.offer(httpOriginChecks, lease).pipe(Effect.asVoid),
      }),
    ),
    Effect.withSpan("EnvironmentSupervisor.checkHttpOrigin"),
  );

  return EnvironmentSupervisor.of({
    target,
    state,
    session,
    openingSession,
    leaseVerified: Stream.fromPubSub(leaseVerifiedPubSub),
    prepared,
    connect,
    disconnect,
    retryNow,
    checkHttpOrigin,
  });
});
