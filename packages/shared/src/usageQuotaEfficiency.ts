import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_USAGE_QUOTA_EFFICIENCY_SCALE,
  MAX_USAGE_SUBSCRIPTION_PRICE_USD,
  MIN_USAGE_SUBSCRIPTION_PRICE_USD,
  type UsageQuotaEfficiencyScale,
} from "@t3tools/contracts/settings";
import type {
  QuotaModelTokenEfficiency,
  QuotaTokenEfficiency,
  QuotaTokenEfficiencyComparison,
  QuotaTokenEfficiencyNotComparableReason,
  QuotaTokenEfficiencyUnavailableReason,
  UsageProviderKind,
  UsageQuotaCycleCompleteness,
  UsageQuotaHistory,
  UsageQuotaModelEfficiency,
  UsageQuotaWindowEfficiency,
} from "@t3tools/contracts/usage";
import * as DateTime from "effect/DateTime";

import { usageProviderForDriver } from "./usageFormat.ts";

export const QUOTA_MIN_PERCENT_USED = 1;
export const QUOTA_MODEL_PURITY_THRESHOLD = 0.9;
const QUOTA_BILLION_TOKENS = 1_000_000_000;
const QUOTA_MILLION_TOKENS = 1_000_000;
const QUOTA_THOUSAND_TOKENS = 1_000;
const QUOTA_MILLION_UNIT_THRESHOLD = 100_000; // 0.1M tokens per 1%
const QUOTA_HUNDRED_PERCENT = 100;

const MINUTE_MS = 60_000;

export interface QuotaWindowScope {
  readonly driver: string;
  readonly provider: UsageProviderKind;
  readonly windowId: string;
  readonly modelIds?: ReadonlyArray<string> | undefined;
  readonly providerIds?: ReadonlyArray<string> | undefined;
}

export type ResolveQuotaWindowBoundsInput =
  | {
      readonly mode: "observed";
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly mode: "current";
      readonly resetsAt: string | null | undefined;
      readonly windowDurationMins: number | null | undefined;
      readonly nowMs: number;
    }
  | {
      readonly mode: "cycle";
      readonly resetsAt: string | null | undefined;
      readonly windowDurationMins: number | null | undefined;
      readonly closedAt: string | null | undefined;
      readonly completeness: UsageQuotaCycleCompleteness;
    };

export type ResolvedQuotaWindowBounds =
  | {
      readonly ok: true;
      readonly windowStartMs: number;
      readonly windowEndMs: number;
      readonly windowStart: string;
      readonly windowEnd: string;
    }
  | {
      readonly ok: false;
      readonly reason: Extract<
        QuotaTokenEfficiencyUnavailableReason,
        "incomplete_history" | "window_unknown"
      >;
    };

export interface QuotaTokenRecordInput {
  readonly provider: UsageProviderKind;
  readonly timestampMs: number;
  readonly model: string;
  readonly rateModel?: string | undefined;
  readonly tokens: number;
  readonly accountId?: string | null | undefined;
  readonly tokensUnknown?: boolean | undefined;
  /** API-equivalent USD for this record when its pricing is known. */
  readonly costUsd?: number | undefined;
  /** True when pricing for this record is unknown; a priced record may also carry `costUsd`. */
  readonly costUnknown?: boolean | undefined;
}

export interface ComputeQuotaTokenEfficiencyInput {
  readonly scope: QuotaWindowScope;
  readonly bounds: ResolveQuotaWindowBoundsInput;
  readonly usedPercent: number | null | undefined;
  readonly accountId?: string | null | undefined;
  readonly accountMismatch?: boolean | undefined;
  readonly tokenRecordsMissing?: boolean | undefined;
  readonly hasUnknownTokenRecords?: boolean | undefined;
  readonly records: ReadonlyArray<QuotaTokenRecordInput>;
}

export interface FormattedQuotaTokensPerPercent {
  readonly value: string;
  readonly unit: "M" | "K" | "B";
  readonly text: string;
}

export interface QuotaEfficiencyTargetLookup {
  readonly environmentId: EnvironmentId;
  readonly scopeTargetKey: string;
  readonly accountLabel: string;
  readonly windowId: string;
}

export interface QuotaEfficiencyComparisonContext {
  readonly scopeTargetKey: string;
  readonly accountScopeKey?: string | null | undefined;
  readonly driver?: string | undefined;
  readonly windowId: string;
}

export interface CompareQuotaTokenEfficiencyOptions {
  readonly partial?: boolean | undefined;
  readonly currentContext?: QuotaEfficiencyComparisonContext | undefined;
  readonly previousContext?: QuotaEfficiencyComparisonContext | undefined;
  readonly previousClosed?: boolean | undefined;
  readonly previousCompleteness?: UsageQuotaCycleCompleteness | undefined;
}

export interface QuotaSnapshotIntervalSample {
  readonly cycleId: number;
  readonly accountScopeKey: string;
  readonly observedAtMs: number;
  readonly usedPercent: number;
  readonly resetsAtMs?: number | null | undefined;
}

