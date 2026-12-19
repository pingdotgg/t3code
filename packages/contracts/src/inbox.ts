import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

const NotificationThreadId = Schema.String.check(Schema.isPattern(/^[1-9]\d{0,19}$/));

export const InboxListInput = Schema.Struct({
  ownPullRequests: Schema.Boolean,
  ownIssues: Schema.Boolean,
  page: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(1000))),
  /** Teams (`org/slug`) whose mentions saved conditions ask about; only these are searched. */
  mentionTeams: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isPattern(/^[\w.-]+\/[\w.-]+$/))).check(
      Schema.isMaxLength(20),
    ),
  ),
});
export type InboxListInput = typeof InboxListInput.Type;

export const InboxEntry = Schema.Struct({
  projectId: Schema.optionalKey(ProjectId),
  repository: TrimmedNonEmptyString,
  number: NonNegativeInt,
  type: Schema.Literals(["pullRequest", "issue", "notification"]),
  subjectType: Schema.optionalKey(TrimmedNonEmptyString),
  /** Omitted when unknown, which never matches a State condition. */
  state: Schema.optionalKey(Schema.Literals(["open", "closed", "merged", "draft"])),
  /** Pull requests only; omitted when GitHub reports no decision. */
  reviewDecision: Schema.optionalKey(
    Schema.Literals(["approved", "changesRequested", "reviewRequired"]),
  ),
  /** Teams (`org/slug`) with a pending review request on this pull request. */
  reviewRequestedTeams: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  /** The viewer's teams mentioned here; known only for team mention notifications and with read:org. */
  mentionedTeams: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  mentionedAt: Schema.optionalKey(IsoDateTime),
  reviewRequestedAt: Schema.optionalKey(IsoDateTime),
  doneAt: Schema.optionalKey(IsoDateTime),
  title: TrimmedNonEmptyString,
  url: TrimmedNonEmptyString,
  updatedAt: IsoDateTime,
  lastCommentAt: Schema.optionalKey(IsoDateTime),
  lastCommitAt: Schema.optionalKey(IsoDateTime),
  headOid: Schema.optionalKey(TrimmedNonEmptyString),
  baseOid: Schema.optionalKey(TrimmedNonEmptyString),
  author: Schema.NullOr(TrimmedNonEmptyString),
  authorAvatarUrl: Schema.optionalKey(TrimmedNonEmptyString),
  reason: Schema.NullOr(TrimmedNonEmptyString),
  /** Authored work can appear before GitHub has a notification for it. */
  threadId: Schema.NullOr(NotificationThreadId),
});
export type InboxEntry = typeof InboxEntry.Type;

const Revision = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/i));
/** Repositories (`owner/name`) and teams (`org/slug`) the account can access, for condition suggestions. */
export const InboxRepositoriesResult = Schema.Struct({
  repositories: Schema.Array(TrimmedNonEmptyString),
  teams: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  /** "missing" means the credential cannot list teams; it needs the read:org scope. */
  teamsAccess: Schema.optionalKey(Schema.Literals(["granted", "missing"])),
});
export type InboxRepositoriesResult = typeof InboxRepositoriesResult.Type;

export const InboxPatchInput = Schema.Struct({
  expectedAccountId: TrimmedNonEmptyString,
  repository: Schema.String.check(Schema.isPattern(/^[a-z0-9-]+\/[a-z0-9_.-]+$/i)),
  baseOid: Revision,
  headOid: Revision,
});
export type InboxPatchInput = typeof InboxPatchInput.Type;

export const InboxDoneInput = Schema.Struct({
  expectedAccountId: TrimmedNonEmptyString,
  threadId: NotificationThreadId,
  updatedAt: Schema.optionalKey(IsoDateTime),
  repository: Schema.optionalKey(TrimmedNonEmptyString),
  number: Schema.optionalKey(NonNegativeInt),
});
export type InboxDoneInput = typeof InboxDoneInput.Type;

export class InboxError extends Schema.TaggedError<InboxError>()("InboxError", {
  reason: Schema.Literals(["unavailable", "account-changed", "denied", "rate-limited", "failed"]),
  retryAt: Schema.optionalKey(NonNegativeInt),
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

export const InboxOutboxEntry = Schema.Struct({
  threadId: NotificationThreadId,
  updatedAt: IsoDateTime,
  repository: Schema.optionalKey(TrimmedNonEmptyString),
  number: Schema.optionalKey(NonNegativeInt),
  createdAt: Schema.Number,
  attempts: Schema.Number,
  retryAt: Schema.NullOr(Schema.Number),
  reason: Schema.optionalKey(InboxError.fields.reason),
});
export type InboxOutboxEntry = typeof InboxOutboxEntry.Type;

export const InboxOutboxAction = Schema.Struct({
  updatedAt: IsoDateTime,
  expectedAccountId: TrimmedNonEmptyString,
  threadId: NotificationThreadId,
  action: Schema.Literals(["retry", "discard"]),
});
export type InboxOutboxAction = typeof InboxOutboxAction.Type;

export const InboxListResult = Schema.Struct({
  viewer: TrimmedNonEmptyString,
  accountId: TrimmedNonEmptyString,
  projectId: Schema.NullOr(ProjectId),
  entries: Schema.Array(InboxEntry),
  hasMore: Schema.Boolean,
  pollAfterSeconds: Schema.optionalKey(PositiveInt),
  syncedAt: Schema.optionalKey(Schema.Number),
  retryAt: Schema.optionalKey(NonNegativeInt),
  stale: Schema.optionalKey(InboxError.fields.reason),
  outbox: Schema.optionalKey(Schema.Array(InboxOutboxEntry)),
  /** An authored item may match a notification on a later page. */
  notificationsHaveMore: Schema.optionalKey(Schema.Boolean),
  truncated: Schema.optionalKey(Schema.Literal(true)),
  /** When notifications failed, an authored item with no thread ID may still have a notification. */
  partial: Schema.optionalKey(
    Schema.Struct({
      notifications: Schema.optionalKey(InboxError.fields.reason),
      authored: Schema.optionalKey(InboxError.fields.reason),
      authors: Schema.optionalKey(InboxError.fields.reason),
    }),
  ),
});
export type InboxListResult = typeof InboxListResult.Type;
