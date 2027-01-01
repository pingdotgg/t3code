import { msg } from "gt-i18n";
import { MarkedText, messageFromError, translatableMessage } from "../errors/translatable.ts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RelayHostRequest } from "@t3tools/contracts/relay";
import { hostKeyThumbprint, hostRequestCode } from "@t3tools/shared/hostRequest";
import { decodeRelayJwt } from "@t3tools/shared/relayJwt";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { AccountSignIn } from "../platform/capabilities.ts";
import { findErrorTraceId } from "../errors/errorTrace.ts";
import * as ManagedRelay from "./managedRelay.ts";
import { relayProtectedErrorText } from "./errorPresentation.ts";

const DEFAULT_STALE_TIME_MS = 15_000;
const DEFAULT_IDLE_TTL_MS = 5 * 60_000;
const HOST_REQUESTS_POLL_MS = 10_000;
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
  readonly signIn: Effect.Effect<Option.Option<AccountSignIn>>;
}

export interface ManagedRelaySessionInput {
  readonly accountId: string;
  readonly readClerkToken: () => Promise<string | null>;
  /** `readToken` returns Clerk's plain session token, never one from the relay's JWT template. */
  readonly readSignIn?: () => {
    readonly id: string;
    readonly readToken: () => Promise<string | null>;
  } | null;
}

interface ManagedRelaySessionControl {
  readonly updateReaders: (
    readers: Pick<ManagedRelaySessionInput, "readClerkToken" | "readSignIn">,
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

/**
 * A `readSignIn` for a Clerk SDK that gives tokens but no session id. Clerk puts the id only in its
 * plain session token, so a token without one is some other kind and is never handed on.
 */
export function createSignInReader(readPlainToken: () => Promise<string | null>) {
  let id: string | undefined;
  const readToken = async () => {
    const token = await readPlainToken();
    const claims = token === null ? null : Effect.runSync(Effect.option(decodeRelayJwt(token)));
    const sid = claims === null ? undefined : Option.getOrUndefined(claims)?.sid;
    if (typeof sid !== "string" || sid.length === 0) return null;
    id = sid;
    return token;
  };
  return {
    /** Learns the id. Until then `readSignIn` has no sign-in. */
    prepare: readToken,
    readSignIn: () => (id === undefined ? null : { id, readToken }),
  };
}

export function createManagedRelaySession(input: ManagedRelaySessionInput): ManagedRelaySession {
  let cachedToken: { readonly token: string; readonly expiresAtMillis: number } | null = null;
  let pendingToken: {
    readonly operation: Promise<string | null>;
    readonly startedAtMillis: number;
  } | null = null;
  let readClerkToken = input.readClerkToken;
  let readSignIn = input.readSignIn;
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
    signIn: Effect.sync(() =>
      Option.map(Option.fromNullishOr(readSignIn?.()), ({ id, readToken }) => ({
        id,
        proveLive: Effect.tryPromise({
          try: readToken,
          catch: (cause) =>
            new ManagedRelaySessionError({
              message: "Could not prove the account sign-in.",
              cause,
            }),
        }).pipe(
          Effect.timeout(CLERK_TOKEN_READ_TIMEOUT_MS),
          Effect.map(Option.fromNullOr),
          Effect.orElseSucceed(Option.none<string>),
          Effect.withSpan("clientRuntime.managedRelaySession.proveSignIn"),
        ),
      })),
    ),
  };
  managedRelaySessionControls.set(session, {
    updateReaders: (readers) => {
      readSignIn = readers.readSignIn;
      if (readers.readClerkToken === readClerkToken) return;
      readClerkToken = readers.readClerkToken;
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
      control.updateReaders(input);
      return;
    }
  }
  registry.set(managedRelaySessionAtom, createManagedRelaySession(input));
}

const clerkHandoverAtom = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("managed-relay-clerk-handover"),
);

/** Clerk loaded for an account a launch restored: whatever gave up on its token can go again. */
export const announceClerkHandover = (registry: AtomRegistry.AtomRegistry): void =>
  registry.update(clerkHandoverAtom, (count) => count + 1);

/**
 * Tells connections when the T3 Connect account loads at launch, changes or signs out. A restored
 * account loads twice: once by name, and again when Clerk can give it tokens.
 */
export function managedRelayCredentialWakeups(
  registry: AtomRegistry.AtomRegistry,
): Stream.Stream<"credentials-loaded" | "credentials-changed"> {
  const handovers = AtomRegistry.toStream(registry, clerkHandoverAtom).pipe(
    Stream.drop(1),
    Stream.map(() => "credentials-loaded" as const),
  );
  return AtomRegistry.toStream(registry, managedRelaySessionAtom).pipe(
    Stream.map((session) => session?.accountId ?? null),
    Stream.changes,
    Stream.zipWithPrevious,
    Stream.drop(1),
    Stream.map(([previous]) =>
      Option.getOrNull(previous) === null
        ? ("credentials-loaded" as const)
        : ("credentials-changed" as const),
    ),
    Stream.merge(handovers),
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

/** Removes the link the user saw, never one the machine made since then. */
export const deregisterManagedRelayEnvironment = Effect.fn(
  "clientRuntime.managedRelaySession.deregisterEnvironment",
)(function* (
  registry: AtomRegistry.AtomRegistry,
  input: {
    readonly accountId: string;
    readonly environmentId: EnvironmentId;
    readonly linkedAt: string;
  },
) {
  const { accountId, ...link } = input;
  const clerkToken = yield* requireSessionClerkToken(registry, accountId, "deregister");
  const relay = yield* ManagedRelay.ManagedRelayClient;
  const { ok } = yield* relay.unlinkEnvironment({ clerkToken, ...link });
  if (!ok) {
    return yield* new ManagedRelaySessionError(
      translatableMessage(
        msg("It was already removed or linked again. Check the updated list and try again."),
      ),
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

  const rejectedRequests = new Set<string>();
  const hostRequestListAtom = Atom.family((accountId: string) => {
    let lastListed: ReadonlyArray<RelayHostRequest> = [];
    const followUpUntil = new Map<EnvironmentId, number>();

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
          const now = yield* Clock.currentTimeMillis;
          const ids = new Set(requests.map((request) => request.requestId));
          // A claim removes the request before provisioning finishes, sometimes between polls.
          // A cancellation on another device looks the same, so bound the extra reads.
          for (const request of lastListed) {
            if (!ids.has(request.requestId) && !rejectedRequests.delete(request.requestId)) {
              followUpUntil.set(request.environmentId, now + 120_000);
            }
          }
          lastListed = requests;
          if (followUpUntil.size > 0) {
            const environments = environmentsAtom(accountId);
            const listed = AsyncResult.getOrElse(get.registry.get(environments), () => []);
            for (const [id, deadline] of followUpUntil) {
              if (now >= deadline || listed.some((env) => env.environmentId === id)) {
                followUpUntil.delete(id);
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
      rejectedRequests.add(requestId);
    },
    (effect, registry, input) =>
      Effect.ensuring(
        effect,
        Effect.sync(() => registry.refresh(hostRequestListAtom(input.accountId))),
      ),
  );

  return {
    environmentsAtom,
    devicesAtom,
    t3ChatLinkAtom,
    hostRequestListAtom,
    hostRequestsAtom: Atom.family((accountId: string) =>
      hostRequestListAtom(accountId).pipe(Atom.withRefresh(HOST_REQUESTS_POLL_MS)),
    ),
    decideHostRequest,
    refreshHostRequests(registry: AtomRegistry.AtomRegistry, accountId: string): void {
      registry.refresh(hostRequestListAtom(accountId));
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
