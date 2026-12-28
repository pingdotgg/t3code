import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { BotId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_BOT_BEHAVIOURS, type BotBehaviours } from "@t3tools/contracts/botSkills";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BotBehaviourRunner from "./BotBehaviourRunner.ts";
import type { BotWakeInput } from "./BotService.ts";
import * as BotThreads from "./BotThreads.ts";
import * as Kev from "./Kev.ts";
import * as KevBinding from "./KevBinding.ts";
import * as ProactiveGate from "./ProactiveGate.ts";

const botId = BotId.make("bot:behaviours");
const alice = { channel: "team-relay", id: "alice", displayName: "Alice" } as const;
const DAY = 24 * 60 * 60 * 1000;
const START = Date.parse("2026-12-01T09:00:00.000Z");

const seed = (behaviours: Partial<BotBehaviours>, enabled = true) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM bot`;
    yield* sql`DELETE FROM bot_behaviour`;
    yield* sql`DELETE FROM bot_contact`;
    yield* sql`DELETE FROM bot_audit`;
    yield* sql`
      INSERT INTO bot (bot_id, name, kind, owner, instructions, rules_rev, model_selection_json,
        runtime_mode, project_id, workspace_strategy_json, tool_policy_json, wake_json, enabled,
        created_at, updated_at)
      VALUES (${botId}, 'Helper', 'team', 'owner', '', 1, '{}', 'approval-required', 'p',
        '{"type":"root"}', '{"mcpServers":[],"allow":[],"deny":[]}',
        '{"mentions":true,"directMessages":true,"routines":true}', ${enabled ? 1 : 0},
        '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO bot_behaviour (bot_id, behaviours_json)
      VALUES (${botId}, ${JSON.stringify({ ...DEFAULT_BOT_BEHAVIOURS, ...behaviours })})
    `;
  });

const recorder = Effect.gen(function* () {
  const wakes = yield* Ref.make<Array<BotWakeInput>>([]);
  const wake = (input: BotWakeInput) => Ref.update(wakes, (all) => [...all, input]);
  return { wakes, wake };
});

// The gate is on by default with no Kev to ask, so it lets every bot through.
const layer = BotBehaviourRunner.layer.pipe(
  Layer.provide(
    ProactiveGate.layer.pipe(
      Layer.provide(Layer.merge(Kev.layer, KevBinding.layer)),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("no requests")),
          ),
          ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
          ServerSettings.layerTest(),
          ServerSecretStore.layer.pipe(
            Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-behaviour-" })),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
    ),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const message = (text: string) => ({
  botId,
  channel: alice.channel,
  conversationKey: "dm:alice",
  asker: alice,
  text,
});

it.layer(layer)("BotBehaviourRunner", (it) => {
  it.effect("introduces the bot on a person's first message only while intros are on", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const runner = yield* BotBehaviourRunner.BotBehaviourRunner;
      yield* seed({});
      assert.strictEqual(yield* runner.prepareWake(message("hi")), "hi");

      yield* seed({ intro: { enabled: true } });
      const first = yield* runner.prepareWake(message("hi"));
      assert.include(first, "first time");
      assert.isTrue(first.endsWith("hi"));
      assert.strictEqual(yield* runner.prepareWake(message("again")), "again");
    }),
  );

  it.effect("never counts the owner in T3 Code as a contact", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const runner = yield* BotBehaviourRunner.BotBehaviourRunner;
      yield* seed({ intro: { enabled: true } });
      const text = yield* runner.prepareWake({
        botId,
        channel: "t3",
        conversationKey: "c",
        asker: BotThreads.T3_OWNER_ASKER,
        text: "hi",
      });
      assert.strictEqual(text, "hi");
      const sql = yield* SqlClient.SqlClient;
      assert.lengthOf(yield* sql`SELECT * FROM bot_contact`, 0);
    }),
  );

  it.effect("checks in once with a person who has been quiet for the set number of days", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const runner = yield* BotBehaviourRunner.BotBehaviourRunner;
      yield* seed({ checkIn: { enabled: true, afterDays: 7 } });
      yield* runner.prepareWake(message("hi"));
      const { wakes, wake } = yield* recorder;

      yield* TestClock.setTime(START + 6 * DAY);
      yield* runner.sweep(wake);
      assert.lengthOf(yield* Ref.get(wakes), 0);

      yield* TestClock.setTime(START + 8 * DAY);
      yield* runner.sweep(wake);
      yield* runner.sweep(wake);
      const sent = yield* Ref.get(wakes);
      assert.lengthOf(sent, 1);
      assert.deepStrictEqual(
        [sent[0]?.channel, sent[0]?.conversationKey, sent[0]?.asker.id, sent[0]?.origin],
        ["team-relay", "dm:alice", "alice", "behaviour"],
      );

      // The check-in itself is not the person coming back.
      yield* TestClock.setTime(START + 16 * DAY);
      yield* runner.sweep(wake);
      assert.lengthOf(yield* Ref.get(wakes), 1);
    }),
  );

  it.effect("schedules proactive work and follow-ups for a new bot without manual setup", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const runner = yield* BotBehaviourRunner.BotBehaviourRunner;
      yield* seed(BotBehaviourRunner.NEW_BOT_BEHAVIOURS);
      assert.include(yield* runner.prepareWake(message("hi")), "first time");
      const { wakes, wake } = yield* recorder;
      yield* runner.sweep(wake);
      const [first] = yield* Ref.get(wakes);
      assert.strictEqual(first?.channel, BotThreads.BOT_PROACTIVE_CHANNEL);
      assert.include(first?.text, "t3_bot_message_owner");
      yield* TestClock.setTime(START + 8 * DAY);
      yield* runner.sweep(wake);
      assert.isTrue((yield* Ref.get(wakes)).some((input) => input.asker.id === alice.id));
    }),
  );

  it.effect("runs proactive work at its interval with the instruction filled in", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const runner = yield* BotBehaviourRunner.BotBehaviourRunner;
      yield* seed({
        proactive: {
          enabled: true,
          intervalMinutes: 60,
          instruction: "{{bot}}: look over open tickets for {{date}}.",
        },
      });
      const { wakes, wake } = yield* recorder;
      yield* runner.sweep(wake);
      yield* TestClock.setTime(START + 30 * 60 * 1000);
      yield* runner.sweep(wake);
      assert.lengthOf(yield* Ref.get(wakes), 1);
      const [first] = yield* Ref.get(wakes);
      assert.isTrue(first?.text.startsWith("Helper: look over open tickets for 2026-12-01.\n\n"));
      assert.include(first?.text, "NO_ACTION: <short reason>");
      assert.include(first?.text, "journal/YYYY-MM-DD.md");
      assert.include(first?.text, "t3_bot_message_owner");
      // Its own channel, so the run never becomes the owner's main `t3` chat.
      assert.strictEqual(first?.channel, "proactive");
      assert.strictEqual(first?.wakeId, `behaviour:proactive:${Math.floor(START / 3_600_000)}`);
      yield* TestClock.setTime(START + 61 * 60 * 1000);
      yield* runner.sweep(wake);
      assert.lengthOf(yield* Ref.get(wakes), 2);
    }),
  );

  it.effect("retries a failed proactive wake under the same slot's wake id", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START + 5 * 60 * 1000);
      const runner = yield* BotBehaviourRunner.BotBehaviourRunner;
      yield* seed({ proactive: { enabled: true, intervalMinutes: 60, instruction: "Look." } });
      const ids = yield* Ref.make<Array<string | undefined>>([]);
      const failingWake = (input: BotWakeInput) =>
        Ref.update(ids, (all) => [...all, input.wakeId]).pipe(Effect.andThen(Effect.fail("down")));
      yield* runner.sweep(failingWake);
      yield* TestClock.setTime(START + 10 * 60 * 1000);
      yield* runner.sweep(failingWake);
      const [firstId, retryId] = yield* Ref.get(ids);
      assert.isDefined(firstId);
      assert.strictEqual(retryId, firstId);
    }),
  );

  it.effect("does nothing for a bot that is off or has every switch off", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const runner = yield* BotBehaviourRunner.BotBehaviourRunner;
      const { wakes, wake } = yield* recorder;
      yield* seed({});
      yield* runner.sweep(wake);
      yield* seed(
        { proactive: { enabled: true, intervalMinutes: 60, instruction: "Look." } },
        false,
      );
      yield* runner.sweep(wake);
      assert.lengthOf(yield* Ref.get(wakes), 0);
    }),
  );
});
