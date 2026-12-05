/**
 * Single owner of how a T3CodeJP build or release resolves its product configuration.
 * Raw environment input is read and validated here once; every platform consumes the result.
 * Optional services are an explicit disabled state and never fall back to upstream values.
 * Release workflows load this file before installing dependencies: keep it free of imports.
 */
export type Distribution = "fork";

export type HostedWeb =
  | { readonly kind: "disabled" }
  | {
      readonly kind: "enabled";
      readonly router: string;
      readonly stable: string;
      readonly nightly: string;
    };

export type Connect =
  | { readonly kind: "disabled" }
  | {
      readonly kind: "enabled";
      readonly clerkPublishableKey: string;
      readonly clerkJwtTemplate: string;
      readonly clerkCliOAuthClientId: string;
      readonly relayUrl: string;
    };

export interface MobileRelease {
  readonly owner: string | undefined;
  readonly projectId: string | undefined;
  readonly appleTeamId: string | undefined;
  readonly clerkDomain: string | undefined;
  readonly androidCertSha256: string | undefined;
  readonly updatesEnabled: boolean;
}

export interface ProductLinks {
  /** Origin for newly generated links, or null when this product cannot generate hosted links. */
  readonly generate: string | null;
  /** Origins recognised in pasted links. Compatibility origins are listed here and nowhere else. */
  readonly accept: readonly string[];
  /** Origins trusted as provider-auth return targets. Never includes compatibility origins. */
  readonly authReturn: readonly string[];
}

export interface ProductConfig {
  readonly distribution: Distribution;
  readonly hostedWeb: HostedWeb;
  readonly connect: Connect;
  readonly mobile: MobileRelease;
  readonly links: ProductLinks;
}

/** The part of the configuration that is safe to bake into client bundles. */
export type PublicProductConfig = Pick<ProductConfig, "distribution" | "hostedWeb" | "links">;

type Environment = Readonly<Record<string, string | undefined>>;

const GITHUB_REPOSITORY_SEGMENT = /^[A-Za-z0-9._-]+$/u;

export interface DesktopUpdateRepository {
  readonly owner: string;
  readonly name: string;
}

export function resolveDesktopUpdateRepository(env: Environment): DesktopUpdateRepository | null {
  const setting =
    env.T3CODE_DESKTOP_UPDATE_REPOSITORY === undefined
      ? "GITHUB_REPOSITORY"
      : "T3CODE_DESKTOP_UPDATE_REPOSITORY";
  const repository = env[setting]?.trim();
  return repository === undefined ? null : parseDesktopUpdateRepository(repository, setting);
}

export function parseDesktopUpdateRepository(
  repository: string,
  setting: string,
): DesktopUpdateRepository {
  const [owner, name, ...extra] = repository.split("/");
  if (
    !owner ||
    !name ||
    extra.length > 0 ||
    [owner, name].some(
      (segment) => segment === "." || segment === ".." || !GITHUB_REPOSITORY_SEGMENT.test(segment),
    )
  ) {
    throw new Error(`${setting} must be a GitHub repository in owner/repo format.`);
  }
  if (repository.toLowerCase() === "pingdotgg/t3code") {
    throw new Error(`${setting} must be a fork-owned GitHub repository.`);
  }
  return { owner, name };
}

/** Links pasted from upstream clients still open here. They are accepted, never generated. */
export const UPSTREAM_LINK_COMPATIBILITY_ORIGINS = [
  "https://app.t3.codes",
  "https://latest.app.t3.codes",
  "https://nightly.app.t3.codes",
] as const;

/** Upstream mobile release identities, named only to reject them. */
const UPSTREAM_MOBILE_IDENTITY = {
  owner: "pingdotgg",
  projectId: "d763fcb8-d37c-41ea-a773-b54a0ab4a454",
  appleTeamId: "ARK85ZXQ4Z",
} as const;

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const DOMAIN = /^[a-z0-9]+(?:[.-][a-z0-9]+)+$/;

