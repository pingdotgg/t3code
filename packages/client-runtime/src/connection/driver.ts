import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import type { ConnectionCatalogEntry, ConnectionRoute } from "./catalog.ts";
import type {
  ConnectionAttemptError,
  ConnectionAttemptStage,
  ConnectionTarget,
  PreparedConnection,
} from "./model.ts";
import { ConnectionTransientError } from "./model.ts";
import { isHostCredentialRefusal, mapRemoteEnvironmentError } from "./errors.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import * as ConnectionResolver from "./resolver.ts";
import {
  connectionRouteId,
  connectionRouteKind,
  connectionRoutes,
  credentialConnectionId,
  movedServerRoutes,
  routeEntry,
  routeHttpBaseUrl,
  routeKeepsItsHost,
  sendsTokenInClear,
  usableRoutes,
} from "./routes.ts";
import { issueRemoteWebSocketTicket } from "../authorization/remote.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as RpcSession from "../rpc/session.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionWakeups from "./wakeups.ts";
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
// A firewall drops requests to a closed port, so waiting for the saved address to fail takes the
// whole request timeout. Most servers answer sooner than this and are never searched for.
const MOVED_SERVER_SEARCH_DELAY_MS = 1_000;
// Ends with the check of a silent saved address, so searching adds no wait to it. After an address
// that fails at once, the search can add this much to the attempt.
const MOVED_SERVER_CHECK_TIMEOUT_MS = ROUTE_CHECK_TIMEOUT_MS - MOVED_SERVER_SEARCH_DELAY_MS;

const TICKET_ADDRESS_TTL_NANOS = Duration.toNanosUnsafe("1 hour");
// How long a socket with headers has to open, and then to become ready, before a socket with a
// ticket opens beside it. This is the most that a host which cannot handle one adds to a connect.
const HEADER_SOCKET_PATIENCE = "1 second";

