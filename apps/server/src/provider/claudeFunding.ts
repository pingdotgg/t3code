import type { ServerProviderFunding } from "@t3tools/contracts/model";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";

const CLAUDE_OVERAGE_ATTESTATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CLAUDE_OVERAGE_FUTURE_SKEW_MS = 2 * 60 * 1000;

const ALTERNATE_BACKEND_ENV_KEYS = new Set([
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
]);

const FORBIDDEN_AUTH_ENV_KEYS = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
]);

const OVERRIDE_SENSITIVE_ENV_KEYS = new Set([
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
]);

const POLICY_DISABLED_OVERAGE_REASONS = new Set<string>([
  "org_level_disabled",
  "seat_tier_level_disabled",
  "member_level_disabled",
  "org_service_level_disabled",
  "overage_not_provisioned",
]);

const ZERO_LIMIT_OVERAGE_REASONS = new Set<string>([
  "seat_tier_zero_credit_limit",
  "group_zero_credit_limit",
  "member_zero_credit_limit",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNonEmptyEnvValue = (value: unknown): boolean =>
  typeof value === "string" ? value.trim().length > 0 : value !== undefined && value !== null;

const readEnvValue = (env: NodeJS.ProcessEnv, upperKey: string): string | undefined => {
  if (env[upperKey] !== undefined) return env[upperKey];
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upperKey) return value;
  }
  return undefined;
};

/** Rejects alternate cloud backends, custom gateways, API keys, and token file descriptors. */
export function hasUnsafeClaudeEnvironment(env: Readonly<Record<string, unknown>>): boolean {
  for (const [key, raw] of Object.entries(env)) {
    const upper = key.toUpperCase();
    if (ALTERNATE_BACKEND_ENV_KEYS.has(upper)) {
      if (raw === undefined || raw === null) continue;
      if (typeof raw !== "string" && typeof raw !== "number" && typeof raw !== "boolean") {
        return true;
      }
      const value = String(raw).trim().toLowerCase();
      if (value !== "" && value !== "0" && value !== "false") return true;
      continue;
    }
    if (upper === "ANTHROPIC_BASE_URL") {
      if (raw === undefined || raw === null) continue;
      if (typeof raw !== "string") return true;
      const trimmed = raw.trim();
      if (trimmed && URL.parse(trimmed)?.href !== "https://api.anthropic.com/") return true;
      continue;
    }
    if (FORBIDDEN_AUTH_ENV_KEYS.has(upper) && isNonEmptyEnvValue(raw)) return true;
  }
  return false;
}

export function hasConflictingClaudeEnvOverride(
  launchEnv: NodeJS.ProcessEnv,
  overrides: Readonly<Record<string, unknown>>,
): boolean {
  for (const [key, value] of Object.entries(overrides)) {
    const upper = key.toUpperCase();
    if (!OVERRIDE_SENSITIVE_ENV_KEYS.has(upper)) continue;
    if (value !== undefined && String(value) !== readEnvValue(launchEnv, upper)) return true;
  }
  return false;
}

export function hasUnsafeClaudeSettingsTier(
  tier: Readonly<Record<string, unknown>>,
  workspaceId: string | undefined,
): boolean {
  if (tier.apiKeyHelper) return true;
  if (tier.forceLoginMethod && tier.forceLoginMethod !== "claudeai") return true;
  const org = tier.forceLoginOrgUUID;
  if (org !== undefined && org !== null && org !== "") {
    if (typeof org === "string") {
      if (!workspaceId || workspaceId !== org) return true;
    } else if (Array.isArray(org)) {
      if (org.length > 0 && (!workspaceId || !org.includes(workspaceId))) return true;
    } else {
      return true;
    }
  }
  return false;
}

export function classifyClaudeUsageFunding(
  usage: unknown,
  streamedLimits?: ServerProviderUsageLimits,
  nowMs?: number,
): ServerProviderFunding {
  if (!isRecord(usage) || usage.rate_limits_available !== true) return "unknown";
  const limits = usage.rate_limits;
  if (!isRecord(limits)) return "unknown";
  const spend = limits.spend;
  if (spend != null) {
    if (!isRecord(spend) || typeof spend.enabled !== "boolean") return "unknown";
    if (spend.enabled === true) return "metered";
  }
  const extra = limits.extra_usage;
  if (!isRecord(extra) || typeof extra.is_enabled !== "boolean") return "unknown";
  if (extra.is_enabled === false) return "included";
  // A $0 monthly limit cannot bill extra usage while spend is disabled or absent, unless
  // recent streamed overage already tripped the mid-turn metered-overage guard.
  if (extra.monthly_limit === 0) {
    return streamedLimits !== undefined &&
      nowMs !== undefined &&
      hasFreshMeteredStreamedOverage(streamedLimits, nowMs)
      ? "metered"
      : "included";
  }
  return "metered";
}

const isZeroLimitPolicy = (overage: NonNullable<ServerProviderUsageLimits["overage"]>): boolean =>
  overage.status === "rejected" &&
  overage.inUse !== true &&
  overage.disabledReason !== undefined &&
  ZERO_LIMIT_OVERAGE_REASONS.has(overage.disabledReason);

const hasFreshOverageTimestamp = (observedAt: string | undefined, nowMs: number): boolean => {
  if (!observedAt) return false;
  const observedMs = Date.parse(observedAt);
  return (
    Number.isFinite(observedMs) &&
    observedMs <= nowMs + CLAUDE_OVERAGE_FUTURE_SKEW_MS &&
    nowMs - observedMs <= CLAUDE_OVERAGE_ATTESTATION_TTL_MS
  );
};

export function isClaudeOverageMetered(overage: ServerProviderUsageLimits["overage"]): boolean {
  if (!overage) return false;
  if (
    overage.inUse === true ||
    overage.status === "allowed" ||
    overage.status === "allowed_warning"
  )
    return true;
  return overage.enabled === true && !isZeroLimitPolicy(overage);
}

const hasFreshMeteredStreamedOverage = (
  limits: ServerProviderUsageLimits | undefined,
  nowMs: number,
): boolean =>
  isClaudeOverageMetered(limits?.overage) &&
  hasFreshOverageTimestamp(limits?.overageObservedAt, nowMs);

/**
 * Classifies setup-token funding from streamed overage telemetry. Only durable policy-disabled or
 * zero-limit rejections observed within the weekly attestation window can admit `"included"`.
 */
export function classifyClaudeStreamedOverageFunding(
  limits: ServerProviderUsageLimits | undefined,
  nowMs: number,
): ServerProviderFunding {
  const overage = limits?.overage;
  if (!overage) return "unknown";
  if (isClaudeOverageMetered(overage)) return "metered";
  const zeroLimit = isZeroLimitPolicy(overage);
  const policyDisabled =
    overage.status === "rejected" &&
    overage.inUse !== true &&
    overage.enabled !== true &&
    overage.disabledReason !== undefined &&
    POLICY_DISABLED_OVERAGE_REASONS.has(overage.disabledReason);
  if (!policyDisabled && !zeroLimit) return "unknown";
  return hasFreshOverageTimestamp(limits?.overageObservedAt, nowMs) ? "included" : "unknown";
}
