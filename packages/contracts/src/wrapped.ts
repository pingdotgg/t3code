import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** A local calendar day, as YYYY-MM-DD. */
const WrappedDay = TrimmedNonEmptyString;

export const WrappedInput = Schema.Struct({
  /** IANA zone of the viewer. Hours and days are read in it. */
  timeZone: TrimmedNonEmptyString,
});
export type WrappedInput = typeof WrappedInput.Type;

/** How much time one bar covers. Most people are new, so short histories use weeks or days. */
export const WrappedUnit = Schema.Literals(["month", "week", "day"]);
export type WrappedUnit = typeof WrappedUnit.Type;

export const WrappedFamily = Schema.Literals(["claude", "codex", "gemini", "other"]);
export type WrappedFamily = typeof WrappedFamily.Type;

export const WrappedModel = Schema.Struct({ name: TrimmedNonEmptyString, family: WrappedFamily });
export type WrappedModel = typeof WrappedModel.Type;

export const WrappedTrend = Schema.Struct({
  /** One bar per period, oldest first. Null when the period has too little to show. */
  bars: Schema.Array(Schema.Struct({ start: WrappedDay, value: Schema.NullOr(Schema.Number) })),
  /** Index of the highest bar with enough active days to name. */
  peak: NonNegativeInt,
  /** Index of the newest bar with enough active days to name. */
  latest: NonNegativeInt,
  /** Index of the oldest such bar when `latest` is far from it; null when little changed. */
  changedFrom: Schema.NullOr(NonNegativeInt),
});
export type WrappedTrend = typeof WrappedTrend.Type;

/** One of the viewer's numbers against everyone else's, over the compared days. */
export const WrappedComparison = Schema.Struct({
  value: Schema.Number,
  /** The median of everyone else. */
  typical: Schema.Number,
  topPercent: Schema.Number,
});
export type WrappedComparison = typeof WrappedComparison.Type;

/**
 * One machine's year. Every part after `models` is left out when there is too little data for it,
 * or when a comparison is not in the top 10%.
 */
export const WrappedSummary = Schema.Struct({
  year: NonNegativeInt,
  /** The days the comparisons cover, both included. */
  comparedFrom: WrappedDay,
  comparedTo: WrappedDay,
  unit: WrappedUnit,
  /** The first day with a prompt; null without any. */
  since: Schema.NullOr(WrappedDay),
  prompts: NonNegativeInt,
  settledThreads: NonNegativeInt,
  models: NonNegativeInt,
  families: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        start: WrappedDay,
        /** Shares from 0 to 1; null when the period has too little to show. */
        shares: Schema.NullOr(
          Schema.Struct({
            claude: Schema.Number,
            codex: Schema.Number,
            gemini: Schema.Number,
            other: Schema.Number,
          }),
        ),
      }),
    ),
  ),
  /** The most prompted model of each day, and for how many days each one was that. */
  mainModel: Schema.optionalKey(
    Schema.Struct({
      days: Schema.Array(Schema.Struct({ day: WrappedDay, model: TrimmedNonEmptyString })),
      ranking: Schema.Array(Schema.Struct({ model: WrappedModel, days: NonNegativeInt })),
    }),
  ),
  /** Tasks one model handed to another, most first. */
  handoffs: Schema.optionalKey(
    Schema.Array(Schema.Struct({ from: WrappedModel, to: WrappedModel, tasks: NonNegativeInt })),
  ),
  /** Days between a model's launch and its first prompt, oldest launch first. Negative is early. */
  launches: Schema.optionalKey(
    Schema.Array(Schema.Struct({ model: WrappedModel, daysAfter: Schema.Int })),
  ),
  /** Median minutes of a turn per model, slowest first, and the two most prompted ones. */
  modelTurns: Schema.optionalKey(
    Schema.Struct({
      models: Schema.Array(Schema.Struct({ model: WrappedModel, minutes: Schema.Number })),
      slower: NonNegativeInt,
      faster: NonNegativeInt,
    }),
  ),
  promptsPerDay: Schema.optionalKey(WrappedTrend),
  threadsAtOnce: Schema.optionalKey(WrappedTrend),
  turnMinutes: Schema.optionalKey(WrappedTrend),
  threadsSettled: Schema.optionalKey(WrappedTrend),
  hours: Schema.optionalKey(
    Schema.Struct({
      /** Prompts in each local hour, midnight first. */
      prompts: Schema.Array(NonNegativeInt),
      busiest: NonNegativeInt,
      /** The longest stretch with almost no prompts. It can wrap past midnight. */
      quiet: Schema.Struct({
        from: NonNegativeInt,
        length: NonNegativeInt,
        prompts: NonNegativeInt,
        /** Everyone sleeps, so only a stretch that covers part of the day is worth naming. */
        daytime: Schema.Boolean,
      }),
    }),
  ),
  /** The share of people who started later than this machine, from 0 to 100. */
  startedBeforePercent: Schema.optionalKey(NonNegativeInt),
  busiestDay: Schema.optionalKey(Schema.Struct({ day: WrappedDay, ...WrappedComparison.fields })),
  agentMinutesPerPrompt: Schema.optionalKey(WrappedComparison),
  agentsAtOnce: Schema.optionalKey(WrappedComparison),
  tasksHandedOff: Schema.optionalKey(WrappedComparison),
  /** Shares of prompts, from 0 to 1. */
  nightPrompts: Schema.optionalKey(WrappedComparison),
  earlyPrompts: Schema.optionalKey(WrappedComparison),
  weekendPrompts: Schema.optionalKey(WrappedComparison),
  phonePrompts: Schema.optionalKey(WrappedComparison),
});
export type WrappedSummary = typeof WrappedSummary.Type;

export class WrappedReadError extends Schema.TaggedError<WrappedReadError>()("WrappedReadError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Failed to read this year's history.";
  }
}
