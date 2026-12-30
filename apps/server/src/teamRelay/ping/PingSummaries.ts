/**
 * Summaries of a channel or thread, written by a model on this server's own providers for the one
 * person who asked. The answer goes back to the client that asked: nothing is stored or posted.
 */
import {
  type PingSummary,
  type PingSummaryInput,
  type PingSummaryRange,
} from "@t3tools/contracts/pingContent";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import {
  TEAM_RELAY_CONVERSATION_CAPABILITIES,
  teamRelayConversationClass,
} from "@t3tools/contracts/teamRelayCapabilities";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerSettings from "../../serverSettings.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import { makeChatMessages } from "../chatMessages.ts";
import { KIND, threadRefsOf } from "../nostr.ts";
import * as TeamRelayChat from "../TeamRelayChat.ts";

export class PingSummaries extends Context.Service<
  PingSummaries,
  {
    readonly summarize: (input: PingSummaryInput) => Effect.Effect<PingSummary, TeamRelayError>;
  }
>()("t3/teamRelay/ping/PingSummaries") {}

const MAX_MESSAGES = 500;
const MAX_MESSAGE_CHARS = 4_000;
/** About 15,000 tokens, which every model here has room for. */
const MAX_CHARS = 60_000;

const refused = (detail: string) => new TeamRelayError({ reason: "refused", detail });
const failed = (detail: string) => new TeamRelayError({ reason: "failed", detail });

const sinceOf = (range: PingSummaryRange, now: number) =>
  range._tag === "unread" ? Math.floor(range.after) + 1 : now - range.days * 24 * 60 * 60;

const make = Effect.gen(function* () {
  const chat = yield* TeamRelayChat.TeamRelayChat;
  const settings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const fileSystem = yield* FileSystem.FileSystem;

  /** The newest messages in the range that fit, oldest first, and whether older ones didn't. */
  const readMessages = Effect.fnUntraced(function* (groupId: string, input: PingSummaryInput) {
    const { connection, secretKey } = yield* chat.personSession;
    const { threadRootId } = input;
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const inGroup = { kinds: [KIND.chat], "#h": [groupId] };
    const inRange = { ...inGroup, since: Math.max(0, sinceOf(input.range, now)) };
    const [events, roots] = yield* Effect.all(
      [
        connection.query([
          {
            ...inRange,
            ...(threadRootId === undefined ? {} : { "#e": [threadRootId] }),
            limit: MAX_MESSAGES,
          },
        ]),
        threadRootId === undefined
          ? Effect.succeed([])
          : connection.query([{ ...inGroup, ids: [threadRootId], limit: 1 }]),
      ],
      { concurrency: "unbounded" },
    );
    const replies =
      threadRootId === undefined
        ? events
        : events.filter((event) => threadRefsOf(event).rootId === threadRootId);
    // A thread's first message says what the rest is about, however old it is.
    const found =
      replies.length === 0 && !roots.some((root) => root.created_at >= inRange.since)
        ? []
        : [...new Map([...roots, ...replies].map((event) => [event.id, event])).values()];
    const messages = (yield* makeChatMessages(connection, secretKey).project(found, false, true))
      .map((message) => ({
        ...message,
        text: [
          message.content.slice(0, MAX_MESSAGE_CHARS),
          ...message.attachments.map((attachment) => `[file: ${attachment.name}]`),
        ]
          .join("\n")
          .trim(),
      }))
      .filter((message) => message.text !== "")
      .sort((a, b) => a.createdAt - b.createdAt);
    let room = MAX_CHARS;
    const kept = messages.filter((message) => message.id === threadRootId);
    room -= kept.reduce((sum, message) => sum + message.text.length, 0);
    const rest = messages.filter((message) => message.id !== threadRootId);
    let first = rest.length;
    while (first > 0 && rest[first - 1]!.text.length <= room) {
      first -= 1;
      room -= rest[first]!.text.length;
    }
    return {
      messages: [...kept, ...rest.slice(first)],
      truncated: first > 0 || events.length >= MAX_MESSAGES,
    };
  });

  const summarize = Effect.fn("PingSummaries.summarize")(function* (input: PingSummaryInput) {
    const { pingFeatures, textGenerationModelSelection } = yield* settings.getSettings.pipe(
      Effect.mapError(() => failed("Could not read this computer's settings.")),
    );
    if (!pingFeatures.summaries)
      return yield* new TeamRelayError({
        reason: "disabled",
        detail: "Turn this Ping feature on in Settings → Labs first.",
      });
    const shown = input.modelSelection;
    if (
      shown.instanceId !== textGenerationModelSelection.instanceId ||
      shown.model !== textGenerationModelSelection.model
    )
      return yield* refused(
        "The text generation model changed in Settings. Nothing was sent. Check where the messages go now, then try again.",
      );
    const { conversation } = input;
    if (conversation._tag !== "group")
      return yield* refused(
        "Confidential messages can't be summarized: a provider would read them.",
      );
    const { me, channels, people } = yield* chat.overview;
    const channel = channels.find(({ groupId }) => groupId === conversation.groupId);
    if (!channel) return yield* refused("You can't see that conversation.");
    const conversationClass = teamRelayConversationClass(conversation, channel.kind);
    if (!TEAM_RELAY_CONVERSATION_CAPABILITIES[conversationClass].summaries)
      return yield* refused("This conversation can't be summarized.");

    const { messages, truncated } = yield* readMessages(channel.groupId, input);
    if (messages.length === 0)
      return {
        points: [],
        messageCount: 0,
        truncated: false,
        modelSelection: null,
      } satisfies PingSummary;
    const names = new Map(people.map((person) => [person.pubkey, person.displayName]));
    const nameOf = (pubkey: string) => names.get(pubkey) ?? pubkey.slice(0, 8);
    const generated = yield* Effect.gen(function* () {
      // Providers run in a folder, and this one has nothing to read.
      const cwd = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "t3-ping-summary-" })
        .pipe(Effect.mapError(() => failed("Could not make a temporary folder.")));
      return yield* textGeneration
        .generatePingSummary({
          cwd,
          reader: nameOf(me),
          conversation: channel.name,
          isThread: input.threadRootId !== undefined,
          messages: messages.map((message) => ({
            from: nameOf(message.author),
            createdAt: message.createdAt,
            text: message.text,
          })),
          modelSelection: textGenerationModelSelection,
        })
        .pipe(Effect.mapError((error) => failed(error.detail)));
    }).pipe(Effect.scoped);
    return {
      points: generated.points.map((point) => ({
        text: point.text,
        messages: point.messages.map((index) => {
          const { id, author, createdAt } = messages[index]!;
          return { eventId: id, author, createdAt };
        }),
      })),
      messageCount: messages.length,
      truncated,
      modelSelection: generated.modelSelection,
    } satisfies PingSummary;
  });

  return PingSummaries.of({ summarize });
});

export const layer = Layer.effect(PingSummaries, make);
