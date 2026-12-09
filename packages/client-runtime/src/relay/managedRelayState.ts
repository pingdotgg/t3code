import { msg } from "gt-i18n";
import {
  MarkedText,
  messageFromError,
  translatableDetail,
  translatableMessage,
} from "../errors/translatable.ts";
import type { EnvironmentId } from "@t3tools/contracts";
import type { RelayClientEnvironmentRecord, RelayHostRequest } from "@t3tools/contracts/relay";
import { hostKeyThumbprint, hostRequestCode } from "@t3tools/shared/hostRequest";
import { decodeRelayJwt } from "@t3tools/shared/relayJwt";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { type ConnectionAttemptError, ConnectionTransientError } from "../connection/model.ts";
import { findErrorTraceId } from "../errors/errorTrace.ts";
import { type AtomCommand, runAtomCommand } from "../state/runtime.ts";
import type { RelayEnvironmentDiscoveryState } from "./discovery.ts";
import * as ManagedRelay from "./managedRelay.ts";
import { relayProtectedErrorText } from "./errorPresentation.ts";

const DEFAULT_STALE_TIME_MS = 15_000;
const DEFAULT_IDLE_TTL_MS = 5 * 60_000;
const HOST_REQUESTS_POLL_MS = 10_000;
// Allow for the host's two-minute provisioning timeout without starting a second timer.
const HOST_LINK_FOLLOW_UP_POLLS = 120_000 / HOST_REQUESTS_POLL_MS;
const CLERK_TOKEN_EXPIRY_SKEW_MS = 5_000;
// Clerk retries a failed token request itself, but waits 3 s before the first
// retry and longer before each next one. A fresh request usually answers at
// once, so a slow read is replaced instead of waited out.
const CLERK_TOKEN_READ_TIMEOUT_MS = 4_000;
const CLERK_TOKEN_READ_ATTEMPTS = 3;
const isManagedRelayRequestFailedError = Schema.is(ManagedRelay.ManagedRelayRequestFailedError);
// What the account list reports while this device is offline.
const OFFLINE = new ConnectionTransientError({
  reason: "network",
  ...translatableDetail(msg("This device is offline")),
});

export interface ManagedRelaySession {
  readonly accountId: string;
  readonly readClerkToken: () => Effect.Effect<string | null, ManagedRelaySessionError>;
}

export interface ManagedRelaySessionInput {
  readonly accountId: string;
  readonly readClerkToken: () => Promise<string | null>;
}

interface ManagedRelaySessionControl {
  readonly updateReadClerkToken: (
    readClerkToken: ManagedRelaySessionInput["readClerkToken"],
  ) => void;
}

export interface ManagedRelaySnapshotState<A> {
  readonly data: A | null;
  readonly error: string | null;
  /** `error` as marked text, when the failure carries it. */
  readonly i18nError?: MarkedText;
  readonly errorTraceId: string | null;
  readonly isPending: boolean;
}

export interface ManagedRelayQueryEvent {
  readonly operation: "environments" | "devices" | "t3chat-link" | "host-requests";
  readonly stage: "clerk-token" | "relay-request";
  readonly phase: "start" | "success" | "failure";
  readonly accountId: string;
  readonly environmentId?: string;
  readonly message?: string;
  readonly traceId?: string | null;
}

