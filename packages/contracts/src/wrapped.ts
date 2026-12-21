import * as Schema from "effect/Schema";

import { ForwardCompatibleArray, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  UsageAccessRequest,
  UsageDay,
  UsagePricingStatus,
  UsageProviderKind,
  UsageSource,
  UsageTokenTotals,
} from "./usage.ts";

export const WRAPPED_CONTRACT_VERSION = 1 as const;

export const WrappedYear = Schema.Int.check(Schema.isBetween({ minimum: 2020, maximum: 2100 }));
export type WrappedYear = typeof WrappedYear.Type;

export const WrappedSummaryInput = Schema.Struct({
  year: WrappedYear,
  /** IANA zone for local day/hour bucketing across DST boundaries. */
  timeZone: TrimmedNonEmptyString,
  /** Reuse cached provider usage immediately while a background refresh runs. */
  provisional: Schema.optional(Schema.Boolean),
  awaitRefresh: Schema.optional(Schema.Boolean),
  maxStaleMs: Schema.optional(NonNegativeInt),
  /** Defaults to true; false returns SQLite orchestration stats without scanning provider usage. */
  includeUsage: Schema.optional(Schema.Boolean),
});
export type WrappedSummaryInput = typeof WrappedSummaryInput.Type;

export const WrappedDeepestThread = Schema.Struct({
  title: Schema.String,
  runs: NonNegativeInt,
});
export type WrappedDeepestThread = typeof WrappedDeepestThread.Type;

export const WrappedToolStats = Schema.Struct({
  commandExecutions: NonNegativeInt,
  dynamicTools: NonNegativeInt,
  fileChanges: NonNegativeInt,
  webSearches: NonNegativeInt,
  fileSearches: NonNegativeInt,
  subagentsSpawned: NonNegativeInt,
  compactions: NonNegativeInt,
  providerHandoffs: NonNegativeInt,
  plans: NonNegativeInt,
  approvalsResolved: NonNegativeInt,
  questionsAnswered: NonNegativeInt,
  checkpoints: NonNegativeInt,
  secretRequests: NonNegativeInt,
});
export type WrappedToolStats = typeof WrappedToolStats.Type;

export const WrappedNotablePullRequest = Schema.Struct({
  title: Schema.String,
  repository: Schema.NullOr(Schema.String),
  number: Schema.NullOr(NonNegativeInt),
  linesAdded: NonNegativeInt,
  linesDeleted: NonNegativeInt,
  mergedAt: Schema.NullOr(Schema.String),
});
export type WrappedNotablePullRequest = typeof WrappedNotablePullRequest.Type;

export const WrappedShippingStats = Schema.Struct({
  linkedPullRequests: NonNegativeInt,
  mergedPullRequests: Schema.optional(NonNegativeInt),
  netDeletingPullRequests: Schema.optional(NonNegativeInt),
  linesAdded: Schema.optional(NonNegativeInt),
  linesDeleted: Schema.optional(NonNegativeInt),
  filesEdited: Schema.optional(NonNegativeInt),
  threadsWithPullRequests: NonNegativeInt,
  workflowRuns: NonNegativeInt,
  scheduledTaskRuns: NonNegativeInt,
  notablePullRequests: Schema.optional(Schema.Array(WrappedNotablePullRequest)),
  /** 12 buckets indexed 0..11 (Jan..Dec) in the requested timeZone. */
  monthlyMergedPullRequests: Schema.optional(Schema.Array(NonNegativeInt)),
});
export type WrappedShippingStats = typeof WrappedShippingStats.Type;

export const WrappedProviderRelay = Schema.Struct({
  from: UsageProviderKind,
  to: UsageProviderKind,
  count: NonNegativeInt,
});
export type WrappedProviderRelay = typeof WrappedProviderRelay.Type;

export const WrappedModeStats = Schema.Struct({
  fullAccessThreads: NonNegativeInt,
  approvalRequiredThreads: NonNegativeInt,
  autoThreads: NonNegativeInt,
  planModeThreads: NonNegativeInt,
});
export type WrappedModeStats = typeof WrappedModeStats.Type;

export const WrappedProjectStat = Schema.Struct({
  projectId: TrimmedNonEmptyString,
  title: Schema.String,
  threads: NonNegativeInt,
  runs: NonNegativeInt,
});
export type WrappedProjectStat = typeof WrappedProjectStat.Type;

export const WrappedDailyActivity = Schema.Struct({
  day: UsageDay,
  runs: NonNegativeInt,
  threads: NonNegativeInt,
});
export type WrappedDailyActivity = typeof WrappedDailyActivity.Type;

