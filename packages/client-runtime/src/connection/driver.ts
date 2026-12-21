import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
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
      readonly routeId?: string;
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
const RESUME_HOST_CHECK_INTERVAL_MS = 300;
// Preferred direct routes share one head start, so a relay connection does not
// wait the full probe timeout for a LAN the device has already left. A route
// that misses it connects over relay, then moves to the preferred address.
const ROUTE_CHECK_HEAD_START_MS = 500;

export interface ConnectionConnectOptions {
  readonly retry?: boolean;
  readonly replacing?: PreparedConnection;
  readonly resumeTime?: Effect.Effect<bigint>;
  /** Cooled-down routes attempted only after every non-cooled route fails. */
  readonly cooledDownRouteIds?: ReadonlySet<string>;
  /** Zero-based retry offset rotating silent fallback attempts so no silent route starves. */
  readonly silentRouteOffset?: number;
  readonly priority?: { readonly routeId: string; readonly preflighted: boolean };
  /** A live route change must never fall back to the socket it already has. */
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
  checkRoute: (route: ConnectionRoute) => Effect.Effect<RouteCheck>,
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
  const refusedRouteIds: Array<string> = [];
  // Each route gets its own scope so a half-open session closes before the next try.
  const attempt = Effect.fnUntraced(function* (route: ConnectionRoute, parent = attemptScope) {
    const routeScope = yield* Scope.fork(parent);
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
    const attemptInTier = (route: ConnectionRoute, parent = attemptScope) =>
      attempt(route, parent).pipe(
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
    let checks = yield* Effect.forEach(routes, (route) => Effect.forkChild(checkRoute(route)));
    const headStart =
      routeOrder === "responsive"
        ? yield* Effect.forkChild(Effect.sleep(ROUTE_CHECK_HEAD_START_MS))
        : undefined;
    // A network change can start the checks before the app wakes. Keep waiting
    // for resume until a preferred address answers or all have failed.
    const previous = options?.replacing;
    const activeIndex = previous
      ? routes.findIndex(
          (route) => connectionRouteId(route.target) === connectionRouteId(previous.target),
        )
      : -1;
    if (activeIndex > 0 && options?.resumeTime) {
      const preferred = checks.slice(0, activeIndex);
      const answers = preferred.map((check, index) =>
        Fiber.join(check).pipe(
          Effect.filterOrFail((result) => result === "answered"),
          Effect.as(index),
        ),
      );
      const better = yield* Effect.gen(function* () {
        // Checks run in parallel. Match the supervisor's saved order so its
        // next route check won't replace a faster address of the same kind.
        for (const [index, check] of preferred.entries()) {
          if ((yield* Fiber.join(check)) === "answered") return index;
        }
        return undefined;
      }).pipe(Effect.forkChild);
      const resumedAt = yield* Effect.raceAllFirst([
        options.resumeTime,
        Fiber.join(better).pipe(Effect.asVoid),
        ...(headStart ? [Fiber.join(headStart)] : []),
      ]);
      if (resumedAt !== undefined) {
        const provisional = yield* Scope.fork(attemptScope);
        const dial = yield* attemptInTier(routes[activeIndex]!, provisional).pipe(
          Effect.forkIn(provisional),
        );
        // At the deadline take the best answer so far, even if the tunnel
        // is still opening. With no answers, let the next live route win.
        const elapsed = (yield* Clock.monotonicTimeNanos) - resumedAt;
        const remaining =
          Duration.toNanosUnsafe(Duration.millis(ROUTE_CHECK_HEAD_START_MS)) - elapsed;
        const winner = yield* Fiber.join(better).pipe(
          Effect.timeoutOrElse({
            duration: Duration.nanos(remaining > 0n ? remaining : 0n),
            orElse: () => {
              const index = preferred.findIndex((check) => {
                const exit = check.pollUnsafe();
                return exit && Exit.isSuccess(exit) && exit.value === "answered";
              });
              if (index >= 0) return Effect.succeed(index);
              return Effect.raceFirst(
                Fiber.join(dial).pipe(Effect.as(undefined)),
                Effect.raceAll(answers).pipe(Effect.orElseSucceed(() => undefined)),
              );
            },
          }),
          Effect.forkChild,
        );
        let first =
          (yield* Effect.raceFirst(Fiber.join(dial), Fiber.join(winner))) ??
          (yield* Fiber.join(dial));
        if (typeof first !== "number" && first._tag === "Success") {
          const index = yield* Fiber.join(winner);
          if (index === undefined) return { ...first.success, refusedRouteIds };
          first = index;
        }
        // A half-open socket may take a second to close. Do not make LAN wait for it.
        yield* Scope.close(provisional, Exit.void).pipe(
          Effect.forkIn(attemptScope, { startImmediately: true, uninterruptible: true }),
        );
        const index = typeof first === "number" ? first : activeIndex;
        const result = typeof first === "number" ? yield* attemptInTier(routes[first]!) : first;
        if (result._tag === "Success") return { ...result.success, refusedRouteIds };
        if (result.failure.reason === "unsupported") return yield* result.failure;
        routes = routes.filter((_, position) => position !== index);
        checks = checks.filter((_, position) => position !== index);
      }
    }
    const silent: Array<{ readonly route: ConnectionRoute; readonly index: number }> = [];
    const stillSilent: typeof silent = [];
    for (let start = 0; start < routes.length;) {
      const kind = connectionRouteKind(routes[start]!);
      let end = start + 1;
      const priority =
        options?.priority?.routeId === connectionRouteId(routes[start]!.target)
          ? options.priority
          : undefined;
      if (headStart !== undefined && !priority && !previous) {
        while (end < routes.length && connectionRouteKind(routes[end]!) === kind) {
          end += 1;
        }
      }
      if (end - start === 1) {
        const route = routes[start]!;
        const checked = Fiber.join(checks[start]!);
        // A live preflight proved this route works. Giving it only the startup
        // head start can switch a slow LAN straight back to the same tunnel.
        const check = yield* headStart === undefined || priority?.preflighted
          ? checked
          : Effect.raceFirst(checked, Fiber.join(headStart).pipe(Effect.as<RouteCheck>("silent")));
        if (check === "silent") {
          (headStart === undefined ? stillSilent : silent).push({ route, index: start });
        } else {
          const result = yield* attemptInTier(route);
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
            Fiber.join(headStart!).pipe(Effect.as({ _tag: "HeadStartExpired" as const })),
          ]);
          if (raced._tag === "HeadStartExpired") {
            silent.push(...pending);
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
      const { candidate, position, check } = yield* Effect.raceAllFirst(
        silent.map((candidate, position) =>
          Fiber.join(checks[candidate.index]!).pipe(
            Effect.map((check) => ({ candidate, position, check })),
          ),
        ),
      );
      silent.splice(position, 1);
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
  const checkDescriptor = (httpBaseUrl: string, environmentId: string, keepsItsHost: boolean) =>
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
      Effect.map((descriptor): RouteCheck =>
        Option.exists(descriptor, (value) => value.environmentId === environmentId)
          ? "answered"
          : "silent",
      ),
      // A cached descriptor would answer for a host that cannot be reached.
      Effect.provideService(FetchHttpClient.RequestInit, { cache: "no-store" }),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

  const checkRoute = (entry: ConnectionCatalogEntry, route: ConnectionRoute) => {
    const httpBaseUrl = routeHttpBaseUrl(route);
    if (httpBaseUrl === null) return Effect.succeed<RouteCheck>("unchecked");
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
      prepared.httpBaseUrl.startsWith("https:"),
    ).pipe(
      Effect.withSpan("ConnectionDriver.checkHost", {
        attributes: { "connection.target.kind": prepared.target._tag },
      }),
    );

  // The HTTP pool can keep a silent connection across a network change. A
  // second public request can open a fresh one while the first is stuck.
  const checkResumeHost = Effect.fn("ConnectionDriver.checkResumeHost")(
    function* (previous: PreparedConnection, hasAlternative: boolean) {
      const check = checkHost(previous);
      const first = yield* Effect.forkChild(check);
      // Leave time for a fresh connection to answer within the route head start.
      if (hasAlternative) {
        const early = yield* Fiber.join(first).pipe(Effect.timeoutOption("50 millis"));
        if (Option.isSome(early)) return early.value === "silent" ? yield* check : early.value;
      }
      const second = hasAlternative
        ? check
        : check.pipe(Effect.delay(RESUME_HOST_CHECK_INTERVAL_MS));
      return yield* Effect.raceAll(
        [Fiber.join(first), second, second.pipe(Effect.delay(RESUME_HOST_CHECK_INTERVAL_MS))].map(
          (probe) => probe.pipe(Effect.filterOrFail((result) => result !== "silent")),
        ),
      );
    },
    // A shorter timeout here would bypass saved priority for slow direct routes.
    (effect, previous, hasAlternative) =>
      Effect.timeout(
        effect,
        hasAlternative && previous.target._tag === "BearerConnectionTarget"
          ? ROUTE_CHECK_TIMEOUT_MS
          : "1 second",
      ),
    Effect.orElseSucceed(() => "silent" as const),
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
    const previous = options?.replacing;
    // The route race needs HTTP even when the upgrade itself needs no ticket.
    // Keep this lazy so a single header-capable route still opens directly.
    const socketFirst = previous && (yield* remote.canResumeWithUpgrade(previous));
    const routes = usableRoutes(entry);
    // With only a tunnel, the ticket already has its endpoint. Start the
    // public check on the old HTTP connection, then request the ticket in parallel.
    const singleTunnel =
      previous?.target._tag === "RelayConnectionTarget" &&
      routes.length === 1 &&
      connectionRouteId(routes[0]!.target) === connectionRouteId(previous.target);
    if (singleTunnel && !socketFirst) {
      yield* Effect.forkChild(checkHost(previous), { startImmediately: true });
    }
    const check =
      previous && !singleTunnel
        ? yield* Effect.cached(checkResumeHost(previous, routes.length > 1))
        : undefined;
    const resumeCheck = (route: ConnectionRoute) =>
      previous &&
      connectionRouteId(route.target) === connectionRouteId(previous.target) &&
      (!socketFirst || routeHttpBaseUrl(route) !== null)
        ? check
        : undefined;
    return yield* connectOverRoutes(
      entry,
      (route) => resumeCheck(route) ?? checkRoute(entry, route),
      Effect.fnUntraced(function* (route) {
        yield* reportProgress({ stage: "preparing", routeId: connectionRouteId(route.target) });
        // A single route skips the route race above.
        const warm = resumeCheck(route);
        if (warm && !socketFirst) yield* warm;
        const routeCatalog = routeEntry(entry, route);
        const open = Effect.fnUntraced(function* (
          prepared: PreparedConnection,
          onOpen?: Effect.Effect<void>,
        ) {
          const directBearerToken =
            prepared.socketHeaders !== undefined && prepared.httpAuthorization?._tag === "Bearer"
              ? prepared.httpAuthorization.token
              : undefined;
          const session = yield* Effect.gen(function* () {
            yield* reportProgress({ stage: "opening", prepared });
            const opened = yield* sessions.connect(prepared, onOpen);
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
          return { prepared, session };
        });
        const candidate = yield* resolver.prepare(routeCatalog, !options?.retry);
        const connectSocket = Effect.gen(function* () {
          if (!candidate.socketHeaders || candidate.httpAuthorization?._tag !== "Dpop") {
            return yield* open(candidate);
          }
          // Native sockets hide upgrade status codes. A fresh descriptor and
          // ticket recover both the route and the host's actual diagnosis.
          const scope = yield* Scope.fork(yield* Scope.Scope);
          const onOpen = remote.recordUpgrade(candidate.httpBaseUrl, true);
          const result = yield* open(candidate, onOpen).pipe(
            Scope.provide(scope),
            Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
            Effect.result,
          );
          if (result._tag === "Success") return result.success;
          yield* remote.recordUpgrade(candidate.httpBaseUrl, false);
          if (result.failure.reason === "timeout") return yield* result.failure;
          yield* reportProgress({ stage: "preparing", routeId: connectionRouteId(route.target) });
          return yield* open(yield* resolver.prepare(routeCatalog));
        });
        const { prepared, session } = yield* connectSocket;
        // The server closes a socket when its session expires, unless the same key renewed it.
        if (prepared.httpAuthorization?._tag === "Dpop") {
          yield* remote
            .renewDpopBeforeExpiry({
              expectedEnvironmentId: prepared.environmentId,
              expiresAtEpochMs: prepared.httpAuthorization.expiresAtEpochMs,
              ...(prepared.httpAuthorization.directConnection
                ? { directConnection: prepared.httpAuthorization.directConnection }
                : {}),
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
