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
  slackWebUrl,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { SlackConversationInfo } from "./SlackDirectory.ts";
import type { SlackToolResponse } from "./SlackGateway.ts";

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
