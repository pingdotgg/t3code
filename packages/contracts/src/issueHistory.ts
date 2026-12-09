import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { IssueScopeRef } from "./issue.ts";

/** Items asked about in one history read, which is about one sprint board. */
export const ISSUE_HISTORY_MAX_ITEMS = 300;

/** The fields a board replays: where a card was, in which sprint, and whose it was. */
export const IssueHistoryField = Schema.Literals(["state", "boardColumn", "iteration", "assignee"]);
export type IssueHistoryField = typeof IssueHistoryField.Type;

/**
 * One change of one field. `from` is null for the value an item was created with, and either
 * side is null where the field was empty, such as an item nobody was assigned to.
 */
export const IssueHistoryTransition = Schema.Struct({
  at: Schema.String,
  field: IssueHistoryField,
  from: Schema.NullOr(Schema.String),
  to: Schema.NullOr(Schema.String),
});
export type IssueHistoryTransition = typeof IssueHistoryTransition.Type;

/** One item's transitions, oldest first, with its size where the process records one. */
export const IssueHistory = Schema.Struct({
  key: TrimmedNonEmptyString,
  /** How many revisions were read; a history longer than the server reads says `truncated`. */
  revisionCount: NonNegativeInt,
  transitions: Schema.Array(IssueHistoryTransition),
  storyPoints: Schema.optional(Schema.Number),
  effort: Schema.optional(Schema.Number),
  truncated: Schema.optional(Schema.Boolean),
});
export type IssueHistory = typeof IssueHistory.Type;

/**
 * The history of a board's items. `changedAt` is the item's last change as the listing read it,
 * which the server keys its copy by, so an unchanged item is not read again.
 */
export const IssueHistoryInput = Schema.Struct({
  ...IssueScopeRef.fields,
  items: Schema.Array(
    Schema.Struct({
      key: TrimmedNonEmptyString,
      changedAt: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
    }),
  ).check(Schema.isMaxLength(ISSUE_HISTORY_MAX_ITEMS)),
});
export type IssueHistoryInput = typeof IssueHistoryInput.Type;

export const IssueHistoryResult = Schema.Struct({
  items: Schema.Array(IssueHistory),
  /** Keys asked about whose history could not be read; the board leaves them out of replays. */
  unavailable: Schema.Array(TrimmedNonEmptyString),
});
export type IssueHistoryResult = typeof IssueHistoryResult.Type;
