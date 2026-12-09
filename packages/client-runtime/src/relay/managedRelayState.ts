import { msg } from "gt-i18n";
import { MarkedText, messageFromError, translatableMessage } from "../errors/translatable.ts";
import type { EnvironmentId } from "@t3tools/contracts";
import type { RelayHostRequest } from "@t3tools/contracts/relay";
import { hostKeyThumbprint, hostRequestCode } from "@t3tools/shared/hostRequest";
import { decodeRelayJwt } from "@t3tools/shared/relayJwt";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { findErrorTraceId } from "../errors/errorTrace.ts";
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

type ManagedRelayEnvironmentRow = Effect.Success<
  ReturnType<ManagedRelay.ManagedRelayClient["Service"]["listEnvironments"]>
>[number];
type RegistrationRemovalOutcome = Effect.Success<
  ReturnType<ManagedRelay.ManagedRelayClient["Service"]["removeEnvironmentRegistration"]>
>;

export interface ManagedRelayDeregisterInput {
  readonly accountId: string;
  /** The record as shown when the user opened the confirmation. Never re-read at submit. */
  readonly environment: Pick<ManagedRelayEnvironmentRow, "environmentId" | "registrationId">;
}

/**
 * What a deregistration did. Only `removed` frees the host slot. The `cause` is the removal
 * error whose reply never arrived, so its trace id stays available.
 */
export type ManagedRelayDeregisterResult =
  | {
      readonly outcome:
        | "removed"
        | "removed_cleanup_incomplete"
        | "already_absent"
        | "stale"
        | "unsupported";
    }
  | {
      readonly outcome: "absent_cleanup_unknown" | "still_listed" | "unconfirmed";
      readonly cause: ManagedRelay.ManagedRelayClientError;
    };

/** Results that mean the bound registration is off the account. Retry cleanup may follow. */
export function isDeregisteredResult(result: ManagedRelayDeregisterResult): boolean {
  return (
    result.outcome === "removed" ||
    result.outcome === "removed_cleanup_incomplete" ||
    result.outcome === "already_absent" ||
    result.outcome === "absent_cleanup_unknown"
  );
}

/** Offer "Retry cleanup", which sends the same conditional request again. */
export function deregisterCleanupOwed(result: ManagedRelayDeregisterResult): boolean {
  return (
    result.outcome === "removed_cleanup_incomplete" || result.outcome === "absent_cleanup_unknown"
  );
}

const DEREGISTER_RESULT_TEXT = {
  removed: {
    title: msg("Server deregistered"),
    description: msg("T3 Connect access was revoked and a host space is now available."),
  },
  removed_cleanup_incomplete: {
    title: msg("Server deregistered, cleanup pending"),
    description: msg(
      "The server was removed from your account, but T3 Connect did not finish cleanup. Retry cleanup to finish.",
    ),
  },
  absent_cleanup_unknown: {
    title: msg("Server deregistered, cleanup unknown"),
    description: msg(
      "The server is no longer on your account, but we could not confirm that T3 Connect finished cleanup. Retry cleanup to make sure.",
    ),
  },
  already_absent: {
    title: msg("Server already removed"),
    description: msg("This server was not on your account anymore. Nothing was changed."),
  },
  stale: {
    title: msg("Server was added again"),
    description: msg("This server was added to your account again. Nothing was removed."),
  },
  still_listed: {
    title: msg("Could not deregister server"),
    description: msg("The server is still on your account. Try again."),
  },
  unconfirmed: {
    title: msg("Could not confirm deregistration"),
    description: msg("We could not check if the server was removed. Refresh to see your servers."),
  },
  unsupported: {
    title: msg("Deregister is not available"),
    description: msg(
      "Removing a server from your account needs a newer T3 Connect service. Nothing was changed.",
    ),
  },
} satisfies Record<
  ManagedRelayDeregisterResult["outcome"],
  { readonly title: string; readonly description: string }
>;

const REMOVED_WITHOUT_TUNNEL_TEXT = {
  title: DEREGISTER_RESULT_TEXT.removed.title,
  description: msg("The server was removed from your account."),
};

/**
 * Title and body for a result, shared by every client. `target` is the record bound at
 * confirmation: only a removed managed tunnel frees a host space.
 */
