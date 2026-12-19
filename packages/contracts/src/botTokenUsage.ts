import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  ForwardCompatibleArray,
  IsoDateTime,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { UsagePricingStatus, UsageTokenTotals } from "./usage.ts";

/** How far back `orchestration.getBotTokenUsage` sums, ending when the server reads. */
export const BotTokenUsageWindow = Schema.Literals(["24h", "7d", "30d"]);
export type BotTokenUsageWindow = typeof BotTokenUsageWindow.Type;

/**
 * `main`: runs of the thread that a person or another agent started. `routine`: runs a scheduled
 * task started. `delegation`: a child thread created with `delegate_task`, with everything below it.
 */
export const BotTokenUsageSource = Schema.Literals(["main", "routine", "delegation"]);
export type BotTokenUsageSource = typeof BotTokenUsageSource.Type;

export const GetBotTokenUsageInput = Schema.Struct({
  threadId: ThreadId,
  window: BotTokenUsageWindow,
});
export type GetBotTokenUsageInput = typeof GetBotTokenUsageInput.Type;

/** A provider turn still running. Its counts grow while it runs only on providers that report them. */
export const BotTokenUsageRunningTurn = Schema.Struct({
  threadId: ThreadId,
  startedAt: Schema.NullOr(IsoDateTime),
  /** Null when the provider reports nothing before the turn ends. */
  totals: Schema.NullOr(UsageTokenTotals),
  costUsd: Schema.NullOr(Schema.Number),
  /** The latest request's context size. */
  contextTokens: Schema.NullOr(NonNegativeInt),
});
export type BotTokenUsageRunningTurn = typeof BotTokenUsageRunningTurn.Type;

export const BotTokenUsageItem = Schema.Struct({
  /** `main`, `routine:<scheduledTaskId>`, or `delegation:<childThreadId>`. */
  key: TrimmedNonEmptyString,
  source: BotTokenUsageSource,
  /** The routine's or the delegated thread's title; null for main and for a deleted routine. */
  title: Schema.NullOr(Schema.String),
  /** The delegated child thread. */
  threadId: Schema.NullOr(ThreadId),
  /** The delegated task's status as the subagent record holds it. */
  status: Schema.NullOr(TrimmedNonEmptyString),
  /** The model that processed the most tokens, as the provider reported it. */
  model: Schema.NullOr(TrimmedNonEmptyString),
  runs: NonNegativeInt,
  /** Finished turns only; `running` holds the rest. */
  totals: UsageTokenTotals,
  /** False when no finished turn reported cache writes, as GPT models never do. */
  cacheWriteReported: Schema.Boolean,
  /** An estimate at model list prices; null when no finished turn could be priced. */
  costUsd: Schema.NullOr(Schema.Number),
  unpricedTurns: NonNegativeInt,
  /** Finished turns that reported no counts. */
  unmeasuredTurns: NonNegativeInt,
  /** Other requests of the same agent, such as compaction and subagents. The provider splits neither cache nor model. */
  otherTokens: Schema.NullOr(
    Schema.Struct({ inputTokens: NonNegativeInt, outputTokens: NonNegativeInt }),
  ),
  lastActivityAt: Schema.NullOr(IsoDateTime),
  running: Schema.Array(BotTokenUsageRunningTurn),
});
export type BotTokenUsageItem = typeof BotTokenUsageItem.Type;

/** Tokens of finished turns, by the UTC hour each turn finished in. */
export const BotTokenUsageHour = Schema.Struct({
  hourStart: IsoDateTime,
  main: NonNegativeInt,
  routine: NonNegativeInt,
  delegation: NonNegativeInt,
});
export type BotTokenUsageHour = typeof BotTokenUsageHour.Type;

/** A task delegated to another machine. Its usage is recorded there. */
export const BotTokenUsageRemoteDelegation = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.NullOr(Schema.String),
  status: Schema.NullOr(TrimmedNonEmptyString),
});
export type BotTokenUsageRemoteDelegation = typeof BotTokenUsageRemoteDelegation.Type;

export const BotTokenUsage = Schema.Struct({
  window: BotTokenUsageWindow,
  since: IsoDateTime,
  readAt: IsoDateTime,
  items: ForwardCompatibleArray(BotTokenUsageItem),
  hours: ForwardCompatibleArray(BotTokenUsageHour),
  remoteDelegations: ForwardCompatibleArray(BotTokenUsageRemoteDelegation),
  pricing: UsagePricingStatus,
});
export type BotTokenUsage = typeof BotTokenUsage.Type;
