import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { type BotAsker } from "@t3tools/contracts/bots";
import { BotId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as BotSecretRequests from "./BotSecretRequests.ts";
import * as BotSecretUse from "./BotSecretUse.ts";
import { botSecretRedactor, redactBotSecretChunk } from "./botSecretRedaction.ts";
import { AUTOMATED_OWNER_ASKER, T3_OWNER_ASKER } from "./BotThreads.ts";

const BOT = BotId.make("bot:upstream-sync");
const THREAD = ThreadId.make("thread-upstream-sync");
const OWNER = BotSecretRequests.OWNER_PERSON_ID;
const TOKEN = "ghp_upstream_sync_value_that_must_never_leak_42";

const layer = Layer.mergeAll(BotSecretUse.layer, BotSecretRequests.layer).pipe(
  Layer.provideMerge(
    Layer.mergeAll(ServerSecretStore.layer, ServerEnvironment.layerIdentity).pipe(
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-bot-secret-use-" })),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const seedBot = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO bot (bot_id, name, kind, owner, instructions, rules_rev, model_selection_json,
      runtime_mode, project_id, workspace_strategy_json, tool_policy_json, wake_json, enabled,
      created_at, updated_at)
    VALUES (${BOT}, 'Upstream Sync', 'personal', 'owner', '', 1,
      '{"instanceId":"claudeAgent","model":"claude-haiku-4-5"}', 'full-access', 'project-1',
      '{"type":"root"}', '{"mcpServers":[],"allow":[],"deny":[]}',
      '{"mentions":true,"directMessages":true,"routines":true}', 1,
      '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z')
  `;
  // The owner's private chat with the bot in T3 Code.
  yield* sql`
    INSERT INTO bot_conversation (bot_id, channel, conversation_key, thread_id, asker_json, created_at)
    VALUES (${BOT}, 't3', 'main', ${THREAD}, '{"channel":"t3","id":"owner","displayName":"Owner"}',
      '2026-12-09T00:00:00.000Z')
  `;
});

/** The owner answers a card the bot asked for. */
const give = (value: string) =>
  Effect.gen(function* () {
    const requests = yield* BotSecretRequests.BotSecretRequests;
    const { requestId } = yield* requests.create({
      botId: BOT,
      asker: T3_OWNER_ASKER,
      keyName: "GITHUB_SYNC_TOKEN",
      serviceTitle: "GitHub",
      approvedHost: "github.com",
    });
    yield* requests.answer({ requestId, value, viewerPersonId: OWNER });
  });

const turn = (asker: BotAsker, messageId = "message-1") =>
  Effect.flatMap(BotSecretUse.BotSecretUse, (use) =>
    use.prepareTurn({ threadId: THREAD, messageId: MessageId.make(messageId), botId: BOT, asker }),
  );

const held = Effect.flatMap(BotSecretUse.BotSecretUse, (use) => use.turnSecrets(THREAD));

describe("BotSecretUse", () => {
  it.effect("gives the owner's turns, routines included, the secret by name only", () =>
    Effect.gen(function* () {
      yield* seedBot;
      yield* give(TOKEN);
      const prepared = yield* turn(T3_OWNER_ASKER);
      assert.deepStrictEqual(
        prepared?.names.map(({ keyName, approvedHost }) => ({ keyName, approvedHost })),
        [{ keyName: "GITHUB_SYNC_TOKEN", approvedHost: "github.com" }],
      );
      assert.notInclude(JSON.stringify(prepared), TOKEN);
      assert.deepStrictEqual(
        (yield* held).map(({ keyName, value }) => ({ keyName, value })),
        [{ keyName: "GITHUB_SYNC_TOKEN", value: TOKEN }],
      );
      assert.isDefined(yield* turn(AUTOMATED_OWNER_ASKER, "routine-1"));
    }).pipe(Effect.provide(layer)),
  );

  it.effect("gives a turn for anyone else nothing, and drops what the thread held", () =>
    Effect.gen(function* () {
      yield* seedBot;
      yield* give(TOKEN);
      yield* turn(T3_OWNER_ASKER);
      for (const asker of [
        { channel: "team-relay", id: "p-mallory", displayName: "Mallory" },
        { channel: "team-relay", id: "p-bryant", displayName: "Bryant", operator: true },
        { channel: "slack", id: OWNER, displayName: "Owner?" },
        { channel: "bot", id: "bot:other", displayName: "Other bot" },
      ] satisfies ReadonlyArray<BotAsker>) {
        assert.isUndefined(yield* turn(asker, `message-${asker.channel}-${asker.id}`));
        assert.lengthOf(yield* held, 0);
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("gives nothing in a conversation shared with anyone, even on the owner's turn", () =>
    Effect.gen(function* () {
      yield* seedBot;
      yield* give(TOKEN);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO team_relay_bot_share (thread_id, person_id) VALUES (${THREAD}, 'p-guest')`;
      assert.isUndefined(yield* turn(T3_OWNER_ASKER));
      assert.lengthOf(yield* held, 0);

      // A thread outside the owner's own channels, such as a relay chat, gets nothing either.
      yield* sql`DELETE FROM team_relay_bot_share`;
      yield* sql`UPDATE bot_conversation SET channel = 'team-relay' WHERE thread_id = ${THREAD}`;
      assert.isUndefined(yield* turn(T3_OWNER_ASKER, "message-2"));
      yield* sql`UPDATE bot_conversation SET channel = 't3' WHERE thread_id = ${THREAD}`;
      assert.isDefined(yield* turn(T3_OWNER_ASKER, "message-3"));
    }).pipe(Effect.provide(layer)),
  );

  it.effect("gives a disabled bot nothing, and forgetting ends access and the stored value", () =>
    Effect.gen(function* () {
      yield* seedBot;
      yield* give(TOKEN);
      const use = yield* BotSecretUse.BotSecretUse;
      const before = yield* turn(T3_OWNER_ASKER);

      yield* use.forget(BOT);
      assert.lengthOf(yield* held, 0);
      // The next turn opens a new process, even with the same secrets.
      assert.notStrictEqual((yield* turn(T3_OWNER_ASKER, "message-2"))?.revision, before?.revision);

      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE bot SET enabled = 0 WHERE bot_id = ${BOT}`;
      assert.isUndefined(yield* turn(T3_OWNER_ASKER, "message-3"));
      assert.lengthOf(yield* held, 0);

      yield* sql`UPDATE bot SET enabled = 1 WHERE bot_id = ${BOT}`;
      yield* use.forget(BOT, { removeStored: true });
      assert.isUndefined(yield* turn(T3_OWNER_ASKER, "message-4"));
      const store = yield* ServerSecretStore.ServerSecretStore;
      const stored = yield* store.get(
        BotSecretRequests.botCredentialName(BOT, "GITHUB_SYNC_TOKEN"),
      );
      assert.strictEqual(stored._tag, "None");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("uses a re-answered value from the next turn on, and audits use once per turn", () =>
    Effect.gen(function* () {
      yield* seedBot;
      yield* give(TOKEN);
      const first = yield* turn(T3_OWNER_ASKER);
      yield* turn(T3_OWNER_ASKER);
      yield* give(`${TOKEN}-rotated`);
      const second = yield* turn(T3_OWNER_ASKER, "message-2");
      assert.strictEqual((yield* held)[0]?.value, `${TOKEN}-rotated`);
      assert.notStrictEqual(second?.revision, first?.revision);

      const sql = yield* SqlClient.SqlClient;
      const used = yield* sql<{ readonly subject: string; readonly ref: string }>`
        SELECT subject, ref FROM bot_audit WHERE outcome = 'used' ORDER BY audit_id
      `;
      assert.deepStrictEqual(used, [
        { subject: "secret:GITHUB_SYNC_TOKEN", ref: "message-1:GITHUB_SYNC_TOKEN:used" },
        { subject: "secret:GITHUB_SYNC_TOKEN", ref: "message-2:GITHUB_SYNC_TOKEN:used" },
      ]);
      const everything = yield* sql`SELECT * FROM bot_audit`;
      assert.notInclude(JSON.stringify(everything), TOKEN);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("lists names, hosts and save times, never values", () =>
    Effect.gen(function* () {
      yield* seedBot;
      yield* give(TOKEN);
      const saved = yield* (yield* BotSecretUse.BotSecretUse).saved(BOT);
      assert.deepStrictEqual(
        saved.map(({ keyName, approvedHost }) => ({ keyName, approvedHost })),
        [{ keyName: "GITHUB_SYNC_TOKEN", approvedHost: "github.com" }],
      );
      assert.notInclude(JSON.stringify(saved), TOKEN);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("redacts every loaded value from events and split output chunks", () =>
    Effect.gen(function* () {
      // Redaction is process-wide, so this test's value is one no other test loads.
      const value = "glpat-events_value_no_other_test_loads_9876";
      yield* seedBot;
      yield* give(value);
      const event = { type: "turn_item.updated", turnItem: { output: `pushed with ${value}` } };
      // Nothing is known before a turn loads it.
      assert.strictEqual(botSecretRedactor().redact(event), event);
      yield* turn(T3_OWNER_ASKER);
      assert.deepStrictEqual(botSecretRedactor().redact(event), {
        type: "turn_item.updated",
        turnItem: { output: "pushed with [secret:GITHUB_SYNC_TOKEN]" },
      });
      const first = redactBotSecretChunk("item", `token=${value.slice(0, 12)}`);
      const second = redactBotSecretChunk("item", `${value.slice(12)} done\n`);
      assert.strictEqual(`${first}${second}`, "token=[secret:GITHUB_SYNC_TOKEN] done\n");
      assert.notInclude(first, value.slice(0, 12));
    }).pipe(Effect.provide(layer)),
  );
});