export function isUpstreamHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return host === "t3.codes" || host.endsWith(".t3.codes");
}

function value(env: Environment, name: string): string {
  return env[name]?.trim() ?? "";
}

/**
 * The fork-owned origin rule shared by build-time settings and runtime overrides: an HTTPS
 * domain origin with no credentials, port, path, query, or hash, outside upstream hosts.
 */
export function parseForkOwnedOrigin(name: string, input: string): string {
  const url = URL.parse(input);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.href !== `${url.origin}/`
  ) {
    throw new Error(`${name} must be an HTTPS domain origin.`);
  }
  if (isUpstreamHost(url.hostname) || !DOMAIN.test(url.hostname)) {
    throw new Error(`${name} must be a fork-owned HTTPS domain origin.`);
  }
  return url.origin;
}

/** Returns the Clerk Frontend API hostname of a fork-owned publishable key. */
export function parseForkClerkHostname(name: string, key: string): string {
  const encoded = /^pk_(?:live|test)_(.+)$/.exec(key)?.[1];
  let host: string | undefined;
  try {
    host = encoded ? /^([a-z0-9-]+(?:\.[a-z0-9-]+)+)\$$/i.exec(atob(encoded))?.[1] : undefined;
  } catch {
    host = undefined;
  }
  if (!host || isUpstreamHost(host)) {
    throw new Error(`${name} must be from the fork-owned Clerk instance.`);
  }
  return host;
}

function resolveDistribution(env: Environment): Distribution {
  const distribution = value(env, "T3CODE_DISTRIBUTION");
  if (distribution !== "" && distribution !== "fork") {
    throw new Error("T3CODE_DISTRIBUTION must be unset or fork; T3CodeJP builds only the fork.");
  }
  return "fork";
}

function resolveHostedWeb(env: Environment): HostedWeb {
  const routerUrl = value(env, "T3CODE_WEB_ROUTER_URL");
  const latest = value(env, "T3CODE_WEB_LATEST_DOMAIN");
  const nightly = value(env, "T3CODE_WEB_NIGHTLY_DOMAIN");
  if (!routerUrl && !latest && !nightly) return { kind: "disabled" };
  if (!routerUrl || !latest || !nightly) {
    throw new Error("Set all three hosted Web settings for the fork together.");
  }
  const router = parseForkOwnedOrigin("T3CODE_WEB_ROUTER_URL", routerUrl);
  const stable = parseForkOwnedOrigin("T3CODE_WEB_LATEST_DOMAIN", `https://${latest}`);
  const nightlyOrigin = parseForkOwnedOrigin("T3CODE_WEB_NIGHTLY_DOMAIN", `https://${nightly}`);
  if (new Set([router, stable, nightlyOrigin]).size !== 3) {
    throw new Error("The hosted Web router, Stable, and Nightly must use distinct domains.");
  }
  return { kind: "enabled", router, stable, nightly: nightlyOrigin };
}

function resolveConnect(env: Environment): Connect {
  const passkeyDomains = value(env, "T3CODE_CLERK_PASSKEY_RP_DOMAINS").split(",");
  if (passkeyDomains.some((domain) => isUpstreamHost(domain.trim()))) {
    throw new Error("T3CODE_CLERK_PASSKEY_RP_DOMAINS must use fork-owned domains.");
  }
  const clerkPublishableKey = value(env, "T3CODE_CLERK_PUBLISHABLE_KEY");
  const clerkJwtTemplate = value(env, "T3CODE_CLERK_JWT_TEMPLATE");
  const clerkCliOAuthClientId = value(env, "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID");
  const relay = value(env, "T3CODE_RELAY_URL");
  if (!clerkPublishableKey && !clerkJwtTemplate && !clerkCliOAuthClientId && !relay) {
    return { kind: "disabled" };
  }
  if (!clerkPublishableKey || !clerkJwtTemplate || !clerkCliOAuthClientId || !relay) {
    throw new Error("Set all four Connect settings for the fork together.");
  }
  parseForkClerkHostname("T3CODE_CLERK_PUBLISHABLE_KEY", clerkPublishableKey);
  return {
    kind: "enabled",
    clerkPublishableKey,
    clerkJwtTemplate,
    clerkCliOAuthClientId,
    relayUrl: parseForkOwnedOrigin("T3CODE_RELAY_URL", relay),
  };
}

