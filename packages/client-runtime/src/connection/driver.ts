import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import type { ConnectionCatalogEntry, ConnectionRoute } from "./catalog.ts";
import type {
  ConnectionAttemptError,
  ConnectionAttemptStage,
  ConnectionBlockedError,
  ConnectionTarget,
  PreparedConnection,
} from "./model.ts";
import { ConnectionTransientError } from "./model.ts";
import { orchestrationProtocolCompatibilityError } from "./compatibility.ts";
import {
  environmentMismatchError,
  isHostCredentialRefusal,
  mapRemoteEnvironmentError,
} from "./errors.ts";
import * as ConnectionResolver from "./resolver.ts";
import {
  connectionRouteId,
  connectionRouteKind,
  connectionRoutes,
  directAddressKind,
  routeEntry,
  routeHttpBaseUrl,
  routeKeepsItsHost,
  sendsTokenInClear,
  usableRoutes,
} from "./routes.ts";
import { issueRemoteWebSocketTicket } from "../authorization/remote.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as RpcSession from "../rpc/session.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";

export type ConnectionDriverProgress =
  | {
      readonly stage: "preparing";
      readonly target?: ConnectionTarget;
    }
  | {
      readonly stage: Exclude<ConnectionAttemptStage, "preparing">;
      readonly prepared: PreparedConnection;
      readonly session?: RpcSession.RpcSession;
    };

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
// Preferred direct routes share one head start, so a relay connection does not
// wait the full probe timeout for a LAN the device has already left. A route
// that misses it connects over relay, then upgrades beside the live session.
const ROUTE_CHECK_HEAD_START_MS = 500;
// A reachable LAN answers about as soon as a farther route does, so once a
// farther direct route has answered, a LAN still silent gets only this long,
// even the one used last: a better-route check moves back to it if it answers.
const NEARBY_ROUTE_GRACE_MS = 100;

interface RouteCheckResult {
  readonly check: RouteCheck;
  readonly descriptor?: ExecutionEnvironmentDescriptor;
}

function preparedKeepsItsHost(prepared: PreparedConnection): boolean {
  if (prepared.httpBaseUrl.startsWith("https:")) return true;
  if (prepared.target._tag !== "PrimaryConnectionTarget") {
    return false;
  }
  try {
    return directAddressKind(new URL(prepared.httpBaseUrl).hostname) === "loopback";
  } catch {
    return false;
  }
}

export interface ConnectionConnectOptions {
  /** Cooled-down routes attempted only after every non-cooled route fails. */
  readonly cooledDownRouteIds?: ReadonlySet<string>;
  /** SSH routes whose preparation used up the last setup go last, even after cooled-down routes. */
  readonly stalledSshRouteIds?: ReadonlySet<string>;
  /** Zero-based retry offset rotating silent fallback attempts so no silent route starves. */
  readonly silentRouteOffset?: number;
  /** Remembered route that keeps its own head start ahead of same-kind peers. */
  readonly prioritizedRouteId?: string;
  /** Dials this route alone; the others stay in the entry for a credential it borrows. */
  readonly onlyRouteId?: string;
}

