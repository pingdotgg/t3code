import {
  type AuthSessionState,
  type EnvironmentAuthorizationError,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { clientRpcRequiredScopes } from "@t3tools/contracts/clientRpcPermissions";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as RcMap from "effect/RcMap";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import type { PreparedConnection, SupervisorConnectionState } from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { scopeRequiredError } from "../rpc/client.ts";
import type { RemoteEnvironmentRequestError } from "../rpc/http.ts";
import type { RpcSession } from "../rpc/session.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";
import { followStreamInEnvironment } from "./environmentStreams.ts";

/** @public Required to name the error in consumers' inferred session results. */
export class SessionHttpClientUnavailable extends Schema.TaggedError<SessionHttpClientUnavailable>()(
  "SessionHttpClientUnavailable",
  {},
) {}

const DEFAULT_SESSION_STATE_TIMEOUT_MS = 6_000;
const MAX_SESSION_STATE_TIMEOUT_MS = 60_000;

export const fetchEnvironmentSessionState = Effect.fn(
  "clientRuntime.state.fetchEnvironmentSessionState",
)(function* (input: {
  readonly prepared: PreparedConnection;
  readonly signer: Option.Option<ManagedRelay.ManagedRelayDpopSigner["Service"]>;
  readonly remoteAuthorization?: Option.Option<
    RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization["Service"]
  >;
  readonly timeoutMs?: number;
}) {
  const request = (
    timeoutMs: number,
  ): Effect.Effect<AuthSessionState, RemoteEnvironmentRequestError, HttpClient.HttpClient> =>
    executeAuthenticatedEnvironmentHttpRequest({
      ...input,
      group: "auth",
      method: "GET",
      url: (urls) => urls.session(),
      timeoutMs,
      request: ({ client, headers }) => client.session({ headers }),
      // This endpoint returns 200 with authenticated:false for expired credentials.
      isUnauthorizedResponse: (response) => !response.authenticated,
    }).pipe(
      // A timeout says nothing about grants; failing would show a busy host as read-only.
      Effect.catchTags({
        RemoteEnvironmentAuthTimeoutError: (error) => {
          const nextTimeoutMs = Math.min(timeoutMs * 2, MAX_SESSION_STATE_TIMEOUT_MS);
          return nextTimeoutMs > timeoutMs ? request(nextTimeoutMs) : Effect.fail(error);
        },
      }),
    );
  return yield* request(input.timeoutMs ?? DEFAULT_SESSION_STATE_TIMEOUT_MS);
});

interface SessionStateServices {
  readonly signer: Option.Option<ManagedRelay.ManagedRelayDpopSigner["Service"]>;
  readonly remoteAuthorization: Option.Option<
    RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization["Service"]
  >;
  readonly httpClient: Option.Option<HttpClient.HttpClient>;
}

const sessionStateServices: Effect.Effect<SessionStateServices> = Effect.all({
  signer: Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner),
  remoteAuthorization: Effect.serviceOption(
    RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
  ),
  httpClient: Effect.serviceOption(HttpClient.HttpClient),
});

const sameHttpAuthorization = (
  left: PreparedConnection["httpAuthorization"],
  right: PreparedConnection["httpAuthorization"],
): boolean => {
  if (left === right) return true;
  if (left === null || right === null) return false;
  if (left._tag === "Bearer" && right._tag === "Bearer") return left.token === right.token;
  if (left._tag === "Dpop" && right._tag === "Dpop") return left.accessToken === right.accessToken;
  return false;
};

// The answer usually came while the socket opened. A host too busy to send it may yet answer HTTP.
const SESSION_BOOTSTRAP_TIMEOUT = "1 second";

/**
 * The session state the host sent on this live socket, which costs no request. None when it sends
 * none, when no shell subscription asked, and once the connection uses another credential.
 */
const bootstrapSessionState = Effect.fn("EnvironmentSessions.bootstrapSessionState")(function* (
  prepared: PreparedConnection,
  { bootstrap }: RpcSession,
) {
  if (
    bootstrap === undefined ||
    prepared.descriptor?.capabilities.shellBootstrap !== true ||
    !sameHttpAuthorization(bootstrap.httpAuthorization, prepared.httpAuthorization) ||
    !(yield* bootstrap.requested)
  ) {
    return Option.none<AuthSessionState>();
  }
  return yield* bootstrap.received.pipe(
    Effect.timeoutOption(SESSION_BOOTSTRAP_TIMEOUT),
    Effect.map(Option.flatMap(({ session }) => Option.fromUndefinedOr(session))),
    Effect.orElseSucceed(() => Option.none<AuthSessionState>()),
  );
});

