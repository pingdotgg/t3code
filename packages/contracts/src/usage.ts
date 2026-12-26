import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  IsoDateTime,
  NonBlankString,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { ServerProviderUsageWindow } from "./providerUsageLimits.ts";

/** Bump for incompatible UsageSummary changes; skipped unknown array variants need no bump. */
export const USAGE_CONTRACT_VERSION = 6 as const;

export const USAGE_MERGE_COMPATIBLE_SINCE = 4 as const;

export const UsageProviderKind = Schema.Literals([
  "claude",
  "codex",
  "grok",
  "cursor",
  "opencode",
  "antigravity",
  "pi",
  "muse",
  "githubCopilot",
]);
export type UsageProviderKind = typeof UsageProviderKind.Type;

/** Import fallbacks are reporting labels, never provider drivers. */
export const UsageReportingKind = Schema.Literals([
  ...UsageProviderKind.literals,
  "omp",
  "9router",
]);
export type UsageReportingKind = typeof UsageReportingKind.Type;

const USAGE_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const UsageDay = TrimmedNonEmptyString.check(Schema.isPattern(USAGE_DAY_PATTERN)).pipe(
  Schema.brand("UsageDay"),
);
export type UsageDay = typeof UsageDay.Type;

export const UsageResolution = Schema.Literals(["day", "hour"]);
export type UsageResolution = typeof UsageResolution.Type;

export const UsageCostSource = Schema.Literals(["providerReported", "modelPriced", "unpriced"]);
export type UsageCostSource = typeof UsageCostSource.Type;

/** Sum uncached input, cache reads, and cache writes for input totals; reasoning is already included in output. */
export const UsageTokenTotals = Schema.Struct({
  uncachedInputTokens: NonNegativeInt,
  cachedInputTokens: NonNegativeInt,
  cacheCreationTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  reasoningTokens: NonNegativeInt,
});
export type UsageTokenTotals = typeof UsageTokenTotals.Type;

export const UsageCategoryCost = Schema.Struct({
  input: Schema.Number,
  cacheRead: Schema.Number,
  cacheWrite: Schema.Number,
  output: Schema.Number,
});
export type UsageCategoryCost = typeof UsageCategoryCost.Type;

export const UsageBucket = Schema.Struct({
  day: UsageDay,
  hourStart: Schema.optional(TrimmedNonEmptyString),
  provider: UsageProviderKind,
  model: TrimmedNonEmptyString,
  sourcePath: Schema.optional(NonBlankString),
  totals: UsageTokenTotals,
  costUsd: Schema.Number,
  /** The part of `costUsd` from sessions T3 Code is known to have run. Absent when there is none. */
  t3CostUsd: Schema.optional(Schema.Number),
  cacheSavingsUsd: Schema.Number,
  /** Cached input with a known rate, even when the provider supplies the total. Absent on older servers. */
  pricedCachedInputTokens: Schema.optional(NonNegativeInt),
  categoryCostUsd: Schema.optional(UsageCategoryCost),
  fastCostUsd: Schema.optional(Schema.Number),
  ultrafastCostUsd: Schema.optional(Schema.Number),
  speedPremiumUsd: Schema.optional(Schema.Number),
  costSource: UsageCostSource,
  records: NonNegativeInt,
  unpricedRecords: NonNegativeInt,
  /** Absent from older servers; merges then estimate it from the unpriced record share. */
  unpricedTokens: Schema.optional(NonNegativeInt),
  sessions: NonNegativeInt,
});
export type UsageBucket = typeof UsageBucket.Type;

