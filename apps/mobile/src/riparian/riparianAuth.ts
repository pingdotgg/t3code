export type RiparianMobileMode = "cloud" | "riparian";

export interface RiparianMobileProfile {
  readonly mode: RiparianMobileMode;
  readonly authBaseUrl: string;
  readonly relayUrl: string;
  readonly sessionToken: string | null;
  readonly accountId: string | null;
}

export interface RiparianLoginInput {
  readonly authBaseUrl: string;
  readonly relayUrl: string;
  readonly email: string;
  readonly password: string;
}

const RIPARIAN_MOBILE_PROFILE_KEY = "riparian.mobile.profile";
const RELAY_TOKEN_EXPIRY_BUFFER_MS = 30_000;
const RELAY_TOKEN_DEFAULT_TTL_MS = 5 * 60_000;

export const DEFAULT_RIPARIAN_MOBILE_PROFILE: RiparianMobileProfile = {
  mode: "cloud",
  authBaseUrl: "",
  relayUrl: "",
  sessionToken: null,
  accountId: null,
};

type ProfileListener = (profile: RiparianMobileProfile) => void;

let currentProfile: RiparianMobileProfile = DEFAULT_RIPARIAN_MOBILE_PROFILE;
const listeners = new Set<ProfileListener>();

function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/u, "");
}

function normalizeProfile(profile: Partial<RiparianMobileProfile> | null | undefined): RiparianMobileProfile {
  if (!profile || profile.mode !== "riparian") {
    return DEFAULT_RIPARIAN_MOBILE_PROFILE;
  }
  return {
    mode: "riparian",
    authBaseUrl: typeof profile.authBaseUrl === "string" ? normalizeBaseUrl(profile.authBaseUrl) : "",
    relayUrl: typeof profile.relayUrl === "string" ? normalizeBaseUrl(profile.relayUrl) : "",
    sessionToken:
      typeof profile.sessionToken === "string" && profile.sessionToken.trim()
        ? profile.sessionToken.trim()
        : null,
    accountId:
      typeof profile.accountId === "string" && profile.accountId.trim()
        ? profile.accountId.trim()
        : null,
  };
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener(currentProfile);
  }
}

async function persistProfileToSecureStore(profile: RiparianMobileProfile): Promise<void> {
  try {
    const SecureStore = await import("expo-secure-store");
    if (profile.mode === "cloud") {
      await SecureStore.deleteItemAsync(RIPARIAN_MOBILE_PROFILE_KEY);
    } else {
      await SecureStore.setItemAsync(RIPARIAN_MOBILE_PROFILE_KEY, JSON.stringify(profile));
    }
  } catch {
    // Ignore persistence failures in test or non-native runtimes.
  }
}

export function getRiparianMobileProfile(): RiparianMobileProfile {
  return currentProfile;
}

export function isRiparianMobileMode(): boolean {
  return currentProfile.mode === "riparian";
}

export function setRiparianMobileProfile(next: RiparianMobileProfile): RiparianMobileProfile {
  currentProfile = normalizeProfile(next);
  notifyListeners();
  void persistProfileToSecureStore(currentProfile);
  return currentProfile;
}