export interface ComputeModelQuotaTokenEfficiencyInput {
  readonly scope: QuotaWindowScope;
  readonly model: string;
  readonly snapshots: ReadonlyArray<QuotaSnapshotIntervalSample>;
  readonly records: ReadonlyArray<QuotaTokenRecordInput>;
  readonly sinceMs?: number | undefined;
  readonly untilMs?: number | undefined;
  readonly hasQuotaPool?: boolean | undefined;
  readonly accountMismatch?: boolean | undefined;
  readonly tokenRecordsMissing?: boolean | undefined;
}

export interface ResolvedQuotaTargetEfficiency {
  readonly environmentId: EnvironmentId;
  readonly scopeTargetKey: string;
  readonly accountLabel: string;
  readonly windowId: string;
  readonly entry: UsageQuotaWindowEfficiency;
}

export interface ResolvedQuotaModelEfficiency {
  readonly environmentId: EnvironmentId;
  readonly entry: UsageQuotaModelEfficiency;
}

function parseIsoEpochMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

function formatUtcIso(ms: number): string | null {
  const made = DateTime.make(ms);
  return made._tag === "Some" ? DateTime.formatIso(made.value) : null;
}

/**
 * Resolves exact half-open quota window boundaries `[windowStart, windowEnd)`.
 * Observed deltas use the snapshot instants; full cycles require a known reset and duration.
 */
export function resolveQuotaWindowBounds(
  input: ResolveQuotaWindowBoundsInput,
): ResolvedQuotaWindowBounds {
  if (input.mode === "observed") {
    const { start: windowStartMs, end: windowEndMs } = input;
    const windowStart = formatUtcIso(windowStartMs);
    const windowEnd = formatUtcIso(windowEndMs);
    if (!windowStart || !windowEnd || windowStartMs >= windowEndMs) {
      return { ok: false, reason: "window_unknown" };
    }
    return { ok: true, windowStartMs, windowEndMs, windowStart, windowEnd };
  }
  if (input.mode === "cycle") {
    if (input.completeness !== "complete") {
      return { ok: false, reason: "incomplete_history" };
    }
    const closedMs = parseIsoEpochMs(input.closedAt);
    if (closedMs === null) {
      return { ok: false, reason: "incomplete_history" };
    }
    const resetMs = parseIsoEpochMs(input.resetsAt);
    if (
      resetMs === null ||
      typeof input.windowDurationMins !== "number" ||
      !Number.isFinite(input.windowDurationMins) ||
      input.windowDurationMins <= 0
    ) {
      return { ok: false, reason: "window_unknown" };
    }
    const windowStartMs = resetMs - input.windowDurationMins * MINUTE_MS;
    const windowEndMs = Math.min(closedMs, resetMs);
    if (
      !Number.isFinite(windowStartMs) ||
      !Number.isFinite(windowEndMs) ||
      windowEndMs <= windowStartMs
    ) {
      return { ok: false, reason: "window_unknown" };
    }
    const windowStart = formatUtcIso(windowStartMs);
    const windowEnd = formatUtcIso(windowEndMs);
    if (windowStart === null || windowEnd === null) {
      return { ok: false, reason: "window_unknown" };
    }
    return { ok: true, windowStartMs, windowEndMs, windowStart, windowEnd };
  }

  if (!Number.isFinite(input.nowMs)) {
    return { ok: false, reason: "window_unknown" };
  }
  const resetMs = parseIsoEpochMs(input.resetsAt);
  if (
    resetMs === null ||
    typeof input.windowDurationMins !== "number" ||
    !Number.isFinite(input.windowDurationMins) ||
    input.windowDurationMins <= 0
  ) {
    return { ok: false, reason: "window_unknown" };
  }
  const windowStartMs = resetMs - input.windowDurationMins * MINUTE_MS;
  const windowEndMs = Math.min(input.nowMs, resetMs);
  if (
    !Number.isFinite(windowStartMs) ||
    !Number.isFinite(windowEndMs) ||
    windowEndMs <= windowStartMs
  ) {
    return { ok: false, reason: "window_unknown" };
  }
  const windowStart = formatUtcIso(windowStartMs);
  const windowEnd = formatUtcIso(windowEndMs);
  if (windowStart === null || windowEnd === null) {
    return { ok: false, reason: "window_unknown" };
  }
  return { ok: true, windowStartMs, windowEndMs, windowStart, windowEnd };
}

const claudeScopeToken = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "_");

/**
 * Matches a token record's `(provider, model)` against the quota window's pool/model scope.
 * Enforces provider equality, optional explicit `modelIds`/`providerIds` constraints, and
 * driver-specific pooled/scoped quota buckets.
 */
