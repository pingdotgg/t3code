import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProviderDriverKind,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BotMemory from "./BotMemory.ts";
import * as BotThreads from "./BotThreads.ts";
import { botBuiltInTools } from "./toolPolicy.ts";

const layer = BotThreads.layerWithProjections.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(NodeCrypto.layerDigest),
);

const seedBot = Effect.fn("seedBot")(function* (id: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO bot (bot_id, name, kind, owner, instructions, rules_rev, model_selection_json,
      runtime_mode, project_id, workspace_strategy_json, tool_policy_json, wake_json, enabled,
      created_at, updated_at)
    VALUES (${id}, 'Helper', 'team', 'owner', '', 1, '{}', 'full-access', 'p',
      '{"type":"root"}', '{"mcpServers":[],"allow":["Read"],"deny":[]}', '{}', 1,
      CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
  `;
  const threadId = ThreadId.make(`thread:${id}`);
  yield* sql`
    INSERT INTO bot_conversation VALUES
      (${id}, 't3', 'onboarding', ${threadId}, '{}', CURRENT_TIMESTAMP)
  `;
  return threadId;
});

it.effect(
  "offers question cards in the owner's chat without stalling channel or routine turns",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const threads = yield* BotThreads.BotThreads;
      const threadId = yield* seedBot("bot:helper");
      const tools = Effect.gen(function* () {
        const policy = yield* threads.forThread(threadId);
        return botBuiltInTools(policy!.toolPolicy, ["Read", "AskUserQuestion"]);
      });
      assert.deepStrictEqual(yield* tools, ["Read", "AskUserQuestion"]);
      yield* sql`UPDATE bot_conversation SET channel = 'team-relay'`;
      assert.deepStrictEqual(yield* tools, ["Read"]);
      yield* sql`UPDATE bot_conversation SET channel = 't3', conversation_key = 'routine:1'`;
      assert.deepStrictEqual(yield* tools, ["Read"]);
      yield* sql`UPDATE bot_conversation SET conversation_key = 'main'`;
      yield* sql`UPDATE bot SET tool_policy_json = '{"mcpServers":[],"allow":["Read"],"deny":["AskUserQuestion"]}'`;
      assert.deepStrictEqual(yield* tools, ["Read"]);
    }).pipe(Effect.provide(layer)),
);

it.effect("a message from another agent cannot inherit the owner's permission", () =>
  Effect.gen(function* () {
    const threads = yield* BotThreads.BotThreads;
    const threadId = yield* seedBot("bot:external");
    const messageId = MessageId.make("from-agent");
    yield* threads.recordContinuation({ threadId, messageId, source: { creationSource: "mcp" } });
    const asker = yield* threads.askerForMessage(threadId, messageId);
    assert.isFalse(BotThreads.canRunUnfenced("personal", asker));
  }).pipe(Effect.provide(layer)),
);

const startTurn = Effect.fn("startTurn")(function* (threadId: ThreadId) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const { thread } = idleThreadProjection(liveThreadShell(threadId));
  const { providerInstanceId, modelSelection, createdAt } = thread;
  yield* store.apply({
    id: EventId.make(`create:${threadId}`),
    threadId,
    type: "thread.created",
    occurredAt: createdAt,
    payload: thread,
  });
  const runId = RunId.make(`run:${threadId}`);
  const nodeId = NodeId.make(`node:${threadId}`);
  const userMessageId = MessageId.make(`message:${threadId}`);
  yield* store.apply({
    id: EventId.make(`run:${threadId}`),
    threadId,
    runId,
    nodeId,
    type: "run.created",
    occurredAt: createdAt,
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId,
    payload: {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId,
      rootNodeId: nodeId,
      activeAttemptId: null,
      status: "running",
      requestedAt: createdAt,
      startedAt: createdAt,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  return userMessageId;
});

const memoryLayer = BotMemory.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      BotThreads.layerWithProjections,
      ProjectionStore.layer,
      ServerSettings.layerTest(),
    ),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(NodeCrypto.layerDigest),
);

it.effect(
  "isolates durable facts by bot and active asker, including replacements and deletion",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const memory = yield* BotMemory.BotMemory;
      const thread = yield* seedBot("bot:one");
      const other = yield* seedBot("bot:two");
      const message = yield* startTurn(thread);
      yield* startTurn(other);
      const owner = { key: "briefing", fact: "Email on Fridays" };
      assert.strictEqual(
        (yield* Effect.flip(memory.remember(thread, owner))).reason,
        "not-allowed",
      );
      yield* sql`UPDATE bot SET tool_policy_json = '{"mcpServers":[],"allow":["Read","Write"],"deny":[]}'`;
      const secret = { key: "login", fact: "password: elevenletters" };
      assert.strictEqual((yield* Effect.flip(memory.remember(thread, secret))).reason, "invalid");
      yield* memory.remember(thread, owner);
      assert.deepStrictEqual(yield* memory.recall(other, "briefing"), []);
      assert.isFalse(yield* memory.forget(other, owner.key));

      yield* sql`
        INSERT INTO bot_turn (message_id, bot_id, thread_id, asker_json, created_at)
        VALUES (${message}, 'bot:one', ${thread},
          '{"channel":"slack","id":"pat","displayName":"Pat"}', CURRENT_TIMESTAMP)
      `;
      assert.deepStrictEqual(yield* memory.recall(thread, "briefing"), []);
      assert.isFalse(yield* memory.forget(thread, owner.key));
      yield* memory.remember(thread, { key: owner.key, fact: "Monday" });
      const pat = { key: owner.key, fact: "Tuesday" };
      yield* memory.remember(thread, pat);
      assert.deepStrictEqual(yield* memory.recall(thread, "tues"), [pat]);
      assert.deepStrictEqual(yield* memory.recall(thread, "%"), []);
      assert.deepStrictEqual(yield* memory.recall(thread, "briefing"), [pat]);
      yield* sql`UPDATE bot_turn SET asker_json = '{"channel":"team-relay","id":"pat","displayName":"Pat"}'`;
      assert.deepStrictEqual(yield* memory.recall(thread, "briefing"), []);
      yield* sql`DELETE FROM bot_turn`;
      assert.deepStrictEqual(yield* memory.recall(thread, "fri"), [owner]);
      assert.isTrue(yield* memory.forget(thread, owner.key));
      assert.deepStrictEqual(yield* memory.recall(thread, "briefing"), []);
      yield* sql`DELETE FROM bot WHERE bot_id = 'bot:one'`;
      assert.lengthOf(yield* sql`SELECT * FROM bot_memory`, 0);
    }).pipe(Effect.provide(memoryLayer)),
);

it("only an owner-started chain may change a personal bot's routines", () => {
  const owner = BotThreads.T3_OWNER_ASKER;
  const sibling = {
    channel: BotThreads.BOT_CHANNEL,
    id: BotThreads.formatBotAskerId("bot:chief", 1),
    displayName: "Chief of Staff",
    ownerRooted: true as const,
  };
  assert.isTrue(BotThreads.ownerStarted(owner));
  assert.isTrue(
    BotThreads.ownerStarted({
      channel: "team-relay",
      id: "p1",
      displayName: "Owner",
      verifiedOwnerDm: true,
    }),
  );
  assert.isTrue(BotThreads.ownerStarted(sibling));
  assert.isTrue(BotThreads.mayChangeRoutines("personal", sibling));
  assert.isFalse(BotThreads.mayChangeRoutines("team", sibling));
  // A routine or proactive check acts as the owner but was not asked by them.
  assert.isFalse(BotThreads.ownerStarted({ ...owner, automated: true }));
  assert.isFalse(BotThreads.ownerStarted({ ...sibling, automated: true }));
  // A bot asker without the server's mark, whatever it is called.
  assert.isFalse(
    BotThreads.ownerStarted({
      channel: BotThreads.BOT_CHANNEL,
      id: "owner",
      displayName: "T3 Code user",
    }),
  );
  assert.isFalse(BotThreads.ownerStarted({ channel: "slack", id: "owner", displayName: "Owner" }));
  assert.isFalse(BotThreads.ownerStarted({ channel: "agent", id: "thread:x", displayName: "x" }));
});

it("gives the owner's MCP gateway only to turns the owner started, or the owner's routines", () => {
  const owner = BotThreads.T3_OWNER_ASKER;
  assert.isTrue(BotThreads.ownerGatewayTurn(owner));
  assert.isTrue(BotThreads.ownerGatewayTurn(BotThreads.AUTOMATED_OWNER_ASKER));
  assert.isTrue(
    BotThreads.ownerGatewayTurn({
      channel: "team-relay",
      id: "p1",
      displayName: "Owner",
      verifiedOwnerDm: true,
    }),
  );
  assert.isTrue(
    BotThreads.ownerGatewayTurn({
      channel: BotThreads.BOT_CHANNEL,
      id: BotThreads.formatBotAskerId("bot:chief", 1),
      displayName: "Chief of Staff",
      ownerRooted: true,
    }),
  );
  // A stranger over Messaging, an unmarked bot, or another channel's "owner" is someone else.
  assert.isFalse(
    BotThreads.ownerGatewayTurn({ channel: "team-relay", id: "p2", displayName: "Visitor" }),
  );
  assert.isFalse(
    BotThreads.ownerGatewayTurn({
      channel: BotThreads.BOT_CHANNEL,
      id: "owner",
      displayName: "T3 Code user",
    }),
  );
  assert.isFalse(
    BotThreads.ownerGatewayTurn({ channel: "slack", id: "owner", displayName: "Owner" }),
  );
});
