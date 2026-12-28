import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  type TeamRelayChatChannel,
  type TeamRelayChatMessage,
  type TeamRelayChatOverview,
  teamRelayConversationKey,
} from "@t3tools/contracts/teamRelayChat";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as BotThreads from "../../../bots/BotThreads.ts";
import * as TeamRelayChat from "../../../teamRelay/TeamRelayChat.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  MESSAGING_CONTACTS_TOOL,
  MESSAGING_MAX_TEXT_LENGTH,
  MESSAGING_READ_TOOL,
  MESSAGING_SEND_TOOL,
  MessagingToolkit,
} from "./tools.ts";

const DEFAULT_READ = 20;
const MAX_LISTED = 50;

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const denied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });

/** Every Messaging failure says what to do; none is swallowed. */
const messagingFailure = (error: TeamRelayError) => {
  switch (error.reason) {
    case "disabled":
    case "not-configured":
      return denied(
        `The Hub Messaging is not set up on this server, so nothing was sent or read. Ask the user to sign in under Messaging in The Hub first. (${error.detail})`,
      );
    case "refused":
      return error.status === 401 || error.status === 403
        ? denied(
            `This server is not signed in to The Hub Messaging, or its sign-in was refused. Ask the user to sign in under Messaging in The Hub. (${error.detail})`,
          )
        : invalid(`The Hub Messaging refused this: ${error.detail}`);
    case "unreachable":
    case "failed":
      return new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: `The Hub Messaging could not be reached: ${error.detail}`,
      });
  }
};

/**
 * Messaging acts as this environment's person. A bot has its own relay identity, so no bot thread
 * (its helpers included) reads their conversations or speaks as them, whatever its policy allows.
 */
const refuseBotThreads = Effect.fn("Messaging.refuseBotThreads")(function* (tool: string) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const botThreads = yield* BotThreads.BotThreads;
  const bot =
    scope.thread === undefined
      ? undefined
      : yield* botThreads
          .forThread(scope.thread.threadId)
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
            ),
          );
  if (scope.capabilities.has("bot") || bot !== undefined) {
    return yield* denied(
      `${tool} acts as the user in The Hub Messaging, which bots cannot do. A bot messages people through its own Messaging identity.`,
    );
  }
  return scope;
});

const loadOverview = Effect.gen(function* () {
  const chat = yield* TeamRelayChat.TeamRelayChat;
  return yield* chat.overview.pipe(Effect.mapError(messagingFailure));
});

/** People by their main key (`sameAs`), with names and the one-to-one DM each has with me. */
const directory = (overview: TeamRelayChatOverview) => {
  const mainOf = (key: string) =>
    overview.people.find((person) => person.pubkey === key)?.sameAs ?? key;
  const names = new Map<string, string>();
  const bots = new Set<string>();
  // A main key's own profile names the person; another key's name stands in until it has one.
  for (const person of [...overview.people].sort(
    (a, b) => Number(a.sameAs === undefined) - Number(b.sameAs === undefined),
  )) {
    const main = person.sameAs ?? person.pubkey;
    names.set(main, person.displayName);
    if (person.bot) bots.add(main);
  }
  const nameOf = (key: string) => names.get(mainOf(key)) ?? `${mainOf(key).slice(0, 8)}…`;
  const dmWith = new Map<string, string>();
  for (const channel of overview.channels) {
    if (channel.kind !== "dm" || !channel.member) continue;
    const others = [...new Set(channel.members.map(mainOf))].filter((key) => key !== overview.me);
    if (others.length === 1 && !dmWith.has(others[0]!)) dmWith.set(others[0]!, channel.groupId);
  }
  return { mainOf, names, bots, nameOf, dmWith };
};

type Directory = ReturnType<typeof directory>;

const isPostable = (channel: TeamRelayChatChannel) =>
  (channel.kind === "dm" || channel.kind === "public" || channel.kind === "private") &&
  channel.member &&
  channel.archived !== true;

const isReadable = (channel: TeamRelayChatChannel) =>
  (channel.kind === "dm" || channel.kind === "public" || channel.kind === "private") &&
  (channel.member || channel.kind === "public");

const otherMembers = (
  overview: TeamRelayChatOverview,
  people: Directory,
  channel: TeamRelayChatChannel,
) =>
  [...new Set(channel.members.map(people.mainOf))]
    .filter((key) => key !== overview.me)
    .map(people.nameOf);

