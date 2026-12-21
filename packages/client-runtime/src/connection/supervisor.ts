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
import * as FiberSet from "effect/FiberSet";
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
  entryWithLabel,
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
// After a long suspension pooled connections are often dead too, so the host
// check can hang with the socket. A replacement is cheaper than the wait.
const LONG_RESUME_PROBE_TIMEOUT = "1500 millis";
// A probe still unanswered this long checks the host with a fresh request. If
// the host answers while the socket stays silent, the socket is dead.
const SILENT_SOCKET_CHECK_AFTER = "500 millis";
const RESUME_PROBE_HEAD_START = "150 millis";
const PREFERRED_UPGRADE_TIMEOUT = "2 seconds";
const SILENT_SOCKET_RECHECK_EVERY = "1 second";
const FRAME_CHECK_EVERY = "100 millis";
// A request no frame has followed for this long checks the socket, which the
// ping timeout would otherwise leave stalled for 15 seconds or more.
const UNANSWERED_REQUEST_CHECK_NANOS = Duration.toNanosUnsafe("1 second");
// Off the LAN one lost packet can stall a live socket for a second, so a remote
// socket must stay silent this long, except after a long resume. It must end
// before QUICK_CONNECTION_PROBE_TIMEOUT so a resume replaces a silent socket
// instead of timing out.
const REMOTE_SILENT_SOCKET_AFTER = "2500 millis";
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
  | {
      readonly _tag: "BetterRouteAvailable";
      readonly generation: number;
      readonly routeId: string;
    };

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
    }
  | {
      readonly _tag: "Failure";
      readonly established: boolean;
      readonly stable: boolean;
      readonly failure: TracedAttemptFailure;
    };

interface EstablishedLease {
  readonly attemptSpan: Option.Option<Tracer.Span>;
  readonly lease: ConnectionDriver.EnvironmentConnectionLease;
  readonly moved?: boolean;
  readonly closed?: Fiber.Fiber<never, ConnectionAttemptError>;
}

// A session connecting or connected beside the live one. Whoever takes the
// fiber closes the scope.
type Replacement = Fiber.Fiber<
  EstablishedLease & {
    readonly scope: Scope.Closeable;
    readonly closed: Fiber.Fiber<never, ConnectionAttemptError>;
  },
  TracedAttemptFailure
>;

function replacementStatus(dial: Replacement | undefined) {
  if (!dial) return "absent";
  const exit = dial.pollUnsafe();
  if (exit === undefined) return "pending";
  return Exit.isFailure(exit) || exit.value.closed.pollUnsafe() ? "failed" : "ready";
}

type EstablishmentEvent =
  | {
      readonly _tag: "Completed";
      readonly exit: Exit.Exit<EstablishedLease, TracedAttemptFailure>;
    }
  | {
      readonly _tag: "Interrupted";
      readonly resetRetry: boolean;
      readonly redial?: PreparedConnection;
    }
  | { readonly _tag: "TimedOut" };

export interface EnvironmentSupervisorOptions {
  readonly initiallyDesired?: boolean;
  /** Route that connected last session; tried first on cold start in either route order. */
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
    /** A replacement can read ahead while the active session still owns all projections. */
    readonly replacementSession?: SubscriptionRef.SubscriptionRef<
      Option.Option<RpcSession.RpcSession>
    >;
    readonly prepared: SubscriptionRef.SubscriptionRef<Option.Option<PreparedConnection>>;
    readonly connect: Effect.Effect<void>;
    readonly disconnect: Effect.Effect<void>;
    readonly retryNow: Effect.Effect<void>;
    /** Verifies the live session's HTTP origin and switches to a ready alternate route if it stopped answering. */
    readonly checkHttpOrigin?: Effect.Effect<void>;
    readonly updateEntry?: (entry: ConnectionCatalogEntry) => Effect.Effect<void>;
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
  const relayRoute = connectionRoutes(entry).find(
    (route) => route.target._tag === "RelayConnectionTarget",
  );
  const setupTimeout = msg`${{ host: target.label }} did not respond during connection setup.`;
  const setupTimeoutDetail = relayRoute
    ? translatableDetail(setupTimeout, NETWORK_BLOCKING_HINT)
    : translatableDetail(setupTimeout);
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
  const resetRetryState = yield* Ref.make(false);
  const probeUnanswered = yield* Ref.make<{ readonly resume?: PreparedConnection } | undefined>(
    undefined,
  );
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
  const replacementSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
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
  const startupRouteId = yield* Ref.make(options?.initialPreferredRouteId ?? Option.none<string>());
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

