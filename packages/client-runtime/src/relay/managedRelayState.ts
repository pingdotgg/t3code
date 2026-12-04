import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Atom, AtomRegistry } from "effect/reactivity";
import { msg } from "gt-i18n";

import { MarkedText, translatableMessage } from "../errors/translatable.ts";

// Clerk retries a failed token request itself, but waits 3 s before the first
// retry and longer before each next one. A fresh request usually answers at
// once, so a slow read is replaced instead of waited out.
const CLERK_TOKEN_READ_TIMEOUT_MS = 4_000;
const CLERK_TOKEN_READ_ATTEMPTS = 3;

export interface ManagedRelaySession {
  readonly accountId: string;
  /** Clerk's session token, which Spacetime maps to the account identity. */
  readonly readClerkSessionToken: () => Effect.Effect<string | null, ManagedRelaySessionError>;
}

export interface ManagedRelaySessionInput {
  readonly accountId: string;
  readonly readClerkSessionToken: () => Promise<string | null>;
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

const tokenReaders = new WeakMap<ManagedRelaySession, { current: () => Promise<string | null> }>();

function createManagedRelaySession(input: ManagedRelaySessionInput): ManagedRelaySession {
  const session: ManagedRelaySession = {
    accountId: input.accountId,
    readClerkSessionToken: Effect.fn("clientRuntime.managedRelaySession.readClerkSessionToken")(
      function* () {
        for (let attempt = 0; attempt < CLERK_TOKEN_READ_ATTEMPTS; attempt += 1) {
          const token = yield* Effect.tryPromise({
            try: () => tokenReaders.get(session)!.current(),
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
      },
    ),
  };
  tokenReaders.set(session, { current: input.readClerkSessionToken });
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
    const reader = tokenReaders.get(current);
    if (reader) {
      // Clerk can replace its token reader during routine same-account refreshes.
      // Keep the session stable so those refreshes do not invalidate queries or reconnect leases.
      reader.current = input.readClerkSessionToken;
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
