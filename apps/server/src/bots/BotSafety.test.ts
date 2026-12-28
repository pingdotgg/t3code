import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { BotError } from "@t3tools/contracts/bots";
import { BotId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SlackBots from "../slack/SlackBots.ts";
import * as BotSafety from "./BotSafety.ts";
import * as BotService from "./BotService.ts";

const BOT = BotId.make("bot-1");

const harness = (slack: "connected" | "down" | "none") => {
  const disabled: Array<string> = [];
  const revokes: Array<boolean> = [];
  const layer = BotSafety.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeCrypto.layer,
        // Only the calls the switch makes; their own behaviour has its own suites.
        Layer.succeed(BotService.BotService, {
          setEnabled: (input: { readonly id: BotId }) =>
            input.id === BOT
              ? Effect.sync(() => void disabled.push(input.id)).pipe(Effect.as({} as never))
              : Effect.fail(new BotError({ reason: "not-found", message: "Bot not found." })),
        } as unknown as BotService.BotService["Service"]),
        Layer.succeed(SlackBots.SlackBots, {
          revoke: (botId: BotId, options: { readonly drill: boolean }) =>
            Effect.suspend(() => {
              revokes.push(options.drill);
              if (slack === "down")
                return Effect.fail(
                  new SlackBots.SlackConfigError({ botId, detail: "Slack down." }),
                );
              if (slack === "none") return Effect.succeed("not-connected" as const);
              return Effect.succeed(options.drill ? ("checked" as const) : ("revoked" as const));
            }),
        } as unknown as SlackBots.SlackBots["Service"]),
      ),
    ),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );
  return { disabled, revokes, layer };
};

const auditOf = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly kind: string; readonly subject: string; readonly outcome: string }>`
    SELECT kind, subject, outcome FROM bot_audit WHERE bot_id = ${BOT} ORDER BY audit_id
  `;
});

const pausesOf = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly reason: string; readonly detail: string | null }>`
    SELECT reason, detail FROM routine_pause
    WHERE subject_kind = 'bot' AND subject_id = ${BOT} AND cleared_at IS NULL
  `;
});

describe("BotSafety.killSwitch", () => {
  it.effect("turns the bot off, pauses its routines, revokes Slack and records it", () => {
    const h = harness("connected");
    return Effect.gen(function* () {
      const safety = yield* BotSafety.BotSafety;
      const result = yield* safety.killSwitch({ botId: BOT, reason: "Posting nonsense" });
      assert.deepStrictEqual(h.disabled, [BOT]);
      assert.deepStrictEqual(h.revokes, [false]);
      assert.strictEqual(result.drill, false);
      assert.strictEqual(result.botDisabled.outcome, "done");
      assert.strictEqual(result.routinesPaused.outcome, "done");
      assert.strictEqual(result.slackRevoked.outcome, "done");
      assert.strictEqual(result.trusphereDisabled.outcome, "not-applicable");
      assert.deepStrictEqual(yield* pausesOf, [
        { reason: "kill_switch", detail: "Posting nonsense" },
      ]);
      const page = yield* safety.auditList({ botId: BOT });
      assert.strictEqual(page.entries[0]?.id, result.auditId);
      assert.strictEqual(page.entries[0]?.kind, "kill_switch");
      assert.strictEqual(page.entries[0]?.subject, "live");
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("still turns the bot off and records the switch when Slack fails", () => {
    const h = harness("down");
    return Effect.gen(function* () {
      const safety = yield* BotSafety.BotSafety;
      const result = yield* safety.killSwitch({ botId: BOT, reason: "Leak" });
      assert.deepStrictEqual(h.disabled, [BOT]);
      assert.deepStrictEqual(result.slackRevoked, { outcome: "failed", detail: "Slack down." });
      assert.deepStrictEqual(yield* auditOf, [
        {
          kind: "kill_switch",
          subject: "live",
          outcome:
            "botDisabled:done routinesPaused:done slackRevoked:failed trusphereDisabled:not-applicable",
        },
      ]);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect(
    "a drill stops the bot for real but leaves its Slack token, and each switch is its own row",
    () => {
      const h = harness("connected");
      return Effect.gen(function* () {
        const safety = yield* BotSafety.BotSafety;
        const drill = yield* safety.killSwitch({
          botId: BOT,
          reason: "Monthly drill",
          drill: true,
        });
        const again = yield* safety.killSwitch({
          botId: BOT,
          reason: "Monthly drill",
          drill: true,
        });
        assert.deepStrictEqual(h.revokes, [true, true]);
        assert.strictEqual(drill.slackRevoked.outcome, "not-applicable");
        assert.strictEqual(drill.botDisabled.outcome, "done");
        assert.notStrictEqual(drill.auditId, again.auditId);
        assert.deepStrictEqual(
          (yield* auditOf).map((row) => row.subject),
          ["drill", "drill"],
        );
      }).pipe(Effect.provide(h.layer));
    },
  );

  it.effect("refuses an unknown bot without recording anything", () => {
    const h = harness("none");
    return Effect.gen(function* () {
      const safety = yield* BotSafety.BotSafety;
      const error = yield* safety
        .killSwitch({ botId: BotId.make("nope"), reason: "x" })
        .pipe(Effect.flip);
      assert.strictEqual(error.reason, "not-found");
      assert.deepStrictEqual(h.revokes, []);
    }).pipe(Effect.provide(h.layer));
  });
});

describe("BotSafety.auditList", () => {
  it.effect("pages one bot's rows newest first", () => {
    const h = harness("none");
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const [bot, subject] of [
        [BOT, "a"],
        ["bot-2", "other"],
        [BOT, "b"],
        [BOT, "c"],
      ] as const) {
        yield* sql`
          INSERT INTO bot_audit (at, bot_id, kind, subject, outcome)
          VALUES ('2026-12-11T00:00:00.000Z', ${bot}, 'admin', ${subject}, 'ok')
        `;
      }
      const safety = yield* BotSafety.BotSafety;
      const first = yield* safety.auditList({ botId: BOT, limit: 2 });
      assert.deepStrictEqual(
        first.entries.map((entry) => entry.subject),
        ["c", "b"],
      );
      assert.isTrue(first.hasMore);
      const rest = yield* safety.auditList({ botId: BOT, limit: 2, before: first.entries[1]!.id });
      assert.deepStrictEqual(
        rest.entries.map((entry) => entry.subject),
        ["a"],
      );
      assert.isFalse(rest.hasMore);
    }).pipe(Effect.provide(h.layer));
  });
});
