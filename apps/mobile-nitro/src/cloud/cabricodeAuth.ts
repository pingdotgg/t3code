import { MarkedText, translatableMessage } from "@t3tools/client-runtime/errors";
import { type CabriCodeSessionPort, INVITATION_HEADER } from "@t3tools/client-runtime/relay";
import {
  CabriCodeAdminInvitationCreated,
  type CabriCodeAdminInvitationCreateInput,
} from "@t3tools/contracts/cabricodeAdmin";
import { readMfaChallenge, SIGN_IN_REFUSALS } from "@t3tools/client-runtime/state/cabricodeAccount";
import { CabriCodeInvitationPreview } from "@t3tools/contracts/cabricodeCloud";
import { CABRICODE_MFA_COMPLETE_PATH } from "@t3tools/contracts/cabricodeSignIn";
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
const isInvitation = Schema.is(CabriCodeInvitationPreview);
const isCreatedInvitation = Schema.is(Schema.toEncoded(CabriCodeAdminInvitationCreated));
const isFailureBody = Schema.is(
  Schema.Struct({
    code: Schema.optional(Schema.String),
    message: Schema.optional(Schema.String),
    /** What the cloud's own endpoints send instead of `message`. */
    detail: Schema.optional(Schema.String),
  }),
);

/** A refused or unanswered account request, in words for the person who made it. */
export class CloudAuthError extends Schema.TaggedError<CloudAuthError>()("CloudAuthError", {
  message: Schema.String,
  i18nMessage: MarkedText,
  /** 0 when the server did not answer. */
  status: Schema.Number,
  code: Schema.optional(Schema.String),
}) {}
const isCloudAuthError = Schema.is(CloudAuthError);

function refused(status: number, body: unknown) {
  const { code, message, detail } = isFailureBody(body) ? body : {};
  const text =
    code === "INVALID_EMAIL_OR_PASSWORD"
      ? msg("That email and password do not match an account.")
      : ((code && SIGN_IN_REFUSALS[code]) ??
        (status === 429
          ? msg("Too many attempts. Wait a moment and try again.")
          : message || detail || msg("The server could not complete this. Try again.")));
  return new CloudAuthError({ ...translatableMessage(text), status, code });
}

/** Whether another code may be tried. Any other refusal needs the password once more. */
export const isWrongMfaCode = (error: unknown) =>
  isCloudAuthError(error) && error.code === "INVALID_MFA_CODE";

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

  const request = async (
    path: string,
    token: string | null,
    body?: object,
    headers?: Readonly<Record<string, string>>,
  ) => {
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await input.fetch(`${input.relayUrl}${path}`, {
        method: body === undefined ? "GET" : "POST",
        // A cookie beside the bearer token would put the request through the browser origin checks.
        credentials: "omit",
        headers: {
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(token === null ? {} : { authorization: `Bearer ${token}` }),
          ...headers,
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
    const response = await request("/api/auth/get-session", stored.token).catch(() => null);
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
    const response = await request("/api/auth/token", stored.token);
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

  /** Stores the session a sign-in or sign-up answered with. The caller tells the listeners. */
  const storeSession = (response: Awaited<ReturnType<typeof request>>): StoredSession => {
    const { body } = response;
    const token = response.headers.get("set-auth-token") ?? (isTokenBody(body) ? body.token : null);
    if (!response.ok || !token || !isAccountBody(body)) throw refused(response.status, body);
    const session = { token, user: { id: body.user.id, email: body.user.email } };
    input.storage().setSecureItem(SESSION_STORAGE_KEY, encodeStoredSession(session));
    return session;
  };
  const openSession = async (
    path: string,
    account: object,
    headers?: Readonly<Record<string, string>>,
  ) => storeSession(await request(path, null, account, headers));

  /** The session, or the challenge token when the account also wants a code. */
  const signInWithPassword = async (credentials: {
    readonly email: string;
    readonly password: string;
  }) => {
    const response = await request("/api/auth/sign-in/email", null, credentials);
    return readMfaChallenge(response.body) ?? storeSession(response);
  };

  const acceptInvitation = async (
    session: StoredSession,
    { id: invitationId }: CabriCodeInvitationPreview,
  ) => {
    try {
      const accepted = await request("/api/auth/organization/accept-invitation", session.token, {
        invitationId,
      });
      if (!accepted.ok) throw refused(accepted.status, accepted.body);
    } finally {
      // Not before: the relay tokens listeners ask for belong to the organization joined here.
      notify();
    }
  };

  return {
    port,
    /** Resolves with a challenge for `completeMfa` when the account also wants a code, or null. */
    signIn: async (credentials: { readonly email: string; readonly password: string }) => {
      const session = await signInWithPassword(credentials);
      if (typeof session === "string") return session;
      notify();
      return null;
    },
    /** Finishes a sign-in, and joins the organization it was for. */
    completeMfa: async (proof: {
      readonly challengeToken: string;
      readonly code: string;
      readonly invitation?: CabriCodeInvitationPreview | undefined;
    }) => {
      const { invitation, ...body } = proof;
      const session = await openSession(CABRICODE_MFA_COMPLETE_PATH, body);
      if (invitation === undefined) notify();
      else await acceptInvitation(session, invitation);
    },
    /** Redeems the one-time code the web app's sign-in page handed back. */
    signInWithCode: async (code: {
      readonly token: string;
      readonly state: string;
      readonly code_verifier: string;
    }) => {
      await openSession("/api/auth/electron/token", code);
      notify();
    },
    inviteMember: async (
      organizationId: string,
      invitation: typeof CabriCodeAdminInvitationCreateInput.Encoded,
    ) => {
      const { ok, status, body } = await request(
        `/v1/admin/orgs/${encodeURIComponent(organizationId)}/invitations`,
        await getJwt(),
        invitation,
      );
      if (ok && isCreatedInvitation(body)) return body;
      throw refused(status, body);
    },
    previewInvitation: async (id: string): Promise<CabriCodeInvitationPreview> => {
      const { ok, status, body } = await request(`/v1/invitations/${id}/preview`, null);
      if (ok && isInvitation(body)) return body;
      if (status !== 404) throw refused(status, body);
      throw new CloudAuthError({
        ...translatableMessage(msg("This invitation has expired or was already used.")),
        status,
      });
    },
    /**
     * Creates the invited account, or signs in to it when that email already has one, and joins.
     * Resolves with a challenge for `completeMfa` when that account also wants a code, or null.
     */
    joinOrganization: async (join: {
      readonly invitation: CabriCodeInvitationPreview;
      readonly name: string;
      readonly password: string;
    }) => {
      const { invitation, name, password } = join;
      const credentials = { email: invitation.email, password };
      const session = await openSession(
        "/api/auth/sign-up/email",
        { ...credentials, name },
        { [INVITATION_HEADER]: invitation.id },
      ).catch((error: unknown) => {
        if (!(isCloudAuthError(error) && error.code?.startsWith("USER_ALREADY_EXISTS"))) {
          throw error;
        }
        return signInWithPassword(credentials);
      });
      if (typeof session === "string") return session;
      await acceptInvitation(session, invitation);
      return null;
    },
    /** Signs this device out even when the server cannot be told. */
    signOut: async () => {
      const stored = readStored();
      if (stored === null) return;
      await request("/api/auth/sign-out", stored.token, {}).catch(() => undefined);
      forget(stored);
    },
  };
}
