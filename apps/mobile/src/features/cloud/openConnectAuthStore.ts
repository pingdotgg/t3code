import type { CloudAccountSource } from "@t3tools/client-runtime/relay";
import {
  OpenConnectAuthDiscovery,
  OpenConnectOAuthProvider,
  OpenConnectSessionTokenResponse,
  OpenConnectUserProfile,
} from "@t3tools/contracts/openconnect";
import { RelayMobileClientId } from "@t3tools/contracts/relay";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Schema from "effect/Schema";
import * as ExpoCrypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import * as WebBrowser from "expo-web-browser";

import { whenProtectedDataAvailable } from "../../lib/protectedData";
import { resolveCloudPublicConfig, resolveCloudRedirectUri } from "./publicConfig";

const OPENCONNECT_SESSION_STORAGE_KEY = "t3code.cloud.openconnect-session";
const OPENCONNECT_SCOPES =
  "openid profile email offline_access environment:connect environment:status mobile:registration";
const TOKEN_REFRESH_LEEWAY_MS = 60_000;

export interface OpenConnectAccount {
  readonly accountId: string;
  readonly email: string | null;
  readonly displayName: string | null;
  readonly avatarUrl: string | null;
  readonly linkedProviders: ReadonlyArray<OpenConnectOAuthProvider>;
  readonly passkeyCount: number;
}

export interface OpenConnectAuthState {
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean;
  readonly userId: string | null;
  readonly account: OpenConnectAccount | null;
  readonly discovery: OpenConnectAuthDiscovery | null;
  readonly discoveryError: string | null;
}

export type OpenConnectSignInResult =
  | { readonly status: "signed_in"; readonly account: OpenConnectAccount }
  | { readonly status: "cancelled" };

export interface OpenConnectAuthStorage {
  readonly getItem: () => Promise<string | null>;
  readonly setItem: (value: string) => Promise<void>;
  readonly removeItem: () => Promise<void>;
}

export interface OpenConnectPkceCrypto {
  readonly randomBytes: (length: number) => Uint8Array;
  readonly sha256: (data: Uint8Array) => Promise<Uint8Array>;
}

export interface OpenConnectAuthClientOptions {
  readonly relayUrl: string;
  readonly clientId?: string;
  readonly redirectUri?: () => string;
  readonly storage?: OpenConnectAuthStorage;
  readonly fetchImpl?: typeof fetch;
  readonly openAuthSession?: (
    url: string,
    redirectUri: string,
  ) => Promise<WebBrowser.WebBrowserAuthSessionResult>;
  readonly crypto?: OpenConnectPkceCrypto;
  readonly now?: () => number;
}

export interface OpenConnectAuthClient extends CloudAccountSource {
  readonly initialize: () => Promise<OpenConnectAuthState>;
  readonly getState: () => OpenConnectAuthState;
  readonly subscribe: (listener: (state: OpenConnectAuthState) => void) => () => void;
  readonly fetchDiscovery: () => Promise<OpenConnectAuthDiscovery>;
  readonly signIn: (options?: { readonly provider?: string }) => Promise<OpenConnectSignInResult>;
  readonly getToken: () => Promise<string | null>;
  readonly refreshProfile: () => Promise<OpenConnectAccount | null>;
  readonly signOut: () => Promise<void>;
  readonly deleteAccount: () => Promise<void>;
}

const PersistedAccountSchema = Schema.Struct({
  accountId: Schema.String,
  email: Schema.NullOr(Schema.String),
  displayName: Schema.NullOr(Schema.String),
  avatarUrl: Schema.NullOr(Schema.String),
  linkedProviders: Schema.optional(Schema.Array(OpenConnectOAuthProvider)),
  passkeyCount: Schema.optional(Schema.Number),
});

const PersistedSessionSchema = Schema.fromJsonString(
  Schema.Struct({
    relayUrl: Schema.String,
    accessToken: Schema.String,
    refreshToken: Schema.NullOr(Schema.String),
    expiresAtMs: Schema.Number,
    account: PersistedAccountSchema,
  }),
);

interface PersistedSession {
  readonly relayUrl: string;
  readonly accessToken: string;
  readonly refreshToken: string | null;
  readonly expiresAtMs: number;
  readonly account: OpenConnectAccount;
}