// Delegates straight to the traced `fetchEnvironmentSessionState` operation.
const fetchSessionStateWith = Effect.fnUntraced(function* (
  prepared: PreparedConnection,
  session: RpcSession,
  services: SessionStateServices,
) {
  const sent = yield* bootstrapSessionState(prepared, session);
  if (Option.isSome(sent)) return sent.value;
  if (Option.isNone(services.httpClient)) return yield* new SessionHttpClientUnavailable();
  return yield* fetchEnvironmentSessionState({
    prepared,
    signer: services.signer,
    remoteAuthorization: services.remoteAuthorization,
  }).pipe(Effect.provideService(HttpClient.HttpClient, services.httpClient.value));
});

/**
 * The host's session state for a live session: what its socket was sent, else over the platform's
 * optional signer, authorization and HTTP client.
 */
export const loadEnvironmentSessionState = (prepared: PreparedConnection, session: RpcSession) =>
  Effect.flatMap(sessionStateServices, (services) =>
    fetchSessionStateWith(prepared, session, services),
  );

function initialConfigOption<E>(
  initialConfig: Effect.Effect<ServerConfig, E>,
): Effect.Effect<Option.Option<ServerConfig>> {
  return initialConfig.pipe(
    Effect.asSome,
    Effect.catch((error) =>
      Effect.logWarning("Could not load the initial environment configuration.").pipe(
        Effect.annotateLogs({ ...safeErrorLogAttributes(error) }),
        Effect.as(Option.none<ServerConfig>()),
      ),
    ),
  );
}

