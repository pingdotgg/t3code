import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const SLACK_DEFAULT_COMMAND = "mcp-gateway";
const SLACK_PREVIEW_MAX_CHARS = 160;
export const SLACK_SEARCH_PER_MINUTE = 10;
export const SLACK_SEARCH_PER_DAY = 500;
export const SLACK_LIST_STALE_MS = 300_000;
export const SLACK_LOCAL_HISTORY_DAYS = 30;
const SLACK_SEND_MAX_CHARS = 40_000;

export const SlackChannelId = TrimmedNonEmptyString.check(
  Schema.isPattern(/^[CDG][A-Z0-9]{2,}$/),
).pipe(Schema.brand("SlackChannelId"));
export type SlackChannelId = typeof SlackChannelId.Type;

export const SlackUserId = TrimmedNonEmptyString.check(Schema.isPattern(/^[UW][A-Z0-9]{2,}$/)).pipe(
  Schema.brand("SlackUserId"),
);
export type SlackUserId = typeof SlackUserId.Type;

export const SlackTeamId = TrimmedNonEmptyString.check(Schema.isPattern(/^[TE][A-Z0-9]{2,}$/)).pipe(
  Schema.brand("SlackTeamId"),
);
export type SlackTeamId = typeof SlackTeamId.Type;

export const SlackTs = TrimmedNonEmptyString.check(Schema.isPattern(/^\d{1,12}\.\d{6}$/)).pipe(
  Schema.brand("SlackTs"),
);
export type SlackTs = typeof SlackTs.Type;

export const SlackConversationKind = Schema.Literals([
  "channel",
  "private-channel",
  "dm",
  "group-dm",
]);
export type SlackConversationKind = typeof SlackConversationKind.Type;

export const SlackActivityReason = Schema.Literals(["mention", "dm", "thread"]);
export type SlackActivityReason = typeof SlackActivityReason.Type;

export const SlackListTab = Schema.Literals(["dms", "threads", "channels"]);
export type SlackListTab = typeof SlackListTab.Type;

export const SlackErrorReason = Schema.Literals([
  "missing-tool",
  "unauthenticated",
  "not-found",
  "rate-limited",
  "missing-scope",
  "unavailable",
  "failed",
]);
export type SlackErrorReason = typeof SlackErrorReason.Type;

export const SlackNotConnectedReason = Schema.Literals([
  "missing-tool",
  "unauthenticated",
  "no-slack",
  "unavailable",
]);
export type SlackNotConnectedReason = typeof SlackNotConnectedReason.Type;

