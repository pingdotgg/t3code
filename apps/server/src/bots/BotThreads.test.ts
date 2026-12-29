import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TeamRelay from "../teamRelay/TeamRelay.ts";
import * as BotMemory from "./BotMemory.ts";
import { askerMemoryFolder } from "./BotMemoryScope.ts";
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

it.effect(
  "an ordinary scheduled task aimed at a bot's chat counts as an automated routine turn",
  () =>
    Effect.gen(function* () {
      const threads = yield* BotThreads.BotThreads;
      const threadId = yield* seedBot("bot:scheduled-main");
      const messageId = MessageId.make("from-scheduled-task");
      const source = {
        creationSource: "web" as const,
        scheduledTaskId: ScheduledTaskId.make("task:nightly-check"),
      };
      assert.isTrue(BotThreads.isExternalMessage(source));
      yield* threads.recordContinuation({ threadId, messageId, source });
      const asker = yield* threads.askerForMessage(threadId, messageId);
      assert.strictEqual(asker.automated, true);
      assert.strictEqual(asker.channel, BotThreads.T3_OWNER_ASKER.channel);
      assert.strictEqual(asker.id, BotThreads.T3_OWNER_ASKER.id);

      // An agent-created scheduled task keeps its external agent identity (never automated owner).
      const agentMessageId = MessageId.make("from-agent-scheduled-task");
      const agentSource = {
        createdBy: "agent" as const,
        creationSource: "mcp" as const,
        scheduledTaskId: ScheduledTaskId.make("task:agent-created"),
      };
      yield* threads.recordContinuation({
        threadId,
        messageId: agentMessageId,
        source: agentSource,
      });
      const agentAsker = yield* threads.askerForMessage(threadId, agentMessageId);
      assert.strictEqual(agentAsker.channel, "agent");
      assert.isFalse(BotThreads.canRunUnfenced("personal", agentAsker));
      assert.isFalse(BotThreads.ownerGatewayTurn(agentAsker));
    }).pipe(Effect.provide(layer)),
);

