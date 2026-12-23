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
  /** Set by a client that read an older server's threads. The server's own answer replaces it. */
  fromThreads: Schema.optionalKey(Schema.Literal(1)),
});
export type WrappedHistory = typeof WrappedHistory.Type;

export class WrappedReadError extends Schema.TaggedError<WrappedReadError>()("WrappedReadError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Failed to read this year's history.";
  }
}