export class SlackError extends Schema.TaggedError<SlackError>()("SlackError", {
  reason: SlackErrorReason,
  message: Schema.String,
  retryAfterSeconds: Schema.optional(NonNegativeInt),
  neededScope: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {}

/** The write may have reached Slack, and a read-back did not find the message. */
export class SlackSendUnconfirmed extends Schema.TaggedError<SlackSendUnconfirmed>()(
  "SlackSendUnconfirmed",
  { message: Schema.String },
) {}

export const SlackConversationRef = Schema.Struct({
  channelId: SlackChannelId,
  threadTs: Schema.optional(SlackTs),
});
export type SlackConversationRef = typeof SlackConversationRef.Type;

export const SlackPerson = Schema.Struct({
  id: Schema.optional(SlackUserId),
  name: Schema.NullOr(Schema.String),
  isBot: Schema.Boolean,
  /** Slack's `image_72` URL; absent when the person has no photo. */
  avatarUrl: Schema.optional(Schema.String),
});
export type SlackPerson = typeof SlackPerson.Type;

export const SlackConversationSummary = Schema.Struct({
  id: SlackChannelId,
  kind: SlackConversationKind,
  name: Schema.NullOr(Schema.String),
  teamId: Schema.optional(SlackTeamId),
  /** Set only on the reader's summary. */
  topic: Schema.optional(Schema.String),
});
export type SlackConversationSummary = typeof SlackConversationSummary.Type;

export const SlackRow = Schema.Struct({
  key: Schema.String,
  ref: SlackConversationRef,
  conversation: SlackConversationSummary,
  author: Schema.NullOr(SlackPerson),
  ts: SlackTs,
  preview: Schema.String,
  reason: Schema.optional(SlackActivityReason),
  unread: Schema.Boolean,
  /**
   * Slack's unread count for DM and group-DM rows (DMs list and Activity). A read row with a known
   * count shows zero; thread and channel rows, and rows Slack refused, carry null.
   */
  unreadCount: Schema.NullOr(NonNegativeInt),
  /** A row Slack refuses to read can still link to the conversation in Slack. */
  readable: Schema.Boolean,
  permalink: Schema.String,
  replyCount: Schema.optional(NonNegativeInt),
});
export type SlackRow = typeof SlackRow.Type;

export const SlackReaction = Schema.Struct({
  name: Schema.String,
  count: NonNegativeInt,
  mine: Schema.Boolean,
});
export type SlackReaction = typeof SlackReaction.Type;

export const SlackMessage = Schema.Struct({
  ts: SlackTs,
  threadTs: Schema.optional(SlackTs),
  author: Schema.NullOr(SlackPerson),
  text: Schema.String,
  replyCount: Schema.optional(NonNegativeInt),
  latestReplyTs: Schema.optional(SlackTs),
  reactions: Schema.optional(Schema.Array(SlackReaction)),
  /** At most three people, most recent replier first. */
  replyPeople: Schema.optional(Schema.Array(SlackPerson)),
  files: Schema.Array(
    Schema.Struct({ name: Schema.String, permalink: Schema.optional(Schema.String) }),
  ),
});
export type SlackMessage = typeof SlackMessage.Type;

export const SlackConversation = Schema.Struct({
  ref: SlackConversationRef,
  conversation: SlackConversationSummary,
  messages: Schema.Array(SlackMessage),
  nextCursor: Schema.optional(Schema.String),
  unread: Schema.Boolean,
  slackLastReadTs: Schema.optional(SlackTs),
  seenTs: Schema.optional(SlackTs),
  permalink: Schema.String,
});
export type SlackConversation = typeof SlackConversation.Type;

export const SlackConversationList = Schema.Struct({
  tab: SlackListTab,
  rows: Schema.Array(SlackRow),
  fetchedAt: IsoDateTime,
  stale: Schema.Boolean,
  degraded: Schema.Boolean,
});
export type SlackConversationList = typeof SlackConversationList.Type;

export const SlackSearchHit = Schema.Struct({
  row: SlackRow,
  text: Schema.optional(Schema.String),
});
export type SlackSearchHit = typeof SlackSearchHit.Type;

export const SlackSearchResult = Schema.Struct({
  query: Schema.String,
  hits: Schema.Array(SlackSearchHit),
  nextCursor: Schema.optional(Schema.String),
});
export type SlackSearchResult = typeof SlackSearchResult.Type;

export const SlackConnectionStatus = Schema.Union([
  Schema.TaggedStruct("connected", {
    userId: SlackUserId,
    teamId: Schema.optional(SlackTeamId),
  }),
  Schema.TaggedStruct("not-connected", {
    reason: SlackNotConnectedReason,
    command: Schema.String,
  }),
  Schema.TaggedStruct("reconnecting", {
    userId: Schema.optional(SlackUserId),
    teamId: Schema.optional(SlackTeamId),
    retryAt: Schema.optional(IsoDateTime),
  }),
]);
export type SlackConnectionStatus = typeof SlackConnectionStatus.Type;

export const SlackStreamEvent = Schema.Union([
  Schema.TaggedStruct("snapshot", {
    status: SlackConnectionStatus,
    activity: Schema.Array(SlackRow),
  }),
  Schema.TaggedStruct("status", { status: SlackConnectionStatus }),
  Schema.TaggedStruct("activity-upsert", { row: SlackRow }),
  Schema.TaggedStruct("activity-remove", { key: Schema.String }),
  Schema.TaggedStruct("lists-invalidated", { tabs: Schema.Array(SlackListTab) }),
  Schema.TaggedStruct("conversation-changed", { ref: SlackConversationRef, latestTs: SlackTs }),
]);
export type SlackStreamEvent = typeof SlackStreamEvent.Type;

export interface SlackActivityState {
  readonly status: SlackConnectionStatus;
  readonly rows: ReadonlyArray<SlackRow>;
  readonly listsVersion: Readonly<Record<SlackListTab, number>>;
  /** The newest change seen per conversation, keyed by `slackConversationKey`. */
  readonly conversationVersions?: Readonly<Record<string, SlackTs>>;
}

export const SlackListInput = Schema.Struct({ tab: SlackListTab });
export type SlackListInput = typeof SlackListInput.Type;

export const SlackSearchInput = Schema.Struct({
  query: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 }))),
  cursor: Schema.optional(Schema.String),
});
export type SlackSearchInput = typeof SlackSearchInput.Type;