export interface ConnectionConnectOptions {
  /** Cooled-down routes attempted only after every non-cooled route fails. */
  readonly cooledDownRouteIds?: ReadonlySet<string>;
  /** SSH routes whose preparation used up the last setup go last, even after cooled-down routes. */
  readonly stalledSshRouteIds?: ReadonlySet<string>;
  /** Zero-based retry offset rotating silent fallback attempts so no silent route starves. */
  readonly silentRouteOffset?: number;
  /** Remembered route that keeps its own head start ahead of same-kind peers. */
  readonly prioritizedRouteId?: string;
  /** Runs for each route that fails, before the attempt goes on with the others. */
  readonly onRouteFailure?: (error: ConnectionAttemptError) => void;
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
  checkRoute: (route: ConnectionRoute) => Effect.Effect<RouteCheck>,
  findMovedServer: (route: ConnectionRoute) => Effect.Effect<Option.Option<ConnectionRoute>>,
  connectRoute: (
    route: ConnectionRoute,
    unchecked: boolean,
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
  const attempt = Effect.fnUntraced(function* (route: ConnectionRoute, unchecked: boolean) {
    const routeScope = yield* Scope.fork(attemptScope);
    const result = yield* connectRoute(route, unchecked).pipe(
      Scope.provide(routeScope),
      Effect.onError((cause) => Scope.close(routeScope, Exit.failCause(cause))),
      Effect.result,
    );
    if (result._tag === "Failure") {
      options?.onRouteFailure?.(result.failure);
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
    const attemptInTier = (route: ConnectionRoute, unchecked = false) =>
      attempt(route, unchecked).pipe(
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
      const result = yield* attemptInTier(routes[0]!, true);
      if (result._tag === "Success") return { ...result.success, refusedRouteIds };
      if (result.failure.reason === "unsupported") return yield* result.failure;
      return undefined;
    }
    const checks = yield* Effect.forEach(routes, (route) => Effect.forkChild(checkRoute(route)));
    // A server that answers any saved address has not moved, so only a tier with no answer is
    // searched, beside the checks it already waits for.
    const movedSearch = yield* Effect.raceFirst(
      Effect.raceAll(
        checks.map((check) =>
          Fiber.join(check).pipe(Effect.filterOrFail((answer) => answer === "answered")),
        ),
      ).pipe(
        Effect.as<ReadonlyArray<ConnectionRoute>>([]),
        Effect.catch(() => Effect.never),
      ),
      // Joined, not awaited: checks stopped by a connection must not start a search.
      Effect.forEach(checks, (check) => Fiber.join(check)).pipe(
        Effect.timeoutOption(MOVED_SERVER_SEARCH_DELAY_MS),
        Effect.andThen(Effect.forEach(routes, findMovedServer, { concurrency: "unbounded" })),
        Effect.map((found) => found.flatMap(Option.toArray)),
      ),
    ).pipe(Effect.forkChild);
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
          : Effect.raceFirst(checked, Fiber.join(patience).pipe(Effect.as<RouteCheck>("silent")));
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
            Fiber.join(patience!).pipe(Effect.as({ _tag: "HeadStartExpired" as const })),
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
    if (stillSilent.length > 0) {
      for (const route of yield* Fiber.join(movedSearch)) {
        // Not in the tier: its failure says nothing about the saved addresses still to try.
        const result = yield* attempt(route, false);
        if (result._tag === "Success") return { ...result.success, refusedRouteIds };
        if (result.failure.reason === "unsupported") return yield* result.failure;
      }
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
  const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
  const connectivity = yield* Connectivity.Connectivity;
  const { appState, changes: wakeups } = yield* ConnectionWakeups.ConnectionWakeups;

  // One subscription for as long as the driver lives: a new one first has to learn which network
  // the device is on, and misses a change until then.
  let networkChange = yield* Deferred.make<void>();
  const leaveNetwork = () => {
    const changed = networkChange;
    networkChange = Deferred.makeUnsafe();
    return Deferred.succeed(changed, undefined);
  };
  yield* wakeups.pipe(
    Stream.filter((wakeup) => wakeup === "network-changed"),
    Stream.runForEach(leaveNetwork),
    Effect.forkScoped,
  );
  // Some connects go on while the device is offline, and it can come back on another network.
  yield* connectivity.changes.pipe(
    Stream.filter((status) => status === "offline"),
    Stream.runForEach(leaveNetwork),
    Effect.forkScoped,
  );

  const appClosed = ConnectionWakeups.awaitAppClosed(appState);

  // The descriptor is public, so this sends no credential to whatever
  // answers at a saved LAN address on a different network.
  const checkDescriptor = (
    httpBaseUrl: string,
    environmentId: string,
    keepsItsHost: boolean,
    timeoutMs = ROUTE_CHECK_TIMEOUT_MS,
  ) =>
    fetchRemoteEnvironmentDescriptor({
      httpBaseUrl,
      timeoutMs,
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

  const checkRoute = (
    entry: ConnectionCatalogEntry,
    route: ConnectionRoute,
    timeoutMs?: number,
  ) => {
    const httpBaseUrl = routeHttpBaseUrl(route);
    if (httpBaseUrl === null) return Effect.succeed<RouteCheck>("unchecked");
    return checkDescriptor(
      httpBaseUrl,
      entry.target.environmentId,
      routeKeepsItsHost(route),
      timeoutMs,
    ).pipe(
      Effect.withSpan("ConnectionDriver.checkRoute", {
        attributes: { "connection.target.kind": route.target._tag },
      }),
    );
  };

  /** A bearer token works for anyone who receives it. The others are bound to this device's key. */
  const sendsReusableToken = (route: ConnectionRoute) => {
    const profile = Option.getOrNull(route.profile);
    if (profile?._tag === "BearerConnectionProfile" && profile.authorization === "t3-connect") {
      return Effect.succeed(false);
    }
    return credentials.get(credentialConnectionId(connectionRouteId(route.target))).pipe(
      Effect.map(Option.exists((credential) => credential._tag === "BearerConnectionCredential")),
      Effect.orElseSucceed(() => true),
    );
  };

  /**
   * The route on another known port, when this environment's server answers there. Any program can
   * answer with a copy of the public descriptor, so a reusable token stays on its saved port.
   */
  const findMovedServer = Effect.fnUntraced(function* (
    entry: ConnectionCatalogEntry,
    route: ConnectionRoute,
  ) {
    const elsewhere = movedServerRoutes(route);
    if (elsewhere.length === 0 || (yield* sendsReusableToken(route))) {
      return Option.none<ConnectionRoute>();
    }
    return yield* Effect.raceAll(
      elsewhere.map((moved) =>
        checkRoute(entry, moved, MOVED_SERVER_CHECK_TIMEOUT_MS).pipe(
          Effect.filterOrFail((check) => check === "answered"),
          Effect.as(moved),
        ),
      ),
    ).pipe(Effect.option);
  });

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

  // Addresses where a DPoP upgrade with headers did not connect, such as behind a proxy that drops
  // them. Later connects use a ticket at once. The reason can pass, so each address expires.
  const ticketAddresses = new Map<string, bigint>();
  const needsTicket = Effect.fnUntraced(function* (address: string) {
    const since = ticketAddresses.get(address);
    if (since === undefined) return false;
    if ((yield* Clock.monotonicTimeNanos) - since < TICKET_ADDRESS_TTL_NANOS) return true;
    ticketAddresses.delete(address);
    return false;
  });

  const dpopToken = ({ httpAuthorization }: PreparedConnection) =>
    httpAuthorization?._tag === "Dpop" ? httpAuthorization.accessToken : undefined;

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

  type ReportProgress = (progress: ConnectionDriverProgress) => Effect.Effect<void>;

  const open = Effect.fnUntraced(function* (
    reportProgress: ReportProgress,
    prepared: PreparedConnection,
  ) {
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
    return { prepared, session } satisfies RouteConnection;
  });

  // No request has shown that the host accepts a DPoP credential before an upgrade carries it, and
  // a refused upgrade does not say why. So the ticket path runs as it does without headers, and
  // only its socket waits, until the one with headers has failed or is slow.
  const openWithHeadersOrTicket = Effect.fnUntraced(function* (
    reportProgress: ReportProgress,
    address: string,
    network: Deferred.Deferred<void>,
    { withHeaders, withTicket }: RemoteEnvironmentAuthorization.HeadersOrTicket<PreparedConnection>,
  ) {
    const scope = yield* Scope.Scope;
    const headerScope = yield* Scope.fork(scope);
    const ticketScope = yield* Scope.fork(scope);
    let first: RouteConnection | undefined;
    let ticketOpens = false;
    // First, so that it signs and leaves at the moment it would without headers. "synchronizing"
    // gives the attempt more time, once per route. It is reported when the ticket is there, as
    // without headers, and not again for the socket that uses it.
    const ticket = yield* withTicket.pipe(
      Effect.tap((prepared) =>
        reportProgress({
          stage: "synchronizing",
          prepared,
          ...(first === undefined ? {} : { session: first.session }),
        }),
      ),
      Effect.forkIn(ticketScope, { startImmediately: true }),
    );
    const socketScope = yield* Scope.fork(headerScope);
    const headerSocket = yield* Effect.gen(function* () {
      const prepared = yield* withHeaders;
      // Signing took longer than this socket may be late.
      if (ticketOpens) return Option.none();
      const session = yield* sessions.connect(prepared).pipe(Scope.provide(socketScope));
      first = { prepared, session };
      yield* reportProgress({ stage: "opening", prepared, session });
      yield* session.socketOpened;
      return Option.some(first);
    }).pipe(
      // The address may be another machine's now, so a token that has not arrived stays here. The
      // ticket path sends none after its request.
      Effect.raceFirst(
        Deferred.await(network).pipe(
          Effect.andThen(Scope.close(socketScope, Exit.void)),
          Effect.as(Option.none()),
        ),
      ),
      Effect.flatMap(Effect.fromOption),
      Effect.forkIn(headerScope, { startImmediately: true }),
    );

    const inTime = Effect.timeoutOption(HEADER_SOCKET_PATIENCE);
    const failedOrSlow = Fiber.join(headerSocket).pipe(
      inTime,
      Effect.flatMap((opened) =>
        Option.isNone(opened) ? Effect.succeedNone : opened.value.session.ready.pipe(inTime),
      ),
      Effect.catch(() => Effect.succeedNone),
      Effect.flatMap((ready) => (Option.isNone(ready) ? Clock.monotonicTimeNanos : Effect.never)),
      Effect.map((now) => {
        // Leaving the network says nothing about the headers.
        if (!Deferred.isDoneUnsafe(network)) ticketAddresses.set(address, now);
      }),
      // A closed Android app has no timers, so there the socket with the ticket does not wait.
      Effect.raceFirst(appClosed),
    );
    const ticketSocket = Effect.gen(function* () {
      const [prepared] = yield* Effect.all([Fiber.join(ticket), failedOrSlow], {
        concurrency: "unbounded",
      });
      // A token that had to be replaced was the reason, not the headers.
      if (first !== undefined && dpopToken(prepared) !== dpopToken(first.prepared)) {
        ticketAddresses.delete(address);
      }
      ticketOpens = true;
      const session = yield* sessions.connect(prepared);
      yield* reportProgress({ stage: "opening", prepared, session });
      yield* session.socketOpened;
      return { prepared, session } satisfies RouteConnection;
    });

    const { opened, loser } = yield* Effect.raceFirst(
      ticketSocket.pipe(
        Scope.provide(ticketScope),
        Effect.map((opened) => ({ opened, loser: headerScope })),
      ),
      Fiber.join(headerSocket).pipe(
        Effect.tap(({ session }) => session.ready),
        Effect.map((opened) => ({ opened, loser: ticketScope })),
        Effect.catch(() => Effect.never),
      ),
    );
    yield* Scope.close(loser, Exit.void);
    if (loser === ticketScope) ticketAddresses.delete(address);
    yield* opened.session.ready;
    return opened;
  });

  const openRoute = Effect.fnUntraced(function* (
    reportProgress: ReportProgress,
    network: Deferred.Deferred<void>,
    route: ConnectionRoute,
    prepare: Effect.Effect<ConnectionResolver.PreparedSocket, ConnectionAttemptError>,
  ) {
    // A failed route must not be blamed for time the next route's check spends.
    const socket = yield* prepare.pipe(
      Effect.tapError(() => reportProgress({ stage: "preparing" })),
    );
    const address = routeHttpBaseUrl(route);
    return "withHeaders" in socket &&
      address !== null &&
      !(yield* needsTicket(address)) &&
      !Deferred.isDoneUnsafe(network) &&
      // There the socket with the ticket does not wait, so this one would be wasted.
      appState?.current() !== "background"
      ? yield* openWithHeadersOrTicket(reportProgress, address, network, socket)
      : yield* open(reportProgress, yield* ConnectionResolver.withTicket(socket));
  });

  /** Only the environment's own server gives these, so it has not moved. */
  const isFromRightServer = (error: ConnectionAttemptError) =>
    isHostCredentialRefusal(error) ||
    error.reason === "unsupported" ||
    error.reason === "approval-pending";

  /** Opens a route nothing has checked, or its moved server when the saved address is silent. */
  const openUnchecked = Effect.fnUntraced(function* (
    entry: ConnectionCatalogEntry,
    reportProgress: ReportProgress,
    network: Deferred.Deferred<void>,
    route: ConnectionRoute,
  ) {
    const prepare = resolver.prepare(routeEntry(entry, route));
    if (movedServerRoutes(route).length === 0) {
      return yield* openRoute(reportProgress, network, route, prepare);
    }

    const saved = yield* Effect.forkChild(prepare);
    const savedAnswered = Fiber.join(saved).pipe(
      Effect.asVoid,
      Effect.catch((error) => (isFromRightServer(error) ? Effect.void : Effect.never)),
      Effect.as(Option.none<never>()),
    );
    const moved = yield* Effect.raceFirst(
      savedAnswered,
      Fiber.join(saved).pipe(
        Effect.ignore,
        Effect.timeoutOption(MOVED_SERVER_SEARCH_DELAY_MS),
        Effect.andThen(findMovedServer(entry, route)),
      ),
    );
    if (Option.isNone(moved))
      return yield* openRoute(reportProgress, network, route, Fiber.join(saved));

    // The saved address may only be slow, so it still wins if it answers before the other one has
    // connected, and gets its turn if the other one fails.
    const movedScope = yield* Scope.fork(yield* Scope.Scope);
    const opened = yield* openRoute(
      reportProgress,
      network,
      moved.value,
      resolver.prepare(routeEntry(entry, moved.value)),
    ).pipe(
      Scope.provide(movedScope),
      Effect.asSome,
      Effect.raceFirst(savedAnswered),
      Effect.result,
    );
    if (Result.isSuccess(opened) && Option.isSome(opened.success)) {
      yield* Fiber.interrupt(saved);
      return opened.success.value;
    }
    yield* Scope.close(movedScope, Exit.void);
    yield* reportProgress({ stage: "preparing", target: route.target });
    const prepareSaved = Fiber.join(saved).pipe(
      // A silent address explains less than what the server on the other port said.
      Effect.mapError((error) =>
        Result.isFailure(opened) && !isFromRightServer(error) ? opened.failure : error,
      ),
    );
    return yield* openRoute(reportProgress, network, route, prepareSaved);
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
      (route) => findMovedServer(entry, route),
      Effect.fnUntraced(function* (route, unchecked) {
        yield* reportProgress({ stage: "preparing", target: route.target });
        // From before the address is checked, so that a renewed token does not outlive the check.
        const network = networkChange;
        const { prepared, session } = yield* unchecked
          ? openUnchecked(entry, reportProgress, network, route)
          : openRoute(reportProgress, network, route, resolver.prepare(routeEntry(entry, route)));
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
      resolver
        .prepare(routeEntry(entry, route))
        .pipe(Effect.flatMap(ConnectionResolver.withTicket)),
    ).pipe(Effect.withSpan("ConnectionDriver.preflight"));

  return ConnectionDriver.of({ connect, preflight, checkHost });
});

export const layer = Layer.effect(ConnectionDriver, make);
