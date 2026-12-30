import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const PingFeature = Schema.Literals([
  "sidebar",
  "activity",
  "threads",
  "later",
  "drafts",
  "scheduledSend",
  "slashCommands",
  "mentions",
  "files",
  "linkPreviews",
  "search",
  "directory",
  "notifications",
  "shortcuts",
  "summaries",
  "emoji",
  "channelAdmin",
  "webhooks",
  "messageActions",
  "huddles",
]);
export type PingFeature = typeof PingFeature.Type;

/** Every Ping 0.5.0 feature flag, in the order Labs lists them. */
export const PING_FEATURES = PingFeature.literals;

const Flag = Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false)));

/** Ping features (Labs), one switch each. Off means Ping behaves exactly as it did before 0.5.0. */
export const PingFeatures = Schema.Struct({
  sidebar: Flag,
  activity: Flag,
  threads: Flag,
  later: Flag,
  drafts: Flag,
  scheduledSend: Flag,
  slashCommands: Flag,
  mentions: Flag,
  files: Flag,
  linkPreviews: Flag,
  search: Flag,
  directory: Flag,
  notifications: Flag,
  shortcuts: Flag,
  summaries: Flag,
  emoji: Flag,
  channelAdmin: Flag,
  webhooks: Flag,
  messageActions: Flag,
  huddles: Flag,
} satisfies Record<PingFeature, typeof Flag>);
export type PingFeatures = typeof PingFeatures.Type;

const FlagPatch = Schema.optionalKey(Schema.Boolean);

/** Only the flags given change. */
export const PingFeaturesPatch = Schema.Struct({
  sidebar: FlagPatch,
  activity: FlagPatch,
  threads: FlagPatch,
  later: FlagPatch,
  drafts: FlagPatch,
  scheduledSend: FlagPatch,
  slashCommands: FlagPatch,
  mentions: FlagPatch,
  files: FlagPatch,
  linkPreviews: FlagPatch,
  search: FlagPatch,
  directory: FlagPatch,
  notifications: FlagPatch,
  shortcuts: FlagPatch,
  summaries: FlagPatch,
  emoji: FlagPatch,
  channelAdmin: FlagPatch,
  webhooks: FlagPatch,
  messageActions: FlagPatch,
  huddles: FlagPatch,
} satisfies Record<PingFeature, typeof FlagPatch>);
