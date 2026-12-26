import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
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
  PreparedConnection,
} from "./model.ts";
import { ConnectionTransientError } from "./model.ts";
import { isHostCredentialRefusal, mapRemoteEnvironmentError } from "./errors.ts";
import * as ConnectionResolver from "./resolver.ts";
import {
  connectionRouteId,
  connectionRouteKind,
  connectionRoutes,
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
// One answer can take 3 to 6 seconds on a weak cellular link, so giving up on it can repeat
// forever. A connect moves on after the usual time, but still uses an answer that comes this late.
const LATE_ANSWER_TIMEOUT_MS = 10_000;
// Preferred direct routes share one head start, so a relay connection does not
// wait the full probe timeout for a LAN the device has already left. A route
// that misses it connects over relay, then upgrades beside the live session.
const ROUTE_CHECK_HEAD_START_MS = 500;
// A reachable LAN answers about as soon as a farther route does, so once a
// farther direct route has answered, a LAN still silent gets only this long,
// even the one used last: a better-route check moves back to it if it answers.
const NEARBY_ROUTE_GRACE_MS = 100;

export interface ConnectionConnectOptions {
  /** Cooled-down routes attempted only after every non-cooled route fails. */
  readonly cooledDownRouteIds?: ReadonlySet<string>;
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
  }
>()("@t3tools/client-runtime/connection/driver/ConnectionDriver") {}

const connectOverRoutes = Effect.fn("ConnectionDriver.connectOverRoutes")(function* <R>(
  entry: ConnectionCatalogEntry,
  checkRoute: (route: ConnectionRoute, askAgain: () => boolean) => Effect.Effect<RouteCheck>,
  connectRoute: (
    route: ConnectionRoute,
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
  // The host answered in the usual time, T3 Connect answered, or a route connected, so the link is
  // not what keeps a route silent. A late answer shows the opposite: other routes can follow.
  let heardBack = false;
  const refusedRouteIds: Array<string> = [];
  // Each route gets its own scope so a half-open session closes before the next try.
  const attempt = Effect.fnUntraced(function* (route: ConnectionRoute) {
    const routeScope = yield* Scope.fork(attemptScope);
    const result = yield* connectRoute(route).pipe(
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
      if (route.target._tag === "RelayConnectionTarget") {
        const { _tag, traceId, httpStatus } = result.failure;
        // Only an answer carries a trace or a status; a timeout can blame the tunnel without one.
        heardBack ||=
          _tag === "ConnectionBlockedError" || traceId !== undefined || httpStatus !== undefined;
      }
      if (isHostCredentialRefusal(result.failure))
        refusedRouteIds.push(connectionRouteId(route.target));
    } else {
      heardBack = true;
    }
    return result;
  });

  interface SilentRoute {
    readonly route: ConnectionRoute;
    readonly index: number;
    readonly check: Fiber.Fiber<RouteCheck>;
  }
  // Direct routes that missed their head start and were not tried since. Their checks still run.
  const listening = new Set<SilentRoute>();
  const lateRoute = Effect.suspend(() =>
    listening.size === 0
      ? Effect.fail("silent" as const)
      : Effect.raceAll(
          [...listening].map((late) =>
            Fiber.join(late.check).pipe(
              Effect.filterOrFail(
                (check) => check === "answered",
                () => "silent" as const,
              ),
              Effect.as(late),
            ),
          ),
        ),
  ).pipe(Effect.tap((late) => Effect.sync(() => listening.delete(late))));

  const tryTier = Effect.fnUntraced(function* (
    routes: ReadonlyArray<ConnectionRoute>,
  ): Effect.fn.Return<EnvironmentConnectionLease | undefined, ConnectionAttemptError, R> {
    // Scoped to this tier so a transient error in the non-cooled tier never skips silent fallbacks
    // in the cooled tier.
    let tierHasTransient = false;
    const attemptInTier = (route: ConnectionRoute) =>
      attempt(route).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            // A late answer can bring in a route of another tier.
            if (
              routes.includes(route) &&
              result._tag === "Failure" &&
              result.failure._tag === "ConnectionTransientError"
            ) {
              tierHasTransient = true;
            }
          }),
        ),
      );
    // T3 Connect can hang on a weak link, and so can a dead route. A direct route that answers late
    // takes over, and this one gets its turn again only if that route fails. T3 Connect first gets
    // the usual time, or a late answer would cut off a sign-in that is nearly done. Nothing
    // interrupts a route that has answered: the host's other routes answer soon after it.
    const attemptUntilAnswer = Effect.fnUntraced(function* (
      route: ConnectionRoute,
      ownCheck?: Fiber.Fiber<RouteCheck>,
    ) {
      const takeover = (
        ownCheck === undefined
          ? Effect.sleep(ROUTE_CHECK_TIMEOUT_MS).pipe(Effect.andThen(lateRoute))
          : Effect.raceFirst(
              Fiber.join(ownCheck).pipe(
                Effect.filterOrElse(
                  (check) => check === "answered",
                  () => Effect.never,
                ),
                Effect.andThen(Effect.fail("answered" as const)),
              ),
              lateRoute,
            )
      ).pipe(Effect.catch(() => Effect.never));
      for (;;) {
        const first = yield* Effect.raceFirst(attemptInTier(route), takeover);
        if (!("route" in first)) return first;
        const result = yield* attemptInTier(first.route);
        if (result._tag === "Success" || result.failure.reason === "unsupported") return result;
      }
    });
    if (
      routes.length === 1 &&
      ((blocked ?? relayRefused) === undefined || transient !== undefined)
    ) {
      const result = yield* attemptUntilAnswer(routes[0]!);
      if (result._tag === "Success") return { ...result.success, refusedRouteIds };
      if (result.failure.reason === "unsupported") return yield* result.failure;
      return undefined;
    }
    const usualTime = yield* Effect.forkChild(Effect.sleep(ROUTE_CHECK_TIMEOUT_MS));
    const checks = yield* Effect.forEach(routes, (route) =>
      // The first request after a wake can hang on a pooled connection that died. Only the route
      // used last can have one, and only the first attempt still knows it.
      checkRoute(
        route,
        () => !heardBack && connectionRouteId(route.target) === options?.prioritizedRouteId,
      ).pipe(
        Effect.tap((check) =>
          Effect.sync(() => {
            if (check === "answered" && usualTime.pollUnsafe() === undefined) heardBack = true;
          }),
        ),
        Effect.forkChild,
      ),
    );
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
                Fiber.join(check).pipe(Effect.filterOrFail((answer) => answer === "answered")),
              ),
          ).pipe(
            Effect.andThen(Effect.sleep(NEARBY_ROUTE_GRACE_MS)),
            Effect.catch(() => Effect.never),
            Effect.raceFirst(Fiber.join(headStart)),
            Effect.forkChild,
          );
    const silent: Array<SilentRoute> = [];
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
        const check = yield* Effect.raceFirst(
          checked,
          Fiber.join(patience ?? usualTime).pipe(Effect.as<RouteCheck>("silent")),
        );
        if (check === "silent") {
          const missed = { route, index: start, check: checks[start]! };
          (headStart === undefined ? stillSilent : silent).push(missed);
          listening.add(missed);
        } else {
          const result = yield* check === "unchecked"
            ? attemptUntilAnswer(route)
            : attemptInTier(route);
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
          check: checks[start + offset]!,
        }));
        while (pending.length > 0) {
          const raced = yield* Effect.raceAllFirst([
            ...pending.map((candidate, position) =>
              Fiber.join(candidate.check).pipe(
                Effect.map((check) => ({ _tag: "Checked" as const, candidate, position, check })),
              ),
            ),
            Fiber.join(patience!).pipe(Effect.as({ _tag: "HeadStartExpired" as const })),
          ]);
          if (raced._tag === "HeadStartExpired") {
            silent.push(...pending);
            for (const missed of pending) listening.add(missed);
            break;
          }
          pending.splice(raced.position, 1);
          if (raced.check === "silent") {
            silent.push(raced.candidate);
            continue;
          }
          const result = yield* attemptInTier(raced.candidate.route);
          if (result._tag === "Success") {
            return { ...result.success, refusedRouteIds };
          }
          if (result.failure.reason === "unsupported") return yield* result.failure;
        }
      }
      start = end;
    }
    while (silent.length > 0) {
      const answer = yield* Effect.raceAllFirst([
        ...silent.map((candidate, position) =>
          Fiber.join(candidate.check).pipe(Effect.map((check) => ({ candidate, position, check }))),
        ),
        Fiber.join(usualTime).pipe(Effect.as(undefined)),
      ]);
      if (answer === undefined) {
        stillSilent.push(...silent);
        break;
      }
      const { candidate, position, check } = answer;
      silent.splice(position, 1);
      listening.delete(candidate);
      if (check === "silent") {
        stillSilent.push(candidate);
        continue;
      }
      const result = yield* attemptInTier(candidate.route);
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
    for (const candidate of orderedSilent) {
      // A route still silent after its whole check can hold the attempt open far
      // longer than the check did. Once another route in this tier failed in a way
      // that retries, the retry reaches the next rotated silent route sooner than waiting here.
      if (tierHasTransient) break;
      const hadTransientBefore = transient !== undefined;
      // Its own late answer must not restart an attempt that may be nearly done.
      listening.delete(candidate);
      const result = yield* attemptUntilAnswer(candidate.route, candidate.check);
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

  const cooledIds = options?.cooledDownRouteIds;
  const tiers: ReadonlyArray<ReadonlyArray<ConnectionRoute>> =
    cooledIds === undefined || cooledIds.size === 0 || allRoutes.length <= 1
      ? [allRoutes]
      : (() => {
          const ready = allRoutes.filter(
            (route) => !cooledIds.has(connectionRouteId(route.target)),
          );
          const cooled = allRoutes.filter((route) =>
            cooledIds.has(connectionRouteId(route.target)),
          );
          return ready.length === 0 || cooled.length === 0 ? [allRoutes] : [ready, cooled];
        })();

  for (const tier of tiers) {
    const connected = yield* tryTier(tier);
    if (connected !== undefined) return connected;
  }
  // On a link that works, this only takes the answers that are already there.
  for (;;) {
    const late = heardBack
      ? [...listening].find(({ check }) => {
          const exit = check.pollUnsafe();
          return exit !== undefined && Exit.isSuccess(exit) && exit.value === "answered";
        })
      : yield* lateRoute.pipe(Effect.orElseSucceed(() => undefined));
    if (late === undefined) break;
    listening.delete(late);
    const result = yield* attempt(late.route);
    if (result._tag === "Success") return { ...result.success, refusedRouteIds };
    if (result.failure.reason === "unsupported") return yield* result.failure;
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

  // The descriptor is public, so this sends no credential to whatever
  // answers at a saved LAN address on a different network.
  const checkDescriptor = (
    httpBaseUrl: string,
    environmentId: string,
    keepsItsHost: boolean,
    askAgain?: () => boolean,
  ) =>
    fetchRemoteEnvironmentDescriptor({
      httpBaseUrl,
      timeoutMs: askAgain === undefined ? ROUTE_CHECK_TIMEOUT_MS : LATE_ANSWER_TIMEOUT_MS,
      // Hedging sends its second request after 2s, which leaves it no time in a short check.
      hedge: askAgain ?? false,
    }).pipe(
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

  const checkRoute = (
    entry: ConnectionCatalogEntry,
    route: ConnectionRoute,
    askAgain?: () => boolean,
  ) => {
    const httpBaseUrl = routeHttpBaseUrl(route);
    if (httpBaseUrl === null) return Effect.succeed<RouteCheck>("unchecked");
    return checkDescriptor(
      httpBaseUrl,
      entry.target.environmentId,
      routeKeepsItsHost(route),
      askAgain,
    ).pipe(
      Effect.withSpan("ConnectionDriver.checkRoute", {
        attributes: { "connection.target.kind": route.target._tag },
      }),
    );
  };

  const checkHost = (prepared: PreparedConnection) =>
    checkDescriptor(
      prepared.httpBaseUrl,
      prepared.environmentId,
      prepared.httpBaseUrl.startsWith("https:"),
    ).pipe(
      Effect.withSpan("ConnectionDriver.checkHost", {
        attributes: { "connection.target.kind": prepared.target._tag },
      }),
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
      (route, askAgain) => checkRoute(entry, route, askAgain),
      Effect.fnUntraced(function* (route) {
        yield* reportProgress({ stage: "preparing" });
        const prepared = yield* resolver.prepare(routeEntry(entry, route));
        const directBearerToken =
          prepared.socketHeaders !== undefined && prepared.httpAuthorization?._tag === "Bearer"
            ? prepared.httpAuthorization.token
            : undefined;
        const session = yield* Effect.gen(function* () {
          yield* reportProgress({ stage: "opening", prepared });
          const opened = yield* sessions.connect(prepared);
          yield* reportProgress({ stage: "synchronizing", prepared, session: opened });
          yield* opened.ready;
          return opened;
        }).pipe(
          Effect.catchIf(
            (error) =>
              directBearerToken !== undefined &&
              error._tag === "ConnectionTransientError" &&
              error.reason === "transport",
            (transportError) =>
              probeDirectBearerHandshakeFailure(prepared, directBearerToken!, transportError),
          ),
        );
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
        ? Effect.succeed("silent" as const)
        : checkRoute(entry, route),
      resolver.prepare(routeEntry(entry, route)),
    ).pipe(Effect.withSpan("ConnectionDriver.preflight"));

  return ConnectionDriver.of({ connect, preflight, checkHost });
});

export const layer = Layer.effect(ConnectionDriver, make);
