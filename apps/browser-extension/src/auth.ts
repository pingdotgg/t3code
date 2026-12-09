import { createDpopProof } from "./dpop.ts";
import { isLoopbackHost } from "./security.ts";
import {
  BROWSER_HOST_SCOPE,
  EXTERNAL_WS_PATH,
  type ExtensionSettings,
  type PairedEnvironment,
} from "./types.ts";

const STORAGE_ENVS_KEY = "t3_paired_environments_v1";
const STORAGE_SETTINGS_KEY = "t3_extension_settings_v1";

const detectBrowserName = (): string => {
  const ua = navigator.userAgent;
  if (/Ardia\//i.test(ua)) return "Ardia";
  if (/Dia\//i.test(ua)) return "Dia";
  if (ua.includes("Edg/")) return "Edge";
  if (ua.includes("Vivaldi/")) return "Vivaldi";
  if (ua.includes("OPR/")) return "Opera";
  if ((navigator as { brave?: unknown }).brave !== undefined) return "Brave";
  if (ua.includes("Chrome/")) return "Chrome";
  return "Chromium";
};

export const detectPlatformOs = async (): Promise<string> => {
  try {
    const info = await chrome.runtime.getPlatformInfo();
    switch (info.os) {
      case "mac":
        return "macOS";
      case "win":
        return "Windows";
      case "linux":
        return "Linux";
      default:
        return info.os;
    }
  } catch {
    return "unknown";
  }
};

export const loadSettings = async (): Promise<ExtensionSettings> => {
  const stored = (await chrome.storage.local.get(STORAGE_SETTINGS_KEY))[STORAGE_SETTINGS_KEY] as
    | Partial<ExtensionSettings>
    | undefined;
  if (stored?.clientId) {
    return {
      clientId: stored.clientId,
      deviceLabel: stored.deviceLabel ?? `${detectBrowserName()} Extension`,
      browserName: stored.browserName ?? detectBrowserName(),
      incognito: stored.incognito ?? false,
      paused: stored.paused ?? false,
    };
  }
  const os = await detectPlatformOs();
  const browserName = detectBrowserName();
  const fresh: ExtensionSettings = {
    clientId: `ext:${crypto.randomUUID().slice(0, 12)}`,
    deviceLabel: `${browserName} (${os})`,
    browserName,
    incognito: false,
    paused: false,
  };
  await chrome.storage.local.set({ [STORAGE_SETTINGS_KEY]: fresh });
  return fresh;
};

export const saveSettings = async (
  patch: Partial<ExtensionSettings>,
): Promise<ExtensionSettings> => {
  const current = await loadSettings();
  const next = { ...current, ...patch };
  await chrome.storage.local.set({ [STORAGE_SETTINGS_KEY]: next });
  return next;
};

export const loadEnvironments = async (): Promise<Array<PairedEnvironment>> => {
  const stored = (await chrome.storage.local.get(STORAGE_ENVS_KEY))[STORAGE_ENVS_KEY];
  return Array.isArray(stored) ? (stored as Array<PairedEnvironment>) : [];
};

export const saveEnvironments = async (envs: ReadonlyArray<PairedEnvironment>): Promise<void> => {
  await chrome.storage.local.set({ [STORAGE_ENVS_KEY]: [...envs] });
};

const routeScore = (baseUrl: string): number => {
  try {
    const url = new URL(baseUrl);
    if (isLoopbackHost(url.hostname)) return 0;
    if (url.protocol === "https:" && url.hostname.endsWith(".ts.net")) return 1;
    if (url.protocol === "https:") return 2;
    return 3;
  } catch {
    return 9;
  }
};

export const sortRoutesByPriority = (routes: ReadonlyArray<string>): Array<string> =>
  Array.from(
    new Set(
      routes.map((route) => route.trim().replace(/\/+$/g, "")).filter((route) => route.length > 0),
    ),
  ).sort((left, right) => routeScore(left) - routeScore(right));

export interface ParsedPairingBundle {
  readonly routes: ReadonlyArray<string>;
  readonly token: string;
  readonly expectedEnvironmentId?: string;
  readonly label?: string;
  readonly loopbackShared?: boolean;
}

const decodeBase64UrlJson = (encoded: string): Record<string, unknown> | null => {
  try {
    const padded = encoded
      .replace(/-/g, "+")
      .replace(/_/g, "/")
      .padEnd(Math.ceil(encoded.length / 4) * 4, "=");
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

export const decodePairingHash = (hash: string): ParsedPairingBundle | null => {
  const hashParams = new URLSearchParams(hash.replace(/^#/, ""));
  const raw = hashParams.get("t3-browser-pair");
  if (!raw) return null;
  const parsed = decodeBase64UrlJson(raw);
  if (!parsed) return null;
  const token = typeof parsed["t"] === "string" ? parsed["t"].trim() : "";
  const routes = Array.isArray(parsed["r"])
    ? parsed["r"].filter((entry): entry is string => typeof entry === "string")
    : [];
  if (!token || routes.length === 0) return null;
  return {
    routes: sortRoutesByPriority(routes),
    token,
    ...(typeof parsed["e"] === "string" ? { expectedEnvironmentId: parsed["e"] } : {}),
    ...(typeof parsed["l"] === "string" ? { label: parsed["l"] } : {}),
    ...(typeof parsed["b"] === "boolean" ? { loopbackShared: parsed["b"] } : {}),
  };
};

/** Accepts a 1-click pairing URL (#t3-browser-pair=...), a pairing bundle JSON, or a token URL. */
export const parsePairingInput = (raw: string, fallbackUrl?: string): ParsedPairingBundle => {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed) as {
      routes?: unknown;
      url?: unknown;
      token?: unknown;
      credential?: unknown;
      environmentId?: unknown;
      label?: unknown;
      loopbackShared?: unknown;
    };
    const token =
      typeof parsed.token === "string"
        ? parsed.token.trim()
        : typeof parsed.credential === "string"
          ? parsed.credential.trim()
          : "";
    const routes = Array.isArray(parsed.routes)
      ? parsed.routes.filter((entry): entry is string => typeof entry === "string")
      : typeof parsed.url === "string"
        ? [parsed.url]
        : fallbackUrl
          ? [fallbackUrl]
          : [];
    if (!token || routes.length === 0) {
      throw new Error("Pairing bundle must include a server URL and pairing token.");
    }
    return {
      routes: sortRoutesByPriority(routes),
      token,
      ...(typeof parsed.environmentId === "string"
        ? { expectedEnvironmentId: parsed.environmentId }
        : {}),
      ...(typeof parsed.label === "string" ? { label: parsed.label } : {}),
      ...(typeof parsed.loopbackShared === "boolean"
        ? { loopbackShared: parsed.loopbackShared }
        : {}),
    };
  }

  // Pairing URL (e.g. https://host/settings/browser#t3-browser-pair=... or #token=...)
  if (/^https?:\/\//i.test(trimmed)) {
    const url = new URL(trimmed);
    const fromHash = decodePairingHash(url.hash);
    if (fromHash) return fromHash;
    const hashParams = new URLSearchParams(url.hash.replace(/^#/, ""));
    const token =
      hashParams.get("token") ??
      hashParams.get("credential") ??
      url.searchParams.get("token") ??
      url.searchParams.get("credential") ??
      "";
    const backend =
      url.searchParams.get("backend") ??
      url.searchParams.get("url") ??
      hashParams.get("backend") ??
      url.origin;
    if (!token) {
      throw new Error("Could not find a pairing token in that link.");
    }
    return {
      routes: sortRoutesByPriority([backend]),
      token,
      ...(url.searchParams.get("environmentId")
        ? { expectedEnvironmentId: url.searchParams.get("environmentId")! }
        : {}),
    };
  }

  if (!fallbackUrl?.trim()) {
    throw new Error("Paste a pairing link from T3 Code Settings → Browser.");
  }
  return {
    routes: sortRoutesByPriority([fallbackUrl]),
    token: trimmed,
  };
};

export interface VerifiedEnvironmentDescriptor {
  readonly environmentId: string;
  readonly label: string;
  readonly route: string;
}

/** Verify the target answers as the expected environment BEFORE sending credentials. */
export const probeEnvironmentRoute = async (
  baseUrl: string,
  expectedEnvironmentId?: string,
  requireHttps = false,
): Promise<VerifiedEnvironmentDescriptor> => {
  const parsed = new URL(baseUrl);
  if (requireHttps && parsed.protocol !== "https:") {
    throw new Error(`Refusing insecure HTTP route ${baseUrl} for an HTTPS-paired environment.`);
  }
  const descriptorUrl = `${parsed.origin}/.well-known/t3/environment`;
  let response: Response;
  try {
    response = await fetch(descriptorUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
      cache: "no-store",
      credentials: "omit",
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const hint =
      parsed.protocol === "http:"
        ? " Check that HTTPS-Only Mode or a VPN is not upgrading/blocking this http:// address."
        : "";
    throw new Error(`Could not reach ${parsed.origin} (${detail}).${hint}`, { cause: error });
  }
  if (!response.ok) {
    throw new Error(`Environment probe failed on ${parsed.origin} (${response.status}).`);
  }
  const data = (await response.json()) as {
    environmentId?: unknown;
    label?: unknown;
  };
  if (typeof data.environmentId !== "string" || data.environmentId.trim().length === 0) {
    throw new Error(`Invalid environment descriptor from ${parsed.origin}.`);
  }
  if (expectedEnvironmentId && data.environmentId !== expectedEnvironmentId) {
    throw new Error(
      `Route ${parsed.origin} answered as environment ${data.environmentId}, expected ${expectedEnvironmentId}.`,
    );
  }
  return {
    environmentId: data.environmentId,
    label:
      typeof data.label === "string" && data.label.trim().length > 0 ? data.label : parsed.host,
    route: parsed.origin,
  };
};

export const selectReachableRoute = async (
  env: Pick<PairedEnvironment, "routes" | "environmentId" | "requireHttps">,
): Promise<VerifiedEnvironmentDescriptor> => {
  const sorted = sortRoutesByPriority(env.routes);
  let lastError: unknown;
  for (const candidate of sorted) {
    try {
      return await probeEnvironmentRoute(candidate, env.environmentId, env.requireHttps);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("No reachable environment route.");
};

export const pairEnvironment = async (
  bundle: ParsedPairingBundle,
  settings: ExtensionSettings,
): Promise<PairedEnvironment> => {
  let verified: VerifiedEnvironmentDescriptor | null = null;
  let lastError: unknown;
  for (const candidate of sortRoutesByPriority(bundle.routes)) {
    try {
      verified = await probeEnvironmentRoute(candidate, bundle.expectedEnvironmentId, false);
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!verified) {
    throw lastError instanceof Error
      ? lastError
      : new Error("Could not reach any environment route.");
  }

  const os = await detectPlatformOs();
  const tokenUrl = `${verified.route}/oauth/token`;
  const dpop = await createDpopProof({ method: "POST", url: tokenUrl });
  const form = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    subject_token: bundle.token,
    subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
    requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    scope: BROWSER_HOST_SCOPE,
    client_label: settings.deviceLabel,
    client_device_type: "desktop",
    client_os: os,
  });

  const response = await fetch(tokenUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      DPoP: dpop,
    },
    body: form.toString(),
    credentials: "omit",
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`Pairing failed (${response.status}): ${detail.slice(0, 200)}`);
  }
  const result = (await response.json()) as {
    access_token: string;
    token_type: "DPoP" | "Bearer";
    expires_in: number;
  };
  const parsedRoute = new URL(verified.route);
  const existing = await loadEnvironments();
  const prev = existing.find((item) => item.environmentId === verified.environmentId);
  const paired: PairedEnvironment = {
    environmentId: verified.environmentId,
    label: bundle.label ?? verified.label,
    routes: sortRoutesByPriority([...(prev?.routes ?? []), ...bundle.routes, verified.route]),
    activeRoute: verified.route,
    requireHttps: parsedRoute.protocol === "https:",
    loopbackShared: bundle.loopbackShared ?? isLoopbackHost(parsedRoute.hostname),
    accessToken: result.access_token,
    tokenType: result.token_type,
    expiresAtMs: Date.now() + Math.max(60, result.expires_in) * 1000,
    enabled: true,
    allowedOrigins: prev?.allowedOrigins ?? [],
    allowAllOrigins: prev?.allowAllOrigins ?? true,
    needsRepair: false,
  };
  const next = [...existing.filter((item) => item.environmentId !== paired.environmentId), paired];
  await saveEnvironments(next);
  return paired;
};

export class EnvironmentSessionExpiredError extends Error {
  constructor(message = "Session expired or revoked. Pair this environment again.") {
    super(message);
    this.name = "EnvironmentSessionExpiredError";
  }
}

export const renewEnvironmentTokenIfNeeded = async (
  env: PairedEnvironment,
  route: string,
): Promise<PairedEnvironment> => {
  // Renew when within 10 minutes of expiry.
  if (env.tokenType !== "DPoP" || Date.now() < env.expiresAtMs - 10 * 60_000) {
    return env;
  }
  const tokenUrl = `${route}/oauth/token`;
  const dpop = await createDpopProof({ method: "POST", url: tokenUrl });
  const form = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    subject_token: env.accessToken,
    subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
    requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
  });
  const response = await fetch(tokenUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      DPoP: dpop,
    },
    body: form.toString(),
    credentials: "omit",
  });
  if (!response.ok) {
    if (response.status === 401 || response.status === 403 || Date.now() >= env.expiresAtMs) {
      throw new EnvironmentSessionExpiredError(
        `Session expired (${response.status}). Pair ${env.label} again.`,
      );
    }
    return env;
  }
  const result = (await response.json()) as {
    access_token: string;
    token_type: "DPoP" | "Bearer";
    expires_in: number;
  };
  const updated: PairedEnvironment = {
    ...env,
    activeRoute: route,
    accessToken: result.access_token,
    tokenType: result.token_type,
    expiresAtMs: Date.now() + Math.max(60, result.expires_in) * 1000,
    needsRepair: false,
  };
  const all = await loadEnvironments();
  await saveEnvironments(
    all.map((item) => (item.environmentId === updated.environmentId ? updated : item)),
  );
  return updated;
};

export const mintExternalBrowserWsUrl = async (
  env: PairedEnvironment,
  route: string,
): Promise<{ readonly wsUrl: string; readonly env: PairedEnvironment }> => {
  const freshEnv = await renewEnvironmentTokenIfNeeded(env, route);
  const ticketUrl = `${route}/api/auth/websocket-ticket/media`;
  const headers: Record<string, string> = {
    Authorization: `${freshEnv.tokenType} ${freshEnv.accessToken}`,
  };
  if (freshEnv.tokenType === "DPoP") {
    headers["DPoP"] = await createDpopProof({
      method: "POST",
      url: ticketUrl,
      accessToken: freshEnv.accessToken,
    });
  }
  const response = await fetch(ticketUrl, {
    method: "POST",
    headers,
    credentials: "omit",
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(
      `Failed to mint WebSocket ticket (${response.status}): ${detail.slice(0, 120)}`,
    );
  }
  const body = (await response.json()) as { ticket?: string };
  if (!body.ticket) {
    throw new Error("Server returned an empty WebSocket ticket.");
  }
  const parsed = new URL(route);
  const wsProto = parsed.protocol === "https:" ? "wss:" : "ws:";
  const wsBase = `${wsProto}//${parsed.host}${EXTERNAL_WS_PATH}`;
  const query = new URLSearchParams({ wsTicket: body.ticket });
  if (freshEnv.tokenType === "DPoP") {
    const wsDpop = await createDpopProof({
      method: "GET",
      url: `${parsed.origin}${EXTERNAL_WS_PATH}`,
      accessToken: body.ticket,
    });
    query.set("dpop", wsDpop);
  }
  return { wsUrl: `${wsBase}?${query.toString()}`, env: freshEnv };
};