export function subscribeRiparianMobileProfile(listener: ProfileListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export async function hydrateRiparianMobileProfile(): Promise<RiparianMobileProfile> {
  try {
    const SecureStore = await import("expo-secure-store");
    const raw = await SecureStore.getItemAsync(RIPARIAN_MOBILE_PROFILE_KEY);
    if (!raw) return currentProfile;
    const parsed = JSON.parse(raw) as Partial<RiparianMobileProfile>;
    currentProfile = normalizeProfile(parsed);
    notifyListeners();
  } catch {
    // Keep default cloud profile if SecureStore is unavailable or unreadable.
  }
  return currentProfile;
}

export async function clearRiparianMobileProfile(): Promise<void> {
  currentProfile = DEFAULT_RIPARIAN_MOBILE_PROFILE;
  notifyListeners();
  await persistProfileToSecureStore(DEFAULT_RIPARIAN_MOBILE_PROFILE);
}

function parseSessionToken(data: Record<string, unknown>): string | null {
  for (const key of ["token", "session_token", "access_token"] as const) {
    const value = data[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return null;
}

function parseAccountId(data: Record<string, unknown>): string | null {
  const user = data.user;
  if (user && typeof user === "object" && !Array.isArray(user)) {
    const id = (user as Record<string, unknown>).id;
    if (typeof id === "string" && id.trim()) return id.trim();
  }
  for (const key of ["user_id", "accountId", "id"] as const) {
    const value = data[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return null;
}

function parseExpiryMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return Date.now() + RELAY_TOKEN_DEFAULT_TTL_MS;
}

export async function loginRiparian(input: RiparianLoginInput): Promise<RiparianMobileProfile> {
  const authBaseUrl = normalizeBaseUrl(input.authBaseUrl);
  const relayUrl = normalizeBaseUrl(input.relayUrl);
  const response = await fetch(`${authBaseUrl}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: input.email.trim(),
      password: input.password,
    }),
  });
  if (!response.ok) {
    let message = `Riparian login failed (HTTP ${response.status}).`;
    try {
      const body = (await response.json()) as Record<string, unknown>;
      if (typeof body.error === "string" && body.error.trim()) message = body.error.trim();
      else if (typeof body.message === "string" && body.message.trim()) message = body.message.trim();
    } catch {
      // Ignore non-JSON error body.
    }
    throw new Error(message);
  }

  const data = (await response.json()) as Record<string, unknown>;
  const sessionToken = parseSessionToken(data);
  if (!sessionToken) {
    throw new Error("Riparian login response did not include a session token.");
  }

  let accountId = parseAccountId(data);
  if (!accountId) {
    const statusResponse = await fetch(`${authBaseUrl}/api/v1/auth/status`, {
      method: "GET",
      headers: { Authorization: `Bearer ${sessionToken}` },
    });
    if (statusResponse.ok) {
      const statusData = (await statusResponse.json()) as Record<string, unknown>;
      accountId = parseAccountId(statusData);
    }
  }
  if (!accountId) {
    throw new Error("Riparian login response did not include an account id.");
  }

  return setRiparianMobileProfile({
    mode: "riparian",
    authBaseUrl,
    relayUrl,
    sessionToken,
    accountId,
  });
}

export async function logoutRiparian(): Promise<void> {
  const profile = currentProfile;
  if (profile.mode === "riparian" && profile.authBaseUrl && profile.sessionToken) {
    try {
      await fetch(`${profile.authBaseUrl}/api/v1/auth/logout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${profile.sessionToken}` },
      });
    } catch {
      // Best-effort remote logout.
    }
  }
  await clearRiparianMobileProfile();
}

export function createRiparianRelayTokenProvider(
  profileOverride?: Pick<RiparianMobileProfile, "authBaseUrl" | "sessionToken">,
): () => Promise<string | null> {
  let cached: { readonly token: string; readonly expiresAtMs: number } | null = null;
  let inFlight: Promise<string | null> | null = null;

  return async () => {
    const source = profileOverride ?? currentProfile;
    if (!source.authBaseUrl || !source.sessionToken) {
      return null;
    }
    if (cached && cached.expiresAtMs - Date.now() > RELAY_TOKEN_EXPIRY_BUFFER_MS) {
      return cached.token;
    }
    if (inFlight) {
      return inFlight;
    }

    const request = (async () => {
      try {
        const response = await fetch(`${normalizeBaseUrl(source.authBaseUrl)}/api/v1/auth/relay-token`, {
          method: "GET",
          headers: { Authorization: `Bearer ${source.sessionToken}` },
        });
        if (!response.ok) {
          if (response.status === 401) {
            cached = null;
          }
          return null;
        }
        const data = (await response.json()) as Record<string, unknown>;
        const token = typeof data.token === "string" && data.token.trim() ? data.token.trim() : null;
        if (!token) return null;
        cached = {
          token,
          expiresAtMs: parseExpiryMs(data.expires_at ?? data.expiresAt),
        };
        return token;
      } catch {
        return null;
      } finally {
        inFlight = null;
      }
    })();

    inFlight = request;
    return request;
  };
}
