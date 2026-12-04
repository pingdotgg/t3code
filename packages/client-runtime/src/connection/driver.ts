import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import type { ConnectionCatalogEntry, ConnectionRoute } from "./catalog.ts";
import type { ConnectionAttemptError, PreparedConnection } from "./model.ts";
import { ConnectionTransientError, DPOP_ACCESS_TOKEN_REFRESH_SKEW_MS } from "./model.ts";
import { orchestrationProtocolCompatibilityError } from "./compatibility.ts";
import { environmentMismatchError, isHostCredentialRefusal } from "./errors.ts";
import * as ConnectionResolver from "./resolver.ts";
import {
  connectionRouteId,
  connectionRoutes,
  earlyDialRoute,
  routeEntry,
  routeHttpBaseUrl,
  routeKeepsItsHost,
  sendsTokenInClear,
  usableRoutes,
} from "./routes.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as TokenStore from "../authorization/tokenStore.ts";
import * as RpcSession from "../rpc/session.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";

export type ConnectionDriverProgress =
  | {
      readonly stage: "preparing";
    }
  | {
      readonly stage: "opening";
      readonly prepared: PreparedConnection;
    }
  | {
      readonly stage: "synchronizing";
      readonly prepared: PreparedConnection;
      /** Not validated yet: its server config has not arrived. */
      readonly session?: RpcSession.RpcSession;
    };

type ReportProgress = (progress: ConnectionDriverProgress) => Effect.Effect<void>;

export interface RouteConnection {
  readonly prepared: PreparedConnection;
  readonly session: RpcSession.RpcSession;
}

export interface EnvironmentConnectionLease extends RouteConnection {
  /** Saved routes whose host refused this device's credential before another route connected. */
  readonly refusedRouteIds: ReadonlyArray<string>;
}

export type RouteCheck = "answered" | "silent" | "unchecked";
/**
 * "unprepared" means the route answered its check but could not be prepared;
 * "refused" means its host refused this device's credential.
 */
export type RoutePreflight = "ready" | "refused" | "unprepared" | "silent" | "unchecked";

export type RouteOrder = "responsive" | "saved";

/**
 * "saved" waits for each route's check in saved order instead of giving direct
 * routes a shared head start, trading slower relay fallback for saved priority.
 */
export const ConnectionRouteOrder = Context.Reference<RouteOrder>(
  "@t3tools/client-runtime/connection/driver/ConnectionRouteOrder",
  { defaultValue: () => "responsive" },
);

const ROUTE_CHECK_TIMEOUT_MS = 2_500;
// Attempt #1 uses a short timeout so a blackholed HTTP/1.1 keep-alive socket in
// OkHttp / URLSession is aborted and evicted before Attempt #2 dials fresh.
const FIRST_DESCRIPTOR_CHECK_TIMEOUT_MS = 500;
// Preferred direct routes share one head start, so a relay connection does not
// wait the full probe timeout for a LAN the device has already left. A route
// that misses it connects over relay, then upgrades with a second reconnect.
const ROUTE_CHECK_HEAD_START_MS = 500;
const ROUTE_CHECK_LATE_TIMER_GRACE_MS = 50;

/** The host answered a header-authorized upgrade with a refusal, not a network failure. */
const isUpgradeRefusal = (prepared: PreparedConnection, error: ConnectionAttemptError) =>
  prepared.socketHeaders !== undefined &&
  error._tag === "ConnectionTransientError" &&
  (error.httpStatus === 401 || error.httpStatus === 403);

const socketCredential = (prepared: PreparedConnection) => {
  const authorization = prepared.httpAuthorization;
  if (authorization === null) return null;
  return authorization._tag === "Bearer" ? authorization.token : authorization.accessToken;
};

export class ConnectionDriver extends Context.Service<
  ConnectionDriver,
  {
    readonly connect: (
      entry: ConnectionCatalogEntry,
      reportProgress: ReportProgress,
      options?: {
        /** The route that last reached a validated session, which may be dialed early. */
        readonly lastRouteId?: string | undefined;
        /** Defers committing the launch hint until the caller adopts this lease. */
        readonly speculative?: boolean | undefined;
      },
    ) => Effect.Effect<EnvironmentConnectionLease, ConnectionAttemptError, Scope.Scope>;
    /** Commits post-selection side effects (such as the native early-socket hint) for an adopted lease. */
    readonly commitValidatedLease?: (lease: EnvironmentConnectionLease) => Effect.Effect<void>;
    readonly preflight: (
      entry: ConnectionCatalogEntry,
      route: ConnectionRoute,
    ) => Effect.Effect<RoutePreflight>;
    /** Asks the host behind a live session to answer a fresh request on the session's own origin. */
    readonly checkHost: (
      prepared: PreparedConnection,
      options?: { readonly timeoutMs?: number },
    ) => Effect.Effect<RouteCheck>;
  }