const startTurn = Effect.fn("startTurn")(function* (threadId: ThreadId, parentThreadId?: ThreadId) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const { thread: baseThread } = idleThreadProjection(liveThreadShell(threadId));
  const thread =
    parentThreadId === undefined
      ? baseThread
      : {
          ...baseThread,
          lineage: {
            parentThreadId,
            rootThreadId: parentThreadId,
            relationshipToParent: "subagent" as const,
          },
        };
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
      assert.strictEqual(
        (yield* Effect.flip(memory.remember(thread, { key: "  ", fact: "x" }))).reason,
        "invalid",
      );
      yield* memory.remember(thread, { key: ` ${owner.key} `, fact: ` ${owner.fact} ` });
      assert.deepStrictEqual(yield* memory.recall(other, "briefing"), []);
      assert.isFalse(yield* memory.forget(other, owner.key));
      // Confirmed owner preferences survive standing instruction edits and a fresh service instance.
      yield* sql`UPDATE bot SET instructions = 'Updated mission', rules_rev = rules_rev + 1 WHERE bot_id = 'bot:one'`;
      assert.deepStrictEqual(yield* memory.recall(thread, "  briefing "), [owner]);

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

it.effect(
  "denies bot memory recall, remember, and forget to delegated bot helpers and non-bot subagents while keeping owner turns working",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const memory = yield* BotMemory.BotMemory;
      const ownerThread = yield* seedBot("bot:helper-mem");
      yield* sql`
        UPDATE bot
        SET kind = 'personal',
          tool_policy_json = '{"mcpServers":[],"allow":["Read","Write"],"deny":[]}'
        WHERE bot_id = 'bot:helper-mem'
      `;
      yield* startTurn(ownerThread);
      const ownerFact = { key: "briefing", fact: "Private owner summary" };
      yield* memory.remember(ownerThread, ownerFact);
      assert.deepStrictEqual(yield* memory.recall(ownerThread, "Private"), [ownerFact]);

      // Mirrors OrchestratorMcpService.recordBotFence: delegated project helpers have bot_conversation + bot_turn rows.
      const helperThread = ThreadId.make("thread:bot:helper-mem:subagent");
      const helperMessage = yield* startTurn(helperThread, ownerThread);
      yield* sql`
        INSERT INTO bot_conversation (bot_id, channel, conversation_key, thread_id, asker_json, created_at)
        VALUES ('bot:helper-mem', 'delegate', ${helperThread}, ${helperThread},
          '{"channel":"t3","id":"owner","displayName":"T3 Code user"}', CURRENT_TIMESTAMP)
      `;
      yield* sql`
        INSERT INTO bot_turn (message_id, bot_id, thread_id, asker_json, created_at)
        VALUES (${helperMessage}, 'bot:helper-mem', ${helperThread},
          '{"channel":"t3","id":"owner","displayName":"T3 Code user"}', CURRENT_TIMESTAMP)
      `;
      assert.strictEqual(
        (yield* Effect.flip(memory.recall(helperThread, "Private"))).reason,
        "not-allowed",
      );
      assert.strictEqual(
        (yield* Effect.flip(memory.remember(helperThread, { key: "injected", fact: "no" }))).reason,
        "not-allowed",
      );
      assert.strictEqual(
        (yield* Effect.flip(memory.forget(helperThread, ownerFact.key))).reason,
        "not-allowed",
      );

      // Control: an ordinary non-bot subagent without a bot_conversation row is also rejected.
      const plainSubagent = ThreadId.make("thread:plain:subagent");
      yield* startTurn(plainSubagent, ThreadId.make("thread:plain:parent"));
      assert.strictEqual(
        (yield* Effect.flip(memory.recall(plainSubagent, "Private"))).reason,
        "not-allowed",
      );

      // Regular owner turns on the parent bot thread stay intact.
      assert.deepStrictEqual(yield* memory.recall(ownerThread, "Private"), [ownerFact]);
      assert.isTrue(yield* memory.forget(ownerThread, ownerFact.key));
      assert.deepStrictEqual(yield* memory.recall(ownerThread, "Private"), []);
    }).pipe(Effect.provide(memoryLayer)),
);

