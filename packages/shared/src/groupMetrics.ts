import type { GroupTokenTotals, GroupUsageMetric } from "@t3tools/contracts/usage";

import { formatIdrCompact } from "./usageFormat.ts";

const HOUR_MS = 60 * 60 * 1_000;
const DEFAULT_WARN_PERCENT = 80;

function finiteNonNegative(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function finiteOrNull(value: number): number | null {
  return Number.isFinite(value) ? normalizeZero(value) : null;
}

/**
 * Classifies a provider + model/window/bucket string into a quota pool key.
 * Splits Antigravity into `"gemini"` and `"3p"` (Claude/GPT/o-series) so dual
 * pools sharing `instanceId: "antigravity"` stay distinct; other drivers return `"default"`.
 */
export function classifyQuotaPoolKey(driver: string, modelOrBucket?: string | null): string {
  const normalizedDriver = driver.trim().toLowerCase();
  if (normalizedDriver !== "antigravity" && normalizedDriver !== "antigravity-cli") {
    return "default";
  }
  if (typeof modelOrBucket !== "string") {
    return "default";
  }
  const raw = modelOrBucket.trim().toLowerCase();
  if (raw.length === 0) {
    return "default";
  }
  if (
    raw === "gemini" ||
    raw.startsWith("gemini-") ||
    raw.startsWith("gemini ") ||
    raw.startsWith("gemini_") ||
    raw === "session" ||
    raw === "weekly"
  ) {
    return "gemini";
  }
  if (
    raw === "3p" ||
    raw.startsWith("3p-") ||
    raw.startsWith("3p ") ||
    raw.startsWith("3p_") ||
    raw.startsWith("claude and gpt")
  ) {
    return "3p";
  }

  const labelGroup = raw.match(/^(.+?)(?: · .+| session| weekly)$/)?.[1]?.trim();
  if (labelGroup !== undefined && labelGroup !== "antigravity") {
    if (labelGroup.startsWith("gemini")) return "gemini";
    if (labelGroup.includes("claude") || labelGroup.includes("gpt")) return "3p";
  }

  const bare = raw.replace(/^[^/]+\//, "");
  if (bare.startsWith("gemini-") || bare === "gemini") {
    return "gemini";
  }
  if (
    bare === "claude" ||
    bare.startsWith("claude-") ||
    bare === "gpt" ||
    bare.startsWith("gpt-") ||
    /^o[134](?:$|-)/.test(bare)
  ) {
    return "3p";
  }
  return "default";
}

export interface PoolPaceBurnBucket {
  readonly bucketStart?: string;
  readonly percentBurned: number;
  readonly apiCostUsd?: number;
}

export interface ComputePoolPaceInput {
  readonly remainingPercent: number | null | undefined;
  readonly resetsAt: string | null | undefined;
  readonly nowMs: number;
  readonly hourlyBurn6h: ReadonlyArray<PoolPaceBurnBucket>;
  readonly reservePercent?: number | undefined;
}

export interface ComputedPoolPace {
  readonly hoursUntilReset: number | null;
  readonly budgetPerHour: number | null;
  readonly burnPerHour: number | null;
  readonly paceMultiplier: number | null;
  readonly hoursUntilEmpty: number | null;
}

/**
 * Computes pure burn/budget pace metrics for a quota pool window.
 * Guards against null values, zero/past reset clocks, clock skew, and non-finite inputs.
 */
export function computePoolPace(input: ComputePoolPaceInput): ComputedPoolPace {
  const nowValid = typeof input.nowMs === "number" && Number.isFinite(input.nowMs);
  const resetMs =
    typeof input.resetsAt === "string" && input.resetsAt.trim().length > 0
      ? Date.parse(input.resetsAt)
      : Number.NaN;

  let hoursUntilReset: number | null = null;
  if (nowValid && Number.isFinite(resetMs)) {
    const diffMs = resetMs - input.nowMs;
    hoursUntilReset = diffMs <= 0 ? 0 : finiteOrNull(diffMs / HOUR_MS);
  }

  const reserveRaw =
    typeof input.reservePercent === "number" && Number.isFinite(input.reservePercent)
      ? Math.max(0, Math.min(100, input.reservePercent))
      : 0;
  const usableRemaining =
    typeof input.remainingPercent === "number" && Number.isFinite(input.remainingPercent)
      ? normalizeZero(Math.max(0, Math.min(100, input.remainingPercent) - reserveRaw))
      : null;

  const budgetPerHour =
    usableRemaining !== null && hoursUntilReset !== null && hoursUntilReset > 0
      ? finiteOrNull(usableRemaining / hoursUntilReset)
      : null;

  let burnSum = 0;
  let burnCount = 0;
  for (const bucket of input.hourlyBurn6h) {
    if (
      typeof bucket.percentBurned === "number" &&
      Number.isFinite(bucket.percentBurned) &&
      bucket.percentBurned >= 0
    ) {
      burnSum += bucket.percentBurned;
      burnCount += 1;
    }
  }
  const burnPerHour = burnCount > 0 ? finiteOrNull(burnSum / burnCount) : null;

  const paceMultiplier =
    burnPerHour !== null && budgetPerHour !== null && budgetPerHour > 0
      ? finiteOrNull(burnPerHour / budgetPerHour)
      : null;

  let hoursUntilEmpty: number | null = null;
  if (usableRemaining !== null) {
    if (usableRemaining <= 0) {
      hoursUntilEmpty = 0;
    } else if (burnPerHour !== null && burnPerHour > 0) {
      hoursUntilEmpty = finiteOrNull(usableRemaining / burnPerHour);
    }
  }

  return {
    hoursUntilReset,
    budgetPerHour,
    burnPerHour,
    paceMultiplier,
    hoursUntilEmpty,
  };
}

export type GroupQuotaKind = "weekly_percent" | "period_idr" | "period_usd" | "period_tokens";
export type GroupQuotaStatus = "ok" | "warn" | "over";

export interface EvaluateGroupQuotaInput {
  readonly kind: GroupQuotaKind;
  readonly limit: number;
  readonly warnPercent?: number | undefined;
  readonly usedValue: number;
}

export interface GroupQuotaEvaluation {
  readonly kind: GroupQuotaKind;
  readonly usedValue: number;
  readonly limit: number;
  readonly ratio: number;
  readonly percent: number;
  readonly status: GroupQuotaStatus;
}

/**
 * Evaluates a group's quota usage against its configured limit and warning threshold.
 * Zero or non-finite limits safely report `ratio: 0`, `percent: 0`, and `status: "ok"`.
 */
export function evaluateGroupQuota(input: EvaluateGroupQuotaInput): GroupQuotaEvaluation {
  const usedValue = normalizeZero(finiteNonNegative(input.usedValue));
  const limit = normalizeZero(finiteNonNegative(input.limit));
  if (limit <= 0) {
    return {
      kind: input.kind,
      usedValue,
      limit: 0,
      ratio: 0,
      percent: 0,
      status: "ok",
    };
  }

  const warnThreshold =
    typeof input.warnPercent === "number" && Number.isFinite(input.warnPercent)
      ? Math.max(0, input.warnPercent)
      : DEFAULT_WARN_PERCENT;

  const rawRatio = usedValue / limit;
  const ratio = Number.isFinite(rawRatio) ? normalizeZero(rawRatio) : 0;
  const rawPercent = ratio * 100;
  const percent = Number.isFinite(rawPercent) ? normalizeZero(rawPercent) : 0;
  const status: GroupQuotaStatus =
    percent >= 100 ? "over" : percent >= warnThreshold ? "warn" : "ok";

  return {
    kind: input.kind,
    usedValue,
    limit,
    ratio,
    percent,
    status,
  };
}

/**
 * Converts a USD amount to IDR and formats it compactly via `formatIdrCompact`.
 * Invalid or non-positive exchange rates safely return `"Rp 0"`.
 */
export function formatGroupSpendIdr(usd: number, usdToIdrRate: number, locale?: string): string {
  if (
    typeof usd !== "number" ||
    !Number.isFinite(usd) ||
    typeof usdToIdrRate !== "number" ||
    !Number.isFinite(usdToIdrRate) ||
    usdToIdrRate <= 0
  ) {
    return formatIdrCompact(0, locale);
  }
  return formatIdrCompact(usd * usdToIdrRate, locale);
}

export type ReconcilableGroup = Pick<
  GroupUsageMetric,
  | "groupId"
  | "threadCount"
  | "totalAgentTimeMs"
  | "todayAgentTimeMs"
  | "windowAgentTimeMs"
  | "tokens"
  | "apiCostUsd"
  | "subscriptionShares"
>;

export interface GroupReconciledBucket {
  readonly groupCount: number;
  readonly threadCount: number;
  readonly totalAgentTimeMs: number;
  readonly todayAgentTimeMs: number;
  readonly windowAgentTimeMs: number;
  readonly tokens: GroupTokenTotals;
  readonly apiCostUsd: number;
  readonly subscriptionEstimatedUsd: number;
  readonly totalEstimatedUsd: number;
}

export interface ReconciledGroupTotals {
  readonly grouped: GroupReconciledBucket;
  readonly ungrouped: GroupReconciledBucket;
  readonly total: GroupReconciledBucket;
}

function emptyBucket(): {
  groupCount: number;
  threadCount: number;
  totalAgentTimeMs: number;
  todayAgentTimeMs: number;
  windowAgentTimeMs: number;
  tokens: {
    input: number;
    cached: number;
    output: number;
    reasoning: number;
  };
  apiCostUsd: number;
  subscriptionEstimatedUsd: number;
  totalEstimatedUsd: number;
} {
  return {
    groupCount: 0,
    threadCount: 0,
    totalAgentTimeMs: 0,
    todayAgentTimeMs: 0,
    windowAgentTimeMs: 0,
    tokens: {
      input: 0,
      cached: 0,
      output: 0,
      reasoning: 0,
    },
    apiCostUsd: 0,
    subscriptionEstimatedUsd: 0,
    totalEstimatedUsd: 0,
  };
}

function addGroupInto(target: ReturnType<typeof emptyBucket>, group: ReconcilableGroup): void {
  const apiCost = finiteNonNegative(group.apiCostUsd);
  let subscriptionEstimatedUsd = 0;
  for (const share of group.subscriptionShares) {
    subscriptionEstimatedUsd += finiteNonNegative(share.estimatedUsd);
  }
  target.groupCount += 1;
  target.threadCount += finiteNonNegative(group.threadCount);
  target.totalAgentTimeMs += finiteNonNegative(group.totalAgentTimeMs);
  target.todayAgentTimeMs += finiteNonNegative(group.todayAgentTimeMs);
  target.windowAgentTimeMs += finiteNonNegative(group.windowAgentTimeMs);
  target.tokens.input += finiteNonNegative(group.tokens.input);
  target.tokens.cached += finiteNonNegative(group.tokens.cached);
  target.tokens.output += finiteNonNegative(group.tokens.output);
  target.tokens.reasoning += finiteNonNegative(group.tokens.reasoning);
  target.apiCostUsd += apiCost;
  target.subscriptionEstimatedUsd += subscriptionEstimatedUsd;
  target.totalEstimatedUsd += apiCost + subscriptionEstimatedUsd;
}

function mergeBuckets(
  left: GroupReconciledBucket,
  right: GroupReconciledBucket,
): GroupReconciledBucket {
  return {
    groupCount: left.groupCount + right.groupCount,
    threadCount: left.threadCount + right.threadCount,
    totalAgentTimeMs: left.totalAgentTimeMs + right.totalAgentTimeMs,
    todayAgentTimeMs: left.todayAgentTimeMs + right.todayAgentTimeMs,
    windowAgentTimeMs: left.windowAgentTimeMs + right.windowAgentTimeMs,
    tokens: {
      input: left.tokens.input + right.tokens.input,
      cached: left.tokens.cached + right.tokens.cached,
      output: left.tokens.output + right.tokens.output,
      reasoning: left.tokens.reasoning + right.tokens.reasoning,
    },
    apiCostUsd: left.apiCostUsd + right.apiCostUsd,
    subscriptionEstimatedUsd: left.subscriptionEstimatedUsd + right.subscriptionEstimatedUsd,
    totalEstimatedUsd: left.totalEstimatedUsd + right.totalEstimatedUsd,
  };
}

/**
 * Sums grouped (`groupId !== null`), ungrouped (`groupId === null`), and combined totals
 * so group KPIs reconcile cleanly across groups and ungrouped threads.
 */
export function reconcileGroupTotals(
  groups: ReadonlyArray<ReconcilableGroup>,
): ReconciledGroupTotals {
  const grouped = emptyBucket();
  const ungrouped = emptyBucket();
  for (const group of groups) {
    if (group.groupId === null) {
      addGroupInto(ungrouped, group);
    } else {
      addGroupInto(grouped, group);
    }
  }
  return {
    grouped,
    ungrouped,
    total: mergeBuckets(grouped, ungrouped),
  };
}
