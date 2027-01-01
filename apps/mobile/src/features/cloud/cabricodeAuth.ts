import { expoClient } from "@better-auth/expo/client";
import { MarkedText, translatableMessage } from "@t3tools/client-runtime/errors";
import { type CabriCodeSessionPort, INVITATION_HEADER } from "@t3tools/client-runtime/relay";
import {
  buildNativeSignInUrl,
  createNativeSignIn,
  parseNativeSignInCallbackUrl,
  readMfaChallenge,
  SIGN_IN_REFUSALS,
} from "@t3tools/client-runtime/state/cabricodeAccount";
import {
  CabriCodeAdminInvitationCreated,
  type CabriCodeAdminInvitationCreateInput,
} from "@t3tools/contracts/cabricodeAdmin";
import { CabriCodeInvitationPreview } from "@t3tools/contracts/cabricodeCloud";
import { CABRICODE_MFA_COMPLETE_PATH } from "@t3tools/contracts/cabricodeSignIn";
import { createAuthClient } from "better-auth/client";
import { jwtClient, organizationClient } from "better-auth/client/plugins";
import * as Schema from "effect/Schema";
import Constants from "expo-constants";
import { getRandomBytes } from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { openAuthSessionAsync } from "expo-web-browser";
import { msg } from "gt-react-native";
import { useSyncExternalStore } from "react";

import {
  type AuthFailure,
  isSessionData,
  readSession,
  sessionCookiePrefixes,
} from "./cabricodeSession";
import { configuredHostedAppUrl, resolveCloudPublicConfig } from "./publicConfig";

const REQUEST_TIMEOUT_MS = 15_000;

function makeAuthClient(relayUrl: string) {
  return createAuthClient({
    baseURL: `${relayUrl}/api/auth`,
    fetchOptions: { timeout: REQUEST_TIMEOUT_MS },
    plugins: [
      expoClient({
        scheme: "cabricode",
        storagePrefix: "cabricode",
        cookiePrefix: sessionCookiePrefixes(relayUrl),
        storage: SecureStore,
      }),
      organizationClient(),
      jwtClient(),
    ],
  });
}

// Build-time constant: null when this build has no cloud config.
const relayUrl = resolveCloudPublicConfig().relay.url;
const authClient = relayUrl === null ? null : makeAuthClient(relayUrl);

/** A refused or unanswered account request, in words for the person who made it. */
export class CloudAuthError extends Schema.TaggedError<CloudAuthError>()("CloudAuthError", {
  message: Schema.String,
  i18nMessage: MarkedText,
  /** 0 when the server did not answer. */
  status: Schema.Number,
  code: Schema.optional(Schema.String),
}) {}
const isCloudAuthError = Schema.is(CloudAuthError);

function cloudAuthError({ status = 0, code, message, detail }: AuthFailure) {
  const text =
    status === 0
      ? msg("Could not reach the server. Check your connection and try again.")
      : code === "INVALID_EMAIL_OR_PASSWORD"
        ? msg("That email and password do not match an account.")
        : ((code && SIGN_IN_REFUSALS[code]) ??
          (status === 429
            ? msg("Too many attempts. Wait a moment and try again.")
            : message || detail || msg("The server could not complete this. Try again.")));
  return new CloudAuthError({ ...translatableMessage(text), status, code });
}

async function answered<T>(
  request: Promise<{ readonly data: T; readonly error: AuthFailure | null }>,
) {
  // better-fetch rejects, rather than answering with an error, when there was no response.
  const { data, error } = await request.catch(() => ({ data: null, error: {} }));
  if (error !== null) throw cloudAuthError(error);
  return data;
}

function configuredClient() {
  if (authClient === null) throw cloudAuthError({});
  return authClient;
}

export async function getJwt(): Promise<string | null> {
  try {
    const data = await answered(configuredClient().token());
    if (!data?.token) throw new Error("The server returned no account token.");
    return data.token;
  } catch (error) {
    if (isCloudAuthError(error) && error.status === 401) return null;
    throw error;
  }
}

/** Null when this build has no cloud config. */
export const cabriCodeSessionPort: CabriCodeSessionPort | null =
  authClient === null
    ? null
    : {
        getSession: async () => readSession(authClient.useSession.get()),
        subscribe: (onChange) => authClient.useSession.listen(() => onChange()),
        getJwt,
      };

interface AuthState {
  readonly isLoaded: boolean;
  readonly user: { readonly id: string; readonly name: string; readonly email: string } | null;
}

let authState: AuthState = { isLoaded: authClient === null, user: null };

function readAuthState() {
  if (authClient === null) return authState;
  const { data, isPending } = authClient.useSession.get();
  const user = isSessionData(data) ? data.user : null;
  // Signed out, every refetch is pending again; the account was still loaded before it.
  const isLoaded = authState.isLoaded || user !== null || !isPending;
  if (isLoaded !== authState.isLoaded || user !== authState.user) authState = { isLoaded, user };
  return authState;
}

const unsubscribed = () => undefined;
const subscribeToSession = (onChange: () => void) =>
  authClient === null ? unsubscribed : authClient.useSession.listen(onChange);