export const WrappedOrchestrationStats = Schema.Struct({
  userThreads: NonNegativeInt,
  subagentThreads: NonNegativeInt,
  forkThreads: NonNegativeInt,
  worktreeThreads: NonNegativeInt,
  sharedThreads: NonNegativeInt,
  totalRuns: NonNegativeInt,
  completedRuns: NonNegativeInt,
  interruptedRuns: Schema.optional(NonNegativeInt),
  userMessages: NonNegativeInt,
  humanPrompts: Schema.optional(NonNegativeInt),
  agentPrompts: Schema.optional(NonNegativeInt),
  mobilePrompts: Schema.optional(NonNegativeInt),
  liveSteers: Schema.optional(NonNegativeInt),
  maxSubagentFanOut: Schema.optional(NonNegativeInt),
  failedCommands: Schema.optional(NonNegativeInt),
  rollbacks: Schema.optional(NonNegativeInt),
  usageLimitHits: Schema.optional(NonNegativeInt),
  wallClockActiveSeconds: Schema.optional(NonNegativeInt),
  busiestHourAgentSeconds: Schema.optional(NonNegativeInt),
  busiestHourAt: Schema.optional(Schema.NullOr(Schema.String)),
  providerRelays: Schema.optional(Schema.Array(WrappedProviderRelay)),
  activeAgentSeconds: NonNegativeInt,
  longestTurnSeconds: NonNegativeInt,
  peakConcurrentAgents: Schema.optional(NonNegativeInt),
  peakConcurrentThreads: Schema.optional(NonNegativeInt),
  peakConcurrentSubagents: Schema.optional(NonNegativeInt),
  peakConcurrentAt: Schema.optional(Schema.NullOr(Schema.String)),
  medianPromptMinute: Schema.optional(Schema.NullOr(NonNegativeInt)),
  firstThreadAt: Schema.NullOr(Schema.String),
  lastActivityAt: Schema.NullOr(Schema.String),
  deepestThread: Schema.NullOr(WrappedDeepestThread),
  tools: WrappedToolStats,
  shipping: WrappedShippingStats,
  modes: WrappedModeStats,
  topProjects: Schema.Array(WrappedProjectStat),
  dailyActivity: Schema.Array(WrappedDailyActivity),
  /** 24 buckets indexed 0..23 in the requested timeZone. */
  hourlyRuns: Schema.Array(NonNegativeInt),
  /** 12 buckets indexed 0..11 (Jan..Dec) in the requested timeZone. */
  monthlySubagentThreads: Schema.optional(Schema.Array(NonNegativeInt)),
});
export type WrappedOrchestrationStats = typeof WrappedOrchestrationStats.Type;

export const WrappedUsageStatus = Schema.Literals([
  "ok",
  "provisional",
  "needs_access",
  "skipped",
  "unavailable",
]);
export type WrappedUsageStatus = typeof WrappedUsageStatus.Type;

export const WrappedProviderUsage = Schema.Struct({
  provider: UsageProviderKind,
  tokens: NonNegativeInt,
  reasoningTokens: NonNegativeInt,
  costUsd: Schema.Number,
  cacheSavingsUsd: Schema.Number,
  sessions: NonNegativeInt,
  records: NonNegativeInt,
});
export type WrappedProviderUsage = typeof WrappedProviderUsage.Type;

export const WrappedModelUsage = Schema.Struct({
  provider: UsageProviderKind,
  model: TrimmedNonEmptyString,
  tokens: NonNegativeInt,
  costUsd: Schema.Number,
  records: NonNegativeInt,
});
export type WrappedModelUsage = typeof WrappedModelUsage.Type;

export const WrappedMonthlyModelUsage = Schema.Struct({
  monthIndex: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 11 })),
  provider: UsageProviderKind,
  model: TrimmedNonEmptyString,
  records: NonNegativeInt,
  tokens: NonNegativeInt,
});
export type WrappedMonthlyModelUsage = typeof WrappedMonthlyModelUsage.Type;

type RankedModel = Omit<WrappedModelUsage, "costUsd"> & { readonly costUsd?: number };

/** Ranks models by the metric Wrapped shows (records), so every cutoff keeps the same ones. */
export const compareWrappedModelUsage = (a: RankedModel, b: RankedModel): number => {
  const diff = b.records - a.records || b.tokens - a.tokens || (b.costUsd ?? 0) - (a.costUsd ?? 0);
  if (diff) return diff;
  if (a.provider !== b.provider) return a.provider < b.provider ? -1 : 1;
  return a.model === b.model ? 0 : a.model < b.model ? -1 : 1;
};

export const WrappedDailyUsage = Schema.Struct({
  day: UsageDay,
  tokens: NonNegativeInt,
  costUsd: Schema.Number,
  records: NonNegativeInt,
});
export type WrappedDailyUsage = typeof WrappedDailyUsage.Type;

export const WrappedUsageStats = Schema.Struct({
  status: WrappedUsageStatus,
  totals: UsageTokenTotals,
  costUsd: Schema.Number,
  cacheSavingsUsd: Schema.Number,
  speedPremiumUsd: Schema.Number,
  distinctSessions: NonNegativeInt,
  records: NonNegativeInt,
  unpricedRecords: NonNegativeInt,
  providers: ForwardCompatibleArray(WrappedProviderUsage),
  models: Schema.Array(WrappedModelUsage),
  /** All active model-months before ranking, or absent when a complete breakdown is unavailable. */
  monthlyModels: Schema.optional(Schema.Array(WrappedMonthlyModelUsage)),
  dailyUsage: Schema.Array(WrappedDailyUsage),
  sources: ForwardCompatibleArray(UsageSource),
  accessRequests: ForwardCompatibleArray(UsageAccessRequest),
  pricingStatus: UsagePricingStatus,
});
export type WrappedUsageStats = typeof WrappedUsageStats.Type;

export const WrappedTimingsMs = Schema.Struct({
  sqliteMs: NonNegativeInt,
  usageMs: NonNegativeInt,
  totalMs: NonNegativeInt,
});
export type WrappedTimingsMs = typeof WrappedTimingsMs.Type;

export const WrappedSummary = Schema.Struct({
  contractVersion: Schema.Number,
  year: WrappedYear,
  timeZone: TrimmedNonEmptyString,
  generatedAt: Schema.String,
  orchestration: WrappedOrchestrationStats,
  usage: WrappedUsageStats,
  timingsMs: WrappedTimingsMs,
});
export type WrappedSummary = typeof WrappedSummary.Type;

export class WrappedReadError extends Schema.TaggedError<WrappedReadError>()("WrappedReadError", {
  stage: Schema.Literals(["validation", "sqlite", "usage"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Failed to compute Wrapped summary (${this.stage}).`;
  }
}
