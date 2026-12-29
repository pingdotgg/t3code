import * as Function from "effect/Function";
import {
  type AuthEnvironmentScope,
  AuthSessionState,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentScopeRequiredError } from "@t3tools/contracts/environmentConnectHttp";
import {
  EnvironmentAuthInvalidError,
  EnvironmentOperationForbiddenError,
} from "@t3tools/contracts/environmentHttp";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import type { PreparedConnection } from "../connection/model.ts";
import {
  RemoteEnvironmentAuthFetchError,
  RemoteEnvironmentAuthUndeclaredStatusError,
} from "../rpc/http.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  EnvironmentSessions,
  initialConfigChanges,
  loadEnvironmentSessionState,
  preparedConnectionChanges,
  transportSessionChanges,
} from "./environmentSessions.ts";

export {
  fetchEnvironmentSessionState,
  loadEnvironmentSessionState,
  SessionHttpClientUnavailable,
} from "./environmentSessions.ts";
export * as EnvironmentSessions from "./environmentSessions.ts";

const SESSION_STATE_RETRY_BASE_MS = 2_000;
const SESSION_STATE_RETRY_MAX_MS = 60_000;

/**
 * How long a failed session state read waits before asking again, after `failures` failures in
 * a row on one connection: doubling from 2 seconds, at most a minute.
 */
export const sessionStateRetryDelayMs = (failures: number) =>
  Math.min(SESSION_STATE_RETRY_BASE_MS * 2 ** failures, SESSION_STATE_RETRY_MAX_MS);

const isSessionRejectionError = Schema.is(
  Schema.Union([
    EnvironmentAuthInvalidError,
    EnvironmentScopeRequiredError,
    EnvironmentOperationForbiddenError,
  ]),
);
const isSessionResponse = Schema.is(AuthSessionState);
const isUndeclaredStatusError = Schema.is(RemoteEnvironmentAuthUndeclaredStatusError);
const isAuthFetchError = Schema.is(RemoteEnvironmentAuthFetchError);

/** Whether the host has answered and grants this session `scope`. */
export function sessionHasScope(
  result: AsyncResult.AsyncResult<AuthSessionState, unknown>,
  scope: AuthEnvironmentScope,
): boolean {
  const session = AsyncResult.getOrElse(result, () => null);
  return result._tag !== "Failure" && session !== null && sessionGrantsScope(session, scope);
}

/** The environments whose session holds a scope. Equal requests share one atom. */
export function createEnvironmentsWithScopeAtom(
  sessionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>,
) {
  const family = Atom.family((key: string) => {
    const [scope, ...environmentIds] = key.split("\n") as [
      AuthEnvironmentScope,
      ...EnvironmentId[],
    ];
    return Atom.make(
      (get): ReadonlySet<EnvironmentId> =>
        new Set(environmentIds.filter((id) => sessionHasScope(get(sessionStateAtom(id)), scope))),
    ).pipe(
      // Every session revalidation emits a new result, mostly with the same grants.
      Atom.withEquality<ReadonlySet<EnvironmentId>>(
        (left, right) => left.size === right.size && [...left].every((id) => right.has(id)),
      ),
      Atom.withLabel(`environments-with-scope:${key}`),
    );
  });
  return (
    environments: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
    scope: AuthEnvironmentScope,
  ) => family([scope, ...environments.map(({ environmentId }) => environmentId)].join("\n"));
}

/**
 * True only when the host said no: its session lacks the scope, or it rejected the credential.
 * A lookup that is still pending or failed on the network is not a denial.
 */
export function sessionDeniesScope(
  result: AsyncResult.AsyncResult<AuthSessionState, unknown>,
  scope: AuthEnvironmentScope,
): boolean {
  if (result._tag === "Success") return !sessionGrantsScope(result.value, scope);
  return result._tag === "Failure" && isSessionRejection(result.cause);
}

function isSessionRejection(cause: Cause.Cause<unknown>): boolean {
  const error = Option.getOrNull(Cause.findErrorOption(cause));
  if (isUndeclaredStatusError(error)) {
    return error.status === 401 || error.status === 403;
  }
  // A twice-rejected relay credential arrives wrapping the `authenticated: false` response.
  if (isAuthFetchError(error)) return isSessionResponse(error.cause);
  return isSessionRejectionError(error);
}

