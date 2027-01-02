import { WS_METHODS } from "@t3tools/contracts/rpc";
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
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Tracer from "effect/Tracer";

import { isUsedInBackground, onBackgroundUseChange } from "./backgroundUse.ts";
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
import { RELAY_TIMEOUT_HINT } from "../errors/network.ts";
import * as ConnectionWakeups from "./wakeups.ts";
import {
  connectionRouteId,
  connectionRouteKind,
  connectionRoutes,
  type ConnectionRouteKind,
  entryWithLabel,
  entryWithRoutes,
  insertRoute,
  routeHttpBaseUrl,
  signsInThroughConnect,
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
// After a long suspension pooled connections are often dead too, so the host
// check can hang with the socket. A replacement is cheaper than the wait.
const LONG_RESUME_PROBE_TIMEOUT = "1500 millis";
// A probe still unanswered this long checks the host with a fresh request. If
// the host answers while the socket stays silent, the socket is dead.
const SILENT_SOCKET_CHECK_AFTER = "500 millis";
// A socket that died while the app was suspended gives no close event, and
// waiting for its probe to time out costs seconds. A resume whose probe
// is still unanswered this long connects a replacement beside the socket, and
// whichever answers first wins. A healthy LAN or tailnet socket answers sooner.
const RESUME_REPLACEMENT_AFTER = "150 millis";
// Pooled HTTP connections usually died with the socket, and a request on one
// stalls until it times out. Before a replacement connects, host checks start
// this far apart, each taking one such connection. The first answer drops the
// stalled ones, so the connect's own requests open fresh connections.
const RESUME_HOST_CHECK_EVERY = Duration.millis(300);
const RESUME_HOST_CHECKS = 3;
const RESUME_HOST_CHECK_LIMIT = "1 second";
// A replacement can fail while the new network still comes up. It is tried again, each time after
// twice as long, for as long as the old socket's probe is unanswered.
const REPLACEMENT_RETRY_DELAY_MS = 250;
const SILENT_SOCKET_RECHECK_EVERY = "1 second";
const FRAME_CHECK_EVERY = "100 millis";
// A request no frame has followed for this long checks the socket, which the
// ping timeout would otherwise leave stalled for 15 seconds or more.
const UNANSWERED_REQUEST_CHECK_NANOS = Duration.toNanosUnsafe("1 second");
// Off the LAN one lost packet can stall a live socket for a second plus some
// round trips, so a remote socket must stay silent that long, except after a
// long resume. The limit must end before QUICK_CONNECTION_PROBE_TIMEOUT so a
// resume replaces a silent socket instead of timing out.
const REMOTE_SILENT_SOCKET_MIN_NANOS = Duration.toNanosUnsafe("1 second");
const REMOTE_SILENT_SOCKET_HOST_CHECKS = 5n;
const REMOTE_SILENT_SOCKET_MAX_NANOS = Duration.toNanosUnsafe("2500 millis");
const BACKOFF_RESET_AFTER_MS = 30_000;
const HOST_RETURN_WATCH_MS = 300_000;
const HOST_RETURN_QUICK_CHECKS_MS = 30_000;
const HOST_RETURN_QUICK_CHECK_EVERY_MS = 1_100;
const HOST_RETURN_CHECK_EVERY_MS = 3_500;
const HOST_RETURN_CONNECT_SPREAD_MS = 250;
// Doubles with each early try, so a host that answers but refuses sockets is not hammered.
const HOST_RETURN_RETRY_GAP_MS = 3_000;
// Long enough for a message sent right before leaving the app, or once its upload is done.
const CONNECTS_AFTER_USE_MS = 30_000;
const BETTER_ROUTE_CHECK_INTERVAL_MS = 60_000;
// Each check of a dead route can wait out the full probe timeout, so a route
// that keeps failing is checked half as often each time, until the network
// changes and it may answer again.
const SILENT_ROUTE_BACKOFF_MAX_MS = 1_800_000;
// A better route that is ready waits this long for one saved above it, which spares a second move.
const BETTER_ROUTE_HEAD_START = "500 millis";
// A better route that answered the check but then failed to connect is not
// tried again for this long.
const BETTER_ROUTE_COOLDOWN_MS = 300_000;
const HTTP_ORIGIN_CHECK_COOLDOWN_MS = 5_000;
// Server config discovery runs sequential 5s timeouts (editors -> file manager), so wait past both.
const HTTP_ORIGIN_CONFIG_REFRESH_TIMEOUT = "15 seconds";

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

// Every reader of these refs, every environment query among them, wakes on each publish, and
// an attempt reports a stage or lease it already holds. Only a change is published.
function setIfChanged<A>(
  ref: SubscriptionRef.SubscriptionRef<A>,
  next: A,
  same: (current: A, next: A) => boolean,
) {
  return SubscriptionRef.updateSome(ref, (current) =>
    same(current, next) ? Option.none() : Option.some(next),
  );
}

const sameConnectionState = (current: SupervisorConnectionState, next: SupervisorConnectionState) =>
  (Object.keys(next) as Array<keyof SupervisorConnectionState>).every((key) =>
    Object.is(current[key], next[key]),
  );

const setLease = <A>(
  ref: SubscriptionRef.SubscriptionRef<Option.Option<A>>,
  next: Option.Option<A>,
) =>
  setIfChanged(
    ref,
    next,
    (current, value) => Option.getOrUndefined(current) === Option.getOrUndefined(value),
  );

interface TracedAttemptFailure {
  readonly error: ConnectionAttemptError;
  readonly attemptSpan: Option.Option<Tracer.Span>;
}

type AttemptOutcome =
  | {
      readonly _tag: "Interrupted";
      readonly established: boolean;
      readonly stable: boolean;
      readonly resetRetry: boolean;
      /** The scheduled retry came due during an early try and takes over. */
      readonly retryDue?: boolean;
    }
  | {
      readonly _tag: "Failure";
      readonly established: boolean;
      readonly stable: boolean;
      readonly failure: TracedAttemptFailure;
    };

interface LostHost {
  readonly prepared: PreparedConnection;
  readonly lostAt: number;
  earlyTries: number;
  nextCheckAt: number;
}

interface EstablishedLease {
  readonly attemptSpan: Option.Option<Tracer.Span>;
  readonly lease: ConnectionDriver.EnvironmentConnectionLease;
  /** Connected to move a live session to a better route. */
  readonly upgraded?: boolean;
}

// A session connecting or connected beside the live one. Whoever takes the
// fiber closes the scope.
type Replacement = Fiber.Fiber<
  EstablishedLease & { readonly scope: Scope.Closeable },
  TracedAttemptFailure
>;

interface PendingReplacement {
  readonly fiber: Replacement;
  readonly setup: EstablishmentProgress;
  /** Latest progress, followed by the attempt that adopts the replacement. */
  readonly progress: SubscriptionRef.SubscriptionRef<
    Option.Option<ConnectionDriver.ConnectionDriverProgress>
  >;
}

class EstablishmentProgress {
  synchronizedRoutes = 0;
  preparingTarget: ConnectionTarget | undefined;
  preparedTarget: ConnectionTarget | undefined;

  readonly record = (progress: ConnectionDriver.ConnectionDriverProgress) =>
    Effect.sync(() => {
      this.preparingTarget = progress.stage === "preparing" ? progress.target : undefined;
      this.preparedTarget = progress.stage === "preparing" ? undefined : progress.prepared.target;
      if (progress.stage === "synchronizing") this.synchronizedRoutes += 1;
    });
}

type EstablishmentEvent =
  | {
      readonly _tag: "Completed";
      readonly exit: Exit.Exit<EstablishedLease, TracedAttemptFailure>;
    }
  | { readonly _tag: "Interrupted"; readonly resetRetry: boolean }
  | { readonly _tag: "RetryDue" }
  | { readonly _tag: "TimedOut" };

export interface EnvironmentSupervisorOptions {
  readonly initiallyDesired?: boolean;
  /** Route that connected last session; tried first on cold start. */
  readonly initialPreferredRouteId?: Option.Option<string>;
  readonly learnRoutes?: (input: {
    readonly activeRoute: ConnectionRoute;
    readonly reported: ReadonlyArray<ReportedEndpoint>;
  }) => Effect.Effect<
    Option.Option<ConnectionCatalogEntry>,
    ConnectionAttemptError | ConnectionPersistenceError
  >;
  /** Saves the name the connected server reports for itself, as it changes. */
  readonly followLabel?: (
    label: string,
  ) => Effect.Effect<Option.Option<ConnectionCatalogEntry>, ConnectionPersistenceError>;
  /** Records the active route id after connecting so future cold starts skip dead routes. */
  readonly rememberConnectedRoute?: (routeId: string) => Effect.Effect<void>;
}

function retryDelayMs(failureCount: number, random: number): number {
  const ceiling = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** (failureCount + 1));
  return Math.round(ceiling / 2 + (ceiling / 2) * random);
}

