// @effect-diagnostics globalDate:off -- Pure fetch client shared across Node, Web, and React Native.
// @effect-diagnostics globalTimers:off -- Pure fetch client owns its AbortController timeout across runtimes.
import * as Schema from "effect/Schema";
import {
  MTALK_FLEET_AUTH_EXCHANGE_ROUTE,
  type MtalkConfigRepoRef,
  type MtalkEndpointKind,
  type MtalkFleetAuthExchangeResponse,
  type MtalkPublishedEndpoint,
  type MtalkPublishedEnvironment,
  type MtalkUserProfileDoc,
} from "@t3tools/contracts";

const ENDPOINT_CONNECT_PRIORITY: Record<MtalkEndpointKind, number> = {
  lan: 0,
  tailscale: 1,
  cloudflare: 2,
};

/** Orders published endpoints so clients prefer local LAN, then Tailscale, then Cloudflare HTTPS. */
export function sortPublishedEndpoints(
  endpoints: ReadonlyArray<MtalkPublishedEndpoint>,
): ReadonlyArray<MtalkPublishedEndpoint> {
  return [...endpoints].sort(
    (a, b) => ENDPOINT_CONNECT_PRIORITY[a.kind] - ENDPOINT_CONNECT_PRIORITY[b.kind],
  );
}

const GITHUB_API_BASE = "https://api.github.com";
const GITHUB_DEVICE_CODE_URL = "https://github.com/login/device/code";
const GITHUB_ACCESS_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_API_VERSION = "2022-11-28";

export const DEFAULT_MTALK_CONFIG_REPO_NAME = "mtalk-config";

export interface GitHubDeviceCodeResponse {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly expiresIn: number;
  readonly interval: number;
}

export interface GitHubAuthTokens {
  readonly accessToken: string;
  readonly refreshToken: string | null;
  readonly expiresAtEpochMs: number | null;
  readonly refreshTokenExpiresAtEpochMs: number | null;
}

export type GitHubDevicePollResult =
  | { readonly status: "pending" }
  | { readonly status: "slow_down"; readonly interval: number }
  | { readonly status: "expired" }
  | { readonly status: "denied" }
  | { readonly status: "authorized"; readonly tokens: GitHubAuthTokens };

export interface GitHubUserSummary {
  readonly id: number;
  readonly login: string;
}

export interface GitHubFileRecord {
  readonly sha: string;
  readonly content: string;
}

export function buildCreateConfigRepoUrl(
  repoName: string = DEFAULT_MTALK_CONFIG_REPO_NAME,
): string {
  const params = new URLSearchParams({
    name: repoName,
    visibility: "private",
    description: "mTalk personal fleet & environment configuration",
  });
  return `https://github.com/new?${params.toString()}`;
}

export function buildGitHubAppInstallUrl(appSlug: string): string {
  return `https://github.com/apps/${encodeURIComponent(appSlug.trim())}/installations/new`;
}