export function doesQuotaWindowMatchModel(
  scope: QuotaWindowScope,
  provider: UsageProviderKind,
  model: string,
  rateModel?: string,
): boolean {
  if (provider !== scope.provider) return false;
  const trimmedModel = model.trim();
  if (scope.modelIds !== undefined && !scope.modelIds.includes(trimmedModel)) {
    return false;
  }
  if (scope.providerIds !== undefined) {
    const slash = trimmedModel.indexOf("/");
    const modelProvider = slash > 0 ? trimmedModel.slice(0, slash) : trimmedModel;
    if (!scope.providerIds.includes(modelProvider)) {
      return false;
    }
  }
  switch (scope.driver) {
    case "claudeAgent": {
      const prefix = "seven_day_";
      if (!scope.windowId.startsWith(prefix)) return true;
      return claudeScopeToken(trimmedModel).includes(scope.windowId.slice(prefix.length));
    }
    case "cursor": {
      if (scope.windowId === "autoPercentUsed") {
        return /^(auto|default|grok|composer)/.test(trimmedModel);
      }
      if (scope.windowId === "apiPercentUsed") {
        return !/^(auto|default|grok|composer)/.test(trimmedModel);
      }
      return true;
    }
    case "antigravity": {
      const bare = trimmedModel.replace(/^[^/]+\//, "");
      if (scope.windowId.startsWith("gemini-")) {
        return bare.startsWith("gemini-");
      }
      if (scope.windowId.startsWith("3p-")) {
        return bare.startsWith("claude-") || bare.startsWith("gpt-");
      }
      return true;
    }
    case "opencode": {
      if (scope.windowId.startsWith("go_")) {
        return (
          trimmedModel.startsWith("opencode-go/") || rateModel?.startsWith("opencode_go/") === true
        );
      }
      return true;
    }
    default:
      return true;
  }
}

function pricedRecordCost(record: QuotaTokenRecordInput): number | null {
  return typeof record.costUsd === "number" &&
    Number.isFinite(record.costUsd) &&
    record.costUsd >= 0
    ? record.costUsd
    : null;
}

interface CostFields {
  readonly costUsd?: number;
  readonly costUsdPerPercent?: number;
  readonly costPartial?: boolean;
}

/**
 * Emits cost only from priced records. Unpriced usage is never reported as `$0`: when no
 * matched record is priced every field is omitted, and mixed coverage marks `costPartial`.
 */
function costFields(
  totalCostUsd: number,
  pricedRecordCount: number,
  unpricedRecordCount: number,
  percentUsed: number,
): CostFields {
  if (
    pricedRecordCount === 0 ||
    !Number.isFinite(totalCostUsd) ||
    totalCostUsd < 0 ||
    !Number.isFinite(percentUsed) ||
    percentUsed <= 0
  ) {
    return {};
  }
  return {
    costUsd: totalCostUsd,
    costUsdPerPercent: totalCostUsd / percentUsed,
    ...(unpricedRecordCount > 0 ? { costPartial: true } : {}),
  };
}

/**
 * Pure computation of estimated tokens consumed per 1% of quota for a single window or cycle.
 * Returns `{ kind: "unavailable", reason }` whenever cycle data is too noisy (< 1 pp), ambiguous,
 * incomplete, missing, or has 0 T3-recorded tokens for nonzero quota spend.
 */
export function computeQuotaTokenEfficiency(
  input: ComputeQuotaTokenEfficiencyInput,
): QuotaTokenEfficiency {
  const observed = input.bounds.mode === "observed";
  // An untouched live window (e.g. Antigravity 3p-5h at 0% with no resetsAt yet) is below the
  // minimum spend threshold rather than an unknown-boundary error.
  if (
    input.bounds.mode === "current" &&
    !input.bounds.resetsAt &&
    input.accountMismatch !== true &&
    input.tokenRecordsMissing !== true &&
    typeof input.usedPercent === "number" &&
    Number.isFinite(input.usedPercent) &&
    input.usedPercent < QUOTA_MIN_PERCENT_USED
  ) {
    return { kind: "unavailable", reason: "below_min_percent" };
  }
  const bounds = resolveQuotaWindowBounds(input.bounds);
  if (!bounds.ok) {
    return { kind: "unavailable", reason: bounds.reason };
  }
  if (input.accountMismatch === true) {
    return { kind: "unavailable", reason: "account_mismatch" };
  }
  if (input.tokenRecordsMissing === true) {
    return { kind: "unavailable", reason: "tokens_missing" };
  }
  if (
    typeof input.usedPercent !== "number" ||
    !Number.isFinite(input.usedPercent) ||
    (observed ? input.usedPercent <= 0 : input.usedPercent < QUOTA_MIN_PERCENT_USED)
  ) {
    return { kind: "unavailable", reason: "below_min_percent" };
  }

  const percentUsed = observed ? input.usedPercent : Math.min(100, input.usedPercent);
  let tokens = 0;
  let sawUnknownTokens = input.hasUnknownTokenRecords === true;
  let totalCostUsd = 0;
  let pricedRecordCount = 0;
  let unpricedRecordCount = 0;

  for (const record of input.records) {
    if (
      !Number.isFinite(record.timestampMs) ||
      record.timestampMs < bounds.windowStartMs ||
      record.timestampMs >= bounds.windowEndMs
    ) {
      continue;
    }
    if (
      input.accountId !== undefined &&
      record.accountId !== undefined &&
      record.accountId !== input.accountId
    ) {
      continue;
    }
    if (!doesQuotaWindowMatchModel(input.scope, record.provider, record.model, record.rateModel)) {
      continue;
    }
    if (
      record.tokensUnknown === true ||
      typeof record.tokens !== "number" ||
      !Number.isFinite(record.tokens) ||
      record.tokens < 0
    ) {
      sawUnknownTokens = true;
      continue;
    }
    tokens += record.tokens;
    const cost = pricedRecordCost(record);
    if (cost === null) {
      unpricedRecordCount += 1;
    } else {
      totalCostUsd += cost;
      pricedRecordCount += 1;
    }
  }

  if (sawUnknownTokens) {
    return { kind: "unavailable", reason: "tokens_missing" };
  }
  if (!Number.isFinite(tokens) || tokens <= 0) {
    return { kind: "unavailable", reason: "usage_outside_t3" };
  }

  const tokensPerPercent = tokens / percentUsed;
  if (!Number.isFinite(tokensPerPercent) || tokensPerPercent <= 0) {
    return { kind: "unavailable", reason: "tokens_missing" };
  }

  return {
    kind: "estimate",
    tokensPerPercent,
    tokens,
    percentUsed,
    windowStart: bounds.windowStart,
    windowEnd: bounds.windowEnd,
    ...costFields(totalCostUsd, pricedRecordCount, unpricedRecordCount, percentUsed),
  };
}

const EFFICIENCY_FORMATTERS = new Map<string, Intl.NumberFormat>();

function oneDecimalFormatter(locale: string | undefined): Intl.NumberFormat {
  const resolved = locale === undefined || locale === "en" ? "en-US" : locale;
  const cached = EFFICIENCY_FORMATTERS.get(resolved);
  if (cached !== undefined) return cached;
  const created = new Intl.NumberFormat(resolved, {
    minimumFractionDigits: 0,
    maximumFractionDigits: 1,
    useGrouping: false,
  });
  if (EFFICIENCY_FORMATTERS.size >= 16) EFFICIENCY_FORMATTERS.clear();
  EFFICIENCY_FORMATTERS.set(resolved, created);
  return created;
}

function formatRoundedTenth(scaled: number, locale?: string): string {
  const rounded = Math.round(scaled * 10) / 10;
  return oneDecimalFormatter(locale).format(rounded);
}

/**
 * Formats positive `tokensPerPercent` as `~<value><M|K|B> tokens / <1%|100%>`.
 * `per_100_percent` restates the same estimate over the whole window (×100) and uses `B`
 * at 1e9 scaled tokens so a large per-window figure reads `2.3B` rather than `2300M`.
 * Guarantees `0`, `Infinity`, and `NaN` are never returned.
 */
export function formatQuotaTokensPerPercent(
  tokensPerPercent: number,
  locale?: string,
  scale: UsageQuotaEfficiencyScale = DEFAULT_USAGE_QUOTA_EFFICIENCY_SCALE,
): FormattedQuotaTokensPerPercent | null {
  if (
    typeof tokensPerPercent !== "number" ||
    !Number.isFinite(tokensPerPercent) ||
    tokensPerPercent <= 0
  ) {
    return null;
  }
  const scaledTokens =
    scale === "per_100_percent" ? tokensPerPercent * QUOTA_HUNDRED_PERCENT : tokensPerPercent;
  if (!Number.isFinite(scaledTokens) || scaledTokens <= 0) return null;
  const percentLabel = scale === "per_100_percent" ? "100%" : "1%";
  if (scaledTokens >= QUOTA_BILLION_TOKENS) {
    const scaledB = scaledTokens / QUOTA_BILLION_TOKENS;
    const roundedB = Math.max(0.1, Math.round(scaledB * 10) / 10);
    const value = oneDecimalFormatter(locale).format(roundedB);
    return { value, unit: "B", text: `~${value}B tokens / ${percentLabel}` };
  }
  const scaledK = scaledTokens / QUOTA_THOUSAND_TOKENS;
  const useMillion =
    scaledTokens >= QUOTA_MILLION_UNIT_THRESHOLD || Math.round(scaledK * 10) / 10 >= 100;
  if (useMillion) {
    const scaledM = scaledTokens / QUOTA_MILLION_TOKENS;
    const roundedM = Math.max(0.1, Math.round(scaledM * 10) / 10);
    const value = oneDecimalFormatter(locale).format(roundedM);
    return { value, unit: "M", text: `~${value}M tokens / ${percentLabel}` };
  }
  const roundedK = Math.round(scaledK * 10) / 10;
  if (roundedK < 0.1) {
    const floorValue = oneDecimalFormatter(locale).format(0.1);
    return {
      value: `<${floorValue}`,
      unit: "K",
      text: `~<${floorValue}K tokens / ${percentLabel}`,
    };
  }
  const value = formatRoundedTenth(scaledK, locale);
  return { value, unit: "K", text: `~${value}K tokens / ${percentLabel}` };
}

const MINUTES_PER_DAY = 24 * 60;
const SUBSCRIPTION_WEEKLY_MIN_MINUTES = 5 * MINUTES_PER_DAY;
const SUBSCRIPTION_MONTHLY_MIN_MINUTES = 25 * MINUTES_PER_DAY;

/** USD/month prices for plans that are unambiguous from the reported plan string alone. */
const SUBSCRIPTION_PLAN_PRICES_USD: Readonly<
  Record<string, ReadonlyArray<{ readonly match: string; readonly monthlyUsd: number }>>
> = {
  antigravity: [
    { match: "ultra", monthlyUsd: 250 },
    { match: "pro", monthlyUsd: 20 },
  ],
  codex: [
    { match: "pro", monthlyUsd: 200 },
    { match: "plus", monthlyUsd: 20 },
    { match: "team", monthlyUsd: 30 },
    { match: "business", monthlyUsd: 30 },
    { match: "go", monthlyUsd: 8 },
  ],
  claude: [
    { match: "max 20x", monthlyUsd: 200 },
    { match: "max", monthlyUsd: 100 },
    { match: "pro", monthlyUsd: 20 },
  ],
  cursor: [
    { match: "ultra", monthlyUsd: 200 },
    { match: "pro plus", monthlyUsd: 60 },
    { match: "pro", monthlyUsd: 20 },
  ],
};

const SUBSCRIPTION_PROVIDER_ALIASES: Readonly<Record<string, string>> = {
  claudeagent: "claude",
  "claude-agent": "claude",
  "claude-code": "claude",
  "codex-cli": "codex",
  "cursor-cli": "cursor",
  "antigravity-cli": "antigravity",
};

/** @public */
export interface SubscriptionPriceResolution {
  readonly monthlyUsd: number;
  readonly source: "override" | "auto";
  readonly planLabel: string | null;
}

function normalizeSubscriptionProvider(provider: string): string {
  const key = provider.trim().toLowerCase();
  return SUBSCRIPTION_PROVIDER_ALIASES[key] ?? key;
}

/** Lowercases the plan and normalizes `Pro+`, `Max_20x`, `Pro-Plus` to one spaced form. */
function normalizeSubscriptionPlan(plan: string | null | undefined): string | null {
  if (typeof plan !== "string") return null;
  const trimmed = plan.trim();
  if (trimmed.length === 0) return null;
  return trimmed.toLowerCase().replace(/\+/g, " plus ").replace(/[_-]+/g, " ").replace(/\s+/g, " ");
}

function isValidSubscriptionPriceUsd(value: number | undefined): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= MIN_USAGE_SUBSCRIPTION_PRICE_USD &&
    value <= MAX_USAGE_SUBSCRIPTION_PRICE_USD
  );
}