function resolveMobile(env: Environment): MobileRelease {
  const updates = value(env, "T3CODE_MOBILE_UPDATES_ENABLED");
  if (updates !== "" && updates !== "0" && updates !== "1") {
    throw new Error("T3CODE_MOBILE_UPDATES_ENABLED must be unset, 0, or 1.");
  }
  const owner = value(env, "T3CODE_MOBILE_EAS_OWNER") || undefined;
  const projectId = value(env, "T3CODE_MOBILE_EAS_PROJECT_ID").toLowerCase() || undefined;
  if (Boolean(owner) !== Boolean(projectId)) {
    throw new Error("Set both T3CODE_MOBILE_EAS_OWNER and T3CODE_MOBILE_EAS_PROJECT_ID.");
  }
  if (
    owner?.toLowerCase() === UPSTREAM_MOBILE_IDENTITY.owner ||
    projectId === UPSTREAM_MOBILE_IDENTITY.projectId
  ) {
    throw new Error("The fork must use its own Expo account and EAS project.");
  }
  if (projectId && !UUID.test(projectId)) {
    throw new Error("T3CODE_MOBILE_EAS_PROJECT_ID must be a UUID.");
  }
  if (updates === "1" && !projectId) {
    throw new Error("Fork OTA updates require a fork EAS project.");
  }
  const appleTeamId = value(env, "T3CODE_MOBILE_APPLE_TEAM_ID") || undefined;
  if (
    appleTeamId &&
    (!/^[A-Z0-9]{10}$/.test(appleTeamId) || appleTeamId === UPSTREAM_MOBILE_IDENTITY.appleTeamId)
  ) {
    throw new Error("T3CODE_MOBILE_APPLE_TEAM_ID must be the fork's 10-character Apple team ID.");
  }
  const clerkDomain = value(env, "T3CODE_MOBILE_CLERK_DOMAIN").toLowerCase() || undefined;
  if (clerkDomain && (!DOMAIN.test(clerkDomain) || isUpstreamHost(clerkDomain))) {
    throw new Error("T3CODE_MOBILE_CLERK_DOMAIN must be a fork-owned hostname.");
  }
  const androidCertSha256 =
    value(env, "T3CODE_MOBILE_ANDROID_CERT_SHA256").toUpperCase() || undefined;
  if (androidCertSha256 && !/^[A-F0-9]{2}(?::[A-F0-9]{2}){31}$/.test(androidCertSha256)) {
    throw new Error(
      "T3CODE_MOBILE_ANDROID_CERT_SHA256 must be a colon-delimited SHA-256 fingerprint.",
    );
  }
  return {
    owner,
    projectId,
    appleTeamId,
    clerkDomain,
    androidCertSha256,
    updatesEnabled: Boolean(projectId) && updates !== "0",
  };
}

export function resolveProductConfig(env: Environment): ProductConfig {
  const distribution = resolveDistribution(env);
  const hostedWeb = resolveHostedWeb(env);
  const own =
    hostedWeb.kind === "enabled" ? [hostedWeb.router, hostedWeb.stable, hostedWeb.nightly] : [];
  return {
    distribution,
    hostedWeb,
    connect: resolveConnect(env),
    mobile: resolveMobile(env),
    links: {
      generate: hostedWeb.kind === "enabled" ? hostedWeb.router : null,
      accept: [...own, ...UPSTREAM_LINK_COMPATIBILITY_ORIGINS],
      authReturn: own,
    },
  };
}

export function toPublicProductConfig(config: ProductConfig): PublicProductConfig {
  return { distribution: config.distribution, hostedWeb: config.hostedWeb, links: config.links };
}