>()("@t3tools/client-runtime/connection/driver/ConnectionDriver") {}

/**
 * Holds an early route's progress until the attempt adopts it, so nothing can
 * subscribe to a session that may lose to a better route. When the early route
 * is already index 0, progress flows live until a timeout moves past it.
 */
const holdProgress = Effect.fnUntraced(function* (
  reportProgress: ReportProgress,
  initiallyAdopted = false,
) {
  const lock = yield* Semaphore.make(1);
  let adopted = initiallyAdopted;
  let held: ConnectionDriverProgress | undefined;
  return {
    reportProgress: (progress: ConnectionDriverProgress) =>
      lock.withPermits(1)(
        Effect.suspend(() => {
          if (adopted) return reportProgress(progress);
          held = progress;
          return Effect.void;
        }),
      ),
    pause: lock.withPermits(1)(
      Effect.sync(() => {
        adopted = false;
      }),
    ),
    adopt: lock.withPermits(1)(
      Effect.suspend(() => {
        adopted = true;
        const latest = held;
        held = undefined;
        return latest === undefined ? Effect.void : reportProgress(latest);
      }),
    ),
  };
});

export interface ConnectOverRoutesOptions {
  readonly routeOrder?: RouteOrder;
  readonly earlyRouteId?: string;
  readonly reportProgress?: ReportProgress;
}

/**
 * Tries routes in order, each once its check answered or the head start ended.
 * `earlyRouteId` names a route dialed at once beside the checks. It is adopted
 * when the loop reaches it and it is ready; an unreachable remembered route never
 * blocks an answered route, and an early session that closed while waiting is never adopted.
 */