const sharedOrDirectSessionStream = <A>(
  select: (sessions: EnvironmentSessions["Service"]) => Stream.Stream<A>,
  fallback: Stream.Stream<A, never, EnvironmentRegistry.EnvironmentRegistry>,
) =>
  Stream.unwrap(
    Effect.serviceOption(EnvironmentSessions).pipe(
      Effect.map(Option.match({ onNone: () => fallback, onSome: select })),
    ),
  );

function makeEnvironmentSessionAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  const initialConfigAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime.atom(
      sharedOrDirectSessionStream(
        (sessions) => sessions.initialConfig(environmentId),
        initialConfigChanges(environmentId),
      ),
      { initialValue: Option.none() },
    ),
  );

  // This is only the bootstrap config captured when a transport session is
  // established. Consumers that need current provider/settings state must use
  // createServerEnvironmentAtoms(...).configValueAtom instead.
  const initialConfigValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ServerConfig | null =>
      Function.pipe(
        get(initialConfigAtom(environmentId)),
        AsyncResult.value,
        Option.flatten,
        Option.getOrNull,
      ),
    ).pipe(Atom.withLabel(`environment-config-value:${environmentId}`)),
  );

  const preparedConnectionAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime.atom(
      sharedOrDirectSessionStream(
        (sessions) => sessions.preparedConnection(environmentId),
        preparedConnectionChanges(environmentId),
      ),
      {
        initialValue: Option.none<PreparedConnection>(),
      },
    ),
  );

  const preparedConnectionValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      AsyncResult.getOrElse(get(preparedConnectionAtom(environmentId)), () =>
        Option.none<PreparedConnection>(),
      ),
    ).pipe(Atom.withLabel(`environment-prepared-connection:${environmentId}`)),
  );

  const transportSessionAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime.atom(
      sharedOrDirectSessionStream(
        (sessions) => sessions.transportSession(environmentId),
        transportSessionChanges(environmentId),
      ),
      { initialValue: Option.none() },
    ),
  );

  const sessionStateAtom = Atom.family((environmentId: EnvironmentId) => {
    let consecutiveFailures = 0;
    let backoffConnection: RpcSession | null = null;
    return runtime
      .atom((get) => {
        const prepared = Option.getOrNull(get(preparedConnectionValueAtom(environmentId)));
        // Each established connection fetches anew, and a failure retries while it stays up,
        // so a fetch that failed mid-reconnect cannot outlive the socket that recovered.
        const connection = AsyncResult.getOrElse(get(transportSessionAtom(environmentId)), () =>
          Option.none(),
        );
        if (prepared === null || Option.isNone(connection)) {
          return Effect.never;
        }
        if (connection.value !== backoffConnection) {
          backoffConnection = connection.value;
          consecutiveFailures = 0;
        }
        return loadEnvironmentSessionState(prepared).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              consecutiveFailures = 0;
            }),
          ),
          Effect.tapError(() => {
            const delayMs = sessionStateRetryDelayMs(consecutiveFailures);
            consecutiveFailures += 1;
            return Effect.sleep(delayMs).pipe(
              Effect.andThen(Effect.sync(() => get.refreshSelf())),
              Effect.forkScoped,
            );
          }),
        );
      })
      .pipe(
        Atom.swr({ staleTime: 30_000, revalidateOnMount: true }),
        Atom.setIdleTTL(5 * 60_000),
        Atom.withLabel(`environment-session-state:${environmentId}`),
      );
  });

  const sessionStateValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get): AuthSessionState | null =>
        AsyncResult.getOrElse(get(sessionStateAtom(environmentId)), () => null) ?? null,
    ).pipe(Atom.withLabel(`environment-session-state-value:${environmentId}`)),
  );

  return {
    initialConfigAtom,
    initialConfigValueAtom,
    preparedConnectionAtom,
    preparedConnectionValueAtom,
    sessionStateAtom,
    sessionStateValueAtom,
    transportSessionAtom,
  };
}

const sessionAtomsByRuntime = new WeakMap<object, ReturnType<typeof makeEnvironmentSessionAtoms>>();

export function createEnvironmentSessionAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
): ReturnType<typeof makeEnvironmentSessionAtoms<R, E>> {
  const existing = sessionAtomsByRuntime.get(runtime);
  if (existing) return existing as ReturnType<typeof makeEnvironmentSessionAtoms<R, E>>;
  const atoms = makeEnvironmentSessionAtoms(runtime);
  sessionAtomsByRuntime.set(runtime, atoms);
  return atoms;
}
