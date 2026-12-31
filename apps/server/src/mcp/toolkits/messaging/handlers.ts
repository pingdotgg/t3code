import { activityRead, readAll } from "@t3tools/contracts/pingInbox";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  type TeamRelayChatChannel,
  type TeamRelayChatMessage,
  type TeamRelayChatOverview,
  teamRelayConversationKey,
} from "@t3tools/contracts/teamRelayChat";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { schedule } from "./schedule.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as BotThreads from "../../../bots/BotThreads.ts";
import * as PingFiles from "../../../teamRelay/ping/PingFiles.ts";
import * as PingInbox from "../../../teamRelay/ping/PingInbox.ts";
import * as PingPins from "../../../teamRelay/ping/PingPins.ts";
import * as PingState from "../../../teamRelay/ping/PingState.ts";
import * as TeamRelayChat from "../../../teamRelay/TeamRelayChat.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  MESSAGING_SCHEDULE_TOOL,
  MESSAGING_ADMIN_TOOL,
  MESSAGING_BOOKMARKS_TOOL,
  MESSAGING_CONTACTS_TOOL,
  MESSAGING_FILES_TOOL,
  MESSAGING_SEARCH_TOOL,
  MESSAGING_INBOX_TOOL,
  MESSAGING_MAX_TEXT_LENGTH,
  MESSAGING_PINS_TOOL,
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
        `Ping is not set up on this server, so nothing was sent or read. Ask the user to sign in under Ping in The Hub first. (${error.detail})`,
      );
    case "refused":
      return error.status === 401 || error.status === 403
        ? denied(
            `This server is not signed in to Ping, or its sign-in was refused. Ask the user to sign in under Ping in The Hub. (${error.detail})`,
          )
        : invalid(`Ping refused this: ${error.detail}`);
    case "conflict":
    case "too-large":
      return invalid(`Ping refused this: ${error.detail}`);
    case "unreachable":
    case "failed":
      return new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: `Ping could not be reached: ${error.detail}`,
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
      `${tool} acts as the user in Ping, which bots cannot do. A bot messages people through its own Ping identity.`,
    );
  }
  return scope;
});

const requireScheduleOwner = Effect.fn("Messaging.requireScheduleOwner")(function* () {
  const { thread } = yield* refuseBotThreads(MESSAGING_SCHEDULE_TOOL);
  const failure = denied(
    "Only the owner's own turn can manage Ping reminders and scheduled messages.",
  );
  if (!thread || thread.subagent) return yield* failure;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const { threadId } = thread;
  const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(() => failure));
  if (!shell?.activeRunId || shell.providerInstanceId !== thread.providerInstanceId)
    return yield* failure;
  const runId = shell.activeRunId;
  const { runs, messages } = yield* threads
    .getThreadRecords(threadId, ["runs", "messages"], {
      runIds: [runId],
      messageRunIds: [runId],
      messageRoles: ["user"],
    })
    .pipe(Effect.mapError(() => failure));
  const run = runs.find((row) => row.id === runId);
  if (
    !run ||
    !messages.some((message) => message.id === run.userMessageId) ||
    (run.providerInstanceId && run.providerInstanceId !== thread.providerInstanceId)
  )
    return yield* failure;
  const bots = yield* BotThreads.BotThreads;
  const ids = new Set([run.userMessageId]);
  for (const message of messages) {
    if (message.role !== "user" || (message.runId !== runId && message.id !== run.userMessageId))
      continue;
    if (
      message.context?.guest ||
      BotThreads.isExternalOrigin(message) ||
      (message.createdBy !== "user" && !message.scheduledTaskId)
    )
      return yield* failure;
    ids.add(message.id);
  }
  for (const id of ids) {
    // TeamRelayHost dispatches collaborators' prompts with this id, even after sharing ends.
    if (id.startsWith("team-relay:")) return yield* failure;
    const asker = yield* bots.askerForMessage(threadId, id).pipe(Effect.mapError(() => failure));
    if (
      asker.channel !== BotThreads.T3_OWNER_ASKER.channel ||
      asker.id !== BotThreads.T3_OWNER_ASKER.id ||
      asker.guest ||
      asker.operator
    )
      return yield* failure;
  }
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
    `No Ping contact has id ${personId}. Call ${MESSAGING_CONTACTS_TOOL} to find the person's id.`,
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
    fromMe: authorId === overview.me && !message.sentByWebhook,
    sentAt: isoAt(message.createdAt),
    text: message.content,
    ...(message.sentByAgent === undefined ? {} : { sentByAgent: true as const }),
    ...(message.edited ? { edited: true as const } : {}),
  };
};