export class ManagedRelaySessionError extends Schema.TaggedError<ManagedRelaySessionError>()(
  "ManagedRelaySessionError",
  {
    message: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const managedRelaySessionAtom = Atom.make<ManagedRelaySession | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("managed-relay:session"),
);

const managedRelaySessionControls = new WeakMap<ManagedRelaySession, ManagedRelaySessionControl>();

export function createManagedRelaySession(input: ManagedRelaySessionInput): ManagedRelaySession {
  let cachedToken: { readonly token: string; readonly expiresAtMillis: number } | null = null;
  let pendingToken: {
    readonly operation: Promise<string | null>;
    readonly startedAtMillis: number;
  } | null = null;
  let readClerkToken = input.readClerkToken;
  let tokenProviderGeneration = 0;

  const readCachedClerkToken = async (nowMillis: number): Promise<string | null> => {
    if (cachedToken && cachedToken.expiresAtMillis > nowMillis + CLERK_TOKEN_EXPIRY_SKEW_MS) {
      return cachedToken.token;
    }
    // A read that outlived its timeout is left running, since it still fills
    // the cache, but later readers start a fresh one instead of joining it.
    if (pendingToken && nowMillis - pendingToken.startedAtMillis < CLERK_TOKEN_READ_TIMEOUT_MS) {
      return await pendingToken.operation;
    }

    const operationGeneration = tokenProviderGeneration;
    const operation = readClerkToken().then((token) => {
      if (operationGeneration !== tokenProviderGeneration) {
        return token;
      }
      if (!token) {
        cachedToken = null;
        return null;
      }
      const expiresAtSeconds = Effect.runSync(
        decodeRelayJwt(token).pipe(
          Effect.map((claims) => claims.exp),
          Effect.orElseSucceed(() => undefined),
        ),
      );
      cachedToken =
        typeof expiresAtSeconds === "number"
          ? { token, expiresAtMillis: expiresAtSeconds * 1_000 }
          : null;
      return token;
    });
    const pending = { operation, startedAtMillis: nowMillis };
    pendingToken = pending;
    try {
      return await operation;
    } finally {
      if (pendingToken === pending) {
        pendingToken = null;
      }
    }
  };

  const session: ManagedRelaySession = {
    accountId: input.accountId,
    readClerkToken: Effect.fn("clientRuntime.managedRelaySession.readClerkToken")(function* () {
      for (let attempt = 0; attempt < CLERK_TOKEN_READ_ATTEMPTS; attempt += 1) {
        const nowMillis = yield* Clock.currentTimeMillis;
        const token = yield* Effect.tryPromise({
          try: () => readCachedClerkToken(nowMillis),
          catch: (cause) =>
            new ManagedRelaySessionError({
              ...translatableMessage(msg("Could not obtain the T3 Connect session token.")),
              cause,
            }),
        }).pipe(Effect.timeoutOption(CLERK_TOKEN_READ_TIMEOUT_MS));
        if (Option.isSome(token)) return token.value;
      }
      return yield* new ManagedRelaySessionError(
        translatableMessage(msg("Timed out obtaining the T3 Connect session token.")),
      );
    }),
  };
  managedRelaySessionControls.set(session, {
    updateReadClerkToken: (nextReadClerkToken) => {
      readClerkToken = nextReadClerkToken;
      tokenProviderGeneration += 1;
      pendingToken = null;
    },
  });
  return session;
}

export function setManagedRelaySession(
  registry: AtomRegistry.AtomRegistry,
  input: ManagedRelaySessionInput | null,
): void {
  const current = registry.get(managedRelaySessionAtom);
  if (input === null) {
    if (current !== null) {
      registry.set(managedRelaySessionAtom, null);
    }
    return;
  }
  if (current?.accountId === input.accountId) {
    const control = managedRelaySessionControls.get(current);
    if (control) {
      // Clerk can replace its token reader during routine same-account refreshes.
      // Keep the session stable so those refreshes do not invalidate queries or reconnect leases.
      control.updateReadClerkToken(input.readClerkToken);
      return;
    }
  }
  registry.set(managedRelaySessionAtom, createManagedRelaySession(input));
}

export function managedRelayAccountChanges(
  registry: AtomRegistry.AtomRegistry,
): Stream.Stream<string | null> {
  return AtomRegistry.toStream(registry, managedRelaySessionAtom).pipe(
    Stream.map((session) => session?.accountId ?? null),
    Stream.changes,
    Stream.drop(1),
  );
}

function readSessionClerkToken(
  session: ManagedRelaySession,
): Effect.Effect<string, ManagedRelaySessionError> {
  return session.readClerkToken().pipe(
    Effect.filterOrFail(
      (token): token is string => Boolean(token),
      () =>
        new ManagedRelaySessionError(
          translatableMessage(msg("The T3 Connect session token is unavailable.")),
        ),
    ),
  );
}

const SIGN_IN_BEFORE = {
  deregister: msg("Sign in to T3 Connect before deregistering an environment."),
  "link-t3chat": msg("Sign in to T3 Connect before linking T3 Chat."),
  "unlink-t3chat": msg("Sign in to T3 Connect before unlinking T3 Chat."),
  "decide-host-request": msg("Sign in to T3 Connect before adding or rejecting a machine."),
};

function requireSessionClerkToken(
  registry: AtomRegistry.AtomRegistry,
  accountId: string,
  action: keyof typeof SIGN_IN_BEFORE,
): Effect.Effect<string, ManagedRelaySessionError> {
  const session = registry.get(managedRelaySessionAtom);
  if (!session || session.accountId !== accountId) {
    return Effect.fail(new ManagedRelaySessionError(translatableMessage(SIGN_IN_BEFORE[action])));
  }
  return readSessionClerkToken(session);
}

export const deregisterManagedRelayEnvironment = Effect.fn(
  "clientRuntime.managedRelaySession.deregisterEnvironment",
)(function* (
  registry: AtomRegistry.AtomRegistry,
  input: { readonly accountId: string; readonly environmentId: EnvironmentId },
) {
  const clerkToken = yield* requireSessionClerkToken(registry, input.accountId, "deregister");
  const relay = yield* ManagedRelay.ManagedRelayClient;
  yield* relay.unlinkEnvironment({ clerkToken, environmentId: input.environmentId });
});

/** Returns the T3 Chat page URL where the signed-in user confirms the link. */
export const createManagedRelayT3ChatLinkRequest = Effect.fn(
  "clientRuntime.managedRelaySession.createT3ChatLinkRequest",
)(function* (registry: AtomRegistry.AtomRegistry, input: { readonly accountId: string }) {
  const clerkToken = yield* requireSessionClerkToken(registry, input.accountId, "link-t3chat");
  const relay = yield* ManagedRelay.ManagedRelayClient;
  return (yield* relay.createT3ChatLinkRequest({ clerkToken })).url;
});

export const unlinkManagedRelayT3Chat = Effect.fn("clientRuntime.managedRelaySession.unlinkT3Chat")(
  function* (registry: AtomRegistry.AtomRegistry, input: { readonly accountId: string }) {
    const clerkToken = yield* requireSessionClerkToken(registry, input.accountId, "unlink-t3chat");
    const relay = yield* ManagedRelay.ManagedRelayClient;
    yield* relay.unlinkT3Chat({ clerkToken });
  },
);

export type HostRequestDecision = "approve" | "reject";

/**
 * The code to compare with the one the machine prints, computed here so the relay cannot pick
 * it. `null` when the key does not hash to the thumbprint an approval would send.
 */
export function verifiedHostRequestCode(request: RelayHostRequest): string | null {
  if (hostKeyThumbprint(request.environmentPublicKey) !== request.hostKeyThumbprint) return null;
  return hostRequestCode(request);
}

/** Where the relay saw the request come from, e.g. `Berlin, DE · Hetzner`. */
export function hostRequestObservedLabel(request: RelayHostRequest): string | null {
  const observed = request.observed;
  if (!observed) return null;
  const place = [observed.city, observed.country].filter(Boolean).join(", ");
  return [place, observed.asOrganization].filter(Boolean).join(" · ") || null;
}

function requireClerkToken(
  get: Atom.AtomContext,
  accountId: string,
): Effect.Effect<string, ManagedRelaySessionError> {
  const session = get(managedRelaySessionAtom);
  if (!session || session.accountId !== accountId) {
    return Effect.fail(
      new ManagedRelaySessionError(
        translatableMessage(msg("Sign in to T3 Connect before loading relay data.")),
      ),
    );
  }
  return readSessionClerkToken(session);
}

function describeManagedRelayFailure(cause: Cause.Cause<unknown>): {
  readonly message: string;
  readonly i18nMessage?: MarkedText;
  readonly traceId: string | null;
} {
  const error = Cause.squash(cause);
  const traceId = findErrorTraceId(error);
  if (isManagedRelayRequestFailedError(error) && error.relayError) {
    return { ...translatableMessage(...relayProtectedErrorText(error.relayError)), traceId };
  }
  return error instanceof Error
    ? { ...messageFromError(error), traceId }
    : { ...translatableMessage(msg("Could not load T3 Connect data.")), traceId };
}

export function readManagedRelaySnapshotState<A>(
  result: AsyncResult.AsyncResult<A, unknown>,
): ManagedRelaySnapshotState<A> {
  const failure = result._tag === "Failure" ? describeManagedRelayFailure(result.cause) : null;
  return {
    data: AsyncResult.getOrElse(result, () => null),
    error: failure?.message ?? null,
    ...(failure?.i18nMessage !== undefined ? { i18nError: failure.i18nMessage } : {}),
    errorTraceId: failure?.traceId ?? null,
    isPending: result.waiting,
  };
}

// Logged where the listing runs so each failed fetch reports once, however many
// components read the atom.
const logListingFailure =
  (label: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    self.pipe(
      Effect.tapCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.void;
        const { message, traceId } = describeManagedRelayFailure(cause);
        return Effect.logError(`[t3-cloud] Relay ${label} listing failed`).pipe(
          Effect.annotateLogs({ message, traceId }),
        );
      }),
    );

