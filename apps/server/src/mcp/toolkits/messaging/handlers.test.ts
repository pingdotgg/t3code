import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type TeamRelayChatAction,
  type TeamRelayChatEvent,
  type TeamRelayChatHistoryInput,
  type TeamRelayChatMessage,
  type TeamRelayChatOverview,
} from "@t3tools/contracts/teamRelayChat";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as McpSchema from "effect/ai/McpSchema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { ALICE, ALICE_KEY, makeFakeRelay } from "../../../../testkit/TeamRelayFakeRelay.ts";
import { openComputer } from "../../../teamRelay/ping/PingScheduled.testkit.ts";
import * as BotThreads from "../../../bots/BotThreads.ts";
import { botToolAllowed, mcpToolName, T3_MCP_SERVER_NAME } from "../../../bots/toolPolicy.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as PingFiles from "../../../teamRelay/ping/PingFiles.ts";
import * as PingState from "../../../teamRelay/ping/PingState.ts";
import { KIND, type NostrEvent } from "../../../teamRelay/nostr.ts";
import * as TeamRelayChat from "../../../teamRelay/TeamRelayChat.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import {
  MESSAGING_SCHEDULE_TOOL,
  MESSAGING_ADMIN_TOOL,
  MESSAGING_BOOKMARKS_TOOL,
  MESSAGING_CONTACTS_TOOL,
  MESSAGING_FILES_TOOL,
  MESSAGING_MAX_TEXT_LENGTH,
  MESSAGING_PINS_TOOL,
  MESSAGING_READ_TOOL,
  MESSAGING_SEARCH_TOOL,
  MESSAGING_INBOX_TOOL,
  MESSAGING_SEND_TOOL,
  MessagingToolkit,
  layer as messagingHandlersLayer,
} from "./index.ts";

const ME = "a".repeat(64);
const BRYANT = "b".repeat(64);
const BRYAN = "c".repeat(64);
const RELEASE_BOT = "d".repeat(64);
const BRYANT_PHONE = "e".repeat(64);

const ENVIRONMENT_ID = EnvironmentId.make("environment:messaging");
const THREAD_ID = ThreadId.make("thread:regular");
const BOT_THREAD_ID = ThreadId.make("thread:bot:alpha");
// McpToolAccessTestkit.liveThreadsLayer runs every thread on this instance.
const INSTANCE = ProviderInstanceId.make("codex");

const OVERVIEW: TeamRelayChatOverview = {
  me: ME,
  confidentialMode: false,
  channels: [
    {
      groupId: "dm-bryant",
      name: "dm",
      kind: "dm",
      member: true,
      members: [ME, BRYANT],
      lastActivityAt: 30,
    },
    {
      groupId: "general",
      name: "general",
      kind: "public",
      member: true,
      members: [ME, BRYANT, BRYAN],
      lastActivityAt: 20,
    },
    {
      groupId: "leadership",
      name: "leadership",
      kind: "private",
      member: false,
      members: [BRYAN],
      lastActivityAt: 10,
    },
  ],
  confidentialPeers: [],
  people: [
    { pubkey: ME, displayName: "Braden" },
    { pubkey: BRYANT, displayName: "Bryant Lee" },
    { pubkey: BRYANT_PHONE, displayName: "Bryant Lee", sameAs: BRYANT },
    { pubkey: BRYAN, displayName: "Bryan Ortiz" },
    { pubkey: RELEASE_BOT, displayName: "Release Bot", bot: true },
  ],
};

const iso = (seconds: number) => DateTime.formatIso(DateTime.makeUnsafe(seconds * 1000));

const message = (
  id: string,
  author: string,
  createdAt: number,
  content: string,
  extra: Partial<TeamRelayChatMessage> = {},
): TeamRelayChatMessage => ({
  id: id.padEnd(64, "0"),
  author,
  createdAt,
  content,
  edited: false,
  attachments: [],
  ...extra,
});

interface Recorded {
  readonly actions: Array<TeamRelayChatAction>;
  readonly posts: Array<TeamRelayChat.AgentPost>;
  readonly histories: Array<TeamRelayChatHistoryInput>;
}