/**
 * Resolves the flat subscription price per month: an explicit per-provider override wins, then an
 * unambiguous plan match. Unknown plans return null so a price is never fabricated.
 * @public
 */
export function resolveSubscriptionMonthlyPriceUsd(input: {
  readonly provider: string;
  readonly plan?: string | null | undefined;
  readonly overrides?: Readonly<Record<string, number>> | undefined;
}): SubscriptionPriceResolution | null {
  const trimmedPlan = typeof input.plan === "string" ? input.plan.trim() : "";
  const planLabel = trimmedPlan.length === 0 ? null : trimmedPlan;
  const override = input.overrides?.[input.provider];
  if (isValidSubscriptionPriceUsd(override)) {
    return { monthlyUsd: override, source: "override", planLabel };
  }
  const plan = normalizeSubscriptionPlan(input.plan);
  if (plan === null) return null;
  const prices = SUBSCRIPTION_PLAN_PRICES_USD[normalizeSubscriptionProvider(input.provider)];
  if (prices === undefined) return null;
  for (const entry of prices) {
    if (plan.includes(entry.match)) {
      return { monthlyUsd: entry.monthlyUsd, source: "auto", planLabel };
    }
  }
  return null;
}

/** @public */
export interface SubscriptionWindowCost {
  readonly monthlyUsd: number;
  readonly periodKind: "monthly" | "weekly";
  readonly divisorLabel: "monthly" | "weekly";
  readonly windowBudgetUsd: number;
  readonly costUsdAtScale: number;
  readonly costIdrAtScale: number;
  readonly spentUsd: number;
  readonly spentIdr: number;
}