const SlackReadLimit = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }));

export const SlackReadInput = Schema.Struct({
  ...SlackConversationRef.fields,
  limit: Schema.optional(SlackReadLimit),
  cursor: Schema.optional(Schema.String),
  after: Schema.optional(SlackTs),
});
export type SlackReadInput = typeof SlackReadInput.Type;

export const SlackReadThreadInput = Schema.Struct({
  channelId: SlackChannelId,
  threadTs: SlackTs,
  limit: Schema.optional(SlackReadLimit),
});
export type SlackReadThreadInput = typeof SlackReadThreadInput.Type;

export const SlackMarkSeenInput = Schema.Struct({
  ...SlackConversationRef.fields,
  ts: SlackTs,
});
export type SlackMarkSeenInput = typeof SlackMarkSeenInput.Type;

export const SlackSendMessageInput = Schema.Struct({
  channelId: SlackChannelId,
  threadTs: Schema.optional(SlackTs),
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(SLACK_SEND_MAX_CHARS)),
});
export type SlackSendMessageInput = typeof SlackSendMessageInput.Type;

export const SlackSendMessageResult = Schema.Struct({ message: SlackMessage });
export type SlackSendMessageResult = typeof SlackSendMessageResult.Type;

export const SlackActivityKeyInput = Schema.Struct({ key: Schema.String });
export type SlackActivityKeyInput = typeof SlackActivityKeyInput.Type;

export function compareSlackTs(a: SlackTs, b: SlackTs): number {
  const seconds = Number(a.slice(0, -7)) - Number(b.slice(0, -7));
  return seconds || Number(a.slice(-6)) - Number(b.slice(-6));
}

export function maxSlackTs(...values: ReadonlyArray<SlackTs | undefined>): SlackTs | undefined {
  let latest: SlackTs | undefined;
  for (const value of values) {
    if (value !== undefined && (latest === undefined || compareSlackTs(value, latest) > 0)) {
      latest = value;
    }
  }
  return latest;
}

/** A message is unread when it is newer than both read markers. Missing markers impose no bound. */
export function isSlackUnread(input: {
  latestTs: SlackTs | undefined;
  slackLastReadTs: SlackTs | undefined;
  seenTs: SlackTs | undefined;
}): boolean {
  if (input.latestTs === undefined) return false;
  const latestRead = maxSlackTs(input.slackLastReadTs, input.seenTs);
  return latestRead === undefined || compareSlackTs(input.latestTs, latestRead) > 0;
}

/** Seen state uses the channel ID alone or the compound key `<channelId>/<threadTs>`. */
export function slackConversationKey(ref: SlackConversationRef): string {
  return ref.threadTs === undefined ? ref.channelId : `${ref.channelId}/${ref.threadTs}`;
}

