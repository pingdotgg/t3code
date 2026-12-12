import {
  compareSlackTs,
  SlackError,
  type SlackListTab,
  type SlackMessage,
  type SlackPerson,
  type SlackSendMessageInput,
  type SlackSendMessageResult,
  SlackSendUnconfirmed,
  SlackTs,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { SlackActivity, type SlackIdentity } from "./SlackActivity.ts";
import { SlackGateway } from "./SlackGateway.ts";
import { SlackStore, type SlackStoredListEntry } from "./SlackStore.ts";
import { SlackWriter } from "./SlackWriter.ts";

export class SlackSender extends Context.Service<
  SlackSender,
  {
    /** Posts once and never retries; an unknown outcome is settled by reading the conversation back. */
    readonly send: (
      input: SlackSendMessageInput,
    ) => Effect.Effect<SlackSendMessageResult, SlackError | SlackSendUnconfirmed>;
  }
>()("t3/slack/SlackSender") {}

const READ_BACK_LIMIT = 10;
// Covers clock skew between this machine and Slack. Kept small: an identical message the user sent
// from elsewhere a little earlier would otherwise be taken for this send.
const READ_BACK_SKEW_MS = 5_000;

const decodeTs = Schema.decodeUnknownOption(SlackTs);

const slackTsAt = (millis: number) => {
  const clamped = Math.max(0, millis);
  return `${Math.floor(clamped / 1_000)}.${String((clamped % 1_000) * 1_000).padStart(6, "0")}`;
};

const isAfter = (ts: SlackTs, current: string | null) =>
  Option.match(decodeTs(current), {
    onNone: () => true,
    onSome: (stored) => compareSlackTs(ts, stored) > 0,
  });

// Slack escapes & < > and wraps auto-linked URLs as <url> or <url|label>, so a message read back
// never equals the text that was sent. Mentions (<@U...>) are left as they are on both sides.
// Unescaping comes first so the sent text and the read-back text take the same path: a literal
// "<draft>" the user typed and the "&lt;draft&gt;" Slack returns both end up as "draft".
const comparable = (text: string) =>
  text
    .trim()
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&")
    .replace(/<([^<>|]+)(?:\|[^<>]*)?>/g, (whole, target: string) =>
      /^[@#!]/.test(target) ? whole : target,
    );

const unconfirmed = () =>
  new SlackSendUnconfirmed({
    message: "Slack did not confirm the message, and it was not found in the conversation.",
  });

export const make = Effect.gen(function* () {
  const writer = yield* SlackWriter;
  const store = yield* SlackStore;
  const gateway = yield* SlackGateway;
  const activity = yield* SlackActivity;

  const currentIdentity = activity.identity.pipe(
    Stream.runHead,
    Effect.map((first) => Option.getOrUndefined(first)),
  );

  const authorOf = Effect.fnUntraced(function* (who: SlackIdentity | undefined) {
    if (who === undefined) return null;
    const person = (yield* store.people([who.userId])).get(who.userId);
    return {
      id: who.userId,
      name: person?.displayName || person?.realName || person?.name || null,
      isBot: person?.isBot ?? false,
      ...(person?.avatarUrl ? { avatarUrl: person.avatarUrl } : {}),
    } satisfies SlackPerson;
  });

  const findSent = Effect.fnUntraced(function* (
    input: SlackSendMessageInput,
    who: SlackIdentity | undefined,
    startedAt: number,
  ) {
    if (who === undefined) return undefined;
    const oldest = slackTsAt(startedAt - READ_BACK_SKEW_MS);
    const response = yield* (
      input.threadTs === undefined
        ? gateway.call("slack_get_channel_history", {
            channel_id: input.channelId,
            oldest,
            limit: READ_BACK_LIMIT,
          })
        : gateway.call("slack_get_thread_replies", {
            channel_id: input.channelId,
            thread_ts: input.threadTs,
            oldest,
            limit: READ_BACK_LIMIT,
          })
    ).pipe(Effect.result);
    if (Result.isFailure(response)) {
      yield* Effect.logWarning("Could not read back a Slack message whose send was unconfirmed.", {
        reason: response.failure.reason,
      });
      return undefined;
    }
    const wanted = comparable(input.text);
    for (const message of response.success.messages ?? []) {
      const ts = Option.getOrUndefined(decodeTs(message.ts));
      if (ts === undefined || message.user !== who.userId || ts === input.threadTs) continue;
      if (compareSlackTs(ts, SlackTs.make(oldest)) < 0) continue;
      if (
        [message.text, message.text_resolved].some(
          (text) => text !== undefined && comparable(text) === wanted,
        )
      ) {
        return ts;
      }
    }
    return undefined;
  });

  // The message is already in Slack, so a local write failure must not turn the send into an
  // error the client would retry into a second post.
  const remember = Effect.fnUntraced(function* (
    input: SlackSendMessageInput,
    ts: SlackTs,
    who: SlackIdentity | undefined,
    author: SlackPerson | null,
    permalink: string | null,
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* store.upsertMessages([
      {
        channelId: input.channelId,
        ts,
        threadTs: input.threadTs ?? null,
        userId: who?.userId ?? null,
        authorName: author?.name ?? null,
        text: input.text,
        subtype: null,
        files: [],
        reactions: [],
        replyCount: 0,
        replyUserIds: [],
        latestReplyTs: null,
        editedTs: null,
        permalink,
        fetchedAt: now,
      },
    ]);

    const conversation = (yield* store.conversations([input.channelId])).get(input.channelId);

    // A thread reply does not move the channel's newest message or its read marker.
    if (input.threadTs === undefined) {
      if (conversation !== undefined) {
        const newer = (current: string | null) => (isAfter(ts, current) ? ts : current);
        yield* store.upsertConversations([
          {
            ...conversation,
            latestTs: newer(conversation.latestTs),
            // Slack marks your own message read as you post it.
            lastReadTs: newer(conversation.lastReadTs),
            unreadCount: conversation.unreadCount === null ? null : 0,
            updatedAt: now,
          },
        ]);
      }
    }

    const tab: SlackListTab | undefined =
      input.threadTs !== undefined
        ? "threads"
        : // The id prefix cannot tell a group DM from a legacy private channel, both start with G.
          (
              conversation === undefined
                ? input.channelId.startsWith("D")
                : conversation.kind === "dm" || conversation.kind === "group-dm"
            )
          ? "dms"
          : undefined;
    if (tab === undefined) return;
    const threadTs = input.threadTs ?? null;
    const existing = (yield* store.listEntries(tab)).entries.find(
      (entry) => entry.channelId === input.channelId && entry.threadTs === threadTs,
    );
    if (existing !== undefined && !isAfter(ts, existing.sortTs)) return;
    yield* store.upsertListEntries([
      {
        tab,
        channelId: input.channelId,
        threadTs,
        sortTs: ts,
        reason: existing?.reason ?? null,
      } satisfies SlackStoredListEntry,
    ]);
  });

  const send = Effect.fn("SlackSender.send")(function* (input: SlackSendMessageInput) {
    const who = yield* currentIdentity;
    const startedAt = yield* Clock.currentTimeMillis;
    const posted = yield* (
      input.threadTs === undefined
        ? // oxlint-disable-next-line unicorn/require-post-message-target-origin -- A Slack post, not a window message.
          writer.postMessage({ channelId: input.channelId, text: input.text })
        : writer.replyToThread({
            channelId: input.channelId,
            threadTs: input.threadTs,
            text: input.text,
          })
    ).pipe(
      Effect.catchTags({
        SlackDraftExists: () =>
          Effect.fail(
            new SlackError({ reason: "failed", message: "Slack refused the message as a draft." }),
          ),
      }),
      Effect.map((result) => ({ ts: result.ts, permalink: result.permalink })),
      Effect.catchIf(
        (error) => error.reason === "unavailable",
        () =>
          findSent(input, who, startedAt).pipe(
            Effect.flatMap((ts) =>
              ts === undefined
                ? Effect.fail(unconfirmed())
                : Effect.succeed({ ts, permalink: null }),
            ),
          ),
      ),
    );

    const author = yield* authorOf(who).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not read the sender's Slack profile.", { cause }).pipe(
          Effect.as(who === undefined ? null : { id: who.userId, name: null, isBot: false }),
        ),
      ),
    );
    yield* remember(input, posted.ts, who, author, posted.permalink).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not store a sent Slack message locally.", { cause }),
      ),
    );
    const message: SlackMessage = {
      ts: posted.ts,
      ...(input.threadTs === undefined ? {} : { threadTs: input.threadTs }),
      author,
      text: input.text,
      files: [],
    };
    return { message };
  });

  return SlackSender.of({ send });
});