export function subscriptionWindowKind(
  kind: string | null | undefined,
  durationMins = 0,
): "monthly" | "weekly" | null {
  if (kind === "monthly" || durationMins >= SUBSCRIPTION_MONTHLY_MIN_MINUTES) return "monthly";
  if (kind === "weekly" || durationMins >= SUBSCRIPTION_WEEKLY_MIN_MINUTES) return "weekly";
  return null;
}

/**
 * Prorates a flat monthly subscription over the quota window that percentUsed belongs to.
 * A window shorter than 5 days is a burst cap inside the paid cycle, not an extra charge, so it
 * returns null and the readout must not invent a per-window price.
 * @public
 */
export function computeSubscriptionWindowCost(input: {
  readonly monthlyUsd: number;
  readonly windowKind?: string | null | undefined;
  readonly windowDurationMins?: number | null | undefined;
  readonly percentUsed: number;
  readonly scale: UsageQuotaEfficiencyScale;
  readonly usdToIdrRate: number;
}): SubscriptionWindowCost | null {
  if (!Number.isFinite(input.monthlyUsd) || input.monthlyUsd <= 0) return null;
  if (!Number.isFinite(input.usdToIdrRate) || input.usdToIdrRate <= 0) return null;
  const durationMins =
    typeof input.windowDurationMins === "number" && Number.isFinite(input.windowDurationMins)
      ? input.windowDurationMins
      : 0;
  const periodKind = subscriptionWindowKind(input.windowKind, durationMins);
  if (!periodKind) return null;
  const windowBudgetUsd = periodKind === "monthly" ? input.monthlyUsd : input.monthlyUsd / 4;
  const costUsdAtScale =
    input.scale === "per_100_percent" ? windowBudgetUsd : windowBudgetUsd / 100;
  const clampedPercent = Number.isFinite(input.percentUsed)
    ? Math.max(0, Math.min(100, input.percentUsed))
    : 0;
  const spentUsd = windowBudgetUsd * (clampedPercent / 100);
  return {
    monthlyUsd: input.monthlyUsd,
    periodKind,
    divisorLabel: periodKind,
    windowBudgetUsd,
    costUsdAtScale,
    costIdrAtScale: costUsdAtScale * input.usdToIdrRate,
    spentUsd,
    spentIdr: spentUsd * input.usdToIdrRate,
  };
}

