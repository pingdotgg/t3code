import type { DesktopOpenConnectAuthState } from "@t3tools/contracts";
import type {
  OpenConnectAuthDiscovery,
  OpenConnectOAuthProvider,
  OpenConnectPasskeySummary,
  OpenConnectSessionTokenResponse,
  OpenConnectUserProfile,
} from "@t3tools/contracts/openconnect";
import { isSameOrigin } from "@t3tools/shared/originValidation";
import { mSource, msg, useMessages } from "gt-react";
import {
  createContext,
  type ReactNode,
  use,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

import type { MessageResolver } from "../i18n/messages";
import { resolveCloudPublicConfig } from "./publicConfig";
import {
  createRegistrationCredential,
  getAssertionCredential,
  getWebAuthnCapabilities,
  isOriginCompatibleWithRpId,
  isWebAuthnFallbackError,
  parseCreationOptions,
  parseRequestOptions,
  serializeAssertionCredential,
  serializeRegistrationCredential,
  signalAllAcceptedWebAuthnCredentials,
  signalUnknownWebAuthnCredential,
  type WebAuthnCapabilities,
} from "./webauthn";

export type OpenConnectAccountPageUrl = "account" | "mobile-clients" | "openconnect";

export interface OpenConnectAuthResult {
  readonly ok: boolean;
  readonly cancelled?: boolean;
  readonly errorCode?: string;
  readonly message?: string;
}

export interface OpenConnectSignUpResult extends OpenConnectAuthResult {
  readonly recoveryCodes?: ReadonlyArray<string>;
}

export interface OpenConnectAuthContextValue {
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean | undefined;
  readonly userId: string | null;
  readonly account: OpenConnectUserProfile | null;
  readonly discovery: OpenConnectAuthDiscovery | null;
  readonly capabilities: WebAuthnCapabilities | null;
  readonly status: "loading" | "ready" | "error";
  readonly errorMessage: string | null;
  readonly isElectronBridge: boolean;
  readonly signInOpen: boolean;
  readonly signInInitialMode: "signin" | "signup";
  readonly setSignInOpen: (open: boolean) => void;
  readonly accountOpen: boolean;
  readonly accountPage: OpenConnectAccountPageUrl;
  readonly setAccountOpen: (open: boolean) => void;
  readonly setAccountPage: (page: OpenConnectAccountPageUrl) => void;
  readonly getToken: () => Promise<string | null>;
  readonly signOut: (options?: { readonly redirectUrl?: string }) => Promise<void>;
  readonly openSignIn: (options?: { readonly mode?: "signin" | "signup" }) => void;
  readonly openAccount: (page?: OpenConnectAccountPageUrl) => void;
  readonly retryLoad: () => void;
  readonly refreshSession: () => Promise<void>;
  readonly signInWithPasskey: (options?: {
    readonly mediation?: CredentialMediationRequirement;
    readonly uiMode?: "immediate";
    readonly signal?: AbortSignal;
  }) => Promise<OpenConnectAuthResult>;
  readonly signUpWithPasskey: (input: {
    readonly email?: string;
    readonly displayName?: string;
    readonly bootstrapToken?: string;
    readonly inviteCode?: string;
    readonly label?: string;
  }) => Promise<OpenConnectSignUpResult>;
  readonly signInWithRecoveryCode: (input: {
    readonly email: string;
    readonly recoveryCode: string;
  }) => Promise<OpenConnectAuthResult>;
  readonly startSocialSignIn: (provider: OpenConnectOAuthProvider, redirectUri?: string) => void;
  readonly registerPasskey: (input?: { readonly label?: string }) => Promise<OpenConnectAuthResult>;
  readonly listPasskeys: () => Promise<ReadonlyArray<OpenConnectPasskeySummary>>;
  readonly deletePasskey: (credentialId: string) => Promise<void>;
  readonly deleteAccount: () => Promise<void>;
}

interface SessionEndpointResponse {
  readonly signedIn: boolean;
  readonly user: OpenConnectUserProfile | null;
  readonly access_token?: string;
  readonly token_type?: string;
  readonly expires_in?: number;
}

interface ErrorResponseBody {
  readonly error?: string;
  readonly message?: string;
  readonly rpId?: string;
  readonly credentialId?: string;
}

const TOKEN_REFRESH_LEEWAY_MS = 30_000;
const WEB_CLIENT_ID = "mncode-web";

const NOOP_AUTH_CONTEXT: OpenConnectAuthContextValue = {
  isLoaded: true,
  isSignedIn: false,
  userId: null,
  account: null,
  discovery: null,
  capabilities: null,
  status: "ready",
  errorMessage: null,
  isElectronBridge: false,
  signInOpen: false,
  signInInitialMode: "signin",
  setSignInOpen: () => {},
  accountOpen: false,
  accountPage: "account",
  setAccountOpen: () => {},
  setAccountPage: () => {},
  getToken: async () => null,
  signOut: async () => {},
  openSignIn: () => {},
  openAccount: () => {},
  retryLoad: () => {},
  refreshSession: async () => {},
  signInWithPasskey: async () => ({
    ok: false,
    message: mSource(msg("OpenConnect is not configured.")),
  }),
  signUpWithPasskey: async () => ({
    ok: false,
    message: mSource(msg("OpenConnect is not configured.")),
  }),
  signInWithRecoveryCode: async () => ({
    ok: false,
    message: mSource(msg("OpenConnect is not configured.")),
  }),
  startSocialSignIn: () => {},
  registerPasskey: async () => ({
    ok: false,
    message: mSource(msg("OpenConnect is not configured.")),
  }),
  listPasskeys: async () => [],
  deletePasskey: async () => {},
  deleteAccount: async () => {},
};

const OpenConnectAuthContext = createContext<OpenConnectAuthContextValue>(NOOP_AUTH_CONTEXT);

async function readJsonSafe<T>(response: Response): Promise<T | null> {
  try {
    return (await response.json()) as T;
  } catch {
    return null;
  }
}

async function postPasskeyVerification(input: {
  readonly url: string;
  readonly headers?: Record<string, string>;
  readonly body: Record<string, unknown>;
  readonly rpId: string;
  readonly credentialId: string;
}): Promise<Response> {
  const res = await fetch(input.url, {
    method: "POST",
    credentials: "include",
    headers: { ...input.headers, "content-type": "application/json" },
    body: JSON.stringify(input.body),
  });
  if ((res.status === 400 || res.status === 403) && input.credentialId) {
    void signalUnknownWebAuthnCredential({
      rpId: input.rpId,
      credentialId: input.credentialId,
    });
  }
  return res;
}

function errorMessageForCode(
  code: string | undefined,
  fallback: string,
  resolveMessage: MessageResolver,
): string {
  switch (code) {
    case "bootstrap_token_invalid":
      return resolveMessage(msg("Invalid bootstrap token."));
    case "owner_already_bootstrapped":
      return resolveMessage(msg("An owner account is already initialized. Sign in instead."));
    case "invite_code_required":
      return resolveMessage(msg("An invite code is required to create an account."));
    case "invite_code_invalid":
      return resolveMessage(msg("Invalid or expired invite code."));
    case "unknown_credential":
    case "credential_not_found":
      return resolveMessage(
        msg(
          "This passkey is not registered for this relay. Try another passkey or sign-in method.",
        ),
      );
    case "invalid_assertion":
      return resolveMessage(msg("Passkey verification failed. Try again."));
    case "invalid_recovery_code":
      return resolveMessage(msg("Invalid email or recovery code."));
    case "challenge_expired":
      return resolveMessage(msg("Verification timed out. Please try again."));
    case "webauthn_verification_failed":
      return resolveMessage(
        msg("Could not verify the new passkey (supported algorithms: ES256, EdDSA, RS256)."),
      );
    case "credential_already_registered":
      return resolveMessage(msg("This passkey is already registered on this relay."));
    default:
      return fallback;
  }
}

function webAuthnErrorMessage(
  error: unknown,
  kind: "signin" | "signup",
  fallback: string,
  resolveMessage: MessageResolver,
): {
  readonly cancelled?: boolean;
  readonly errorCode?: string;
  readonly message?: string;
} {
  if (!(error instanceof Error)) {
    return { message: fallback };
  }
  switch (error.name) {
    case "AbortError":
      return { cancelled: true, errorCode: "AbortError" };
    case "SecurityError":
      return {
        errorCode: "SecurityError",
        message: resolveMessage(
          msg(
            "Passkeys cannot be used from this address because it does not match the relay domain. Open the relay sign-in page instead.",
          ),
        ),
      };
    case "NotSupportedError":
      return {
        errorCode: "NotSupportedError",
        message: resolveMessage(msg("Passkeys are not supported in this browser.")),
      };
    case "InvalidStateError":
      return {
        errorCode: "InvalidStateError",
        message: resolveMessage(msg("A passkey is already registered on this authenticator.")),
      };
    case "NotAllowedError":
      return {
        errorCode: "NotAllowedError",
        message:
          kind === "signin"
            ? resolveMessage(
                msg(
                  "No passkey was used. Make sure a passkey is registered for this relay, or create an account.",
                ),
              )
            : resolveMessage(msg("Passkey creation was cancelled or timed out. Please try again.")),
      };
    default:
      return { message: error.message };
  }
}

function desktopStateToUserProfile(
  state: DesktopOpenConnectAuthState,
): OpenConnectUserProfile | null {
  if (!state.signedIn || !state.accountId) return null;
  return {
    id: state.accountId,
    email: state.email,
    displayName: state.displayName,
    avatarUrl: null,
    createdAt: "",
    passkeyCount: 0,
    linkedProviders: [],
  };
}

export function OpenConnectAuthProvider({ children }: { readonly children: ReactNode }) {
  const m = useMessages();
  const relayUrl = resolveCloudPublicConfig().relayUrl?.replace(/\/+$/u, "") ?? null;
  const desktopAuth =
    typeof window !== "undefined" ? window.desktopBridge?.openConnectAuth : undefined;

  const [status, setStatus] = useState<"loading" | "ready" | "error">(
    !desktopAuth && !relayUrl ? "ready" : "loading",
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [account, setAccount] = useState<OpenConnectUserProfile | null>(null);
  const [discovery, setDiscovery] = useState<OpenConnectAuthDiscovery | null>(null);
  const [capabilities, setCapabilities] = useState<WebAuthnCapabilities | null>(null);
  const [signInOpen, setSignInOpen] = useState(false);
  const [signInInitialMode, setSignInInitialMode] = useState<"signin" | "signup">("signin");
  const [accountOpen, setAccountOpen] = useState(false);
  const [accountPage, setAccountPage] = useState<OpenConnectAccountPageUrl>("account");

  const tokenRef = useRef<{ readonly value: string; readonly expiresAtMs: number } | null>(null);
  const inFlightTokenRefreshRef = useRef<Promise<string | null> | null>(null);
  const bootstrapGenerationRef = useRef(0);

  const applySessionToken = (payload: {
    readonly access_token?: string | undefined;
    readonly expires_in?: number | undefined;
    readonly user?: OpenConnectUserProfile | null | undefined;
  }) => {
    if (payload.access_token) {
      const ttlMs = Math.max((payload.expires_in ?? 1_800) * 1_000, 60_000);
      tokenRef.current = {
        value: payload.access_token,
        expiresAtMs: Date.now() + ttlMs,
      };
    }
    if (payload.user !== undefined) {
      setAccount(payload.user);
    }
    setStatus("ready");
    setErrorMessage(null);
  };

  const clearSession = () => {
    tokenRef.current = null;
    setAccount(null);
  };

  const refreshBrowserSession = async (): Promise<SessionEndpointResponse> => {
    if (!relayUrl) {
      return { signedIn: false, user: null };
    }
    const headers: Record<string, string> = {};
    if (tokenRef.current) {
      headers.authorization = `Bearer ${tokenRef.current.value}`;
    }
    const response = await fetch(`${relayUrl}/v1/auth/session`, {
      method: "GET",
      credentials: "include",
      headers,
    });
    if (response.status === 401) {
      clearSession();
      return { signedIn: false, user: null };
    }
    if (!response.ok) {
      throw new Error(`Session check failed (${response.status}).`);
    }
    const body = await readJsonSafe<SessionEndpointResponse>(response);
    if (!body || !body.signedIn || !body.user) {
      clearSession();
      return { signedIn: false, user: null };
    }
    applySessionToken({
      ...(body.access_token ? { access_token: body.access_token } : {}),
      ...(body.expires_in ? { expires_in: body.expires_in } : {}),
      user: body.user,
    });
    return body;
  };

  const runBootstrap = async (generation: number) => {
    const isStale = () => bootstrapGenerationRef.current !== generation;
    const fail = (message: string) => {
      if (isStale()) return;
      setStatus("error");
      setErrorMessage(message);
    };
    if (desktopAuth) {
      try {
        const [desktopState, discovered] = await Promise.all([
          desktopAuth.getState(),
          relayUrl
            ? fetch(`${relayUrl}/.well-known/oauth-authorization-server`)
                .then((res) => (res.ok ? readJsonSafe<OpenConnectAuthDiscovery>(res) : null))
                .catch(() => null)
            : Promise.resolve(null),
        ]);
        if (isStale()) return;
        if (desktopState.accessToken) {
          tokenRef.current = {
            value: desktopState.accessToken,
            expiresAtMs: desktopState.accessTokenExpiresAt ?? Date.now() + 1_800_000,
          };
        } else {
          tokenRef.current = null;
        }
        setAccount(desktopStateToUserProfile(desktopState));
        if (discovered) setDiscovery(discovered);
        setStatus("ready");
        setErrorMessage(null);
      } catch (error) {
        fail(error instanceof Error ? error.message : m(msg("Could not load desktop session.")));
      }
      return;
    }

    if (!relayUrl) {
      return;
    }

    try {
      const headers: Record<string, string> = {};
      if (tokenRef.current) {
        headers.authorization = `Bearer ${tokenRef.current.value}`;
      }
      const [discoveryRes, sessionRes, caps] = await Promise.all([
        fetch(`${relayUrl}/.well-known/oauth-authorization-server`),
        fetch(`${relayUrl}/v1/auth/session`, {
          method: "GET",
          credentials: "include",
          headers,
        }),
        getWebAuthnCapabilities(),
      ]);
      if (isStale()) return;
      if (!discoveryRes.ok) {
        return fail(`Discovery failed (${discoveryRes.status}).`);
      }
      const discoveryJson = await readJsonSafe<OpenConnectAuthDiscovery>(discoveryRes);
      if (!discoveryJson) {
        return fail("Invalid OpenConnect discovery response.");
      }
      setDiscovery(discoveryJson);
      setCapabilities(caps);

      if (sessionRes.status === 401) {
        tokenRef.current = null;
        setAccount(null);
      } else if (!sessionRes.ok) {
        return fail(`Session check failed (${sessionRes.status}).`);
      } else {
        const body = await readJsonSafe<SessionEndpointResponse>(sessionRes);
        if (!body || !body.signedIn || !body.user) {
          tokenRef.current = null;
          setAccount(null);
        } else {
          if (body.access_token) {
            const ttlMs = Math.max((body.expires_in ?? 1_800) * 1_000, 60_000);
            tokenRef.current = {
              value: body.access_token,
              expiresAtMs: Date.now() + ttlMs,
            };
          }
          setAccount(body.user);
        }
      }
      setStatus("ready");
      setErrorMessage(null);
    } catch (error) {
      fail(error instanceof Error ? error.message : m(msg("Could not connect to OpenConnect.")));
    }
  };

  const startBootstrap = useEffectEvent((generation: number) => {
    void runBootstrap(generation);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches initial OpenConnect discovery and session state on mount
  useEffect(() => {
    const generation = ++bootstrapGenerationRef.current;
    startBootstrap(generation);
    return () => {
      if (bootstrapGenerationRef.current === generation) {
        bootstrapGenerationRef.current += 1;
      }
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Electron main-process OpenConnect state updates
  useEffect(() => {
    if (!desktopAuth) return;
    return desktopAuth.onStateChange((state) => {
      if (state.accessToken) {
        tokenRef.current = {
          value: state.accessToken,
          expiresAtMs: state.accessTokenExpiresAt ?? Date.now() + 1_800_000,
        };
      } else {
        tokenRef.current = null;
      }
      setAccount(desktopStateToUserProfile(state));
      setStatus("ready");
      setErrorMessage(null);
    });
  }, [desktopAuth]);

  const retryLoad = () => {
    setStatus("loading");
    setErrorMessage(null);
    const generation = ++bootstrapGenerationRef.current;
    void runBootstrap(generation);
  };

  const refreshSession = async () => {
    if (desktopAuth) {
      const state = await desktopAuth.getState();
      setAccount(desktopStateToUserProfile(state));
      return;
    }
    await refreshBrowserSession();
  };

  const getToken = async (): Promise<string | null> => {
    if (desktopAuth) {
      return await desktopAuth.getToken();
    }
    const cached = tokenRef.current;
    if (cached && cached.expiresAtMs - Date.now() > TOKEN_REFRESH_LEEWAY_MS) {
      return cached.value;
    }
    if (inFlightTokenRefreshRef.current) {
      return await inFlightTokenRefreshRef.current;
    }
    const promise = refreshBrowserSession()
      .then((res) => (res.signedIn ? (res.access_token ?? tokenRef.current?.value ?? null) : null))
      .catch(() => null)
      .finally(() => {
        inFlightTokenRefreshRef.current = null;
      });
    inFlightTokenRefreshRef.current = promise;
    return await promise;
  };

  const signInWithPasskey = async (options?: {
    readonly mediation?: CredentialMediationRequirement;
    readonly uiMode?: "immediate";
    readonly signal?: AbortSignal;
  }): Promise<OpenConnectAuthResult> => {
    if (!relayUrl) {
      return { ok: false, message: m(msg("Relay URL is not configured.")) };
    }
    const isPassiveMediation =
      options?.mediation === "conditional" || options?.uiMode === "immediate";
    try {
      const optsRes = await fetch(`${relayUrl}/v1/auth/passkey/login/options`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      if (!optsRes.ok) {
        const errBody = await readJsonSafe<ErrorResponseBody>(optsRes);
        return {
          ok: false,
          ...(errBody?.error ? { errorCode: errBody.error } : {}),
          message: errorMessageForCode(
            errBody?.error,
            m(msg("Could not start passkey sign-in.")),
            m,
          ),
        };
      }
      const optsData = await readJsonSafe<{
        readonly loginTicket: string;
        readonly publicKey: Record<string, unknown>;
      }>(optsRes);
      if (!optsData?.loginTicket || !optsData.publicKey) {
        return { ok: false, message: m(msg("Invalid passkey login options.")) };
      }

      const credential = await getAssertionCredential({
        publicKey: parseRequestOptions(optsData.publicKey),
        ...(options?.mediation ? { mediation: options.mediation } : {}),
        ...(options?.uiMode ? { uiMode: options.uiMode } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      if (!credential) {
        return { ok: false, cancelled: true };
      }
      const serialized = serializeAssertionCredential(credential);

      const verifyRes = await fetch(`${relayUrl}/v1/auth/passkey/login/verify`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          loginTicket: optsData.loginTicket,
          credential: serialized,
          clientId: WEB_CLIENT_ID,
        }),
      });

      if (verifyRes.status === 404) {
        const errBody = await readJsonSafe<ErrorResponseBody>(verifyRes);
        const rpId = errBody?.rpId ?? discovery?.rp_id ?? new URL(relayUrl).hostname;
        const credentialId = errBody?.credentialId ?? String(serialized.id ?? "");
        if (
          credentialId &&
          (errBody?.error === "credential_not_found" || errBody?.error === "unknown_credential")
        ) {
          void signalUnknownWebAuthnCredential({ rpId, credentialId });
        }
        return {
          ok: false,
          errorCode: errBody?.error ?? "unknown_credential",
          message: errorMessageForCode(
            "unknown_credential",
            m(msg("Passkey was not recognized.")),
            m,
          ),
        };
      }

      if (!verifyRes.ok) {
        const errBody = await readJsonSafe<ErrorResponseBody>(verifyRes);
        return {
          ok: false,
          ...(errBody?.error ? { errorCode: errBody.error } : {}),
          message: errorMessageForCode(errBody?.error, m(msg("Passkey verification failed.")), m),
        };
      }

      const sessionData = await readJsonSafe<OpenConnectSessionTokenResponse>(verifyRes);
      if (!sessionData?.access_token) {
        return { ok: false, message: m(msg("Missing session token from OpenConnect.")) };
      }
      applySessionToken(sessionData);
      setSignInOpen(false);
      return { ok: true };
    } catch (error) {
      if (isPassiveMediation && isWebAuthnFallbackError(error)) {
        return {
          ok: false,
          cancelled: true,
          ...(error instanceof Error ? { errorCode: error.name } : {}),
        };
      }
      return {
        ok: false,
        ...webAuthnErrorMessage(error, "signin", m(msg("Passkey sign-in failed.")), m),
      };
    }
  };

  const signUpWithPasskey = async (input: {
    readonly email?: string;
    readonly displayName?: string;
    readonly bootstrapToken?: string;
    readonly inviteCode?: string;
    readonly label?: string;
  }): Promise<OpenConnectSignUpResult> => {
    if (!relayUrl) {
      return { ok: false, message: m(msg("Relay URL is not configured.")) };
    }
    try {
      const optsRes = await fetch(`${relayUrl}/v1/auth/passkey/signup/options`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...(input.email?.trim() ? { email: input.email.trim() } : {}),
          ...(input.displayName?.trim() ? { displayName: input.displayName.trim() } : {}),
          ...(input.bootstrapToken?.trim() ? { bootstrapToken: input.bootstrapToken.trim() } : {}),
          ...(input.inviteCode?.trim() ? { inviteCode: input.inviteCode.trim() } : {}),
        }),
      });
      if (!optsRes.ok) {
        const errBody = await readJsonSafe<ErrorResponseBody>(optsRes);
        return {
          ok: false,
          ...(errBody?.error ? { errorCode: errBody.error } : {}),
          message: errorMessageForCode(
            errBody?.error,
            m(msg("Could not start passkey registration.")),
            m,
          ),
        };
      }
      const optsData = await readJsonSafe<{
        readonly signupTicket: string;
        readonly publicKey: Record<string, unknown>;
      }>(optsRes);
      if (!optsData?.signupTicket || !optsData.publicKey) {
        return { ok: false, message: m(msg("Invalid passkey registration options.")) };
      }

      const credential = await createRegistrationCredential({
        publicKey: parseCreationOptions(optsData.publicKey),
      });
      if (!credential) {
        return { ok: false, cancelled: true };
      }
      const serialized = await serializeRegistrationCredential(credential);
      const publicKeyRp = optsData.publicKey.rp as { readonly id?: string } | undefined;
      const signalRpId = publicKeyRp?.id ?? discovery?.rp_id ?? new URL(relayUrl).hostname;
      const credentialId = String(serialized.id ?? "");

      const verifyRes = await postPasskeyVerification({
        url: `${relayUrl}/v1/auth/passkey/signup/verify`,
        rpId: signalRpId,
        credentialId,
        body: {
          signupTicket: optsData.signupTicket,
          credential: serialized,
          label: input.label ?? m(msg("Primary Passkey")),
          clientId: WEB_CLIENT_ID,
        },
      });
      if (!verifyRes.ok) {
        const errBody = await readJsonSafe<ErrorResponseBody>(verifyRes);
        return {
          ok: false,
          ...(errBody?.error ? { errorCode: errBody.error } : {}),
          message: errorMessageForCode(errBody?.error, m(msg("Passkey registration failed.")), m),
        };
      }
      const sessionData = await readJsonSafe<OpenConnectSessionTokenResponse>(verifyRes);
      if (!sessionData?.access_token) {
        return { ok: false, message: m(msg("Missing session token from OpenConnect.")) };
      }
      applySessionToken(sessionData);
      return {
        ok: true,
        recoveryCodes: sessionData.recovery_codes ?? [],
      };
    } catch (error) {
      return {
        ok: false,
        ...webAuthnErrorMessage(error, "signup", m(msg("Passkey registration failed.")), m),
      };
    }
  };

  const signInWithRecoveryCode = async (input: {
    readonly email: string;
    readonly recoveryCode: string;
  }): Promise<OpenConnectAuthResult> => {
    if (!relayUrl) {
      return { ok: false, message: m(msg("Relay URL is not configured.")) };
    }
    try {
      const res = await fetch(`${relayUrl}/v1/auth/recovery/verify`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: input.email.trim(),
          recoveryCode: input.recoveryCode.trim(),
          clientId: WEB_CLIENT_ID,
        }),
      });
      if (!res.ok) {
        const errBody = await readJsonSafe<ErrorResponseBody>(res);
        return {
          ok: false,
          ...(errBody?.error ? { errorCode: errBody.error } : {}),
          message: errorMessageForCode(
            errBody?.error,
            m(msg("Recovery code verification failed.")),
            m,
          ),
        };
      }
      const sessionData = await readJsonSafe<OpenConnectSessionTokenResponse>(res);
      if (!sessionData?.access_token) {
        return { ok: false, message: m(msg("Missing session token from OpenConnect.")) };
      }
      applySessionToken(sessionData);
      setSignInOpen(false);
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        message:
          error instanceof Error ? error.message : m(msg("Recovery code verification failed.")),
      };
    }
  };

  const startSocialSignIn = (provider: OpenConnectOAuthProvider, redirectUri?: string) => {
    if (!relayUrl) return;
    if (desktopAuth) {
      void desktopAuth.signIn({ relayUrl, provider });
      return;
    }
    const targetRedirect =
      redirectUri ?? (typeof window !== "undefined" ? window.location.href : relayUrl);
    const url = new URL(`${relayUrl}/v1/auth/oidc/${encodeURIComponent(provider)}/start`);
    url.searchParams.set("redirect_uri", targetRedirect);
    window.location.assign(url.toString());
  };

  const openSignIn = (options?: { readonly mode?: "signin" | "signup" }) => {
    if (status === "error") {
      retryLoad();
      return;
    }
    if (desktopAuth) {
      if (!relayUrl) return;
      void desktopAuth.signIn({ relayUrl }).catch(() => {
        setStatus("error");
      });
      return;
    }
    const mode = options?.mode ?? "signin";
    const hardOriginMismatch =
      typeof window !== "undefined" &&
      Boolean(discovery?.rp_id) &&
      window.location.protocol !== "https:" &&
      !isOriginCompatibleWithRpId(window.location.hostname, discovery!.rp_id);
    if (
      mode === "signin" &&
      !hardOriginMismatch &&
      capabilities?.immediateGet &&
      (discovery?.passkeys_enabled ?? true)
    ) {
      void signInWithPasskey({ uiMode: "immediate" }).then((result) => {
        if (!result.ok) {
          setSignInInitialMode("signin");
          setSignInOpen(true);
        }
      });
      return;
    }
    setSignInInitialMode(mode);
    setSignInOpen(true);
  };

  const openAccount = (page: OpenConnectAccountPageUrl = "openconnect") => {
    setAccountPage(page);
    setAccountOpen(true);
  };

  const signOut = async (options?: { readonly redirectUrl?: string }) => {
    if (desktopAuth) {
      await desktopAuth.signOut();
    } else if (relayUrl) {
      await fetch(`${relayUrl}/v1/auth/logout`, {
        method: "POST",
        credentials: "include",
      }).catch(() => undefined);
    }
    clearSession();
    setAccountOpen(false);
    if (
      options?.redirectUrl &&
      typeof window !== "undefined" &&
      isSameOrigin(options.redirectUrl, window.location.origin)
    ) {
      window.location.assign(options.redirectUrl);
    }
  };

  const authedHeaders = async () => {
    const token = await getToken();
    return token ? { authorization: `Bearer ${token}` } : {};
  };

  const registerPasskey = async (input?: {
    readonly label?: string;
  }): Promise<OpenConnectAuthResult> => {
    if (!relayUrl) {
      return { ok: false, message: m(msg("Relay URL is not configured.")) };
    }
    try {
      const headers = await authedHeaders();
      const optsRes = await fetch(`${relayUrl}/v1/auth/passkeys/register/options`, {
        method: "POST",
        credentials: "include",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      if (!optsRes.ok) {
        const errBody = await readJsonSafe<ErrorResponseBody>(optsRes);
        return {
          ok: false,
          ...(errBody?.error ? { errorCode: errBody.error } : {}),
          message: errorMessageForCode(
            errBody?.error,
            m(msg("Could not start passkey registration.")),
            m,
          ),
        };
      }
      const optsData = await readJsonSafe<{
        readonly registerTicket: string;
        readonly publicKey: Record<string, unknown>;
      }>(optsRes);
      if (!optsData?.registerTicket || !optsData.publicKey) {
        return { ok: false, message: m(msg("Invalid passkey registration options.")) };
      }
      const credential = await createRegistrationCredential({
        publicKey: parseCreationOptions(optsData.publicKey),
      });
      if (!credential) {
        return { ok: false, cancelled: true };
      }
      const serialized = await serializeRegistrationCredential(credential);
      const publicKeyRp = optsData.publicKey.rp as { readonly id?: string } | undefined;
      const signalRpId = publicKeyRp?.id ?? discovery?.rp_id ?? new URL(relayUrl).hostname;
      const credentialId = String(serialized.id ?? "");

      const verifyRes = await postPasskeyVerification({
        url: `${relayUrl}/v1/auth/passkeys/register/verify`,
        headers,
        rpId: signalRpId,
        credentialId,
        body: {
          registerTicket: optsData.registerTicket,
          credential: serialized,
          ...(input?.label?.trim() ? { label: input.label.trim() } : {}),
        },
      });
      if (!verifyRes.ok) {
        const errBody = await readJsonSafe<ErrorResponseBody>(verifyRes);
        return {
          ok: false,
          ...(errBody?.error ? { errorCode: errBody.error } : {}),
          message: errorMessageForCode(errBody?.error, m(msg("Passkey registration failed.")), m),
        };
      }
      await refreshSession();
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        ...webAuthnErrorMessage(error, "signup", m(msg("Passkey registration failed.")), m),
      };
    }
  };

  const listPasskeys = async (): Promise<ReadonlyArray<OpenConnectPasskeySummary>> => {
    if (!relayUrl) return [];
    const headers = await authedHeaders();
    const res = await fetch(`${relayUrl}/v1/auth/passkeys`, {
      method: "GET",
      credentials: "include",
      headers,
    });
    if (!res.ok) {
      throw new Error(`Could not load passkeys (${res.status}).`);
    }
    const body = await readJsonSafe<{
      readonly rpId?: string;
      readonly userId?: string;
      readonly passkeys?: ReadonlyArray<OpenConnectPasskeySummary>;
    }>(res);
    const passkeys = body?.passkeys ?? [];
    if (body?.rpId && body.userId) {
      void signalAllAcceptedWebAuthnCredentials({
        rpId: body.rpId,
        userId: body.userId,
        allAcceptedCredentialIds: passkeys.map((item) => item.credentialId),
      });
    }
    return passkeys;
  };

  const deletePasskey = async (credentialId: string) => {
    if (!relayUrl) return;
    const headers = await authedHeaders();
    const res = await fetch(`${relayUrl}/v1/auth/passkeys/${encodeURIComponent(credentialId)}`, {
      method: "DELETE",
      credentials: "include",
      headers,
    });
    if (!res.ok) {
      throw new Error(`Could not remove passkey (${res.status}).`);
    }
    await listPasskeys().catch(() => []);
    await refreshSession();
  };

  const deleteAccount = async () => {
    if (!relayUrl) return;
    const headers = await authedHeaders();
    const res = await fetch(`${relayUrl}/v1/auth/account`, {
      method: "DELETE",
      credentials: "include",
      headers,
    });
    if (!res.ok) {
      throw new Error(`Could not delete account (${res.status}).`);
    }
    if (desktopAuth) {
      await desktopAuth.signOut().catch(() => undefined);
    }
    clearSession();
    setAccountOpen(false);
  };

  const isLoaded = status !== "loading";
  const isSignedIn = !isLoaded ? undefined : account !== null;
  const userId = account?.id ?? null;

  const value: OpenConnectAuthContextValue = {
    isLoaded,
    isSignedIn,
    userId,
    account,
    discovery,
    capabilities,
    status,
    errorMessage,
    isElectronBridge: Boolean(desktopAuth),
    signInOpen,
    signInInitialMode,
    setSignInOpen,
    accountOpen,
    accountPage,
    setAccountOpen,
    setAccountPage,
    getToken,
    signOut,
    openSignIn,
    openAccount,
    retryLoad,
    refreshSession,
    signInWithPasskey,
    signUpWithPasskey,
    signInWithRecoveryCode,
    startSocialSignIn,
    registerPasskey,
    listPasskeys,
    deletePasskey,
    deleteAccount,
  };

  return <OpenConnectAuthContext value={value}>{children}</OpenConnectAuthContext>;
}

export function useCloudAuth(): OpenConnectAuthContextValue {
  return use(OpenConnectAuthContext);
}

export function useAuth(_options?: { readonly treatPendingAsSignedOut?: boolean }) {
  return useCloudAuth();
}
