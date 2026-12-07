import * as Schema from "effect/Schema";

import { IsoDateTime, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { SlackPermalink } from "./composerContext.ts";
import { SlackChannelId, SlackError, SlackTs, SlackUserId } from "./slack.ts";

export const ReviewAskWhere = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("dm") }),
  Schema.Struct({
    kind: Schema.Literal("thread"),
    channelId: SlackChannelId,
    threadTs: SlackTs,
    permalink: Schema.optional(SlackPermalink),
  }),
]);
export type ReviewAskWhere = typeof ReviewAskWhere.Type;

export const ReviewAskReviewer = Schema.Struct({
  slackUserId: SlackUserId,
  name: TrimmedNonEmptyString,
  gitlabUsername: Schema.optional(TrimmedNonEmptyString),
});
export type ReviewAskReviewer = typeof ReviewAskReviewer.Type;

export const ReviewAskAsk = Schema.Struct({
  reviewer: ReviewAskReviewer,
  where: ReviewAskWhere,
  channelId: SlackChannelId,
  state: Schema.Literals(["draft-saved", "waiting"]),
  message: Schema.String,
  askedHeadSha: Schema.NullOr(Schema.String),
  askedAt: IsoDateTime,
  savedAt: Schema.optional(IsoDateTime),
  sentAt: Schema.optional(IsoDateTime),
  permalink: Schema.optional(Schema.String),
});
export type ReviewAskAsk = typeof ReviewAskAsk.Type;

export const ReviewAskThreadInput = Schema.Struct({
  threadId: ThreadId,
  prUrl: TrimmedNonEmptyString,
});
export type ReviewAskThreadInput = typeof ReviewAskThreadInput.Type;

export const ReviewAskRecord = Schema.Struct({
  ...ReviewAskThreadInput.fields,
  dismissed: Schema.Boolean,
  ask: Schema.NullOr(ReviewAskAsk),
});
export type ReviewAskRecord = typeof ReviewAskRecord.Type;

export const ReviewerSuggestion = Schema.Struct({
  name: Schema.String,
  gitlabUsername: Schema.String,
  reasons: Schema.Array(Schema.String),
  slackUserId: Schema.NullOr(SlackUserId),
});
export type ReviewerSuggestion = typeof ReviewerSuggestion.Type;

export const ReviewerSuggestions = Schema.Struct({
  source: Schema.Literals(["reviewdesk", "gitlab", "none"]),
  people: Schema.Array(ReviewerSuggestion),
});
export type ReviewerSuggestions = typeof ReviewerSuggestions.Type;

export const SlackPerson = Schema.Struct({
  slackUserId: SlackUserId,
  name: Schema.String,
  title: Schema.optional(Schema.String),
});
export type SlackPerson = typeof SlackPerson.Type;

export const ReviewAskSuggestInput = Schema.Struct({
  ...ReviewAskThreadInput.fields,
  authorUsername: Schema.optional(Schema.String),
});
export type ReviewAskSuggestInput = typeof ReviewAskSuggestInput.Type;

export const ReviewAskSearchPeopleInput = Schema.Struct({
  query: Schema.NonEmptyString.check(Schema.isMaxLength(80)),
});
export type ReviewAskSearchPeopleInput = typeof ReviewAskSearchPeopleInput.Type;

export const ReviewAskSendInput = Schema.Struct({
  ...ReviewAskThreadInput.fields,
  reviewer: ReviewAskReviewer,
  where: ReviewAskWhere,
  message: Schema.NonEmptyString.check(Schema.isMaxLength(4_000)),
  markReadyFirst: Schema.Boolean,
  mode: Schema.Literals(["send", "draft"]),
  headSha: Schema.NullOr(Schema.String),
});
export type ReviewAskSendInput = typeof ReviewAskSendInput.Type;

export class ReviewAskError extends Schema.TaggedError<
  ReviewAskError,
  { readonly brand: unique symbol }
>()("ReviewAskError", {
  reason: Schema.Literals([
    "disabled",
    "slack-user-unresolved",
    "draft-exists",
    "ready-failed",
    "slack",
    "not-found",
  ]),
  message: Schema.String,
  slackError: Schema.optional(SlackError),
}) {}
