import {
  type SlackChannelId,
  type SlackConversationSummary,
  SlackError,
  type SlackPerson,
  slackPreviewText,
  slackUnlabelledMentionIds,
  SlackTs,
  SlackUserId,
} from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { SlackGateway, type SlackToolResponse } from "./SlackGateway.ts";
import { conversationKindFromId } from "./slackRows.ts";
import {
  SlackStore,
  type SlackStoredConversation,
  type SlackStoredPerson,
  type SlackStoreError,
} from "./SlackStore.ts";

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
    /** One local read for the whole batch; only ids the local copy lacks reach the gateway. */
    readonly people: (
      userIds: ReadonlyArray<SlackUserId>,
    ) => Effect.Effect<ReadonlyMap<SlackUserId, SlackPerson>>;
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

const DIRECTORY_PAGE_SIZE = 200;
const DIRECTORY_MAX_PAGES = 50;
const DIRECTORY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DIRECTORY_RECHECK: Duration.Input = "1 hour";
const DIRECTORY_RETRY: Duration.Input = "5 minutes";
const CONVERSATION_MAX_AGE_MS = 60_000;
const LOOKUP_CAPACITY = 2000;

function conversationKind(channelId: SlackChannelId, channel: Channel) {
  if (channel?.is_im) return "dm";
  if (channel?.is_mpim) return "group-dm";
  if (channel?.is_private) return "private-channel";
  return conversationKindFromId(channelId);
}

const clean = (value: string | undefined) => value?.trim() || null;

const refusalReason = (cause: Cause.Cause<SlackError>) =>
  Option.getOrUndefined(Cause.findErrorOption(cause))?.reason;

const localCopyFailed = (cause: SlackStoreError) =>
  new SlackError({ reason: "failed", message: "Slack's local copy could not be read.", cause });

function personFromStored(userId: SlackUserId, stored: SlackStoredPerson): SlackPerson {
  return {
    id: userId,
    name: stored.name,
    isBot: stored.isBot || userId === SLACKBOT_ID,
    ...(stored.avatarUrl === null ? {} : { avatarUrl: stored.avatarUrl }),
  };
}