/**
 * Resolves live `UsageQuotaWindowEfficiency` entries matching the given account/window targets
 * from per-environment `UsageQuotaHistory` payloads. Keeps distinct accounts separate.
 */
export function selectWindowTokenEfficiencies(
  targets: ReadonlyArray<QuotaEfficiencyTargetLookup>,
  quotaHistoryByEnvironment: ReadonlyMap<
    EnvironmentId,
    { readonly history: UsageQuotaHistory | null }
  >,
): ReadonlyArray<ResolvedQuotaTargetEfficiency> {
  const resolved: ResolvedQuotaTargetEfficiency[] = [];
  const seen = new Set<string>();
  for (const target of targets) {
    const dedupeKey = `${target.environmentId}\0${target.scopeTargetKey}\0${target.windowId}`;
    if (seen.has(dedupeKey)) continue;
    const history = quotaHistoryByEnvironment.get(target.environmentId)?.history ?? null;
    if (history === null || history.windowEfficiencies === undefined) continue;
    const match = history.windowEfficiencies.find(
      (entry) =>
        entry.scopeTargetKey === target.scopeTargetKey && entry.windowId === target.windowId,
    );
    if (match === undefined) continue;
    seen.add(dedupeKey);
    resolved.push({
      environmentId: target.environmentId,
      scopeTargetKey: target.scopeTargetKey,
      accountLabel: target.accountLabel,
      windowId: target.windowId,
      entry: match,
    });
  }
  return resolved;
}

/**
 * Compares the current token-per-1% efficiency estimate against a previous completed cycle's
 * estimate (or another period's model estimate). Enforces scope/account isolation and exact
 * antisymmetric deltas (`compare(a, b).absoluteChange === -compare(b, a).absoluteChange`).
 */