export const UsageSourceFingerprint = Schema.Struct({
  hostId: TrimmedNonEmptyString,
  provider: UsageProviderKind,
  resolvedHomePath: NonBlankString,
  /** Transcript directory device:inode distinguishes machines sharing a hostname and home path. */
  volumeId: Schema.String,
  /**
   * Opaque identity of a directory that the Windows server of a desktop install
   * reads natively and its managed WSL server reads through a drvfs mount. Path
   * and `volumeId` differ between the two sides, so clients treat sources with
   * an equal value as one directory in addition to the fields above.
   */
  physicalSourceId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type UsageSourceFingerprint = typeof UsageSourceFingerprint.Type;

export const UsageSourceStatus = Schema.Literals(["ok", "missing", "partial", "failed"]);
export type UsageSourceStatus = typeof UsageSourceStatus.Type;

export const UsageSource = Schema.Struct({
  fingerprint: UsageSourceFingerprint,
  status: UsageSourceStatus,
  scannedFiles: NonNegativeInt,
  skippedFiles: NonNegativeInt,
  malformedRecords: NonNegativeInt,
  /** Total this count; bucket counts double-count sessions spanning days or models. */
  distinctSessions: NonNegativeInt,
  message: Schema.NullOr(TrimmedNonEmptyString),
  /** Cached response during refresh; repeat with awaitRefresh for fresh data. */
  refreshing: Schema.optionalKey(Schema.Literal(true)),
});
export type UsageSource = typeof UsageSource.Type;

export const UsageReportingBucket = Schema.Struct({
  ...UsageBucket.fields,
  provider: UsageReportingKind,
});
export type UsageReportingBucket = typeof UsageReportingBucket.Type;

export const UsageReportingSourceFingerprint = Schema.Struct({
  ...UsageSourceFingerprint.fields,
  provider: UsageReportingKind,
});
export type UsageReportingSourceFingerprint = typeof UsageReportingSourceFingerprint.Type;

export const UsageReportingSource = Schema.Struct({
  ...UsageSource.fields,
  fingerprint: UsageReportingSourceFingerprint,
});
export type UsageReportingSource = typeof UsageReportingSource.Type;

export const UsagePricingStatus = Schema.Literals(["fresh", "cached", "unavailable"]);
export type UsagePricingStatus = typeof UsagePricingStatus.Type;

export const UsagePricing = Schema.Struct({
  status: UsagePricingStatus,
  source: TrimmedNonEmptyString,
  fetchedAt: Schema.NullOr(Schema.String),
  knownModels: NonNegativeInt,
});
export type UsagePricing = typeof UsagePricing.Type;

/**
 * Matches a provider's original model ID, before usage model aliases apply. Omit provider to
 * match any; a string provider lets older clients carry selectors for providers they lack.
 */
export const UsageModelSelector = Schema.Struct({
  provider: Schema.optional(TrimmedNonEmptyString),
  model: TrimmedNonEmptyString,
});
export type UsageModelSelector = typeof UsageModelSelector.Type;

/** Keeps records matching `include` (all when omitted) and not matching `exclude`. */
export const UsageModelFilter = Schema.Struct({
  include: Schema.optional(Schema.Array(UsageModelSelector)),
  exclude: Schema.optional(Schema.Array(UsageModelSelector)),
});
export type UsageModelFilter = typeof UsageModelFilter.Type;

export const UsageSummaryInput = Schema.Struct({
  sinceDay: UsageDay,
  untilDay: UsageDay,
  /** IANA bucketing zone; offsets fail across DST boundaries. */
  timeZone: TrimmedNonEmptyString,
  resolution: Schema.optional(UsageResolution),
  sinceTime: Schema.optional(TrimmedNonEmptyString),
  untilTime: Schema.optional(TrimmedNonEmptyString),
  awaitRefresh: Schema.optional(Schema.Boolean),
  /** Accept an immediate answer from the last scan; its sources are marked refreshing. */
  provisional: Schema.optional(Schema.Boolean),
  /** Reuse a completed scan covering this window when it finished within this many milliseconds. */
  maxStaleMs: Schema.optional(NonNegativeInt),
  modelFilter: Schema.optional(UsageModelFilter),
  /** Revision from a previous summary; when matched, the server omits `buckets` and sets `notModified`. */
  ifRevision: Schema.optional(TrimmedNonEmptyString),
});
export type UsageSummaryInput = typeof UsageSummaryInput.Type;

/** An enabled provider whose usage files T3 has not been allowed to read yet. Nothing was read. */
export const UsageAccessRequest = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  provider: UsageProviderKind,
  /** Folders a grant would let T3 read; empty when finding them would itself read the provider. */
  paths: Schema.Array(TrimmedNonEmptyString),
});
export type UsageAccessRequest = typeof UsageAccessRequest.Type;