export const connectOverRoutes = Effect.fn("ConnectionDriver.connectOverRoutes")(function* <R>(
  entry: ConnectionCatalogEntry,
  checkRoute: (route: ConnectionRoute) => Effect.Effect<RouteCheck>,
  connectRoute: (
    route: ConnectionRoute,
    reportProgress: ReportProgress,
  ) => Effect.Effect<RouteConnection, ConnectionAttemptError, R | Scope.Scope>,
  routeOrderOrOptions: RouteOrder | ConnectOverRoutesOptions = "responsive",
) {
  const options: ConnectOverRoutesOptions =
    typeof routeOrderOrOptions === "string"
      ? { routeOrder: routeOrderOrOptions }
      : routeOrderOrOptions;
  const routeOrder = options.routeOrder ?? "responsive";
  const reportProgress = options.reportProgress ?? (() => Effect.void);
  const routes = usableRoutes(entry);
  const attemptScope = yield* Scope.Scope;
  const refusedRouteIds: Array<string> = [];
  // Each route gets its own scope so a half-open session closes before the next try.
  const dial = Effect.fnUntraced(function* (
    route: ConnectionRoute,
    routeScope: Scope.Closeable,
    report: ReportProgress,
  ) {
    return yield* connectRoute(route, report).pipe(
      Scope.provide(routeScope),
      Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : Scope.close(routeScope, exit))),
      Effect.result,
    );
  });
  // One route has no other route to wait for: no checks and no head start.
  if (routes.length === 1) {
    const result = yield* dial(routes[0]!, yield* Scope.fork(attemptScope), reportProgress);
    if (result._tag === "Failure") return yield* result.failure;
    return { ...result.success, refusedRouteIds };
  }
  const earlyIndex = routes.findIndex(
    (route) => connectionRouteId(route.target) === options.earlyRouteId,
  );
  const earlyRoute = earlyIndex >= 0 ? routes[earlyIndex] : undefined;
  const early =
    earlyRoute === undefined
      ? undefined
      : yield* Effect.gen(function* () {
          const routeScope = yield* Scope.fork(attemptScope);
          const held = yield* holdProgress(reportProgress, earlyIndex === 0);
          const closed = yield* Ref.make(false);
          const fiber = yield* Effect.forkIn(
            dial(earlyRoute, routeScope, held.reportProgress).pipe(
              Effect.tap((result) => {
                if (result._tag !== "Success" || result.success.session.closed === undefined) {
                  return Effect.void;
                }
                return result.success.session.closed.pipe(
                  Effect.catch(() => Ref.set(closed, true)),
                  Effect.forkIn(routeScope, { startImmediately: true }),
                  Effect.asVoid,
                );
              }),
            ),
            routeScope,
            { startImmediately: true },
          );
          return { routeScope, fiber, adopt: held.adopt, pause: held.pause, closed };
        });
  const earlyCheckTimeout =
    early !== undefined && earlyRoute !== undefined && routeHttpBaseUrl(earlyRoute) !== null
      ? yield* Effect.forkChild(Effect.sleep(ROUTE_CHECK_TIMEOUT_MS))
      : undefined;
  const checks = yield* Effect.forEach(routes, (route, index) =>
    index === earlyIndex && early !== undefined
      ? Effect.undefined
      : Effect.forkChild(checkRoute(route), { startImmediately: true }),
  );
  // In two parts: a busy JS thread runs a late timer before the answers that queued behind it.
  // The second part gives a check that answered in time its turn before the route goes silent.
  const headStart =
    routeOrder === "responsive"
      ? yield* Effect.forkChild(
          Effect.sleep(ROUTE_CHECK_HEAD_START_MS - ROUTE_CHECK_LATE_TIMER_GRACE_MS).pipe(
            Effect.andThen(Effect.sleep(ROUTE_CHECK_LATE_TIMER_GRACE_MS)),
          ),
        )
      : undefined;
  let transient: ConnectionAttemptError | undefined;
  // Kept when `transient` is set aside below, so a relay refusal never ends retries.
  let firstTransient: ConnectionAttemptError | undefined;
  let blocked: ConnectionAttemptError | undefined;
  let relayRefused: ConnectionAttemptError | undefined;
  let earlyConsumed = false;
  // Failures count in route order, when the loop reaches the route, even for the early one.
  const record = (
    route: ConnectionRoute,
    result: Result.Result<RouteConnection, ConnectionAttemptError>,
  ) => {
    if (result._tag === "Success") return;
    if (result.failure._tag === "ConnectionTransientError") {
      transient ??= result.failure;
      firstTransient ??= result.failure;
    }
    // A T3 Connect refusal cannot explain why a direct route failed.
    else if (result.failure.hop === "relay" || result.failure.hop === "tunnel")
      relayRefused ??= result.failure;
    else blocked ??= result.failure;
    if (isHostCredentialRefusal(result.failure))
      refusedRouteIds.push(connectionRouteId(route.target));
  };
  const isEarlySessionClosed = Effect.fnUntraced(function* (
    connection: RouteConnection,
    closedRef: Ref.Ref<boolean>,
  ) {
    if (yield* Ref.get(closedRef)) return true;
    if (connection.session.closed === undefined) return false;
    return yield* Effect.raceFirst(
      connection.session.closed.pipe(
        Effect.match({ onFailure: () => true, onSuccess: () => true }),
      ),
      Effect.succeed(false),
    );
  });
  const attempt = Effect.fnUntraced(function* (route: ConnectionRoute) {
    const isEarly = early !== undefined && !earlyConsumed && route === routes[earlyIndex];
    let result: Result.Result<RouteConnection, ConnectionAttemptError>;
    if (isEarly) {
      earlyConsumed = true;
      const earlyResult = yield* Fiber.join(early.fiber);
      if (
        earlyResult._tag === "Success" &&
        (yield* isEarlySessionClosed(earlyResult.success, early.closed))
      ) {
        // Never adopt an early session that closed while waiting; close its scope and dial fresh.
        yield* Scope.close(early.routeScope, Exit.void);
        result = yield* dial(route, yield* Scope.fork(attemptScope), reportProgress);
      } else if (earlyResult._tag === "Success") {
        yield* early.adopt;
        result = earlyResult;
      } else {
        result = earlyResult;
      }
    } else {
      result = yield* dial(route, yield* Scope.fork(attemptScope), reportProgress);
    }
    record(route, result);
    return result;
  });
  const hasLaterAnsweredCheck = (afterIndex: number) =>
    checks.slice(afterIndex + 1).some((fiber) => {
      const exit = fiber?.pollUnsafe();
      return exit !== undefined && Exit.isSuccess(exit) && exit.value === "answered";
    });
  const tryRoutes = Effect.gen(function* () {
    const silent: Array<{ readonly route: ConnectionRoute; readonly index: number }> = [];
    const stillSilent: typeof silent = [];
    for (const [index, route] of routes.entries()) {
      if (index === earlyIndex && early !== undefined) {
        if (early.fiber.pollUnsafe() === undefined) {
          if (headStart !== undefined) {
            const readyBeforeHeadStart = yield* Effect.raceFirst(
              Fiber.await(early.fiber).pipe(Effect.as(true)),
              Fiber.join(headStart).pipe(Effect.as(false)),
            );
            if (!readyBeforeHeadStart) {
              // Unreachable/slow remembered route stays running in the background without blocking later routes.
              yield* early.pause;
              silent.push({ route, index });
              continue;
            }
          } else if (earlyCheckTimeout !== undefined) {
            const readyBeforeTimeout = yield* Effect.raceFirst(
              Fiber.await(early.fiber).pipe(Effect.as(true)),
              Fiber.join(earlyCheckTimeout).pipe(Effect.as(false)),
            );
            if (!readyBeforeTimeout) {
              yield* early.pause;
              stillSilent.push({ route, index });
              continue;
            }
          } else if (hasLaterAnsweredCheck(index)) {
            yield* early.pause;
            silent.push({ route, index });
            continue;
          }
        }
        const result = yield* attempt(route);
        if (result._tag === "Success") return { ...result.success, refusedRouteIds };
        if (result.failure.reason === "unsupported") return yield* result.failure;
        continue;
      }
      const checked = Fiber.join(checks[index]!);
      const check = yield* headStart === undefined
        ? checked
        : Effect.raceFirst(checked, Fiber.join(headStart).pipe(Effect.as<RouteCheck>("silent")));
      if (check === "silent") {
        (headStart === undefined ? stillSilent : silent).push({ route, index });
        continue;
      }
      const result = yield* attempt(route);
      if (result._tag === "Success") return { ...result.success, refusedRouteIds };
      // An incompatible server is the same server on every route.
      if (result.failure.reason === "unsupported") return yield* result.failure;
    }
    while (silent.length > 0) {
      const { candidate, position, check } = yield* Effect.raceAllFirst(
        silent.map((candidate, position) => {
          const waitForCandidate =
            candidate.index === earlyIndex && early !== undefined
              ? earlyCheckTimeout !== undefined
                ? Effect.raceFirst(
                    Fiber.await(early.fiber).pipe(Effect.as<RouteCheck>("answered")),
                    Fiber.join(earlyCheckTimeout).pipe(Effect.as<RouteCheck>("silent")),
                  )
                : Fiber.await(early.fiber).pipe(Effect.as<RouteCheck>("answered"))
              : Fiber.join(checks[candidate.index]!);
          return waitForCandidate.pipe(Effect.map((check) => ({ candidate, position, check })));
        }),
      );
      silent.splice(position, 1);
      if (check === "silent") {
        stillSilent.push(candidate);
        continue;
      }
      const result = yield* attempt(candidate.route);
      if (result._tag === "Success") return { ...result.success, refusedRouteIds };
      if (result.failure.reason === "unsupported") return yield* result.failure;
    }
    stillSilent.sort((left, right) => left.index - right.index);
    for (const { route } of stillSilent) {
      // A route still silent after its whole check can hold the attempt open far
      // longer than the check did. Once another route failed in a way that
      // retries, the retry reaches it sooner than waiting here would.
      if (transient !== undefined) break;
      const result = yield* attempt(route);
      if (result._tag === "Success") return { ...result.success, refusedRouteIds };
      if (result.failure.reason === "unsupported") return yield* result.failure;
      // A route that never answered cannot explain why a host that answered refused.
      if ((blocked ?? relayRefused) !== undefined) transient = undefined;
    }
    return yield* (
      transient ??
      blocked ??
      firstTransient ??
      relayRefused ??
      new ConnectionTransientError({
        reason: "endpoint-unavailable",
        ...translatableDetail(
          msg`${{ host: entry.target.label }} did not answer on any saved route.`,
        ),
      })
    );
  });
  return yield* tryRoutes.pipe(
    Effect.onExit((exit) => {
      if (early === undefined || earlyConsumed) return Effect.void;
      const cleanup = Fiber.interrupt(early.fiber).pipe(
        Effect.andThen(Scope.close(early.routeScope, Exit.void)),
      );
      // Do not block a winning alternate route behind a slow teardown (e.g. half-open WS).
      return Exit.isSuccess(exit)
        ? cleanup.pipe(Effect.forkIn(attemptScope, { startImmediately: true }), Effect.asVoid)
        : cleanup;
    }),
  );
});

