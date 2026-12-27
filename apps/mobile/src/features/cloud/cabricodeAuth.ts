import { expoClient } from "@better-auth/expo/client";
import { MarkedText, translatableMessage } from "@t3tools/client-runtime/errors";
import { type CabriCodeSessionPort, INVITATION_HEADER } from "@t3tools/client-runtime/relay";
import { CabriCodeInvitationPreview } from "@t3tools/contracts/cabricodeCloud";
import { createAuthClient } from "better-auth/client";
import { jwtClient, organizationClient } from "better-auth/client/plugins";
import * as Schema from "effect/Schema";
import * as SecureStore from "expo-secure-store";
import { msg } from "gt-react-native";
import { useSyncExternalStore } from "react";

import {
  type AuthFailure,
  isSessionData,
  readSession,
  sessionCookiePrefixes,
} from "./cabricodeSession";
import { resolveCloudPublicConfig } from "./publicConfig";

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

function cloudAuthError({ status = 0, code, message }: AuthFailure) {
  const text =
    status === 0
      ? msg("Could not reach the server. Check your connection and try again.")
      : code === "INVALID_EMAIL_OR_PASSWORD"
        ? msg("That email and password do not match an account.")
        : status === 429
          ? msg("Too many attempts. Wait a moment and try again.")
          : message || msg("The server could not complete this. Try again.");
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

export const signIn = {
  email: (input: { readonly email: string; readonly password: string }) =>
    answered(configuredClient().signIn.email(input)),
};

export const signUp = {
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

const unsettledQuery = { data: null, error: null, isPending: false };
const readOrganizations = () => authClient?.useListOrganizations.get() ?? unsettledQuery;
const readActiveOrganization = () => authClient?.useActiveOrganization.get() ?? unsettledQuery;
const subscribeToOrganizations = (onChange: () => void) =>
  authClient?.useListOrganizations.listen(onChange) ?? unsubscribed;
const subscribeToActiveOrganization = (onChange: () => void) =>
  authClient?.useActiveOrganization.listen(onChange) ?? unsubscribed;

export function useOrganizations() {
  const list = useSyncExternalStore(subscribeToOrganizations, readOrganizations);
  const active = useSyncExternalStore(subscribeToActiveOrganization, readActiveOrganization);
  return { organizations: list.data, activeOrganizationId: active.data?.id ?? null };
}

export const setActiveOrganization = (organizationId: string) =>
  answered(configuredClient().organization.setActive({ organizationId }));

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

/** Creates the invited account, or signs in to it when that email already has one. */
export async function authenticateInvitee(input: {
  readonly invitation: CabriCodeInvitationPreview;
  readonly name: string;
  readonly password: string;
}) {
  const { invitation, name, password } = input;
  try {
    await signUp.email({ name, email: invitation.email, password, invitationId: invitation.id });
  } catch (error) {
    if (!(isCloudAuthError(error) && error.code?.startsWith("USER_ALREADY_EXISTS"))) {
      throw error;
    }
    await signIn.email({ email: invitation.email, password });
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