export function createManagedRelayQueryManager(
  runtime: Atom.AtomRuntime<ManagedRelay.ManagedRelayClient>,
  options: {
    readonly staleTimeMs?: number;
    readonly idleTtlMs?: number;
    readonly onQueryEvent?: (event: ManagedRelayQueryEvent) => void;
    /** Relay discovery, which owns the account's environment list. */
    readonly membership: {
      readonly stateValueAtom: Atom.Atom<RelayEnvironmentDiscoveryState>;
      readonly refreshAfterMutation: AtomCommand<void, void, unknown>;
      readonly revalidate: AtomCommand<number, void, unknown>;
    };
  },
) {
  const staleTime = options.staleTimeMs ?? DEFAULT_STALE_TIME_MS;
  const idleTtl = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
  const observe = Effect.fn("managedRelayState.observe")(function* <A, E, R>(
    input: Omit<ManagedRelayQueryEvent, "phase" | "message" | "traceId">,
    effect: Effect.Effect<A, E, R>,
  ): Effect.fn.Return<A, E, R> {
    options.onQueryEvent?.({ ...input, phase: "start" });
    return yield* effect.pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (exit._tag === "Success") {
            options.onQueryEvent?.({ ...input, phase: "success" });
            return;
          }
          const error = Cause.squash(exit.cause);
          options.onQueryEvent?.({
            ...input,
            phase: "failure",
            message: error instanceof Error ? error.message : String(error),
            traceId: findErrorTraceId(error),
          });
        }),
      ),
    );
  });

  const refreshMembership = (registry: AtomRegistry.AtomRegistry) =>
    void runAtomCommand(registry, options.membership.refreshAfterMutation, undefined);

  type EnvironmentsResult = AsyncResult.AsyncResult<
    ReadonlyArray<RelayClientEnvironmentRecord>,
    ConnectionAttemptError
  >;
  // Discovery's membership, so the account is listed once for discovery and for this page.
  const environmentsAtom = Atom.family((accountId: string) => {
    // Health checks change discovery often; the page re-renders only when its answer changes.
    let last:
      | {
          readonly records: ReadonlyArray<RelayClientEnvironmentRecord> | undefined;
          readonly waiting: boolean;
          readonly error: ConnectionAttemptError | undefined;
          readonly result: EnvironmentsResult;
        }
      | undefined;
    return Atom.make((get): EnvironmentsResult => {
      const state = get(options.membership.stateValueAtom);
      const membership = Option.getOrUndefined(state.membership);
      const records = membership?.accountId === accountId ? membership.records : undefined;
      // Pending covers the list request, not the health checks after it.
      const waiting = state.refreshing && membership?.listing !== state.listing;
      const listError =
        membership === undefined || records !== undefined
          ? Option.getOrUndefined(state.error)
          : undefined;
      // Being offline now outranks an older failure, and settles a list that never loaded.
      const error =
        state.offline && !waiting && (records === undefined || listError !== undefined)
          ? OFFLINE
          : listError;
      const previous = last;
      if (
        previous !== undefined &&
        previous.records === records &&
        previous.waiting === waiting &&
        previous.error === error
      ) {
        return previous.result;
      }
      const result: EnvironmentsResult =
        error !== undefined
          ? AsyncResult.fail(error, {
              previousSuccess:
                records === undefined ? Option.none() : Option.some(AsyncResult.success(records)),
              waiting,
            })
          : records === undefined
            ? AsyncResult.initial(waiting)
            : AsyncResult.success(records, { waiting });
      last = { records, waiting, error, result };
      return result;
    }).pipe(Atom.withLabel(`managed-relay:environments:${accountId}`));
  });

  const devicesAtom = Atom.family((accountId: string) =>
    runtime
      .atom((get) =>
        Effect.gen(function* () {
          const base = { operation: "devices" as const, accountId };
          const clerkToken = yield* observe(
            { ...base, stage: "clerk-token" },
            requireClerkToken(get, accountId),
          );
          const relay = yield* ManagedRelay.ManagedRelayClient;
          return yield* observe(
            { ...base, stage: "relay-request" },
            relay.listDevices({ clerkToken }),
          );
        }).pipe(logListingFailure("device")),
      )
      .pipe(
        Atom.swr({ staleTime, revalidateOnMount: true }),
        Atom.setIdleTTL(idleTtl),
        Atom.withLabel(`managed-relay:devices:${accountId}`),
      ),
  );

  const t3ChatLinkAtom = Atom.family((accountId: string) =>
    runtime
      .atom((get) =>
        Effect.gen(function* () {
          const base = { operation: "t3chat-link" as const, accountId };
          const clerkToken = yield* observe(
            { ...base, stage: "clerk-token" },
            requireClerkToken(get, accountId),
          );
          const relay = yield* ManagedRelay.ManagedRelayClient;
          return yield* observe(
            { ...base, stage: "relay-request" },
            relay.getT3ChatLink({ clerkToken }),
          );
        }),
      )
      .pipe(
        Atom.swr({ staleTime, revalidateOnMount: true }),
        Atom.setIdleTTL(idleTtl),
        Atom.withLabel(`managed-relay:t3chat-link:${accountId}`),
      ),
  );

  const rejectedRequests = new WeakSet<RelayHostRequest>();
  const hostRequestsAtom = Atom.family((accountId: string) => {
    let lastListed: ReadonlyArray<RelayHostRequest> = [];
    const pollsLeft = new Map<EnvironmentId, number>();

    return runtime
      .atom((get) =>
        Effect.gen(function* () {
          const base = { operation: "host-requests" as const, accountId };
          const clerkToken = yield* observe(
            { ...base, stage: "clerk-token" },
            requireClerkToken(get, accountId),
          );
          const relay = yield* ManagedRelay.ManagedRelayClient;
          const requests = yield* observe(
            { ...base, stage: "relay-request" },
            relay.listHostRequests({ clerkToken }),
          );
          const ids = new Set(requests.map((request) => request.requestId));
          // A claim removes the request before provisioning finishes, sometimes between polls.
          // A cancellation on another device looks the same, so bound the extra reads.
          for (const request of lastListed) {
            if (!ids.has(request.requestId) && !rejectedRequests.has(request)) {
              pollsLeft.set(request.environmentId, HOST_LINK_FOLLOW_UP_POLLS + 1);
            }
          }
          lastListed = requests;
          if (pollsLeft.size > 0) {
            const listed = AsyncResult.getOrElse(
              get.registry.get(environmentsAtom(accountId)),
              () => [],
            );
            for (const [id, remaining] of pollsLeft) {
              if (remaining <= 1 || listed.some((env) => env.environmentId === id)) {
                pollsLeft.delete(id);
              } else {
                pollsLeft.set(id, remaining - 1);
              }
            }
            refreshMembership(get.registry);
          }
          return requests;
        }).pipe(logListingFailure("host request")),
      )
      .pipe(
        Atom.swr({ staleTime, revalidateOnMount: true }),
        Atom.setIdleTTL(idleTtl),
        Atom.withRefresh(HOST_REQUESTS_POLL_MS),
        Atom.withLabel(`managed-relay:host-requests:${accountId}`),
      );
  });

  /** Approves for the exact key the user was shown, or rejects, then reloads the list. */
  const decideHostRequest = Effect.fn("clientRuntime.managedRelaySession.decideHostRequest")(
    function* (
      registry: AtomRegistry.AtomRegistry,
      input: {
        readonly accountId: string;
        readonly request: RelayHostRequest;
        readonly decision: HostRequestDecision;
      },
    ) {
      const clerkToken = yield* requireSessionClerkToken(
        registry,
        input.accountId,
        "decide-host-request",
      );
      const relay = yield* ManagedRelay.ManagedRelayClient;
      const { requestId, hostKeyThumbprint } = input.request;
      if (input.decision === "approve") {
        yield* relay.approveHostRequest({ clerkToken, requestId, hostKeyThumbprint });
        return;
      }
      yield* relay.rejectHostRequest({ clerkToken, requestId });
      rejectedRequests.add(input.request);
    },
    (effect, registry, input) =>
      Effect.ensuring(
        effect,
        Effect.sync(() => registry.refresh(hostRequestsAtom(input.accountId))),
      ),
  );

  return {
    environmentsAtom,
    devicesAtom,
    t3ChatLinkAtom,
    hostRequestsAtom,
    decideHostRequest,
    refreshHostRequests(registry: AtomRegistry.AtomRegistry, accountId: string): void {
      registry.refresh(hostRequestsAtom(accountId));
    },
    refreshEnvironments(registry: AtomRegistry.AtomRegistry, _accountId: string): void {
      refreshMembership(registry);
    },
    /**
     * Call when a screen showing the account's environments opens. Lists again only when the list
     * is missing or older than `staleTimeMs`, sharing any list request already out.
     */
    revalidateEnvironments(registry: AtomRegistry.AtomRegistry): void {
      void runAtomCommand(registry, options.membership.revalidate, staleTime);
    },
    refreshDevices(registry: AtomRegistry.AtomRegistry, accountId: string): void {
      registry.refresh(devicesAtom(accountId));
    },
    refreshT3ChatLink(registry: AtomRegistry.AtomRegistry, accountId: string): void {
      registry.refresh(t3ChatLinkAtom(accountId));
    },
  };
}