const decodePersistedSession = Schema.decodeUnknownSync(PersistedSessionSchema);
const encodePersistedSession = Schema.encodeSync(PersistedSessionSchema);
const decodeDiscovery = Schema.decodeUnknownSync(OpenConnectAuthDiscovery);
const decodeTokenResponse = Schema.decodeUnknownSync(OpenConnectSessionTokenResponse);
const decodeUserInfoResponse = Schema.decodeUnknownSync(
  Schema.Struct({ user: OpenConnectUserProfile }),
);
const isOAuthProvider = Schema.is(OpenConnectOAuthProvider);

function normalizeRelayBaseUrl(relayUrl: string): string {
  return relayUrl.replace(/\/+$/u, "");
}

function mapUserProfileToAccount(profile: OpenConnectUserProfile): OpenConnectAccount {
  return {
    accountId: profile.id,
    email: profile.email,
    displayName: profile.displayName,
    avatarUrl: profile.avatarUrl,
    linkedProviders: [...profile.linkedProviders],
    passkeyCount: profile.passkeyCount,
  };
}

function createDefaultStorage(): OpenConnectAuthStorage {
  return {
    getItem: async () => {
      await whenProtectedDataAvailable();
      return SecureStore.getItemAsync(OPENCONNECT_SESSION_STORAGE_KEY);
    },
    setItem: async (value: string) => {
      await whenProtectedDataAvailable();
      await SecureStore.setItemAsync(OPENCONNECT_SESSION_STORAGE_KEY, value);
    },
    removeItem: async () => {
      await whenProtectedDataAvailable();
      await SecureStore.deleteItemAsync(OPENCONNECT_SESSION_STORAGE_KEY);
    },
  };
}

const defaultPkceCrypto: OpenConnectPkceCrypto = {
  randomBytes: (length) => ExpoCrypto.getRandomBytes(length),
  sha256: async (data) => {
    const buffer = new Uint8Array(data.length);
    buffer.set(data);
    return new Uint8Array(await ExpoCrypto.digest(ExpoCrypto.CryptoDigestAlgorithm.SHA256, buffer));
  },
};

export async function createPkceChallenge(
  crypto: OpenConnectPkceCrypto = defaultPkceCrypto,
): Promise<{ readonly codeVerifier: string; readonly codeChallenge: string }> {
  const codeVerifier = Base64Url.encode(crypto.randomBytes(32));
  const digest = await crypto.sha256(new TextEncoder().encode(codeVerifier));
  const codeChallenge = Base64Url.encode(digest);
  return { codeVerifier, codeChallenge };
}

async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  const text = await response.text().catch(() => "");
  if (!text) return fallback;
  try {
    const parsed = JSON.parse(text) as {
      readonly error_description?: unknown;
      readonly message?: unknown;
      readonly error?: unknown;
    };
    if (typeof parsed.error_description === "string" && parsed.error_description.trim()) {
      return parsed.error_description;
    }
    if (typeof parsed.message === "string" && parsed.message.trim()) {
      return parsed.message;
    }
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      return parsed.error;
    }
  } catch {
    return text;
  }
  return fallback;
}

function toCloudAccountResources(state: OpenConnectAuthState): {
  readonly client: { readonly id: string } | null;
  readonly user: { readonly id: string } | null | undefined;
} {
  if (!state.isLoaded) {
    return { client: null, user: undefined };
  }
  return {
    client: { id: "openconnect" },
    user: state.account ? { id: state.account.accountId } : null,
  };
}