function githubApiHeaders(accessToken: string): Record<string, string> {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${accessToken}`,
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
  };
}

function decodeBase64Utf8(encoded: string): string {
  const clean = encoded.replace(/\s+/g, "");
  if (typeof Buffer !== "undefined") {
    return Buffer.from(clean, "base64").toString("utf8");
  }
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

function encodeBase64Utf8(text: string): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(text, "utf8").toString("base64");
  }
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function parseTokenPayload(data: Record<string, unknown>, nowMs: number): GitHubAuthTokens {
  const accessToken = typeof data.access_token === "string" ? data.access_token.trim() : "";
  if (!accessToken) {
    throw new Error("GitHub did not return an access_token.");
  }
  const refreshToken =
    typeof data.refresh_token === "string" && data.refresh_token.trim().length > 0
      ? data.refresh_token.trim()
      : null;
  const expiresIn = typeof data.expires_in === "number" ? data.expires_in : null;
  const refreshExpiresIn =
    typeof data.refresh_token_expires_in === "number" ? data.refresh_token_expires_in : null;
  return {
    accessToken,
    refreshToken,
    expiresAtEpochMs: expiresIn !== null ? nowMs + expiresIn * 1000 : null,
    refreshTokenExpiresAtEpochMs:
      refreshExpiresIn !== null ? nowMs + refreshExpiresIn * 1000 : null,
  };
}

export async function startGitHubDeviceFlow(
  clientId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<GitHubDeviceCodeResponse> {
  const trimmed = clientId.trim();
  if (!trimmed) {
    throw new Error("GitHub App client ID is required.");
  }
  const response = await fetchImpl(GITHUB_DEVICE_CODE_URL, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ client_id: trimmed }).toString(),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `GitHub device flow request failed (${response.status}): ${body.slice(0, 200)}`,
    );
  }
  const data = (await response.json()) as Record<string, unknown>;
  if (typeof data.error === "string") {
    throw new Error(
      typeof data.error_description === "string" ? data.error_description : data.error,
    );
  }
  const deviceCode = typeof data.device_code === "string" ? data.device_code : "";
  const userCode = typeof data.user_code === "string" ? data.user_code : "";
  const verificationUri =
    typeof data.verification_uri === "string"
      ? data.verification_uri
      : "https://github.com/login/device";
  if (!deviceCode || !userCode) {
    throw new Error("GitHub device flow returned an incomplete response.");
  }
  return {
    deviceCode,
    userCode,
    verificationUri,
    expiresIn: typeof data.expires_in === "number" ? data.expires_in : 900,
    interval: typeof data.interval === "number" ? data.interval : 5,
  };
}

export async function pollGitHubDeviceFlow(
  input: { readonly clientId: string; readonly deviceCode: string },
  fetchImpl: typeof fetch = fetch,
): Promise<GitHubDevicePollResult> {
  const response = await fetchImpl(GITHUB_ACCESS_TOKEN_URL, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      client_id: input.clientId.trim(),
      device_code: input.deviceCode.trim(),
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }).toString(),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`GitHub device token poll failed (${response.status}): ${body.slice(0, 200)}`);
  }
  const data = (await response.json()) as Record<string, unknown>;
  if (typeof data.error === "string") {
    switch (data.error) {
      case "authorization_pending":
        return { status: "pending" };
      case "slow_down":
        return {
          status: "slow_down",
          interval: typeof data.interval === "number" ? data.interval : 10,
        };
      case "expired_token":
        return { status: "expired" };
      case "access_denied":
        return { status: "denied" };
      default:
        throw new Error(
          typeof data.error_description === "string" ? data.error_description : data.error,
        );
    }
  }
  return {
    status: "authorized",
    tokens: parseTokenPayload(data, Date.now()),
  };
}

/**
 * Refreshes a GitHub App Device Flow user token without a client secret.
 * GitHub officially waives `client_secret` for tokens created via Device Flow.
 */
export async function refreshGitHubDeviceTokens(
  input: { readonly clientId: string; readonly refreshToken: string },
  fetchImpl: typeof fetch = fetch,
): Promise<GitHubAuthTokens> {
  const response = await fetchImpl(GITHUB_ACCESS_TOKEN_URL, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      client_id: input.clientId.trim(),
      grant_type: "refresh_token",
      refresh_token: input.refreshToken.trim(),
    }).toString(),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`GitHub token refresh failed (${response.status}): ${body.slice(0, 200)}`);
  }
  const data = (await response.json()) as Record<string, unknown>;
  if (typeof data.error === "string") {
    throw new Error(
      typeof data.error_description === "string" ? data.error_description : data.error,
    );
  }
  return parseTokenPayload(data, Date.now());
}

export async function fetchGitHubUser(
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<GitHubUserSummary> {
  const response = await fetchImpl(`${GITHUB_API_BASE}/user`, {
    headers: githubApiHeaders(accessToken),
  });
  if (!response.ok) {
    throw new Error(`GitHub user verification failed (${response.status}).`);
  }
  const data = (await response.json()) as Record<string, unknown>;
  if (typeof data.id !== "number" || typeof data.login !== "string") {
    throw new Error("GitHub user response was missing id or login.");
  }
  return { id: data.id, login: data.login };
}

/**
 * Auto-discovers repositories installed for the user's GitHub App via
 * `GET /user/installations` + `GET /user/installations/{id}/repositories`.
 */
export async function discoverInstalledConfigRepos(
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ReadonlyArray<MtalkConfigRepoRef>> {
  const installationsResp = await fetchImpl(`${GITHUB_API_BASE}/user/installations?per_page=100`, {
    headers: githubApiHeaders(accessToken),
  });
  if (!installationsResp.ok) {
    throw new Error(`Failed to list GitHub App installations (${installationsResp.status}).`);
  }
  const installationsData = (await installationsResp.json()) as {
    installations?: ReadonlyArray<{ id?: number }>;
  };
  const reposByFullName = new Map<string, MtalkConfigRepoRef>();
  for (const inst of installationsData.installations ?? []) {
    if (typeof inst.id !== "number") continue;
    const reposResp = await fetchImpl(
      `${GITHUB_API_BASE}/user/installations/${inst.id}/repositories?per_page=100`,
      { headers: githubApiHeaders(accessToken) },
    );
    if (!reposResp.ok) continue;
    const reposData = (await reposResp.json()) as {
      repositories?: ReadonlyArray<{
        name?: string;
        full_name?: string;
        html_url?: string;
        private?: boolean;
        owner?: { login?: string };
      }>;
    };
    for (const repo of reposData.repositories ?? []) {
      const owner = repo.owner?.login?.trim();
      const name = repo.name?.trim();
      const fullName = repo.full_name?.trim();
      const htmlUrl = repo.html_url?.trim();
      if (!owner || !name || !fullName || !htmlUrl) continue;
      reposByFullName.set(fullName, {
        owner,
        repo: name,
        fullName,
        htmlUrl,
        isPrivate: repo.private === true,
      });
    }
  }
  return [...reposByFullName.values()].sort((a, b) => {
    const aPreferred = a.repo.toLowerCase() === DEFAULT_MTALK_CONFIG_REPO_NAME ? 0 : 1;
    const bPreferred = b.repo.toLowerCase() === DEFAULT_MTALK_CONFIG_REPO_NAME ? 0 : 1;
    if (aPreferred !== bPreferred) return aPreferred - bPreferred;
    if (a.isPrivate !== b.isPrivate) return a.isPrivate ? -1 : 1;
    return a.fullName.localeCompare(b.fullName);
  });
}

export async function readGitHubRepoFile(
  input: {
    readonly accessToken: string;
    readonly owner: string;
    readonly repo: string;
    readonly filePath: string;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<GitHubFileRecord | null> {
  const encodedPath = input.filePath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const response = await fetchImpl(
    `${GITHUB_API_BASE}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/contents/${encodedPath}`,
    { headers: githubApiHeaders(input.accessToken) },
  );
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`Failed to read ${input.filePath} (${response.status}).`);
  }
  const data = (await response.json()) as {
    type?: string;
    sha?: string;
    content?: string;
    encoding?: string;
  };
  if (data.type !== "file" || typeof data.sha !== "string" || typeof data.content !== "string") {
    return null;
  }
  return {
    sha: data.sha,
    content: data.encoding === "base64" ? decodeBase64Utf8(data.content) : data.content,
  };
}

export class GitHubRepoWriteError extends Schema.TaggedError<
  GitHubRepoWriteError,
  { readonly brand: unique symbol }
>()("GitHubRepoWriteError", { status: Schema.Number, message: Schema.String }) {}

export async function writeGitHubRepoFile(
  input: {
    readonly accessToken: string;
    readonly owner: string;
    readonly repo: string;
    readonly filePath: string;
    readonly content: string;
    readonly message: string;
    readonly sha?: string | null;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const encodedPath = input.filePath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const response = await fetchImpl(
    `${GITHUB_API_BASE}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/contents/${encodedPath}`,
    {
      method: "PUT",
      headers: {
        ...githubApiHeaders(input.accessToken),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        message: input.message,
        content: encodeBase64Utf8(input.content),
        ...(input.sha ? { sha: input.sha } : {}),
      }),
    },
  );
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new GitHubRepoWriteError({
      status: response.status,
      message: `Failed to write ${input.filePath} (${response.status}): ${body.slice(0, 200)}`,
    });
  }
  const data = (await response.json()) as { content?: { sha?: string } };
  return data.content?.sha ?? "";
}

export async function listPublishedEnvironmentsInRepo(
  input: {
    readonly accessToken: string;
    readonly owner: string;
    readonly repo: string;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<ReadonlyArray<MtalkPublishedEnvironment>> {
  const response = await fetchImpl(
    `${GITHUB_API_BASE}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/contents/environments`,
    { headers: githubApiHeaders(input.accessToken) },
  );
  if (response.status === 404) return [];
  if (!response.ok) {
    throw new Error(`Failed to list environments directory (${response.status}).`);
  }
  const entries = (await response.json()) as ReadonlyArray<{
    type?: string;
    name?: string;
    path?: string;
  }>;
  if (!Array.isArray(entries)) return [];

  const jsonFiles = entries.filter(
    (entry) =>
      entry.type === "file" &&
      typeof entry.path === "string" &&
      typeof entry.name === "string" &&
      entry.name.endsWith(".json"),
  );

  const results = await Promise.all(
    jsonFiles.map(async (entry) => {
      const file = await readGitHubRepoFile(
        {
          accessToken: input.accessToken,
          owner: input.owner,
          repo: input.repo,
          filePath: entry.path!,
        },
        fetchImpl,
      );
      if (!file) return null;
      try {
        const parsed = JSON.parse(file.content) as MtalkPublishedEnvironment;
        if (
          parsed &&
          parsed.version === 1 &&
          typeof parsed.environmentId === "string" &&
          typeof parsed.label === "string" &&
          Array.isArray(parsed.endpoints)
        ) {
          return parsed;
        }
        return null;
      } catch {
        return null;
      }
    }),
  );

  return results
    .filter((item): item is MtalkPublishedEnvironment => item !== null)
    .sort((a, b) => a.label.localeCompare(b.label));
}

export async function upsertProfileAndEnvironmentInRepo(
  input: {
    readonly accessToken: string;
    readonly owner: string;
    readonly repo: string;
    readonly profileDoc: MtalkUserProfileDoc;
    readonly environmentDoc: MtalkPublishedEnvironment;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  // Ensure profile.json exists or stays up to date without noisy commits when unchanged.
  const existingProfile = await readGitHubRepoFile(
    {
      accessToken: input.accessToken,
      owner: input.owner,
      repo: input.repo,
      filePath: "profile.json",
    },
    fetchImpl,
  );
  const nextProfileJson = `${JSON.stringify(input.profileDoc, null, 2)}\n`;
  let shouldWriteProfile = existingProfile === null;
  if (existingProfile !== null) {
    try {
      const prev = JSON.parse(existingProfile.content) as Partial<MtalkUserProfileDoc>;
      shouldWriteProfile =
        prev.ownerGithubId !== input.profileDoc.ownerGithubId ||
        prev.ownerLogin !== input.profileDoc.ownerLogin ||
        prev.baseDomain !== input.profileDoc.baseDomain;
    } catch {
      shouldWriteProfile = true;
    }
  }
  if (shouldWriteProfile) {
    await writeGitHubRepoFile(
      {
        accessToken: input.accessToken,
        owner: input.owner,
        repo: input.repo,
        filePath: "profile.json",
        content: nextProfileJson,
        message: "chore(mtalk): update user profile metadata",
        sha: existingProfile?.sha ?? null,
      },
      fetchImpl,
    );
  }

  const safeEnvId = input.environmentDoc.environmentId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const envFilePath = `environments/${safeEnvId}.json`;
  const existingEnv = await readGitHubRepoFile(
    {
      accessToken: input.accessToken,
      owner: input.owner,
      repo: input.repo,
      filePath: envFilePath,
    },
    fetchImpl,
  );
  const nextEnvJson = `${JSON.stringify(input.environmentDoc, null, 2)}\n`;
  let shouldWriteEnv = existingEnv === null;
  if (existingEnv !== null) {
    try {
      const prev = JSON.parse(existingEnv.content) as Partial<MtalkPublishedEnvironment>;
      const prevComparable = JSON.stringify({
        label: prev.label,
        platform: prev.platform,
        endpoints: prev.endpoints,
      });
      const nextComparable = JSON.stringify({
        label: input.environmentDoc.label,
        platform: input.environmentDoc.platform,
        endpoints: input.environmentDoc.endpoints,
      });
      shouldWriteEnv = prevComparable !== nextComparable;
    } catch {
      shouldWriteEnv = true;
    }
  }
  if (shouldWriteEnv) {
    await writeGitHubRepoFile(
      {
        accessToken: input.accessToken,
        owner: input.owner,
        repo: input.repo,
        filePath: envFilePath,
        content: nextEnvJson,
        message: `chore(mtalk): update endpoints for ${input.environmentDoc.label}`,
        sha: existingEnv?.sha ?? null,
      },
      fetchImpl,
    );
  }
}

export async function exchangeGitHubTokenForRemotePairing(
  input: {
    readonly targetBaseUrl: string;
    readonly githubAccessToken: string;
    readonly clientLabel?: string;
    readonly purpose?: "client" | "peer-link";
    readonly timeoutMs?: number;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<MtalkFleetAuthExchangeResponse> {
  const url = new URL(MTALK_FLEET_AUTH_EXCHANGE_ROUTE, input.targetBaseUrl).toString();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? 10_000);
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        githubAccessToken: input.githubAccessToken,
        ...(input.clientLabel ? { clientLabel: input.clientLabel } : {}),
        ...(input.purpose ? { purpose: input.purpose } : {}),
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      let detail = `${response.status}`;
      try {
        const errBody = (await response.json()) as { error?: string; message?: string };
        detail = errBody.message ?? errBody.error ?? detail;
      } catch {}
      throw new Error(`Remote environment refused GitHub sign-in: ${detail}`);
    }
    const payload = (await response.json()) as MtalkFleetAuthExchangeResponse;
    if (!payload.pairingCode || !payload.environmentId) {
      throw new Error("Remote environment returned an invalid pairing exchange payload.");
    }
    return payload;
  } finally {
    clearTimeout(timer);
  }
}
