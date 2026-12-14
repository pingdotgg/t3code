import * as Schema from "effect/Schema";
import { IsoDateTime, PositiveInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";

const NotificationThreadId = Schema.String.check(Schema.isPattern(/^[1-9]\d{0,19}$/));

export const InboxListInput = Schema.Struct({
  ownPullRequests: Schema.Boolean,
  ownIssues: Schema.Boolean,
  page: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(1000))),
});
export type InboxListInput = typeof InboxListInput.Type;

export const InboxEntry = Schema.Struct({
  projectId: Schema.optionalKey(ProjectId),
  repository: TrimmedNonEmptyString,
  number: PositiveInt,
  type: Schema.Literals(["pullRequest", "issue"]),
  title: TrimmedNonEmptyString,
  url: TrimmedNonEmptyString,
  updatedAt: IsoDateTime,
  author: Schema.NullOr(TrimmedNonEmptyString),
  reason: Schema.NullOr(TrimmedNonEmptyString),
  /** Authored work can appear before GitHub has a notification for it. */
  threadId: Schema.NullOr(NotificationThreadId),
});
export type InboxEntry = typeof InboxEntry.Type;

export const InboxListResult = Schema.Struct({
  viewer: TrimmedNonEmptyString,
  accountId: TrimmedNonEmptyString,
  projectId: Schema.NullOr(ProjectId),
  entries: Schema.Array(InboxEntry),
  hasMore: Schema.Boolean,
});
export type InboxListResult = typeof InboxListResult.Type;

export const InboxDoneInput = Schema.Struct({
  expectedAccountId: TrimmedNonEmptyString,
  threadId: NotificationThreadId,
});
export type InboxDoneInput = typeof InboxDoneInput.Type;

export class InboxError extends Schema.TaggedError<InboxError>()("InboxError", {
  reason: Schema.Literals(["unavailable", "account-changed", "denied", "rate-limited", "failed"]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "unavailable":
        return "Connect a GitHub account to use the inbox.";
      case "account-changed":
        return "The GitHub account changed. Refresh the inbox and try again.";
      case "denied":
        return "The GitHub account needs access to notifications.";
      case "rate-limited":
        return "GitHub has paused requests. Try again later.";
      case "failed":
        return "The GitHub inbox request failed. Try again.";
    }
  }
}