export function deregisterResultText(
  result: Pick<ManagedRelayDeregisterResult, "outcome">,
  target: Pick<ManagedRelayEnvironmentRow, "endpoint">,
) {
  return result.outcome === "removed" && target.endpoint.providerKind !== "cloudflare_tunnel"
    ? REMOVED_WITHOUT_TUNNEL_TEXT
    : DEREGISTER_RESULT_TEXT[result.outcome];
}

/** Body of the deregister confirmation for the record bound when it opened. */
export function deregisterConfirmationText(target: Pick<ManagedRelayEnvironmentRow, "endpoint">) {
  return target.endpoint.providerKind === "cloudflare_tunnel"
    ? msg(
        "Access through T3 Connect will be revoked for this account. Its managed tunnel will be removed. Local connections on your devices are not changed.",
      )
    : msg(
        "Access through T3 Connect will be revoked for this account. Local connections on your devices are not changed.",
      );
}

const REMOVAL_OUTCOMES = {
  revoked: "removed",
  revoked_teardown_incomplete: "removed_cleanup_incomplete",
  stale: "stale",
  already_absent: "already_absent",
} as const satisfies Record<RegistrationRemovalOutcome, ManagedRelayDeregisterResult["outcome"]>;

/**
 * `unsupported`: the relay predates the route (undeclared 404), so nothing changed.
 * `rejected`: the relay refused or nothing was sent. `ambiguous`: the revoke may have committed.
 */
function classifyRemovalFailure(
  error: ManagedRelay.ManagedRelayClientError,
): "unsupported" | "rejected" | "ambiguous" {
  switch (error._tag) {
    case "ManagedRelayRequestTimeoutError":
      return "ambiguous";
    case "ManagedRelayRequestFailedError": {
      if (error.transportFailed) return "ambiguous";
      if (error.relayError) {
        return error.relayError._tag === "RelayAuthInvalidError" ? "rejected" : "ambiguous";
      }
      const status = error.status;
      if (status === 404) return "unsupported";
      // 408 means the relay gave up on the request, which may have run.
      if (status !== undefined && status >= 400 && status < 500 && status !== 408) {
        return "rejected";
      }
      // 5xx, and replies that did not decode (including a 2xx body).
      return "ambiguous";
    }
    default:
      // URL, DPoP and token errors fail before the request is sent.
      return "rejected";
  }
}

function deregisterAccountChangedError() {
  return new ManagedRelaySessionError(
    translatableMessage(msg("The T3 Connect account changed before the server was deregistered.")),
  );
}

/**
 * The revoke may have committed. Reads the same account's list once as evidence. It never sends
 * the removal again and never starts cleanup.
 */
const confirmAmbiguousDeregistration = Effect.fn(
  "clientRuntime.managedRelaySession.confirmAmbiguousDeregistration",
)(function* (
  registry: AtomRegistry.AtomRegistry,
  input: ManagedRelayDeregisterInput & { readonly registrationId: string },
  cause: ManagedRelay.ManagedRelayClientError,
) {
  const unconfirmed = { outcome: "unconfirmed", cause } as const;
  const session = registry.get(managedRelaySessionAtom);
  if (session?.accountId !== input.accountId) return unconfirmed;
  const relay = yield* ManagedRelay.ManagedRelayClient;
  const listed = yield* readSessionClerkToken(session).pipe(
    Effect.flatMap((clerkToken) =>
      registry.get(managedRelaySessionAtom)?.accountId === input.accountId
        ? relay.listEnvironments({ clerkToken }).pipe(Effect.asSome)
        : Effect.succeedNone,
    ),
    Effect.orElseSucceed(() => Option.none()),
  );
  if (
    Option.isNone(listed) ||
    registry.get(managedRelaySessionAtom)?.accountId !== input.accountId
  ) {
    return unconfirmed;
  }
  const current = listed.value.find(
    (environment) => environment.environmentId === input.environment.environmentId,
  );
  if (current === undefined) return { outcome: "absent_cleanup_unknown", cause } as const;
  if (current.registrationId === input.registrationId) {
    return { outcome: "still_listed", cause } as const;
  }
  return { outcome: "stale" } as const;
});

/**
 * Removes the bound registration from the account. Missing or changed sessions fail. Relays
 * without the conditional route give `unsupported`; it never falls back to the unconditional
 * unlink, which would remove a registration another device added since.
 */