export function createOpenConnectAuthClient(
  options: OpenConnectAuthClientOptions,
): OpenConnectAuthClient {
  const relayUrl = normalizeRelayBaseUrl(options.relayUrl);
  const clientId = options.clientId ?? RelayMobileClientId;
  const redirectUriFn = options.redirectUri ?? (() => resolveCloudRedirectUri());
  const storage = options.storage ?? createDefaultStorage();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const openAuthSession =
    options.openAuthSession ??
    ((url, redirectUri) => WebBrowser.openAuthSessionAsync(url, redirectUri));
  const crypto = options.crypto ?? defaultPkceCrypto;
  const now = options.now ?? (() => Date.now());

  let session: PersistedSession | null = null;
  let state: OpenConnectAuthState = {
    isLoaded: false,
    isSignedIn: false,
    userId: null,
    account: null,
    discovery: null,
    discoveryError: null,
  };
  let initPromise: Promise<OpenConnectAuthState> | null = null;
  let refreshPromise: Promise<string | null> | null = null;
  let sessionGeneration = 0;

  const stateListeners = new Set<(next: OpenConnectAuthState) => void>();
  const accountListeners = new Set<
    (resources: {
      readonly client?: { readonly id?: string | null | undefined } | null | undefined;
      readonly user?: { readonly id: string } | null | undefined;
    }) => void
  >();

  const publishState = (next: OpenConnectAuthState, emitAccountEvent: boolean) => {
    state = next;
    for (const listener of stateListeners) {
      listener(state);
    }
    if (emitAccountEvent) {
      const resources = toCloudAccountResources(state);
      for (const listener of accountListeners) {
        listener(resources);
      }
    }
  };

  const applySession = (nextSession: PersistedSession | null, emitAccountEvent = true) => {
    session = nextSession;
    publishState(
      {
        ...state,
        isLoaded: true,
        isSignedIn: nextSession !== null,
        userId: nextSession?.account.accountId ?? null,
        account: nextSession?.account ?? null,
      },
      emitAccountEvent,
    );
  };

  const persistSession = async (nextSession: PersistedSession | null) => {
    if (nextSession === null) {
      await storage.removeItem().catch(() => undefined);
      return;
    }
    const encoded = encodePersistedSession({
      relayUrl: nextSession.relayUrl,
      accessToken: nextSession.accessToken,
      refreshToken: nextSession.refreshToken,
      expiresAtMs: nextSession.expiresAtMs,
      account: {
        accountId: nextSession.account.accountId,
        email: nextSession.account.email,
        displayName: nextSession.account.displayName,
        avatarUrl: nextSession.account.avatarUrl,
        linkedProviders: [...nextSession.account.linkedProviders],
        passkeyCount: nextSession.account.passkeyCount,
      },
    });
    await storage.setItem(encoded);
  };

  const initialize = (): Promise<OpenConnectAuthState> => {
    if (initPromise) return initPromise;
    initPromise = (async () => {
      try {
        const raw = await storage.getItem();
        if (!raw) {
          applySession(null);
          return state;
        }
        let decoded: typeof PersistedSessionSchema.Type;
        try {
          decoded = decodePersistedSession(raw);
        } catch {
          await storage.removeItem().catch(() => undefined);
          applySession(null);
          return state;
        }
        if (normalizeRelayBaseUrl(decoded.relayUrl) !== relayUrl) {
          await storage.removeItem().catch(() => undefined);
          applySession(null);
          return state;
        }
        applySession({
          relayUrl: normalizeRelayBaseUrl(decoded.relayUrl),
          accessToken: decoded.accessToken,
          refreshToken: decoded.refreshToken,
          expiresAtMs: decoded.expiresAtMs,
          account: {
            accountId: decoded.account.accountId,
            email: decoded.account.email,
            displayName: decoded.account.displayName,
            avatarUrl: decoded.account.avatarUrl,
            linkedProviders: [...(decoded.account.linkedProviders ?? [])],
            passkeyCount: decoded.account.passkeyCount ?? 0,
          },
        });
      } catch {
        applySession(null);
      }
      return state;
    })();
    return initPromise;
  };

  const fetchDiscovery = async (): Promise<OpenConnectAuthDiscovery> => {
    try {
      const response = await fetchImpl(`${relayUrl}/.well-known/oauth-authorization-server`, {
        headers: { accept: "application/json" },
      });
      if (!response.ok) {
        throw new Error(await readErrorMessage(response, "Could not load sign-in options."));
      }
      const discovery = decodeDiscovery(await response.json());
      publishState(
        {
          ...state,
          discovery,
          discoveryError: null,
        },
        false,
      );
      return discovery;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not load sign-in options.";
      publishState(
        {
          ...state,
          discoveryError: message,
        },
        false,
      );
      throw error instanceof Error ? error : new Error(message);
    }
  };

  const fetchUserProfile = async (
    accessToken: string,
    userinfoEndpoint = state.discovery?.userinfo_endpoint ?? `${relayUrl}/v1/auth/me`,
  ): Promise<OpenConnectAccount> => {
    const response = await fetchImpl(userinfoEndpoint, {
      headers: {
        accept: "application/json",
        authorization: `Bearer ${accessToken}`,
      },
    });
    if (!response.ok) {
      throw new Error(await readErrorMessage(response, "Could not load account profile."));
    }
    const decoded = decodeUserInfoResponse(await response.json());
    return mapUserProfileToAccount(decoded.user);
  };

  const rotateRefreshToken = async (
    activeSession: PersistedSession,
    generation: number,
  ): Promise<string | null> => {
    if (!activeSession.refreshToken) {
      if (generation !== sessionGeneration) {
        return null;
      }
      if (activeSession.expiresAtMs > now()) {
        return activeSession.accessToken;
      }
      await persistSession(null);
      if (generation !== sessionGeneration) {
        return null;
      }
      applySession(null);
      return null;
    }

    const tokenEndpoint = state.discovery?.token_endpoint ?? `${relayUrl}/oauth/token`;
    const response = await fetchImpl(tokenEndpoint, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: activeSession.refreshToken,
        user_id: activeSession.account.accountId,
        client_id: clientId,
      }).toString(),
    });

    if (generation !== sessionGeneration) {
      return null;
    }

    if (response.status === 400 || response.status === 401) {
      await persistSession(null);
      if (generation !== sessionGeneration) {
        return null;
      }
      applySession(null);
      return null;
    }

    if (!response.ok) {
      if (activeSession.expiresAtMs > now()) {
        return activeSession.accessToken;
      }
      throw new Error(await readErrorMessage(response, "Could not refresh session."));
    }

    const tokenData = decodeTokenResponse(await response.json());
    if (generation !== sessionGeneration) {
      return null;
    }
    const nextAccount = tokenData.user
      ? mapUserProfileToAccount(tokenData.user)
      : activeSession.account;
    const nextSession: PersistedSession = {
      relayUrl,
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token ?? activeSession.refreshToken,
      expiresAtMs: now() + tokenData.expires_in * 1_000,
      account: nextAccount,
    };
    await persistSession(nextSession);
    if (generation !== sessionGeneration) {
      return null;
    }
    const accountChanged =
      nextAccount.accountId !== activeSession.account.accountId ||
      nextAccount.email !== activeSession.account.email ||
      nextAccount.displayName !== activeSession.account.displayName;
    applySession(nextSession, accountChanged);
    return nextSession.accessToken;
  };

  const getToken = async (): Promise<string | null> => {
    await initialize();
    if (!session) return null;
    if (session.expiresAtMs - now() > TOKEN_REFRESH_LEEWAY_MS) {
      return session.accessToken;
    }
    if (refreshPromise) {
      return refreshPromise;
    }
    const activeSession = session;
    const generation = sessionGeneration;
    const currentRefresh = rotateRefreshToken(activeSession, generation).finally(() => {
      if (refreshPromise === currentRefresh) {
        refreshPromise = null;
      }
    });
    refreshPromise = currentRefresh;
    return currentRefresh;
  };

  const signIn = async (signInOptions?: {
    readonly provider?: string;
  }): Promise<OpenConnectSignInResult> => {
    await initialize();
    sessionGeneration += 1;
    const redirectUri = redirectUriFn();
    const { codeVerifier, codeChallenge } = await createPkceChallenge(crypto);
    const oauthState = Base64Url.encode(crypto.randomBytes(24));

    const authorizationEndpoint =
      state.discovery?.authorization_endpoint ?? `${relayUrl}/oauth/authorize`;
    const authorizeUrl = new URL(authorizationEndpoint);
    authorizeUrl.searchParams.set("client_id", clientId);
    authorizeUrl.searchParams.set("redirect_uri", redirectUri);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("code_challenge", codeChallenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
    authorizeUrl.searchParams.set("state", oauthState);
    authorizeUrl.searchParams.set("scope", OPENCONNECT_SCOPES);

    let launchUrl = authorizeUrl.toString();
    const provider = signInOptions?.provider?.trim();
    if (provider && provider !== "passkey" && isOAuthProvider(provider)) {
      const startUrl = new URL(`${relayUrl}/v1/auth/oidc/${encodeURIComponent(provider)}/start`);
      startUrl.searchParams.set("return_to", launchUrl);
      launchUrl = startUrl.toString();
    }

    const browserResult = await openAuthSession(launchUrl, redirectUri);
    if (browserResult.type !== "success" || !browserResult.url) {
      return { status: "cancelled" };
    }

    const callbackUrl = new URL(browserResult.url);
    const errorCode = callbackUrl.searchParams.get("error");
    if (errorCode) {
      const description = callbackUrl.searchParams.get("error_description");
      throw new Error(description || errorCode);
    }
    const returnedState = callbackUrl.searchParams.get("state");
    if (returnedState !== oauthState) {
      throw new Error("OAuth state mismatch.");
    }
    const code = callbackUrl.searchParams.get("code");
    if (!code) {
      throw new Error("Authorization code missing from callback.");
    }

    const tokenEndpoint = state.discovery?.token_endpoint ?? `${relayUrl}/oauth/token`;
    const tokenResponse = await fetchImpl(tokenEndpoint, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: codeVerifier,
        redirect_uri: redirectUri,
        client_id: clientId,
      }).toString(),
    });
    if (!tokenResponse.ok) {
      throw new Error(await readErrorMessage(tokenResponse, "Could not complete sign in."));
    }

    const tokenData = decodeTokenResponse(await tokenResponse.json());
    const account = tokenData.user
      ? mapUserProfileToAccount(tokenData.user)
      : await fetchUserProfile(tokenData.access_token);

    const nextSession: PersistedSession = {
      relayUrl,
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token ?? null,
      expiresAtMs: now() + tokenData.expires_in * 1_000,
      account,
    };
    sessionGeneration += 1;
    refreshPromise = null;
    await persistSession(nextSession);
    applySession(nextSession, true);
    return { status: "signed_in", account };
  };

  const refreshProfile = async (): Promise<OpenConnectAccount | null> => {
    const token = await getToken();
    if (!token || !session) return null;
    const generation = sessionGeneration;
    const account = await fetchUserProfile(token);
    if (generation !== sessionGeneration || !session) return null;
    const nextSession: PersistedSession = {
      ...session,
      account,
    };
    await persistSession(nextSession);
    if (generation !== sessionGeneration) return null;
    applySession(nextSession, false);
    return account;
  };

  const signOut = async (): Promise<void> => {
    sessionGeneration += 1;
    refreshPromise = null;
    await initialize();
    const current = session;
    sessionGeneration += 1;
    refreshPromise = null;
    await persistSession(null);
    applySession(null, true);

    if (current) {
      await fetchImpl(`${relayUrl}/v1/auth/logout`, {
        method: "POST",
        redirect: "error",
        headers: {
          authorization: `Bearer ${current.accessToken}`,
          ...(current.refreshToken ? { "content-type": "application/json" } : {}),
        },
        ...(current.refreshToken
          ? { body: JSON.stringify({ refresh_token: current.refreshToken }) }
          : {}),
      }).catch(() => undefined);
    }
  };

  const deleteAccount = async (): Promise<void> => {
    const token = await getToken();
    if (!token) {
      throw new Error("Sign in before deleting your account.");
    }
    const response = await fetchImpl(`${relayUrl}/v1/auth/account`, {
      method: "DELETE",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${token}`,
      },
    });
    if (!response.ok) {
      throw new Error(await readErrorMessage(response, "Could not delete account."));
    }
    sessionGeneration += 1;
    refreshPromise = null;
    await persistSession(null);
    applySession(null, true);
  };

  return {
    initialize,
    getState: () => state,
    subscribe: (listener) => {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
    addListener: (listener) => {
      accountListeners.add(listener);
      if (state.isLoaded) {
        listener(toCloudAccountResources(state));
      }
      return () => {
        accountListeners.delete(listener);
      };
    },
    fetchDiscovery,
    signIn,
    getToken,
    refreshProfile,
    signOut,
    deleteAccount,
  };
}

let singletonClient: OpenConnectAuthClient | null = null;
let singletonRelayUrl: string | null = null;

export function getOpenConnectAuthClient(): OpenConnectAuthClient | null {
  const relayUrl = resolveCloudPublicConfig().relay.url;
  if (!relayUrl) {
    return null;
  }
  const normalized = normalizeRelayBaseUrl(relayUrl);
  if (singletonClient && singletonRelayUrl === normalized) {
    return singletonClient;
  }
  singletonClient = createOpenConnectAuthClient({ relayUrl: normalized });
  singletonRelayUrl = normalized;
  return singletonClient;
}
