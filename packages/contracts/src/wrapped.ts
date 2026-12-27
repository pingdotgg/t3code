import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Who made a model, or for other labs' models the provider that ran it. */
export const WrappedFamily = Schema.Literals([
  "claude",
  "codex",
  "gemini",
  "cursor",
  "opencode",
  "kiro",
  "muse",
  "pi",
  "fx",
  "other",
]);
export type WrappedFamily = typeof WrappedFamily.Type;

export const WrappedModel = Schema.Struct({ name: TrimmedNonEmptyString, family: WrappedFamily });
export type WrappedModel = typeof WrappedModel.Type;

/** An index into the history's `threads` or `models`. */
const WrappedIndex = NonNegativeInt;
const WrappedMillis = NonNegativeInt;

/**
 * When things happened on one machine in the Wrapped year. Peaks, medians and shares cannot be
 * combined from finished numbers, so machines send times and the client counts once. It holds no
 * prompt text, titles, projects or unlisted model names.
 */
export const WrappedHistory = Schema.Struct({
  threads: Schema.Array(Schema.String),
  models: Schema.Array(WrappedModel),
  /** Everything the user sent, oldest first. */
  prompts: Schema.Array(
    Schema.Struct({
      t: WrappedIndex,
      at: WrappedMillis,
      f: WrappedFamily,
      m: Schema.optionalKey(WrappedIndex),
      phone: Schema.optionalKey(Schema.Literal(1)),
      /** Set for answers to agents and slash commands, which only count in comparisons. */
      untyped: Schema.optionalKey(Schema.Literal(1)),
    }),
  ),
  /** Thread and settle time. */
  settled: Schema.Array(Schema.Tuple([WrappedIndex, WrappedMillis])),
  /** Thread, start and end of every provider turn that finished in the compared days. */
  turns: Schema.Array(Schema.Tuple([WrappedIndex, WrappedMillis, WrappedMillis])),
  /** Tasks agents handed to other agents. */
  tasks: Schema.Array(
    Schema.Struct({
      t: WrappedIndex,
      at: WrappedMillis,
      from: Schema.optionalKey(WrappedIndex),
      to: Schema.optionalKey(WrappedIndex),
    }),
  ),
  /**
   * API-price USD per thread and model, from T3 Code's own turns. Omitted when rates could not
   * load so clients re-read later; `items` is empty when rates loaded with no priced turns.
   * `m` is omitted for unlisted models so private names never leave the machine.
   */
  spend: Schema.optionalKey(
    Schema.Struct({
      since: WrappedMillis,
      items: Schema.Array(
        Schema.Struct({
          t: WrappedIndex,
          m: Schema.optionalKey(WrappedIndex),
          /** The thread's provider, to find its share of what that provider's own history adds up to. */
          d: Schema.optionalKey(Schema.String),
          usd: Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0)),
        }),
      ),
      /** Thread, UTC day start millis, and USD, for finding the peak spend day across machines. */
      byDay: Schema.optionalKey(
        Schema.Array(
          Schema.Tuple([
            WrappedIndex,
            WrappedMillis,
            Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0)),
          ]),
        ),
      ),
      /**
       * `items` by UTC day: thread, day start, model (null when unlisted), provider and USD. The
       * period can then start later than `since` without losing its models.
       */
      days: Schema.optionalKey(
        Schema.Array(
          Schema.Tuple([
            WrappedIndex,
            WrappedMillis,
            Schema.NullOr(WrappedIndex),
            Schema.String,
            Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0)),
          ]),
        ),
      ),
      /**
       * Thread, UTC day start, provider and how many of its turns have no usage stored at all, as
       * before their provider's turns were counted. A stopped or failed turn is not one of them.
       */
      missed: Schema.optionalKey(
        Schema.Array(Schema.Tuple([WrappedIndex, WrappedMillis, Schema.String, NonNegativeInt])),
      ),
      /** Set when a turn in the compared days has no complete counts, whatever the reason. */
      recentUncounted: Schema.optionalKey(Schema.Literal(1)),
      /**
       * Provider, priced turns and their USD. A missed turn weighs that provider's average, which
       * another machine may be the only one to know.
       */
      counted: Schema.optionalKey(
        Schema.Array(
          Schema.Tuple([
            Schema.String,
            NonNegativeInt,
            Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0)),
          ]),
        ),
      ),
    }),
  ),
  /** Set by a client that read an older server's threads. The server's own answer replaces it. */
  fromThreads: Schema.optionalKey(Schema.Literal(1)),
  /**
   * Set since retired providers' models have a name. A saved year without it is read again. A year
   * from threads has it only when every thread could be read.
   */
  namesRetired: Schema.optionalKey(Schema.Literal(1)),
});
export type WrappedHistory = typeof WrappedHistory.Type;

export class WrappedReadError extends Schema.TaggedError<WrappedReadError>()("WrappedReadError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Failed to read this year's history.";
  }
}
