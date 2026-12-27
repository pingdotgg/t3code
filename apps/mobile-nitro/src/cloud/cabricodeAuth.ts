import { MarkedText, translatableMessage } from "@t3tools/client-runtime/errors";
import type { CabriCodeSessionPort } from "@t3tools/client-runtime/relay";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

export const SESSION_STORAGE_KEY = "cabricode.cloud.session";
const REQUEST_TIMEOUT_MS = 15_000;

const Account = Schema.Struct({ id: Schema.NonEmptyString, email: Schema.String });
const StoredSession = Schema.Struct({ token: Schema.NonEmptyString, user: Account });
type StoredSession = typeof StoredSession.Type;

const StoredSessionJson = Schema.fromJsonString(StoredSession);
const decodeStoredSession = Schema.decodeUnknownOption(StoredSessionJson);
const encodeStoredSession = Schema.encodeSync(StoredSessionJson);
const isAccountBody = Schema.is(Schema.Struct({ user: Account }));
const isTokenBody = Schema.is(Schema.Struct({ token: Schema.NonEmptyString }));
const isFailureBody = Schema.is(
  Schema.Struct({ code: Schema.optional(Schema.String), message: Schema.optional(Schema.String) }),
);

/** A refused or unanswered account request, in words for the person who made it. */
export class CloudAuthError extends Schema.TaggedError<CloudAuthError>()("CloudAuthError", {
  message: Schema.String,
  i18nMessage: MarkedText,
  /** 0 when the server did not answer. */
  status: Schema.Number,
}) {}

function refused(status: number, body: unknown) {
  const { code, message } = isFailureBody(body) ? body : {};
  const text =
    code === "INVALID_EMAIL_OR_PASSWORD"
      ? msg("That email and password do not match an account.")
      : status === 429
        ? msg("Too many attempts. Wait a moment and try again.")
        : message || msg("The server could not complete this. Try again.");
  return new CloudAuthError({ ...translatableMessage(text), status });
}

export interface AuthStorage {
  getSecureItem(key: string): string | undefined;
  setSecureItem(key: string, value: string): void;
  removeSecureItem(key: string): void;
}

/**
 * Better Auth's `bearer` plugin over plain fetch. The session token is stored in the keychain with
 * the account it belongs to, which keeps the account signed in while the server is unreachable.
 */
export function makeCabriCodeAuth(input: {
  readonly relayUrl: string;
  readonly storage: () => AuthStorage;
  readonly fetch: typeof globalThis.fetch;
}) {
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };

  // Throws while the keychain is locked, which must not read as signed out.
  const readStored = () => {
    const stored = input.storage().getSecureItem(SESSION_STORAGE_KEY);
    const session = stored === undefined ? undefined : decodeStoredSession(stored);
    return session?._tag === "Some" ? session.value : null;
  };

  /** Ends the session these reads were made for, unless another account signed in meanwhile. */
  const forget = ({ token }: StoredSession) => {
    if (readStored()?.token !== token) return;
    input.storage().removeSecureItem(SESSION_STORAGE_KEY);
    notify();
  };

  const request = async (path: string, token: string | null, body?: object) => {
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await input.fetch(`${input.relayUrl}/api/auth${path}`, {
        method: body === undefined ? "GET" : "POST",
        // A cookie beside the bearer token would put the request through the browser origin checks.
        credentials: "omit",
        headers: {
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: abort.signal,
      });
      const answer: unknown = await response.json().catch(() => undefined);
      return { status: response.status, ok: response.ok, headers: response.headers, body: answer };
    } catch {
      throw new CloudAuthError({
        ...translatableMessage(
          msg("Could not reach the server. Check your connection and try again."),
        ),
        status: 0,
      });
    } finally {
      clearTimeout(timeout);
    }
  };

  const getSession = async (): Promise<{ readonly user: typeof Account.Type } | null> => {
    const stored = readStored();
    if (stored === null) return null;
    const response = await request("/get-session", stored.token).catch(() => null);
    // Another account can have signed in, or this one out, while the server was answering.
    if (readStored()?.token !== stored.token) return getSession();
    if (response?.status === 401 || (response?.ok && response.body === null)) {
      input.storage().removeSecureItem(SESSION_STORAGE_KEY);
      return null;
    }
    const user = response?.ok && isAccountBody(response.body) ? response.body.user : stored.user;
    return { user: { id: user.id, email: user.email } };
  };

  const getJwt = async () => {
    const stored = readStored();
    if (stored === null) return null;
    const response = await request("/token", stored.token);
    if (response.status === 401) {
      forget(stored);
      return null;
    }
    if (!response.ok || !isTokenBody(response.body)) throw refused(response.status, response.body);
    return response.body.token;
  };

  const port = {
    getSession,
    subscribe: (onChange: () => void) => {
      listeners.add(onChange);
      return () => {
        listeners.delete(onChange);
      };
    },
    getJwt,
  } satisfies CabriCodeSessionPort;

  return {
    port,
    signIn: async (credentials: { readonly email: string; readonly password: string }) => {
      const response = await request("/sign-in/email", null, credentials);
      const { body } = response;
      const token =
        response.headers.get("set-auth-token") ?? (isTokenBody(body) ? body.token : null);
      if (!response.ok || !token || !isAccountBody(body)) throw refused(response.status, body);
      const user = { id: body.user.id, email: body.user.email };
      input.storage().setSecureItem(SESSION_STORAGE_KEY, encodeStoredSession({ token, user }));
      notify();
    },
    /** Signs this device out even when the server cannot be told. */
    signOut: async () => {
      const stored = readStored();
      if (stored === null) return;
      await request("/sign-out", stored.token, {}).catch(() => undefined);
      forget(stored);
    },
  };
}
