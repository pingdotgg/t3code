import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import * as Schema from "effect/Schema";

export const FeedbackFixId = Schema.String.check(Schema.isUUID());
// Private Connect-to-inbox metadata. A client can never supply its own attribution.
export const isFeedbackUsername = Schema.is(
  Schema.String.check(Schema.isPattern(/^[^@\s\p{C}]{1,64}$/u)),
);
export const FeedbackFixStatus = Schema.Literals([
  "queued",
  "working",
  "verifying",
  "review",
  "publishing",
  "published",
  "declined",
  "cancelled",
  "failed",
  "stale",
]);
export const FeedbackFixInput = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("submit"),
    id: FeedbackFixId,
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
    platform: Schema.Literals(["web", "desktop", "ios", "android", "nitro"]),
  }),
  Schema.Struct({ action: Schema.Literal("list") }),
  Schema.Struct({ action: Schema.Literal("cancel"), id: FeedbackFixId }),
]);
export type FeedbackFixInput = typeof FeedbackFixInput.Type;
export const FeedbackFixReceipt = Schema.Struct({
  id: FeedbackFixId,
  text: Schema.String,
  status: FeedbackFixStatus,
  note: Schema.String,
  commitId: Schema.NullOr(Schema.String),
});
export type FeedbackFixReceipt = typeof FeedbackFixReceipt.Type;
export const FeedbackFixResponse = Schema.Array(FeedbackFixReceipt);
export const FEEDBACK_ORIGIN = "https://s3-feedback.alexjamesgodfrey.workers.dev";
export const FEEDBACK_ISSUER = "https://clerk.bpafreereceipts.com";