export const deregisterManagedRelayEnvironment = Effect.fn(
  "clientRuntime.managedRelaySession.deregisterEnvironment",
)(function* (
  registry: AtomRegistry.AtomRegistry,
  input: ManagedRelayDeregisterInput,
): Effect.fn.Return<
  ManagedRelayDeregisterResult,
  ManagedRelaySessionError | ManagedRelay.ManagedRelayClientError,
  ManagedRelay.ManagedRelayClient
> {
  const clerkToken = yield* requireSessionClerkToken(registry, input.accountId, "deregister");
  const { environmentId, registrationId } = input.environment;
  if (registrationId === undefined) return { outcome: "unsupported" };
  if (registry.get(managedRelaySessionAtom)?.accountId !== input.accountId) {
    return yield* deregisterAccountChangedError();
  }
  const relay = yield* ManagedRelay.ManagedRelayClient;
  const removal = yield* Effect.result(
    relay.removeEnvironmentRegistration({ clerkToken, environmentId, registrationId }),
  );
  if (removal._tag === "Success") {
    if (registry.get(managedRelaySessionAtom)?.accountId !== input.accountId) {
      return yield* deregisterAccountChangedError();
    }
    return { outcome: REMOVAL_OUTCOMES[removal.success] };
  }
  switch (classifyRemovalFailure(removal.failure)) {
    case "unsupported":
      return { outcome: "unsupported" };
    case "rejected":
      return yield* removal.failure;
    case "ambiguous":
      return yield* confirmAmbiguousDeregistration(
        registry,
        { ...input, registrationId },
        removal.failure,
      );
  }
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
  options?: {
    readonly staleTimeMs?: number;
    readonly idleTtlMs?: number;
    readonly onQueryEvent?: (event: ManagedRelayQueryEvent) => void;
    /** Refresh discovery when a machine may have joined. */
    readonly onHostLinked?: (registry: AtomRegistry.AtomRegistry) => void;
  },
) {
  const staleTime = options?.staleTimeMs ?? DEFAULT_STALE_TIME_MS;
  const idleTtl = options?.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
  const observe = Effect.fn("managedRelayState.observe")(function* <A, E, R>(
    input: Omit<ManagedRelayQueryEvent, "phase" | "message" | "traceId">,
    effect: Effect.Effect<A, E, R>,
  ): Effect.fn.Return<A, E, R> {
    options?.onQueryEvent?.({ ...input, phase: "start" });
    return yield* effect.pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (exit._tag === "Success") {
            options?.onQueryEvent?.({ ...input, phase: "success" });
            return;
          }
          const error = Cause.squash(exit.cause);
          options?.onQueryEvent?.({
            ...input,
            phase: "failure",
            message: error instanceof Error ? error.message : String(error),
            traceId: findErrorTraceId(error),
          });
        }),
      ),
    );
  });

  const environmentsAtom = Atom.family((accountId: string) =>
    runtime
      .atom((get) =>
        Effect.gen(function* () {
          const base = { operation: "environments" as const, accountId };
          const clerkToken = yield* observe(
            { ...base, stage: "clerk-token" },
            requireClerkToken(get, accountId),
          );
          const relay = yield* ManagedRelay.ManagedRelayClient;
          return yield* observe(
            { ...base, stage: "relay-request" },
            relay.listEnvironments({ clerkToken }),
          );
        }).pipe(logListingFailure("environment")),
      )
      .pipe(
        Atom.swr({ staleTime, revalidateOnMount: true }),
        Atom.setIdleTTL(idleTtl),
        Atom.withLabel(`managed-relay:environments:${accountId}`),
      ),
  );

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
            const environments = environmentsAtom(accountId);
            const listed = AsyncResult.getOrElse(get.registry.get(environments), () => []);
            for (const [id, remaining] of pollsLeft) {
              if (remaining <= 1 || listed.some((env) => env.environmentId === id)) {
                pollsLeft.delete(id);
              } else {
                pollsLeft.set(id, remaining - 1);
              }
            }
            get.registry.refresh(environments);
            options?.onHostLinked?.(get.registry);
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
    refreshEnvironments(registry: AtomRegistry.AtomRegistry, accountId: string): void {
      registry.refresh(environmentsAtom(accountId));
    },
    refreshDevices(registry: AtomRegistry.AtomRegistry, accountId: string): void {
      registry.refresh(devicesAtom(accountId));
    },
    refreshT3ChatLink(registry: AtomRegistry.AtomRegistry, accountId: string): void {
      registry.refresh(t3ChatLinkAtom(accountId));
    },
  };
}
