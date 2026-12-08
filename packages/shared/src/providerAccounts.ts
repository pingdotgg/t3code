import type {
  ProviderAccountBilling,
  ProviderInstanceConfig,
  ProviderInstanceId,
  ServerProvider,
} from "@t3tools/contracts";

// Auth types whose use is charged per token. Any `*api key*` type counts: a key the
// app cannot place on a plan is treated as paid, which only ever asks for consent.
const API_AUTH_TYPES = new Set(["bedrock", "amazonbedrock", "gcp"]);
const isApiKeyType = (type: string) => /^api[-_ ]?key$/.test(type);

/** Billing as the provider's sign-in shows it; undefined when it does not say. */
export function detectProviderAccountBilling(
  driver: string,
  auth: ServerProvider["auth"] | undefined,
): ProviderAccountBilling | undefined {
  const type = auth?.type?.toLowerCase();
  if (type === undefined || auth?.status === "unauthenticated") return undefined;
  if (isApiKeyType(type) || API_AUTH_TYPES.has(type)) return "api";
  if (driver === "codex") return type === "chatgpt" ? "subscription" : undefined;
  // Claude reports its plan (`pro`, `max`, ...) as the type; a custom endpoint can be anything.
  if (driver === "claudeAgent") return type === "customendpoint" ? undefined : "subscription";
  return undefined;
}

export interface ResolvedProviderAccountBilling {
  readonly billing: ProviderAccountBilling | "unknown";
  /** `detected` from the sign-in, `declared` by the user; absent when unknown. */
  readonly source?: "detected" | "declared";
}

/** The sign-in wins over the user's answer, so a declaration cannot hide an API key. */
export function resolveProviderAccountBilling(input: {
  readonly driver: string;
  readonly snapshot?: Pick<ServerProvider, "auth"> | undefined;
  readonly config?: Pick<ProviderInstanceConfig, "billing"> | undefined;
}): ResolvedProviderAccountBilling {
  const detected = detectProviderAccountBilling(input.driver, input.snapshot?.auth);
  if (detected !== undefined) return { billing: detected, source: "detected" };
  if (input.config?.billing !== undefined)
    return { billing: input.config.billing, source: "declared" };
  return { billing: "unknown" };
}

/** True when automated work must not run on this account: API billing the user has not authorized. */
export function isApiSpendingBlocked(
  billing: ResolvedProviderAccountBilling,
  config: Pick<ProviderInstanceConfig, "apiSpendingAuthorized"> | undefined,
): boolean {
  return billing.billing === "api" && config?.apiSpendingAuthorized !== true;
}

export type ProviderAccountStatus =
  | "connected"
  | "signedOut"
  | "unavailable"
  | "disabled"
  | "restricted"
  | "checking";

/**
 * What the server's snapshot can show. Expired and re-auth-required sign-ins reach clients as
 * signed out; providers do not report them apart.
 */
export function resolveProviderAccountStatus(
  config: Pick<ProviderInstanceConfig, "enabled"> | undefined,
  snapshot: ServerProvider | undefined,
): ProviderAccountStatus {
  if (config?.enabled === false || snapshot?.enabled === false) return "disabled";
  if (snapshot === undefined) return "checking";
  if (!snapshot.installed || snapshot.availability === "unavailable") return "unavailable";
  if (snapshot.auth.status === "unauthenticated") return "signedOut";
  if (snapshot.usageLimits?.windows.some((window) => window.usedPercent >= 100))
    return "restricted";
  if (snapshot.auth.status === "authenticated") return "connected";
  return snapshot.status === "error" ? "unavailable" : "checking";
}

/** Everything automatic routing (RT1) needs to know about one account. Nothing here routes. */
export interface ProviderAccountFacts {
  readonly instanceId: ProviderInstanceId;
  readonly driver: string;
  readonly displayName: string | undefined;
  readonly email: string | undefined;
  readonly authType: string | undefined;
  /** The plan as the provider names it; absent when it does not say. */
  readonly planLabel: string | undefined;
  readonly billing: ResolvedProviderAccountBilling;
  readonly status: ProviderAccountStatus;
  readonly routingPriority: number | undefined;
  readonly autoRouting: boolean;
  readonly apiSpendingAuthorized: boolean;
  readonly spendingBlocked: boolean;
  readonly lastUsedAt: string | undefined;
  readonly usageLimits: ServerProvider["usageLimits"];
}

export function resolveProviderAccountFacts(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: string;
  readonly config: ProviderInstanceConfig | undefined;
  readonly snapshot: ServerProvider | undefined;
  readonly lastUsedAt?: string | undefined;
}): ProviderAccountFacts {
  const { config, snapshot } = input;
  const billing = resolveProviderAccountBilling({ driver: input.driver, snapshot, config });
  return {
    instanceId: input.instanceId,
    driver: input.driver,
    displayName: config?.displayName ?? snapshot?.displayName,
    email: snapshot?.auth.email,
    authType: snapshot?.auth.type,
    planLabel: billing.billing === "subscription" ? snapshot?.auth.label : undefined,
    billing,
    status: resolveProviderAccountStatus(config, snapshot),
    routingPriority: config?.routingPriority,
    autoRouting: config?.autoRouting === true,
    apiSpendingAuthorized: config?.apiSpendingAuthorized === true,
    spendingBlocked: isApiSpendingBlocked(billing, config),
    lastUsedAt: input.lastUsedAt,
    usageLimits: snapshot?.usageLimits,
  };
}

/** Prioritized accounts first, lowest number first; unset keep their relative order after them. */
export function compareRoutingPriority(
  a: Pick<ProviderInstanceConfig, "routingPriority"> | undefined,
  b: Pick<ProviderInstanceConfig, "routingPriority"> | undefined,
): number {
  const left = a?.routingPriority;
  const right = b?.routingPriority;
  if (left === undefined) return right === undefined ? 0 : 1;
  if (right === undefined) return -1;
  return left - right;
}
