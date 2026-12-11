import {
  isSlackUnread,
  maxSlackTs,
  type SlackActivityReason,
  SlackChannelId,
  type SlackConversationKind,
  type SlackMessage,
  slackMessageKey,
  type SlackPerson,
  slackPreviewText,
  type SlackRow,
  SlackTeamId,
  SlackTs,
  slackUnlabelledMentionIds,
  SlackUserId,
  slackWebUrl,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { SlackConversationInfo } from "./SlackDirectory.ts";
import type { SlackToolResponse } from "./SlackGateway.ts";
import type {
  SlackStoredConversation,
  SlackStoredMessage,
  SlackStoredPerson,
} from "./SlackStore.ts";

type SearchMessage = NonNullable<
  NonNullable<SlackToolResponse<"slack_search">["results"]>["messages"]
>[number];
type HistoryMessage = NonNullable<
  SlackToolResponse<"slack_get_channel_history">["messages"]
>[number];

const decodeChannelId = Schema.decodeUnknownSync(SlackChannelId);
const decodeTs = Schema.decodeUnknownSync(SlackTs);
const decodeOptionalTs = Schema.decodeUnknownOption(SlackTs);
const decodeTeamId = Schema.decodeUnknownOption(SlackTeamId);
const decodeUserId = Schema.decodeUnknownOption(SlackUserId);

// Duplicates `SLACKBOT_ID` because `SlackDirectory` imports this module.
const SLACKBOT_USER_ID = "USLACKBOT";
/** Slack's subtype for bot posts; the local copy also uses it for any message that has a bot id. */
const BOT_MESSAGE_SUBTYPE = "bot_message";
const MAX_REPLY_PEOPLE = 3;

type StoredPeople = ReadonlyMap<string, SlackStoredPerson>;

export function conversationKindFromId(channelId: SlackChannelId): SlackConversationKind {
  if (channelId.startsWith("D")) return "dm";
  if (channelId.startsWith("G")) return "group-dm";
  return "channel";
}

export function threadTsFromPermalink(permalink: string | undefined): SlackTs | undefined {
  if (permalink === undefined) return undefined;
  const value = URL.parse(permalink)?.searchParams.get("thread_ts");
  return Option.getOrUndefined(decodeOptionalTs(value));
}

interface RowContext {
  readonly teamId: SlackTeamId | undefined;
  readonly info: SlackConversationInfo | undefined;
  readonly author: SlackPerson | null;
  readonly seenTs: SlackTs | undefined;
  readonly reason?: SlackActivityReason;
  readonly withUnreadCount?: boolean;
  readonly userNames?: ReadonlyMap<string, string> | undefined;
}

interface RowFields extends RowContext {
  readonly channelId: SlackChannelId;
  readonly ts: SlackTs;
  readonly threadTs?: SlackTs | undefined;
  readonly name?: string | undefined;
  readonly text: string;
  readonly permalink?: string | undefined;
  readonly replyCount?: number | undefined;
  readonly readable?: boolean;
}

export function searchMessageText(message: SearchMessage): string {
  return message.content ?? "";
}

export function historyMessageText(message: HistoryMessage): string {
  return message.text_resolved ?? message.text ?? "";
}

export function knownSlackCount(info: SlackConversationInfo | undefined): number | undefined {
  return info?.degraded ? undefined : info?.unreadCountDisplay;
}

function buildRow(input: RowFields): SlackRow {
  const { channelId, ts, threadTs, info } = input;
  const teamId = input.teamId ?? info?.summary.teamId;
  const ref = { channelId, ...(threadTs === undefined ? {} : { threadTs }) };
  const summary = info?.summary ?? {
    id: channelId,
    kind: conversationKindFromId(channelId),
    name: input.name ?? null,
  };
  const readable = input.readable ?? info?.readable ?? true;
  const unread =
    readable &&
    isSlackUnread({
      latestTs: maxSlackTs(ts, info?.latestTs),
      slackLastReadTs: info?.slackLastReadTs,
      seenTs: input.seenTs,
    });
  const slackCount = input.withUnreadCount && readable ? knownSlackCount(info) : undefined;
  return {
    key: slackMessageKey(channelId, ts),
    ref,
    conversation: { ...summary, ...(teamId === undefined ? {} : { teamId }) },
    author: input.author,
    ts,
    preview: readable ? slackPreviewText(input.text, input.userNames) : "",
    ...(input.reason === undefined ? {} : { reason: input.reason }),
    unread,
    unreadCount: slackCount === undefined ? null : unread ? slackCount : 0,
    readable,
    permalink: input.permalink || (teamId === undefined ? "" : slackWebUrl({ ...ref, teamId })),
    ...(input.replyCount === undefined ? {} : { replyCount: input.replyCount }),
  };
}

export function rowFromSearchMessage(
  input: RowContext & { readonly message: SearchMessage; readonly threadTs?: SlackTs },
): SlackRow {
  const { message } = input;
  return buildRow({
    ...input,
    channelId: decodeChannelId(message.channel_id),
    ts: decodeTs(message.message_ts),
    teamId: input.teamId ?? Option.getOrUndefined(decodeTeamId(message.team_id)),
    threadTs: input.threadTs ?? threadTsFromPermalink(message.permalink),
    name: message.channel_name,
    text: searchMessageText(message),
    permalink: message.permalink,
  });
}

export function rowFromHistoryMessage(
  input: RowContext & {
    readonly channelId: SlackChannelId;
    readonly message: HistoryMessage;
    readonly permalink?: string;
  },
): SlackRow {
  const { message } = input;
  return buildRow({
    ...input,
    ts: decodeTs(message.ts),
    threadTs:
      Option.getOrUndefined(decodeOptionalTs(message.thread_ts)) ??
      threadTsFromPermalink(input.permalink),
    text: historyMessageText(message),
    replyCount: message.reply_count,
  });
}

export function unreadableRow(input: {
  readonly channelId: SlackChannelId;
  readonly ts: SlackTs;
  readonly threadTs?: SlackTs;
  readonly teamId: SlackTeamId | undefined;
  readonly reason?: SlackActivityReason;
  readonly author: SlackPerson | null;
}): SlackRow {
  return buildRow({ ...input, info: undefined, seenTs: undefined, text: "", readable: false });
}

export function messageFromHistory(input: {
  readonly message: HistoryMessage;
  readonly author: SlackPerson | null;
}): SlackMessage {
  const { message } = input;
  const threadTs = Option.getOrUndefined(decodeOptionalTs(message.thread_ts));
  const latestReplyTs = Option.getOrUndefined(decodeOptionalTs(message.latest_reply));
  return {
    ts: decodeTs(message.ts),
    ...(threadTs === undefined ? {} : { threadTs }),
    author: input.author,
    text: message.text_resolved ?? message.text ?? "",
    ...(message.reply_count === undefined ? {} : { replyCount: message.reply_count }),
    ...(latestReplyTs === undefined ? {} : { latestReplyTs }),
    files:
      message.files?.map(({ name, permalink }) => ({
        name: name ?? "",
        ...(permalink === undefined ? {} : { permalink }),
      })) ?? [],
  };
}

export function storedMessageFromHistory(
  channelId: string,
  message: HistoryMessage,
  fetchedAt: number,
): SlackStoredMessage | undefined {
  const ts = Option.getOrUndefined(decodeOptionalTs(message.ts));
  if (ts === undefined) return undefined;
  return {
    channelId,
    ts,
    threadTs: Option.getOrNull(decodeOptionalTs(message.thread_ts)),
    userId: message.user || null,
    authorName: message.author_name ?? null,
    text: historyMessageText(message),
    subtype: message.bot_id === undefined ? null : BOT_MESSAGE_SUBTYPE,
    files:
      message.files?.map(({ name, permalink }) => ({
        name: name ?? "",
        ...(permalink === undefined ? {} : { permalink }),
      })) ?? [],
    reactions:
      message.reactions?.map(({ name, count, users }) => ({ name, count, userIds: users ?? [] })) ??
      [],
    replyCount: message.reply_count ?? 0,
    replyUserIds: message.reply_users ?? [],
    latestReplyTs: Option.getOrNull(decodeOptionalTs(message.latest_reply)),
    editedTs: message.edited?.ts ?? null,
    permalink: null,
    fetchedAt,
  };
}

export function storedMessageFromSearch(
  message: SearchMessage,
  threadTs: SlackTs | undefined,
  fetchedAt: number,
): SlackStoredMessage {
  return {
    channelId: message.channel_id,
    ts: message.message_ts,
    threadTs: threadTs ?? null,
    userId: message.author_user_id || null,
    authorName: message.author_name ?? null,
    text: searchMessageText(message),
    subtype: message.is_author_bot ? BOT_MESSAGE_SUBTYPE : null,
    files: [],
    reactions: [],
    replyCount: 0,
    replyUserIds: [],
    latestReplyTs: null,
    editedTs: null,
    permalink: message.permalink ?? null,
    fetchedAt,
  };
}

export function storedConversationFromInfo(
  info: SlackConversationInfo,
  updatedAt: number,
): SlackStoredConversation {
  return {
    id: info.summary.id,
    kind: info.summary.kind,
    name: info.summary.name,
    topic: info.topic ?? null,
    teamId: info.summary.teamId ?? null,
    dmUserId: null,
    lastReadTs: info.slackLastReadTs ?? null,
    unreadCount: info.unreadCountDisplay ?? null,
    latestTs: info.latestTs ?? null,
    readable: info.readable,
    updatedAt,
  };
}

export function storedPersonName(person: SlackStoredPerson): string | null {
  return person.name?.trim() || person.displayName?.trim() || person.realName?.trim() || null;
}

export function conversationInfoFromStored(
  channelId: SlackChannelId,
  conversation: SlackStoredConversation,
  people: StoredPeople,
): SlackConversationInfo {
  const dmPerson =
    conversation.dmUserId === null ? undefined : people.get(conversation.dmUserId);
  const teamId = Option.getOrUndefined(decodeTeamId(conversation.teamId));
  return {
    summary: {
      id: channelId,
      kind: conversation.kind,
      name: conversation.name ?? (dmPerson === undefined ? null : storedPersonName(dmPerson)),
      ...(teamId === undefined ? {} : { teamId }),
    },
    ...(conversation.topic === null ? {} : { topic: conversation.topic }),
    slackLastReadTs: Option.getOrUndefined(decodeOptionalTs(conversation.lastReadTs)),
    latestTs: Option.getOrUndefined(decodeOptionalTs(conversation.latestTs)),
    unreadCountDisplay: conversation.unreadCount ?? undefined,
    readable: conversation.readable,
    degraded: false,
  };
}

function personFromStored(id: SlackUserId, person: SlackStoredPerson | undefined): SlackPerson {
  return {
    id,
    name: person === undefined ? null : storedPersonName(person),
    isBot: person?.isBot === true || id === SLACKBOT_USER_ID,
    ...(person?.avatarUrl ? { avatarUrl: person.avatarUrl } : {}),
  };
}

/** A name posted with the message wins over the directory's, as Slack shows it. */
export function storedMessageAuthor(
  message: SlackStoredMessage,
  people: StoredPeople,
): SlackPerson | null {
  const id = Option.getOrUndefined(decodeUserId(message.userId));
  const person = id === undefined ? undefined : people.get(id);
  const isBot =
    message.subtype === BOT_MESSAGE_SUBTYPE || id === SLACKBOT_USER_ID || person?.isBot === true;
  const inlineName = message.authorName?.trim();
  if (id === undefined) {
    if (inlineName) return { name: inlineName, isBot };
    return isBot ? { name: null, isBot } : null;
  }
  const known = personFromStored(id, person);
  return { ...known, name: inlineName || known.name, isBot };
}

/** User ids a stored message needs from the directory to show its author, mentions and repliers. */
export function storedMessagePeopleIds(message: SlackStoredMessage): ReadonlyArray<string> {
  return [
    ...(message.userId === null ? [] : [message.userId]),
    ...slackUnlabelledMentionIds(message.text),
    ...message.replyUserIds.slice(0, MAX_REPLY_PEOPLE),
  ];
}

export function storedMentionNames(text: string, people: StoredPeople): Map<string, string> {
  const names = new Map<string, string>();
  for (const id of slackUnlabelledMentionIds(text)) {
    const person = people.get(id);
    const name = person === undefined ? null : storedPersonName(person);
    if (name !== null) names.set(id, name);
  }
  return names;
}

export function rowFromStoredMessage(
  input: RowContext & {
    readonly channelId: SlackChannelId;
    /** The row's conversation, which for a channel row is the channel even when the message is a thread parent. */
    readonly threadTs: SlackTs | undefined;
    readonly message: SlackStoredMessage;
    readonly replyCount?: number | undefined;
  },
): SlackRow {
  const { message } = input;
  return buildRow({
    ...input,
    ts: decodeTs(message.ts),
    text: message.text,
    permalink: message.permalink ?? undefined,
  });
}

export function messageFromStored(input: {
  readonly message: SlackStoredMessage;
  readonly people: StoredPeople;
  /** The connected user, whose reactions are marked as theirs. */
  readonly me: SlackUserId | undefined;
}): SlackMessage {
  const { message, people, me } = input;
  const threadTs = Option.getOrUndefined(decodeOptionalTs(message.threadTs));
  const latestReplyTs = Option.getOrUndefined(decodeOptionalTs(message.latestReplyTs));
  const reactions = message.reactions.map(({ name, count, userIds }) => ({
    name,
    count,
    mine: me !== undefined && userIds.includes(me),
  }));
  const replyPeople = message.replyUserIds.slice(0, MAX_REPLY_PEOPLE).flatMap((userId) =>
    Option.match(decodeUserId(userId), {
      onNone: () => [],
      onSome: (id) => [personFromStored(id, people.get(id))],
    }),
  );
  return {
    ts: decodeTs(message.ts),
    ...(threadTs === undefined ? {} : { threadTs }),
    author: storedMessageAuthor(message, people),
    text: message.text,
    ...(message.replyCount > 0 ? { replyCount: message.replyCount } : {}),
    ...(latestReplyTs === undefined ? {} : { latestReplyTs }),
    ...(reactions.length === 0 ? {} : { reactions }),
    ...(replyPeople.length === 0 ? {} : { replyPeople }),
    files: message.files.map(({ name, permalink }) => ({
      name,
      ...(permalink === undefined ? {} : { permalink }),
    })),
  };
}

function offsetTs(ts: SlackTs, offset: bigint): string {
  const micros = BigInt(ts.replace(".", "")) + offset;
  const negative = micros < 0n;
  const digits = (negative ? -micros : micros).toString().padStart(7, "0");
  return `${negative ? "-" : ""}${digits.slice(0, -6)}.${digits.slice(-6)}`;
}

export function tsBefore(ts: SlackTs): string {
  return offsetTs(ts, -1n);
}

export function tsAfter(ts: SlackTs): string {
  return offsetTs(ts, 1n);
}
