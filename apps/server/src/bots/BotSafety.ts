import {
  BotAuditEntry,
  BotError,
  type BotAuditListInput,
  type BotAuditListResult,
  type BotKillSwitchInput,
  type BotKillSwitchResult,
  type BotKillSwitchStep,
} from "@t3tools/contracts/bots";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as SlackBots from "../slack/SlackBots.ts";
import { recordBotSwitch } from "./BotRoutines.ts";
import * as BotService from "./BotService.ts";

const DEFAULT_AUDIT_PAGE = 100;

/**
 * The owner's levers on a running bot: its audit log, and the kill switch that stops it everywhere
 * at once. Each switch step runs on its own, so a failed one never keeps the others from running,
 * and the switch is always recorded.
 */
export class BotSafety extends Context.Service<
  BotSafety,
  {
    readonly auditList: (input: BotAuditListInput) => Effect.Effect<BotAuditListResult, BotError>;
    /**
     * Turns the bot off (stopping its running turns), pauses its routines and revokes its Slack
     * token. A drill does the same but only checks the Slack token, since revoking it needs a fresh
     * install; either way the bot stays off until its owner turns it back on.
     */
    readonly killSwitch: (
      input: BotKillSwitchInput,
    ) => Effect.Effect<BotKillSwitchResult, BotError>;
  }
>()("t3/bots/BotSafety") {}

interface AuditRow {
  readonly audit_id: number;
  readonly at: string;
  readonly bot_id: string;
  readonly asker: string | null;
  readonly channel: string | null;
  readonly kind: string;
  readonly subject: string;
  readonly outcome: string;
  readonly ref: string | null;
}

const decodeEntry = Schema.decodeUnknownEffect(BotAuditEntry);

const done = (detail?: string): BotKillSwitchStep =>
  detail === undefined ? { outcome: "done" } : { outcome: "done", detail };
const notApplicable = (detail: string): BotKillSwitchStep => ({
  outcome: "not-applicable",
  detail,
});
const failedStep = (detail: string): BotKillSwitchStep => ({ outcome: "failed", detail });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const bots = yield* BotService.BotService;
  const slack = yield* SlackBots.SlackBots;
  const random = yield* SecureRandom.SecureRandom;

  const auditList: BotSafety["Service"]["auditList"] = Effect.fn("BotSafety.auditList")(
    function* (input) {
      const limit = input.limit ?? DEFAULT_AUDIT_PAGE;
      const rows = yield* sql<AuditRow>`
        SELECT * FROM bot_audit
        WHERE bot_id = ${input.botId}
          AND (${input.before ?? null} IS NULL OR audit_id < ${input.before ?? null})
        ORDER BY audit_id DESC
        LIMIT ${limit + 1}
      `.pipe(NodeSqliteClient.readOnly);
      const entries = yield* Effect.forEach(rows.slice(0, limit), (row) =>
        decodeEntry({
          id: row.audit_id,
          at: row.at,
          botId: row.bot_id,
          asker: row.asker,
          channel: row.channel,
          kind: row.kind,
          subject: row.subject,
          outcome: row.outcome,
          ref: row.ref,
        }),
      );
      return { entries, hasMore: rows.length > limit };
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new BotError({
              reason: "failed",
              message: "Could not read the bot's audit log.",
              botId: input.botId,
              cause,
            }),
        ),
      ),
  );

  const killSwitch: BotSafety["Service"]["killSwitch"] = Effect.fn("BotSafety.killSwitch")(
    function* (input) {
      const drill = input.drill === true;
      const botDisabled = yield* bots.setEnabled({ id: input.botId, enabled: false }).pipe(
        Effect.as(done()),
        Effect.catchTags({
          BotError: (error) =>
            error.reason === "not-found"
              ? Effect.fail(error)
              : Effect.succeed(failedStep(error.message)),
        }),
      );
      const routinesPaused = yield* recordBotSwitch(input.botId, false, {
        by: "person",
        reason: drill ? "kill_switch_drill" : "kill_switch",
        detail: input.reason,
      }).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.as(done()),
        Effect.orElseSucceed(() => failedStep("Could not record the pause.")),
      );
      const slackRevoked = yield* slack.revoke(input.botId, { drill }).pipe(
        Effect.map((outcome) =>
          outcome === "revoked"
            ? done("Reconnecting needs a fresh Slack install.")
            : outcome === "checked"
              ? notApplicable(
                  "Drill: the Slack token works and was left in place. A live switch revokes it.",
                )
              : notApplicable("The bot has no Slack app."),
        ),
        Effect.catchTags({ SlackConfigError: (error) => Effect.succeed(failedStep(error.detail)) }),
      );
      const trusphereDisabled = notApplicable("This bot isn't hosted on TruSphere.");
      const at = DateTime.formatIso(yield* DateTime.now);
      const ref = `kill_switch:${yield* random.uuidV4()}`;
      const steps = { botDisabled, routinesPaused, slackRevoked, trusphereDisabled };
      const outcome = Object.entries(steps)
        .map(([step, result]) => `${step}:${result.outcome}`)
        .join(" ");
      const rows = yield* sql<{ readonly audit_id: number }>`
        INSERT INTO bot_audit (at, bot_id, asker, channel, kind, subject, outcome, ref)
        VALUES (${at}, ${input.botId}, NULL, NULL, 'kill_switch', ${drill ? "drill" : "live"},
          ${outcome}, ${ref})
        RETURNING audit_id
      `.pipe(
        Effect.mapError(
          (cause) =>
            new BotError({
              reason: "failed",
              message: "The bot was stopped, but the switch could not be recorded.",
              botId: input.botId,
              cause,
            }),
        ),
      );
      return { botId: input.botId, auditId: rows[0]!.audit_id, at, drill, ...steps };
    },
  );

  return BotSafety.of({ auditList, killSwitch });
});

export const layer = Layer.effect(BotSafety, make);
