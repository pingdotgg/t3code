import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type TeamRelayChatAction,
  type TeamRelayChatEvent,
  type TeamRelayChatHistoryInput,
  type TeamRelayChatMessage,
  type TeamRelayChatOverview,
} from "@t3tools/contracts/teamRelayChat";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as BotThreads from "../../../bots/BotThreads.ts";
import { botToolAllowed, mcpToolName, T3_MCP_SERVER_NAME } from "../../../bots/toolPolicy.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as TeamRelayChat from "../../../teamRelay/TeamRelayChat.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import {
  MESSAGING_CONTACTS_TOOL,
  MESSAGING_MAX_TEXT_LENGTH,
  MESSAGING_READ_TOOL,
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

const handlersWith = (
  options: {
    readonly chat?: Partial<TeamRelayChat.TeamRelayChat["Service"]>;
    readonly scope?: Partial<McpInvocationContext.McpInvocationScope>;
  } = {},
) => {
  const recorded: Recorded = { actions: [], posts: [], histories: [] };
  const layer = McpToolAccess.HandlersLayer.layer(messagingHandlersLayer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        inMemoryChat(recorded, options.chat),
        McpToolAccessTestkit.liveThreadsLayer,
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
      expect(result.message).toContain("The Hub Messaging is not set up");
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
  for (const tool of [MESSAGING_CONTACTS_TOOL, MESSAGING_SEND_TOOL, MESSAGING_READ_TOOL]) {
    expect(botToolAllowed(policy, mcpToolName(T3_MCP_SERVER_NAME, tool))).toBe(false);
  }
});
