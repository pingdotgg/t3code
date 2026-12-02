export type CloudflareDoLocationHint =
  | "wnam"
  | "enam"
  | "weur"
  | "eeur"
  | "apac"
  | "oc"
  | "afr"
  | "me";

export interface D1SessionLike {
  prepare(query: string): D1PreparedStatement;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
  getBookmark?(): string | null;
}

export type D1DatabaseWithSessions = D1Database & {
  withSession?(constraintOrBookmark?: string): D1SessionLike;
};

interface IdentityRateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface OpenConnectEnv {
  readonly AUTH_RATE_LIMITER: IdentityRateLimiter;
  readonly TOKEN_RATE_LIMITER: IdentityRateLimiter;
  readonly INDEX_DB: D1DatabaseWithSessions;
  readonly USER_VAULT: DurableObjectNamespace;
  readonly ENV_EDGE: DurableObjectNamespace;
  readonly PUSH_QUEUE?: Queue;
  readonly ANALYTICS?: AnalyticsEngineDataset;
  readonly OPENCONNECT_RELAY_ORIGIN: string;
  readonly OPENCONNECT_ENV_DOMAIN: string;
  readonly OPENCONNECT_APP_ORIGINS?: string;
  readonly OPENCONNECT_WEB_REDIRECT_URIS?: string;
  readonly OPENCONNECT_APPLE_APP_IDS?: string;
  readonly OPENCONNECT_RP_ID: string;
  readonly OPENCONNECT_RP_NAME?: string;
  readonly OPENCONNECT_SIGNUP_MODE?: "owner_bootstrap_token" | "invite_only" | "open";
  readonly OPENCONNECT_TRANSPORT_MODE?: "edge_ws" | "cloudflare_tunnel" | "hybrid";
  readonly OPENCONNECT_RELEASE_VERSION?: string;
  // Secrets (bound via `wrangler secret put` or `cf secret put`)
  readonly OPENCONNECT_SIGNING_PRIVATE_KEY_PEM: string;
  readonly OPENCONNECT_SIGNING_PUBLIC_KEY_PEM: string;
  readonly OPENCONNECT_SIGNING_KID?: string;
  readonly OPENCONNECT_BOOTSTRAP_TOKEN?: string;
  readonly GITHUB_CLIENT_ID?: string;
  readonly GITHUB_CLIENT_SECRET?: string;
  readonly GOOGLE_CLIENT_ID?: string;
  readonly GOOGLE_CLIENT_SECRET?: string;
  readonly APPLE_CLIENT_ID?: string;
  readonly APPLE_TEAM_ID?: string;
  readonly APPLE_KEY_ID?: string;
  readonly APPLE_PRIVATE_KEY_PEM?: string;
  readonly OIDC_ISSUER?: string;
  readonly OIDC_CLIENT_ID?: string;
  readonly OIDC_CLIENT_SECRET?: string;
}

/**
 * Maps Cloudflare request `cf` continent/region metadata to a supported DO locationHint.
 * Note: Cloudflare Durable Objects currently spawn `sam` hints in `enam` (Eastern North America);
 * we map `SA` explicitly to `enam` so placement telemetry stays honest.
 */
export function resolveDoLocationHint(cf: unknown): CloudflareDoLocationHint {
  const cfObj =
    cf && typeof cf === "object"
      ? (cf as { readonly continent?: unknown; readonly longitude?: unknown })
      : undefined;
  const continent = typeof cfObj?.continent === "string" ? cfObj.continent.toUpperCase() : "";
  switch (continent) {
    case "EU":
      return "weur";
    case "AS":
      return "apac";
    case "OC":
      return "oc";
    case "AF":
      return "afr";
    case "SA":
      return "enam";
    case "NA": {
      const lon =
        typeof cfObj?.longitude === "string" ? Number.parseFloat(cfObj.longitude) : Number.NaN;
      return Number.isFinite(lon) && lon < -100 ? "wnam" : "enam";
    }
    default:
      return "enam";
  }
}

/** Authoritative primary D1 session for security mutations, OAuth code redemptions, and routing changes. */
export function indexDbPrimary(env: OpenConnectEnv): D1SessionLike {
  return typeof env.INDEX_DB.withSession === "function"
    ? env.INDEX_DB.withSession("first-primary")
    : env.INDEX_DB;
}

/** Read-replica-accelerated D1 session carrying caller bookmark for sequential consistency. */
export function indexDbRead(env: OpenConnectEnv, bookmark?: string | null): D1SessionLike {
  if (typeof env.INDEX_DB.withSession === "function") {
    return bookmark
      ? env.INDEX_DB.withSession(bookmark)
      : env.INDEX_DB.withSession("first-unconstrained");
  }
  return env.INDEX_DB;
}

export function getUserVaultStub(
  env: OpenConnectEnv,
  userId: string,
  hint?: CloudflareDoLocationHint,
): DurableObjectStub {
  const id = env.USER_VAULT.idFromName(userId);
  return hint ? env.USER_VAULT.get(id, { locationHint: hint }) : env.USER_VAULT.get(id);
}

export function getEnvEdgeStub(
  env: OpenConnectEnv,
  environmentId: string,
  hint?: CloudflareDoLocationHint,
): DurableObjectStub {
  const id = env.ENV_EDGE.idFromName(environmentId);
  return hint ? env.ENV_EDGE.get(id, { locationHint: hint }) : env.ENV_EDGE.get(id);
}
