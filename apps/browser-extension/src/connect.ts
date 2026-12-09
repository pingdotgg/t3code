import {
  detectPlatformOs,
  loadEnvironments,
  probeEnvironmentRoute,
  saveEnvironments,
  sortRoutesByPriority,
} from "./auth.ts";
import { computeDpopJwkThumbprint, createDpopProof } from "./dpop.ts";
import { isLoopbackHost } from "./security.ts";
import {
  BROWSER_HOST_SCOPE,
  type ConnectAccountSnapshot,
  type ExtensionSettings,
  type PairedEnvironment,
} from "./types.ts";

declare const __T3_EXT_RELAY_URL__: string | undefined;
declare const __T3_EXT_CLERK_PUBLISHABLE_KEY__: string | undefined;
declare const __T3_EXT_CLERK_CLI_OAUTH_CLIENT_ID__: string | undefined;

const STORAGE_CONNECT_KEY = "t3_connect_account_v1";
// Same public production identifiers embedded in official T3 Code builds (.env.example, mobile-nitro).
const DEFAULT_RELAY_URL = "https://relay.t3.codes";
const DEFAULT_CLERK_PK = "pk_live_Y2xlcmsudDMuY29kZXMk";
const DEFAULT_CLERK_CLI_OAUTH_CLIENT_ID = "hzxSgY2cH10sDU2r";
const CONNECT_SCOPES = "openid profile offline_access";

interface StoredConnectAccount {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresAtMs: number;
  readonly avatarUrl?: string;
  readonly initials?: string;
  readonly profileAttemptedAtMs?: number;
}

interface PendingDeviceFlow {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly verificationUriComplete?: string;
  readonly expiresAtMs: number;
  readonly intervalMs: number;
}

interface CachedRelayDpopToken {
  readonly accessToken: string;
  readonly expiresAtMs: number;
}

let activeDeviceFlow: PendingDeviceFlow | null = null;
let devicePollAbort: AbortController | null = null;
let cachedRelayDpop: CachedRelayDpopToken | null = null;
let inflightClerkRefresh: Promise<StoredConnectAccount> | null = null;
let inflightRelayDpop: Promise<string> | null = null;
let syncingConnect = false;
let lastConnectError: string | undefined;

const resolveRelayUrl = (): string => {
  const configured =
    typeof __T3_EXT_RELAY_URL__ === "string" && __T3_EXT_RELAY_URL__.trim().length > 0
      ? __T3_EXT_RELAY_URL__.trim()
      : DEFAULT_RELAY_URL;
  return configured.replace(/\/+$/g, "");
};

const resolveClerkFrontendApi = (): string => {
  const pk =
    typeof __T3_EXT_CLERK_PUBLISHABLE_KEY__ === "string" &&
    __T3_EXT_CLERK_PUBLISHABLE_KEY__.trim().length > 0
      ? __T3_EXT_CLERK_PUBLISHABLE_KEY__.trim()
      : DEFAULT_CLERK_PK;
  try {
    const encoded = pk.replace(/^pk_(?:live|test)_/, "");
    const decoded = atob(encoded).replace(/\$$/, "").trim();
    if (decoded.length > 0) return `https://${decoded}`;
  } catch {
    // fallback below
  }
  return "https://clerk.t3.codes";
};

const resolveOAuthClientId = (): string =>
  typeof __T3_EXT_CLERK_CLI_OAUTH_CLIENT_ID__ === "string" &&
  __T3_EXT_CLERK_CLI_OAUTH_CLIENT_ID__.trim().length > 0
    ? __T3_EXT_CLERK_CLI_OAUTH_CLIENT_ID__.trim()
    : DEFAULT_CLERK_CLI_OAUTH_CLIENT_ID;

