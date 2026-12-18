import * as Schema from "effect/Schema";
import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const GitStackStatusInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  localOnly: Schema.optional(Schema.Boolean),
});
export type GitStackStatusInput = typeof GitStackStatusInput.Type;
export const GitStackManageInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  action: Schema.Literals(["adopt", "edit", "update", "continue", "abort", "untrack"]),
  includeLatestBase: Schema.optional(Schema.Boolean),
  expectedBranch: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  branches: Schema.optional(
    Schema.Array(TrimmedNonEmptyString).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
  ),
  base: Schema.optional(TrimmedNonEmptyString),
  expectedHeadSha: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isPattern(/^[0-9a-f]{40,64}$/)),
  ),
  splitPoints: Schema.optional(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isPattern(/^[0-9a-f]{40,64}$/))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(49),
    ),
  ),
});
export type GitStackManageInput = typeof GitStackManageInput.Type;
export const GitStackStatusResult = Schema.Struct({
  managed: Schema.Boolean,
  baseIsDefault: Schema.Boolean,
  base: Schema.String,
  remote: Schema.String,
  layers: Schema.Array(
    Schema.Struct({
      branch: Schema.String,
      parent: Schema.String,
      parentHead: Schema.optional(Schema.String),
      // Null identifies a recorded branch that no longer exists locally.
      headSha: Schema.NullOr(Schema.String),
      needsRestack: Schema.Boolean,
      behindCount: Schema.optional(NonNegativeInt),
      upstream: Schema.optional(
        Schema.Struct({ aheadCount: NonNegativeInt, behindCount: NonNegativeInt }),
      ),
      hasChanges: Schema.Boolean,
      current: Schema.Boolean,
      worktreePath: Schema.NullOr(Schema.String),
      pullRequest: Schema.NullOr(
        Schema.Struct({
          number: Schema.Number,
          url: Schema.String,
          state: Schema.Literals(["open", "closed", "merged"]),
        }),
      ),
    }),
  ),
  operation: Schema.NullOr(
    Schema.Struct({
      branch: Schema.String,
      cwd: Schema.String,
      publishThrough: Schema.optional(Schema.String),
      phase: Schema.Literals(["rebase", "push", "hooks"]),
      hasConflicts: Schema.optional(Schema.Boolean),
    }),
  ),
});
export type GitStackStatusResult = typeof GitStackStatusResult.Type;