export const preflightRoute = (
  check: Effect.Effect<RouteCheck>,
  prepare: Effect.Effect<unknown, ConnectionAttemptError>,
): Effect.Effect<RoutePreflight> =>
  check.pipe(
    Effect.filterOrElse(
      (check): check is Exclude<RouteCheck, "answered"> => check !== "answered",
      () =>
        prepare.pipe(
          Effect.as<RoutePreflight>("ready"),
          Effect.catch((error) =>
            Effect.succeed<RoutePreflight>(
              isHostCredentialRefusal(error) ? "refused" : "unprepared",
            ),
          ),
        ),
    ),
  );

/** @public */
export const make = Effect.gen(function* () {
  const resolver = yield* ConnectionResolver.ConnectionResolver;
  const sessions = yield* RpcSession.RpcSessionFactory;
  const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
  const routeOrder = yield* ConnectionRouteOrder;
  const httpClient = yield* HttpClient.HttpClient;
  const headerSocketValidated = yield* RpcSession.HeaderSocketValidated;
  const upgradeHeaders = yield* RpcSession.WebSocketUpgradeHeaders;
  const relayTokens = yield* Effect.serviceOption(TokenStore.RemoteDpopAccessTokenStore);

  // A relay token missing or near expiry would make an early dial wait on the
  // cloud session while a direct route might connect at once.
  const dialsWithoutWaiting = Effect.fnUntraced(function* (
    entry: ConnectionCatalogEntry,
    route: ConnectionRoute,
  ) {
    const profile = Option.getOrNull(route.profile);
    const usesRelayToken =
      route.target._tag === "RelayConnectionTarget" ||
      (profile?._tag === "BearerConnectionProfile" && profile.authorization === "t3-connect");
    if (!usesRelayToken) return true;
    if (Option.isNone(relayTokens)) return false;
    const now = yield* Clock.currentTimeMillis;
    return yield* relayTokens.value.get(entry.target.environmentId).pipe(
      Effect.map(
        Option.exists((token) => token.expiresAtEpochMs > now + DPOP_ACCESS_TOKEN_REFRESH_SKEW_MS),
      ),
      Effect.orElseSucceed(() => false),
    );
  });

  // The descriptor is public, so this sends no credential to whatever
  // answers at a saved LAN address on a different network.
  const checkDescriptor = (
    httpBaseUrl: string,
    environmentId: string,
    keepsItsHost: boolean,
    timeoutMs?: number,
  ) => {
    const fetchDescriptor =
      timeoutMs !== undefined
        ? fetchRemoteEnvironmentDescriptor({
            httpBaseUrl,
            timeoutMs,
          })
        : upgradeHeaders
          ? fetchRemoteEnvironmentDescriptor({
              httpBaseUrl,
              timeoutMs: FIRST_DESCRIPTOR_CHECK_TIMEOUT_MS,
            }).pipe(
              Effect.catchTags({
                RemoteEnvironmentAuthTimeoutError: () =>
                  fetchRemoteEnvironmentDescriptor({
                    httpBaseUrl,
                    timeoutMs: ROUTE_CHECK_TIMEOUT_MS - FIRST_DESCRIPTOR_CHECK_TIMEOUT_MS,
                  }),
              }),
            )
          : fetchRemoteEnvironmentDescriptor({
              httpBaseUrl,
              timeoutMs: ROUTE_CHECK_TIMEOUT_MS,
            });
    return fetchDescriptor.pipe(
      Effect.option,
      // The connect this check leads to skips its own read. Every answer, even a
      // failure, replaces what an older check remembered.
      Effect.tap((descriptor) =>
        remote.rememberCheckedDescriptor(httpBaseUrl, descriptor, keepsItsHost),
      ),
      Effect.map((descriptor): RouteCheck =>
        Option.exists(descriptor, (value) => value.environmentId === environmentId)
          ? "answered"
          : "silent",
      ),
      // A cached descriptor would answer for a host that cannot be reached.
      Effect.provideService(FetchHttpClient.RequestInit, { cache: "no-store" }),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
  };

  const checkRoute = (entry: ConnectionCatalogEntry, route: ConnectionRoute) => {
    const httpBaseUrl = routeHttpBaseUrl(route);
    if (httpBaseUrl === null) return Effect.succeed<RouteCheck>("unchecked");
    return checkDescriptor(httpBaseUrl, entry.target.environmentId, routeKeepsItsHost(route)).pipe(
      Effect.withSpan("ConnectionDriver.checkRoute", {
        attributes: { "connection.target.kind": route.target._tag },
      }),
    );
  };

  const checkHost = (prepared: PreparedConnection, options?: { readonly timeoutMs?: number }) =>
    checkDescriptor(
      prepared.httpBaseUrl,
      prepared.environmentId,
      prepared.httpBaseUrl.startsWith("https:"),
      options?.timeoutMs,
    ).pipe(
      Effect.withSpan("ConnectionDriver.checkHost", {
        attributes: { "connection.target.kind": prepared.target._tag },
      }),
    );

  const commitValidatedLease = (lease: EnvironmentConnectionLease) =>
    lease.prepared.socketHeaders !== undefined
      ? headerSocketValidated({
          prepared: lease.prepared,
          socketUrl: RpcSession.sessionSocketUrl(lease.prepared.socketUrl),
        })
      : Effect.void;

  const connect = Effect.fn("ConnectionDriver.connect")(function* (
    entry: ConnectionCatalogEntry,
    reportProgress: ReportProgress,
    options?: {
      readonly lastRouteId?: string | undefined;
      readonly speculative?: boolean | undefined;
    },
  ) {
    const target = entry.target;
    yield* Effect.annotateCurrentSpan({
      "connection.environment.id": target.environmentId,
      "connection.target.kind": target._tag,
      "connection.route.count": connectionRoutes(entry).length,
    });
    yield* reportProgress({ stage: "preparing" });
    // Each socket gets its own scope, so a refused one closes before the ticket retry.
    const openRoute = Effect.fnUntraced(function* (route: ConnectionRoute, report: ReportProgress) {
      yield* report({ stage: "preparing" });
      const { prepared, skipDescriptor } =
        resolver.prepareConnect !== undefined
          ? yield* resolver.prepareConnect(routeEntry(entry, route))
          : {
              prepared: yield* resolver.prepare(routeEntry(entry, route)),
              skipDescriptor: false as const,
            };
      yield* report({ stage: "opening", prepared });
      const socketScope = yield* Scope.fork(yield* Scope.Scope);
      const opened = yield* Effect.gen(function* () {
        const session = yield* sessions.connect(prepared);
        // Publish synchronizing + openingSession immediately so shell/thread sync pipelines
        // alongside ServerConfig without waiting on a separate HTTP descriptor fetch.
        yield* report({ stage: "synchronizing", prepared, session });
        const config = yield* session.initialConfig;
        if (skipDescriptor && prepared.descriptor === undefined) {
          if (config.environment.environmentId !== prepared.environmentId) {
            return yield* environmentMismatchError({
              expected: prepared.environmentId,
              actual: config.environment.environmentId,
            });
          }
          const compatibilityError = orchestrationProtocolCompatibilityError(config.environment);
          if (compatibilityError !== null) return yield* compatibilityError;
        }
        const ready: PreparedConnection =
          skipDescriptor || prepared.descriptor === undefined
            ? {
                ...prepared,
                label: config.environment.label,
                descriptor: config.environment,
              }
            : prepared;
        return { prepared: ready, session };
      }).pipe(Scope.provide(socketScope), Effect.result);
      if (Result.isFailure(opened)) yield* Scope.close(socketScope, Exit.void);
      return { prepared, opened };
    });
    const early = earlyDialRoute(entry, options?.lastRouteId);
    const earlyRouteId =
      early !== undefined && (yield* dialsWithoutWaiting(entry, early))
        ? connectionRouteId(early.target)
        : undefined;
    const lease = yield* connectOverRoutes(
      entry,
      (route) => checkRoute(entry, route),
      Effect.fnUntraced(function* (route, report) {
        let { prepared, opened } = yield* openRoute(route, report);
        // A host that rejected an upgrade with 426 because the socket opened before the
        // descriptor check still needs its descriptor read so Update Host flows trigger.
        if (
          Result.isFailure(opened) &&
          opened.failure._tag === "ConnectionTransientError" &&
          opened.failure.httpStatus === 426
        ) {
          const descriptor = yield* fetchRemoteEnvironmentDescriptor({
            httpBaseUrl: prepared.httpBaseUrl,
            timeoutMs: ROUTE_CHECK_TIMEOUT_MS,
          }).pipe(
            Effect.option,
            Effect.provideService(FetchHttpClient.RequestInit, { cache: "no-store" }),
            Effect.provideService(HttpClient.HttpClient, httpClient),
          );
          if (Option.isSome(descriptor)) {
            if (descriptor.value.environmentId !== prepared.environmentId) {
              return yield* environmentMismatchError({
                expected: prepared.environmentId,
                actual: descriptor.value.environmentId,
              });
            }
            const compatibilityError = orchestrationProtocolCompatibilityError(descriptor.value);
            if (compatibilityError !== null) return yield* compatibilityError;
          }
        }
        if (
          Result.isFailure(opened) &&
          isUpgradeRefusal(prepared, opened.failure) &&
          remote.setUpgradeHeadersRefused !== undefined
        ) {
          const refused = prepared;
          const setRefused = remote.setUpgradeHeadersRefused;
          yield* setRefused(refused.httpBaseUrl, true);
          // Only the same credential accepted by ticket shows the headers were the problem.
          // A retry that fails or is interrupted shows nothing, so headers stay on.
          ({ prepared, opened } = yield* openRoute(route, report).pipe(
            Effect.onExit((exit) =>
              Exit.isSuccess(exit) &&
              Result.isSuccess(exit.value.opened) &&
              socketCredential(exit.value.prepared) === socketCredential(refused)
                ? Effect.void
                : setRefused(refused.httpBaseUrl, false),
            ),
          ));
        } else if (
          Result.isFailure(opened) &&
          prepared.fromCachedRelayToken === true &&
          opened.failure.reason !== "unsupported" &&
          prepared.httpAuthorization?._tag === "Dpop" &&
          remote.evictCachedDpopToken !== undefined
        ) {
          // A cached relay token signed locally without contacting the endpoint may point to
          // a moved or dead tunnel; evict it and retry once with a fresh relay token.
          yield* remote.evictCachedDpopToken(
            prepared.environmentId,
            prepared.httpAuthorization.accessToken,
          );
          ({ prepared, opened } = yield* openRoute(route, report));
        }
        if (Result.isFailure(opened)) return yield* opened.failure;
        return opened.success;
      }),
      { routeOrder, reportProgress, ...(earlyRouteId === undefined ? {} : { earlyRouteId }) },
    );
    // Persist launch hint only after this route wins selection (speculative dials commit on adoption).
    if (!options?.speculative) {
      yield* commitValidatedLease(lease);
    }
    const authorization = lease.prepared.httpAuthorization;
    // The server closes a socket when its session expires, unless the same key renewed it.
    if (authorization?._tag === "Dpop") {
      yield* remote
        .renewDpopBeforeExpiry({
          expectedEnvironmentId: lease.prepared.environmentId,
          expiresAtEpochMs: authorization.expiresAtEpochMs,
          ...(authorization.directConnection
            ? { directConnection: authorization.directConnection }
            : {}),
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not renew the connection's credential.", { error }),
          ),
          Effect.forkScoped,
        );
    }
    return lease;
  });

  const preflight = (entry: ConnectionCatalogEntry, route: ConnectionRoute) =>
    preflightRoute(
      sendsTokenInClear(connectionRoutes(entry), route)
        ? Effect.succeed("silent" as const)
        : checkRoute(entry, route),
      resolver.prepare(routeEntry(entry, route)),
    ).pipe(Effect.withSpan("ConnectionDriver.preflight"));

  return ConnectionDriver.of({ connect, commitValidatedLease, preflight, checkHost });
});

export const layer = Layer.effect(ConnectionDriver, make);