const conversationLabel = (
  overview: TeamRelayChatOverview,
  people: Directory,
  channel: TeamRelayChatChannel,
) =>
  channel.kind === "dm" ? otherMembers(overview, people, channel).join(", ") : `#${channel.name}`;

const exactlyOneTarget = (params: {
  readonly personId?: string | undefined;
  readonly conversationId?: string | undefined;
}) =>
  (params.personId === undefined) === (params.conversationId === undefined)
    ? Effect.fail(invalid("Give exactly one of `personId` or `conversationId`."))
    : Effect.void;

const unknownPerson = (personId: string) =>
  invalid(
    `No Messaging contact has id ${personId}. Call ${MESSAGING_CONTACTS_TOOL} to find the person's id.`,
  );

const isoAt = (seconds: number) => DateTime.formatIso(DateTime.makeUnsafe(seconds * 1000));

const toReadMessage = (
  overview: TeamRelayChatOverview,
  people: Directory,
  message: TeamRelayChatMessage,
) => {
  const authorId = people.mainOf(message.author);
  return {
    id: message.id,
    authorId,
    authorName: people.nameOf(authorId),
    fromMe: authorId === overview.me,
    sentAt: isoAt(message.createdAt),
    text: message.content,
    ...(message.sentByAgent === undefined ? {} : { sentByAgent: true as const }),
    ...(message.edited ? { edited: true as const } : {}),
  };
};

