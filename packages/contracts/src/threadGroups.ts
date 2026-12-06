import * as Schema from "effect/Schema";

import { ModelSelection } from "./modelSelection.ts";

// Only send names and titles. The model refers to positions in this snapshot,
// never a thread id or a machine it could address directly.
export const ThreadGroupCandidates = Schema.Struct({
  titles: Schema.Array(Schema.String.check(Schema.isMaxLength(256))).check(Schema.isMaxLength(100)),
  groups: Schema.Array(Schema.String.check(Schema.isMaxLength(80))).check(Schema.isMaxLength(100)),
  /** The model for this run. Absent: the environment's text generation model. */
  modelSelection: Schema.optional(ModelSelection),
});
export type ThreadGroupCandidates = typeof ThreadGroupCandidates.Type;

export const ThreadGroupSuggestions = Schema.Struct({
  suggestions: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      existingGroup: Schema.NullOr(Schema.Int),
      threads: Schema.Array(Schema.Int),
    }),
  ),
});
export type ThreadGroupSuggestions = typeof ThreadGroupSuggestions.Type;