export function useAuth() {
  const { isLoaded, user } = useSyncExternalStore(subscribeToSession, readAuthState);
  return {
    isLoaded,
    isSignedIn: isLoaded ? user !== null : undefined,
    userId: user?.id ?? null,
  };
}

export function useUser() {
  return { user: useSyncExternalStore(subscribeToSession, readAuthState).user };
}

/** Resolves with a challenge for `completeMfa` when the account also wants a code, or null. */
async function signInWithPassword(input: { readonly email: string; readonly password: string }) {
  return readMfaChallenge(await answered(configuredClient().signIn.email(input)));
}
const signIn = { email: signInWithPassword };

/** The answer sets the session cookie, which the Expo client stores. */
export const completeMfa = (challengeToken: string, code: string) =>
  answered(
    configuredClient().$fetch<unknown>(`${relayUrl}${CABRICODE_MFA_COMPLETE_PATH}`, {
      method: "POST",
      body: { challengeToken, code },
    }),
  );

/** Whether another code may be tried. Any other refusal needs the password once more. */
export const isWrongMfaCode = (error: unknown) =>
  isCloudAuthError(error) && error.code === "INVALID_MFA_CODE";

const signUp = {
  email: (input: {
    readonly name: string;
    readonly email: string;
    readonly password: string;
    readonly invitationId: string;
  }) => {
    const { invitationId, ...account } = input;
    return answered(
      configuredClient().signUp.email(account, {
        headers: { [INVITATION_HEADER]: invitationId },
      }),
    );
  },
};

/** Signs this device out even when the server cannot be told: the client drops its session first. */
export const signOut = () =>
  answered(configuredClient().signOut()).then(
    () => undefined,
    () => undefined,
  );

/** Signs in on the web app in the system browser. Resolves without a session when it is closed. */
export async function signInInBrowser(providerId?: string): Promise<void> {
  const appUrl = configuredHostedAppUrl();
  const scheme = [Constants.expoConfig?.scheme].flat()[0];
  if (appUrl === null || scheme === undefined) throw cloudAuthError({});
  const { state, codeVerifier, codeChallenge } = createNativeSignIn(getRandomBytes);
  const result = await openAuthSessionAsync(
    buildNativeSignInUrl({
      appUrl,
      scheme,
      signIn: { state, codeChallenge },
      ...(providerId === undefined ? {} : { providerId }),
    }),
    `${scheme}://auth/callback`,
  );
  if (result.type !== "success") return;
  const token = parseNativeSignInCallbackUrl(result.url, { scheme, state });
  if (token === null) throw cloudAuthError({ status: 400 });
  // The answer sets the session cookie, which the Expo client stores.
  await answered(
    configuredClient().$fetch<unknown>("/electron/token", {
      method: "POST",
      body: { token, state, code_verifier: codeVerifier },
    }),
  );
}

const decodeCreatedInvitation = Schema.decodeUnknownPromise(CabriCodeAdminInvitationCreated);

export async function inviteMember(
  organizationId: string,
  input: typeof CabriCodeAdminInvitationCreateInput.Encoded,
) {
  const jwt = await getJwt();
  if (jwt === null) throw cloudAuthError({ status: 401 });
  return decodeCreatedInvitation(
    await answered(
      configuredClient().$fetch<unknown>(
        `${relayUrl}/v1/admin/orgs/${encodeURIComponent(organizationId)}/invitations`,
        { method: "POST", headers: { authorization: `Bearer ${jwt}` }, body: input },
      ),
    ),
  );
}

const decodeInvitationPreview = Schema.decodeUnknownPromise(CabriCodeInvitationPreview);

export async function previewInvitation(id: string) {
  const preview = await answered(
    configuredClient().$fetch<unknown>(`${relayUrl}/v1/invitations/${id}/preview`),
  ).catch((error: unknown) => {
    throw isCloudAuthError(error) && error.status === 404
      ? new CloudAuthError({
          ...translatableMessage(msg("This invitation has expired or was already used.")),
          status: 404,
        })
      : error;
  });
  return decodeInvitationPreview(preview);
}

/**
 * Creates the invited account, or signs in to it when that email already has one. Resolves with a
 * challenge for `completeMfa` when that account also wants a code, or null.
 */
export async function authenticateInvitee(input: {
  readonly invitation: CabriCodeInvitationPreview;
  readonly name: string;
  readonly password: string;
}) {
  const { invitation, name, password } = input;
  try {
    await signUp.email({ name, email: invitation.email, password, invitationId: invitation.id });
    return null;
  } catch (error) {
    if (!(isCloudAuthError(error) && error.code?.startsWith("USER_ALREADY_EXISTS"))) {
      throw error;
    }
    return signIn.email({ email: invitation.email, password });
  }
}

export async function acceptInvitation(invitation: CabriCodeInvitationPreview) {
  const { organization } = configuredClient();
  try {
    await answered(organization.acceptInvitation({ invitationId: invitation.id }));
  } catch (error) {
    // Signing up with an invitation can already have accepted it.
    const joined = await answered(organization.list()).catch(() => null);
    if (!joined?.some(({ name }) => name === invitation.organizationName)) throw error;
  }
}