const supervisorChanges = <A>(
  environmentId: EnvironmentId,
  select: (supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"]) => Stream.Stream<A>,
  onRemoved?: Stream.Stream<A>,
) =>
  followStreamInEnvironment(
    environmentId,
    Stream.unwrap(EnvironmentSupervisor.EnvironmentSupervisor.pipe(Effect.map(select))),
    onRemoved === undefined ? undefined : { onRemoved },
  );

/**
 * The bootstrap config each transport session captured. Current provider and settings state is
 * the server config, not this.
 */
export const initialConfigChanges = (environmentId: EnvironmentId) =>
  supervisorChanges(
    environmentId,
    (supervisor) =>
      SubscriptionRef.changes(supervisor.session).pipe(
        Stream.mapEffect(
          Option.match({
            onNone: () => Effect.succeed(Option.none<ServerConfig>()),
            onSome: (session) => initialConfigOption(session.initialConfig),
          }),
        ),
      ),
    Stream.make(Option.none<ServerConfig>()),
  );

export const preparedConnectionChanges = (environmentId: EnvironmentId) =>
  supervisorChanges(
    environmentId,
    (supervisor) => SubscriptionRef.changes(supervisor.prepared),
    Stream.make(Option.none<PreparedConnection>()),
  );

export const transportSessionChanges = (environmentId: EnvironmentId) =>
  supervisorChanges(
    environmentId,
    (supervisor) => SubscriptionRef.changes(supervisor.session),
    Stream.make(Option.none<RpcSession>()),
  );

export type EnvironmentConnection = readonly [SupervisorConnectionState, Option.Option<RpcSession>];

export const connectionChanges = (environmentId: EnvironmentId) =>
  supervisorChanges(environmentId, (supervisor) =>
    SubscriptionRef.changes(supervisor.state).pipe(
      Stream.zipLatest(SubscriptionRef.changes(supervisor.session)),
    ),
  );

export interface SessionGeneration {
  readonly session: RpcSession | null;
  readonly count: number;
}

export const INITIAL_SESSION_GENERATION: SessionGeneration = { session: null, count: 0 };

/**
 * Counts established sessions; it changes only when a new one comes up. Keyed on the session
 * object because the supervisor's `generation` restarts when the registry installs a new
 * supervisor (re-pairing, route edits).
 */
export function nextSessionGeneration(
  previous: SessionGeneration,
  connection: EnvironmentConnection | null,
): SessionGeneration {
  if (connection === null || connection[0].phase !== "connected") return previous;
  const session = Option.getOrNull(connection[1]);
  return session === null || session === previous.session
    ? previous
    : { session, count: previous.count + 1 };
}

const AUTHORIZE_TIMEOUT = "6 seconds";
// Matches the session state atom's stale time.
const SESSION_STATE_STALE_MS = 30_000;

/**
 * Every environment's transport session, synced once per environment and shared by everyone
 * reading it, and the scope check commands make (`runEnvironmentCommand` in runtime.ts).
 */
export class EnvironmentSessions extends Context.Service<
  EnvironmentSessions,
  {
    readonly initialConfig: (
      environmentId: EnvironmentId,
    ) => Stream.Stream<Option.Option<ServerConfig>>;
    readonly preparedConnection: (
      environmentId: EnvironmentId,
    ) => Stream.Stream<Option.Option<PreparedConnection>>;
    readonly transportSession: (
      environmentId: EnvironmentId,
    ) => Stream.Stream<Option.Option<RpcSession>>;
    /** Established sessions so far; a failed one-shot read can watch it to run again. */
    readonly sessionGeneration: (environmentId: EnvironmentId) => Stream.Stream<number>;
    /** Fails unless the host's session grants every scope `method` needs for `input`. */
    readonly authorize: (
      environmentId: EnvironmentId,
      method: string,
      input?: unknown,
    ) => Effect.Effect<void, EnvironmentAuthorizationError>;
  }
>()("@t3tools/client-runtime/state/environmentSessions") {}

const IDLE_TIME_TO_LIVE = "30 seconds";

interface CachedSessionState {
  readonly session: RpcSession;
  readonly httpAuthorization: PreparedConnection["httpAuthorization"];
  readonly at: number;
  readonly state: AuthSessionState;
}

interface SessionEntry {
  readonly initialConfig: SubscriptionRef.SubscriptionRef<Option.Option<ServerConfig>>;
  readonly prepared: SubscriptionRef.SubscriptionRef<Option.Option<PreparedConnection>>;
  readonly session: SubscriptionRef.SubscriptionRef<Option.Option<RpcSession>>;
  readonly generation: SubscriptionRef.SubscriptionRef<number>;
  readonly sessionState: Ref.Ref<Option.Option<CachedSessionState>>;
  readonly sessionStateLock: Semaphore.Semaphore;
}

const make = Effect.gen(function* () {
  const services = yield* sessionStateServices;
  // Covered by the enclosing `EnvironmentSessions.sync` span; per-stream spans add noise on every env.
  const follow = Effect.fnUntraced(function* <A, R>(
    stream: Stream.Stream<A, never, R>,
    initial: A,
  ) {
    const ref = yield* SubscriptionRef.make(initial);
    yield* stream.pipe(
      Stream.runForEach((next) => SubscriptionRef.set(ref, next)),
      Effect.forkScoped,
    );
    return ref;
  });
  const entries = yield* RcMap.make({
    lookup: Effect.fn("EnvironmentSessions.sync")(function* (environmentId: EnvironmentId) {
      const session = yield* SubscriptionRef.make(Option.none<RpcSession>());
      const generation = yield* SubscriptionRef.make(0);
      const sessionStateCache = yield* Ref.make(Option.none<CachedSessionState>());
      let seenGeneration = INITIAL_SESSION_GENERATION;
      // Update generation before session from the same connection stream so readers waiting on
      // transportSession observe the established session's generation without racing.
      yield* followStreamInEnvironment(
        environmentId,
        Stream.unwrap(
          EnvironmentSupervisor.EnvironmentSupervisor.pipe(
            Effect.map((supervisor) =>
              SubscriptionRef.changes(supervisor.state).pipe(
                Stream.zipLatest(SubscriptionRef.changes(supervisor.session)),
              ),
            ),
          ),
        ),
        {
          onRemoved: Stream.fromEffect(
            Ref.set(sessionStateCache, Option.none()).pipe(
              Effect.as(null as EnvironmentConnection | null),
            ),
          ),
        },
      ).pipe(
        Stream.runForEach((connection) =>
          Effect.gen(function* () {
            if (connection === null) {
              seenGeneration = { ...seenGeneration, session: null };
              yield* SubscriptionRef.set(session, Option.none());
              return;
            }
            const next = nextSessionGeneration(seenGeneration, connection);
            if (next.count !== seenGeneration.count) {
              seenGeneration = next;
              yield* SubscriptionRef.set(generation, next.count);
            }
            const nextSession = connection[1];
            const currentSession = yield* SubscriptionRef.get(session);
            if (Option.getOrNull(currentSession) !== Option.getOrNull(nextSession)) {
              yield* SubscriptionRef.set(session, nextSession);
            }
          }),
        ),
        Effect.forkScoped,
      );
      const entry: SessionEntry = {
        initialConfig: yield* follow(
          initialConfigChanges(environmentId),
          Option.none<ServerConfig>(),
        ),
        prepared: yield* follow(
          preparedConnectionChanges(environmentId),
          Option.none<PreparedConnection>(),
        ),
        session,
        generation,
        sessionState: sessionStateCache,
        sessionStateLock: yield* Semaphore.make(1),
      };
      return entry;
    }),
    idleTimeToLive: IDLE_TIME_TO_LIVE,
  });
  const changes =
    <A>(select: (entry: SessionEntry) => SubscriptionRef.SubscriptionRef<A>) =>
    (environmentId: EnvironmentId) =>
      Stream.unwrap(
        Effect.map(RcMap.get(entries, environmentId), (entry) =>
          SubscriptionRef.changes(select(entry)),
        ),
      );

  // Each established connection or replaced credential reads anew; concurrent callers share one fetch.
  const sessionState = (environmentId: EnvironmentId) =>
    Effect.scoped(
      Effect.gen(function* () {
        const entry = yield* RcMap.get(entries, environmentId);
        const awaitLive = () =>
          SubscriptionRef.changes(entry.prepared).pipe(
            Stream.zipLatest(SubscriptionRef.changes(entry.session)),
            Stream.filterMap(([prepared, session]) =>
              Option.isSome(prepared) && Option.isSome(session)
                ? Result.succeed([prepared.value, session.value] as const)
                : Result.failVoid,
            ),
            Stream.runHead,
            Effect.flatMap(Option.match({ onNone: () => Effect.never, onSome: Effect.succeed })),
          );
        for (let attempt = 0; attempt < 3; attempt += 1) {
          yield* awaitLive();
          const result = yield* entry.sessionStateLock.withPermits(1)(
            Effect.gen(function* () {
              const currentPrepared = yield* SubscriptionRef.get(entry.prepared);
              const currentSession = yield* SubscriptionRef.get(entry.session);
              if (Option.isNone(currentPrepared) || Option.isNone(currentSession)) {
                return Option.none<AuthSessionState>();
              }
              const prepared = currentPrepared.value;
              const session = currentSession.value;
              const now = yield* Clock.currentTimeMillis;
              const cached = Option.getOrUndefined(yield* Ref.get(entry.sessionState));
              if (
                cached?.session === session &&
                sameHttpAuthorization(cached.httpAuthorization, prepared.httpAuthorization) &&
                now - cached.at < SESSION_STATE_STALE_MS
              ) {
                return Option.some(cached.state);
              }
              const stillMatches = Effect.gen(function* () {
                const latest = Option.getOrUndefined(yield* SubscriptionRef.get(entry.prepared));
                return (
                  Option.getOrNull(yield* SubscriptionRef.get(entry.session)) === session &&
                  latest !== undefined &&
                  sameHttpAuthorization(latest.httpAuthorization, prepared.httpAuthorization)
                );
              });
              const replaced = Stream.merge(
                SubscriptionRef.changes(entry.session),
                SubscriptionRef.changes(entry.prepared),
              ).pipe(
                Stream.filterEffect(() => Effect.map(stillMatches, (matches) => !matches)),
                Stream.runHead,
              );
              // A replaced socket says nothing about the grants of the one that took over, and a
              // failed request on it would refuse a command the new one allows.
              const fetched = yield* Effect.raceFirst(
                fetchSessionStateWith(prepared, session, services).pipe(Effect.asSome),
                Effect.as(replaced, Option.none<AuthSessionState>()),
              );
              if (Option.isSome(fetched) && (yield* stillMatches)) {
                yield* Ref.set(
                  entry.sessionState,
                  Option.some({
                    session,
                    httpAuthorization: prepared.httpAuthorization,
                    at: yield* Clock.currentTimeMillis,
                    state: fetched.value,
                  }),
                );
                return fetched;
              }
              return Option.none<AuthSessionState>();
            }),
          );
          if (Option.isSome(result)) return result;
        }
        return Option.none<AuthSessionState>();
      }),
    );

  const authorize = Effect.fn("EnvironmentSessions.authorize")(function* (
    environmentId: EnvironmentId,
    method: string,
    input?: unknown,
  ) {
    const scopes = clientRpcRequiredScopes(method, input);
    if (scopes.length === 0) return;
    const state = yield* sessionState(environmentId).pipe(
      Effect.timeoutOption(AUTHORIZE_TIMEOUT),
      Effect.map(Option.flatten),
      Effect.orElseSucceed(() => Option.none<AuthSessionState>()),
    );
    const missing = scopes.find(
      (scope) => Option.isNone(state) || !sessionGrantsScope(state.value, scope),
    );
    if (missing !== undefined) return yield* scopeRequiredError(missing);
  });

  return EnvironmentSessions.of({
    initialConfig: changes((entry) => entry.initialConfig),
    preparedConnection: changes((entry) => entry.prepared),
    transportSession: changes((entry) => entry.session),
    sessionGeneration: changes((entry) => entry.generation),
    authorize,
  });
});

export const layer = Layer.effect(EnvironmentSessions, make);