export const layer = McpToolAccess.toLayer(MessagingToolkit, {
  [MESSAGING_CONTACTS_TOOL]: McpToolAccess.readsAsCaller((params) =>
    Effect.gen(function* () {
      yield* refuseBotThreads(MESSAGING_CONTACTS_TOOL);
      const overview = yield* loadOverview;
      const people = directory(overview);
      const query = params.query?.trim().toLowerCase() ?? "";
      const matches = (text: string) => query === "" || text.toLowerCase().includes(query);

      const listedPeople = [...people.names]
        .filter(([key, name]) => key !== overview.me && matches(name))
        .map(([personId, displayName]) => {
          const dm = people.dmWith.get(personId);
          return {
            personId,
            displayName,
            ...(people.bots.has(personId) ? { bot: true as const } : {}),
            ...(dm === undefined ? {} : { dmConversationId: dm }),
          };
        });
      const exact = listedPeople.filter((person) => person.displayName.toLowerCase() === query);
      const ambiguous = query !== "" && listedPeople.length > 1 && exact.length !== 1;

      const conversations = overview.channels
        .filter(isPostable)
        .map((channel) => ({
          conversationId: channel.groupId,
          name: conversationLabel(overview, people, channel),
          kind: channel.kind as "dm" | "public" | "private",
          members: otherMembers(overview, people, channel),
        }))
        .filter(
          (conversation) =>
            matches(conversation.name) || conversation.members.some((name) => matches(name)),
        );

      const note = ambiguous
        ? `Several people match "${params.query?.trim()}". Ask the user which one they mean before sending.`
        : query !== "" && listedPeople.length === 0 && conversations.length === 0
          ? `Nobody in Messaging matches "${params.query?.trim()}". Check the spelling or call ${MESSAGING_CONTACTS_TOOL} without a query.`
          : undefined;

      return {
        me: { personId: overview.me, displayName: people.nameOf(overview.me) },
        people: (exact.length === 1
          ? [...exact, ...listedPeople.filter((p) => !exact.includes(p))]
          : listedPeople
        ).slice(0, MAX_LISTED),
        conversations: conversations.slice(0, MAX_LISTED),
        ambiguous,
        ...(note === undefined ? {} : { note }),
      };
    }),
  ),

  [MESSAGING_SEND_TOOL]: McpToolAccess.actsAsCaller((params) =>
    Effect.gen(function* () {
      const scope = yield* refuseBotThreads(MESSAGING_SEND_TOOL);
      yield* exactlyOneTarget(params);
      if (params.text.trim() === "" || params.text.length > MESSAGING_MAX_TEXT_LENGTH) {
        return yield* invalid(`Write a message of 1 to ${MESSAGING_MAX_TEXT_LENGTH} characters.`);
      }
      const chat = yield* TeamRelayChat.TeamRelayChat;
      const overview = yield* loadOverview;
      const people = directory(overview);

      let groupId: string;
      let recipient: string;
      if (params.personId !== undefined) {
        const main = people.mainOf(params.personId);
        if (main === overview.me) return yield* invalid("That id is the user's own.");
        const name = people.names.get(main);
        if (name === undefined) return yield* unknownPerson(params.personId);
        const opened = yield* chat
          .act({ _tag: "startDm", people: [main] })
          .pipe(Effect.mapError(messagingFailure));
        if (!("groupId" in opened)) {
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "The Hub Messaging did not open a DM.",
          });
        }
        groupId = opened.groupId;
        recipient = name;
      } else {
        const channel = overview.channels.find((c) => c.groupId === params.conversationId);
        if (channel === undefined || !isPostable(channel)) {
          return yield* invalid(
            `The user cannot post in conversation ${params.conversationId}: it does not exist, is archived, or they have not joined it. Call ${MESSAGING_CONTACTS_TOOL} to see where they can post.`,
          );
        }
        groupId = channel.groupId;
        recipient = conversationLabel(overview, people, channel);
      }

      const sent = yield* chat
        .postAsAgent({
          groupId,
          content: params.text,
          agent: { environmentId: scope.environmentId, threadId: scope.thread!.threadId },
        })
        .pipe(Effect.mapError(messagingFailure));
      return {
        messageId: sent.eventId,
        conversationId: groupId,
        recipient,
        sentAt: isoAt(sent.createdAt),
      };
    }),
  ),

  [MESSAGING_READ_TOOL]: McpToolAccess.readsAsCaller((params) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* refuseBotThreads(MESSAGING_READ_TOOL);
        yield* exactlyOneTarget(params);
        const chat = yield* TeamRelayChat.TeamRelayChat;
        const overview = yield* loadOverview;
        const people = directory(overview);

        let groupId: string;
        if (params.personId !== undefined) {
          const main = people.mainOf(params.personId);
          if (!people.names.has(main)) return yield* unknownPerson(params.personId);
          const dm = people.dmWith.get(main);
          if (dm === undefined) {
            return {
              messages: [],
              hasMore: false,
              note: `No direct messages with ${people.nameOf(main)} yet.`,
            };
          }
          groupId = dm;
        } else {
          const channel = overview.channels.find((c) => c.groupId === params.conversationId);
          if (channel === undefined || !isReadable(channel)) {
            return yield* invalid(
              `The user cannot read conversation ${params.conversationId}. Call ${MESSAGING_CONTACTS_TOOL} to see their conversations.`,
            );
          }
          groupId = channel.groupId;
        }

        const conversation = { _tag: "group" as const, groupId };
        const key = teamRelayConversationKey(conversation);
        const fromOthers = (message: TeamRelayChatMessage) =>
          people.mainOf(message.author) !== overview.me;
        const wait = params.waitForReplySeconds ?? 0;
        // Listen before reading, so a reply landing in between is not missed.
        const waiter =
          wait > 0
            ? yield* chat.subscribe({ conversation }).pipe(
                Stream.filter(
                  (event) =>
                    event._tag === "message" && event.key === key && fromOthers(event.message),
                ),
                Stream.map(
                  (event) => (event as { readonly message: TeamRelayChatMessage }).message,
                ),
                Stream.runHead,
                Effect.mapError(messagingFailure),
                Effect.forkScoped,
              )
            : undefined;

        const history = yield* chat
          .history({ conversation })
          .pipe(Effect.mapError(messagingFailure));
        let messages = history.messages;
        let note: string | undefined;
        if (params.afterMessageId !== undefined) {
          const index = messages.findIndex((message) => message.id === params.afterMessageId);
          if (index === -1)
            note = "`afterMessageId` is not among the recent messages; showing them all.";
          else messages = messages.slice(index + 1);
        }
        messages = messages.slice(-(params.limit ?? DEFAULT_READ));

        let timedOut: boolean | undefined;
        if (waiter !== undefined) {
          if (messages.some(fromOthers)) {
            timedOut = false;
          } else {
            const reply = yield* Fiber.join(waiter).pipe(
              Effect.timeoutOption(`${wait} seconds`),
              Effect.map(Option.flatten),
            );
            timedOut = Option.isNone(reply);
            if (Option.isSome(reply) && !messages.some((m) => m.id === reply.value.id)) {
              messages = [...messages, reply.value];
            }
          }
        }

        return {
          conversationId: groupId,
          messages: messages.map((message) => toReadMessage(overview, people, message)),
          hasMore: history.hasMore,
          ...(timedOut === undefined ? {} : { timedOut }),
          ...(note === undefined ? {} : { note }),
        };
      }),
    ),
  ),
});