const deriveInitials = (name: unknown): string | undefined => {
  if (typeof name !== "string") return undefined;
  const parts = name
    .trim()
    .split(/\s+/)
    .filter((part) => part.length > 0 && !part.includes("@"));
  if (parts.length === 0) return undefined;
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ""}${parts[parts.length - 1]![0] ?? ""}`.toUpperCase();
};

const safeAvatarUrl = (raw: unknown): string | undefined => {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return /^https:\/\/[^\s]+$/i.test(trimmed) ? trimmed : undefined;
};

const extractProfileFromIdToken = (
  idToken: string | undefined,
): { readonly avatarUrl?: string; readonly initials?: string } => {
  if (!idToken) return {};
  try {
    const seg = idToken.split(".")[1];
    if (!seg) return {};
    const padded = seg
      .replace(/-/g, "+")
      .replace(/_/g, "/")
      .padEnd(Math.ceil(seg.length / 4) * 4, "=");
    const claims = JSON.parse(atob(padded)) as {
      picture?: unknown;
      image_url?: unknown;
      name?: unknown;
      given_name?: unknown;
      preferred_username?: unknown;
    };
    const avatarUrl = safeAvatarUrl(claims.picture ?? claims.image_url);
    const initials = deriveInitials(claims.name ?? claims.given_name ?? claims.preferred_username);
    return {
      ...(avatarUrl ? { avatarUrl } : {}),
      ...(initials ? { initials } : {}),
    };
  } catch {
    return {};
  }
};

const fetchConnectProfile = async (
  accessToken: string,
): Promise<{
  readonly avatarUrl?: string;
  readonly initials?: string;
  readonly unauthorized?: boolean;
}> => {
  try {
    const res = await fetch(`${resolveClerkFrontendApi()}/oauth/userinfo`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      credentials: "omit",
      cache: "no-store",
    });
    if (res.status === 401) return { unauthorized: true };
    if (!res.ok) return {};
    const data = (await res.json()) as {
      picture?: unknown;
      image_url?: unknown;
      avatar_url?: unknown;
      profile_image_url?: unknown;
      name?: unknown;
      given_name?: unknown;
      family_name?: unknown;
      preferred_username?: unknown;
    };
    const avatarUrl = safeAvatarUrl(
      data.picture ?? data.image_url ?? data.avatar_url ?? data.profile_image_url,
    );
    const fullName =
      typeof data.given_name === "string" || typeof data.family_name === "string"
        ? `${typeof data.given_name === "string" ? data.given_name : ""} ${typeof data.family_name === "string" ? data.family_name : ""}`.trim()
        : undefined;
    const initials = deriveInitials(data.name ?? fullName ?? data.preferred_username);
    return {
      ...(avatarUrl ? { avatarUrl } : {}),
      ...(initials ? { initials } : {}),
    };
  } catch {
    return {};
  }
};

export const saveConnectProfileHint = async (hint: {
  readonly avatarUrl?: string;
  readonly initials?: string;
}): Promise<void> => {
  const account = await loadStoredAccount();
  if (!account) return;
  const nextAvatar = safeAvatarUrl(hint.avatarUrl) ?? account.avatarUrl;
  const nextInitials =
    typeof hint.initials === "string" &&
    hint.initials.trim().length > 0 &&
    !hint.initials.includes("@")
      ? hint.initials.trim().slice(0, 2).toUpperCase()
      : account.initials;
  if (nextAvatar === account.avatarUrl && nextInitials === account.initials) return;
  await saveStoredAccount({
    ...account,
    ...(nextAvatar ? { avatarUrl: nextAvatar } : {}),
    ...(nextInitials ? { initials: nextInitials } : {}),
  });
};

let inflightProfileFetch: Promise<StoredConnectAccount | null> | null = null;
const PROFILE_RETRY_COOLDOWN_MS = 60_000;

const loadStoredAccount = async (): Promise<StoredConnectAccount | null> => {
  const raw = (await chrome.storage.local.get(STORAGE_CONNECT_KEY))[STORAGE_CONNECT_KEY] as
    | Partial<StoredConnectAccount>
    | undefined;
  if (!raw?.accessToken) return null;
  const avatarUrl = safeAvatarUrl(raw.avatarUrl);
  return {
    accessToken: raw.accessToken,
    ...(raw.refreshToken ? { refreshToken: raw.refreshToken } : {}),
    expiresAtMs: typeof raw.expiresAtMs === "number" ? raw.expiresAtMs : 0,
    ...(avatarUrl ? { avatarUrl } : {}),
    ...(typeof raw.initials === "string" && raw.initials.length > 0 && !raw.initials.includes("@")
      ? { initials: raw.initials.slice(0, 2).toUpperCase() }
      : {}),
    ...(typeof raw.profileAttemptedAtMs === "number"
      ? { profileAttemptedAtMs: raw.profileAttemptedAtMs }
      : {}),
  };
};

const saveStoredAccount = async (account: StoredConnectAccount | null): Promise<void> => {
  if (account === null) {
    await chrome.storage.local.remove(STORAGE_CONNECT_KEY);
    cachedRelayDpop = null;
  } else {
    await chrome.storage.local.set({ [STORAGE_CONNECT_KEY]: account });
  }
};

export const getConnectSnapshot = async (): Promise<ConnectAccountSnapshot> => {
  let account = await loadStoredAccount();
  const shouldFetchProfile =
    account !== null &&
    !account.avatarUrl &&
    Date.now() - (account.profileAttemptedAtMs ?? 0) > PROFILE_RETRY_COOLDOWN_MS;
  if (shouldFetchProfile && account) {
    if (!inflightProfileFetch) {
      const seed = account;
      inflightProfileFetch = (async () => {
        try {
          let fresh = await refreshClerkAccessToken(seed).catch(() => seed);
          let profile = await fetchConnectProfile(fresh.accessToken);
          if (profile.unauthorized && fresh.refreshToken) {
            fresh = await refreshClerkAccessToken(fresh, true).catch(() => fresh);
            profile = await fetchConnectProfile(fresh.accessToken);
          }
          const updated: StoredConnectAccount = {
            ...fresh,
            ...(profile.avatarUrl ? { avatarUrl: profile.avatarUrl } : {}),
            ...(profile.initials ? { initials: profile.initials } : {}),
            profileAttemptedAtMs: Date.now(),
          };
          await saveStoredAccount(updated);
          return updated;
        } finally {
          inflightProfileFetch = null;
        }
      })();
    }
    const fetched = await Promise.race([
      inflightProfileFetch.catch(() => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_500)),
    ]);
    if (fetched) account = fetched;
  }
  return {
    signedIn: account !== null,
    relayUrl: resolveRelayUrl(),
    oauthConfigured: resolveOAuthClientId().length > 0,
    syncing: syncingConnect,
    ...(account?.avatarUrl ? { avatarUrl: account.avatarUrl } : {}),
    ...(account?.initials ? { initials: account.initials } : {}),
    ...(activeDeviceFlow
      ? {
          deviceFlow: {
            userCode: activeDeviceFlow.userCode,
            verificationUri:
              activeDeviceFlow.verificationUriComplete ?? activeDeviceFlow.verificationUri,
            expiresAtMs: activeDeviceFlow.expiresAtMs,
          },
        }
      : {}),
    ...(lastConnectError ? { lastError: lastConnectError } : {}),
  };
};

const refreshClerkAccessToken = async (
  account: StoredConnectAccount,
  force = false,
): Promise<StoredConnectAccount> => {
  if (!force && Date.now() < account.expiresAtMs - 90_000) return account;
  if (inflightClerkRefresh) return inflightClerkRefresh;
  const run = (async (): Promise<StoredConnectAccount> => {
    const latest = (await loadStoredAccount()) ?? account;
    if (!force && Date.now() < latest.expiresAtMs - 90_000) return latest;
    if (!latest.refreshToken) {
      throw new Error("T3 Connect session expired. Sign in again.");
    }
    const clientId = resolveOAuthClientId();
    if (!clientId) {
      throw new Error("T3 Connect OAuth client is not configured in this build.");
    }
    const tokenUrl = `${resolveClerkFrontendApi()}/oauth/token`;
    const res = await fetch(tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: latest.refreshToken,
        client_id: clientId,
      }).toString(),
      credentials: "omit",
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`T3 Connect token refresh failed (${res.status}): ${detail.slice(0, 120)}`);
    }
    const data = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      id_token?: string;
      expires_in?: number;
    };
    if (!data.access_token) {
      throw new Error("T3 Connect token refresh returned an empty access token.");
    }
    const idProfile = extractProfileFromIdToken(data.id_token);
    const nextAvatar = idProfile.avatarUrl ?? latest.avatarUrl;
    const nextInitials = idProfile.initials ?? latest.initials;
    const next: StoredConnectAccount = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? latest.refreshToken,
      expiresAtMs: Date.now() + Math.max(60, data.expires_in ?? 3000) * 1000,
      ...(nextAvatar ? { avatarUrl: nextAvatar } : {}),
      ...(nextInitials ? { initials: nextInitials } : {}),
      ...(latest.profileAttemptedAtMs !== undefined
        ? { profileAttemptedAtMs: latest.profileAttemptedAtMs }
        : {}),
    };
    await saveStoredAccount(next);
    return next;
  })();
  inflightClerkRefresh = run;
  try {
    return await run;
  } finally {
    if (inflightClerkRefresh === run) inflightClerkRefresh = null;
  }
};

const getRelayDpopToken = async (clerkToken: string): Promise<string> => {
  if (cachedRelayDpop && Date.now() < cachedRelayDpop.expiresAtMs - 60_000) {
    return cachedRelayDpop.accessToken;
  }
  if (inflightRelayDpop) return inflightRelayDpop;
  const run = (async (): Promise<string> => {
    const relayUrl = resolveRelayUrl();
    const exchangeUrl = `${relayUrl}/v1/client/dpop-token`;
    const dpop = await createDpopProof({ method: "POST", url: exchangeUrl });
    const res = await fetch(exchangeUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        DPoP: dpop,
      },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token: clerkToken,
        subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
        requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
        resource: relayUrl,
        scope: "environment:connect environment:status",
        client_id: "t3-web",
      }).toString(),
      credentials: "omit",
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`T3 Connect relay exchange failed (${res.status}): ${detail.slice(0, 120)}`);
    }
    const body = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!body.access_token) {
      throw new Error("Relay returned an empty DPoP token.");
    }
    cachedRelayDpop = {
      accessToken: body.access_token,
      expiresAtMs: Date.now() + Math.max(60, body.expires_in ?? 1200) * 1000,
    };
    return body.access_token;
  })();
  inflightRelayDpop = run;
  try {
    return await run;
  } finally {
    if (inflightRelayDpop === run) inflightRelayDpop = null;
  }
};

export const mintConnectEnvironmentSession = async (
  environmentId: string,
  settings: ExtensionSettings,
  fallbackLabel?: string,
): Promise<PairedEnvironment> => {
  const stored = await loadStoredAccount();
  if (!stored) {
    throw new Error("Not signed in to T3 Connect.");
  }
  const account = await refreshClerkAccessToken(stored);
  const relayDpopToken = await getRelayDpopToken(account.accessToken);
  const relayUrl = resolveRelayUrl();
  const connectUrl = `${relayUrl}/v1/environments/${encodeURIComponent(environmentId)}/connect`;
  const dpop = await createDpopProof({
    method: "POST",
    url: connectUrl,
    accessToken: relayDpopToken,
  });
  const thumbprint = await computeDpopJwkThumbprint();
  const connectRes = await fetch(connectUrl, {
    method: "POST",
    headers: {
      Authorization: `DPoP ${relayDpopToken}`,
      DPoP: dpop,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      deviceId: settings.clientId,
      clientProofKeyThumbprint: thumbprint,
    }),
    credentials: "omit",
  });
  if (!connectRes.ok) {
    const detail = await connectRes.text().catch(() => "");
    throw new Error(
      `Could not reach ${fallbackLabel ?? environmentId} (${connectRes.status}): ${detail.slice(0, 120)}`,
    );
  }
  const connectData = (await connectRes.json()) as {
    environmentId: string;
    endpoint: { httpBaseUrl: string };
    credential: string;
  };
  const routeOrigin = new URL(connectData.endpoint.httpBaseUrl).origin;
  const verified = await probeEnvironmentRoute(
    routeOrigin,
    connectData.environmentId || environmentId,
    routeOrigin.startsWith("https:"),
  );
  const os = await detectPlatformOs();
  const tokenUrl = `${verified.route}/oauth/token`;
  const envDpop = await createDpopProof({ method: "POST", url: tokenUrl });
  const envRes = await fetch(tokenUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      DPoP: envDpop,
    },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: connectData.credential,
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
      scope: BROWSER_HOST_SCOPE,
      client_label: settings.deviceLabel,
      client_device_type: "desktop",
      client_os: os,
    }).toString(),
    credentials: "omit",
  });
  if (!envRes.ok) {
    const detail = await envRes.text().catch(() => "");
    if (envRes.status === 400 && /invalid_scope|scope/i.test(detail)) {
      throw new Error("Server update required for browser extension.");
    }
    throw new Error(`Environment auth failed (${envRes.status}): ${detail.slice(0, 120)}`);
  }
  const tokenData = (await envRes.json()) as {
    access_token: string;
    token_type: "DPoP" | "Bearer";
    expires_in: number;
  };
  const existing = await loadEnvironments();
  const prev = existing.find((item) => item.environmentId === environmentId);
  const parsedRoute = new URL(routeOrigin);
  const paired: PairedEnvironment = {
    environmentId,
    label: fallbackLabel ?? prev?.label ?? parsedRoute.host,
    routes: sortRoutesByPriority([...(prev?.routes ?? []), routeOrigin]),
    activeRoute: routeOrigin,
    requireHttps: parsedRoute.protocol === "https:",
    loopbackShared: prev?.loopbackShared ?? isLoopbackHost(parsedRoute.hostname),
    accessToken: tokenData.access_token,
    tokenType: tokenData.token_type,
    expiresAtMs: Date.now() + Math.max(60, tokenData.expires_in) * 1000,
    enabled: prev?.enabled ?? true,
    allowedOrigins: prev?.allowedOrigins ?? [],
    allowAllOrigins: prev?.allowAllOrigins ?? true,
    needsRepair: false,
    source: "connect",
  };
  const next = [...existing.filter((item) => item.environmentId !== paired.environmentId), paired];
  await saveEnvironments(next);
  return paired;
};

export const syncConnectEnvironments = async (
  settings: ExtensionSettings,
  onSynced?: () => Promise<void>,
): Promise<void> => {
  const stored = await loadStoredAccount();
  if (!stored) return;
  syncingConnect = true;
  lastConnectError = undefined;
  try {
    let account = await refreshClerkAccessToken(stored);
    if (!account.avatarUrl) {
      const profile = await fetchConnectProfile(account.accessToken);
      if (profile.avatarUrl || profile.initials) {
        account = {
          ...account,
          ...(profile.avatarUrl ? { avatarUrl: profile.avatarUrl } : {}),
          ...(profile.initials ? { initials: profile.initials } : {}),
          profileAttemptedAtMs: Date.now(),
        };
        await saveStoredAccount(account);
      }
    }
    const listUrl = `${resolveRelayUrl()}/v1/environments`;
    const listRes = await fetch(listUrl, {
      method: "GET",
      headers: { Authorization: `Bearer ${account.accessToken}` },
      credentials: "omit",
    });
    if (!listRes.ok) {
      throw new Error(`Could not list T3 Connect environments (${listRes.status}).`);
    }
    const body = (await listRes.json()) as {
      environments?: Array<{
        environmentId: string;
        label: string;
        endpoint?: { httpBaseUrl?: string };
      }>;
    };
    const discovered = Array.isArray(body.environments) ? body.environments : [];
    for (const env of discovered) {
      try {
        await mintConnectEnvironmentSession(env.environmentId, settings, env.label);
      } catch {
        // Offline machine: still register it so the user sees it and can reconnect when online.
        const existing = await loadEnvironments();
        if (
          !existing.some((item) => item.environmentId === env.environmentId) &&
          env.endpoint?.httpBaseUrl
        ) {
          const origin = new URL(env.endpoint.httpBaseUrl).origin;
          await saveEnvironments([
            ...existing,
            {
              environmentId: env.environmentId,
              label: env.label,
              routes: [origin],
              activeRoute: origin,
              requireHttps: origin.startsWith("https:"),
              loopbackShared: false,
              accessToken: "",
              tokenType: "DPoP",
              expiresAtMs: 0,
              enabled: true,
              allowedOrigins: [],
              source: "connect",
            },
          ]);
        }
      }
    }
    if (onSynced) await onSynced();
  } catch (error) {
    lastConnectError = error instanceof Error ? error.message : String(error);
  } finally {
    syncingConnect = false;
  }
};

const reopenPopupAfterSignIn = async (opts: {
  readonly originTabId?: number;
  readonly originWindowId?: number;
  readonly authTabId?: number;
  readonly authWindowId?: number;
}): Promise<void> => {
  const targetWindowId = opts.originWindowId ?? opts.authWindowId;
  if (opts.originTabId !== undefined && opts.originTabId !== opts.authTabId) {
    await chrome.tabs.update(opts.originTabId, { active: true }).catch(() => {});
  }
  if (opts.authTabId !== undefined) {
    await chrome.tabs.remove(opts.authTabId).catch(() => {});
  }
  if (targetWindowId !== undefined) {
    await chrome.windows.update(targetWindowId, { focused: true }).catch(() => {});
  }
  // Brief pause so the browser window finishes focusing before opening the action popup.
  await new Promise((resolve) => setTimeout(resolve, 180));
  if (typeof chrome.action.openPopup !== "function") return;
  try {
    await chrome.action.openPopup(
      targetWindowId !== undefined ? { windowId: targetWindowId } : undefined,
    );
  } catch {
    await chrome.action.openPopup().catch(() => {});
  }
};

export const startConnectSignIn = async (
  settings: ExtensionSettings,
  onSignedIn: () => Promise<void>,
): Promise<{ readonly openedHostedApp: boolean }> => {
  const clientId = resolveOAuthClientId();
  lastConnectError = undefined;
  if (!clientId) {
    // Dev build without a bundled Clerk CLI OAuth client ID: open app.t3.codes for 1-click tab bridge pairing.
    await chrome.tabs.create({ url: "https://app.t3.codes" });
    return { openedHostedApp: true };
  }

  devicePollAbort?.abort();
  const clerkBase = resolveClerkFrontendApi();
  const res = await fetch(`${clerkBase}/oauth/device_authorization`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      scope: CONNECT_SCOPES,
    }).toString(),
    credentials: "omit",
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Could not start T3 Connect sign-in (${res.status}): ${detail.slice(0, 120)}`);
  }
  const data = (await res.json()) as {
    device_code: string;
    user_code: string;
    verification_uri: string;
    verification_uri_complete?: string;
    expires_in?: number;
    interval?: number;
  };
  const flow: PendingDeviceFlow = {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: data.verification_uri,
    ...(data.verification_uri_complete
      ? { verificationUriComplete: data.verification_uri_complete }
      : {}),
    expiresAtMs: Date.now() + Math.max(120, data.expires_in ?? 600) * 1000,
    intervalMs: Math.max(3, data.interval ?? 5) * 1000,
  };
  const [originTab] = await chrome.tabs
    .query({ active: true, lastFocusedWindow: true })
    .catch(() => [] as Array<chrome.tabs.Tab>);
  const originTabId = originTab?.id;
  const originWindowId = originTab?.windowId;

  activeDeviceFlow = flow;
  const authTab = await chrome.tabs.create({
    url: flow.verificationUriComplete ?? flow.verificationUri,
  });
  const authTabId = authTab.id;
  const authWindowId = authTab.windowId;

  const controller = new AbortController();
  devicePollAbort = controller;
  void (async () => {
    let intervalMs = flow.intervalMs;
    while (!controller.signal.aborted && Date.now() < flow.expiresAtMs) {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
      if (controller.signal.aborted) return;
      try {
        const pollRes = await fetch(`${clerkBase}/oauth/token`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:device_code",
            device_code: flow.deviceCode,
            client_id: clientId,
          }).toString(),
          credentials: "omit",
        });
        const pollBody = (await pollRes.json().catch(() => ({}))) as {
          access_token?: string;
          refresh_token?: string;
          id_token?: string;
          expires_in?: number;
          error?: string;
          error_description?: string;
        };
        if (pollRes.ok && pollBody.access_token) {
          activeDeviceFlow = null;
          const tokenProfile = extractProfileFromIdToken(pollBody.id_token);
          const fetchedProfile =
            tokenProfile.avatarUrl && tokenProfile.initials
              ? tokenProfile
              : { ...tokenProfile, ...(await fetchConnectProfile(pollBody.access_token)) };
          await saveStoredAccount({
            accessToken: pollBody.access_token,
            ...(pollBody.refresh_token ? { refreshToken: pollBody.refresh_token } : {}),
            expiresAtMs: Date.now() + Math.max(60, pollBody.expires_in ?? 3000) * 1000,
            ...(fetchedProfile.avatarUrl ? { avatarUrl: fetchedProfile.avatarUrl } : {}),
            ...(fetchedProfile.initials ? { initials: fetchedProfile.initials } : {}),
            profileAttemptedAtMs: Date.now(),
          });
          await syncConnectEnvironments(settings, onSignedIn);
          await reopenPopupAfterSignIn({
            ...(originTabId !== undefined ? { originTabId } : {}),
            ...(originWindowId !== undefined ? { originWindowId } : {}),
            ...(authTabId !== undefined ? { authTabId } : {}),
            ...(authWindowId !== undefined ? { authWindowId } : {}),
          });
          return;
        }
        if (pollBody.error === "authorization_pending") continue;
        if (pollBody.error === "slow_down") {
          intervalMs += 3_000;
          continue;
        }
        lastConnectError = pollBody.error_description ?? pollBody.error ?? "Sign-in was cancelled.";
        activeDeviceFlow = null;
        return;
      } catch (error) {
        lastConnectError = error instanceof Error ? error.message : String(error);
      }
    }
    if (activeDeviceFlow === flow) {
      activeDeviceFlow = null;
      lastConnectError = "T3 Connect sign-in timed out.";
    }
  })();

  return { openedHostedApp: false };
};

export const signOutConnect = async (): Promise<void> => {
  devicePollAbort?.abort();
  devicePollAbort = null;
  activeDeviceFlow = null;
  lastConnectError = undefined;
  await saveStoredAccount(null);
  const existing = await loadEnvironments();
  await saveEnvironments(existing.filter((env) => env.source !== "connect"));
};