/** Activity rows and dismissals share the key `<channelId>@<ts>`. */
export function slackMessageKey(channelId: SlackChannelId, ts: SlackTs): string {
  return `${channelId}@${ts}`;
}

const slackEntities = { amp: "&", lt: "<", gt: ">" };

const slackUserMention = () => /<@([UW][A-Z0-9]{2,})(?:\|([^<>]*))?>/g;

/** Ids of mentions that carry no label, in order of appearance without repeats. */
export function slackUnlabelledMentionIds(mrkdwn: string): ReadonlyArray<string> {
  const ids = new Set<string>();
  for (const [, id, label] of mrkdwn.matchAll(slackUserMention())) {
    if (id !== undefined && !label) ids.add(id);
  }
  return [...ids];
}

/** `userNames` maps user ids to display names for mentions that carry no label of their own. */
export function slackPreviewText(mrkdwn: string, userNames?: ReadonlyMap<string, string>): string {
  const text = mrkdwn
    .replace(
      slackUserMention(),
      (_match, id: string, label: string | undefined) => `@${label || userNames?.get(id) || id}`,
    )
    .replace(/<#([CDG][A-Z0-9]{2,})(?:\|([^<>]*))?>/g, (_match, id, name) => `#${name || id}`)
    .replace(
      /<([a-z][a-z\d+.-]*:[^<>\s|]+)(?:\|([^<>]*))?>/gi,
      (_match, url, label) => label || url,
    )
    .replace(
      /&(amp|lt|gt);/g,
      (_match, entity: keyof typeof slackEntities) => slackEntities[entity],
    )
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= SLACK_PREVIEW_MAX_CHARS) return text;

  let count = 0;
  let end = 0;
  for (const character of text) {
    if (count === SLACK_PREVIEW_MAX_CHARS) return `${text.slice(0, end)}…`;
    count++;
    if (count < SLACK_PREVIEW_MAX_CHARS) end += character.length;
  }
  return text;
}

export function slackWebUrl(input: {
  teamId: SlackTeamId;
  channelId: SlackChannelId;
  threadTs?: SlackTs;
}): string {
  const channelUrl = `https://app.slack.com/client/${input.teamId}/${input.channelId}`;
  return input.threadTs === undefined
    ? channelUrl
    : `${channelUrl}/thread/${input.channelId}-${input.threadTs}`;
}

export function applySlackStreamEvent(
  state: SlackActivityState | undefined,
  event: SlackStreamEvent,
): SlackActivityState | undefined {
  if (event._tag === "snapshot") {
    return {
      status: event.status,
      rows: event.activity,
      listsVersion: state?.listsVersion ?? { dms: 0, threads: 0, channels: 0 },
      ...(state?.conversationVersions === undefined
        ? {}
        : { conversationVersions: state.conversationVersions }),
    };
  }
  if (state === undefined) return undefined;

  switch (event._tag) {
    case "status":
      return { ...state, status: event.status };
    case "activity-upsert": {
      const rows = state.rows.filter((row) => row.key !== event.row.key);
      rows.push(event.row);
      rows.sort((a, b) => compareSlackTs(b.ts, a.ts));
      return { ...state, rows };
    }
    case "activity-remove":
      return { ...state, rows: state.rows.filter((row) => row.key !== event.key) };
    case "lists-invalidated": {
      const listsVersion = { ...state.listsVersion };
      for (const tab of event.tabs) listsVersion[tab]++;
      return { ...state, listsVersion };
    }
    case "conversation-changed":
      return {
        ...state,
        conversationVersions: {
          ...state.conversationVersions,
          [slackConversationKey(event.ref)]: event.latestTs,
        },
      };
  }
}

export function slackUnseenCount(state: SlackActivityState | undefined): number {
  return state?.rows.reduce((total, row) => total + Number(row.unread), 0) ?? 0;
}