export function compareQuotaTokenEfficiency(
  current: QuotaTokenEfficiency | QuotaModelTokenEfficiency | null | undefined,
  previous: QuotaTokenEfficiency | QuotaModelTokenEfficiency | null | undefined,
  options?: CompareQuotaTokenEfficiencyOptions,
): QuotaTokenEfficiencyComparison {
  const currentCtx = options?.currentContext;
  const previousCtx = options?.previousContext;
  if (currentCtx !== undefined && previousCtx !== undefined) {
    if (
      currentCtx.scopeTargetKey !== previousCtx.scopeTargetKey ||
      currentCtx.windowId !== previousCtx.windowId ||
      (currentCtx.driver !== undefined &&
        previousCtx.driver !== undefined &&
        currentCtx.driver !== previousCtx.driver)
    ) {
      return { kind: "not_comparable", reason: "scope_mismatch" };
    }
    if (
      currentCtx.accountScopeKey != null &&
      previousCtx.accountScopeKey != null &&
      currentCtx.accountScopeKey !== previousCtx.accountScopeKey
    ) {
      return { kind: "not_comparable", reason: "account_mismatch" };
    }
  }

  if (previous === null || previous === undefined) {
    return { kind: "not_comparable", reason: "no_previous_cycle" };
  }
  if (
    options?.previousClosed === false ||
    (options?.previousCompleteness !== undefined && options.previousCompleteness !== "complete")
  ) {
    return { kind: "not_comparable", reason: "incomplete_previous_cycle" };
  }
  if (current === null || current === undefined) {
    return { kind: "not_comparable", reason: "tokens_missing" };
  }
  if (current.kind === "unavailable") {
    return {
      kind: "not_comparable",
      reason: current.reason satisfies QuotaTokenEfficiencyNotComparableReason,
    };
  }
  if (previous.kind === "unavailable") {
    const mappedReason: QuotaTokenEfficiencyNotComparableReason =
      previous.reason === "incomplete_history" ? "incomplete_previous_cycle" : previous.reason;
    return { kind: "not_comparable", reason: mappedReason };
  }
  if (
    !Number.isFinite(current.tokensPerPercent) ||
    current.tokensPerPercent <= 0 ||
    !Number.isFinite(previous.tokensPerPercent) ||
    previous.tokensPerPercent <= 0
  ) {
    return { kind: "not_comparable", reason: "tokens_missing" };
  }

  const absoluteChange = current.tokensPerPercent - previous.tokensPerPercent;
  const rawPct =
    ((current.tokensPerPercent - previous.tokensPerPercent) / previous.tokensPerPercent) * 100;
  const percentChange = Number.isFinite(rawPct) ? rawPct : null;
  const direction = absoluteChange > 0 ? "up" : absoluteChange < 0 ? "down" : "flat";

  return {
    kind: "comparison",
    currentTokensPerPercent: current.tokensPerPercent,
    previousTokensPerPercent: previous.tokensPerPercent,
    absoluteChange,
    percentChange,
    direction,
    partial: options?.partial === true,
  };
}

/**
 * Pure per-model token efficiency attribution using consecutive rising quota snapshots.
 * Includes an interval `[t0, t1)` only when `model` accounts for `>= 90%` of T3-recorded pool
 * tokens in that interval (`modelTokens * 10 >= poolTokens * 9`). Never proportionally splits a
 * shared pool's percentage delta across models.
 */