/** An in-memory Messaging: the overview above, a DM per startDm, and posts kept for assertions. */
const inMemoryChat = (
  recorded: Recorded,
  overrides: Partial<TeamRelayChat.TeamRelayChat["Service"]> = {},
) =>
  Layer.succeed(
    TeamRelayChat.TeamRelayChat,
    TeamRelayChat.TeamRelayChat.of({
      overview: Effect.succeed(OVERVIEW),
      act: (action) => {
        recorded.actions.push(action);
        return action._tag === "startDm"
          ? Effect.succeed({ groupId: "dm-new" })
          : Effect.fail(new TeamRelayError({ reason: "refused", detail: "Not in this test." }));
      },
      postAsAgent: (post) => {
        recorded.posts.push(post);
        return Effect.succeed({ eventId: "f".repeat(64), createdAt: 1_800_000_000 });
      },
      history: (input) => {
        recorded.histories.push(input);
        return Effect.succeed({ messages: [], activity: [], hasMore: false });
      },
      subscribe: () => Stream.empty,
      personSession: Effect.fail(
        new TeamRelayError({ reason: "refused", detail: "Not in this test." }),
      ),
      publishStatus: () => Effect.succeed(false),
      ...overrides,
    }),
  );

/** A bot's helper thread: registered to the bot, but without the `bot` MCP capability. */
const seedBotHelperThread = Effect.fn("seedBotHelperThread")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO bot (bot_id, name, kind, owner, instructions, rules_rev, model_selection_json,
      runtime_mode, project_id, workspace_strategy_json, tool_policy_json, wake_json, enabled,
      created_at, updated_at)
    VALUES ('bot:alpha', 'Alpha', 'personal', 'owner', '', 1, '{}', 'full-access', 'p',
      '{"type":"root"}', '{"mcpServers":[],"allow":["mcp__t3-code__*"],"deny":[]}', '{}', 1,
      CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
  `;
  yield* sql`
    INSERT INTO bot_conversation VALUES
      ('bot:alpha', 'delegate', ${BOT_THREAD_ID}, ${BOT_THREAD_ID}, '{}', CURRENT_TIMESTAMP)
  `;
});

const pingLayer = Layer.effect(
  PingState.PingState,
  Effect.gen(function* () {
    const fake = yield* makeFakeRelay({ checkLevels: true, appData: true });
    const { ping } = yield* openComputer(fake, ALICE_KEY, {
      features: { scheduledSend: true, later: true },
    });
    return ping;
  }),
);

const handlersWith = (
  options: {
    readonly inbox?: boolean;
    readonly schedule?: boolean;
    readonly promptId?: string;
    readonly authors?: readonly string[];
    readonly link?: boolean;
    readonly chat?: Partial<TeamRelayChat.TeamRelayChat["Service"]>;
    readonly scope?: Partial<McpInvocationContext.McpInvocationScope>;
  } = {},
) => {
  const recorded: Recorded = { actions: [], posts: [], histories: [] };
  const disabled = Effect.fail(
    new TeamRelayError({ reason: "disabled", detail: "Turn on Ping in Labs." }),
  );
  const layer = McpToolAccess.HandlersLayer.layer(messagingHandlersLayer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        inMemoryChat(recorded, options.chat),
        options.schedule
          ? pingLayer
          : Layer.succeed(PingState.PingState, {
              read: () => (options.inbox ? Effect.succeed({}) : disabled),
              update: () => disabled,
              changes: Stream.fromEffect(disabled),
              held: () => Effect.succeed(null),
              heard: Stream.empty,
            }),
        options.schedule
          ? McpToolAccessTestkit.ownerTurnThreadsLayer(
              MessageId.make(options.promptId ?? "owner-message"),
              options,
            )
          : McpToolAccessTestkit.liveThreadsLayer,
        BotThreads.layerWithProjections.pipe(
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provide(NodeCrypto.layerDigest),
        ),
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: ENVIRONMENT_ID,
          requestNamespace: "session:messaging",
          thread: {
            threadId: THREAD_ID,
            providerSessionId: "session:messaging",
            providerInstanceId: INSTANCE,
          },
          client: undefined,
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 0,
          ...options.scope,
        }),
      ),
    ),
  );
  return { layer, recorded };
};

const callTool = (name: string, input: Record<string, unknown>) =>
  Effect.gen(function* () {
    const toolkit = yield* MessagingToolkit;
    return yield* toolkit.handle(name as never, input as never).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts): any => parts.at(-1)?.result),
    );
  });

it.effect(
  "an owner can create, list and cancel a scheduled post and a personal reminder without posting now",
  () =>
    Effect.gen(function* () {
      const { layer, recorded } = handlersWith({
        schedule: true,
        chat: { overview: Effect.succeed({ ...OVERVIEW, me: ALICE }) },
      });
      yield* Effect.gen(function* () {
        for (const kind of ["message", "reminder"]) {
          const call = (params: Record<string, unknown>) =>
            callTool(MESSAGING_SCHEDULE_TOOL, { kind, ...params });
          const { id } = yield* call({
            action: "create",
            at: 2_000_000_000_000,
            text: "Check the plan",
            ...(kind === "message" ? { conversationId: "general" } : {}),
          });
          expect((yield* call({ action: "list" })).items).toMatchObject([
            { id, text: "Check the plan" },
          ]);
          yield* call({ action: "cancel", id });
          expect((yield* call({ action: "list" })).items).toEqual([]);
        }
      }).pipe(Effect.provide(layer));
      expect(recorded.posts).toEqual([]);
    }),
);

it.effect("contacts resolves one person by name, with their existing DM", () =>
  Effect.gen(function* () {
    const { layer } = handlersWith();
    const result = yield* callTool(MESSAGING_CONTACTS_TOOL, { query: "bryant" }).pipe(
      Effect.provide(layer),
    );
    expect(result.ambiguous).toBe(false);
    // The phone key is the same person and is not listed twice.
    expect(result.people).toEqual([
      { personId: BRYANT, displayName: "Bryant Lee", dmConversationId: "dm-bryant" },
    ]);
    expect(result.me).toEqual({ personId: ME, displayName: "Braden" });
  }),
);

it.effect("contacts returns every candidate when a name matches several people", () =>
  Effect.gen(function* () {
    const { layer } = handlersWith();
    const result = yield* callTool(MESSAGING_CONTACTS_TOOL, { query: "Bry" }).pipe(
      Effect.provide(layer),
    );
    expect(result.ambiguous).toBe(true);
    expect(result.people.map((person: { personId: string }) => person.personId).sort()).toEqual(
      [BRYANT, BRYAN].sort(),
    );
    expect(result.note).toContain("Ask the user which one");
  }),
);

it.effect("contacts lists conversations the user can post in, without a query", () =>
  Effect.gen(function* () {
    const { layer } = handlersWith();
    const result = yield* callTool(MESSAGING_CONTACTS_TOOL, {}).pipe(Effect.provide(layer));
    expect(result.ambiguous).toBe(false);
    expect(result.conversations.map((c: { conversationId: string }) => c.conversationId)).toEqual([
      "dm-bryant",
      "general",
    ]);
    expect(result.conversations[0]).toMatchObject({ kind: "dm", members: ["Bryant Lee"] });
    // People exclude the caller and bots are flagged.
    expect(result.people.map((p: { personId: string }) => p.personId)).not.toContain(ME);
    expect(result.people.find((p: { personId: string }) => p.personId === RELEASE_BOT)).toEqual({
      personId: RELEASE_BOT,
      displayName: "Release Bot",
      bot: true,
    });
  }),
);

it.effect("send DMs a person as the signed-in user, tagged with the agent's thread", () =>
  Effect.gen(function* () {
    const { layer, recorded } = handlersWith();
    const result = yield* callTool(MESSAGING_SEND_TOOL, {
      personId: BRYAN,
      text: "We're testing agent messaging.",
    }).pipe(Effect.provide(layer));
    expect(recorded.actions).toEqual([{ _tag: "startDm", people: [BRYAN] }]);
    expect(recorded.posts).toEqual([
      {
        groupId: "dm-new",
        content: "We're testing agent messaging.",
        agent: { environmentId: ENVIRONMENT_ID, threadId: THREAD_ID },
      },
    ]);
    expect(result).toEqual({
      messageId: "f".repeat(64),
      conversationId: "dm-new",
      recipient: "Bryan Ortiz",
      sentAt: iso(1_800_000_000),
    });
  }),
);

it.effect("send resolves a person's other key to the person and reuses their DM", () =>
  Effect.gen(function* () {
    const { layer, recorded } = handlersWith();
    yield* callTool(MESSAGING_SEND_TOOL, { personId: BRYANT_PHONE, text: "Hi" }).pipe(
      Effect.provide(layer),
    );
    expect(recorded.actions).toEqual([{ _tag: "startDm", people: [BRYANT] }]);
  }),
);

it.effect("send posts to a channel the user belongs to", () =>
  Effect.gen(function* () {
    const { layer, recorded } = handlersWith();
    const result = yield* callTool(MESSAGING_SEND_TOOL, {
      conversationId: "general",
      text: "Deploy is green.",
    }).pipe(Effect.provide(layer));
    expect(recorded.actions).toEqual([]);
    expect(recorded.posts[0]?.groupId).toBe("general");
    expect(result.recipient).toBe("#general");
  }),
);

it.effect("send refuses an unknown or unreachable recipient and sends nothing", () =>
  Effect.gen(function* () {
    const { layer, recorded } = handlersWith();
    const unknownPerson = yield* callTool(MESSAGING_SEND_TOOL, {
      personId: "9".repeat(64),
      text: "Hi",
    }).pipe(Effect.provide(layer));
    expect(unknownPerson).toMatchObject({ code: "invalid_request" });
    expect(unknownPerson.message).toContain(MESSAGING_CONTACTS_TOOL);

    const myself = yield* callTool(MESSAGING_SEND_TOOL, { personId: ME, text: "Hi" }).pipe(
      Effect.provide(layer),
    );
    expect(myself).toMatchObject({ code: "invalid_request" });

    const notMember = yield* callTool(MESSAGING_SEND_TOOL, {
      conversationId: "leadership",
      text: "Hi",
    }).pipe(Effect.provide(layer));
    expect(notMember).toMatchObject({ code: "invalid_request" });

    const both = yield* callTool(MESSAGING_SEND_TOOL, {
      personId: BRYANT,
      conversationId: "general",
      text: "Hi",
    }).pipe(Effect.provide(layer));
    expect(both).toMatchObject({ code: "invalid_request" });

    const neither = yield* callTool(MESSAGING_SEND_TOOL, { text: "Hi" }).pipe(
      Effect.provide(layer),
    );
    expect(neither).toMatchObject({ code: "invalid_request" });

    expect(recorded.actions).toEqual([]);
    expect(recorded.posts).toEqual([]);
  }),
);

it.effect("send caps the message length", () =>
  Effect.gen(function* () {
    const { layer, recorded } = handlersWith();
    // The parameter schema refuses it before the handler runs.
    const result = yield* callTool(MESSAGING_SEND_TOOL, {
      personId: BRYANT,
      text: "x".repeat(MESSAGING_MAX_TEXT_LENGTH + 1),
    }).pipe(Effect.provide(layer));
    expect(String(result)).toContain(`at most ${MESSAGING_MAX_TEXT_LENGTH}`);
    expect(recorded.posts).toEqual([]);
  }),
);

it.effect("read returns recent messages with names, newest last, after a given message", () =>
  Effect.gen(function* () {
    const { layer, recorded } = handlersWith({
      chat: {
        history: (input) => {
          recorded.histories.push(input);
          return Effect.succeed({
            messages: [
              message("01", ME, 100, "Testing.", {}),
              message("02", BRYANT, 110, "Got it."),
              message("03", BRYANT_PHONE, 120, "From my phone."),
            ],
            activity: [],
            hasMore: true,
          });
        },
      },
    });
    const all = yield* callTool(MESSAGING_READ_TOOL, { personId: BRYANT }).pipe(
      Effect.provide(layer),
    );
    expect(recorded.histories[0]).toEqual({
      conversation: { _tag: "group", groupId: "dm-bryant" },
    });
    expect(all.conversationId).toBe("dm-bryant");
    expect(all.hasMore).toBe(true);
    expect(all.messages).toEqual([
      {
        id: "01".padEnd(64, "0"),
        authorId: ME,
        authorName: "Braden",
        fromMe: true,
        sentAt: iso(100),
        text: "Testing.",
      },
      {
        id: "02".padEnd(64, "0"),
        authorId: BRYANT,
        authorName: "Bryant Lee",
        fromMe: false,
        sentAt: iso(110),
        text: "Got it.",
      },
      {
        id: "03".padEnd(64, "0"),
        authorId: BRYANT,
        authorName: "Bryant Lee",
        fromMe: false,
        sentAt: iso(120),
        text: "From my phone.",
      },
    ]);

    const after = yield* callTool(MESSAGING_READ_TOOL, {
      conversationId: "dm-bryant",
      afterMessageId: "02".padEnd(64, "0"),
    }).pipe(Effect.provide(layer));
    expect(after.messages.map((m: { text: string }) => m.text)).toEqual(["From my phone."]);
  }),
);

it.effect("read marks messages an agent sent", () =>
  Effect.gen(function* () {
    const { layer } = handlersWith({
      chat: {
        history: () =>
          Effect.succeed({
            messages: [
              message("01", ME, 100, "Testing.", {
                sentByAgent: { environmentId: ENVIRONMENT_ID, threadId: THREAD_ID },
              }),
              message("02", ME, 101, "Webhook", { sentByWebhook: true }),
            ],
            activity: [],
            hasMore: false,
          }),
      },
    });
    const result = yield* callTool(MESSAGING_READ_TOOL, { conversationId: "general" }).pipe(
      Effect.provide(layer),
    );
    expect(result.messages[0]).toMatchObject({ fromMe: true, sentByAgent: true });
    expect(result.messages[1]).toMatchObject({ fromMe: false });
  }),
);

it.effect("read with a person who has no DM yet returns no messages", () =>
  Effect.gen(function* () {
    const { layer, recorded } = handlersWith();
    const result = yield* callTool(MESSAGING_READ_TOOL, { personId: BRYAN }).pipe(
      Effect.provide(layer),
    );
    expect(result.messages).toEqual([]);
    expect(result.note).toContain("No direct messages");
    expect(recorded.histories).toEqual([]);
    expect(recorded.actions).toEqual([]);
  }),
);

it.effect("read waits for a reply from someone else, up to the timeout", () =>
  Effect.gen(function* () {
    const reply = message("09", BRYANT, 200, "Looks good!");
    const { layer } = handlersWith({
      chat: {
        history: () =>
          Effect.succeed({
            messages: [message("01", ME, 100, "Testing.")],
            activity: [],
            hasMore: false,
          }),
        subscribe: (input) =>
          Stream.fromIterable<TeamRelayChatEvent>([
            { _tag: "ping", key: "g:general", at: 150 },
            { _tag: "message", key: "g:dm-bryant", message: message("08", ME, 190, "Mine.") },
            { _tag: "message", key: "g:dm-bryant", message: reply },
          ]).pipe(
            Stream.tap(() =>
              Effect.sync(() =>
                expect(input.conversation).toEqual({ _tag: "group", groupId: "dm-bryant" }),
              ),
            ),
          ),
      },
    });
    const result = yield* callTool(MESSAGING_READ_TOOL, {
      conversationId: "dm-bryant",
      afterMessageId: "01".padEnd(64, "0"),
      waitForReplySeconds: 30,
    }).pipe(Effect.provide(layer));
    expect(result.timedOut).toBe(false);
    expect(result.messages.map((m: { text: string }) => m.text)).toEqual(["Looks good!"]);
  }),
);

// The real clock: the wait starts after the handler's own async reads. One second is the minimum.
it.live("read reports a timeout when nobody replies", () =>
  Effect.gen(function* () {
    const { layer } = handlersWith({ chat: { subscribe: () => Stream.never } });
    const result = yield* callTool(MESSAGING_READ_TOOL, {
      conversationId: "dm-bryant",
      waitForReplySeconds: 1,
    }).pipe(Effect.provide(layer));
    expect(result.timedOut).toBe(true);
    expect(result.messages).toEqual([]);
  }),
);

it.effect("every tool says clearly when Messaging is not set up or signed in", () =>
  Effect.gen(function* () {
    const notConfigured = handlersWith({
      chat: {
        overview: Effect.fail(
          new TeamRelayError({ reason: "not-configured", detail: "Set the relay URL first." }),
        ),
      },
    });
    for (const [tool, input] of [
      [MESSAGING_CONTACTS_TOOL, {}],

      [MESSAGING_SEND_TOOL, { personId: BRYANT, text: "Hi" }],
      [MESSAGING_READ_TOOL, { conversationId: "general" }],
    ] as const) {
      const result = yield* callTool(tool, input).pipe(Effect.provide(notConfigured.layer));
      expect(result.code).toBe("capability_denied");
      expect(result.message).toContain("Ping is not set up");
    }

    const unbound = handlersWith({
      chat: {
        overview: Effect.fail(
          new TeamRelayError({ reason: "refused", detail: "Not signed in.", status: 403 }),
        ),
      },
    });
    const refused = yield* callTool(MESSAGING_CONTACTS_TOOL, {}).pipe(
      Effect.provide(unbound.layer),
    );
    expect(refused.code).toBe("capability_denied");
    expect(refused.message).toContain("not signed in");

    const down = handlersWith({
      chat: {
        overview: Effect.fail(
          new TeamRelayError({ reason: "unreachable", detail: "The relay did not answer." }),
        ),
      },
    });
    const unreachable = yield* callTool(MESSAGING_CONTACTS_TOOL, {}).pipe(
      Effect.provide(down.layer),
    );
    expect(unreachable.code).toBe("orchestration_error");
    expect(unreachable.message).toContain("The relay did not answer.");
  }),
);

it.effect("a bot's threads, helpers included, cannot use Messaging as their owner", () =>
  Effect.gen(function* () {
    const botThread = {
      threadId: BOT_THREAD_ID,
      providerSessionId: "session:bot",
      providerInstanceId: INSTANCE,
    };
    const calls = [
      [MESSAGING_ADMIN_TOOL, { action: { _tag: "restoreChannel", groupId: "news" } }],
      [MESSAGING_SEARCH_TOOL, { query: "release" }],
      [MESSAGING_INBOX_TOOL, { action: "threads" }],
      [MESSAGING_SCHEDULE_TOOL, { kind: "message", action: "list" }],
      [MESSAGING_CONTACTS_TOOL, {}],
      [MESSAGING_SEND_TOOL, { personId: BRYANT, text: "Hi" }],
      [MESSAGING_READ_TOOL, { conversationId: "general" }],
    ] as const;

    // A bot's own thread carries the `bot` capability.
    const own = handlersWith({
      scope: { thread: botThread, capabilities: new Set(["orchestration", "bot"] as const) },
    });
    for (const [tool, input] of calls) {
      const result = yield* callTool(tool, input).pipe(Effect.provide(own.layer));
      expect(result.code).toBe("capability_denied");
    }

    // A helper it delegated to does not, but is registered to the bot.
    const helper = handlersWith({ scope: { thread: botThread } });
    yield* Effect.gen(function* () {
      yield* seedBotHelperThread();
      for (const [tool, input] of calls) {
        const result = yield* callTool(tool, input);
        expect(result.code).toBe("capability_denied");
      }
    }).pipe(Effect.provide(helper.layer));

    expect([...own.recorded.posts, ...helper.recorded.posts]).toEqual([]);
    expect([...own.recorded.actions, ...helper.recorded.actions]).toEqual([]);
  }),
);

it("no bot policy allows the Messaging tools, even a broad allow glob", () => {
  const policy = { mcpServers: [], allow: ["mcp__t3-code__*", "*"], deny: [] };
  for (const tool of [
    MESSAGING_ADMIN_TOOL,
    MESSAGING_CONTACTS_TOOL,
    MESSAGING_SEND_TOOL,
    MESSAGING_READ_TOOL,
    MESSAGING_SEARCH_TOOL,
    MESSAGING_INBOX_TOOL,
    MESSAGING_SCHEDULE_TOOL,
    MESSAGING_FILES_TOOL,
    MESSAGING_PINS_TOOL,
    MESSAGING_BOOKMARKS_TOOL,
  ]) {
    expect(botToolAllowed(policy, mcpToolName(T3_MCP_SERVER_NAME, tool))).toBe(false);
  }
});

it.effect(
  "hides Ping files MCP tools while pingFiles is off and preserves omitted bookmark fields on edit",
  () =>
    Effect.gen(function* () {
      const gatedTools = [
        MessagingToolkit.tools[MESSAGING_FILES_TOOL],
        MessagingToolkit.tools[MESSAGING_PINS_TOOL],
        MessagingToolkit.tools[MESSAGING_BOOKMARKS_TOOL],
      ];
      const baseScope: McpInvocationContext.McpInvocationScope = {
        environmentId: ENVIRONMENT_ID,
        requestNamespace: "test",
        issuedAt: 0,
        client: undefined,
        capabilities: new Set(["orchestration"] as const),
        thread: {
          threadId: THREAD_ID,
          providerSessionId: "session:1",
          providerInstanceId: INSTANCE,
        },
      };
      const initPayload = {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0.0" },
      };
      yield* Effect.sync(() => {
        for (const tool of gatedTools) {
          const enabledWhen = Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen);
          expect(enabledWhen?.(initPayload)).toBe(false);
        }
      }).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, baseScope));
      yield* Effect.sync(() => {
        for (const tool of gatedTools) {
          const enabledWhen = Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen);
          expect(enabledWhen?.(initPayload)).toBe(true);
        }
      }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...baseScope,
          pingFiles: true,
        }),
      );

      const seenActions: Array<unknown> = [];
      const mockPingFiles = Layer.succeed(
        PingFiles.PingFiles,
        PingFiles.PingFiles.of({
          listFiles: () => Effect.succeed({ files: [], hasMore: false }),
          listLinks: () => Effect.succeed({ links: [], hasMore: false }),
          listBookmarks: () => Effect.succeed({ groupId: "general", bookmarks: [], folders: [] }),
          actBookmark: (action) => {
            seenActions.push(action);
            return Effect.succeed({
              groupId: "general",
              eventId: "1".repeat(64),
              bookmarks: [
                {
                  id: "bm_12345678",
                  url: "https://example.com/v2",
                  title: "Updated",
                  emoji: "📌",
                  folderId: "bf_12345678",
                  createdAt: 100,
                  updatedAt: 101,
                  author: ME,
                  eventId: "1".repeat(64),
                },
              ],
              folders: [],
            });
          },
          createUploadUrl: () => Effect.succeed({ relativeUrl: "/u", expiresAt: 0, maxBytes: 1 }),
          createDownloadUrl: () => Effect.succeed({ relativeUrl: "/d", expiresAt: 0 }),
          shareFile: () => Effect.succeed({ groupId: "general", eventId: "1".repeat(64) }),
        }),
      );
      const harness = handlersWith({ scope: { pingFiles: true } });
      const result = yield* callTool(MESSAGING_BOOKMARKS_TOOL, {
        conversationId: "general",
        action: "add_bookmark",
        id: "bm_12345678",
        url: "https://example.com/v2",
        title: "Updated",
      }).pipe(Effect.provide(Layer.mergeAll(harness.layer, mockPingFiles)));
      expect(result.bookmarks[0]).toMatchObject({ emoji: "📌", folderId: "bf_12345678" });
      // Omitted emoji and folderId stay undefined (not "" or null) so PingFiles.actBookmark keeps existing values.
      expect(seenActions[0]).toEqual({
        _tag: "upsertBookmark",
        groupId: "general",
        id: "bm_12345678",
        url: "https://example.com/v2",
        title: "Updated",
      });
    }),
);

it.effect("names the disabled view and returns bounded, actionable inbox results", () =>
  Effect.gen(function* () {
    const disabled = yield* callTool(MESSAGING_INBOX_TOOL, { action: "threads" }).pipe(
      Effect.provide(handlersWith().layer),
    );
    expect(disabled.message).toContain("Threads is off");
    const root = "1".repeat(64);
    const event = (id: string, created_at: number, tags: string[][]): NostrEvent => ({
      id,
      kind: KIND.chat,
      content: "Hello",
      sig: "",
      pubkey: BRYANT_PHONE,
      created_at,
      tags: [["h", "general"], ["p", ME], ...tags],
    });
    const reply = event("2".repeat(64), 2, [["e", root, "", "root"]]);
    const { layer } = handlersWith({
      inbox: true,
      chat: {
        personSession: Effect.succeed({
          me: ME,
          account: ME,
          keys: Effect.succeed([ME]),
          secretKey: new Uint8Array(32),
          countKeywords: () => Effect.void,
          editing: Semaphore.makeUnsafe(1),
          channelReadAt: () => 0,
          membership: Effect.succeed({
            members: new Map([["general", event("m", 1, [])]]),
            shared: new Set<string>(),
          }),
          connection: {
            pubkey: ME,
            query: ([filter]) => Effect.succeed(filter?.["#p"] ? [event(root, 1, []), reply] : []),
            publish: () => Effect.void,
            subscribe: () => Effect.void,
            closed: Effect.never,
          },
        }),
      },
    });
    const result = yield* callTool(MESSAGING_INBOX_TOOL, { action: "activity", limit: 1 }).pipe(
      Effect.provide(layer),
    );
    expect(result.activity).toHaveLength(1);
    expect(result.activity[0]).toMatchObject({
      itemId: reply.id,
      conversationId: "general",
      rootId: root,
      authorName: "Bryant Lee",
      read: false,
    });
  }),
);

it.effect(
  "keeps Ping search off by default and returns only readable conversations to owner threads",
  () =>
    Effect.gen(function* () {
      const params = { query: "", has: ["file"] };
      const disabled = yield* callTool(MESSAGING_SEARCH_TOOL, params).pipe(
        Effect.provide(handlersWith().layer),
      );
      expect(disabled.code).toBe("capability_denied");
      const { layer } = handlersWith({
        scope: { pingSearch: true },
        chat: {
          act: () =>
            Effect.succeed({
              found: ["general", "leadership"].map((groupId) => ({
                groupId,
                message: message("a", BRYANT_PHONE, 123, "", {
                  attachments: [
                    {
                      name: "launch.pdf",
                      mime: "application/pdf",
                      size: 10,
                      sha256: "a".repeat(64),
                    },
                  ],
                }),
              })),
              searchPartial: true,
            }),
        },
      });
      const result = yield* callTool(MESSAGING_SEARCH_TOOL, params).pipe(Effect.provide(layer));
      expect(result).toMatchObject({
        partial: true,
        hits: [{ conversationId: "general", authorId: BRYANT, text: "launch.pdf" }],
      });
    }),
);

it.effect("a collaborator's prompt cannot schedule or inspect the owner's messages", () =>
  Effect.gen(function* () {
    const { layer } = handlersWith({ schedule: true, promptId: "team-relay:" + "a".repeat(64) });
    const result = yield* callTool(MESSAGING_SCHEDULE_TOOL, {
      kind: "message",
      action: "list",
    }).pipe(Effect.provide(layer));
    expect(result).toMatchObject({ code: "capability_denied" });
  }),
);

it.effect("a guest turn in a regular thread cannot create a scheduled post", () => {
  const { layer } = handlersWith({ schedule: true, promptId: "guest-message" });
  return Effect.gen(function* () {
    yield* seedBotHelperThread();
    const sql = yield* SqlClient.SqlClient;
    const asker = JSON.stringify({ ...BotThreads.T3_OWNER_ASKER, guest: true });
    yield* sql`
      INSERT INTO bot_turn (message_id, bot_id, thread_id, asker_json, created_at)
      VALUES ('guest-message','bot:alpha',${THREAD_ID},${asker},CURRENT_TIMESTAMP)
    `;
    const result = yield* callTool(MESSAGING_SCHEDULE_TOOL, {
      kind: "message",
      action: "create",
      conversationId: "general",
      text: "guest",
      at: 4102444800000,
    });
    expect(result).toMatchObject({ code: "capability_denied" });
  }).pipe(Effect.provide(layer));
});

it.effect.each([
  [["owner"], false, true],
  [["owner", "owner"], false, true],
  [["guest"], true, false],
  [["guest"], false, false],
  [["owner", "guest"], false, false],
  [["owner"], true, true],
  [["owner", "collaborator"], false, false],
  [["owner", "agent"], false, false],
] as const)("checks schedule authors %j with guest link %s", ([authors, link, allowed]) =>
  Effect.gen(function* () {
    const { layer } = handlersWith({ schedule: true, authors, link });
    const result = yield* callTool(MESSAGING_SCHEDULE_TOOL, {
      kind: "message",
      action: "list",
    }).pipe(Effect.provide(layer));
    expect(result).toMatchObject(allowed ? { items: [] } : { code: "capability_denied" });
  }),
);