export const UsageSummary = Schema.Struct({
  contractVersion: Schema.Number,
  readAt: Schema.String,
  timeZone: TrimmedNonEmptyString,
  sinceDay: UsageDay,
  untilDay: UsageDay,
  buckets: ForwardCompatibleArray(UsageBucket),
  sources: ForwardCompatibleArray(UsageSource),
  importedBuckets: Schema.optional(ForwardCompatibleArray(UsageReportingBucket)),
  importedSources: Schema.optional(ForwardCompatibleArray(UsageReportingSource)),
  pricing: UsagePricing,
  scanDurationMs: NonNegativeInt,
  /** The filter the server applied; absent means unfiltered, including servers that predate filters. */
  modelFilter: Schema.optional(UsageModelFilter),
  /** Absent from servers that read every provider without asking. */
  accessRequests: Schema.optional(ForwardCompatibleArray(UsageAccessRequest)),
  /** Content digest of this summary's bucket payload for conditional `ifRevision` re-reads. */
  revision: Schema.optional(TrimmedNonEmptyString),
  /** True when `ifRevision` matched `revision`; `buckets` is empty and the caller reuses cached buckets. */
  notModified: Schema.optional(Schema.Literal(true)),
});
export type UsageSummary = typeof UsageSummary.Type;

export class UsageReadError extends Schema.TaggedError<UsageReadError>()("UsageReadError", {
  reason: Schema.Literals(["scanFailed", "invalidWindow"]),
  detail: TrimmedNonEmptyString,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Usage read failed (${this.reason}): ${this.detail}`;
  }
}

export const UsageQuotaSourceKind = Schema.Literals(["provider", "usageLimitSource"]);
export type UsageQuotaSourceKind = typeof UsageQuotaSourceKind.Type;

export const UsageQuotaCycleCompleteness = Schema.Literals(["complete", "partial"]);
export type UsageQuotaCycleCompleteness = typeof UsageQuotaCycleCompleteness.Type;

export const UsageQuotaObservationBadgeKind = Schema.Literals(["atReset", "lastObserved"]);
export type UsageQuotaObservationBadgeKind = typeof UsageQuotaObservationBadgeKind.Type;

export const UsageQuotaCapacityStatus = Schema.Literal("unavailable");
export type UsageQuotaCapacityStatus = typeof UsageQuotaCapacityStatus.Type;

export const QuotaTokenEfficiencyUnavailableReason = Schema.Literals([
  "below_min_percent",
  "window_unknown",
  "incomplete_history",
  "tokens_missing",
  "account_mismatch",
  "usage_outside_t3",
]);
export type QuotaTokenEfficiencyUnavailableReason =
  typeof QuotaTokenEfficiencyUnavailableReason.Type;

export const QuotaTokenEfficiencyEstimate = Schema.Struct({
  kind: Schema.Literal("estimate"),
  tokensPerPercent: Schema.Finite.check(Schema.isGreaterThan(0)),
  tokens: Schema.Finite.check(Schema.isGreaterThan(0)),
  percentUsed: Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
  windowStart: IsoDateTime,
  windowEnd: IsoDateTime,
  /** API-equivalent USD recorded by T3 for the matched records in this window. */
  costUsd: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  /** `costUsd / percentUsed`; the same `$` cost restated per 1% of quota. */
  costUsdPerPercent: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  /** True when some matched records had unknown pricing, so the cost covers only priced records. */
  costPartial: Schema.optional(Schema.Boolean),
});
export type QuotaTokenEfficiencyEstimate = typeof QuotaTokenEfficiencyEstimate.Type;

export const QuotaTokenEfficiencyUnavailable = Schema.Struct({
  kind: Schema.Literal("unavailable"),
  reason: QuotaTokenEfficiencyUnavailableReason,
});
export type QuotaTokenEfficiencyUnavailable = typeof QuotaTokenEfficiencyUnavailable.Type;

export const QuotaTokenEfficiency = Schema.Union([
  QuotaTokenEfficiencyEstimate,
  QuotaTokenEfficiencyUnavailable,
]);
export type QuotaTokenEfficiency = typeof QuotaTokenEfficiency.Type;

export const QuotaTokenEfficiencyNotComparableReason = Schema.Literals([
  "no_previous_cycle",
  "incomplete_previous_cycle",
  "account_mismatch",
  "scope_mismatch",
  "below_min_percent",
  "window_unknown",
  "incomplete_history",
  "tokens_missing",
  "usage_outside_t3",
  "mixed_usage",
  "not_enough_history",
  "no_quota_pool",
]);
export type QuotaTokenEfficiencyNotComparableReason =
  typeof QuotaTokenEfficiencyNotComparableReason.Type;

export const QuotaTokenEfficiencyComparable = Schema.Struct({
  kind: Schema.Literal("comparison"),
  currentTokensPerPercent: Schema.Finite.check(Schema.isGreaterThan(0)),
  previousTokensPerPercent: Schema.Finite.check(Schema.isGreaterThan(0)),
  absoluteChange: Schema.Finite,
  percentChange: Schema.NullOr(Schema.Finite),
  direction: Schema.Literals(["up", "down", "flat"]),
  partial: Schema.Boolean,
});
export type QuotaTokenEfficiencyComparable = typeof QuotaTokenEfficiencyComparable.Type;

export const QuotaTokenEfficiencyNotComparable = Schema.Struct({
  kind: Schema.Literal("not_comparable"),
  reason: QuotaTokenEfficiencyNotComparableReason,
});
export type QuotaTokenEfficiencyNotComparable = typeof QuotaTokenEfficiencyNotComparable.Type;

export const QuotaTokenEfficiencyComparison = Schema.Union([
  QuotaTokenEfficiencyComparable,
  QuotaTokenEfficiencyNotComparable,
]);
export type QuotaTokenEfficiencyComparison = typeof QuotaTokenEfficiencyComparison.Type;

export const QuotaModelTokenEfficiencyUnavailableReason = Schema.Literals([
  "mixed_usage",
  "not_enough_history",
  "no_quota_pool",
  "account_mismatch",
  "tokens_missing",
]);
export type QuotaModelTokenEfficiencyUnavailableReason =
  typeof QuotaModelTokenEfficiencyUnavailableReason.Type;

export const QuotaModelTokenEfficiencyEstimate = Schema.Struct({
  kind: Schema.Literal("estimate"),
  tokensPerPercent: Schema.Finite.check(Schema.isGreaterThan(0)),
  tokens: Schema.Finite.check(Schema.isGreaterThan(0)),
  percentUsed: Schema.Finite.check(Schema.isGreaterThan(0)),
  pureIntervals: NonNegativeInt,
  totalIntervals: NonNegativeInt,
  /** API-equivalent USD recorded by T3 for this model in the matched pure intervals. */
  costUsd: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  /** `costUsd / percentUsed`; the same `$` cost restated per 1% of quota. */
  costUsdPerPercent: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  /** True when some matched records had unknown pricing, so the cost covers only priced records. */
  costPartial: Schema.optional(Schema.Boolean),
});
export type QuotaModelTokenEfficiencyEstimate = typeof QuotaModelTokenEfficiencyEstimate.Type;

export const QuotaModelTokenEfficiencyUnavailable = Schema.Struct({
  kind: Schema.Literal("unavailable"),
  reason: QuotaModelTokenEfficiencyUnavailableReason,
});
export type QuotaModelTokenEfficiencyUnavailable = typeof QuotaModelTokenEfficiencyUnavailable.Type;

export const QuotaModelTokenEfficiency = Schema.Union([
  QuotaModelTokenEfficiencyEstimate,
  QuotaModelTokenEfficiencyUnavailable,
]);
export type QuotaModelTokenEfficiency = typeof QuotaModelTokenEfficiency.Type;

export const QuotaModelWindowEfficiency = Schema.Struct({
  scopeTargetKey: TrimmedNonEmptyString,
  accountScopeKey: Schema.NullOr(TrimmedNonEmptyString),
  driver: ProviderDriverKind,
  windowId: TrimmedNonEmptyString,
  windowKind: ServerProviderUsageWindow.fields.kind,
  windowLabel: TrimmedNonEmptyString,
  windowDurationMins: Schema.NullOr(Schema.Number),
  /** Plan string the account reported, used to auto-detect the subscription price. */
  plan: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  tokenEfficiency: QuotaModelTokenEfficiency,
  poolEfficiency: Schema.optional(QuotaTokenEfficiency),
});
export type QuotaModelWindowEfficiency = typeof QuotaModelWindowEfficiency.Type;

export const UsageQuotaModelEfficiency = Schema.Struct({
  provider: UsageProviderKind,
  model: TrimmedNonEmptyString,
  primary: QuotaModelWindowEfficiency,
  otherWindows: ForwardCompatibleArray(QuotaModelWindowEfficiency),
});
export type UsageQuotaModelEfficiency = typeof UsageQuotaModelEfficiency.Type;

export const UsageQuotaWindowEfficiency = Schema.Struct({
  sourceKind: UsageQuotaSourceKind,
  scopeTargetKey: TrimmedNonEmptyString,
  accountScopeKey: Schema.NullOr(TrimmedNonEmptyString),
  driver: ProviderDriverKind,
  windowId: TrimmedNonEmptyString,
  windowKind: ServerProviderUsageWindow.fields.kind,
  windowLabel: TrimmedNonEmptyString,
  resetsAt: Schema.NullOr(IsoDateTime),
  windowDurationMins: Schema.NullOr(Schema.Number),
  /** Plan string the account reported, used to auto-detect the subscription price. */
  plan: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  usedPercent: Schema.Number,
  tokenEfficiency: QuotaTokenEfficiency,
  comparison: Schema.optional(QuotaTokenEfficiencyComparison),
});
export type UsageQuotaWindowEfficiency = typeof UsageQuotaWindowEfficiency.Type;

export const UsageQuotaHistoryInput = Schema.Struct({
  sinceTime: Schema.optional(IsoDateTime),
  untilTime: Schema.optional(IsoDateTime),
  scopeTargetKey: Schema.optional(TrimmedNonEmptyString),
  driver: Schema.optional(ProviderDriverKind),
  includeSnapshots: Schema.optional(Schema.Boolean),
  /** Opt in to all observed comparisons. Local calendar dates use this zone (UTC if invalid). */
  comparisonTimeZone: Schema.optional(Schema.String),
  includeTokenEfficiency: Schema.optional(Schema.Boolean),
  includeModelEfficiencies: Schema.optional(Schema.Boolean),
});
export type UsageQuotaHistoryInput = typeof UsageQuotaHistoryInput.Type;

export const UsageQuotaSnapshotPoint = Schema.Struct({
  id: Schema.Number,
  environmentId: Schema.NullOr(TrimmedNonEmptyString),
  sourceKind: UsageQuotaSourceKind,
  scopeTargetKey: TrimmedNonEmptyString,
  accountScopeKey: TrimmedNonEmptyString,
  driver: ProviderDriverKind,
  windowId: TrimmedNonEmptyString,
  windowKind: ServerProviderUsageWindow.fields.kind,
  windowLabel: TrimmedNonEmptyString,
  usedPercent: Schema.Number,
  resetsAt: Schema.NullOr(IsoDateTime),
  windowDurationMins: Schema.NullOr(Schema.Number),
  observedAt: IsoDateTime,
  cycleId: Schema.Number,
});
export type UsageQuotaSnapshotPoint = typeof UsageQuotaSnapshotPoint.Type;

export const UsageQuotaCycle = Schema.Struct({
  id: Schema.Number,
  sourceKind: UsageQuotaSourceKind,
  scopeTargetKey: TrimmedNonEmptyString,
  accountScopeKey: TrimmedNonEmptyString,
  driver: ProviderDriverKind,
  windowId: TrimmedNonEmptyString,
  windowKind: ServerProviderUsageWindow.fields.kind,
  windowLabel: TrimmedNonEmptyString,
  resetsAt: Schema.NullOr(IsoDateTime),
  windowDurationMins: Schema.NullOr(Schema.Number),
  startedAt: IsoDateTime,
  closedAt: Schema.NullOr(IsoDateTime),
  peakUsedPercent: Schema.Number,
  lastUsedPercent: Schema.Number,
  lastObservedAt: IsoDateTime,
  sampleCount: NonNegativeInt,
  completeness: UsageQuotaCycleCompleteness,
  /** Milliseconds remaining until resetsAt at lastObservedAt, or null when resetsAt is absent. */
  msBeforeReset: Schema.NullOr(Schema.Number),
  observationBadgeKind: UsageQuotaObservationBadgeKind,
  observationLabel: TrimmedNonEmptyString,
  capacityStatus: UsageQuotaCapacityStatus,
  tokenEfficiency: Schema.optional(QuotaTokenEfficiency),
  comparison: Schema.optional(QuotaTokenEfficiencyComparison),
});
export type UsageQuotaCycle = typeof UsageQuotaCycle.Type;

export const UsageQuotaPeriod = Schema.Struct({
  scopeTargetKey: TrimmedNonEmptyString,
  accountScopeKey: TrimmedNonEmptyString,
  driver: ProviderDriverKind,
  windowId: TrimmedNonEmptyString,
  period: Schema.Literals(["5h", "12h", "daily", "weekly"]),
  startedAt: IsoDateTime,
  endedAt: IsoDateTime,
  /** Measured percentage points of this meter, or null without comparable samples. */
  usedPercent: Schema.NullOr(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  partial: Schema.Boolean,
  // An observed delta can be fractional or span multiple resets of a short meter.
  tokenEfficiency: Schema.optional(
    Schema.Union([
      Schema.Struct({
        ...QuotaTokenEfficiencyEstimate.fields,
        percentUsed: Schema.Finite.check(Schema.isGreaterThan(0)),
      }),
      QuotaTokenEfficiencyUnavailable,
    ]),
  ),
});
export type UsageQuotaPeriod = typeof UsageQuotaPeriod.Type;

export const UsageQuotaHistoryScope = Schema.Struct({
  sourceKind: UsageQuotaSourceKind,
  scopeTargetKey: TrimmedNonEmptyString,
  driver: ProviderDriverKind,
  epochId: TrimmedNonEmptyString,
  identityFingerprint: Schema.NullOr(Schema.String),
  lastAuthStatus: Schema.NullOr(Schema.String),
  trackingSince: Schema.NullOr(IsoDateTime),
  lastObservedAt: Schema.NullOr(IsoDateTime),
  capacityStatus: UsageQuotaCapacityStatus,
});
export type UsageQuotaHistoryScope = typeof UsageQuotaHistoryScope.Type;

export const UsageQuotaHistory = Schema.Struct({
  trackingSince: Schema.NullOr(IsoDateTime),
  capacityStatus: UsageQuotaCapacityStatus,
  generatedAt: IsoDateTime,
  scopes: ForwardCompatibleArray(UsageQuotaHistoryScope),
  cycles: ForwardCompatibleArray(UsageQuotaCycle),
  comparisonUsage: Schema.optional(ForwardCompatibleArray(UsageQuotaPeriod)),
  snapshots: ForwardCompatibleArray(UsageQuotaSnapshotPoint),
  windowEfficiencies: Schema.optional(ForwardCompatibleArray(UsageQuotaWindowEfficiency)),
  modelEfficiencies: Schema.optional(ForwardCompatibleArray(UsageQuotaModelEfficiency)),
});
export type UsageQuotaHistory = typeof UsageQuotaHistory.Type;

export const ThreadSpendInput = Schema.Struct({
  threadId: ThreadId,
  timeZone: TrimmedNonEmptyString,
});
export type ThreadSpendInput = typeof ThreadSpendInput.Type;

const ThreadSpendPeriod = Schema.Struct({
  partial: Schema.Boolean,
  shares: Schema.Array(
    Schema.Struct({
      provider: UsageProviderKind,
      monthlyUsd: Schema.NullOr(Schema.Finite),
      window: Schema.Literals(["weekly", "monthly"]),
      // Percentage points may exceed 100 when the period spans several resets.
      percent: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    }),
  ),
});

export const ThreadSpend = Schema.Struct({
  total: ThreadSpendPeriod,
  today: ThreadSpendPeriod,
  threeDays: ThreadSpendPeriod,
  sevenDays: ThreadSpendPeriod,
});
export type ThreadSpend = typeof ThreadSpend.Type;

export const QuotaPoolKey = Schema.Union([
  Schema.Literals(["gemini", "3p", "default"]),
  TrimmedNonEmptyString,
]);
export type QuotaPoolKey = typeof QuotaPoolKey.Type;

export const GroupMetricsInput = Schema.Struct({
  /** Rolling window length in calendar days (1..90). Defaults to 7 on the server. */
  windowDays: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 90 }))),
  /** IANA time zone for day bucketing; falls back to UTC if omitted or invalid. */
  timeZone: Schema.optionalKey(TrimmedNonEmptyString),
  /** Bypass cached metrics and recompute from live sources. */
  forceRefresh: Schema.optionalKey(Schema.Boolean),
});
export type GroupMetricsInput = typeof GroupMetricsInput.Type;

export const HourlyBurnBucket = Schema.Struct({
  bucketStart: IsoDateTime,
  percentBurned: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  apiCostUsd: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type HourlyBurnBucket = typeof HourlyBurnBucket.Type;

export const DailyRunCount = Schema.Struct({
  day: Schema.String,
  count: NonNegativeInt,
});
export type DailyRunCount = typeof DailyRunCount.Type;

export const GroupTokenTotals = Schema.Struct({
  input: NonNegativeInt,
  cached: NonNegativeInt,
  output: NonNegativeInt,
  reasoning: NonNegativeInt,
});
export type GroupTokenTotals = typeof GroupTokenTotals.Type;

export const QuotaPoolPace = Schema.Struct({
  scopeTargetKey: TrimmedNonEmptyString,
  driver: Schema.String,
  instanceIds: Schema.Array(Schema.String),
  poolKey: QuotaPoolKey,
  label: Schema.String,
  usedPercent: Schema.NullOr(Schema.Finite),
  remainingPercent: Schema.NullOr(Schema.Finite),
  resetsAt: Schema.NullOr(IsoDateTime),
  windowDurationMins: Schema.NullOr(Schema.Finite),
  monthlyUsd: Schema.NullOr(Schema.Finite),
  hourlyBurn6h: Schema.Array(HourlyBurnBucket),
  budgetPerHour: Schema.NullOr(Schema.Finite),
  paceMultiplier: Schema.NullOr(Schema.Finite),
  hoursUntilEmpty: Schema.NullOr(Schema.Finite),
  hoursUntilReset: Schema.NullOr(Schema.Finite),
  stale: Schema.optionalKey(Schema.Boolean),
});
export type QuotaPoolPace = typeof QuotaPoolPace.Type;

export const GroupModelMetric = Schema.Struct({
  provider: Schema.String,
  instanceId: Schema.NullOr(Schema.String),
  model: Schema.String,
  poolKey: QuotaPoolKey,
  inputTokens: NonNegativeInt,
  cachedTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  reasoningTokens: NonNegativeInt,
  costUsd: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  runs: NonNegativeInt,
  agentTimeMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type GroupModelMetric = typeof GroupModelMetric.Type;

export const GroupSubscriptionShare = Schema.Struct({
  scopeTargetKey: TrimmedNonEmptyString,
  driver: Schema.String,
  poolKey: QuotaPoolKey,
  label: Schema.String,
  percentOfPool: Schema.NullOr(Schema.Finite),
  estimatedUsd: Schema.NullOr(Schema.Finite),
});
export type GroupSubscriptionShare = typeof GroupSubscriptionShare.Type;

export const GroupHourlyBurn = Schema.Struct({
  scopeTargetKey: TrimmedNonEmptyString,
  poolKey: QuotaPoolKey,
  label: Schema.String,
  buckets: Schema.Array(HourlyBurnBucket),
  lastHourPercent: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  avg6hPercent: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  paceMultiplier: Schema.NullOr(Schema.Finite),
});
export type GroupHourlyBurn = typeof GroupHourlyBurn.Type;

export const GroupThreadMetric = Schema.Struct({
  threadId: Schema.String,
  projectId: Schema.NullOr(Schema.String),
  title: Schema.String,
  status: Schema.String,
  snoozedUntil: Schema.NullOr(IsoDateTime),
  totalAgentTimeMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  todayAgentTimeMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  windowAgentTimeMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  completedRunsByDay: Schema.Array(DailyRunCount),
  tokens: GroupTokenTotals,
  apiCostUsd: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  subscriptionShares: Schema.Array(GroupSubscriptionShare),
  models: Schema.Array(GroupModelMetric),
});
export type GroupThreadMetric = typeof GroupThreadMetric.Type;

export const GroupUsageMetric = Schema.Struct({
  groupId: Schema.NullOr(Schema.String),
  label: Schema.String,
  threadCount: NonNegativeInt,
  totalAgentTimeMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  todayAgentTimeMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  windowAgentTimeMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  completedRunsByDay: Schema.Array(DailyRunCount),
  tokens: GroupTokenTotals,
  apiCostUsd: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  subscriptionShares: Schema.Array(GroupSubscriptionShare),
  models: Schema.Array(GroupModelMetric),
  hourlyBurn6h: Schema.Array(GroupHourlyBurn),
  threads: Schema.Array(GroupThreadMetric),
});
export type GroupUsageMetric = typeof GroupUsageMetric.Type;

export const GroupMetricsReport = Schema.Struct({
  generatedAt: IsoDateTime,
  windowDays: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 90 })),
  timeZone: TrimmedNonEmptyString,
  partial: Schema.Boolean,
  partialReasons: Schema.Array(Schema.String),
  pools: Schema.Array(QuotaPoolPace),
  groups: Schema.Array(GroupUsageMetric),
});
export type GroupMetricsReport = typeof GroupMetricsReport.Type;