export function computeModelQuotaTokenEfficiency(
  input: ComputeModelQuotaTokenEfficiencyInput,
): QuotaModelTokenEfficiency {
  if (input.hasQuotaPool === false) {
    return { kind: "unavailable", reason: "no_quota_pool" };
  }
  if (input.accountMismatch === true) {
    return { kind: "unavailable", reason: "account_mismatch" };
  }
  if (input.tokenRecordsMissing === true) {
    return { kind: "unavailable", reason: "tokens_missing" };
  }

  const targetModel = input.model.trim();
  if (targetModel.length === 0) {
    return { kind: "unavailable", reason: "not_enough_history" };
  }
  const sinceMs =
    input.sinceMs !== undefined && Number.isFinite(input.sinceMs) ? input.sinceMs : -Infinity;
  const untilMs =
    input.untilMs !== undefined && Number.isFinite(input.untilMs) ? input.untilMs : Infinity;
  if (untilMs <= sinceMs) {
    return { kind: "unavailable", reason: "not_enough_history" };
  }

  const validSnapshots = input.snapshots
    .filter(
      (snap) =>
        Number.isFinite(snap.observedAtMs) &&
        Number.isFinite(snap.usedPercent) &&
        snap.observedAtMs >= sinceMs &&
        snap.observedAtMs <= untilMs,
    )
    .sort((a, b) => a.observedAtMs - b.observedAtMs || a.cycleId - b.cycleId);

  if (validSnapshots.length < 2) {
    return { kind: "unavailable", reason: "not_enough_history" };
  }

  const poolRecords = input.records
    .filter(
      (record) =>
        Number.isFinite(record.timestampMs) &&
        record.timestampMs >= sinceMs &&
        record.timestampMs < untilMs &&
        doesQuotaWindowMatchModel(input.scope, record.provider, record.model, record.rateModel),
    )
    .sort((a, b) => a.timestampMs - b.timestampMs);

  let recordIdx = 0;
  let pureTokens = 0;
  let purePp = 0;
  let pureIntervals = 0;
  let totalIntervals = 0;
  let pureCostUsd = 0;
  let purePricedRecordCount = 0;
  let pureUnpricedRecordCount = 0;
  let sawMixedInterval = false;
  let sawUnknownInterval = false;

  for (let i = 0; i < validSnapshots.length - 1; i++) {
    const prev = validSnapshots[i]!;
    const next = validSnapshots[i + 1]!;
    if (next.observedAtMs <= prev.observedAtMs) continue;
    if (next.cycleId !== prev.cycleId || next.accountScopeKey !== prev.accountScopeKey) continue;
    if (
      prev.usedPercent > 0 &&
      prev.resetsAtMs != null &&
      next.resetsAtMs != null &&
      Math.abs(next.resetsAtMs - prev.resetsAtMs) > 5 * MINUTE_MS
    ) {
      continue;
    }

    const prevPct = Math.min(100, Math.max(0, prev.usedPercent));
    const nextPct = Math.min(100, Math.max(0, next.usedPercent));
    const deltaPp = nextPct - prevPct;
    if (deltaPp <= 0) continue;

    while (
      recordIdx < poolRecords.length &&
      poolRecords[recordIdx]!.timestampMs < prev.observedAtMs
    ) {
      recordIdx += 1;
    }

    let j = recordIdx;
    let poolTokens = 0;
    let modelTokens = 0;
    let intervalCostUsd = 0;
    let intervalPricedRecordCount = 0;
    let intervalUnpricedRecordCount = 0;
    let intervalUnknown = false;

    while (j < poolRecords.length && poolRecords[j]!.timestampMs < next.observedAtMs) {
      const record = poolRecords[j]!;
      j += 1;
      if (
        record.tokensUnknown === true ||
        typeof record.tokens !== "number" ||
        !Number.isFinite(record.tokens) ||
        record.tokens < 0
      ) {
        intervalUnknown = true;
        continue;
      }
      poolTokens += record.tokens;
      if (record.model.trim() === targetModel) {
        modelTokens += record.tokens;
        const cost = pricedRecordCost(record);
        if (cost === null) {
          intervalUnpricedRecordCount += 1;
        } else {
          intervalCostUsd += cost;
          intervalPricedRecordCount += 1;
        }
      }
    }
    recordIdx = j;

    if (intervalUnknown) {
      sawUnknownInterval = true;
      continue;
    }
    if (modelTokens <= 0 || poolTokens <= 0) continue;

    totalIntervals += 1;
    // Exact >= 90% dominance check (`modelTokens / poolTokens >= 0.9`) without float rounding drift.
    if (modelTokens * 10 >= poolTokens * 9) {
      pureIntervals += 1;
      pureTokens += modelTokens;
      purePp += deltaPp;
      pureCostUsd += intervalCostUsd;
      purePricedRecordCount += intervalPricedRecordCount;
      pureUnpricedRecordCount += intervalUnpricedRecordCount;
    } else {
      sawMixedInterval = true;
    }
  }

  if (purePp >= QUOTA_MIN_PERCENT_USED && pureTokens > 0) {
    const tokensPerPercent = pureTokens / purePp;
    if (Number.isFinite(tokensPerPercent) && tokensPerPercent > 0) {
      return {
        kind: "estimate",
        tokensPerPercent,
        tokens: pureTokens,
        percentUsed: purePp,
        pureIntervals,
        totalIntervals,
        ...costFields(pureCostUsd, purePricedRecordCount, pureUnpricedRecordCount, purePp),
      };
    }
  }

  if (sawMixedInterval) {
    return { kind: "unavailable", reason: "mixed_usage" };
  }
  if (sawUnknownInterval) {
    return { kind: "unavailable", reason: "tokens_missing" };
  }
  return { kind: "unavailable", reason: "not_enough_history" };
}

/**
 * Selects all live quota window efficiencies belonging to `provider` from loaded per-environment
 * `UsageQuotaHistory` payloads, isolating distinct accounts and pools.
 */
export function selectProviderWindowEfficiencies(
  provider: UsageProviderKind,
  quotaHistoryByEnvironment: ReadonlyMap<
    EnvironmentId,
    { readonly history: UsageQuotaHistory | null }
  >,
): ReadonlyArray<{
  readonly environmentId: EnvironmentId;
  readonly entry: UsageQuotaWindowEfficiency;
}> {
  const results: Array<{
    readonly environmentId: EnvironmentId;
    readonly entry: UsageQuotaWindowEfficiency;
  }> = [];
  const seen = new Set<string>();
  for (const [environmentId, state] of quotaHistoryByEnvironment) {
    const windows = state.history?.windowEfficiencies ?? [];
    for (const entry of windows) {
      if (usageProviderForDriver(entry.driver) !== provider) continue;
      const key = `${environmentId}\0${entry.scopeTargetKey}\0${entry.windowId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({ environmentId, entry });
    }
  }
  return results;
}

/**
 * Resolves per-model token efficiencies matching `(provider, model)` across loaded environments.
 */
export function selectModelTokenEfficiency(
  provider: UsageProviderKind,
  model: string,
  quotaHistoryByEnvironment: ReadonlyMap<
    EnvironmentId,
    { readonly history: UsageQuotaHistory | null }
  >,
): ReadonlyArray<ResolvedQuotaModelEfficiency> {
  const targetModel = model.trim();
  const matches: ResolvedQuotaModelEfficiency[] = [];
  for (const [environmentId, state] of quotaHistoryByEnvironment) {
    const entries = state.history?.modelEfficiencies ?? [];
    const match = entries.find(
      (entry) => entry.provider === provider && entry.model.trim() === targetModel,
    );
    if (match !== undefined) {
      matches.push({ environmentId, entry: match });
    }
  }
  return matches;
}
