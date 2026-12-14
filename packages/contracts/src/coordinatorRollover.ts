import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderDriverKind } from "./providerInstance.ts";

export const DEFAULT_COORDINATOR_ROLLOVER_ENABLED = true;
export const DEFAULT_COORDINATOR_ROLLOVER_SOFT_THRESHOLD_TOKENS = 150_000;
export const DEFAULT_COORDINATOR_ROLLOVER_HARD_THRESHOLD_RATIO = 0.75;
export const DEFAULT_COORDINATOR_ROLLOVER_RECENT_TURNS = 4;
export const DEFAULT_COORDINATOR_CACHE_TTL_MINUTES_ANTIGRAVITY = 15;
export const DEFAULT_COORDINATOR_CACHE_TTL_MINUTES_CODEX = 15;
export const DEFAULT_COORDINATOR_CACHE_TTL_MINUTES_OTHER = 5;

export const COORDINATOR_ROLLOVER_SUMMARY_MAX_CHARS = 8_000;
export const COORDINATOR_ROLLOVER_SEED_MAX_CHARS = 32_000;

export const CoordinatorRolloverReason = Schema.Literals([
  "cold_cache_threshold",
  "hard_limit",
  "manual",
]);
export type CoordinatorRolloverReason = typeof CoordinatorRolloverReason.Type;

export const CoordinatorCacheState = Schema.Literals(["warm", "cold", "unknown"]);
export type CoordinatorCacheState = typeof CoordinatorCacheState.Type;

export const CoordinatorRolloverCacheTtlMinutes = Schema.Struct({
  antigravity: Schema.Number.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 1, maximum: 240 }),
  ).pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_COORDINATOR_CACHE_TTL_MINUTES_ANTIGRAVITY)),
  ),
  codex: Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 240 })).pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_COORDINATOR_CACHE_TTL_MINUTES_CODEX)),
  ),
  other: Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 240 })).pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_COORDINATOR_CACHE_TTL_MINUTES_OTHER)),
  ),
});
export type CoordinatorRolloverCacheTtlMinutes = typeof CoordinatorRolloverCacheTtlMinutes.Type;

export const DEFAULT_COORDINATOR_ROLLOVER_CACHE_TTL_MINUTES: CoordinatorRolloverCacheTtlMinutes =
  Schema.decodeSync(CoordinatorRolloverCacheTtlMinutes)({});

export const CoordinatorRolloverSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_COORDINATOR_ROLLOVER_ENABLED)),
  ),
  softThresholdTokens: Schema.Number.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 5_000, maximum: 1_000_000 }),
  ).pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_COORDINATOR_ROLLOVER_SOFT_THRESHOLD_TOKENS)),
  ),
  hardThresholdRatio: Schema.Number.check(Schema.isBetween({ minimum: 0.4, maximum: 0.95 })).pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_COORDINATOR_ROLLOVER_HARD_THRESHOLD_RATIO)),
  ),
  recentTurnsToKeep: Schema.Number.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 1, maximum: 20 }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_COORDINATOR_ROLLOVER_RECENT_TURNS))),
  summaryModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  cacheTtlMinutes: CoordinatorRolloverCacheTtlMinutes.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_COORDINATOR_ROLLOVER_CACHE_TTL_MINUTES)),
  ),
});
export type CoordinatorRolloverSettings = typeof CoordinatorRolloverSettings.Type;

export const DEFAULT_COORDINATOR_ROLLOVER_SETTINGS: CoordinatorRolloverSettings = Schema.decodeSync(
  CoordinatorRolloverSettings,
)({});

export const CoordinatorRolloverSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  softThresholdTokens: Schema.optionalKey(
    Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 5_000, maximum: 1_000_000 })),
  ),
  hardThresholdRatio: Schema.optionalKey(
    Schema.Number.check(Schema.isBetween({ minimum: 0.4, maximum: 0.95 })),
  ),
  recentTurnsToKeep: Schema.optionalKey(
    Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 20 })),
  ),
  summaryModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  cacheTtlMinutes: Schema.optionalKey(
    Schema.Struct({
      antigravity: Schema.optionalKey(
        Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 240 })),
      ),
      codex: Schema.optionalKey(
        Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 240 })),
      ),
      other: Schema.optionalKey(
        Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 240 })),
      ),
    }),
  ),
});
export type CoordinatorRolloverSettingsPatch = typeof CoordinatorRolloverSettingsPatch.Type;