export const make = Effect.gen(function* () {
  const gateway = yield* SlackGateway;
  const store = yield* SlackStore;
  const scope = yield* Effect.scope;

  const storedPeople = (userIds: ReadonlyArray<string>) =>
    store.people(userIds).pipe(Effect.orElseSucceed(() => new Map<string, SlackStoredPerson>()));

  const fetchProfile = Effect.fn("SlackDirectory.fetchProfile")(function* (userId: SlackUserId) {
    const { profile } = yield* gateway.call("slack_get_user_profile", { user_id: userId });
    const displayName = clean(profile?.display_name);
    const realName = clean(profile?.real_name);
    const stored: SlackStoredPerson = {
      id: userId,
      name: displayName ?? realName,
      displayName,
      realName,
      avatarUrl: null,
      isBot: profile?.bot_id !== undefined || userId === SLACKBOT_ID,
      deleted: false,
      updatedAt: yield* Clock.currentTimeMillis,
    };
    yield* store.upsertPeople([stored]).pipe(Effect.ignoreCause({ log: true }));
    return personFromStored(userId, stored);
  });
  // Only collapses concurrent lookups of one id and remembers a refusal; the store holds the answer.
  const profiles = yield* Cache.makeWith(fetchProfile, {
    capacity: LOOKUP_CAPACITY,
    timeToLive: (exit) => {
      if (Exit.isSuccess(exit)) return 0;
      const reason = refusalReason(exit.cause);
      return reason === "missing-scope" || reason === "not-found" ? "5 minutes" : 0;
    },
  });
  const lookUpProfile = (userId: SlackUserId) =>
    Cache.get(profiles, userId).pipe(
      Effect.orElseSucceed((): SlackPerson => ({ id: userId, name: null, isBot: false })),
    );

  const person = Effect.fn("SlackDirectory.person")(function* (userId: SlackUserId) {
    const stored = (yield* storedPeople([userId])).get(userId);
    return stored === undefined ? yield* lookUpProfile(userId) : personFromStored(userId, stored);
  });

  const people = Effect.fn("SlackDirectory.people")(function* (
    userIds: ReadonlyArray<SlackUserId>,
  ) {
    const stored = yield* storedPeople(userIds);
    const result = new Map<SlackUserId, SlackPerson>();
    yield* Effect.forEach(
      userIds,
      (userId) => {
        const known = stored.get(userId);
        if (known !== undefined) {
          result.set(userId, personFromStored(userId, known));
          return Effect.void;
        }
        return lookUpProfile(userId).pipe(
          Effect.map((found) => {
            result.set(userId, found);
          }),
        );
      },
      { concurrency: 4, discard: true },
    );
    return result;
  });

  const loadDirectory = Effect.fn("SlackDirectory.loadDirectory")(function* () {
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = yield* gateway.call(
        "slack_get_users",
        cursor === undefined
          ? { limit: DIRECTORY_PAGE_SIZE }
          : { limit: DIRECTORY_PAGE_SIZE, cursor },
      );
      const updatedAt = yield* Clock.currentTimeMillis;
      const members: SlackStoredPerson[] = [];
      for (const member of page.members ?? []) {
        if (Option.isNone(decodeUserId(member.id))) continue;
        const displayName = clean(member.profile?.display_name);
        const realName = clean(member.real_name ?? member.profile?.real_name);
        members.push({
          id: member.id,
          name: displayName ?? realName ?? clean(member.name),
          displayName,
          realName,
          avatarUrl: clean(member.profile?.image_72),
          isBot: member.is_bot === true || member.id === SLACKBOT_ID,
          deleted: member.deleted === true,
          updatedAt,
        });
      }
      // A page lands as it arrives so a load that fails midway still leaves people to serve.
      yield* store.upsertPeople(members);
      pages++;
      cursor = page.response_metadata?.next_cursor?.trim() || undefined;
      if (cursor !== undefined) {
        if (cursors.has(cursor)) {
          return yield* new SlackError({
            reason: "failed",
            message: "Slack returned a repeated directory cursor.",
          });
        }
        cursors.add(cursor);
      }
    } while (cursor !== undefined && pages < DIRECTORY_MAX_PAGES);
  });

  const loadDirectoryIfDue = Effect.gen(function* () {
    const loadedAt = yield* store.directoryLoadedAt;
    const now = yield* Clock.currentTimeMillis;
    if (Option.isSome(loadedAt) && now - loadedAt.value <= DIRECTORY_MAX_AGE_MS) return;
    yield* loadDirectory();
    yield* store.setDirectoryLoadedAt(yield* Clock.currentTimeMillis);
  });
  // Any failure retries soon: the usual cause is Slack not being connected yet.
  yield* Effect.forever(
    loadDirectoryIfDue.pipe(
      Effect.as(DIRECTORY_RECHECK),
      Effect.orElseSucceed(() => DIRECTORY_RETRY),
      Effect.flatMap(Effect.sleep),
    ),
  ).pipe(Effect.forkIn(scope));

  // A lookup that was in flight when its conversation was invalidated must not write its older
  // answer over the newer one.
  const generations = new Map<SlackChannelId, number>();

  const fetchConversation = Effect.fn("SlackDirectory.fetchConversation")(function* (
    channelId: SlackChannelId,
  ) {
    const generation = generations.get(channelId) ?? 0;
    const found = yield* gateway.call("slack_get_channel_info", { channel_id: channelId }).pipe(
      Effect.map(({ channel }) => ({ channel, readable: true })),
      Effect.catchTags({
        SlackError: (error) =>
          error.reason === "not-found"
            ? Effect.succeed({ channel: undefined, readable: false })
            : Effect.fail(error),
      }),
    );
    const { channel } = found;
    const kind = conversationKind(channelId, channel);
    const dmUser = decodeUserId(channel?.user);
    const description =
      kind === "channel" || kind === "private-channel"
        ? channel?.topic?.value?.trim() || channel?.purpose?.value?.trim()
        : undefined;
    const name =
      kind === "dm"
        ? Option.isNone(dmUser)
          ? null
          : (yield* person(dmUser.value)).name
        : channel?.name || null;
    const existing = (yield* store
      .conversations([channelId])
      .pipe(Effect.mapError(localCopyFailed))).get(channelId);
    const stored: SlackStoredConversation = {
      id: channelId,
      kind,
      name,
      topic: description ? slackPreviewText(description) : null,
      teamId: existing?.teamId ?? null,
      dmUserId: Option.getOrNull(dmUser),
      lastReadTs: Option.getOrNull(decodeTs(channel?.last_read)),
      unreadCount: channel?.unread_count_display ?? null,
      latestTs: Option.getOrNull(decodeTs(channel?.latest?.ts)),
      readable: found.readable,
      updatedAt: yield* Clock.currentTimeMillis,
    };
    if ((generations.get(channelId) ?? 0) === generation) {
      yield* store.upsertConversations([stored]).pipe(Effect.mapError(localCopyFailed));
    }
    return stored;
  });
  const lookups = yield* Cache.makeWith(fetchConversation, {
    capacity: LOOKUP_CAPACITY,
    timeToLive: (exit) =>
      Exit.isFailure(exit) && refusalReason(exit.cause) === "missing-scope" ? "60 seconds" : 0,
  });

  const infoFromStored = Effect.fn("SlackDirectory.infoFromStored")(function* (
    channelId: SlackChannelId,
    stored: SlackStoredConversation,
  ) {
    // A DM is named after the other person, whose name can change after the row was stored.
    const dmPerson =
      stored.kind === "dm" && stored.dmUserId !== null
        ? (yield* store.people([stored.dmUserId]).pipe(Effect.mapError(localCopyFailed))).get(
            stored.dmUserId,
          )
        : undefined;
    return {
      summary: { id: channelId, kind: stored.kind, name: dmPerson?.name ?? stored.name },
      ...(stored.topic === null || stored.topic === "" ? {} : { topic: stored.topic }),
      slackLastReadTs: Option.getOrUndefined(decodeTs(stored.lastReadTs)),
      latestTs: Option.getOrUndefined(decodeTs(stored.latestTs)),
      unreadCountDisplay: stored.unreadCount ?? undefined,
      readable: stored.readable,
      degraded: false,
    } satisfies SlackConversationInfo;
  });

  const conversation = Effect.fn("SlackDirectory.conversation")(
    function* (channelId: SlackChannelId): Effect.fn.Return<SlackConversationInfo, SlackError> {
      const stored = (yield* store
        .conversations([channelId])
        .pipe(Effect.mapError(localCopyFailed))).get(channelId);
      if (stored === undefined)
        return yield* infoFromStored(channelId, yield* Cache.get(lookups, channelId));

      const now = yield* Clock.currentTimeMillis;
      if (now - stored.updatedAt > CONVERSATION_MAX_AGE_MS) {
        yield* Cache.get(lookups, channelId).pipe(
          Effect.ignoreCause({ log: true }),
          Effect.forkIn(scope, { startImmediately: true }),
        );
      }
      return yield* infoFromStored(channelId, stored);
    },
    (effect, channelId) =>
      effect.pipe(
        Effect.catchTags({
          SlackError: (error) =>
            error.reason === "missing-scope"
              ? Effect.succeed({
                  summary: {
                    id: channelId,
                    kind: conversationKindFromId(channelId),
                    name: null,
                  },
                  slackLastReadTs: undefined,
                  latestTs: undefined,
                  unreadCountDisplay: undefined,
                  readable: true,
                  degraded: true,
                })
              : Effect.fail(error),
        }),
      ),
  );

  const invalidateConversation = Effect.fn("SlackDirectory.invalidateConversation")(function* (
    channelId: SlackChannelId,
  ) {
    generations.set(channelId, (generations.get(channelId) ?? 0) + 1);
    yield* Cache.invalidate(lookups, channelId);
    yield* Effect.gen(function* () {
      const stored = (yield* store.conversations([channelId])).get(channelId);
      if (stored !== undefined) yield* store.upsertConversations([{ ...stored, updatedAt: 0 }]);
    }).pipe(Effect.ignoreCause({ log: true }));
  });

  return SlackDirectory.of({ person, people, conversation, invalidateConversation });
});

/** A long message must not fan out into hundreds of profile lookups before its preview is cut. */
const MAX_MENTION_LOOKUPS = 8;

/** Names for the first few unlabelled mentions in `mrkdwn`; an id Slack cannot name is left out. */
export const mentionNames = Effect.fn("SlackDirectory.mentionNames")(function* (
  directory: SlackDirectory["Service"],
  mrkdwn: string,
) {
  const names = new Map<string, string>();
  const userIds = slackUnlabelledMentionIds(mrkdwn)
    .slice(0, MAX_MENTION_LOOKUPS)
    .flatMap((id) => Option.toArray(decodeUserId(id)));
  for (const [id, { name }] of yield* directory.people(userIds)) {
    if (name !== null) names.set(id, name);
  }
  return names;
});
