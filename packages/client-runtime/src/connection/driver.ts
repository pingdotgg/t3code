import { msg } from "gt-i18n";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import { translatableDetail } from "../errors/translatable.ts";
import * as Clock from "effect/Clock";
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
  /** Saved routes that were dialed during this attempt. */
  readonly attemptedRouteIds?: ReadonlyArray<string>;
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
// A checkRoute answer may be handed directly into the same attempt's prepare while fresh.
const SAME_ATTEMPT_DESCRIPTOR_MAX_AGE_NANOS = 1_000_000_000n;
// Preferred direct routes share one head start, so a relay connection does not
// wait the full probe timeout for a LAN the device has already left. A route
// that misses it connects over relay, then upgrades with a second reconnect.
const ROUTE_CHECK_HEAD_START_MS = 500;

export interface ConnectionConnectOptions {
  /** Cooled-down routes attempted only after every non-cooled route fails. */
  readonly cooledDownRouteIds?: ReadonlySet<string>;
  /** Zero-based retry offset rotating silent fallback attempts so no silent route starves. */
  readonly silentRouteOffset?: number;
  /** Remembered or switch-target route that keeps its own head start ahead of same-kind peers. */
  readonly prioritizedRouteId?: string;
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

type RouteCheckResult =
  | {
      readonly status: "answered";
      readonly descriptor: ExecutionEnvironmentDescriptor;
      readonly checkedAtNanos: bigint;
    }
  | { readonly status: "silent" | "unchecked" };

const SILENT_ROUTE_CHECK: RouteCheckResult = { status: "silent" };
const UNCHECKED_ROUTE_CHECK: RouteCheckResult = { status: "unchecked" };

const freshCheckedDescriptor = (check: RouteCheckResult) =>
  check.status !== "answered"
    ? Effect.succeed<ExecutionEnvironmentDescriptor | undefined>(undefined)
    : Clock.monotonicTimeNanos.pipe(
        Effect.map((now) =>
          now - check.checkedAtNanos <= SAME_ATTEMPT_DESCRIPTOR_MAX_AGE_NANOS
            ? check.descriptor
            : undefined,
        ),
      );

const connectOverRoutes = Effect.fn("ConnectionDriver.connectOverRoutes")(function* <R>(
  entry: ConnectionCatalogEntry,
  checkRoute: (route: ConnectionRoute) => Effect.Effect<RouteCheckResult>,
  connectRoute: (
    route: ConnectionRoute,
    checkedDescriptor?: ExecutionEnvironmentDescriptor,
  ) => Effect.Effect<RouteConnection, ConnectionAttemptError, R | Scope.Scope>,
  routeOrder: RouteOrder = "responsive",
  options?: ConnectionConnectOptions,
) {
  const allRoutes = usableRoutes(entry);
  const attemptScope = yield* Scope.Scope;
  let transient: ConnectionAttemptError | undefined;
  // Kept when `transient` is set aside below, so a relay refusal never ends retries.
  let firstTransient: ConnectionAttemptError | undefined;
  let blocked: ConnectionAttemptError | undefined;
  let relayRefused: ConnectionAttemptError | undefined;
  const refusedRouteIds: Array<string> = [];
  const attemptedRouteIds: Array<string> = [];
  // Each route gets its own scope so a half-open session closes before the next try.
  const attempt = Effect.fnUntraced(function* (
    route: ConnectionRoute,
    checkedDescriptor?: ExecutionEnvironmentDescriptor,
  ) {
    attemptedRouteIds.push(connectionRouteId(route.target));
    const routeScope = yield* Scope.fork(attemptScope);
    const result = yield* connectRoute(route, checkedDescriptor).pipe(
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
      checkedDescriptor?: ExecutionEnvironmentDescriptor,
    ) =>
      attempt(route, checkedDescriptor).pipe(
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
      if (result._tag === "Success")
        return { ...result.success, refusedRouteIds, attemptedRouteIds };
      if (result.failure.reason === "unsupported") return yield* result.failure;
      return undefined;
    }
    const checks = yield* Effect.forEach(routes, (route) => Effect.forkChild(checkRoute(route)));
    const headStart =
      routeOrder === "responsive"
        ? yield* Effect.forkChild(Effect.sleep(ROUTE_CHECK_HEAD_START_MS))
        : undefined;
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
      if (end - start === 1) {
        const route = routes[start]!;
        const checked = Fiber.join(checks[start]!);
        const check = yield* headStart === undefined
          ? checked
          : Effect.raceFirst(checked, Fiber.join(headStart).pipe(Effect.as(SILENT_ROUTE_CHECK)));
        if (check.status === "silent") {
          (headStart === undefined ? stillSilent : silent).push({ route, index: start });
        } else {
          const result = yield* attemptInTier(route, yield* freshCheckedDescriptor(check));
          if (result._tag === "Success") {
            return { ...result.success, refusedRouteIds, attemptedRouteIds };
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
          if (raced.check.status === "silent") {
            silent.push(raced.candidate);
            continue;
          }
          const result = yield* attemptInTier(
            raced.candidate.route,
            yield* freshCheckedDescriptor(raced.check),
          );
          if (result._tag === "Success") {
            return { ...result.success, refusedRouteIds, attemptedRouteIds };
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
      if (check.status === "silent") {
        stillSilent.push(candidate);
        continue;
      }
      const result = yield* attemptInTier(candidate.route, yield* freshCheckedDescriptor(check));
      if (result._tag === "Success")
        return { ...result.success, refusedRouteIds, attemptedRouteIds };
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
      if (result._tag === "Success")
        return { ...result.success, refusedRouteIds, attemptedRouteIds };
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
  check: Effect.Effect<RouteCheckResult>,
  prepare: (
    checkedDescriptor?: ExecutionEnvironmentDescriptor,
  ) => Effect.Effect<unknown, ConnectionAttemptError>,
): Effect.Effect<RoutePreflight> =>
  check.pipe(
    Effect.flatMap((result) =>
      result.status !== "answered"
        ? Effect.succeed<RoutePreflight>(result.status)
        : freshCheckedDescriptor(result).pipe(
            Effect.flatMap(prepare),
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
      Effect.flatMap((descriptor): Effect.Effect<RouteCheckResult> =>
        Option.isSome(descriptor) && descriptor.value.environmentId === environmentId
          ? Clock.monotonicTimeNanos.pipe(
              Effect.map((checkedAtNanos): RouteCheckResult => ({
                status: "answered",
                descriptor: descriptor.value,
                checkedAtNanos,
              })),
            )
          : Effect.succeed(SILENT_ROUTE_CHECK),
      ),
      // A cached descriptor would answer for a host that cannot be reached.
      Effect.provideService(FetchHttpClient.RequestInit, { cache: "no-store" }),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

  const checkRoute = (entry: ConnectionCatalogEntry, route: ConnectionRoute) => {
    const httpBaseUrl = routeHttpBaseUrl(route);
    if (httpBaseUrl === null) return Effect.succeed(UNCHECKED_ROUTE_CHECK);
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
      Effect.map((result): RouteCheck => result.status),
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
      (route) => checkRoute(entry, route),
      Effect.fnUntraced(function* (route, checkedDescriptor) {
        yield* reportProgress({ stage: "preparing" });
        const prepared = yield* resolver.prepare(routeEntry(entry, route), {
          allowDirectWebSocketHeaders: true,
          ...(checkedDescriptor === undefined ? {} : { checkedDescriptor }),
        });
        const directBearerToken =
          prepared.socketHeaders !== undefined && prepared.httpAuthorization?._tag === "Bearer"
            ? prepared.httpAuthorization.token
            : undefined;
        const isDirectDpopHeader =
          prepared.socketHeaders !== undefined &&
          prepared.httpAuthorization?._tag === "Dpop" &&
          prepared.httpAuthorization.directConnection !== undefined;
        const openSession = Effect.fn("ConnectionDriver.openSession")(function* (
          candidate: PreparedConnection,
        ) {
          yield* reportProgress({ stage: "opening", prepared: candidate });
          const opened = yield* sessions.connect(candidate);
          yield* reportProgress({ stage: "synchronizing", prepared: candidate, session: opened });
          yield* opened.ready;
          return { prepared: candidate, session: opened } satisfies RouteConnection;
        });
        const routeScope = yield* Scope.Scope;
        const initialScope = yield* Scope.fork(routeScope);
        const connection = yield* openSession(prepared).pipe(
          Scope.provide(initialScope),
          Effect.onError((cause) => Scope.close(initialScope, Exit.failCause(cause))),
          Effect.catchIf(
            (error) =>
              (directBearerToken !== undefined || isDirectDpopHeader) &&
              error._tag === "ConnectionTransientError" &&
              error.reason === "transport",
            (transportError) => {
              if (directBearerToken !== undefined) {
                return probeDirectBearerHandshakeFailure(
                  prepared,
                  directBearerToken,
                  transportError,
                );
              }
              // Header-based DPoP upgrades hide 401/403 rejections behind a generic transport error,
              // so fall back once through the ticket path to renew expired tokens or surface auth blocks.
              return reportProgress({ stage: "preparing" }).pipe(
                Effect.andThen(resolver.prepare(routeEntry(entry, route))),
                Effect.matchEffect({
                  onFailure: (fallbackError) =>
                    Effect.fail(
                      fallbackError._tag === "ConnectionBlockedError"
                        ? fallbackError
                        : transportError,
                    ),
                  onSuccess: (fallbackPrepared) =>
                    openSession(fallbackPrepared).pipe(
                      Effect.catchIf(
                        (retryError) =>
                          retryError._tag === "ConnectionTransientError" &&
                          retryError.reason === "transport",
                        () => Effect.fail(transportError),
                      ),
                    ),
                }),
              );
            },
          ),
        );
        const activePrepared = connection.prepared;
        // The server closes a socket when its session expires, unless the same key renewed it.
        if (activePrepared.httpAuthorization?._tag === "Dpop") {
          yield* remote
            .renewDpopBeforeExpiry({
              expectedEnvironmentId: activePrepared.environmentId,
              expiresAtEpochMs: activePrepared.httpAuthorization.expiresAtEpochMs,
              ...(activePrepared.httpAuthorization.directConnection
                ? { directConnection: activePrepared.httpAuthorization.directConnection }
                : {}),
            })
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning("Could not renew the connection's credential.", { error }),
              ),
              Effect.forkScoped,
            );
        }
        return connection;
      }),
      routeOrder,
      options,
    );
  });

  const preflight = (entry: ConnectionCatalogEntry, route: ConnectionRoute) =>
    preflightRoute(
      sendsTokenInClear(connectionRoutes(entry), route)
        ? Effect.succeed(SILENT_ROUTE_CHECK)
        : checkRoute(entry, route),
      (checkedDescriptor) =>
        resolver.prepare(
          routeEntry(entry, route),
          checkedDescriptor === undefined ? undefined : { checkedDescriptor },
        ),
    ).pipe(Effect.withSpan("ConnectionDriver.preflight"));

  return ConnectionDriver.of({ connect, preflight, checkHost });
});

export const layer = Layer.effect(ConnectionDriver, make);