export const layer = McpToolAccess.toLayer(MessagingToolkit, {
  [MESSAGING_SCHEDULE_TOOL]: McpToolAccess.actsAsCaller((params) =>
    requireScheduleOwner().pipe(Effect.andThen(schedule(params))),
  ),
  [MESSAGING_INBOX_TOOL]: McpToolAccess.actsAsCaller(
    ({ action, conversationId, rootId, itemId, limit = 10 }) => {
      const view =
        action === "threads" || action === "follow" || action === "unfollow"
          ? "threads"
          : "activity";
      return Effect.gen(function* () {
        yield* refuseBotThreads(MESSAGING_INBOX_TOOL);
        const chat = yield* TeamRelayChat.TeamRelayChat;
        const state = yield* PingState.PingState;
        if (action === "follow" || action === "unfollow") {
          if (!conversationId || !rootId) return yield* invalid("Give conversationId and rootId.");
          const id = conversationId + ":" + rootId;
          const entries = yield* state.read("threads");
          const overview = yield* loadOverview;
          if (
            !overview.channels.some(
              (c) => c.groupId === conversationId && c.member && c.kind !== "t3_thread",
            )
          )
            return yield* invalid("Choose a channel or DM you belong to.");
          const target = yield* chat.history({
            conversation: { _tag: "group", groupId: conversationId },
            threadRootId: rootId,
          });
          if (!target.messages.some((m) => m.id === rootId && !m.rootId))
            return yield* invalid("Choose the first message of a thread you can read.");
          yield* state.update({
            doc: "threads",
            changes: [{ id, value: { ...entries[id]?.value, follow: action === "follow" } }],
          });
        } else if (action === "read" || action === "unread") {
          if (!itemId) return yield* invalid("Give the activity itemId.");
          yield* state.update({
            doc: "activity",
            changes: [{ id: itemId, value: { read: action === "read" } }],
          });
        } else if (action === "readAll") {
          const entries = yield* state.read("activity");
          const now = yield* Clock.currentTimeMillis;
          yield* state.update(readAll(entries, now));
        }
        const inbox = yield* PingInbox.read(chat, state, { view });
        const people = directory(yield* loadOverview);
        const entries = view === "activity" ? yield* state.read("activity") : {};
        const message = (
          m: { groupId: string; author: string; text: string; at: number },
          read: boolean,
        ) => ({
          conversationId: m.groupId,
          authorName: people.nameOf(m.author),
          at: m.at,
          text: m.text,
          read,
        });
        return {
          activity: inbox.activity.slice(0, limit).map((item) => ({
            ...message(item, activityRead(entries, item)),
            itemId: item.id,
            kind: item.kind,
            ...(item.rootId ? { rootId: item.rootId } : {}),
            ...(item.reaction ? { reaction: item.reaction } : {}),
          })),
          threads: inbox.threads.slice(0, limit).map((t) => ({
            ...message(t, t.unreadCount === 0),
            rootId: t.id,
            replyCount: t.replyCount,
            unreadCount: t.unreadCount,
            replies: t.replies.map((reply) => ({ ...message(reply, false), rootId: t.id })),
          })),
          hasMore: inbox[view].length > limit,
        };
      }).pipe(
        Effect.catchTags({
          TeamRelayError: (error) =>
            Effect.fail(
              error.reason === "disabled"
                ? denied(
                    (view === "threads" ? "Threads" : "Activity") +
                      " is off. Turn it on in Settings → Labs → Ping.",
                  )
                : messagingFailure(error),
            ),
        }),
      );
    },
  ),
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
          ? `Nobody in Ping matches "${params.query?.trim()}". Check the spelling or call ${MESSAGING_CONTACTS_TOOL} without a query.`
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

  [MESSAGING_ADMIN_TOOL]: McpToolAccess.actsAsCaller(({ action }) =>
    Effect.gen(function* () {
      const scope = yield* refuseBotThreads(MESSAGING_ADMIN_TOOL);
      if (!scope.thread) return yield* denied("Only the user's own threads can manage Ping.");
      const chat = yield* TeamRelayChat.TeamRelayChat;
      yield* chat
        .act(action)
        .pipe(
          Effect.mapError((error) =>
            error.reason === "disabled" ? denied(error.detail) : messagingFailure(error),
          ),
        );
      return { updated: true };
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
            message: "Ping did not open a DM.",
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

  [MESSAGING_SEARCH_TOOL]: McpToolAccess.readsAsCaller((params) =>
    Effect.gen(function* () {
      const scope = yield* refuseBotThreads(MESSAGING_SEARCH_TOOL);
      if (!scope.pingSearch) return yield* denied("Turn on Ping search filters in Labs first.");
      const chat = yield* TeamRelayChat.TeamRelayChat;
      const overview = yield* loadOverview;
      const people = directory(overview);
      const readable = new Set(overview.channels.filter(isReadable).map((c) => c.groupId));
      const result = yield* chat
        .act({
          _tag: "search",
          search: {
            ...params,
            query: params.query.trim(),
            advanced: true,
            limit: params.limit ?? DEFAULT_READ,
          },
        })
        .pipe(Effect.mapError(messagingFailure));
      return {
        hits: (result.found ?? [])
          .filter((hit) => readable.has(hit.groupId))
          .map(({ message, groupId }) => ({
            ...toReadMessage(overview, people, message),
            text: message.content || message.attachments.map((file) => file.name).join(", "),
            conversationId: groupId,
          })),
        partial: result.searchPartial === true,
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

  [MESSAGING_FILES_TOOL]: McpToolAccess.readsAsCaller((params) =>
    Effect.gen(function* () {
      yield* refuseBotThreads(MESSAGING_FILES_TOOL);
      const service = yield* Effect.serviceOption(PingFiles.PingFiles);
      if (Option.isNone(service)) {
        return yield* denied("Ping files is not available on this server.");
      }
      const overview = yield* loadOverview;
      const people = directory(overview);
      if (params.kind === "links") {
        if (!params.conversationId) {
          return yield* invalid("Give `conversationId` when listing links.");
        }
        const result = yield* service.value
          .listLinks({
            groupId: params.conversationId,
            ...(params.query !== undefined ? { query: params.query } : {}),
            ...(params.limit !== undefined ? { limit: params.limit } : {}),
          })
          .pipe(Effect.mapError(messagingFailure));
        return {
          links: result.links.map((link) => ({
            url: link.url,
            host: link.host,
            ...(link.label ? { label: link.label } : {}),
            conversationId: link.groupId,
            messageId: link.messageId,
            authorName: people.nameOf(link.author),
            sentAt: isoAt(link.createdAt),
            excerpt: link.excerpt,
          })),
          hasMore: result.hasMore,
        };
      }
      const result = yield* service.value
        .listFiles({
          ...(params.conversationId !== undefined ? { groupId: params.conversationId } : {}),
          ...(params.query !== undefined ? { query: params.query } : {}),
          ...(params.category !== undefined ? { category: params.category } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
        })
        .pipe(Effect.mapError(messagingFailure));
      return {
        files: result.files.map((file) => ({
          sha256: file.sha256,
          name: file.name,
          mime: file.mime,
          size: file.size,
          category: file.category,
          conversationId: file.groupId,
          messageId: file.messageId,
          authorName: people.nameOf(file.author),
          sentAt: isoAt(file.createdAt),
        })),
        hasMore: result.hasMore,
      };
    }),
  ),

  [MESSAGING_PINS_TOOL]: McpToolAccess.actsAsCaller((params) =>
    Effect.gen(function* () {
      yield* refuseBotThreads(MESSAGING_PINS_TOOL);
      const service = yield* Effect.serviceOption(PingPins.PingPins);
      if (Option.isNone(service)) {
        return yield* denied("Ping pins is not available on this server.");
      }
      if (params.messageId !== undefined || params.pinned !== undefined) {
        if (params.messageId === undefined || params.pinned === undefined) {
          return yield* invalid("Give both `messageId` and `pinned` to change a pin.");
        }
        const updated = yield* service.value
          .set({
            groupId: params.conversationId,
            eventId: params.messageId,
            pinned: params.pinned,
          })
          .pipe(Effect.mapError(messagingFailure));
        return { conversationId: updated.groupId, pins: updated.pins };
      }
      const [overview, listed] = yield* Effect.all([
        loadOverview,
        service.value
          .list({ groupId: params.conversationId })
          .pipe(Effect.mapError(messagingFailure)),
      ]);
      const people = directory(overview);
      return {
        conversationId: listed.groupId,
        pins: listed.pins,
        messages: listed.messages.map((message) => toReadMessage(overview, people, message)),
      };
    }),
  ),

  [MESSAGING_BOOKMARKS_TOOL]: McpToolAccess.actsAsCaller((params) =>
    Effect.gen(function* () {
      yield* refuseBotThreads(MESSAGING_BOOKMARKS_TOOL);
      const service = yield* Effect.serviceOption(PingFiles.PingFiles);
      if (Option.isNone(service)) {
        return yield* denied("Ping bookmarks is not available on this server.");
      }
      const action = params.action ?? "list";
      const format = (result: {
        readonly groupId: string;
        readonly bookmarks: ReadonlyArray<{
          readonly id: string;
          readonly url: string;
          readonly title: string;
          readonly emoji?: string;
          readonly folderId?: string;
        }>;
        readonly folders: ReadonlyArray<{
          readonly id: string;
          readonly name: string;
          readonly emoji?: string;
        }>;
      }) => ({
        conversationId: result.groupId,
        bookmarks: result.bookmarks.map((b) => ({
          id: b.id,
          url: b.url,
          title: b.title,
          ...(b.emoji ? { emoji: b.emoji } : {}),
          ...(b.folderId ? { folderId: b.folderId } : {}),
        })),
        folders: result.folders.map((f) => ({
          id: f.id,
          name: f.name,
          ...(f.emoji ? { emoji: f.emoji } : {}),
        })),
      });

      if (action === "list") {
        const listed = yield* service.value
          .listBookmarks({ groupId: params.conversationId })
          .pipe(Effect.mapError(messagingFailure));
        return format(listed);
      }
      if (action === "add_bookmark") {
        if (!params.url || !params.title) {
          return yield* invalid("Give `url` and `title` to add a bookmark.");
        }
        const saved = yield* service.value
          .actBookmark({
            _tag: "upsertBookmark",
            groupId: params.conversationId,
            ...(params.id ? { id: params.id } : {}),
            url: params.url,
            title: params.title,
            ...(params.emoji ? { emoji: params.emoji } : {}),
            ...(params.folderId ? { folderId: params.folderId } : {}),
          })
          .pipe(Effect.mapError(messagingFailure));
        return format(saved);
      }
      if (action === "remove_bookmark") {
        if (!params.id) return yield* invalid("Give `id` to remove a bookmark.");
        const saved = yield* service.value
          .actBookmark({ _tag: "removeBookmark", groupId: params.conversationId, id: params.id })
          .pipe(Effect.mapError(messagingFailure));
        return format(saved);
      }
      if (action === "add_folder") {
        if (!params.name) return yield* invalid("Give `name` to add a bookmark folder.");
        const saved = yield* service.value
          .actBookmark({
            _tag: "upsertFolder",
            groupId: params.conversationId,
            ...(params.id ? { id: params.id } : {}),
            name: params.name,
            ...(params.emoji ? { emoji: params.emoji } : {}),
          })
          .pipe(Effect.mapError(messagingFailure));
        return format(saved);
      }
      if (!params.id) return yield* invalid("Give `id` to remove a bookmark folder.");
      const saved = yield* service.value
        .actBookmark({ _tag: "removeFolder", groupId: params.conversationId, id: params.id })
        .pipe(Effect.mapError(messagingFailure));
      return format(saved);
    }),
  ),
});
