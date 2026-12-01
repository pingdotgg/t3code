import {
  type SlackChannelId,
  type SlackConversationSummary,
  type SlackError,
  type SlackPerson,
  slackPreviewText,
  slackUnlabelledMentionIds,
  SlackTs,
  SlackUserId,
} from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { SlackGateway, type SlackToolResponse } from "./SlackGateway.ts";
import { conversationKindFromId } from "./slackRows.ts";

export interface SlackConversationInfo {
  readonly summary: SlackConversationSummary;
  readonly topic?: string;
  readonly slackLastReadTs: SlackTs | undefined;
  readonly latestTs: SlackTs | undefined;
  readonly unreadCountDisplay: number | undefined;
  readonly readable: boolean;
  readonly degraded: boolean;
}

export class SlackDirectory extends Context.Service<
  SlackDirectory,
  {
    readonly person: (userId: SlackUserId) => Effect.Effect<SlackPerson>;
    readonly conversation: (
      channelId: SlackChannelId,
    ) => Effect.Effect<SlackConversationInfo, SlackError>;
    readonly invalidateConversation: (channelId: SlackChannelId) => Effect.Effect<void>;
  }
>()("t3/slack/SlackDirectory") {}

type Channel = SlackToolResponse<"slack_get_channel_info">["channel"];

const decodeUserId = Schema.decodeUnknownOption(SlackUserId);
const decodeTs = Schema.decodeUnknownOption(SlackTs);

/** Slackbot messages carry this user id and no bot id. */
export const SLACKBOT_ID = "USLACKBOT";

function conversationKind(channelId: SlackChannelId, channel: Channel) {
  if (channel?.is_im) return "dm";
  if (channel?.is_mpim) return "group-dm";
  if (channel?.is_private) return "private-channel";
  return conversationKindFromId(channelId);
}

export const make = Effect.gen(function* () {
  const gateway = yield* SlackGateway;

  const fetchPerson = Effect.fn("SlackDirectory.fetchPerson")(function* (userId: SlackUserId) {
    const { profile } = yield* gateway.call("slack_get_user_profile", { user_id: userId });
    return {
      id: userId,
      name: profile?.display_name?.trim() || profile?.real_name?.trim() || null,
      isBot: profile?.bot_id !== undefined || userId === SLACKBOT_ID,
    };
  });
  const people = yield* Cache.make({
    capacity: 2000,
    lookup: (userId: SlackUserId) =>
      Effect.cachedWithTTL(fetchPerson(userId), (exit) => {
        if (Exit.isSuccess(exit)) return "24 hours";
        const reason = Option.getOrUndefined(Cause.findErrorOption(exit.cause))?.reason;
        return reason === "missing-scope" || reason === "not-found" ? "5 minutes" : 0;
      }),
  });
  const person = Effect.fn("SlackDirectory.person")(function* (userId: SlackUserId) {
    return yield* Effect.flatten(Cache.get(people, userId)).pipe(
      Effect.orElseSucceed(() => ({ id: userId, name: null, isBot: false })),
    );
  });

  const fetchChannel = Effect.fn("SlackDirectory.fetchChannel")(function* (
    channelId: SlackChannelId,
  ) {
    const { channel } = yield* gateway.call("slack_get_channel_info", { channel_id: channelId });
    if (channel === undefined) return undefined;
    const kind = conversationKind(channelId, channel);
    const description =
      kind === "channel" || kind === "private-channel"
        ? channel.topic?.value?.trim() || channel.purpose?.value?.trim()
        : undefined;
    return {
      kind,
      name: channel.name || null,
      topic: description ? slackPreviewText(description) : undefined,
      userId: Option.getOrUndefined(decodeUserId(channel.user)),
      slackLastReadTs: Option.getOrUndefined(decodeTs(channel.last_read)),
      latestTs: Option.getOrUndefined(decodeTs(channel.latest?.ts)),
      unreadCountDisplay: channel.unread_count_display,
    };
  });
  // Publish the per-channel cache before starting I/O so invalidation can detach a pending lookup.
  const markers = yield* Cache.make({
    capacity: 2000,
    lookup: (channelId: SlackChannelId) =>
      Effect.cachedWithTTL(fetchChannel(channelId), (exit) => {
        if (Exit.isSuccess(exit)) return "60 seconds";
        const reason = Option.getOrUndefined(Cause.findErrorOption(exit.cause))?.reason;
        return reason === "missing-scope" || reason === "not-found" ? "60 seconds" : 0;
      }),
  });

  const fetchName = Effect.fn("SlackDirectory.fetchName")(function* (channelId: SlackChannelId) {
    const channel = yield* Effect.flatten(Cache.get(markers, channelId));
    if (channel?.kind !== "dm") return channel?.name ?? null;

    return channel.userId === undefined ? null : (yield* person(channel.userId)).name;
  });
  const names = yield* Cache.make({
    capacity: 2000,
    lookup: (channelId: SlackChannelId) =>
      Effect.cachedWithTTL(fetchName(channelId), (exit) => {
        if (!Exit.isSuccess(exit)) return 0;
        return exit.value === null ? "5 minutes" : "1 hour";
      }),
  });

  const conversation = Effect.fn("SlackDirectory.conversation")(
    function* (channelId: SlackChannelId): Effect.fn.Return<SlackConversationInfo, SlackError> {
      const channel = yield* Effect.flatten(Cache.get(markers, channelId));
      const name =
        channel === undefined ? null : yield* Effect.flatten(Cache.get(names, channelId));
      const topic = channel?.topic;
      return {
        summary: { id: channelId, kind: channel?.kind ?? conversationKindFromId(channelId), name },
        ...(topic === undefined ? {} : { topic }),
        slackLastReadTs: channel?.slackLastReadTs,
        latestTs: channel?.latestTs,
        unreadCountDisplay: channel?.unreadCountDisplay,
        readable: true,
        degraded: false,
      };
    },
    (effect, channelId) =>
      effect.pipe(
        Effect.catchTags({
          SlackError: (error) => {
            if (error.reason !== "missing-scope" && error.reason !== "not-found") {
              return Effect.fail(error);
            }
            return Effect.succeed({
              summary: { id: channelId, kind: conversationKindFromId(channelId), name: null },
              slackLastReadTs: undefined,
              latestTs: undefined,
              unreadCountDisplay: undefined,
              readable: error.reason !== "not-found",
              degraded: error.reason === "missing-scope",
            });
          },
        }),
      ),
  );

  const invalidateConversation = Effect.fn("SlackDirectory.invalidateConversation")(function* (
    channelId: SlackChannelId,
  ) {
    yield* Cache.invalidate(markers, channelId);
  });

  return SlackDirectory.of({ person, conversation, invalidateConversation });
});

/** A long message must not fan out into hundreds of profile lookups before its preview is cut. */
const MAX_MENTION_LOOKUPS = 8;

/** Names for the first few unlabelled mentions in `mrkdwn`; an id Slack cannot name is left out. */
export const mentionNames = Effect.fn("SlackDirectory.mentionNames")(function* (
  directory: SlackDirectory["Service"],
  mrkdwn: string,
) {
  const names = new Map<string, string>();
  yield* Effect.forEach(
    slackUnlabelledMentionIds(mrkdwn).slice(0, MAX_MENTION_LOOKUPS),
    (id) =>
      Option.match(decodeUserId(id), {
        onNone: () => Effect.void,
        onSome: (userId) =>
          directory.person(userId).pipe(
            Effect.map(({ name }) => {
              if (name !== null) names.set(id, name);
            }),
          ),
      }),
    { concurrency: 4, discard: true },
  );
  return names;
});
