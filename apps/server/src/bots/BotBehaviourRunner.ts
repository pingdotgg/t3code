import { BOT_T3_CHANNEL, BotAsker } from "@t3tools/contracts/bots";
import { BotBehaviours, DEFAULT_BOT_BEHAVIOURS } from "@t3tools/contracts/botSkills";
import { type BotId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { BotWakeInput } from "./BotService.ts";
import * as BotThreads from "./BotThreads.ts";
import * as ProactiveGate from "./ProactiveGate.ts";

/**
 * A bot's three built-in behaviours, run here once for every bot rather than copied into each
 * bot's routines: an intro on a person's first message, a check-in after a person goes quiet, and
 * proactive work at an interval. Each one wakes the bot like a message would.
 */
export class BotBehaviourRunner extends Context.Service<
  BotBehaviourRunner,
  {
    /** Records the person behind a wake and returns the text the bot's turn gets. */
    readonly prepareWake: (input: BotWakeInput) => Effect.Effect<string>;
    /** Wakes every bot whose check-in or proactive work is due. */
    readonly sweep: <E, R>(
      wake: (input: BotWakeInput) => Effect.Effect<unknown, E, R>,
    ) => Effect.Effect<void, never, R>;
  }
>()("t3/bots/BotBehaviourRunner") {}

const INTRO_NOTE =
  "[This is the first time this person has written to you. Before answering, introduce yourself in a sentence or two: who you are and what you can help with.]";

const checkInText = (days: number) =>
  `[Built-in check-in: this person hasn't written to you for ${days} days. Send them a short, friendly check-in: ask whether anything you were helping with needs a follow-up. Don't repeat earlier answers.]`;

/** The prompt a proactive run gets when its owner has not written one. */
export const DEFAULT_PROACTIVE_INSTRUCTION =
  "Review your brain files (AGENTS.md, MEMORY.md, notes/, journal/) and any recent context. Check if anything is ready or needs your owner's attention. If something is worth surfacing, use t3_bot_message_owner to brief your owner in your main chat; otherwise reply NO_ACTION.";

// Only seed new bots. Missing settings on older bots must still decode to off.
export const NEW_BOT_BEHAVIOURS = {
  proactive: {
    ...DEFAULT_BOT_BEHAVIOURS.proactive,
    enabled: true,
    instruction: DEFAULT_PROACTIVE_INSTRUCTION,
  },
  intro: { enabled: true },
  checkIn: { ...DEFAULT_BOT_BEHAVIOURS.checkIn, enabled: true },
} satisfies BotBehaviours;

/** The text a proactive run's turn gets, its `{{bot}}` and `{{date}}` filled in. */
export const proactiveWakeText = (instruction: string, bot: string, now: DateTime.Utc) =>
  [
    instruction
      .replaceAll("{{bot}}", bot)
      .replaceAll("{{date}}", DateTime.formatIso(now).slice(0, 10)),
    `[Built-in proactive check (${DateTime.formatIso(now).slice(0, 10)}): inspect what needs attention. If you have a brain folder, log what you observed to \`journal/YYYY-MM-DD.md\` and update \`MEMORY.md\` if your current priorities changed. This run is not your main chat with your owner, so your reply here is not shown to them. When something is ready or worth interrupting your owner about, call \`t3_bot_message_owner\` with a clear, concise summary or the action to take in your main chat with them. When nothing warrants interrupting your owner, reply only \`NO_ACTION: <short reason>\` and stay silent.]`,
  ].join("\n\n");

/** The behaviour's own conversation, so proactive work keeps one thread per bot. */
export const PROACTIVE_CONVERSATION_KEY = "behaviour:proactive";

const decodeBehaviours = Schema.decodeUnknownEffect(Schema.fromJsonString(BotBehaviours));
const decodeAsker = Schema.decodeUnknownEffect(Schema.fromJsonString(BotAsker));
const encodeAsker = Schema.encodeUnknownEffect(Schema.fromJsonString(BotAsker));

const isOwnerInT3 = (input: Pick<BotWakeInput, "channel">) => input.channel === BOT_T3_CHANNEL;
const askerRef = (asker: BotAsker) => `${asker.channel}:${asker.id}`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const gate = yield* ProactiveGate.ProactiveGate;

  const behavioursOf = (botId: BotId) =>
    sql<{ readonly behaviours_json: string }>`
      SELECT behaviours_json FROM bot_behaviour WHERE bot_id = ${botId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.flatMap((rows) => decodeBehaviours(rows[0]?.behaviours_json ?? "{}")),
    );

  const prepareWake: BotBehaviourRunner["Service"]["prepareWake"] = Effect.fn(
    "BotBehaviourRunner.prepareWake",
  )(
    function* (input) {
      // The owner's own T3 Code chats and the behaviours' own wakes are not a person writing in.
      if (input.origin === "behaviour" || isOwnerInT3(input)) return input.text;
      const now = DateTime.formatIso(yield* DateTime.now);
      const askerJson = yield* encodeAsker(input.asker);
      const inserted = yield* sql<{ readonly asker_ref: string }>`
        INSERT INTO bot_contact (bot_id, asker_ref, asker_json, channel, conversation_key,
          first_seen_at, last_seen_at, last_check_in_at)
        VALUES (${input.botId}, ${askerRef(input.asker)}, ${askerJson}, ${input.channel},
          ${input.conversationKey}, ${now}, ${now}, NULL)
        ON CONFLICT (bot_id, asker_ref) DO NOTHING
        RETURNING asker_ref
      `;
      if (inserted.length === 0) {
        yield* sql`
          UPDATE bot_contact SET last_seen_at = ${now}, asker_json = ${askerJson},
            channel = ${input.channel}, conversation_key = ${input.conversationKey}
          WHERE bot_id = ${input.botId} AND asker_ref = ${askerRef(input.asker)}
        `;
        return input.text;
      }
      const behaviours = yield* behavioursOf(input.botId);
      return behaviours.intro.enabled ? `${INTRO_NOTE}\n\n${input.text}` : input.text;
    },
    // A missed contact record costs an intro or a check-in, never the person's message.
    (effect, input) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("recording a bot contact failed", { cause }).pipe(
            Effect.as(input.text),
          ),
        ),
      ),
  );

  const runOne = <E, R>(label: string, botId: BotId, effect: Effect.Effect<unknown, E, R>) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("a bot's built-in behaviour failed", { botId, behaviour: label, cause }),
      ),
    );

  const sweep: BotBehaviourRunner["Service"]["sweep"] = Effect.fn("BotBehaviourRunner.sweep")(
    function* <E, R>(wake: (input: BotWakeInput) => Effect.Effect<unknown, E, R>) {
      const nowUtc = yield* DateTime.now;
      const now = DateTime.formatIso(nowUtc);
      const bots = yield* sql<{
        readonly bot_id: BotId;
        readonly name: string;
        readonly behaviours_json: string;
        readonly last_proactive_at: string | null;
      }>`
        SELECT b.bot_id, b.name, h.behaviours_json, h.last_proactive_at
        FROM bot b JOIN bot_behaviour h ON h.bot_id = b.bot_id
        WHERE b.enabled = 1
      `.pipe(NodeSqliteClient.readOnly);
      for (const bot of bots) {
        const behaviours = yield* decodeBehaviours(bot.behaviours_json);
        const { proactive, checkIn } = behaviours;
        if (
          proactive.enabled &&
          proactive.instruction.trim() !== "" &&
          (bot.last_proactive_at === null ||
            Date.parse(now) - Date.parse(bot.last_proactive_at) >=
              proactive.intervalMinutes * 60_000)
        ) {
          const wakeId = `behaviour:proactive:${Math.floor(
            DateTime.toEpochMillis(nowUtc) / (proactive.intervalMinutes * 60_000),
          )}`;
          const markChecked = sql`UPDATE bot_behaviour SET last_proactive_at = ${now}
            WHERE bot_id = ${bot.bot_id}`;
          yield* runOne(
            "proactive",
            bot.bot_id,
            gate
              .decide({
                botId: bot.bot_id,
                source: "proactive",
                ref: wakeId,
                state: gate.proactiveState({
                  botId: bot.bot_id,
                  botName: bot.name,
                  instruction: proactive.instruction,
                  since: bot.last_proactive_at,
                  now: nowUtc,
                }),
              })
              .pipe(
                Effect.flatMap((decision) => {
                  // A skip still counts as this interval's check, so Kev is asked once per slot.
                  if (!decision.wake) return markChecked;
                  const text = proactiveWakeText(proactive.instruction, bot.name, nowUtc);
                  return wake({
                    botId: bot.bot_id,
                    channel: BotThreads.BOT_PROACTIVE_CHANNEL,
                    conversationKey: PROACTIVE_CONVERSATION_KEY,
                    asker: BotThreads.AUTOMATED_OWNER_ASKER,
                    text: decision.note === undefined ? text : `${decision.note}\n\n${text}`,
                    // One run per interval slot, so a sweep repeated after a crash sends it once.
                    wakeId,
                    origin: "behaviour",
                  }).pipe(Effect.andThen(markChecked));
                }),
              ),
          );
        }
        if (!checkIn.enabled) continue;
        const quietSince = DateTime.formatIso(
          DateTime.subtract(nowUtc, { days: checkIn.afterDays }),
        );
        const quiet = yield* sql<{
          readonly asker_ref: string;
          readonly asker_json: string;
          readonly channel: string;
          readonly conversation_key: string;
          readonly last_seen_at: string;
        }>`
          SELECT asker_ref, asker_json, channel, conversation_key, last_seen_at FROM bot_contact
          WHERE bot_id = ${bot.bot_id} AND last_seen_at <= ${quietSince}
            AND (last_check_in_at IS NULL OR last_check_in_at < last_seen_at)
        `.pipe(NodeSqliteClient.readOnly);
        for (const contact of quiet) {
          yield* runOne(
            "checkIn",
            bot.bot_id,
            decodeAsker(contact.asker_json).pipe(
              Effect.flatMap((asker) =>
                wake({
                  botId: bot.bot_id,
                  channel: asker.channel,
                  conversationKey: contact.conversation_key,
                  asker,
                  text: checkInText(checkIn.afterDays),
                  // One check-in per quiet spell, however often the sweep repeats.
                  wakeId: `behaviour:check-in:${contact.asker_ref}:${contact.last_seen_at}`,
                  origin: "behaviour",
                }),
              ),
              Effect.andThen(
                sql`UPDATE bot_contact SET last_check_in_at = ${now}
                    WHERE bot_id = ${bot.bot_id} AND asker_ref = ${contact.asker_ref}`,
              ),
            ),
          );
        }
      }
    },
    Effect.catchCause((cause) => Effect.logWarning("sweeping bot behaviours failed", { cause })),
  );

  return BotBehaviourRunner.of({ prepareWake, sweep });
});

export const layer = Layer.effect(BotBehaviourRunner, make);