export const CoordinatorRollingSummarySource = Schema.Literals(["llm", "deterministic"]);
export type CoordinatorRollingSummarySource = typeof CoordinatorRollingSummarySource.Type;

export const CoordinatorRollingSummary = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  summaryText: Schema.String.check(Schema.isMaxLength(COORDINATOR_ROLLOVER_SUMMARY_MAX_CHARS)),
  openItems: Schema.Array(Schema.String),
  keyDecisions: Schema.Array(Schema.String),
  userPreferences: Schema.Array(Schema.String),
  lastSummarizedRunOrdinal: NonNegativeInt,
  pendingManualRollover: Schema.Boolean,
  source: CoordinatorRollingSummarySource,
  summaryModelSelection: Schema.NullOr(ModelSelection),
  updatedAt: IsoDateTime,
});
export type CoordinatorRollingSummary = typeof CoordinatorRollingSummary.Type;

export const CoordinatorRolloverNotice = Schema.Struct({
  reason: CoordinatorRolloverReason,
  beforeTokenCount: Schema.optional(NonNegativeInt),
  afterTokenCount: Schema.optional(NonNegativeInt),
  summary: Schema.optional(Schema.String.check(Schema.isMaxLength(400))),
});
export type CoordinatorRolloverNotice = typeof CoordinatorRolloverNotice.Type;

export const CoordinatorContextStatus = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  isCoordinator: Schema.Boolean,
  driver: Schema.NullOr(ProviderDriverKind),
  usedTokens: Schema.NullOr(NonNegativeInt),
  maxTokens: Schema.NullOr(PositiveInt),
  usedRatio: Schema.NullOr(Schema.Number),
  tokenUsageEstimated: Schema.Boolean,
  cachedInputTokens: Schema.NullOr(NonNegativeInt),
  inputTokens: Schema.NullOr(NonNegativeInt),
  cacheHitRatio: Schema.NullOr(Schema.Number),
  cacheState: CoordinatorCacheState,
  cacheExpiresAt: Schema.NullOr(IsoDateTime),
  cacheTtlMs: Schema.NullOr(NonNegativeInt),
  lastTurnCompletedAt: Schema.NullOr(IsoDateTime),
  hasRollingSummary: Schema.Boolean,
  summaryUpdatedAt: Schema.NullOr(IsoDateTime),
  summarySource: Schema.NullOr(CoordinatorRollingSummarySource),
  lastSummarizedRunOrdinal: NonNegativeInt,
  pendingManualRollover: Schema.Boolean,
  blockedByBackgroundWork: Schema.Boolean,
  rolloverRecommended: Schema.Boolean,
  rolloverReason: Schema.NullOr(CoordinatorRolloverReason),
  estimatedSeedTokens: Schema.NullOr(NonNegativeInt),
  effectiveSettings: CoordinatorRolloverSettings,
});
export type CoordinatorContextStatus = typeof CoordinatorContextStatus.Type;

export const CoordinatorRolloverGetStatusInput = Schema.Struct({
  threadId: ThreadId,
});
export type CoordinatorRolloverGetStatusInput = typeof CoordinatorRolloverGetStatusInput.Type;

export const CoordinatorRolloverTriggerInput = Schema.Struct({
  threadId: ThreadId,
  /** When false, disarms a pending manual rollover instead of arming it. Defaults to true. */
  armed: Schema.optionalKey(Schema.Boolean),
  /** When true, refreshes the rolling summary before arming (default true when arming). */
  refreshSummary: Schema.optionalKey(Schema.Boolean),
});
export type CoordinatorRolloverTriggerInput = typeof CoordinatorRolloverTriggerInput.Type;

export const CoordinatorRolloverTriggerResult = Schema.Struct({
  status: CoordinatorContextStatus,
  summaryRefreshed: Schema.Boolean,
});
export type CoordinatorRolloverTriggerResult = typeof CoordinatorRolloverTriggerResult.Type;

export class CoordinatorRolloverError extends Schema.TaggedError<CoordinatorRolloverError>()(
  "CoordinatorRolloverError",
  {
    operation: TrimmedNonEmptyString,
    threadId: Schema.optional(ThreadId),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