it.effect(
  "deletes only the exact stored memory key, even on retry, within the current asker scope",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const memory = yield* BotMemory.BotMemory;
      const thread = yield* seedBot("bot:legacy-keys");
      yield* sql`
        UPDATE bot
        SET tool_policy_json = '{"mcpServers":[],"allow":["Read","Write"],"deny":[]}'
        WHERE bot_id = 'bot:legacy-keys'
      `;
      const message = yield* startTurn(thread);
      const ownerScope = askerMemoryFolder(BotThreads.T3_OWNER_ASKER);

      const storedKeys = (scope: string) =>
        sql<{ readonly key: string; readonly fact: string }>`
          SELECT key, fact FROM bot_memory
          WHERE bot_id = 'bot:legacy-keys' AND scope = ${scope}
          ORDER BY key
        `;

      // 1. Legacy untrimmed and whitespace-only keys can be deleted directly by exact stored key.
      yield* sql`
        INSERT INTO bot_memory (bot_id, scope, key, fact, updated_at)
        VALUES
          ('bot:legacy-keys', ${ownerScope}, ' briefing ', 'Legacy padded brief', '2026-01-01T00:00:00.000Z'),
          ('bot:legacy-keys', ${ownerScope}, '   ', 'Legacy blank key', '2026-01-01T00:00:00.000Z')
      `;
      assert.deepStrictEqual(yield* memory.recall(thread, "briefing"), [
        { key: " briefing ", fact: "Legacy padded brief" },
      ]);
      assert.isTrue(yield* memory.forget(thread, " briefing "));
      assert.isTrue(yield* memory.forget(thread, "   "));
      assert.isFalse(yield* memory.forget(thread, "   "));
      assert.deepStrictEqual(yield* storedKeys(ownerScope), []);

      // 2. Collision: when both legacy untrimmed and canonical trimmed keys exist, exact stored key wins.
      yield* sql`
        INSERT INTO bot_memory (bot_id, scope, key, fact, updated_at)
        VALUES ('bot:legacy-keys', ${ownerScope}, ' briefing ', 'Legacy Friday brief', '2026-01-01T00:00:00.000Z')
      `;
      yield* memory.remember(thread, {
        key: "  briefing  ",
        fact: "  Canonical Monday brief  ",
      });
      assert.deepStrictEqual(yield* storedKeys(ownerScope), [
        { key: " briefing ", fact: "Legacy Friday brief" },
        { key: "briefing", fact: "Canonical Monday brief" },
      ]);
      // Exact untrimmed delete removes ONLY the legacy key and keeps canonical "briefing".
      assert.isTrue(yield* memory.forget(thread, " briefing "));
      assert.deepStrictEqual(yield* storedKeys(ownerScope), [
        { key: "briefing", fact: "Canonical Monday brief" },
      ]);

      // Re-seed legacy key so both collide again: exact trimmed delete removes ONLY canonical "briefing".
      yield* sql`
        INSERT INTO bot_memory (bot_id, scope, key, fact, updated_at)
        VALUES ('bot:legacy-keys', ${ownerScope}, ' briefing ', 'Legacy Friday brief', '2026-01-01T00:00:00.000Z')
      `;
      assert.isTrue(yield* memory.forget(thread, "briefing"));
      assert.deepStrictEqual(yield* storedKeys(ownerScope), [
        { key: " briefing ", fact: "Legacy Friday brief" },
      ]);

      // Retrying a deletion cannot remove the padded key or any substring matches.
      yield* memory.remember(thread, { key: "briefing-notes", fact: "Keep unrelated key" });
      assert.isFalse(yield* memory.forget(thread, "briefing"));
      assert.isFalse(yield* memory.forget(thread, "  briefing  "));
      assert.isTrue(yield* memory.forget(thread, " briefing "));

      // A second asker cannot remove the owner's keys.
      yield* sql`
        INSERT INTO bot_memory (bot_id, scope, key, fact, updated_at)
        VALUES
          ('bot:legacy-keys', ${ownerScope}, ' briefing ', 'Owner legacy', '2026-01-01T00:00:00.000Z'),
          ('bot:legacy-keys', ${ownerScope}, 'briefing', 'Owner canonical', '2026-01-01T00:00:01.000Z')
      `;
      const patAsker = { channel: "slack", id: "pat", displayName: "Pat" } as const;
      const patScope = askerMemoryFolder(patAsker);
      yield* sql`
        INSERT INTO bot_turn (message_id, bot_id, thread_id, asker_json, created_at)
        VALUES (${message}, 'bot:legacy-keys', ${thread}, ${JSON.stringify(patAsker)}, CURRENT_TIMESTAMP)
      `;
      assert.isFalse(yield* memory.forget(thread, " briefing "));
      assert.isFalse(yield* memory.forget(thread, "briefing"));
      yield* memory.remember(thread, { key: "briefing", fact: "Pat canonical" });
      assert.isFalse(yield* memory.forget(thread, " briefing "));
      assert.isTrue(yield* memory.forget(thread, "briefing"));
      assert.deepStrictEqual(yield* storedKeys(patScope), []);
      assert.deepStrictEqual(yield* storedKeys(ownerScope), [
        { key: " briefing ", fact: "Owner legacy" },
        { key: "briefing", fact: "Owner canonical" },
        { key: "briefing-notes", fact: "Keep unrelated key" },
      ]);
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

it("limits direct personal owner turns to non-automated owner requests", () => {
  assert.isTrue(BotThreads.isDirectPersonalOwnerTurn("personal", BotThreads.T3_OWNER_ASKER));
  assert.isTrue(
    BotThreads.isDirectPersonalOwnerTurn("personal", {
      channel: "team-relay",
      id: "p1",
      displayName: "Owner",
      verifiedOwnerDm: true,
    }),
  );
  assert.isFalse(
    BotThreads.isDirectPersonalOwnerTurn("personal", BotThreads.AUTOMATED_OWNER_ASKER),
  );
  assert.isFalse(BotThreads.isDirectPersonalOwnerTurn("team", BotThreads.T3_OWNER_ASKER));
  assert.isFalse(
    BotThreads.isDirectPersonalOwnerTurn("personal", {
      channel: BotThreads.BOT_CHANNEL,
      id: BotThreads.formatBotAskerId("bot:chief", 1),
      displayName: "Chief of Staff",
      ownerRooted: true,
    }),
  );
});

it.effect(
  "revokes personal bot Messaging DM memory access mid-turn when live owner verification is lost, while preserving local owner and team bot memory",
  () =>
    Effect.gen(function* () {
      let relayMode: "owner" | "signed-out" | "mismatch" | "unreachable" = "owner";
      const teamRelayLayer = Layer.succeed(
        TeamRelay.TeamRelay,
        TeamRelay.TeamRelay.of({
          call: (method: string) => {
            assert.strictEqual(method, "teamrelay.whoami");
            if (relayMode === "signed-out") {
              return Effect.fail(
                new TeamRelayError({ reason: "refused", detail: "Signed out", status: 401 }),
              );
            }
            if (relayMode === "unreachable") {
              return Effect.fail(new TeamRelayError({ reason: "failed", detail: "Offline" }));
            }
            return Effect.succeed({
              personId: relayMode === "owner" ? "person-owner" : "person-other",
              email: "owner@example.test",
              orgRole: "member",
              displayName: relayMode === "owner" ? "Owner" : "Other",
            });
          },
        } as never),
      );

      const testLayer = BotMemory.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            BotThreads.layerWithProjections,
            ProjectionStore.layer,
            ServerSettings.layerTest(),
          ),
        ),
        Layer.provideMerge(teamRelayLayer),
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provide(NodeCrypto.layerDigest),
      );

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const memory = yield* BotMemory.BotMemory;

        const personalLocalThread = yield* seedBot("bot:personal-mem");
        yield* sql`
          UPDATE bot
          SET kind = 'personal',
            tool_policy_json = '{"mcpServers":[],"allow":["Read","Write"],"deny":[]}'
          WHERE bot_id = 'bot:personal-mem'
        `;
        yield* startTurn(personalLocalThread);

        const personalDmThread = ThreadId.make("thread:bot:personal-mem:dm");
        const personalDmMessage = yield* startTurn(personalDmThread);
        yield* sql`
          INSERT INTO bot_conversation (bot_id, channel, conversation_key, thread_id, asker_json, created_at)
          VALUES ('bot:personal-mem', 'team-relay', 'dm-owner', ${personalDmThread},
            '{"channel":"team-relay","id":"person-owner","displayName":"Owner","verifiedOwnerDm":true}',
            CURRENT_TIMESTAMP)
        `;
        yield* sql`
          INSERT INTO bot_turn (message_id, bot_id, thread_id, asker_json, created_at)
          VALUES (${personalDmMessage}, 'bot:personal-mem', ${personalDmThread},
            '{"channel":"team-relay","id":"person-owner","displayName":"Owner","verifiedOwnerDm":true}',
            CURRENT_TIMESTAMP)
        `;

        const personalUnverifiedDmThread = ThreadId.make("thread:bot:personal-mem:unverified-dm");
        const personalUnverifiedDmMessage = yield* startTurn(personalUnverifiedDmThread);
        yield* sql`
          INSERT INTO bot_conversation (bot_id, channel, conversation_key, thread_id, asker_json, created_at)
          VALUES ('bot:personal-mem', 'team-relay', 'dm-stale', ${personalUnverifiedDmThread},
            '{"channel":"team-relay","id":"person-owner","displayName":"Owner"}',
            CURRENT_TIMESTAMP)
        `;
        yield* sql`
          INSERT INTO bot_turn (message_id, bot_id, thread_id, asker_json, created_at)
          VALUES (${personalUnverifiedDmMessage}, 'bot:personal-mem', ${personalUnverifiedDmThread},
            '{"channel":"team-relay","id":"person-owner","displayName":"Owner"}',
            CURRENT_TIMESTAMP)
        `;

        const teamThread = yield* seedBot("bot:team-mem");
        yield* sql`
          UPDATE bot
          SET tool_policy_json = '{"mcpServers":[],"allow":["Read","Write"],"deny":[]}'
          WHERE bot_id = 'bot:team-mem'
        `;
        const teamMessage = yield* startTurn(teamThread);
        yield* sql`
          INSERT INTO bot_turn (message_id, bot_id, thread_id, asker_json, created_at)
          VALUES (${teamMessage}, 'bot:team-mem', ${teamThread},
            '{"channel":"team-relay","id":"person-pat","displayName":"Pat"}',
            CURRENT_TIMESTAMP)
        `;

        // 1. Live verified personal Messaging DM works for remember, recall, and exact-key forget.
        const dmFact = { key: "cadence", fact: "Weekly on Tuesday" };
        yield* memory.remember(personalDmThread, dmFact);
        assert.deepStrictEqual(yield* memory.recall(personalDmThread, "Tuesday"), [dmFact]);
        assert.isFalse(yield* memory.forget(personalDmThread, "cadence-other"));
        assert.isTrue(yield* memory.forget(personalDmThread, dmFact.key));
        yield* memory.remember(personalDmThread, dmFact);

        // Unverified Messaging turn on a personal bot is denied even while the owner is signed in.
        assert.strictEqual(
          (yield* Effect.flip(memory.recall(personalUnverifiedDmThread, "Tuesday"))).reason,
          "not-allowed",
        );

        // 2. Mid-turn sign-out, account switch, and unavailable relay revoke all memory tools for the DM.
        for (const mode of ["signed-out", "mismatch", "unreachable"] as const) {
          relayMode = mode;
          assert.strictEqual(
            (yield* Effect.flip(memory.recall(personalDmThread, "Tuesday"))).reason,
            "not-allowed",
          );
          assert.strictEqual(
            (yield* Effect.flip(
              memory.remember(personalDmThread, { key: "injected", fact: "Blocked" }),
            )).reason,
            "not-allowed",
          );
          assert.strictEqual(
            (yield* Effect.flip(memory.forget(personalDmThread, dmFact.key))).reason,
            "not-allowed",
          );
        }

        // 3. Local T3 owner on the same personal bot keeps working while signed out.
        relayMode = "signed-out";
        const localFact = { key: "local-pref", fact: "Keep summaries brief" };
        yield* memory.remember(personalLocalThread, localFact);
        assert.deepStrictEqual(yield* memory.recall(personalLocalThread, "summaries"), [localFact]);
        assert.isTrue(yield* memory.forget(personalLocalThread, localFact.key));

        // 4. Team bot Messaging turns preserve per-asker memory regardless of host sign-in state.
        const patFact = { key: "standup", fact: "9am Mountain" };
        yield* memory.remember(teamThread, patFact);
        assert.deepStrictEqual(yield* memory.recall(teamThread, "Mountain"), [patFact]);
        assert.isTrue(yield* memory.forget(teamThread, patFact.key));

        // 5. Once the legitimate owner signs back in, their Messaging DM memory is intact and usable.
        relayMode = "owner";
        assert.deepStrictEqual(yield* memory.recall(personalDmThread, "Tuesday"), [dmFact]);
        assert.isTrue(yield* memory.forget(personalDmThread, dmFact.key));
        assert.deepStrictEqual(yield* memory.recall(personalDmThread, "Tuesday"), []);
      }).pipe(Effect.provide(testLayer));
    }),
);
