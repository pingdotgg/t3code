import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { type BotAsker } from "@t3tools/contracts/bots";
import { BotId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as BotSecretRequests from "./BotSecretRequests.ts";
import { T3_OWNER_ASKER } from "./BotThreads.ts";

const BOT = BotId.make("bot:grafana-helper");
const OWNER = BotSecretRequests.OWNER_PERSON_ID;
const VALUE = "glsa_live_value_that_must_never_leak_0123456789";

const harness = () => {
  const layer = BotSecretRequests.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(ServerSecretStore.layer, ServerEnvironment.layerIdentity).pipe(
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3code-bot-secret-request-test-" }),
        ),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );
  return { layer };
};

/** The credential the store holds for the bot's key, as text, if any. */
const storedCredential = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const stored = yield* store.get(BotSecretRequests.botCredentialName(BOT, "GRAFANA_API_KEY"));
  return stored._tag === "Some" ? new TextDecoder().decode(stored.value) : undefined;
});

const seedBot = (enabled = true) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO bot (bot_id, name, kind, owner, instructions, rules_rev, model_selection_json,
        runtime_mode, project_id, workspace_strategy_json, tool_policy_json, wake_json, enabled,
        created_at, updated_at)
      VALUES (${BOT}, 'Grafana helper', 'team', 'owner', '', 1,
        '{"instanceId":"claudeAgent","model":"claude-haiku-4-5"}', 'full-access', 'project-1',
        '{"type":"root"}', '{"mcpServers":[],"allow":[],"deny":[]}',
        '{"mentions":true,"directMessages":true,"routines":false}', ${enabled ? 1 : 0},
        '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z')
    `;
  });

const ask = (
  asker: BotAsker = T3_OWNER_ASKER,
  overrides: { approvedHost?: string; threadId?: ThreadId } = {},
) =>
  Effect.flatMap(BotSecretRequests.BotSecretRequests, (requests) =>
    requests.create({
      botId: BOT,
      asker,
      ...(overrides.threadId === undefined ? {} : { threadId: overrides.threadId }),
      keyName: "GRAFANA_API_KEY",
      serviceTitle: "Grafana",
      approvedHost: overrides.approvedHost ?? "grafana.example.com",
    }),
  );

const auditOf = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly subject: string; readonly outcome: string; readonly ref: string }>`
    SELECT subject, outcome, ref FROM bot_audit ORDER BY audit_id
  `;
});

const failureReason = <A, E extends { readonly reason: string }, R>(
  effect: Effect.Effect<A, E, R>,
) => Effect.flip(effect).pipe(Effect.map((error) => error.reason));

describe("BotSecretRequests", () => {
  it.effect("binds a request to the owner, the bot, this environment and one host", () => {
    const h = harness();
    return Effect.gen(function* () {
      yield* seedBot();
      const threadId = ThreadId.make("thread-bot-chat");
      const request = yield* ask(T3_OWNER_ASKER, {
        approvedHost: "Grafana.Example.com",
        threadId,
      });
      // The app shows the card in the chat that asked.
      assert.strictEqual(request.threadId, threadId);
      assert.isUndefined((yield* ask()).threadId);
      assert.match(request.requestId, /^bsr_[0-9a-f]{32}$/);
      assert.strictEqual(request.actorPersonId, OWNER);
      const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
        .getEnvironmentId;
      assert.strictEqual(request.environmentId, environmentId);
      assert.deepStrictEqual(request.botRef, { _tag: "local", environmentId, botId: BOT });
      assert.strictEqual(request.approvedHost, "grafana.example.com");
      assert.strictEqual(request.singleUse, true);
      assert.strictEqual(request.state, "pending");
      assert.deepStrictEqual(
        request.accessRecipients.map((recipient) => recipient.label),
        ["Grafana helper"],
      );
      assert.strictEqual(request.expiresAt, "1970-01-01T00:30:00.000Z");
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("never asks anyone but the owner, who alone sees this host's secret card", () => {
    const h = harness();
    return Effect.gen(function* () {
      yield* seedBot();
      const stranger: BotAsker = {
        channel: "team-relay",
        id: "p-mallory",
        displayName: "Mallory",
      };
      const otherBot: BotAsker = { channel: "bot", id: "bot:other", displayName: "Other" };
      // A channel asker may even claim the owner's id: only T3 Code's own UI speaks as the owner.
      const spoofed: BotAsker = { channel: "slack", id: OWNER, displayName: "Owner?" };
      for (const asker of [stranger, otherBot, spoofed]) {
        assert.strictEqual(yield* failureReason(ask(asker)), "not-allowed");
      }
      const sql = yield* SqlClient.SqlClient;
      assert.lengthOf(yield* sql`SELECT * FROM bot_secret_request`, 0);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("refuses key names and hosts that could send the value somewhere else", () => {
    const h = harness();
    return Effect.gen(function* () {
      yield* seedBot();
      for (const approvedHost of [
        "https://grafana.example.com",
        "grafana.example.com/api",
        "grafana.example.com:8443",
        "user@grafana.example.com",
        "localhost",
        "10.0.0.1",
      ]) {
        assert.strictEqual(yield* failureReason(ask(T3_OWNER_ASKER, { approvedHost })), "invalid");
      }
      const requests = yield* BotSecretRequests.BotSecretRequests;
      const badKey = requests.create({
        botId: BOT,
        asker: T3_OWNER_ASKER,
        keyName: "../../owner-token",
        serviceTitle: "Grafana",
        approvedHost: "grafana.example.com",
      });
      assert.strictEqual(yield* failureReason(badKey), "invalid");
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("saves the answer once, only for the bound person, and never hands it back", () => {
    const h = harness();
    return Effect.gen(function* () {
      yield* seedBot();
      const requests = yield* BotSecretRequests.BotSecretRequests;
      const { requestId } = yield* ask();
      // Someone else, and a lookalike card with a made-up id, get nothing in.
      assert.strictEqual(
        yield* failureReason(
          requests.answer({ requestId, value: "attacker", viewerPersonId: "p-mallory" }),
        ),
        "not_yours",
      );
      assert.strictEqual(
        yield* failureReason(
          requests.answer({ requestId: "bsr_lookalike", value: VALUE, viewerPersonId: OWNER }),
        ),
        "not_found",
      );
      assert.isUndefined(yield* storedCredential);

      const answered = yield* requests.answer({ requestId, value: VALUE, viewerPersonId: OWNER });
      assert.strictEqual(answered.request.state, "fulfilled");
      const stored = yield* storedCredential;
      assert.deepInclude(JSON.parse(stored!), {
        keyName: "GRAFANA_API_KEY",
        approvedHost: "grafana.example.com",
        value: VALUE,
      });
      // A second answer can't replace the value the owner gave.
      assert.strictEqual(
        yield* failureReason(requests.answer({ requestId, value: "swap", viewerPersonId: OWNER })),
        "already_fulfilled",
      );
      assert.strictEqual(yield* storedCredential, stored);
      assert.lengthOf((yield* requests.list({ viewerPersonId: OWNER })).requests, 0);

      const audit = yield* auditOf;
      assert.deepStrictEqual(
        audit.map((row) => row.outcome),
        ["requested", "refused-not_yours", "fulfilled"],
      );
      assert.notInclude(JSON.stringify([audit, answered]), VALUE);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("an expired, cancelled or switched-off request takes no answer", () => {
    const h = harness();
    return Effect.gen(function* () {
      yield* seedBot();
      const requests = yield* BotSecretRequests.BotSecretRequests;
      const answer = (requestId: string) =>
        failureReason(requests.answer({ requestId, value: VALUE, viewerPersonId: OWNER }));

      const cancelled = yield* ask();
      yield* requests.cancel({ requestId: cancelled.requestId, viewerPersonId: OWNER });
      assert.strictEqual(yield* answer(cancelled.requestId), "cancelled");

      const late = yield* ask();
      assert.lengthOf((yield* requests.list({ viewerPersonId: OWNER })).requests, 1);
      yield* TestClock.adjust("30 minutes");
      assert.lengthOf((yield* requests.list({ viewerPersonId: OWNER })).requests, 0);
      assert.strictEqual(yield* answer(late.requestId), "expired");

      const killed = yield* ask();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE bot SET enabled = 0 WHERE bot_id = ${BOT}`;
      assert.strictEqual(yield* answer(killed.requestId), "revoked");
      assert.strictEqual(yield* failureReason(ask()), "bot-disabled");
      assert.isUndefined(yield* storedCredential);
    }).pipe(Effect.provide(h.layer));
  });
});