  const attemptPlan = Effect.gen(function* () {
    const latest = yield* Ref.get(currentEntry);
    const routes = connectionRoutes(latest);
    const preferred = yield* Ref.getAndSet(preferredRouteId, Option.none());
    if (Option.isSome(preferred)) {
      const route = routes.find(
        (candidate) => connectionRouteId(candidate.target) === preferred.value,
      );
      if (route !== undefined) {
        return {
          entry: entryWithRoutes(latest, [
            route,
            ...routes.filter((candidate) => candidate !== route),
          ]),
          cooledDownRouteIds: undefined,
          priority: { routeId: preferred.value, preflighted: true },
        };
      }
    }
    const cooledDownRouteIds = yield* activeCooldownIds;
    const startup = yield* Ref.getAndSet(startupRouteId, Option.none());
    if (Option.isSome(startup)) {
      const route = routes.find(
        (candidate) =>
          connectionRouteId(candidate.target) === startup.value &&
          !(cooledDownRouteIds?.has(startup.value) ?? false),
      );
      if (route !== undefined) {
        return {
          entry:
            route === routes[0]
              ? latest
              : entryWithRoutes(latest, [
                  route,
                  ...routes.filter((candidate) => candidate !== route),
                ]),
          cooledDownRouteIds,
          priority: { routeId: startup.value, preflighted: false },
        };
      }
    }
    return { entry: latest, cooledDownRouteIds, priority: undefined };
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
        if (results[position] === "ready") routes.delete(id);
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
      generation: lease.generation,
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
      generation: lease.generation,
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

  const reportProgress = Effect.fnUntraced(function* (
    attempt: number,
    nextGeneration: number,
    lastFailure: ConnectionAttemptError | null,
    progress: ConnectionDriver.ConnectionDriverProgress,
  ) {
    if ("prepared" in progress) {
      yield* setLease(prepared, Option.some(progress.prepared));
      yield* setLease(
        openingSession,
        progress.stage === "synchronizing"
          ? Option.fromUndefinedOr(progress.session)
          : Option.none(),
      );
    } else {
      yield* setLease(openingSession, Option.none());
    }
    yield* setState(
      connectingState(yield* Ref.get(intent), nextGeneration, attempt, lastFailure, progress.stage),
    );
  });

  // Wakes can reset the backoff while the previous dial is still silent.
  let retryingSetup = false;
  let resumeAfterClose: PreparedConnection | undefined;
  const establishConnection = Effect.fnUntraced(function* (
    attempt: number,
    nextGeneration: number,
    lastFailure: ConnectionAttemptError | null,
    synchronizedRoutes: Ref.Ref<number>,
  ) {
    const plan = yield* attemptPlan;
    return yield* driver.connect(
      plan.entry,
      (progress) =>
        (progress.stage === "synchronizing"
          ? Ref.update(synchronizedRoutes, (count) => count + 1)
          : Effect.void
        ).pipe(Effect.andThen(reportProgress(attempt, nextGeneration, lastFailure, progress))),
      {
        ...(plan.cooledDownRouteIds === undefined
          ? {}
          : { cooledDownRouteIds: plan.cooledDownRouteIds }),
        ...(plan.priority === undefined ? {} : { priority: plan.priority }),
        retry: retryingSetup,
        ...(resumeAfterClose ? { replacing: resumeAfterClose } : {}),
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
    if (relayRoute) {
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
    synchronizedRoutes: Ref.Ref<number>,
  ) =>
    traceEstablishment(
      establishConnection(attempt, nextGeneration, lastFailure, synchronizedRoutes),
      attempt,
      nextGeneration,
      pendingRetry,
    );

  const supervisorScope = yield* Scope.Scope;
  const retiring = yield* FiberSet.make<void, never>();
  let finishHandover: Effect.Effect<void> | undefined;
  // Set while a resume probe is unanswered. The next attempt adopts it unless
  // the live socket answers first or the loop parks.
  let generation = 0;
  let lastLive: PreparedConnection | undefined;
  let replacement: Replacement | undefined;
  let fallbackRouteId: string | undefined;
  // Once the probe gives up, a ready replacement can take over without
  // publishing an intermediate disconnect.
  let replacementReady = false;
  // Counted apart from the attempt that adopts the replacement, so that attempt
  // still gives a route that reached synchronizing its snapshot budget.
  const replacementSynchronizedRoutes = yield* Ref.make(0);
  const connectReplacement = Effect.fnUntraced(function* (
    dialOptions: ConnectionDriver.ConnectionConnectOptions,
  ) {
    const latest = yield* Ref.get(currentEntry);
    const scope = yield* Scope.make();
    const cooledDownRouteIds = yield* activeCooldownIds;
    // Only read-ahead subscriptions see this socket until the old path fails.
    const dial = driver.connect(
      latest,
      Effect.fnUntraced(function* (progress) {
        if (dialOptions.replacing && progress.stage === "preparing") {
          fallbackRouteId = progress.routeId;
        }
        if (progress.stage !== "synchronizing")
          return yield* setLease(replacementSession, Option.none());
        yield* Ref.update(replacementSynchronizedRoutes, (count) => count + 1);
        const candidate = progress.session;
        if (!candidate) return;
        yield* Scope.addFinalizer(
          scope,
          SubscriptionRef.updateSome(replacementSession, (current) =>
            Option.getOrUndefined(current) === candidate
              ? Option.some(Option.none())
              : Option.none(),
          ),
        );
        yield* setLease(replacementSession, Option.some(candidate));
      }),
      {
        ...(cooledDownRouteIds === undefined ? {} : { cooledDownRouteIds }),
        ...dialOptions,
      },
    );
    return yield* traceEstablishment(dial, 1, generation + 1, Option.none()).pipe(
      Scope.provide(scope),
      Effect.flatMap((established) =>
        established.lease.session.closed.pipe(
          Effect.forkIn(scope, { startImmediately: true }),
          Effect.map((closed) => ({
            ...established,
            scope,
            closed,
            moved: dialOptions.onlyRouteId !== undefined,
          })),
        ),
      ),
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
    );
  });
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
  const cancelLosingReplacement = Effect.gen(function* () {
    const losing = replacement;
    if (losing === undefined) return;
    replacement = undefined;
    // Closing a socket mid-handshake can take a second. Don't delay the new dial.
    yield* closeReplacement(losing).pipe(
      Effect.forkIn(supervisorScope, { startImmediately: true, uninterruptible: true }),
    );
  }).pipe(Effect.uninterruptible);

  const startReplacement = Effect.fnUntraced(function* (
    replacing: PreparedConnection,
    resumeTime: Effect.Effect<bigint>,
  ) {
    const retryUntil = (yield* Clock.monotonicTimeNanos) + Duration.toNanosUnsafe("600 millis");
    yield* Ref.set(replacementSynchronizedRoutes, 0);
    // A waking radio can reject every route before it comes online.
    // Retry only early transport failures, never a refusal from the host.
    replacement = yield* connectReplacement({ replacing, resumeTime }).pipe(
      Effect.retry({
        times: 2,
        schedule: Schedule.spaced("350 millis"),
        while: ({ error }) =>
          error._tag === "ConnectionTransientError" &&
          error.httpStatus === undefined &&
          (error.reason === "network" ||
            error.reason === "transport" ||
            error.reason === "relay-unavailable") &&
          Clock.monotonicTimeNanos.pipe(Effect.map((now) => now < retryUntil)),
      }),
      Effect.forkIn(supervisorScope),
    );
  });
  const keepOrClearLease = Effect.suspend(() => (replacementReady ? Effect.void : clearLease));
  const dropReplacement = Effect.suspend(() => {
    const running = replacement;
    // A lease kept for a handover that will not happen is cleared with it.
    const kept = replacementReady;
    replacement = undefined;
    replacementReady = false;
    return (running === undefined ? Effect.void : closeReplacement(running)).pipe(
      Effect.andThen(kept ? clearLease : Effect.void),
    );
  }).pipe(Effect.uninterruptible);

  let wokeDuringSetup = false;
  const waitForEstablishmentInterrupt = Effect.fnUntraced(function* (ignoreOffline: boolean) {
    const startedAt = yield* Clock.currentTimeMillis;
    // A primary attempt keeps running through an offline report, so the
    // network returning restarts it in case it stalled meanwhile.
    let deviceOffline =
      target._tag === "PrimaryConnectionTarget" && (yield* connectivity.status) === "offline";
    for (;;) {
      const next = yield* Queue.take(signals);
      switch (next._tag) {
        case "DisconnectRequested":
          return { resetRetry: false };
        case "RetryRequested":
          // Once the loop has taken this retry's flag, the running attempt is
          // the one the retry asked for.
          if (yield* Ref.get(resetRetryState)) {
            return { resetRetry: false };
          }
          break;
        case "NetworkChanged":
          if (target._tag !== "PrimaryConnectionTarget") {
            if (next.network === "offline" && !ignoreOffline) {
              return { resetRetry: false };
            }
          } else if (next.network === "offline") {
            deviceOffline = true;
          } else if (deviceOffline) {
            return { resetRetry: true };
          }
          break;
        case "ConnectRequested":
        case "BetterRouteAvailable":
          break;
        case "Wakeup":
          if (
            next.reason === "network-changed" &&
            lastLive &&
            target._tag !== "PrimaryConnectionTarget"
          ) {
            return { resetRetry: true, redial: lastLive };
          }
          // An attempt that ran into a long suspension is likely stuck.
          if (
            next.reason === "application-active-long" &&
            (yield* Clock.currentTimeMillis) - startedAt >= 10_000
          ) {
            return { resetRetry: true };
          }
          // Let a slow setup finish. If it fails on the old path, remember the wake it consumed.
          if (ConnectionWakeups.resetsRetryBackoff(next.reason)) {
            wokeDuringSetup = true;
          }
          if (relayRoute && next.reason === "credentials-changed") {
            yield* FiberSet.clear(retiring);
            yield* logManagedRelayAccountChange;
            return { resetRetry: false };
          }
          break;
      }
    }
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
      while ((yield* driver.checkHost(lease.prepared)) !== "answered") {
        yield* Effect.sleep(SILENT_SOCKET_RECHECK_EVERY);
      }
      if (!answersQuickly(routeKind) && !longResume) {
        const silentFor = (yield* Clock.monotonicTimeNanos) - startedAt;
        const remaining = Duration.toNanosUnsafe(REMOTE_SILENT_SOCKET_AFTER) - silentFor;
        if (remaining > 0n) yield* Effect.sleep(Duration.nanos(remaining));
      }
      return (yield* socketSilent) ? ("silent" as const) : ("alive" as const);
    });
    return yield* Effect.race(hostAnswersWhileSilent, frameArrives);
  });

  const canUseCheckedRoute = Effect.fnUntraced(function* (routeId: string) {
    const current = yield* Ref.get(intent);
    return (
      current.desired &&
      current.network !== "offline" &&
      !(yield* activeCooldownIds)?.has(routeId) &&
      usableRoutes(yield* Ref.get(currentEntry)).some(
        (route) => connectionRouteId(route.target) === routeId,
      )
    );
  });

  // Returning to the app, an explicit retry, and the network reporting offline
  // all probe the live session instead of replacing it, so a healthy socket is
  // not torn down (the offline report is often wrong, for example for a
  // loopback server).
  const monitorConnectedLease = Effect.fnUntraced(function* (lease: ConnectedLease) {
    let preferred:
      | {
          routeId: string;
          dial: Replacement;
          ready: Fiber.Fiber<void>;
        }
      | undefined;
    const cancelPreferred = Effect.suspend(() => {
      const pending = preferred;
      preferred = undefined;
      return pending
        ? closeReplacement(pending.dial).pipe(
            Effect.forkIn(supervisorScope, { startImmediately: true, uninterruptible: true }),
            Effect.asVoid,
          )
        : Effect.void;
    });
    yield* Effect.addFinalizer(() => cancelPreferred);
    const shouldEndLease = Effect.fnUntraced(function* (next: ConnectedLeaseSignal) {
      if (next._tag === "DisconnectRequested") {
        yield* dropReplacement;
        return true;
      }
      if (relayRoute && next._tag === "Wakeup" && next.reason === "credentials-changed") {
        // Even on LAN, a tunnel with the previous account may be opening or finishing a command.
        yield* dropReplacement;
        if (preferred?.routeId === connectionRouteId(relayRoute.target)) yield* cancelPreferred;
        yield* FiberSet.clear(retiring);
        if (lease.prepared.target._tag !== "RelayConnectionTarget") return false;
        yield* logManagedRelayAccountChange;
        return true;
      }
      return false;
    });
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
      Effect.forkChild,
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
    type PendingProbe = { fiber: Fiber.Fiber<void, ConnectionAttemptError>; deadline: bigint };
    // Publish the new socket without waiting for the old one to tell us
    // whether the queries it served can be kept.
    const takeOver = Effect.fnUntraced(function* (dial: Replacement, pending?: PendingProbe) {
      const ready = dial.pollUnsafe();
      if (!ready || Exit.isFailure(ready) || ready.value.closed.pollUnsafe()) return false;
      if (replacement !== dial) yield* cancelLosingReplacement;
      else yield* cancelPreferred;
      replacement = dial;
      replacementReady = true;
      const remaining = pending
        ? pending.deadline - (yield* Clock.monotonicTimeNanos)
        : Duration.toNanosUnsafe(REMOTE_SILENT_SOCKET_AFTER);
      // Once the probe deadline has passed, publish a fresh query session.
      if (remaining <= 0n) return true;
      const invalidate = RpcSession.continueQueries(lease.session, ready.value.lease.session);
      if (invalidate) {
        const probe = pending?.fiber ?? (yield* Effect.forkScoped(lease.session.probe));
        finishHandover = Effect.gen(function* () {
          const response = yield* Fiber.join(probe).pipe(
            Effect.raceFirst(lease.session.closed),
            Effect.timeout(Duration.nanos(remaining)),
            Effect.exit,
          );
          if (Exit.isFailure(response)) return yield* invalidate;
          // Once confirmed, losing the old socket can only affect its running commands.
          if (lease.session.awaitIdle)
            yield* lease.session.awaitIdle.pipe(
              Effect.raceFirst(Effect.ignore(lease.session.closed)),
              Effect.timeoutOption("5 minutes"),
            );
        });
      }
      return true;
    });
    // A checked route can fail at upgrade. Keep the live lease and its streams
    // until the new socket is ready. Give pending reads a chance to finish before replaying them.
    const moveToRoute = Effect.fnUntraced(function* (routeId: string) {
      if (!(yield* canUseCheckedRoute(routeId))) return false;
      yield* Ref.set(replacementSynchronizedRoutes, 0);
      return yield* Effect.acquireUseRelease(
        Effect.forkIn(connectReplacement({ onlyRouteId: routeId }), supervisorScope),
        (dial) =>
          Effect.gen(function* () {
            const ready = Effect.gen(function* () {
              const result = yield* Fiber.await(dial).pipe(
                Effect.timeoutOption(establishmentTimeout),
              );
              if (Option.isNone(result) || Exit.isFailure(result.value)) return null;
              if (lease.session.awaitIdle) {
                yield* lease.session.awaitIdle.pipe(Effect.timeoutOption("5 seconds"));
              }
              return result.value.value;
            });
            // Leave any new wake or disconnect for the monitor.
            const result = yield* Effect.raceFirst(
              ready,
              Queue.peek(signals).pipe(Effect.as(undefined)),
            );
            if (result === undefined || !(yield* canUseCheckedRoute(routeId))) return false;
            if (result && (yield* takeOver(dial))) return true;
            yield* coolDownRoute(routeId);
            return false;
          }),
        // The supervisor's scope may already be closing on sign-out.
        (dial) => (replacement === dial ? Effect.void : closeReplacement(dial)),
      );
    });

    const preferredReady = Effect.suspend(() =>
      preferred
        ? Fiber.join(preferred.ready).pipe(Effect.as({ _tag: "PreferredReady" as const }))
        : Effect.never,
    );
    const takePreferred = Effect.fnUntraced(function* (pending?: PendingProbe) {
      if (!preferred) return false;
      const { dial, routeId } = preferred;
      if (yield* canUseCheckedRoute(routeId)) {
        if (yield* takeOver(dial, pending)) {
          preferred = undefined;
          return true;
        }
        yield* coolDownRoute(routeId);
      }
      yield* cancelPreferred;
      return false;
    });
    for (;;) {
      const next = yield* Effect.raceAllFirst([takeSignal, requestUnanswered, preferredReady]);
      if (next._tag === "PreferredReady") {
        if (yield* takePreferred()) return true;
        continue;
      }
      if (next._tag === "BetterRouteAvailable") {
        if (
          !preferred &&
          next.generation === lease.generation &&
          (yield* moveToRoute(next.routeId))
        )
          return true;
        continue;
      }
      if (yield* shouldEndLease(next)) {
        return false;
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
      yield* Ref.set(probeUnanswered, {});
      // Scoped to the attempt, so a monitor that ends the attempt does not wait
      // the second a dead socket takes to acknowledge the probe's interrupt.
      const probeStartedAt = yield* Clock.monotonicTimeNanos;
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
      let resuming = false;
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
      let resumeDue: Fiber.Fiber<void> | undefined;
      // Resume and network events can arrive in either order during the same probe.
      let resumed = yield* Deferred.make<bigint>();
      const startDial = Effect.suspend(() =>
        startReplacement(lease.prepared, Deferred.await(resumed)),
      );
      const armReplacement = Effect.fnUntraced(function* (signal: ConnectedLeaseSignal) {
        if (signal._tag !== "Wakeup") return;
        const networkChanged = signal.reason === "network-changed";
        if (networkChanged) {
          // Even a completed handshake belongs to the previous network.
          yield* cancelLosingReplacement;
          yield* cancelPreferred;
          if (resuming) resumed = yield* Deferred.make<bigint>();
        }
        if (isResume(signal) || (networkChanged && resuming)) {
          yield* Ref.set(probeUnanswered, { resume: lease.prepared });
          yield* Deferred.succeed(resumed, yield* Clock.monotonicTimeNanos);
        }
        const failed = replacementStatus(replacement) === "failed";
        if (failed) yield* dropReplacement;
        const dialNow = !replacement && (networkChanged || isLongResume(signal));
        if (dialNow) yield* startDial;
        resuming ||= isResume(signal);
        if (replacement && resumeDue) {
          yield* Fiber.interrupt(resumeDue);
          resumeDue = undefined;
        }
        if (resuming && !replacement && !resumeDue)
          resumeDue = yield* Effect.forkChild(Effect.sleep(RESUME_PROBE_HEAD_START));
      });
      yield* armReplacement(next);
      const stopSilentSocketCheck = Effect.suspend(() =>
        silentSocket ? Fiber.interrupt(silentSocket) : Effect.void,
      );
      const pendingProbe = () => ({
        fiber: probe,
        deadline:
          probeStartedAt +
          Duration.toNanosUnsafe(
            longResume ? LONG_RESUME_PROBE_TIMEOUT : REMOTE_SILENT_SOCKET_AFTER,
          ),
      });
      let longResumeStartedAt = yield* Clock.monotonicTimeNanos;
      let deadline = longResumeStartedAt + Duration.toNanosUnsafe(probeTimeout);
      for (;;) {
        const remaining = deadline - (yield* Clock.monotonicTimeNanos);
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
          (resumeDue ? Fiber.join(resumeDue) : Effect.never).pipe(
            Effect.as({ _tag: "ResumeDue" as const }),
          ),
          preferredReady,
          Effect.gen(function* () {
            if (!replacement) return yield* Effect.never;
            const exit = yield* Fiber.await(replacement);
            if (Exit.isFailure(exit)) return yield* Effect.never;
            return exit.value.closed.pollUnsafe()
              ? ({ _tag: "ReplacementClosed" } as const)
              : ({ _tag: "ReplacementReady" } as const);
          }),
        ]);
        if (probeEvent._tag === "ResumeDue") {
          resumeDue = undefined;
          if (replacementStatus(replacement) === "failed") yield* dropReplacement;
          if (!replacement) yield* startDial;
          continue;
        }
        if (probeEvent._tag === "PreferredReady") {
          const checkedRouteId = preferred?.routeId;
          if (yield* takePreferred(pendingProbe())) return true;
          // The fallback may itself have picked the stalled route. Keep a slow
          // dial on another route so it does not have to authenticate again.
          const status = replacementStatus(replacement);
          if (status === "ready") continue;
          if (status === "pending" && fallbackRouteId && fallbackRouteId !== checkedRouteId)
            continue;
          yield* cancelLosingReplacement;
          yield* startDial;
          continue;
        }
        if (probeEvent._tag === "ReplacementReady") {
          if (replacement && (yield* takeOver(replacement, pendingProbe()))) return true;
          continue;
        }
        if (probeEvent._tag === "ReplacementClosed" || probeEvent._tag === "SocketAlive") {
          if (resumeDue) yield* Fiber.interrupt(resumeDue);
          resumeDue = undefined;
          yield* cancelLosingReplacement;
          if (probeEvent._tag === "ReplacementClosed") continue;
          silentSocket = undefined;
          if (longResume) {
            const aliveDeadline =
              longResumeStartedAt + Duration.toNanosUnsafe(QUICK_CONNECTION_PROBE_TIMEOUT);
            if (aliveDeadline > deadline) deadline = aliveDeadline;
          }
          if (recheck) yield* startSilentSocketCheck;
          continue;
        }
        if (probeEvent._tag === "SocketSilent" || (longResume && probeEvent._tag === "TimedOut")) {
          if (
            preferred ||
            (probeEvent._tag === "SocketSilent" &&
              resuming &&
              replacementStatus(replacement) === "pending")
          ) {
            silentSocket = undefined;
            if (preferred && probeEvent._tag === "TimedOut") {
              deadline =
                (yield* Clock.monotonicTimeNanos) +
                Duration.toNanosUnsafe(PREFERRED_UPGRADE_TIMEOUT);
            }
            continue;
          }
          // A long suspension leaves the socket suspect even when the network
          // reports offline, so it is replaced like a silent one.
          yield* stopSilentSocketCheck;
          replacementReady = replacementStatus(replacement) === "ready";
          // The fresh host check just proved the old address works. A pending
          // fallback can still be stuck opening a tunnel on the previous path.
          if (
            !resuming &&
            !replacementReady &&
            replacement &&
            lease.prepared.target._tag === "BearerConnectionTarget" &&
            usableRoutes(yield* Ref.get(currentEntry)).length > 1
          ) {
            yield* cancelLosingReplacement;
            yield* Ref.set(preferredRouteId, Option.some(connectionRouteId(lease.prepared.target)));
          }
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
            yield* Ref.set(probeUnanswered, undefined);
            yield* cancelLosingReplacement;
            if (resuming) yield* confirmResume;
          }
          yield* probeEvent.exit;
          break;
        }
        if (probeEvent.signal._tag === "BetterRouteAvailable") {
          const { generation, routeId } = probeEvent.signal;
          if (generation !== lease.generation || !(yield* canUseCheckedRoute(routeId))) continue;
          if (preferred) continue;
          // Keep the fallback and probe running. HTTP can work on an address
          // where a proxy drops the socket upgrade without a reply.
          const dial = yield* Effect.forkIn(
            connectReplacement({ onlyRouteId: routeId }),
            supervisorScope,
          );
          const ready = yield* Fiber.await(dial).pipe(
            Effect.timeoutOption(PREFERRED_UPGRADE_TIMEOUT),
            Effect.asVoid,
            Effect.forkChild,
          );
          preferred = { routeId, dial, ready };
          continue;
        }
        if (yield* shouldEndLease(probeEvent.signal)) {
          yield* stopSilentSocketCheck;
          return false;
        }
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
  const runAttempt = Effect.fnUntraced(function* (
    attempt: number,
    nextGeneration: number,
    lastFailure: ConnectionAttemptError | null,
    pendingRetry: Option.Option<PendingRetryTrace>,
    ignoreOffline: boolean,
  ) {
    const switchingTo = yield* Ref.get(preferredRouteId);
    const usedStartupHint =
      Option.isNone(switchingTo) && Option.isSome(yield* Ref.get(startupRouteId));
    // A candidate can close between winning the probe and being adopted.
    if (replacement !== undefined) retryingSetup = true;
    if (replacementStatus(replacement) === "failed") yield* dropReplacement;
    const adopting = replacement;
    const seamless = replacementReady;
    if (adopting !== undefined) {
      yield* Effect.addFinalizer(() => closeReplacement(adopting));
      replacement = undefined;
      replacementReady = false;
    }
    if (!seamless) {
      yield* clearLease;
      if (adopting !== undefined) {
        yield* setState(
          connectingState(yield* Ref.get(intent), nextGeneration, attempt, lastFailure),
        );
      }
    }
    const synchronizedRoutes =
      adopting !== undefined ? replacementSynchronizedRoutes : yield* Ref.make(0);
    const establishment = yield* Effect.raceAllFirst([
      Effect.exit(
        adopting !== undefined
          ? Fiber.join(adopting)
          : establishTracedConnection(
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
        Effect.map((interrupt): EstablishmentEvent => ({
          _tag: "Interrupted",
          ...interrupt,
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
        const pausesWhilePreparing = routes.every((route) => connectionRouteKind(route) === "ssh");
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
      if (establishment.redial) {
        // Detach from any pending token exchange before the next dial can join it.
        // The scope finalizer still owns socket cleanup.
        adopting?.interruptUnsafe();
        yield* startReplacement(establishment.redial, Effect.never);
      }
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
    const traceFailure = (error: ConnectionAttemptError): TracedAttemptFailure => ({
      error,
      attemptSpan: active.attemptSpan,
    });
    const closed = active.closed?.pollUnsafe();
    if (closed && Exit.isFailure(closed)) {
      return failureFromCause(target, Cause.map(closed.cause, traceFailure), false, false);
    }
    generation = nextGeneration;
    lastLive = connectedLease.prepared;
    yield* Ref.set(activeLease, Option.some(connectedLease));
    yield* setLease(prepared, Option.some(connectedLease.prepared));
    yield* setLease(session, Option.some(connectedLease.session));
    yield* setLease(openingSession, Option.none());
    yield* setLease(replacementSession, Option.none());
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
    if (options?.rememberConnectedRoute !== undefined) {
      yield* options.rememberConnectedRoute(activeRouteId).pipe(Effect.forkIn(supervisorScope));
    }
    // A replacement already checked the higher-priority routes in parallel.
    if (usedStartupHint) {
      yield* requestBetterRouteCheck(connectedLease);
    }

    const connectedExit = yield* Effect.raceFirst(
      active.closed ? Fiber.join(active.closed) : connectedLease.session.closed,
      monitorConnectedLease(connectedLease),
    ).pipe(Effect.mapError(traceFailure), Effect.exit);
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
    // A route that opens and drops before stabilizing should yield to a healthy
    // fallback rather than trapping the client in a flapping loop.
    if (!stable && routes.length > 1 && (active.moved || attempt >= 2)) {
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

  const waitForRetrySignal = Effect.fnUntraced(function* (delayMs: number) {
    yield* dropReplacement;
    // oxlint-disable-next-line effecttsgo/race-first-with-sleep-to-timeout -- the sleep is the retry delay (false), not a timeout around the signal loop
    return yield* Effect.raceFirst(
      Effect.sleep(delayMs).pipe(Effect.as(false)),
      Effect.gen(function* () {
        for (;;) {
          const next = yield* Queue.take(signals);
          switch (next._tag) {
            case "Wakeup": {
              if (relayRoute && next.reason === "credentials-changed")
                yield* FiberSet.clear(retiring);
              // A cold check can stall on a pooled HTTP connection from the old network.
              const previous = lastLive;
              if (
                next.reason === "network-changed" &&
                previous?.target._tag === "BearerConnectionTarget" &&
                usableRoutes(yield* Ref.get(currentEntry)).length > 1
              ) {
                yield* startReplacement(previous, Effect.never);
              }
              return ConnectionWakeups.resetsRetryBackoff(next.reason);
            }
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

  const waitForSignal = dropReplacement.pipe(
    Effect.andThen(Queue.take(signals)),
    Effect.repeat({ while: (next) => next._tag === "BetterRouteAvailable" }),
  );

  const run = Effect.fnUntraced(function* () {
    let failureCount = 0;
    // Approval waits count as attempts but not toward backoff, so a later outage starts low.
    let backoffFailures = 0;
    let retryAfterWake = false;
    let approvalWaits = 0;
    let latestFailure: ConnectionAttemptError | null = null;
    let pendingRetry = Option.none<PendingRetryTrace>();
    const resetRetryLadder = () => {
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
        yield* FiberSet.clear(retiring);
        lastLive = undefined;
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
        yield* FiberSet.clear(retiring);
        yield* clearLease;
        yield* setState(offlineState(currentIntent, generation, failureCount + 1, latestFailure));
        const next = yield* waitForSignal;
        // The same radio event can report online and a new network type on
        // separate streams. Wait before dialing so we only sign one upgrade.
        if (next._tag === "NetworkChanged" && next.network === "online" && lastLive) {
          const path = Option.getOrUndefined(
            yield* Queue.peek(signals).pipe(Effect.timeoutOption("20 millis")),
          );
          if (path?._tag === "Wakeup" && path.reason === "network-changed") {
            yield* Queue.take(signals);
            yield* startReplacement(lastLive, Effect.never);
            resetRetryLadder();
          }
        } else if (next._tag === "Wakeup" && ConnectionWakeups.resetsRetryBackoff(next.reason)) {
          resetRetryLadder();
        }
        continue;
      }

      const attempt = failureCount + 1;
      const nextGeneration = generation + 1;
      wokeDuringSetup = false;
      const outcome: AttemptOutcome = yield* Effect.acquireUseRelease(
        Scope.make(),
        (scope) =>
          runAttempt(attempt, nextGeneration, latestFailure, pendingRetry, ignoreOffline).pipe(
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
          const finish = finishHandover;
          finishHandover = undefined;
          if (replacement === undefined || Exit.isFailure(exit)) return close;
          // Shutdown interrupts the wait, but always joins socket cleanup.
          return (finish ?? Effect.void).pipe(
            Effect.interruptible,
            Effect.ensuring(close),
            Effect.forkDetach({ startImmediately: true, uninterruptible: true }),
            Effect.flatMap((fiber) => FiberSet.add(retiring, fiber)),
          );
        },
      );
      retryingSetup = !outcome.established;
      replacing = false;
      resumeAfterClose = undefined;
      const failedProbe = yield* Ref.getAndSet(probeUnanswered, undefined);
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
        const next = yield* waitForSignal;
        if (relayRoute && next._tag === "Wakeup" && next.reason === "credentials-changed") {
          yield* FiberSet.clear(retiring);
        }
        if (next._tag === "Wakeup" && ConnectionWakeups.resetsRetryBackoff(next.reason)) {
          resetRetryLadder();
        }
        continue;
      }

      if (failedProbe) {
        // A socket can close during the short resume probe's head start.
        // The next attempt still needs the pooled HTTP checks for that route.
        if (!replacement) resumeAfterClose = failedProbe.resume;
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
      // Use the first jittered delay once without resetting the ladder. Even a wake during
      // every failed attempt must leave a full backoff between accelerated retries.
      retryAfterWake =
        wokeDuringSetup &&
        !outcome.established &&
        !retryAfterWake &&
        backoffFailures > 1 &&
        error.httpStatus === undefined &&
        (error.reason === "network" || error.reason === "transport" || error.reason === "timeout");
      const delayMs = awaitingApproval
        ? APPROVAL_PENDING_RETRY_DELAY_MS
        : firstLoss
          ? Math.round(SESSION_LOSS_RETRY_DELAY_MS * (0.5 + (yield* Random.next) / 2))
          : error.reason === "approval-pending"
            ? Math.max(
                APPROVAL_PENDING_RETRY_DELAY_MS,
                retryDelayMs(backoffFailures - 1, yield* Random.next),
              )
            : retryDelayMs(retryAfterWake ? 0 : backoffFailures - 1, yield* Random.next);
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
  });

  // Registered before the fibers below so closing the scope interrupts them first.
  // A loop still running when the queue shuts down would report that as a failure.
  yield* Effect.addFinalizer(() =>
    Queue.shutdown(signals).pipe(Effect.andThen(dropReplacement), Effect.andThen(clearLease)),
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
    replacementSession,
    prepared,
    connect,
    disconnect,
    retryNow,
    checkHttpOrigin,
    updateEntry,
  });
});