export class ConnectionDriver extends Context.Service<
  ConnectionDriver,
  {
    readonly connect: (
      entry: ConnectionCatalogEntry,
      reportProgress: (progress: ConnectionDriverProgress) => Effect.Effect<void>,
      options?: ConnectionConnectOptions,
    ) => Effect.Effect<EnvironmentConnectionLease, ConnectionAttemptError, Scope.Scope>;
    readonly preflight: (
      entry: ConnectionCatalogEntry,
      route: ConnectionRoute,
    ) => Effect.Effect<RoutePreflight>;
    /** Asks the host behind a live session to answer a fresh request on the session's own origin. */
    readonly checkHost: (prepared: PreparedConnection) => Effect.Effect<RouteCheck>;
    /** Clears in-memory session state (such as config digests) when an environment is removed. */
    readonly forgetEnvironment: (environmentId: EnvironmentId) => Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/connection/driver/ConnectionDriver") {}

const connectOverRoutes = Effect.fn("ConnectionDriver.connectOverRoutes")(function* <R>(
  entry: ConnectionCatalogEntry,
  checkRoute: (route: ConnectionRoute) => Effect.Effect<RouteCheckResult>,
  connectRoute: (
    route: ConnectionRoute,
    verifiedDescriptor?: ExecutionEnvironmentDescriptor,
  ) => Effect.Effect<RouteConnection, ConnectionAttemptError, R | Scope.Scope>,
  routeOrder: RouteOrder = "responsive",
  options?: ConnectionConnectOptions,
) {
  const allRoutes = usableRoutes(entry).filter(
    (route) =>
      options?.onlyRouteId === undefined || connectionRouteId(route.target) === options.onlyRouteId,
  );
  const attemptScope = yield* Scope.Scope;
  let transient: ConnectionAttemptError | undefined;
  // Kept when `transient` is set aside below, so a relay refusal never ends retries.
  let firstTransient: ConnectionAttemptError | undefined;
  let blocked: ConnectionAttemptError | undefined;
  let relayRefused: ConnectionAttemptError | undefined;
  const refusedRouteIds: Array<string> = [];
  // Each route gets its own scope so a half-open session closes before the next try.
  const attempt = Effect.fnUntraced(function* (
    route: ConnectionRoute,
    verifiedDescriptor?: ExecutionEnvironmentDescriptor,
  ) {
    const routeScope = yield* Scope.fork(attemptScope);
    const result = yield* connectRoute(route, verifiedDescriptor).pipe(
      Scope.provide(routeScope),
      Effect.onError((cause) => Scope.close(routeScope, Exit.failCause(cause))),
      Effect.result,
    );
    if (result._tag === "Failure") {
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
    }
    return result;
  });

  const tryTier = Effect.fnUntraced(function* (
    routes: ReadonlyArray<ConnectionRoute>,
  ): Effect.fn.Return<EnvironmentConnectionLease | undefined, ConnectionAttemptError, R> {
    // Scoped to this tier so a transient error in the non-cooled tier never skips silent fallbacks
    // in the cooled tier.
    let tierHasTransient = false;
    const attemptInTier = (
      route: ConnectionRoute,
      verifiedDescriptor?: ExecutionEnvironmentDescriptor,
    ) =>
      attempt(route, verifiedDescriptor).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            if (result._tag === "Failure" && result.failure._tag === "ConnectionTransientError") {
              tierHasTransient = true;
            }
          }),
        ),
      );
    if (
      routes.length === 1 &&
      ((blocked ?? relayRefused) === undefined || transient !== undefined)
    ) {
      const result = yield* attemptInTier(routes[0]!);
      if (result._tag === "Success") return { ...result.success, refusedRouteIds };
      if (result.failure.reason === "unsupported") return yield* result.failure;
      return undefined;
    }
    const checks = yield* Effect.forEach(routes, (route) => Effect.forkChild(checkRoute(route)));
    const headStart =
      routeOrder === "responsive"
        ? yield* Effect.forkChild(Effect.sleep(ROUTE_CHECK_HEAD_START_MS))
        : undefined;
    const isNearby = routes.map((route) => {
      const kind = connectionRouteKind(route);
      return kind === "loopback" || kind === "lan";
    });
    const nearbyHeadStart =
      headStart === undefined || !isNearby.includes(false)
        ? headStart
        : yield* Effect.raceAll(
            checks
              .filter((_, index) => !isNearby[index])
              .map((check) =>
                Fiber.join(check).pipe(
                  Effect.filterOrFail((answer) => answer.check === "answered"),
                ),
              ),
          ).pipe(
            Effect.andThen(Effect.sleep(NEARBY_ROUTE_GRACE_MS)),
            Effect.catch(() => Effect.never),
            Effect.raceFirst(Fiber.join(headStart)),
            Effect.forkChild,
          );
    const silent: Array<{ readonly route: ConnectionRoute; readonly index: number }> = [];
    const stillSilent: typeof silent = [];
    for (let start = 0; start < routes.length;) {
      const kind = connectionRouteKind(routes[start]!);
      let end = start + 1;
      const isPrioritized =
        options?.prioritizedRouteId !== undefined &&
        connectionRouteId(routes[start]!.target) === options.prioritizedRouteId;
      if (headStart !== undefined && !isPrioritized) {
        while (end < routes.length && connectionRouteKind(routes[end]!) === kind) {
          end += 1;
        }
      }
      const patience = isNearby[start] ? nearbyHeadStart : headStart;
      if (end - start === 1) {
        const route = routes[start]!;
        const checked = Fiber.join(checks[start]!);
        const check = yield* patience === undefined
          ? checked
          : Effect.raceFirst(
              checked,
              Fiber.join(patience).pipe(Effect.as<RouteCheckResult>({ check: "silent" })),
            );
        if (check.check === "silent") {
          (headStart === undefined ? stillSilent : silent).push({ route, index: start });
        } else {
          const result = yield* attemptInTier(
            route,
            routeKeepsItsHost(route) ? check.descriptor : undefined,
          );
          if (result._tag === "Success") {
            return { ...result.success, refusedRouteIds };
          }
          // An incompatible server is the same server on every route.
          if (result.failure.reason === "unsupported") return yield* result.failure;
        }
      } else {
        // Multiple routes share the same tier (e.g. work LAN and home LAN): race their checks so a
        // reachable peer connects immediately instead of waiting out a silent peer's head start.
        const pending = Array.from({ length: end - start }, (_, offset) => ({
          route: routes[start + offset]!,
          index: start + offset,
        }));
        while (pending.length > 0) {
          const raced = yield* Effect.raceAllFirst([
            ...pending.map((candidate, position) =>
              Fiber.join(checks[candidate.index]!).pipe(
                Effect.map((check) => ({ _tag: "Checked" as const, candidate, position, check })),
              ),
            ),
            Fiber.join(patience!).pipe(Effect.as({ _tag: "HeadStartExpired" as const })),
          ]);
          if (raced._tag === "HeadStartExpired") {
            silent.push(...pending);
            break;
          }
          pending.splice(raced.position, 1);
          if (raced.check.check === "silent") {
            silent.push(raced.candidate);
            continue;
          }
          const result = yield* attemptInTier(
            raced.candidate.route,
            routeKeepsItsHost(raced.candidate.route) ? raced.check.descriptor : undefined,
          );
          if (result._tag === "Success") {
            return { ...result.success, refusedRouteIds };
          }
          if (result.failure.reason === "unsupported") return yield* result.failure;
        }
      }
      start = end;
    }
    while (silent.length > 0) {
      const { candidate, position, check } = yield* Effect.raceAllFirst(
        silent.map((candidate, position) =>
          Fiber.join(checks[candidate.index]!).pipe(
            Effect.map((check) => ({ candidate, position, check })),
          ),
        ),
      );
      silent.splice(position, 1);
      if (check.check === "silent") {
        stillSilent.push(candidate);
        continue;
      }
      const result = yield* attemptInTier(
        candidate.route,
        routeKeepsItsHost(candidate.route) ? check.descriptor : undefined,
      );
      if (result._tag === "Success") return { ...result.success, refusedRouteIds };
      if (result.failure.reason === "unsupported") return yield* result.failure;
    }
    stillSilent.sort((left, right) => left.index - right.index);
    const offset =
      routeOrder === "responsive" && stillSilent.length > 1
        ? (options?.silentRouteOffset ?? 0) % stillSilent.length
        : 0;
    const orderedSilent =
      offset === 0 ? stillSilent : [...stillSilent.slice(offset), ...stillSilent.slice(0, offset)];
    for (const { route } of orderedSilent) {
      // A route still silent after its whole check can hold the attempt open far
      // longer than the check did. Once another route in this tier failed in a way
      // that retries, the retry reaches the next rotated silent route sooner than waiting here.
      if (tierHasTransient) break;
      const hadTransientBefore = transient !== undefined;
      const result = yield* attemptInTier(route);
      if (result._tag === "Success") return { ...result.success, refusedRouteIds };
      if (result.failure.reason === "unsupported") return yield* result.failure;
      // A route that never answered cannot explain why a host that answered refused,
      // but it must not discard a transient error already recorded before this silent attempt.
      if (!hadTransientBefore && (blocked ?? relayRefused) !== undefined) transient = undefined;
      // A host refusal parks the supervisor instead of retrying, so finish remaining silent
      // routes in this tier; a relay refusal retries with silent-route rotation so breaking keeps
      // single-attempt latency bounded.
      if (!hadTransientBefore && blocked !== undefined) tierHasTransient = false;
    }
    return undefined;
  });

  const ready: Array<ConnectionRoute> = [];
  const cooled: Array<ConnectionRoute> = [];
  const stalled: Array<ConnectionRoute> = [];
  for (const route of allRoutes) {
    const id = connectionRouteId(route.target);
    if (options?.stalledSshRouteIds?.has(id)) stalled.push(route);
    else if (options?.cooledDownRouteIds?.has(id)) cooled.push(route);
    else ready.push(route);
  }

  for (const tier of [ready, cooled, stalled]) {
    if (tier.length === 0) continue;
    const connected = yield* tryTier(tier);
    if (connected !== undefined) return connected;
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

const preflightRoute = (
  check: Effect.Effect<RouteCheckResult>,
  prepare: (
    verifiedDescriptor?: ExecutionEnvironmentDescriptor,
  ) => Effect.Effect<unknown, ConnectionAttemptError>,
): Effect.Effect<RoutePreflight> =>
  check.pipe(
    Effect.flatMap((result): Effect.Effect<RoutePreflight> =>
      result.check !== "answered"
        ? Effect.succeed(result.check)
        : prepare(result.descriptor).pipe(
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

  // The descriptor is public, so this sends no credential to whatever
  // answers at a saved LAN address on a different network.
  const checkDescriptor = (
    httpBaseUrl: string,
    environmentId: string,
    keepsItsHost: boolean,
  ): Effect.Effect<RouteCheckResult> =>
    fetchRemoteEnvironmentDescriptor({
      httpBaseUrl,
      timeoutMs: ROUTE_CHECK_TIMEOUT_MS,
      // Probe timeout is 2.5s while hedging waits 2s; a second request would only run for 500ms.
      hedge: false,
    }).pipe(
      Effect.option,
      // The connect this check leads to skips its own read. Every answer, even a
      // failure, replaces what an older check remembered.
      Effect.tap((descriptor) =>
        remote.rememberCheckedDescriptor(httpBaseUrl, descriptor, keepsItsHost),
      ),
      Effect.map((descriptor): RouteCheckResult =>
        Option.isSome(descriptor) && descriptor.value.environmentId === environmentId
          ? { check: "answered", descriptor: descriptor.value }
          : { check: "silent" },
      ),
      // A cached descriptor would answer for a host that cannot be reached.
      Effect.provideService(FetchHttpClient.RequestInit, { cache: "no-store" }),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

  const checkRoute = (
    entry: ConnectionCatalogEntry,
    route: ConnectionRoute,
  ): Effect.Effect<RouteCheckResult> => {
    const httpBaseUrl = routeHttpBaseUrl(route);
    if (httpBaseUrl === null) return Effect.succeed<RouteCheckResult>({ check: "unchecked" });
    return checkDescriptor(httpBaseUrl, entry.target.environmentId, routeKeepsItsHost(route)).pipe(
      Effect.withSpan("ConnectionDriver.checkRoute", {
        attributes: { "connection.target.kind": route.target._tag },
      }),
    );
  };

  const checkHost = (prepared: PreparedConnection) =>
    checkDescriptor(
      prepared.httpBaseUrl,
      prepared.environmentId,
      preparedKeepsItsHost(prepared),
    ).pipe(
      Effect.map((result) => result.check),
      Effect.withSpan("ConnectionDriver.checkHost", {
        attributes: { "connection.target.kind": prepared.target._tag },
      }),
    );

  const probeDescriptor = (
    prepared: PreparedConnection,
  ): Effect.Effect<
    | { readonly _tag: "compatible"; readonly descriptor: ExecutionEnvironmentDescriptor }
    | { readonly _tag: "blocked"; readonly error: ConnectionBlockedError }
    | { readonly _tag: "unavailable" }
  > =>
    fetchRemoteEnvironmentDescriptor({
      httpBaseUrl: prepared.httpBaseUrl,
      timeoutMs: ROUTE_CHECK_TIMEOUT_MS,
      hedge: false,
    }).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { cache: "no-store" }),
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.map((descriptor) => {
        if (descriptor.environmentId !== prepared.environmentId) {
          // A cached relay endpoint URL may have been reassigned; let relay retry re-bootstrap it.
          return prepared.target._tag === "RelayConnectionTarget"
            ? ({ _tag: "unavailable" } as const)
            : ({
                _tag: "blocked",
                error: environmentMismatchError({
                  expected: prepared.environmentId,
                  actual: descriptor.environmentId,
                }),
              } as const);
        }
        const compatibilityError = orchestrationProtocolCompatibilityError(descriptor);
        return compatibilityError !== null
          ? ({ _tag: "blocked", error: compatibilityError } as const)
          : ({ _tag: "compatible", descriptor } as const);
      }),
      Effect.orElseSucceed(() => ({ _tag: "unavailable" }) as const),
    );

  const probeDirectBearerHandshakeFailure = (
    prepared: PreparedConnection,
    bearerToken: string,
    transportError: ConnectionAttemptError,
  ) =>
    // Direct-header WebSockets skip /api/auth/websocket-ticket on the happy path, so
    // an HTTP 401/403 upgrade rejection surfaces as a generic transport error until probed.
    issueRemoteWebSocketTicket({
      httpBaseUrl: prepared.httpBaseUrl,
      bearerToken,
      use: "rpc",
      timeoutMs: ROUTE_CHECK_TIMEOUT_MS,
    }).pipe(
      Effect.mapError((error) =>
        mapRemoteEnvironmentError(
          error,
          prepared.target._tag === "SshConnectionTarget" ? "ssh" : "direct",
        ),
      ),
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.matchEffect({
        onSuccess: () => Effect.fail(transportError),
        onFailure: (mapped) =>
          Effect.fail(
            mapped._tag === "ConnectionBlockedError" &&
              (mapped.reason === "authentication" || mapped.reason === "permission")
              ? mapped
              : transportError,
          ),
      }),
    );

  const dialPrepared = Effect.fnUntraced(function* (
    prepared: PreparedConnection,
    reportProgress: (progress: ConnectionDriverProgress) => Effect.Effect<void>,
  ) {
    const parentScope = yield* Scope.Scope;
    const dialScope = yield* Scope.fork(parentScope);
    return yield* Effect.gen(function* () {
      yield* reportProgress({ stage: "opening", prepared });
      const opened = yield* sessions.connect(prepared);
      yield* reportProgress({ stage: "synchronizing", prepared, session: opened });
      yield* opened.ready;
      return opened;
    }).pipe(
      Scope.provide(dialScope),
      Effect.onError((cause) => Scope.close(dialScope, Exit.failCause(cause))),
    );
  });

  const connect = Effect.fn("ConnectionDriver.connect")(function* (
    entry: ConnectionCatalogEntry,
    reportProgress: (progress: ConnectionDriverProgress) => Effect.Effect<void>,
    options?: ConnectionConnectOptions,
  ) {
    const target = entry.target;
    yield* Effect.annotateCurrentSpan({
      "connection.environment.id": target.environmentId,
      "connection.target.kind": target._tag,
      "connection.route.count": connectionRoutes(entry).length,
    });
    yield* reportProgress({ stage: "preparing" });
    return yield* connectOverRoutes(
      entry,
      (route) => checkRoute(entry, route),
      Effect.fnUntraced(function* (route, verifiedDescriptor) {
        // A failed route must not be blamed for time the next route's check spends.
        const prepareRoute = (prepareOptions: ConnectionResolver.ConnectionPrepareOptions) =>
          reportProgress({ stage: "preparing", target: route.target }).pipe(
            Effect.andThen(resolver.prepare(routeEntry(entry, route), prepareOptions)),
            Effect.tapError(() => reportProgress({ stage: "preparing" })),
          );
        const fastPath = {
          usedCachedDescriptor: false,
          usedCachedTicket: false,
          usedDirectHeaders: false,
        };
        let prepared = yield* prepareRoute({
          ...(verifiedDescriptor === undefined ? {} : { verifiedDescriptor }),
          onFastPath: (usage) => {
            fastPath.usedCachedDescriptor ||= usage.usedCachedDescriptor;
            fastPath.usedCachedTicket ||= usage.usedCachedTicket;
            fastPath.usedDirectHeaders ||= usage.usedDirectHeaders;
          },
        });
        const retryPrepared = Effect.fnUntraced(function* (
          retryOptions: ConnectionResolver.ConnectionPrepareOptions,
        ) {
          const refreshed = yield* prepareRoute(retryOptions);
          prepared = refreshed;
          return yield* dialPrepared(refreshed, reportProgress);
        });
        const session = yield* dialPrepared(prepared, reportProgress).pipe(
          Effect.catchIf(
            (error) =>
              (error._tag === "ConnectionTransientError" &&
                error.reason === "transport" &&
                (fastPath.usedCachedDescriptor ||
                  fastPath.usedCachedTicket ||
                  fastPath.usedDirectHeaders)) ||
              (error._tag === "ConnectionBlockedError" &&
                error.reason === "unsupported" &&
                fastPath.usedCachedDescriptor),
            (dialError) =>
              Effect.gen(function* () {
                yield* remote.evictConnectionCaches({
                  environmentId: prepared.environmentId,
                  httpBaseUrl: prepared.httpBaseUrl,
                });
                let verifiedDescriptor: ExecutionEnvironmentDescriptor | undefined;
                if (fastPath.usedCachedDescriptor) {
                  // Probe descriptor compatibility before any ws-ticket request so a downgraded
                  // server's 401/403/404/426 ticket response or undecodable config never masks serverUpdateRequired.
                  const probed = yield* probeDescriptor(prepared);
                  if (probed._tag === "blocked") {
                    return yield* probed.error;
                  }
                  if (probed._tag === "compatible") {
                    verifiedDescriptor = probed.descriptor;
                  }
                }
                if (dialError._tag === "ConnectionBlockedError") {
                  return yield* dialError;
                }
                const auth = prepared.httpAuthorization;
                if (auth?._tag === "Dpop") {
                  if (fastPath.usedCachedTicket || fastPath.usedDirectHeaders) {
                    return yield* retryPrepared({
                      bypassFastPath: true,
                      ...(verifiedDescriptor === undefined ? {} : { verifiedDescriptor }),
                    });
                  }
                  return yield* dialError;
                }
                if (auth?._tag === "Bearer") {
                  if (fastPath.usedDirectHeaders) {
                    return yield* probeDirectBearerHandshakeFailure(
                      prepared,
                      auth.token,
                      dialError,
                    ).pipe(
                      Effect.catchIf(
                        (error) =>
                          prepared.target._tag === "PrimaryConnectionTarget" &&
                          error._tag === "ConnectionBlockedError" &&
                          (error.reason === "authentication" || error.reason === "permission"),
                        () =>
                          retryPrepared({
                            bypassFastPath: true,
                            rejectedPrimaryBearerToken: auth.token,
                          }),
                      ),
                    );
                  }
                  if (fastPath.usedCachedTicket) {
                    return yield* retryPrepared({
                      bypassFastPath: true,
                      ...(verifiedDescriptor === undefined ? {} : { verifiedDescriptor }),
                    });
                  }
                  return yield* dialError;
                }
                return yield* dialError;
              }),
          ),
        );
        const liveConfig = yield* session.currentInitialConfig;
        if (Option.isSome(liveConfig)) {
          const liveDescriptor = liveConfig.value.environment;
          if (liveDescriptor.environmentId !== prepared.environmentId) {
            yield* remote.evictConnectionCaches({
              environmentId: prepared.environmentId,
              httpBaseUrl: prepared.httpBaseUrl,
            });
            return yield* environmentMismatchError({
              expected: prepared.environmentId,
              actual: liveDescriptor.environmentId,
            });
          }
          const compatibilityError = orchestrationProtocolCompatibilityError(liveDescriptor);
          if (compatibilityError !== null) {
            yield* remote.evictConnectionCaches({
              environmentId: prepared.environmentId,
              httpBaseUrl: prepared.httpBaseUrl,
            });
            return yield* compatibilityError;
          }
          prepared = { ...prepared, descriptor: liveDescriptor };
          const isSameOriginCookiePrimary =
            prepared.target._tag === "PrimaryConnectionTarget" &&
            (prepared.httpAuthorization === null || prepared.httpAuthorization === undefined);
          if (prepared.httpBaseUrl.startsWith("https:") || isSameOriginCookiePrimary) {
            yield* remote.refreshVerifiedHttpsDescriptor({
              expectedEnvironmentId: prepared.environmentId,
              httpBaseUrl: prepared.httpBaseUrl,
              descriptor: liveDescriptor,
              ...(isSameOriginCookiePrimary ? { allowSameOriginCookiePrimary: true } : {}),
            });
          }
        }
        // The server closes a socket when its session expires, unless the same key renewed it.
        if (prepared.httpAuthorization?._tag === "Dpop") {
          yield* remote
            .renewDpopBeforeExpiry({
              expectedEnvironmentId: prepared.environmentId,
              expiresAtEpochMs: prepared.httpAuthorization.expiresAtEpochMs,
              ...(prepared.httpAuthorization.directConnection
                ? { directConnection: prepared.httpAuthorization.directConnection }
                : prepared.target._tag === "RelayConnectionTarget"
                  ? {}
                  : { directHttpBaseUrl: prepared.httpBaseUrl }),
            })
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning("Could not renew the connection's credential.", { error }),
              ),
              Effect.forkScoped,
            );
        }
        return { prepared, session } satisfies RouteConnection;
      }),
      routeOrder,
      options,
    );
  });

  const preflight = (entry: ConnectionCatalogEntry, route: ConnectionRoute) =>
    preflightRoute(
      sendsTokenInClear(connectionRoutes(entry), route)
        ? Effect.succeed<RouteCheckResult>({ check: "silent" })
        : checkRoute(entry, route),
      (verifiedDescriptor) =>
        resolver.prepare(routeEntry(entry, route), {
          ...(verifiedDescriptor !== undefined && routeKeepsItsHost(route)
            ? { verifiedDescriptor }
            : {}),
          bypassFastPath: true,
        }),
    ).pipe(Effect.withSpan("ConnectionDriver.preflight"));

  const forgetEnvironment = (environmentId: EnvironmentId) => sessions.forget(environmentId);

  return ConnectionDriver.of({ connect, preflight, checkHost, forgetEnvironment });
});

export const layer = Layer.effect(ConnectionDriver, make);