function hostMayReturn(error: ConnectionAttemptError): boolean {
  return (
    error.reason !== "approval-pending" &&
    error.reason !== "session-pending" &&
    error.failureCause !== "relay_error"
  );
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
    readonly prepared: SubscriptionRef.SubscriptionRef<Option.Option<PreparedConnection>>;
    readonly connect: Effect.Effect<void>;
    readonly disconnect: Effect.Effect<void>;
    readonly retryNow: Effect.Effect<void>;
    /** Verifies the live session's HTTP origin and switches to a ready alternate route if it stopped answering. */
    readonly checkHttpOrigin?: Effect.Effect<void>;
    readonly updateEntry?: (entry: ConnectionCatalogEntry) => Effect.Effect<void>;
    /**
     * Resolves once the supervisor is torn down (environment replaced or removed). `state` keeps
     * its last phase then, since publishing one would show the environment as switched off.
     */
    readonly closed?: Effect.Effect<void>;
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
  yield* annotateTarget(target);

  const connectivity = yield* Connectivity.Connectivity;
  const driver = yield* ConnectionDriver.ConnectionDriver;
  const wakeups = yield* ConnectionWakeups.ConnectionWakeups;
  // The primary environment served this client or runs beside it on loopback,
  // so the device reporting offline (often wrongly) never parks it. The report
  // still probes its live session, like any other network change.
  const targetNetwork = (network: NetworkStatus): NetworkStatus =>
    network === "offline" && target._tag === "PrimaryConnectionTarget" ? "unknown" : network;
  const initialIntent: SupervisorIntent = {
    desired: options?.initiallyDesired ?? false,
    network: targetNetwork(yield* connectivity.status),
  };
  const intent = yield* Ref.make(initialIntent);
  const signals = yield* Queue.unbounded<SupervisorSignal>();
  // Set while a phone app is closed and no work in it needs this environment.
  let unusedSinceMs: number | null = null;
  let backgroundWorkChanged = false;
  const clock = yield* Clock.Clock;
  const nowMs = () => Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n);
  const { appState } = wakeups;
  if (appState !== undefined) {
    let closed = appState.current() === "background";
    const track = () => {
      const unused = closed && !isUsedInBackground(target.environmentId);
      unusedSinceMs = unused ? (unusedSinceMs ?? clock.currentTimeMillisUnsafe()) : null;
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        track();
        const stopAppState = appState.onChange((current) => {
          closed = current === "background";
          track();
        });
        const stopUse = onBackgroundUseChange(() => {
          const wasUnused = unusedSinceMs !== null;
          track();
          // Work that begins in a closed app connects at once, and so does work that ends, since
          // a retry delay from before could last longer than the time that is left to connect.
          if (closed && wasUnused !== (unusedSinceMs !== null)) {
            backgroundWorkChanged = true;
            Queue.offerUnsafe(signals, { _tag: "ConnectRequested" });
          }
        });
        return () => {
          stopAppState();
          stopUse();
        };
      }),
      (stop) => Effect.sync(stop),
    );
  }
  // The system can cut a closed app's sockets whenever it suspends it, so a new one may not
  // last and serves nobody.
  const restsWhileClosed = Clock.currentTimeMillis.pipe(
    Effect.map((now) => unusedSinceMs !== null && now - unusedSinceMs >= CONNECTS_AFTER_USE_MS),
  );
  const resetRetryState = yield* Ref.make(false);
  const probeUnanswered = yield* Ref.make(false);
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
  const closed = yield* Deferred.make<void>();
  const activeLease = yield* Ref.make<Option.Option<ConnectedLease>>(Option.none());
  const lastHttpOriginCheck = yield* Ref.make<
    { readonly session: RpcSession.RpcSession; readonly at: bigint } | undefined
  >(undefined);
  // Learned routes arrive while a session is live, so the route list is read
  // fresh by each attempt and check instead of being fixed at creation.
  const currentEntry = yield* Ref.make(entry);
  const currentRoutes = Ref.get(currentEntry).pipe(Effect.map(connectionRoutes));
  const isUsableRoute = (routeId: string) =>
    Ref.get(currentEntry).pipe(
      Effect.map((latest) =>
        usableRoutes(latest).some((route) => connectionRouteId(route.target) === routeId),
      ),
    );
  // The route that worked last connects first, so a LAN the device has left does not hold up
  // every reconnect. A better route that answers takes over beside the live session.
  const lastRouteId = yield* Ref.make(options?.initialPreferredRouteId ?? Option.none<string>());
  const routeCooldowns = yield* Ref.make<ReadonlyMap<string, bigint>>(new Map());
  // Outlives sessions so a reconnect shows a refusal seen earlier; a route leaves once it connects.
  const refusedRoutes = yield* Ref.make(NO_REFUSED_ROUTES);
  // The generation keeps a check that started before a reset from recording
  // its stale failures after it.
  const silentRoutes = yield* Ref.make({
    generation: 0,
    routes: new Map<string, SilentRoute>() as ReadonlyMap<string, SilentRoute>,
  });
  // Routes that the last attempt waited for in vain. Each attempt fills its own set, so one that
  // started before a reset cannot add to the set that replaced it.
  let silentInLastAttempt: ReadonlySet<string> = new Set();
  const forgetSilentRoutes = Ref.update(silentRoutes, ({ generation }) => ({
    generation: generation + 1,
    routes: new Map(),
  })).pipe(
    Effect.andThen(
      Effect.sync(() => {
        silentInLastAttempt = new Set();
      }),
    ),
  );
  const coolDownRoute = (routeId: string) =>
    Clock.monotonicTimeNanos.pipe(
      Effect.flatMap((now) =>
        Ref.update(routeCooldowns, (current) =>
          new Map(current).set(routeId, now + BigInt(BETTER_ROUTE_COOLDOWN_MS) * 1_000_000n),
        ),
      ),
    );

  const activeCooldownIds = Effect.gen(function* () {
    const cooldowns = yield* Ref.get(routeCooldowns);
    if (cooldowns.size === 0) return undefined;
    const now = yield* Clock.monotonicTimeNanos;
    const active = new Set<string>();
    for (const [id, until] of cooldowns) {
      if (until > now) active.add(id);
    }
    return active.size === 0 ? undefined : active;
  });

  const planFrom = Effect.fnUntraced(function* (firstRouteId: Option.Option<string>) {
    const latest = yield* Ref.get(currentEntry);
    const cooledDownRouteIds = yield* activeCooldownIds;
    const silentRouteIds = silentInLastAttempt;
    const silentNow = new Set<string>();
    silentInLastAttempt = silentNow;
    const planned = {
      ...(cooledDownRouteIds === undefined ? {} : { cooledDownRouteIds }),
      silentRouteIds,
      onRouteSilent: (routeId: string) => void silentNow.add(routeId),
    };
    if (Option.isNone(firstRouteId) || cooledDownRouteIds?.has(firstRouteId.value) === true) {
      return { entry: latest, options: planned };
    }
    const routes = connectionRoutes(latest);
    const index = routes.findIndex(
      (route) => connectionRouteId(route.target) === firstRouteId.value,
    );
    const better = routes.slice(0, index);
    // Better-route checks never find a relay or SSH route, so one saved above it stays first.
    if (index === -1 || better.some((route) => routeHttpBaseUrl(route) === null)) {
      return { entry: latest, options: planned };
    }
    return {
      entry: entryWithRoutes(latest, [routes[index]!, ...better, ...routes.slice(index + 1)]),
      options: { ...planned, prioritizedRouteId: firstRouteId.value },
    };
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
      Stream.map((event) =>
        event.type === "snapshot"
          ? event.config.directEndpoints
          : event.type === "discoveryUpdated"
            ? event.payload.directEndpoints
            : undefined,
      ),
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

  // Renames arrive as config snapshots on the live session, so they show without a reconnect.
  const followServerLabel = (
    follow: NonNullable<EnvironmentSupervisorOptions["followLabel"]>,
    lease: ConnectedLease,
  ) =>
    lease.session.subscribeServerConfig().pipe(
      Stream.filter((event) => event.type === "snapshot"),
      Stream.map((event) => event.config.environment.label),
      Stream.changes,
      Stream.runForEach((label) =>
        follow(label).pipe(
          // A failed save retries and never ends the stream, so later renames still apply.
          Effect.retry({ schedule: Schedule.exponential("1 second"), times: 3 }),
          Effect.flatMap((updated) =>
            Option.isNone(updated)
              ? Effect.void
              : isLiveLease(lease).pipe(
                  Effect.flatMap((live) =>
                    // Only the name changed; a route learned meanwhile stays in the latest entry.
                    live
                      ? Ref.update(currentEntry, (latest) => entryWithLabel(latest, label))
                      : Effect.void,
                  ),
                ),
          ),
          Effect.catch((error) =>
            Effect.logWarning("Could not save the environment's new name.", {
              ...safeErrorLogAttributes(error),
            }),
          ),
        ),
      ),
      Effect.ignoreCause({ log: true }),
    );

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

  // The last session, until its credential is withdrawn. A better route takes over from it, also
  // once it has ended and the attempt that follows still connects.
  let upgradable: ConnectedLease | undefined;
  // Ends a better route's connect when that happens. The state may not change then, as when one
  // attempt at "preparing" follows another.
  let upgradesWithdrawn = Deferred.makeUnsafe<void>();
  const awaitsUpgrade = (lease: ConnectedLease, current: SupervisorConnectionState) =>
    upgradable?.session === lease.session &&
    (current.phase === "connected" || current.phase === "connecting");

  const recordRefusedRoutes = Effect.fnUntraced(function* (
    lease: ConnectedLease,
    candidates: ReadonlyArray<ConnectionRoute>,
    results: ReadonlyArray<ConnectionDriver.RoutePreflight | undefined>,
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
    if (better.length === 0) return;
    const checks = yield* Effect.forEach(better, (route) =>
      Effect.forkChild(driver.preflight(latest, route)),
    );
    // A dead address can take seconds to show it, and the live session may not last that long.
    yield* Effect.raceAll(
      checks.map((check, position) =>
        Fiber.join(check).pipe(
          Effect.filterOrFail((result) => result === "ready"),
          Effect.andThen(
            Effect.forEach(checks.slice(0, position), Fiber.await, { discard: true }).pipe(
              Effect.timeoutOption(BETTER_ROUTE_HEAD_START),
            ),
          ),
        ),
      ),
    ).pipe(Effect.ignore);
    const results = checks.map((check) => {
      const exit = check.pollUnsafe();
      return exit !== undefined && Exit.isSuccess(exit) ? exit.value : undefined;
    });
    yield* Fiber.interruptAll(checks);
    yield* Ref.update(silentRoutes, (previous) => {
      if (previous.generation !== silent.generation) return previous;
      const routes = new Map(previous.routes);
      for (const [position, route] of better.entries()) {
        const id = connectionRouteId(route.target);
        if (results[position] === undefined) continue;
        if (results[position] === "ready") routes.delete(id);
        else routes.set(id, backOffSilentRoute(previous.routes.get(id), now));
      }
      return { generation: previous.generation, routes };
    });
    if (!awaitsUpgrade(lease, yield* SubscriptionRef.get(state))) return;
    yield* recordRefusedRoutes(lease, better, results);
    const index = results.indexOf("ready");
    if (index === -1) return;
    yield* upgradeTo(lease, connectionRouteId(better[index]!.target));
  });

  const checkLiveHost = (host: PreparedConnection) =>
    driver
      .checkHost(host)
      .pipe(Effect.map((answer) => (answer === "rate-limited" ? "silent" : answer)));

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
    if ((yield* checkLiveHost(lease.prepared)) !== "silent") return;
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
    if ((yield* checkLiveHost(lease.prepared)) !== "silent") return;
    if (!(yield* isLiveLease(lease))) return;
    const readyRouteId = yield* pickReadyRouteId();
    if (readyRouteId === undefined) return;
    yield* upgradeTo(lease, readyRouteId);
  });

  const betterRouteChecks = yield* Queue.dropping<ConnectedLease>(1);
  let betterRouteCheckOutdated = Deferred.makeUnsafe<void>();
  const httpOriginChecks = yield* Queue.sliding<ConnectedLease>(1);
  const requestBetterRouteCheck = (lease: ConnectedLease) =>
    routeIndex(lease).pipe(
      Effect.flatMap((index) =>
        index > 0 ? Queue.offer(betterRouteChecks, lease).pipe(Effect.asVoid) : Effect.void,
      ),
    );
  // A check that began on another network can wait long for an address that answers by now.
  const restartBetterRouteCheck = (lease: ConnectedLease) =>
    Effect.suspend(() => {
      const outdated = betterRouteCheckOutdated;
      betterRouteCheckOutdated = Deferred.makeUnsafe();
      return Deferred.succeed(outdated, undefined);
    }).pipe(Effect.andThen(requestBetterRouteCheck(lease)));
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
      setLease(session, Option.none()),
      setLease(openingSession, Option.none()),
      setLease(prepared, Option.none()),
    ],
    { discard: true },
  );

  // Thread lists compare `confirmedResumes` with the count they saw last, so every later state
  // keeps it.
  let confirmedResumes = 0;
  // These and `reportProgress` are untraced: they run per event inside the attempt's span, and
  // a traced call captures a stack each time.
  const setState = (next: SupervisorConnectionState) =>
    setIfChanged(
      state,
      confirmedResumes === 0 ? next : { ...next, confirmedResumes },
      sameConnectionState,
    );
  const confirmResume = Effect.suspend(() => {
    confirmedResumes += 1;
    return SubscriptionRef.update(state, (current) => ({ ...current, confirmedResumes }));
  });

  const signal = (next: SupervisorSignal) => Queue.offer(signals, next).pipe(Effect.asVoid);

  const logManagedRelayAccountChange = Effect.logInfo(
    "Managed relay account changed; restarting the environment connection.",
  ).pipe(
    Effect.annotateLogs({
      "environment.id": target.environmentId,
      "environment.label": target.label,
    }),
  );

  const logUnexpectedFailure = (
    failed: "attempt" | "release" | "loop" | "host check",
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

  const reportProgress = Effect.fnUntraced(function* (
    attempt: number,
    nextGeneration: number,
    lastFailure: ConnectionAttemptError | null,
    progress: ConnectionDriver.ConnectionDriverProgress,
  ) {
    if ("prepared" in progress) {
      yield* setLease(prepared, Option.some(progress.prepared));
      yield* setLease(openingSession, Option.fromUndefinedOr(progress.session));
    } else {
      yield* setLease(openingSession, Option.none());
    }
    yield* setState(
      connectingState(yield* Ref.get(intent), nextGeneration, attempt, lastFailure, progress.stage),
    );
  });

  const stalledSshRouteIds = new Set<string>();
  // The running attempt has a route that failed because no account was loaded yet.
  let missedAccount = false;
  const establishConnection = Effect.fnUntraced(function* (
    attempt: number,
    nextGeneration: number,
    lastFailure: ConnectionAttemptError | null,
    setup: EstablishmentProgress,
  ) {
    // Only the first attempt after a session leads with its route; retries use the saved order.
    const plan = yield* planFrom(yield* Ref.getAndSet(lastRouteId, Option.none()));
    return yield* driver.connect(
      plan.entry,
      (progress) =>
        setup
          .record(progress)
          .pipe(Effect.andThen(reportProgress(attempt, nextGeneration, lastFailure, progress))),
      {
        ...plan.options,
        onRouteFailure: (error) => {
          missedAccount ||= error.reason === "session-pending";
        },
        stalledSshRouteIds,
        silentRouteOffset: Math.max(0, attempt - 1),
      },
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

  const traceEstablishment = (
    effect: Effect.Effect<
      ConnectionDriver.EnvironmentConnectionLease,
      ConnectionAttemptError,
      Scope.Scope
    >,
    attempt: number,
    nextGeneration: number,
    pendingRetry: Option.Option<PendingRetryTrace>,
  ): Effect.Effect<EstablishedLease, TracedAttemptFailure, Scope.Scope> => {
    if (usesRelay) {
      return traceRelayEstablishment(effect, attempt, nextGeneration, pendingRetry);
    }
    return effect.pipe(
      Effect.map((lease) => ({
        attemptSpan: Option.none<Tracer.Span>(),
        lease,
      })),
      Effect.mapError((error): TracedAttemptFailure => ({
        error,
        attemptSpan: Option.none(),
      })),
    );
  };

  const establishTracedConnection = (
    attempt: number,
    nextGeneration: number,
    lastFailure: ConnectionAttemptError | null,
    pendingRetry: Option.Option<PendingRetryTrace>,
    setup: EstablishmentProgress,
  ) =>
    traceEstablishment(
      establishConnection(attempt, nextGeneration, lastFailure, setup),
      attempt,
      nextGeneration,
      pendingRetry,
    );

  const supervisorScope = yield* Scope.Scope;
  // Set while a resume probe is unanswered, or once a better route connected. The next
  // attempt adopts it unless the live socket answers first or the loop parks.
  let replacement: PendingReplacement | undefined;
  // The replacement connected before the live socket answered, so the session
  // on screen stays until the next attempt publishes its successor.
  let replacementReady = false;
  // Progress is not published before adoption, so the live session stays the one on screen.
  const connectBeside = Effect.fnUntraced(function* (
    lease: ConnectedLease,
    target: ConnectionCatalogEntry,
    connectOptions: ConnectionDriver.ConnectionConnectOptions,
    onProgress: (progress: ConnectionDriver.ConnectionDriverProgress) => Effect.Effect<void>,
  ) {
    const scope = yield* Scope.make();
    return yield* traceEstablishment(
      driver.connect(target, onProgress, connectOptions),
      1,
      lease.generation + 1,
      Option.none(),
    ).pipe(
      Scope.provide(scope),
      Effect.map((established) => ({ ...established, scope })),
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
    );
  });
  const connectReplacement = Effect.fnUntraced(function* (
    lease: ConnectedLease,
    { setup, progress }: Omit<PendingReplacement, "fiber">,
    leftNetwork: boolean,
  ) {
    // On another network the old address is often gone, so there the checks only cost time.
    if (!leftNetwork) {
      yield* Effect.raceAll(
        Array.from({ length: RESUME_HOST_CHECKS }, (_, turn) =>
          Effect.sleep(Duration.times(RESUME_HOST_CHECK_EVERY, turn)).pipe(
            Effect.andThen(checkLiveHost(lease.prepared)),
            Effect.filterOrFail((check) => check !== "silent"),
          ),
        ),
      ).pipe(Effect.ignore, Effect.timeoutOption(RESUME_HOST_CHECK_LIMIT));
    }
    const plan = yield* planFrom(Option.some(connectionRouteId(lease.prepared.target)));
    return yield* connectBeside(lease, plan.entry, plan.options, (next) =>
      setup.record(next).pipe(Effect.andThen(SubscriptionRef.set(progress, Option.some(next)))),
    );
  });
  const makeReplacementReports = Effect.map(
    SubscriptionRef.make(Option.none<ConnectionDriver.ConnectionDriverProgress>()),
    (progress) => ({ setup: new EstablishmentProgress(), progress }),
  );
  // Uninterruptible: an interrupt between taking the fiber and closing its
  // scope would leave a connected session that nothing owns.
  const closeReplacement = (running: Replacement) =>
    Fiber.interrupt(running).pipe(
      Effect.andThen(Fiber.await(running)),
      Effect.flatMap((exit) =>
        Exit.isSuccess(exit) ? Scope.close(exit.value.scope, Exit.void) : Effect.void,
      ),
      Effect.uninterruptible,
    );
  // Closing a socket mid-handshake can take a second. Once the live socket answers,
  // let its attempt own that cleanup without holding up the resume probe.
  const cancelLosingReplacement = Effect.gen(function* () {
    const losing = replacement;
    if (losing === undefined || upgradeConnected()) return;
    replacement = undefined;
    yield* closeReplacement(losing.fiber).pipe(
      Effect.forkScoped({ startImmediately: true, uninterruptible: true }),
    );
  }).pipe(Effect.uninterruptible);
  const keepOrClearLease = Effect.suspend(() => (replacementReady ? Effect.void : clearLease));
  const dropReplacement = Effect.suspend(() => {
    const running = replacement;
    // A lease kept for a handover that will not happen is cleared with it.
    const kept = replacementReady;
    replacement = undefined;
    replacementReady = false;
    return (running === undefined ? Effect.void : closeReplacement(running.fiber)).pipe(
      Effect.andThen(kept ? clearLease : Effect.void),
    );
  }).pipe(Effect.uninterruptible);

  /** Connects a better route beside the live session, which ends only once the route works. */
  const upgradeTo = (lease: ConnectedLease, routeId: string) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const dial = yield* connectBeside(
          lease,
          yield* Ref.get(currentEntry),
          { onlyRouteId: routeId },
          () => Effect.void,
        ).pipe(
          Effect.map((established) => ({ ...established, upgraded: true })),
          Effect.interruptible,
          Effect.forkIn(supervisorScope),
        );
        const superseded = SubscriptionRef.changes(state).pipe(
          Stream.filter((current) => !awaitsUpgrade(lease, current)),
          Stream.runHead,
        );
        yield* restore(
          Effect.raceAllFirst([
            Fiber.await(dial),
            superseded,
            Deferred.await(upgradesWithdrawn),
          ]).pipe(Effect.timeoutOption(Duration.sum(establishmentTimeout, synchronizationTimeout))),
        ).pipe(Effect.onInterrupt(() => closeReplacement(dial)));
        const reports = yield* makeReplacementReports;
        const live = yield* isLiveLease(lease);
        const wanted = awaitsUpgrade(lease, yield* SubscriptionRef.get(state));
        const exit = dial.pollUnsafe();
        const connected = exit !== undefined && Exit.isSuccess(exit);
        // A replacement that is still dialing gives way, since this route has connected.
        const pending = replacement;
        if (wanted && connected && pending?.fiber.pollUnsafe() === undefined) {
          replacement = { fiber: dial, ...reports };
          if (pending !== undefined) {
            yield* closeReplacement(pending.fiber).pipe(
              Effect.forkIn(supervisorScope, { startImmediately: true }),
            );
          }
          return yield* signal({ _tag: "BetterRouteAvailable", routeId });
        }
        yield* closeReplacement(dial);
        if (live && !connected) yield* coolDownRoute(routeId);
      }),
    );
  const upgradeConnected = () => {
    const exit = replacement?.fiber.pollUnsafe();
    return exit !== undefined && Exit.isSuccess(exit) && exit.value.upgraded === true;
  };
  const upgradeTakesOver = Effect.fnUntraced(function* (routeId: string) {
    if (!upgradeConnected()) return false;
    if (yield* isUsableRoute(routeId)) return true;
    yield* dropReplacement;
    return false;
  });
  // A replacement and a better route that is still connecting carry the session's credential.
  const withdrawReplacement = Effect.suspend(() => {
    upgradable = undefined;
    const withdrawn = upgradesWithdrawn;
    upgradesWithdrawn = Deferred.makeUnsafe();
    return Deferred.succeed(withdrawn, undefined).pipe(Effect.andThen(dropReplacement));
  });

  let wokeDuringSetup = false;
  const waitForEstablishmentInterrupt = Effect.fnUntraced(function* (ignoreOffline: boolean) {
    // A primary attempt keeps running through an offline report, so the
    // network returning restarts it in case it stalled meanwhile.
    let deviceOffline = (yield* connectivity.status) === "offline";
    for (;;) {
      const next = yield* Queue.take(signals);
      if (upgradable !== undefined && mayOpenBetterRoute(next)) {
        yield* restartBetterRouteCheck(upgradable);
      }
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
        case "BetterRouteAvailable":
          if (yield* upgradeTakesOver(next.routeId)) return true;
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
          break;
        case "Wakeup":
          // An attempt that ran into a long suspension is likely stuck.
          if (next.reason === "application-active-long") {
            return true;
          }
          // Let a slow setup finish. If it fails on the old path, remember the wake it consumed.
          if (ConnectionWakeups.resetsRetryBackoff(next.reason)) {
            wokeDuringSetup = true;
          }
          if (next.reason === "credentials-changed" && usesRelay) {
            yield* logManagedRelayAccountChange;
            yield* withdrawReplacement;
            return false;
          }
          // Otherwise it would wait out a silent address before it tried that route again.
          if (next.reason === "credentials-loaded" && missedAccount) return true;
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
      yield* withdrawReplacement;
      return "end" as const;
    }
    if (next._tag === "BetterRouteAvailable") {
      if (!(yield* upgradeTakesOver(next.routeId))) return undefined;
      replacementReady = true;
      return "reset" as const;
    }
    // Only a session that signed in through T3 Connect holds the old account's credential. A
    // learned direct route does too.
    if (
      next._tag === "Wakeup" &&
      next.reason === "credentials-changed" &&
      (isRelayLease(lease) ||
        signsInThroughConnect(
          (yield* currentRoutes).find(
            (route) => connectionRouteId(route.target) === connectionRouteId(lease.prepared.target),
          ),
        ))
    ) {
      yield* logManagedRelayAccountChange;
      yield* withdrawReplacement;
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

  const isResume = (signal: ConnectedLeaseSignal) =>
    signal._tag === "Wakeup" &&
    (signal.reason === "application-active-probe" || signal.reason === "application-active-long");

  const isNetworkChange = (signal: ConnectedLeaseSignal) =>
    signal._tag === "Wakeup" && signal.reason === "network-changed";

  const mayOpenBetterRoute = (signal: ConnectedLeaseSignal) =>
    (signal._tag === "NetworkChanged" && signal.network !== "offline") ||
    (signal._tag === "Wakeup" && ConnectionWakeups.resetsRetryBackoff(signal.reason));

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
        // After a long suspension the data on screen is stale, so a slow
        // answer reconnects as quickly as a missing one, even on a remote
        // route where a reconnect takes longer than the wait it replaces.
        if (next.reason === "application-active-long") {
          return LONG_RESUME_PROBE_TIMEOUT;
        }
        if (next.reason !== "application-active-probe" && next.reason !== "network-changed") {
          return undefined;
        }
        // Only loopback and LAN answer within 3 seconds reliably. A tailnet
        // over DERP, a VPN, or the relay can spike past it on a live socket;
        // a dead one is still caught early by the silent socket check.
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
  // delivers nothing, as when iOS kills a suspended socket without a close
  // event, and "alive" once the socket delivers a frame. A slow or
  // unreachable host never ends it.
  const awaitSilentSocket = Effect.fn("EnvironmentSupervisor.awaitSilentSocket")(function* (
    lease: ConnectedLease,
    routeKind: ConnectionRouteKind | undefined,
    longResume: boolean,
  ) {
    const startedAt = yield* Clock.monotonicTimeNanos;
    yield* Effect.sleep(SILENT_SOCKET_CHECK_AFTER);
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
    const hostAnswersWhileSilent = Effect.gen(function* () {
      // A radio still waking up or a stale pooled connection can fail one check.
      let checkedAt = yield* Clock.monotonicTimeNanos;
      while ((yield* checkLiveHost(lease.prepared)) !== "answered") {
        yield* Effect.sleep(SILENT_SOCKET_RECHECK_EVERY);
        checkedAt = yield* Clock.monotonicTimeNanos;
      }
      if (!answersQuickly(routeKind) && !longResume) {
        const answeredAt = yield* Clock.monotonicTimeNanos;
        const scaled =
          REMOTE_SILENT_SOCKET_MIN_NANOS +
          REMOTE_SILENT_SOCKET_HOST_CHECKS * (answeredAt - checkedAt);
        const silentAfter =
          scaled < REMOTE_SILENT_SOCKET_MAX_NANOS ? scaled : REMOTE_SILENT_SOCKET_MAX_NANOS;
        const remaining = silentAfter - (answeredAt - startedAt);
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
  const monitorConnectedLease = Effect.fnUntraced(function* (lease: ConnectedLease) {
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
    // Skip idle ticks. Keep the same sampling times so a request must still
    // span two checks without an inbound frame before we probe.
    const requestUnanswered = Effect.gen(function* () {
      let awaitingAtFrames: number | undefined;
      for (;;) {
        let delay = UNANSWERED_REQUEST_CHECK_NANOS;
        if (awaitingAtFrames === undefined && lease.session.awaitRequest !== undefined) {
          const parkedAt = yield* Clock.monotonicTimeNanos;
          yield* lease.session.awaitRequest;
          delay -= ((yield* Clock.monotonicTimeNanos) - parkedAt) % UNANSWERED_REQUEST_CHECK_NANOS;
        }
        yield* Effect.sleep(Duration.nanos(delay));
        const frames = yield* lease.session.inboundFrames;
        if (awaitingAtFrames === frames) {
          return { _tag: "RequestUnanswered" } as const;
        }
        awaitingAtFrames = (yield* lease.session.awaitingReply) ? frames : undefined;
      }
    });
    for (;;) {
      const next: ConnectedLeaseSignal = yield* Effect.raceFirst(takeSignal, requestUnanswered);
      const end = yield* connectedLeaseEnd(next, lease);
      if (end !== undefined) {
        return end === "reset";
      }
      if (mayOpenBetterRoute(next)) yield* restartBetterRouteCheck(lease);
      const probeTimeout = probeTimeoutFor(next, routeKind);
      if (probeTimeout === undefined) {
        continue;
      }
      yield* Ref.set(probeUnanswered, true);
      // Scoped to the attempt, so a monitor that ends the attempt does not wait
      // the second a dead socket takes to acknowledge the probe's interrupt.
      let probe = yield* Effect.forkScoped(lease.session.probe);
      // A busy server can miss one foreground probe while the socket is still
      // healthy, so the first miss asks again and only the follow-up's miss
      // replaces the session.
      let toleratesMiss = isForegroundProbe(next);
      let silentSocket: Fiber.Fiber<"silent" | "alive"> | undefined;
      // A signal during a running check, such as a network change that kills
      // the socket, needs a fresh check only if the running one sees a frame.
      let recheck = false;
      let longResume = isLongResume(next);
      let resuming = isResume(next);
      const startSilentSocketCheck = Effect.gen(function* () {
        silentSocket = yield* Effect.forkChild(awaitSilentSocket(lease, routeKind, longResume));
        recheck = false;
      });
      // The web and desktop foreground probe allows a busy host 15 seconds,
      // and a busy host can answer a fresh request before a queued probe.
      const armSilentSocketCheck = Effect.fnUntraced(function* (signal: ConnectedLeaseSignal) {
        if (isForegroundProbe(signal)) return;
        if (silentSocket !== undefined) {
          recheck = true;
          return;
        }
        yield* startSilentSocketCheck;
      });
      yield* armSilentSocketCheck(next);
      let replacementDue: Fiber.Fiber<void> | undefined;
      let failedReplacements = 0;
      let leftNetwork = false;
      const startReplacement = Effect.gen(function* () {
        if (replacementDue !== undefined) yield* Fiber.interrupt(replacementDue);
        replacementDue = undefined;
        // A better route connected meanwhile and takes over instead.
        if (replacement !== undefined || (yield* restsWhileClosed)) return;
        const reports = yield* makeReplacementReports;
        const fiber = yield* connectReplacement(lease, reports, leftNetwork).pipe(
          Effect.forkIn(supervisorScope),
        );
        replacement = { fiber, ...reports };
      });
      const armReplacement = Effect.fnUntraced(function* (signal: ConnectedLeaseSignal) {
        if (!isNetworkChange(signal) && !isResume(signal)) return;
        leftNetwork ||= isNetworkChange(signal);
        // One that began on the old network or before a long suspension is likely stuck.
        if (isNetworkChange(signal) || isLongResume(signal)) yield* cancelLosingReplacement;
        // The socket most likely went with its network, so its answer is not worth a wait.
        if (leftNetwork) return yield* startReplacement;
        if (replacement !== undefined || replacementDue !== undefined) return;
        replacementDue = yield* Effect.forkChild(Effect.sleep(RESUME_REPLACEMENT_AFTER));
      });
      yield* armReplacement(next);
      const stopSilentSocketCheck = Effect.suspend(() =>
        silentSocket ? Fiber.interrupt(silentSocket) : Effect.void,
      );
      let longResumeStartedAt = yield* Clock.monotonicTimeNanos;
      let deadline = longResumeStartedAt + Duration.toNanosUnsafe(probeTimeout);
      for (;;) {
        const remaining = deadline - (yield* Clock.monotonicTimeNanos);
        const awaited = replacement;
        const probeEvent = yield* Effect.raceAllFirst([
          Fiber.await(probe).pipe(
            Effect.map((exit) => ({ _tag: "ProbeCompleted" as const, exit })),
          ),
          takeSignal.pipe(Effect.map((signal) => ({ _tag: "Signal" as const, signal }))),
          Effect.sleep(Duration.nanos(remaining > 0n ? remaining : 0n)).pipe(
            Effect.as({ _tag: "TimedOut" as const }),
          ),
          (silentSocket ? Fiber.join(silentSocket) : Effect.never).pipe(
            Effect.map((check) =>
              check === "silent"
                ? { _tag: "SocketSilent" as const }
                : { _tag: "SocketAlive" as const },
            ),
          ),
          (replacementDue ? Fiber.join(replacementDue) : Effect.never).pipe(
            Effect.as({ _tag: "ReplacementDue" as const }),
          ),
          (awaited ? Fiber.await(awaited.fiber) : Effect.never).pipe(
            Effect.map((exit) => ({ _tag: "ReplacementEnded" as const, exit })),
          ),
        ]);
        if (probeEvent._tag === "ReplacementDue") {
          yield* startReplacement;
          continue;
        }
        if (probeEvent._tag === "ReplacementEnded") {
          // A better route took its place.
          if (replacement !== awaited) continue;
          if (Exit.isSuccess(probeEvent.exit)) {
            yield* stopSilentSocketCheck;
            replacementReady = true;
            return true;
          }
          // A replacement that fails decides nothing: the probe still does.
          replacement = undefined;
          const failure = probeEvent.exit.cause.reasons.find(Cause.isFailReason)?.error.error;
          if (failure?._tag === "ConnectionTransientError") {
            replacementDue = yield* Effect.forkChild(
              Effect.sleep(REPLACEMENT_RETRY_DELAY_MS * 2 ** failedReplacements),
            );
            failedReplacements += 1;
          }
          continue;
        }
        if (probeEvent._tag === "SocketAlive") {
          silentSocket = undefined;
          if (replacementDue !== undefined) {
            yield* Fiber.interrupt(replacementDue);
            replacementDue = undefined;
          }
          yield* cancelLosingReplacement;
          // A frame shows the socket still works, so its probe gets the usual resume time.
          if (longResume) {
            const aliveDeadline =
              longResumeStartedAt + Duration.toNanosUnsafe(QUICK_CONNECTION_PROBE_TIMEOUT);
            if (aliveDeadline > deadline) deadline = aliveDeadline;
          }
          if (recheck) yield* startSilentSocketCheck;
          continue;
        }
        if (probeEvent._tag === "SocketSilent") {
          // The host is reachable, so replace the socket at once, even while
          // the network reports offline.
          yield* stopSilentSocketCheck;
          return true;
        }
        if (probeEvent._tag === "TimedOut") {
          if (toleratesMiss) {
            toleratesMiss = false;
            yield* Fiber.interrupt(probe);
            probe = yield* Effect.forkScoped(lease.session.probe);
            deadline = (yield* Clock.monotonicTimeNanos) + Duration.toNanosUnsafe(probeTimeout);
            continue;
          }
          yield* stopSilentSocketCheck;
          // A long suspension leaves the socket suspect even when the network
          // reports offline, so it is replaced like a silent one.
          if (longResume) return true;
          return yield* new ConnectionTransientError({
            reason: "timeout",
            ...translatableDetail(
              msg`${{ host: target.label }} did not respond to a connection health check.`,
            ),
          });
        }
        if (probeEvent._tag === "ProbeCompleted") {
          if (silentSocket) yield* Fiber.interrupt(silentSocket);
          if (Exit.isSuccess(probeEvent.exit)) {
            yield* Ref.set(probeUnanswered, false);
            yield* cancelLosingReplacement;
            if (resuming) yield* confirmResume;
          }
          yield* probeEvent.exit;
          break;
        }
        const endDuringProbe = yield* connectedLeaseEnd(probeEvent.signal, lease);
        if (endDuringProbe !== undefined) {
          yield* stopSilentSocketCheck;
          return endDuringProbe === "reset";
        }
        if (mayOpenBetterRoute(probeEvent.signal)) yield* restartBetterRouteCheck(lease);
        resuming ||= isResume(probeEvent.signal);
        const signalTimeout = probeTimeoutFor(probeEvent.signal, routeKind);
        if (signalTimeout !== undefined) {
          // A retry or network signal wants a definite answer, even when its
          // own deadline lands after the foreground one.
          if (!isForegroundProbe(probeEvent.signal)) toleratesMiss = false;
          if (isLongResume(probeEvent.signal) && !longResume) {
            longResume = true;
            longResumeStartedAt = yield* Clock.monotonicTimeNanos;
          }
          yield* armSilentSocketCheck(probeEvent.signal);
          yield* armReplacement(probeEvent.signal);
          const signalDeadline =
            (yield* Clock.monotonicTimeNanos) + Duration.toNanosUnsafe(signalTimeout);
          if (signalDeadline < deadline) deadline = signalDeadline;
        }
      }
    }
  });

  // Advanced as a session goes live and kept across loop restarts, so no two sessions share one.
  let generation = 0;
  let lostHost: LostHost | undefined;
  const runAttempt = Effect.fnUntraced(function* (
    attempt: number,
    nextGeneration: number,
    lastFailure: ConnectionAttemptError | null,
    pendingRetry: Option.Option<PendingRetryTrace>,
    ignoreOffline: boolean,
    retryDueAt: number | undefined,
  ) {
    const ledWithLastRoute = Option.isSome(yield* Ref.get(lastRouteId));
    const pending = replacement;
    const seamless = replacementReady;
    if (pending !== undefined) {
      yield* Effect.addFinalizer(() => closeReplacement(pending.fiber));
      replacement = undefined;
      replacementReady = false;
    }
    // One that already failed decides nothing, so this attempt connects afresh.
    const pendingExit = pending?.fiber.pollUnsafe();
    const adopting = pendingExit !== undefined && Exit.isFailure(pendingExit) ? undefined : pending;
    if (!seamless) {
      yield* setLease(prepared, Option.none());
      if (adopting !== undefined) {
        yield* setState(
          connectingState(yield* Ref.get(intent), nextGeneration, attempt, lastFailure),
        );
      }
    }
    const setupProgress = adopting?.setup ?? new EstablishmentProgress();
    const connecting = Effect.exit(
      adopting !== undefined
        ? Fiber.join(adopting.fiber)
        : establishTracedConnection(
            attempt,
            nextGeneration,
            lastFailure,
            pendingRetry,
            setupProgress,
          ),
    ).pipe(
      Effect.map((exit): EstablishmentEvent => ({
        _tag: "Completed",
        exit,
      })),
    );
    // A race waits for its losers, and a stalled socket takes a second to close. In its own
    // fiber an early try closes with the attempt's scope, which the scheduled retry does not await.
    const earlyTry =
      retryDueAt === undefined ? undefined : yield* connecting.pipe(Effect.forkScoped);
    const establishment = yield* Effect.raceAllFirst([
      earlyTry === undefined ? connecting : Fiber.join(earlyTry),
      waitForEstablishmentInterrupt(ignoreOffline).pipe(
        Effect.map((resetRetry): EstablishmentEvent => ({
          _tag: "Interrupted",
          resetRetry,
        })),
      ),
      // An early try can stall in a proxy that is still starting, so the scheduled retry replaces it.
      retryDueAt === undefined
        ? Effect.never
        : Effect.sleep(Math.max(0, retryDueAt - nowMs())).pipe(
            Effect.as<EstablishmentEvent>({ _tag: "RetryDue" }),
          ),
      // Ends with the race, so a late update cannot overwrite what follows it.
      adopting !== undefined && !seamless
        ? SubscriptionRef.changes(adopting.progress).pipe(
            Stream.runForEach((progress) =>
              Option.isSome(progress)
                ? reportProgress(attempt, nextGeneration, lastFailure, progress.value)
                : Effect.void,
            ),
            Effect.andThen(Effect.never),
          )
        : Effect.never,
      // Each route may use the full setup time before the next is tried, and
      // each route that reaches synchronizing adds its own snapshot budget, so
      // a route that fails late does not eat the next route's time.
      Effect.gen(function* () {
        const routes = connectionRoutes(yield* Ref.get(currentEntry));
        const setup = Duration.toNanosUnsafe(Duration.times(establishmentTimeout, routes.length));
        // The desktop bounds SSH preparation, which may download a server
        // release, so for SSH-only entries the clock stops while preparing.
        const pausesWhilePreparing = routes.every((route) => connectionRouteKind(route) === "ssh");
        const preparing = (expected: boolean) =>
          SubscriptionRef.changes(state).pipe(
            Stream.filter((current) => (current.stage === "preparing") === expected),
            Stream.runHead,
          );
        let spent = 0n;
        while (true) {
          if (pausesWhilePreparing) yield* preparing(false);
          const synchronized = BigInt(setupProgress.synchronizedRoutes);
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

    if (establishment._tag !== "Completed") earlyTry?.interruptUnsafe();
    if (establishment._tag === "RetryDue") {
      return {
        _tag: "Interrupted",
        established: false,
        stable: false,
        resetRetry: false,
        retryDue: true,
      } satisfies AttemptOutcome;
    }
    // A stalled SSH setup can consume the whole budget on every retry. Give
    // the other routes a turn, then restore saved order if they fail too.
    const preparing = setupProgress.preparingTarget;
    const stalledId =
      establishment._tag === "TimedOut" && preparing?._tag === "SshConnectionTarget"
        ? connectionRouteId(preparing)
        : undefined;
    if (stalledId !== undefined && !stalledSshRouteIds.has(stalledId)) {
      stalledSshRouteIds.add(stalledId);
    } else {
      stalledSshRouteIds.clear();
    }

    if (establishment._tag === "Interrupted") {
      return {
        _tag: "Interrupted",
        established: false,
        stable: false,
        resetRetry: establishment.resetRetry,
      } satisfies AttemptOutcome;
    }
    if (establishment._tag === "TimedOut") {
      // A learned direct route needs T3 Connect only to sign in, before its socket opens.
      const waitedOnConnect =
        preparing === undefined
          ? setupProgress.preparedTarget?._tag === "RelayConnectionTarget"
          : signsInThroughConnect(
              (yield* currentRoutes).find(
                (route) => connectionRouteId(route.target) === connectionRouteId(preparing),
              ),
            );
      return {
        _tag: "Failure",
        established: false,
        stable: false,
        failure: {
          error: new ConnectionTransientError({
            reason: "timeout",
            ...(waitedOnConnect
              ? translatableDetail(setupTimeout, RELAY_TIMEOUT_HINT)
              : translatableDetail(setupTimeout)),
          }),
          attemptSpan: Option.none(),
        },
      } satisfies AttemptOutcome;
    }
    if (Exit.isFailure(establishment.exit)) {
      yield* logUnexpectedFailure("attempt", establishment.exit.cause);
      return failureFromCause(target, establishment.exit.cause, false, false);
    }

    const active = establishment.exit.value;
    const currentIntent = yield* Ref.get(intent);
    if (!currentIntent.desired || (currentIntent.network === "offline" && !ignoreOffline)) {
      return {
        _tag: "Interrupted",
        established: false,
        stable: false,
        resetRetry: false,
      } satisfies AttemptOutcome;
    }

    const activeRouteId = connectionRouteId(active.lease.prepared.target);
    // The route list can change while a replacement connects. Dial again at once, keeping
    // this attempt's decision to ignore an offline report.
    if (adopting !== undefined && !(yield* isUsableRoute(activeRouteId))) {
      return {
        _tag: "Interrupted",
        established: false,
        stable: false,
        resetRetry: ignoreOffline,
      } satisfies AttemptOutcome;
    }

    const routes = yield* currentRoutes;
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
    lostHost = undefined;
    upgradable = connectedLease;
    yield* Ref.set(activeLease, Option.some(connectedLease));
    yield* setLease(prepared, Option.some(connectedLease.prepared));
    yield* setLease(session, Option.some(connectedLease.session));
    yield* setLease(openingSession, Option.none());
    if (learner !== undefined) {
      yield* learner.subscribe.pipe(Effect.forkScoped);
    }
    if (options?.followLabel !== undefined) {
      yield* followServerLabel(options.followLabel, connectedLease).pipe(Effect.forkScoped);
    }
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
    yield* Ref.set(lastRouteId, Option.some(activeRouteId));
    if (options?.rememberConnectedRoute !== undefined) {
      yield* options.rememberConnectedRoute(activeRouteId).pipe(Effect.forkIn(supervisorScope));
    }
    if (ledWithLastRoute && active.upgraded !== true) {
      yield* requestBetterRouteCheck(connectedLease);
    }

    const connectedExit = yield* Effect.raceFirst(
      connectedLease.session.closed.pipe(
        Effect.mapError((error): TracedAttemptFailure => ({
          error,
          attemptSpan: active.attemptSpan,
        })),
      ),
      monitorConnectedLease(connectedLease).pipe(
        Effect.mapError((error): TracedAttemptFailure => ({
          error,
          attemptSpan: active.attemptSpan,
        })),
      ),
    ).pipe(Effect.exit);
    const connectedForMs = (yield* Clock.currentTimeMillis) - connectedAt;
    const stable = connectedForMs >= BACKOFF_RESET_AFTER_MS;
    if (Exit.isSuccess(connectedExit)) {
      return {
        _tag: "Interrupted",
        established: true,
        stable,
        resetRetry: connectedExit.value,
      } satisfies AttemptOutcome;
    }
    if (stable) {
      const lostAt = nowMs();
      lostHost = { prepared: connectedLease.prepared, lostAt, earlyTries: 0, nextCheckAt: lostAt };
    }
    // A route that opens and drops before stabilizing should yield to a healthy
    // fallback rather than trapping the client in a flapping loop.
    if (!stable && routes.length > 1 && (active.upgraded === true || attempt >= 2)) {
      yield* coolDownRoute(activeRouteId);
    }
    yield* logUnexpectedFailure("attempt", connectedExit.cause);
    const outcome = failureFromCause(target, connectedExit.cause, true, stable);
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
  }, Effect.ensuring(keepOrClearLease));

  const watchHostReturn = Effect.fnUntraced(function* (lost: LostHost, retryAt: number) {
    const routeId = connectionRouteId(lost.prepared.target);
    const expires = lost.lostAt + HOST_RETURN_WATCH_MS;
    for (;;) {
      const every =
        nowMs() - lost.lostAt < HOST_RETURN_QUICK_CHECKS_MS
          ? HOST_RETURN_QUICK_CHECK_EVERY_MS
          : HOST_RETURN_CHECK_EVERY_MS;
      const next = Math.max(nowMs(), lost.nextCheckAt) + every * (0.75 + (yield* Random.next) / 4);
      // The scheduled retry will check the host itself. Leave room for the answer and jitter.
      if (next + 2 * HOST_RETURN_CONNECT_SPREAD_MS >= retryAt) return yield* Effect.never;
      yield* Effect.sleep(next - nowMs());
      if (unusedSinceMs !== null || nowMs() >= expires || !(yield* isUsableRoute(routeId))) {
        lostHost = undefined;
        return yield* Effect.never;
      }
      const check = yield* driver
        .checkHost(lost.prepared)
        .pipe(
          Effect.withTracerEnabled(false),
          Effect.timeoutOption(Math.max(0, Math.min(every, expires - nowMs()))),
        );
      if (Option.contains(check, "rate-limited")) {
        lostHost = undefined;
        return yield* Effect.never;
      }
      if (Option.contains(check, "answered") && unusedSinceMs === null) {
        yield* Effect.sleep(HOST_RETURN_CONNECT_SPREAD_MS * (yield* Random.next));
        lost.nextCheckAt = nowMs() + HOST_RETURN_RETRY_GAP_MS * 2 ** lost.earlyTries;
        lost.earlyTries += 1;
        return "returned" as const;
      }
    }
  });

  const nextSignal = Queue.take(signals).pipe(
    Effect.repeat({ while: (next) => next._tag === "BetterRouteAvailable" }),
    Effect.map(
      (next) => next._tag === "Wakeup" && ConnectionWakeups.resetsRetryBackoff(next.reason),
    ),
  );

  const waitForSignal = dropReplacement.pipe(Effect.andThen(nextSignal));

  const waitForRetrySignal = Effect.fnUntraced(function* (delayMs: number, lost?: LostHost) {
    yield* dropReplacement;
    const wake =
      lost === undefined
        ? nextSignal
        : Effect.raceFirst(
            nextSignal,
            watchHostReturn(lost, nowMs() + delayMs).pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                (cause) =>
                  logUnexpectedFailure("host check", cause).pipe(Effect.andThen(Effect.never)),
              ),
            ),
          );
    return yield* wake.pipe(
      Effect.timeoutOrElse({ duration: delayMs, orElse: () => Effect.succeed(false) }),
    );
  });

  const run = Effect.fnUntraced(function* () {
    let failureCount = 0;
    // Approval waits count as attempts but not toward backoff, so a later outage starts low.
    let backoffFailures = 0;
    let retryAfterWake = false;
    let approvalWaits = 0;
    let latestFailure: ConnectionAttemptError | null = null;
    let pendingRetry = Option.none<PendingRetryTrace>();
    let interruptedRetryAt: number | undefined;
    const resetRetryLadder = () => {
      interruptedRetryAt = undefined;
      stalledSshRouteIds.clear();
      failureCount = 0;
      backoffFailures = 0;
      retryAfterWake = false;
      approvalWaits = 0;
      pendingRetry = Option.none();
    };
    let replacing = false;

    for (;;) {
      const retryRequested = yield* Ref.getAndSet(resetRetryState, false);
      if (retryRequested) {
        resetRetryLadder();
        latestFailure = null;
      }
      const currentIntent = yield* Ref.get(intent);
      if (!currentIntent.desired) {
        resetRetryLadder();
        latestFailure = null;
        yield* clearLease;
        yield* setState(availableState(currentIntent, generation));
        yield* waitForSignal;
        continue;
      }
      // The platform's offline report can stay wrong after the network is back,
      // so an explicit retry still tries instead of waiting for it to change.
      const ignoreOffline = replacing || retryRequested;
      if (currentIntent.network === "offline" && !ignoreOffline) {
        yield* clearLease;
        yield* setState(offlineState(currentIntent, generation, failureCount + 1, latestFailure));
        const applicationActivated = yield* waitForSignal;
        if (applicationActivated) {
          resetRetryLadder();
        }
        continue;
      }

      // The return to a closed app is a wakeup, which connects at once. Retries wait too:
      // nobody can ask for one in a closed app, so they are automatic. A move to a better route
      // goes on, since its live session waits for the replacement.
      if (replacement === undefined && (yield* restsWhileClosed)) {
        // Only the attempt that would follow now may ignore an offline report.
        replacing = false;
        if (currentIntent.network === "offline") continue;
        resetRetryLadder();
        yield* withdrawReplacement;
        yield* clearLease;
        yield* setState(connectingState(currentIntent, generation, 1, latestFailure));
        yield* waitForSignal;
        continue;
      }

      const attempt = failureCount + 1;
      const nextGeneration = generation + 1;
      wokeDuringSetup = false;
      missedAccount = false;
      const outcome: AttemptOutcome = yield* Effect.acquireUseRelease(
        Scope.make(),
        (scope) =>
          runAttempt(
            attempt,
            nextGeneration,
            latestFailure,
            pendingRetry,
            ignoreOffline,
            interruptedRetryAt,
          ).pipe(
            Scope.provide(scope),
            Effect.catchCause((cause) =>
              logUnexpectedFailure("attempt", cause).pipe(
                Effect.as(failureFromCause(target, cause, generation === nextGeneration, false)),
              ),
            ),
          ),
        (scope, exit) => {
          const close = Scope.close(scope, exit).pipe(
            Effect.catchCause((cause) => logUnexpectedFailure("release", cause)),
          );
          // A dead socket takes a second to close, and its replacement need not wait for it.
          // Await on shutdown/interrupt so teardown never resolves with a socket still open.
          const replaced =
            Exit.isSuccess(exit) &&
            (replacement !== undefined ||
              (exit.value._tag === "Interrupted" && exit.value.retryDue === true));
          return !replaced
            ? close
            : close.pipe(Effect.forkDetach({ uninterruptible: true }), Effect.asVoid);
        },
      );
      replacing = false;
      const failedProbe = yield* Ref.getAndSet(probeUnanswered, false);
      if (backgroundWorkChanged) {
        backgroundWorkChanged = false;
        resetRetryLadder();
      }
      const scheduledRetryAt = interruptedRetryAt;
      interruptedRetryAt = undefined;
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
      // A failed early try must not delay recovery, so the retry it came before keeps its time.
      const resumesRetryAt =
        outcome.established || error.reason === "approval-pending" ? undefined : scheduledRetryAt;
      if (resumesRetryAt === undefined) failureCount += 1;
      if (error.reason === "approval-pending") approvalWaits += 1;
      const awaitingApproval =
        error.reason === "approval-pending" && approvalWaits <= APPROVAL_PENDING_FAST_RETRIES;
      if (!awaitingApproval && resumesRetryAt === undefined) backoffFailures += 1;
      // Use the first jittered delay once without resetting the ladder. Even a wake during
      // every failed attempt must leave a full backoff between accelerated retries.
      retryAfterWake =
        wokeDuringSetup &&
        !outcome.established &&
        !retryAfterWake &&
        backoffFailures > 1 &&
        error.httpStatus === undefined &&
        (error.reason === "network" || error.reason === "transport" || error.reason === "timeout");
      let delayMs = awaitingApproval
        ? APPROVAL_PENDING_RETRY_DELAY_MS
        : firstLoss
          ? Math.round(SESSION_LOSS_RETRY_DELAY_MS * (0.5 + (yield* Random.next) / 2))
          : error.reason === "approval-pending"
            ? Math.max(
                APPROVAL_PENDING_RETRY_DELAY_MS,
                retryDelayMs(backoffFailures - 1, yield* Random.next),
              )
            : retryDelayMs(retryAfterWake ? 0 : backoffFailures - 1, yield* Random.next);
      if (resumesRetryAt !== undefined) {
        const remaining = Math.max(0, resumesRetryAt - nowMs());
        delayMs = retryAfterWake ? Math.min(delayMs, remaining) : remaining;
      }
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
      const retryAt = nowMs() + delayMs;
      const wake = yield* waitForRetrySignal(delayMs, hostMayReturn(error) ? lostHost : undefined);
      if (wake === "returned") {
        interruptedRetryAt = retryAt;
      } else if (wake) {
        resetRetryLadder();
      }
    }
  });

  // Registered before the fibers below so closing the scope interrupts them first.
  // A loop still running when the queue shuts down would report that as a failure.
  yield* Effect.addFinalizer(() =>
    Queue.shutdown(signals).pipe(
      Effect.andThen(dropReplacement),
      Effect.andThen(clearLease),
      Effect.andThen(Deferred.succeed(closed, undefined)),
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
    (self) => Effect.forkScoped(self),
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
        // A suspended app can miss a network change, and rotated credentials can
        // make a previously refused route ready again.
        (reason === "network-changed" ||
        reason === "credentials-loaded" ||
        reason === "credentials-changed" ||
        reason === "application-active-probe" ||
        reason === "application-active-long"
          ? forgetSilentRoutes
          : Effect.void
        ).pipe(Effect.andThen(signal({ _tag: "Wakeup", reason }))),
      ),
    ),
  );
  yield* keepRunning(
    "better-route-checker",
    Queue.take(betterRouteChecks).pipe(
      Effect.flatMap((lease) =>
        checkBetterRoutes(lease).pipe(Effect.raceFirst(Deferred.await(betterRouteCheckOutdated))),
      ),
      Effect.forever,
    ),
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
    Effect.forkScoped,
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
    Effect.tap(() =>
      Effect.sync(() => {
        lostHost = undefined;
      }),
    ),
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

  const updateEntry = (next: ConnectionCatalogEntry) => Ref.set(currentEntry, next);

  return EnvironmentSupervisor.of({
    target,
    state,
    session,
    openingSession,
    prepared,
    connect,
    disconnect,
    retryNow,
    checkHttpOrigin,
    updateEntry,
    closed: Deferred.await(closed),
  });
});
