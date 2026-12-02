import { pairSession } from "../auth/ProofKeySessions.testkit.ts";
import { kinSecretsTest } from "../lead/layer.testkit.ts";
import { assert, it } from "@effect/vitest";
import {
  AuthSessionId,
  AuthStandardClientScopes,
  KIN_WAITED_DONE_FIELD,
  KinAgentId,
  KinChatError,
  KinChatId,
  type KinEventId,
  KinMessageId,
  KinPersonId,
  KinWakeupId,
  type KinMessage,
  KinWidgetId,
  ProviderInstanceId,
  ThreadId,
  type KinWorkPrincipal,
} from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { KinChatHub } from "../chat/KinChatHub.ts";
import * as ChatWake from "../lead/ChatWake.ts";
import { KinBudget } from "../lead/KinBudget.ts";
import { KinEventQueue } from "../lead/KinEventQueue.ts";
import * as LeadDelivery from "../lead/LeadDelivery.ts";
import { Scheduler } from "../../scheduling/Scheduler.ts";
import { KinChatService } from "../chat/KinChatService.ts";
import { KinIdentity, type PersonIdentity } from "../chat/KinIdentity.ts";
import { environment } from "../chat/TaskCard.testkit.ts";
import { authorityLayer } from "../chat/WakeupAuthority.testkit.ts";
import * as Kin from "../layer.ts";
import * as Reach from "../lead/Reach.ts";
import { openAskLines } from "../questions/KinAsks.ts";
import type { Services } from "../KinServer.ts";
import * as KinShell from "../shell/KinShell.ts";
import { KinRecords } from "../work/KinRecords.ts";
import { cardTapText } from "./draftWake.ts";
import { plainFactCardTap } from "./plainFactCardTap.ts";
import { factCards } from "./factCards.ts";
import * as KinPulse from "./KinPulse.ts";
import { untold } from "./told.ts";

// Invented: Rhea's Ambermill. Zoya's W-1 waits on Arjun, W-2 on Rhea; Meera is a co-owner.
const stamp = "1970-01-01T00:00:00.000Z";
const chief = KinAgentId.make("chief");
const models = JSON.stringify({ instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.1" });
const ownerSession = {
  sessionId: AuthSessionId.make("owner"),
  subject: "browser",
  method: "browser-session-cookie" as const,
  scopes: AuthStandardClientScopes,
};
const isChatError = Schema.is(KinChatError);
const zoyaId = KinPersonId.make("zoya");
const arjunId = KinPersonId.make("arjun");
const meeraId = KinPersonId.make("meera");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** Thu 19 Nov 2026, 10:00 UTC: W-1 starts waiting on Arjun. */
const THURSDAY = Date.UTC(2026, 10, 19, 10);
/** Wed 25 Nov 2026, 10:00 UTC: six days on, inside everyone's hours. */
const NOW = THURSDAY + 6 * DAY;

/** Every change on `key` as made at `at`, so it has waited since then (`waitingSince`). */
const startedWaiting = (sql: SqlClient.SqlClient, orgId: string, key: string, at: number) =>
  sql`UPDATE kin_record_changes SET at = ${at} WHERE org_id = ${orgId}
    AND record_id = (SELECT record_id FROM kin_records WHERE org_id = ${orgId} AND key = ${key})`;

const seed = Effect.fn("FactCardsTest.seed")(function* (services: Context.Context<Services>) {
  const identity = Context.get(services, KinIdentity);
  const chats = Context.get(services, KinChatService);
  const records = Context.get(services, KinRecords);
  const sql = yield* SqlClient.SqlClient;
  yield* pairSession(ownerSession.sessionId);
  const owner = (yield* identity.resolve(ownerSession))[0]!;
  const { orgId } = owner;
  yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at)
    VALUES (${chief}, ${orgId}, 'Chief of staff', 'lead', ${owner.personId}, ${stamp})`;
  const ownerChat = yield* chats.createDirect(owner, { orgId, agentId: chief });
  const threadId = ThreadId.make("chief-thread");
  yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level, level_since, thread_id, models_json, worker_projects_json, owner_chat_id, domain, charter)
    VALUES (${chief}, ${orgId}, 'Chief of staff', 'L0', 0, ${threadId}, ${models}, '[]',
      ${ownerChat.chatId}, 'chief-of-staff', 'Runs the company.')`;
  yield* identity.registerAgentThread({ orgId, agentId: chief, threadId });
  yield* sql`UPDATE kin_people SET display_name = 'Rhea' WHERE person_id = ${owner.personId}`;
  yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at, access,
      sees_clients) VALUES (${zoyaId}, ${orgId}, 'zoya', 'Zoya', ${stamp}, 'member', 1),
      (${arjunId}, ${orgId}, 'arjun', 'Arjun', ${stamp}, 'member', 1),
      (${meeraId}, ${orgId}, 'meera', 'Meera', ${stamp}, 'co_owner', 1)`;
  for (const person of [zoyaId, arjunId]) {
    yield* sql`INSERT INTO kin_lead_access (org_id, agent_id, person_id, granted_by, granted_at)
      VALUES (${orgId}, ${chief}, ${person}, ${owner.personId}, 0)`;
    // Signed in on their phones: still let in to Work (`teamGuard`).
    yield* sql`INSERT INTO kin_session_bindings (session_id, org_id, person_id, bound_at)
      VALUES (${`phone-${person}`}, ${orgId}, ${person}, ${stamp})`;
  }
  // The company's clock and everyone's own: UTC, whatever zone the tests run in.
  yield* sql`INSERT INTO kin_trigger_settings (org_id, time_zone, morning_brief, evening_summary,
      dream, full_rebuild_weekday, owner_check_weekday, owner_check, quiet_hours_json)
    VALUES (${orgId}, 'UTC', '08:30', '18:00', '02:00', 0, 1, '09:00', '{}')
    ON CONFLICT (org_id) DO UPDATE SET time_zone = 'UTC'`;
  yield* sql`UPDATE kin_people SET time_zone = 'UTC' WHERE org_id = ${orgId}`;
  const byOwner = {
    actor: { _tag: "person" as const, personId: owner.personId },
    via: "owner" as const,
  };
  const person = (personId: KinPersonId): PersonIdentity => ({ _tag: "person", orgId, personId });
  const zoya: KinWorkPrincipal = { _tag: "person", personId: zoyaId };
  const task = (title: string, waitingOn: KinPersonId) =>
    Effect.gen(function* () {
      const made = yield* records.create(orgId, byOwner, {
        title,
        owner: zoya,
        originKey: title,
        team: true,
      });
      yield* records.update(orgId, byOwner, made.row.key, {
        state: "waiting",
        waitingOn: { _tag: "person", personId: waitingOn },
      });
      return made.row.key;
    });
  const quote = yield* task("Revised pilot quote", arjunId);
  const brief = yield* task("Pilot brief sign-off", owner.personId);
  for (const key of [quote, brief]) yield* startedWaiting(sql, orgId, key, THURSDAY);
  return { services, sql, orgId, owner, chats, records, person, byOwner, quote, brief };
});
const setup = Effect.gen(function* () {
  const services = Option.getOrThrow((yield* Kin.KinServer).services);
  return yield* seed(services).pipe(Effect.provideContext(services));
});
type Ctx = Effect.Success<typeof setup>;

/** Kin starts at 03:00 on the day, inside everyone's quiet hours: its clock only moves hours. */
const run = <A, E>(
  test: (ctx: Ctx) => Effect.Effect<A, E, SqlClient.SqlClient | Services | Scope.Scope>,
) =>
  Effect.andThen(
    TestClock.setTime(NOW - 7 * HOUR),
    Effect.gen(function* () {
      const ctx = yield* setup;
      return yield* test(ctx).pipe(Effect.provideContext(ctx.services));
    }).pipe(
      Effect.provide(
        Kin.layer.pipe(
          Layer.provide(kinSecretsTest),
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ KIN_ENABLED: true }))),
          Layer.provideMerge(environment),
          Layer.provideMerge(authorityLayer),
        ),
      ),
    ),
  );

type Card = {
  readonly widgetId: KinWidgetId;
  readonly who: string;
  readonly closed: boolean;
  readonly question: string;
  readonly labels: ReadonlyArray<string>;
  readonly lines: ReadonlyArray<string | undefined>;
  readonly outcome:
    | { readonly title: string; readonly text: string; readonly refused?: boolean }
    | undefined;
};
/** Kin's cards about facts, oldest first, with whose direct chat each is in. */
const cards = (ctx: Ctx) =>
  ctx.sql<{ widgetId: string; who: string; closedAt: string | null; state: string }>`SELECT
      DISTINCT w.widget_id AS "widgetId", m.person_id AS who, w.closed_at AS "closedAt",
      w.state_json AS state, msg.seq
    FROM kin_card_plans p JOIN kin_widgets w ON w.org_id = p.org_id AND w.widget_id = p.widget_id
    JOIN kin_messages msg ON msg.org_id = w.org_id AND msg.message_id = w.message_id
    JOIN kin_chat_members m ON m.org_id = w.org_id AND m.chat_id = w.chat_id
      AND m.principal_kind = 'person'
    WHERE p.org_id = ${ctx.orgId} AND json_extract(p.plan_json, '$.factKey') IS NOT NULL
    ORDER BY msg.seq, w.widget_id`.pipe(
    Effect.map((rows) =>
      rows.map((row): Card => {
        const state = JSON.parse(row.state) as {
          question: string;
          options: ReadonlyArray<{ label: string; action?: { line: string } }>;
          outcome?: { title: string; text: string };
        };
        return {
          widgetId: KinWidgetId.make(row.widgetId),
          who: row.who,
          closed: row.closedAt !== null,
          question: state.question,
          labels: state.options.map((option) => option.label),
          lines: state.options.map((option) => option.action?.line),
          outcome: state.outcome,
        };
      }),
    ),
  );
const tap = (ctx: Ctx, personId: KinPersonId, card: Card, label: string) =>
  ctx.chats.act(ctx.person(personId), {
    widgetId: card.widgetId,
    revision: 1,
    actionId: "choose",
    value: `option-${card.labels.indexOf(label) + 1}`,
    clientActionId: `${card.widgetId}:${personId}:${label}`,
  });
/**
 * A tap on an ask whose record changed since: refused as stale, so it was never really asked, and
 * its card closes saying so in the ask's words.
 */
const staleTap = (ctx: Ctx, personId: KinPersonId, card: Card, label: string) =>
  tap(ctx, personId, card, label).pipe(
    Effect.flip,
    Effect.map((error) => (isChatError(error) ? error.reason : "not a refusal")),
  );
const stale = (text: string) => ({
  title: "Nothing was done",
  text: `This changed since the card was made: ${text}`,
  refused: true,
});
/** A pass of the pulse as of `at`; who is in their hours is read from Kin's own clock. */
const tickAt = (ctx: Ctx, at: number) => KinPulse.tick(ctx.orgId, at);
/** Kin's own notices in someone's direct chat with the Chief of staff, oldest first. */
const noticesTo = (ctx: Ctx, personId: KinPersonId, agentId = chief) =>
  ctx.sql<{ body: string }>`SELECT m.body FROM kin_messages m
    JOIN kin_chats c ON c.org_id = m.org_id AND c.chat_id = m.chat_id
    WHERE m.org_id = ${ctx.orgId} AND c.direct_key = ${`${personId}:${agentId}`}
      AND m.author_kind = 'system' AND m.status = 'posted'
    ORDER BY m.seq`.pipe(Effect.map((rows) => rows.map((row) => row.body)));
/** Whether the owner's Needs attention holds an open fact about `key` of this sense. */
const ownerSees = (ctx: Ctx, sense: string, key: string, at: number) =>
  KinPulse.read({ orgId: ctx.orgId, at, viewer: { _tag: "owner" }, limit: 200 }).pipe(
    Effect.map((read) =>
      read.facts.some((fact) => fact.sense === sense && fact.subject.key === key),
    ),
  );
const freshDay = (ctx: Ctx) => ctx.sql`DELETE FROM kin_pulse_nudges WHERE org_id = ${ctx.orgId}`;
const waitOnArjun = (ctx: Ctx) =>
  ctx.records.update(ctx.orgId, ctx.byOwner, "W-1", {
    state: "waiting",
    waitingOn: { _tag: "person", personId: arjunId },
  });

it.effect(
  "a teammate waited on too long gets one card, never the owner level; By a day hides it from the owner's check-in until that day ends and tells the holder once; only they may answer",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        assert.deepStrictEqual([ctx.quote, ctx.brief], ["W-1", "W-2"]);
        // 03:00 is inside their quiet hours: nothing yet; the next pass in their hours posts it.
        yield* tickAt(ctx, NOW - 7 * HOUR);
        assert.deepStrictEqual(yield* cards(ctx), []);
        yield* TestClock.setTime(NOW);
        yield* tickAt(ctx, NOW);
        yield* tickAt(ctx, NOW + HOUR);
        const [card, ...more] = yield* cards(ctx);
        assert.deepStrictEqual(more, []);
        assert.strictEqual(card!.who, arjunId);
        assert.strictEqual(
          card!.question,
          "Zoya's W-1 Revised pilot quote has waited on you for 6 days. Where is it?",
        );
        assert.deepStrictEqual(card!.labels, ["Done", "By Thu 26 Nov", "By Wed 2 Dec", "Not mine"]);
        assert.deepStrictEqual(card!.lines, [
          "Zoya is told it's done and gets W-1 back",
          "Zoya is told; it comes back after Thu 26 Nov if it still waits on you",
          "Zoya is told; it comes back after Wed 2 Dec if it still waits on you",
          "Zoya is told it doesn't wait on you, to change who it does",
        ]);
        // It is Arjun's nudge of the day, so an agent's text nudge waits for tomorrow.
        const [nudged] = yield* ctx.sql<{ factKey: string }>`SELECT fact_key AS "factKey"
          FROM kin_pulse_nudges WHERE org_id = ${ctx.orgId} AND person_id = ${arjunId}`;
        assert.match(nudged!.factKey, /^waiting_long:W-1:/);

        // Only Arjun answers it: Zoya's tap is refused and the card stays open.
        const refused = yield* tap(ctx, zoyaId, card!, "Done").pipe(
          Effect.flip,
          Effect.map((error) => (isChatError(error) ? error.reason : "not a refusal")),
        );
        assert.notStrictEqual(refused, "not a refusal");
        assert.isFalse((yield* cards(ctx))[0]!.closed);

        assert.isTrue(yield* ownerSees(ctx, "waiting_long", "W-1", NOW + HOUR));
        yield* tap(ctx, arjunId, card!, "By Thu 26 Nov");
        assert.deepStrictEqual((yield* cards(ctx))[0]!.outcome, {
          title: "Told Zoya",
          text: "W-1 comes back after Thu 26 Nov if it still waits on you.",
        });
        assert.isFalse(yield* ownerSees(ctx, "waiting_long", "W-1", NOW + 2 * HOUR));
        assert.isFalse(yield* ownerSees(ctx, "waiting_long", "W-1", Date.UTC(2026, 10, 26, 23)));
        assert.isTrue(yield* ownerSees(ctx, "waiting_long", "W-1", Date.UTC(2026, 10, 27, 1)));
        assert.deepStrictEqual(yield* noticesTo(ctx, zoyaId), [
          "Arjun says W-1 Revised pilot quote will have what it waits on by Thu 26 Nov.",
        ]);
        assert.strictEqual((yield* ctx.records.get(ctx.orgId, "W-1"))?.state, "waiting");
        // Once per wait: back on Friday, it is told as today and asked no more.
        yield* freshDay(ctx);
        yield* tickAt(ctx, Date.UTC(2026, 10, 27, 10));
        assert.strictEqual((yield* cards(ctx)).length, 1);
      }),
    ),
);

it.effect(
  "Done puts the teammate's task back to open and nothing else, its history saying who and from which card, and tells its holder; a tap after the task changed does nothing; a card whose fact cleared closes",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        yield* tickAt(ctx, NOW);
        const [card] = yield* cards(ctx);
        const before = yield* ctx.records.get(ctx.orgId, "W-1");
        yield* tap(ctx, arjunId, card!, "Done");
        const after = yield* ctx.records.get(ctx.orgId, "W-1");
        assert.strictEqual(after?.state, "open");
        assert.deepStrictEqual(
          [after?.ownerId, after?.dueAt, after?.title],
          [before?.ownerId, before?.dueAt, before?.title],
        );
        const [change] = yield* ctx.sql<{ actor: string; fields: string }>`SELECT
            c.actor_id AS actor, c.fields_json AS fields FROM kin_record_changes c
          WHERE c.org_id = ${ctx.orgId} AND c.record_id = ${after!.recordId}
          ORDER BY c.seq DESC LIMIT 1`;
        assert.strictEqual(change!.actor, arjunId);
        const fields = JSON.parse(change!.fields) as ReadonlyArray<{ field: string; to: string }>;
        assert.strictEqual(
          fields.find((one) => one.field === KIN_WAITED_DONE_FIELD)?.to,
          card!.widgetId,
        );
        assert.deepStrictEqual((yield* cards(ctx))[0]!.outcome, {
          title: "Told Zoya",
          text: "W-1 is back with Zoya.",
        });
        assert.deepStrictEqual(yield* noticesTo(ctx, zoyaId), [
          "Arjun says what W-1 Revised pilot quote waited on is done, so it is back with you.",
        ]);

        // It waits on him again, and is renamed after its card was posted: Done does nothing.
        yield* waitOnArjun(ctx);
        yield* startedWaiting(ctx.sql, ctx.orgId, "W-1", NOW - 7 * DAY);
        yield* freshDay(ctx);
        yield* tickAt(ctx, NOW + HOUR);
        const second = (yield* cards(ctx)).find((one) => !one.closed)!;
        yield* ctx.records.update(ctx.orgId, ctx.byOwner, "W-1", { title: "Revised quote" });
        assert.strictEqual(yield* staleTap(ctx, arjunId, second, "Done"), "widget_changed");
        assert.deepStrictEqual(
          (yield* cards(ctx)).find((one) => one.widgetId === second.widgetId)?.outcome,
          stale("W-1 changed since this was offered, so nothing was done."),
        );

        // And again: Zoya stops it waiting before anyone answers, and its card closes saying why.
        yield* ctx.records.update(ctx.orgId, ctx.byOwner, "W-1", { state: "open" });
        yield* waitOnArjun(ctx);
        yield* startedWaiting(ctx.sql, ctx.orgId, "W-1", NOW - 8 * DAY);
        yield* freshDay(ctx);
        yield* tickAt(ctx, NOW + 2 * HOUR);
        const third = (yield* cards(ctx)).find((one) => !one.closed)!;
        yield* ctx.records.update(ctx.orgId, ctx.byOwner, "W-1", { state: "doing" });
        yield* tickAt(ctx, NOW + 3 * HOUR);
        assert.deepStrictEqual(
          (yield* cards(ctx)).find((one) => one.widgetId === third.widgetId)?.outcome,
          { title: "No longer needed", text: "W-1 no longer waits on you." },
        );
      }),
    ),
);

// Kin's own card about a fact is an ask to the one person it asks: it waits until they answer,
// it expires or its subject closes, ends once, and no agent hears of it or can reach it.
it.effect("fact card: its card is an ask that lives until answered, expiry or moot", () =>
  run((ctx) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* tickAt(ctx, NOW);
      const [card] = yield* cards(ctx);
      const askOf = (widgetId: string) =>
        ctx.sql<{ askId: string; ending: string | null; chatId: string }>`SELECT
            ask_id AS "askId", ending, chat_id AS "chatId"
          FROM kin_asks WHERE org_id = ${ctx.orgId} AND widget_id = ${widgetId}`;
      const [ask] = yield* askOf(card!.widgetId);
      assert.match(ask?.askId ?? "", /^ASK-[0-9A-Z]{5}$/);
      // Kin's own card waits in Needs you without ringing.
      assert.deepStrictEqual(
        yield* ctx.sql`SELECT m.silent FROM kin_widgets w JOIN kin_messages m
          ON m.org_id = w.org_id AND m.message_id = w.message_id
          WHERE w.org_id = ${ctx.orgId} AND w.widget_id = ${card!.widgetId}`,
        [{ silent: 1 }],
      );
      assert.deepStrictEqual(
        yield* ctx.sql`SELECT person_id AS "personId" FROM kin_waiting
          WHERE org_id = ${ctx.orgId} AND widget_id = ${card!.widgetId} AND resolved_at IS NULL`,
        [{ personId: arjunId }],
      );
      // Kin asked it itself: the agent whose chat holds it doesn't list it as its own.
      assert.deepStrictEqual(
        yield* openAskLines({
          orgId: ctx.orgId,
          agentId: chief,
          chatId: KinChatId.make(ask!.chatId),
        }),
        [],
      );

      // A day on, nothing has answered it, and nothing closed it.
      yield* TestClock.setTime(NOW + 25 * HOUR);
      yield* ctx.chats.sweepAsks(ctx.orgId, NOW + 25 * HOUR);
      yield* freshDay(ctx);
      yield* tickAt(ctx, NOW + 25 * HOUR);
      assert.deepStrictEqual(yield* askOf(card!.widgetId), [{ ...ask!, ending: null }]);
      assert.isFalse((yield* cards(ctx))[0]!.closed);

      // Zoya closes W-1 itself: its card ends once, with its task, and waits on no one.
      yield* ctx.records.update(ctx.orgId, ctx.byOwner, "W-1", { state: "done" });
      assert.strictEqual((yield* askOf(card!.widgetId))[0]?.ending, "moot");
      assert.deepStrictEqual((yield* cards(ctx))[0]!.outcome, {
        title: "Closed with its task",
        text: "Closed with its task: W-1 is done now.",
      });
      yield* tickAt(ctx, NOW + 26 * HOUR);
      assert.strictEqual((yield* askOf(card!.widgetId))[0]?.ending, "moot");
      assert.deepStrictEqual(
        yield* ctx.sql`SELECT 1 FROM kin_waiting
          WHERE org_id = ${ctx.orgId} AND widget_id = ${card!.widgetId} AND resolved_at IS NULL`,
        [],
      );
      assert.deepStrictEqual(
        yield* ctx.sql`SELECT dedupe_key FROM kin_events
          WHERE org_id = ${ctx.orgId} AND dedupe_key LIKE 'ask:%'`,
        [],
      );
    }),
  ),
);

/** The ask behind each of Kin's fact cards, oldest first. */
const factAsks = (ctx: Ctx) =>
  ctx.sql<{ widgetId: string; ending: string | null; expiresAt: number; askedAt: number }>`SELECT
      widget_id AS "widgetId", ending, expires_at AS "expiresAt", asked_at AS "askedAt"
    FROM kin_asks WHERE org_id = ${ctx.orgId} ORDER BY serial`;
/** Who an open card waits on in Needs you. */
const waitingOn = (ctx: Ctx, widgetId: string) =>
  ctx.sql<{ personId: string }>`SELECT person_id AS "personId" FROM kin_waiting
    WHERE org_id = ${ctx.orgId} AND widget_id = ${widgetId} AND resolved_at IS NULL`;

it.effect(
  "fact card: an ask that expires while its fact stands is offered again, once; none after the fact clears",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        // The waited-on card: its ask runs to the record's 30-day ceiling, the most it may.
        yield* TestClock.setTime(NOW);
        yield* tickAt(ctx, NOW);
        const [first] = yield* factAsks(ctx);
        assert.strictEqual(first!.expiresAt, first!.askedAt + 30 * DAY);
        // Thirty days of test clock is slow; the ask's end is pulled close instead.
        yield* ctx.sql`UPDATE kin_asks SET expires_at = ${NOW + HOUR} WHERE org_id = ${ctx.orgId}`;
        const later = NOW + 2 * HOUR;
        yield* TestClock.setTime(later);
        yield* ctx.chats.sweepAsks(ctx.orgId, later);
        assert.strictEqual((yield* factAsks(ctx))[0]!.ending, "expired");
        assert.strictEqual((yield* ctx.records.get(ctx.orgId, "W-1"))?.state, "waiting");
        yield* freshDay(ctx);
        yield* tickAt(ctx, later);
        yield* freshDay(ctx);
        yield* tickAt(ctx, later + HOUR);
        const open = (yield* cards(ctx)).filter((one) => !one.closed);
        assert.deepStrictEqual(
          open.map((one) => [one.who, one.question]),
          [[arjunId, "Zoya's W-1 Revised pilot quote has waited on you for 6 days. Where is it?"]],
        );
        assert.deepStrictEqual(yield* waitingOn(ctx, open[0]!.widgetId), [{ personId: arjunId }]);
        // Arjun's task is done: the card closes with it, and no pass offers it again.
        yield* ctx.records.update(ctx.orgId, ctx.byOwner, "W-1", { state: "done" });
        yield* freshDay(ctx);
        yield* tickAt(ctx, later + DAY);
        assert.deepStrictEqual(
          (yield* cards(ctx)).filter((one) => !one.closed),
          [],
        );
        assert.strictEqual((yield* cards(ctx)).length, 2);
      }),
    ),
);

it.effect(
  "milestone card: an ask that expires while the milestone still slips is offered again, once; none after its day moves",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        for (const key of ["W-1", "W-2"])
          yield* ctx.records.update(ctx.orgId, ctx.byOwner, key, { state: "done" });
        const rhea: KinWorkPrincipal = { _tag: "person", personId: ctx.owner.personId };
        const lastDay = NOV_30 + 60 * DAY;
        const live = yield* plan(ctx, "Pilot live", rhea, NOV_27, [
          { title: "Load test", dueAt: lastDay },
        ]);
        yield* tickAt(ctx, NOW);
        const [first] = yield* factAsks(ctx);
        assert.strictEqual(first!.expiresAt, first!.askedAt + 30 * DAY);
        // Thirty days of test clock is slow; the ask's end is pulled close instead.
        yield* ctx.sql`UPDATE kin_asks SET expires_at = ${NOW + HOUR} WHERE org_id = ${ctx.orgId}`;
        const later = NOW + 2 * HOUR;
        yield* TestClock.setTime(later);
        yield* ctx.chats.sweepAsks(ctx.orgId, later);
        assert.strictEqual((yield* factAsks(ctx))[0]!.ending, "expired");
        yield* tickAt(ctx, later);
        yield* tickAt(ctx, later + HOUR);
        const open = (yield* cards(ctx)).filter((one) => !one.closed);
        assert.deepStrictEqual(
          open.map((one) => [one.who, one.labels]),
          [[ctx.owner.personId, ["Move to Fri 29 Jan", "Leave it"]]],
        );
        assert.deepStrictEqual(yield* waitingOn(ctx, open[0]!.widgetId), [
          { personId: ctx.owner.personId },
        ]);
        // Rhea moves the milestone to its last task's day herself: nothing is left to ask.
        yield* ctx.records.update(ctx.orgId, ctx.byOwner, live.milestone, { dueAt: lastDay });
        yield* tickAt(ctx, later + DAY);
        assert.deepStrictEqual(
          (yield* cards(ctx)).filter((one) => !one.closed),
          [],
        );
        assert.strictEqual((yield* cards(ctx)).length, 2);
      }),
    ),
);

it.effect("no card while an agent already nudged them today, nor on a task they can't see", () =>
  run((ctx) =>
    Effect.gen(function* () {
      const chat = yield* ctx.chats.createDirect(ctx.person(arjunId), {
        orgId: ctx.orgId,
        agentId: chief,
      });
      yield* ctx.sql`INSERT INTO kin_pulse_nudges (org_id, person_id, day, agent_id, chat_id,
          fact_key, sent_at)
        VALUES (${ctx.orgId}, ${arjunId}, '2026-11-25', ${chief}, ${chat.chatId}, 'other',
          ${NOW - HOUR})`;
      yield* TestClock.setTime(NOW);
      yield* tickAt(ctx, NOW);
      assert.deepStrictEqual(yield* cards(ctx), []);
      yield* ctx.records.update(ctx.orgId, ctx.byOwner, "W-1", { sensitive: true });
      yield* freshDay(ctx);
      yield* tickAt(ctx, NOW + HOUR);
      assert.deepStrictEqual(yield* cards(ctx), []);
    }),
  ),
);

/** A task `holder` started on at `since`, with no change after it. */
const inProgress = (ctx: Ctx, title: string, holder: KinPersonId, since: number) =>
  Effect.gen(function* () {
    const made = yield* ctx.records.create(ctx.orgId, ctx.byOwner, {
      title,
      owner: { _tag: "person", personId: holder },
      originKey: title,
      team: true,
    });
    yield* ctx.records.update(ctx.orgId, ctx.byOwner, made.row.key, { state: "doing" });
    yield* startedWaiting(ctx.sql, ctx.orgId, made.row.key, since);
    return made.row.key;
  });
/** Whether a tap's message wakes the card's agent: one Kin finished itself says `handled`. */
const wakesAgent = (message: { readonly body: string }) =>
  (JSON.parse(message.body) as { handled?: boolean }).handled !== true;

it.effect(
  "a task a teammate holds in progress with no change gets one card: Still on it holds it and Kin asks again on its day, Done marks it done, Stuck wakes the agent; a change closes it; none for the owner's own",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        // Started on Friday and untouched: 4 days, past the playbook's 3. Rhea's own is hers.
        const guide = yield* inProgress(ctx, "Draft onboarding guide", zoyaId, NOW - 4 * DAY);
        yield* inProgress(ctx, "Board pack", ctx.owner.personId, NOW - 4 * DAY);
        for (const key of ["W-1", "W-2"])
          yield* ctx.records.update(ctx.orgId, ctx.byOwner, key, { state: "done" });
        yield* tickAt(ctx, NOW);
        const [card, ...more] = yield* cards(ctx);
        assert.deepStrictEqual(more, []);
        assert.strictEqual(card!.who, zoyaId);
        assert.strictEqual(
          card!.question,
          `${guide} Draft onboarding guide has been in progress with no change for 4 days. Where is it?`,
        );
        assert.deepStrictEqual(card!.labels, ["Still on it", "Done", "Stuck"]);
        assert.deepStrictEqual(card!.lines, [
          "Avalon Flow asks again on Sat 28 Nov if it hasn't moved",
          `Mark ${guide} done`,
          undefined,
        ]);
        assert.isFalse(wakesAgent(yield* tap(ctx, zoyaId, card!, "Still on it")));
        assert.deepStrictEqual((yield* cards(ctx))[0]!.outcome, {
          title: "Noted",
          text: `Avalon Flow asks again on Sat 28 Nov if ${guide} hasn't moved.`,
        });
        assert.isFalse(yield* ownerSees(ctx, "task_stalled", guide, NOW + HOUR));
        assert.strictEqual((yield* ctx.records.get(ctx.orgId, guide))?.state, "doing");

        // On Saturday it still hasn't moved: Kin asks once more, and Done closes the task.
        yield* freshDay(ctx);
        yield* tickAt(ctx, NOW + 3 * DAY + HOUR);
        const again = (yield* cards(ctx)).find((one) => !one.closed)!;
        assert.notStrictEqual(again.widgetId, card!.widgetId);
        yield* tap(ctx, zoyaId, again, "Done");
        assert.strictEqual((yield* ctx.records.get(ctx.orgId, guide))?.state, "done");
        assert.deepStrictEqual(
          (yield* cards(ctx)).find((one) => one.widgetId === again.widgetId)?.outcome,
          { title: "Marked done", text: `${guide} is done.` },
        );

        // Stuck is the person's own answer: the Chief of staff is woken by the tap to ask.
        const site = yield* inProgress(ctx, "Plan the second site", zoyaId, NOW - 4 * DAY);
        yield* freshDay(ctx);
        yield* tickAt(ctx, NOW + 3 * DAY + 2 * HOUR);
        const stuck = (yield* cards(ctx)).find((one) => !one.closed)!;
        const stuckTap = yield* tap(ctx, zoyaId, stuck, "Stuck");
        assert.isTrue(wakesAgent(stuckTap));
        assert.strictEqual(
          yield* cardTapText(ctx.orgId, stuckTap),
          `Avalon Flow's own card asked Zoya where ${site} is, and Zoya chose Stuck. Ask Zoya what is in the way in one short question in your reply, and nothing else: no card, no list of guesses, nothing retold, and no tool that changes ${site}.`,
        );
        // Any other tap reads as itself.
        assert.isUndefined(yield* cardTapText(ctx.orgId, { ...stuckTap, kind: "text" }));
        assert.strictEqual((yield* ctx.records.get(ctx.orgId, site))?.state, "doing");

        // A change on the task before anyone answers closes its card.
        const deck = yield* inProgress(ctx, "Pilot deck", zoyaId, NOW - 4 * DAY);
        yield* freshDay(ctx);
        yield* tickAt(ctx, NOW + 3 * DAY + 3 * HOUR);
        const moved = (yield* cards(ctx)).find((one) => !one.closed)!;
        assert.match(moved.question, new RegExp(`^${deck} Pilot deck`));
        yield* ctx.records.update(ctx.orgId, ctx.byOwner, deck, { notes: "Slides 1-6 drafted" });
        yield* tickAt(ctx, NOW + 3 * DAY + 4 * HOUR);
        assert.deepStrictEqual(
          (yield* cards(ctx)).find((one) => one.widgetId === moved.widgetId)?.outcome,
          { title: "No longer needed", text: `${deck} moved on.` },
        );
      }),
    ),
);

/** Thu 26, Fri 27 and Mon 30 Nov 2026, 17:00 UTC: the milestone is due inside its 3-day heads-up. */
const NOV_26 = Date.UTC(2026, 10, 26, 17);
const NOV_27 = Date.UTC(2026, 10, 27, 17);
const NOV_30 = Date.UTC(2026, 10, 30, 17);
/** A project `holder` leads, with one milestone due `dueAt` and its open tasks due as given. */
const plan = (
  ctx: Ctx,
  title: string,
  holder: KinWorkPrincipal,
  dueAt: number,
  tasks: ReadonlyArray<{ readonly title: string; readonly dueAt?: number }>,
) =>
  Effect.gen(function* () {
    const project = yield* ctx.records.create(ctx.orgId, ctx.byOwner, {
      list: "projects",
      title: `${title} project`,
      owner: holder,
      originKey: `${title} project`,
    });
    const milestone = yield* ctx.records.create(ctx.orgId, ctx.byOwner, {
      list: "milestones",
      title,
      owner: holder,
      projectId: project.row.recordId,
      dueAt,
      originKey: title,
    });
    const keys: Array<string> = [];
    for (const task of tasks) {
      const made = yield* ctx.records.create(ctx.orgId, ctx.byOwner, {
        title: task.title,
        owner: { _tag: "person", personId: zoyaId },
        originKey: task.title,
        team: true,
        projectId: project.row.recordId,
        ...(task.dueAt === undefined ? {} : { dueAt: task.dueAt }),
      });
      yield* ctx.sql`UPDATE kin_records
        SET fields_json = json_set(fields_json, '$.milestone', ${milestone.row.key})
        WHERE org_id = ${ctx.orgId} AND record_id = ${made.row.recordId}`;
      keys.push(made.row.key);
    }
    return { project: project.row.key, milestone: milestone.row.key, tasks: keys };
  });

it.effect(
  "a slipping milestone whose open tasks all have a day ahead gets one card proposing the last one's; Move changes only its day, Leave it holds the fact; told by the card, not the check-in; none when a task is late or has no day",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        for (const key of ["W-1", "W-2"])
          yield* ctx.records.update(ctx.orgId, ctx.byOwner, key, { state: "done" });
        const rhea: KinWorkPrincipal = { _tag: "person", personId: ctx.owner.personId };
        const live = yield* plan(ctx, "Pilot live", rhea, NOV_27, [
          { title: "Wire the feed", dueAt: NOV_26 },
          { title: "Load test", dueAt: NOV_30 },
        ]);
        yield* plan(ctx, "Pilot data", rhea, NOV_27, [
          { title: "Clean the import", dueAt: NOW - DAY },
          { title: "Check the totals", dueAt: NOV_30 },
        ]);
        yield* plan(ctx, "Pilot docs", rhea, NOV_27, [
          { title: "Write the guide" },
          { title: "Record the walkthrough", dueAt: NOV_30 },
        ]);
        const kept = yield* plan(ctx, "Pilot review", rhea, NOV_27, [
          { title: "Book the room", dueAt: NOV_30 },
        ]);
        yield* tickAt(ctx, NOW);
        const shown = yield* cards(ctx);
        assert.deepStrictEqual(
          shown.map((card) => [card.who, card.question]),
          [
            [
              ctx.owner.personId,
              `${live.milestone} Pilot live is due Fri 27 Nov, but its last open task, ${live.tasks[1]} Load test, is due Mon 30 Nov. Move ${live.milestone} to Mon 30 Nov?`,
            ],
            [
              ctx.owner.personId,
              `${kept.milestone} Pilot review is due Fri 27 Nov, but its last open task, ${kept.tasks[0]} Book the room, is due Mon 30 Nov. Move ${kept.milestone} to Mon 30 Nov?`,
            ],
          ],
        );
        assert.deepStrictEqual(shown[0]!.labels, ["Move to Mon 30 Nov", "Leave it"]);
        assert.deepStrictEqual(shown[0]!.lines, [
          `${live.milestone}'s due day becomes Mon 30 Nov; its tasks don't change`,
          `${live.milestone} stays due Fri 27 Nov; Avalon Flow doesn't ask again for this day`,
        ]);
        // Told to Rhea by the card: her check-in has nothing more to tell of it.
        const told = yield* ctx.sql<{ factKey: string }>`SELECT fact_key AS "factKey"
          FROM kin_pulse_told WHERE org_id = ${ctx.orgId} AND person_id = ${ctx.owner.personId}
            AND fact_key LIKE 'milestone_at_risk:%' ORDER BY fact_key`;
        assert.deepStrictEqual(
          told.map((row) => row.factKey.split(":due=")[0]),
          [`milestone_at_risk:${live.milestone}`, `milestone_at_risk:${kept.milestone}`],
        );

        yield* tap(ctx, ctx.owner.personId, shown[0]!, "Move to Mon 30 Nov");
        assert.strictEqual((yield* ctx.records.get(ctx.orgId, live.milestone))?.dueAt, NOV_30);
        assert.strictEqual((yield* ctx.records.get(ctx.orgId, live.tasks[1]!))?.dueAt, NOV_30);
        assert.strictEqual((yield* ctx.records.get(ctx.orgId, live.tasks[0]!))?.dueAt, NOV_26);
        assert.deepStrictEqual((yield* cards(ctx))[0]!.outcome, {
          title: "Milestone moved",
          text: `${live.milestone} Pilot live is due Mon 30 Nov.`,
        });
        assert.isFalse(yield* ownerSees(ctx, "milestone_at_risk", live.milestone, NOW + HOUR));

        yield* tap(ctx, ctx.owner.personId, shown[1]!, "Leave it");
        assert.deepStrictEqual((yield* cards(ctx))[1]!.outcome, {
          title: "Left as it is",
          text: `${kept.milestone} stays due Fri 27 Nov.`,
        });
        assert.isFalse(yield* ownerSees(ctx, "milestone_at_risk", kept.milestone, NOW + HOUR));
        assert.strictEqual((yield* ctx.records.get(ctx.orgId, kept.milestone))?.dueAt, NOV_27);
        yield* tickAt(ctx, NOW + HOUR);
        assert.strictEqual((yield* cards(ctx)).length, 2);
      }),
    ),
);

it.effect(
  "the project's teammate lead gets the card; an agent's project goes to the owner in that agent's chat; a task moved since makes the tap do nothing",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        for (const key of ["W-1", "W-2"])
          yield* ctx.records.update(ctx.orgId, ctx.byOwner, key, { state: "done" });
        const zoya: KinWorkPrincipal = { _tag: "person", personId: zoyaId };
        const hers = yield* plan(ctx, "Pilot live", zoya, NOV_27, [
          { title: "Load test", dueAt: NOV_30 },
        ]);
        const agents = yield* plan(ctx, "Pilot data", { _tag: "agent", agentId: chief }, NOV_27, [
          { title: "Check the totals", dueAt: NOV_30 },
        ]);
        yield* tickAt(ctx, NOW);
        const shown = (yield* cards(ctx)).toSorted((a, b) => a.question.localeCompare(b.question));
        assert.deepStrictEqual(
          shown.map((card) => [card.who, card.question.split(" ")[0]]),
          [
            [zoyaId, hers.milestone],
            [ctx.owner.personId, agents.milestone],
          ],
        );
        yield* ctx.records.update(ctx.orgId, ctx.byOwner, hers.tasks[0]!, {
          dueAt: NOV_30 + DAY,
        });
        assert.strictEqual(
          yield* staleTap(ctx, zoyaId, shown[0]!, "Move to Mon 30 Nov"),
          "widget_changed",
        );
        const after = (yield* cards(ctx)).find((card) => card.widgetId === shown[0]!.widgetId);
        assert.deepStrictEqual(
          after!.outcome,
          stale(
            `${hers.milestone} or its tasks changed since this was offered, so nothing was done.`,
          ),
        );
        assert.strictEqual((yield* ctx.records.get(ctx.orgId, hers.milestone))?.dueAt, NOV_27);

        // Rhea moves the agent's milestone herself: its card closes, saying why.
        yield* ctx.records.update(ctx.orgId, ctx.byOwner, agents.milestone, { dueAt: NOV_30 });
        yield* tickAt(ctx, NOW + HOUR);
        assert.deepStrictEqual(
          (yield* cards(ctx)).find((card) => card.widgetId === shown[1]!.widgetId)?.outcome,
          { title: "No longer needed", text: `${agents.milestone} no longer needs a new date.` },
        );
      }),
    ),
);

/** Whether `personId`'s own Needs attention holds an open fact about `key` of this sense. */
const personSees = (ctx: Ctx, personId: KinPersonId, sense: string, key: string, at: number) =>
  KinPulse.read({
    orgId: ctx.orgId,
    at,
    viewer: { _tag: "people", people: [personId] },
    limit: 200,
  }).pipe(
    Effect.map((read) =>
      read.facts.some((fact) => fact.sense === sense && fact.subject.key === key),
    ),
  );

it.effect(
  "a teammate's Leave it is their own handling: it leaves the owner's check-in telling the slip",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        for (const key of ["W-1", "W-2"])
          yield* ctx.records.update(ctx.orgId, ctx.byOwner, key, { state: "done" });
        const hers = yield* plan(ctx, "Pilot live", { _tag: "person", personId: zoyaId }, NOV_27, [
          { title: "Load test", dueAt: NOV_30 },
        ]);
        yield* tickAt(ctx, NOW);
        const [card] = yield* cards(ctx);
        assert.strictEqual(card!.who, zoyaId);
        yield* tap(ctx, zoyaId, card!, "Leave it");
        assert.isFalse(
          yield* personSees(ctx, zoyaId, "milestone_at_risk", hers.milestone, NOW + HOUR),
        );
        assert.isTrue(yield* ownerSees(ctx, "milestone_at_risk", hers.milestone, NOW + HOUR));
        const [held] = yield* ctx.sql<{ kind: string; id: string }>`SELECT
            handled_by_kind AS kind, handled_by_id AS id FROM kin_pulse_facts
          WHERE org_id = ${ctx.orgId} AND fact_key LIKE ${`milestone_at_risk:${hers.milestone}:%`}`;
        assert.deepStrictEqual(held, { kind: "person", id: zoyaId });
      }),
    ),
);

it.effect(
  "a milestone card never names a task its teammate reader can't see: it says only when its open tasks are due",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        for (const key of ["W-1", "W-2"])
          yield* ctx.records.update(ctx.orgId, ctx.byOwner, key, { state: "done" });
        const hers = yield* plan(ctx, "Pilot live", { _tag: "person", personId: zoyaId }, NOV_27, [
          { title: "Load test", dueAt: NOV_26 },
          { title: "Salary review prep", dueAt: NOV_30 },
        ]);
        yield* ctx.records.update(ctx.orgId, ctx.byOwner, hers.tasks[1]!, {
          owner: { _tag: "person", personId: ctx.owner.personId },
          sensitive: true,
        });
        yield* tickAt(ctx, NOW);
        const [card] = yield* cards(ctx);
        assert.strictEqual(card!.who, zoyaId);
        assert.strictEqual(
          card!.question,
          `${hers.milestone} Pilot live is due Fri 27 Nov, but its open tasks are due by Mon 30 Nov. Move ${hers.milestone} to Mon 30 Nov?`,
        );
      }),
    ),
);

it.effect(
  "the first Still on it quiets the owner until Kin asks again; from the second the owner's check-in tells the stall",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        for (const key of ["W-1", "W-2"])
          yield* ctx.records.update(ctx.orgId, ctx.byOwner, key, { state: "done" });
        const guide = yield* inProgress(ctx, "Draft onboarding guide", zoyaId, NOW - 4 * DAY);
        yield* tickAt(ctx, NOW);
        const [first] = yield* cards(ctx);
        yield* tap(ctx, zoyaId, first!, "Still on it");
        assert.isFalse(yield* ownerSees(ctx, "task_stalled", guide, NOW + HOUR));
        yield* freshDay(ctx);
        yield* tickAt(ctx, NOW + 3 * DAY + HOUR);
        const second = (yield* cards(ctx)).find((one) => !one.closed)!;
        // Tapped when Kin asks again, after the first hold ended.
        yield* TestClock.setTime(NOW + 3 * DAY + HOUR);
        yield* tap(ctx, zoyaId, second, "Still on it");
        assert.isFalse(
          yield* personSees(ctx, zoyaId, "task_stalled", guide, NOW + 3 * DAY + 2 * HOUR),
        );
        assert.isTrue(yield* ownerSees(ctx, "task_stalled", guide, NOW + 3 * DAY + 2 * HOUR));
      }),
    ),
);

it.effect("the holder's notice of Not mine names the person, not a pronoun", () =>
  run((ctx) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* tickAt(ctx, NOW);
      const [card] = yield* cards(ctx);
      yield* tap(ctx, arjunId, card!, "Not mine");
      assert.deepStrictEqual(yield* noticesTo(ctx, zoyaId), [
        "Arjun says W-1 Revised pilot quote doesn't wait on Arjun. Change who it waits on, or pick it up.",
      ]);
    }),
  ),
);

it.effect(
  "Not mine quiets only the person who said it, and the answer stays on the task as Kin's comment",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        yield* tickAt(ctx, NOW);
        const [card] = yield* cards(ctx);
        yield* tap(ctx, arjunId, card!, "Not mine");
        assert.isFalse(yield* personSees(ctx, arjunId, "waiting_long", "W-1", NOW + HOUR));
        assert.isTrue(yield* ownerSees(ctx, "waiting_long", "W-1", NOW + HOUR));
        const comments = yield* ctx.sql<{ kind: string; body: string }>`SELECT
            c.author_kind AS kind, c.body FROM kin_record_comments c
          JOIN kin_records r ON r.org_id = c.org_id AND r.record_id = c.record_id
          WHERE c.org_id = ${ctx.orgId} AND r.key = 'W-1' ORDER BY c.seq`;
        assert.deepStrictEqual(comments, [
          { kind: "agent", body: "Arjun answered Avalon Flow's card: W-1 doesn't wait on Arjun." },
        ]);
      }),
    ),
);

it.effect(
  "when Kin can't reach the holder, the card says so and the owner's check-in still tells the wait",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        yield* tickAt(ctx, NOW);
        const [card] = yield* cards(ctx);
        // Rhea limits Zoya and the Chief of staff, and no team agent carries it.
        const limited = yield* Reach.setLimit({
          orgId: ctx.orgId,
          by: ctx.owner.personId,
          a: Reach.person(zoyaId),
          b: Reach.agent(chief),
          restricted: true,
        });
        assert.strictEqual(limited._tag, "changed");
        yield* tap(ctx, arjunId, card!, "By Thu 26 Nov");
        assert.deepStrictEqual((yield* cards(ctx))[0]!.outcome, {
          title: "Couldn't reach Zoya",
          text: "Avalon Flow couldn't reach Zoya to pass this on.",
        });
        assert.deepStrictEqual(yield* noticesTo(ctx, zoyaId), []);
        assert.isTrue(yield* ownerSees(ctx, "waiting_long", "W-1", NOW + HOUR));
        assert.isFalse(yield* personSees(ctx, arjunId, "waiting_long", "W-1", NOW + HOUR));
      }),
    ),
);

it.effect("a note on the task leaves its card good: Done still puts it back to open", () =>
  run((ctx) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* tickAt(ctx, NOW);
      const [card] = yield* cards(ctx);
      yield* ctx.records.update(ctx.orgId, ctx.byOwner, "W-1", { notes: "Pinged Arjun on Friday" });
      yield* tap(ctx, arjunId, card!, "Done");
      assert.strictEqual((yield* ctx.records.get(ctx.orgId, "W-1"))?.state, "open");
      assert.deepStrictEqual((yield* cards(ctx))[0]!.outcome, {
        title: "Told Zoya",
        text: "W-1 is back with Zoya.",
      });
    }),
  ),
);

it.effect("a card that did nothing doesn't count as asked: the next pass asks again", () =>
  run((ctx) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* tickAt(ctx, NOW);
      const [card] = yield* cards(ctx);
      yield* ctx.records.update(ctx.orgId, ctx.byOwner, "W-1", { title: "Revised quote" });
      assert.strictEqual(yield* staleTap(ctx, arjunId, card!, "Done"), "widget_changed");
      assert.strictEqual((yield* cards(ctx))[0]!.outcome?.title, "Nothing was done");
      yield* freshDay(ctx);
      yield* tickAt(ctx, NOW + HOUR);
      const again = (yield* cards(ctx)).filter((one) => !one.closed);
      assert.deepStrictEqual(
        again.map((one) => one.question),
        ["Zoya's W-1 Revised quote has waited on you for 6 days. Where is it?"],
      );
    }),
  ),
);

it.effect("a teammate who can no longer see the task changes nothing with Done", () =>
  run((ctx) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* tickAt(ctx, NOW);
      const [card] = yield* cards(ctx);
      yield* ctx.records.update(ctx.orgId, ctx.byOwner, "W-1", { sensitive: true });
      assert.strictEqual(yield* staleTap(ctx, arjunId, card!, "Done"), "widget_changed");
      assert.strictEqual((yield* ctx.records.get(ctx.orgId, "W-1"))?.state, "waiting");
      assert.deepStrictEqual(
        (yield* cards(ctx))[0]!.outcome,
        stale("You can no longer see W-1, so nothing was done."),
      );
    }),
  ),
);

it.effect("a waited-on card closes once its task waits on someone else", () =>
  run((ctx) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* tickAt(ctx, NOW);
      const [card] = yield* cards(ctx);
      yield* ctx.records.update(ctx.orgId, ctx.byOwner, "W-1", {
        waitingOn: { _tag: "person", personId: meeraId },
      });
      yield* tickAt(ctx, NOW + HOUR);
      assert.deepStrictEqual(
        (yield* cards(ctx)).find((one) => one.widgetId === card!.widgetId)?.outcome,
        { title: "No longer needed", text: "W-1 no longer waits on you." },
      );
    }),
  ),
);

it.effect(
  "milestone cards keep the limits: a teammate's is their nudge of the day, and anyone gets at most three a pass",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        for (const key of ["W-1", "W-2"])
          yield* ctx.records.update(ctx.orgId, ctx.byOwner, key, { state: "done" });
        const zoya: KinWorkPrincipal = { _tag: "person", personId: zoyaId };
        const rhea: KinWorkPrincipal = { _tag: "person", personId: ctx.owner.personId };
        for (const title of ["Pilot live", "Pilot data"])
          yield* plan(ctx, title, zoya, NOV_27, [{ title: `${title} check`, dueAt: NOV_30 }]);
        for (const title of ["Review one", "Review two", "Review three", "Review four"])
          yield* plan(ctx, title, rhea, NOV_27, [{ title: `${title} check`, dueAt: NOV_30 }]);
        yield* tickAt(ctx, NOW);
        const first = yield* cards(ctx);
        assert.strictEqual(first.filter((card) => card.who === zoyaId).length, 1);
        assert.strictEqual(first.filter((card) => card.who === ctx.owner.personId).length, 3);
        yield* tickAt(ctx, NOW + HOUR);
        const second = yield* cards(ctx);
        assert.strictEqual(second.filter((card) => card.who === zoyaId).length, 1);
        assert.strictEqual(second.filter((card) => card.who === ctx.owner.personId).length, 4);
      }),
    ),
);

it.effect(
  "a teammate whose nudge of the day is spent costs the pass nothing more: none of their facts is read",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        for (const key of ["W-1", "W-2"])
          yield* ctx.records.update(ctx.orgId, ctx.byOwner, key, { state: "done" });
        for (const title of ["Draft onboarding guide", "Plan the second site"])
          yield* inProgress(ctx, title, zoyaId, NOW - 4 * DAY);
        const chat = yield* ctx.chats.createDirect(ctx.person(zoyaId), {
          orgId: ctx.orgId,
          agentId: chief,
        });
        yield* ctx.sql`INSERT INTO kin_pulse_nudges (org_id, person_id, day, agent_id, chat_id,
            fact_key, sent_at)
          VALUES (${ctx.orgId}, ${zoyaId}, '2026-11-25', ${chief}, ${chat.chatId}, 'other',
            ${NOW - HOUR})`;
        const facts = (yield* KinPulse.read({
          orgId: ctx.orgId,
          at: NOW,
          viewer: { _tag: "owner" },
          limit: 200,
        })).facts;
        assert.strictEqual(facts.filter((fact) => fact.sense === "task_stalled").length, 2);
        let reads = 0;
        yield* factCards({
          ctx: yield* KinPulse.context(ctx.orgId, NOW),
          sensed: facts,
          open: facts,
          sees: (_personId, some) => Effect.sync(() => (reads += 1)).pipe(Effect.as(some)),
        });
        assert.strictEqual(reads, 0);
        assert.deepStrictEqual(yield* cards(ctx), []);
      }),
    ),
);

const sales = KinAgentId.make("sales");
/** The open notice-day cards, oldest first. */
const noticeCards = (ctx: Ctx) =>
  Effect.map(cards(ctx), (all) => all.filter((card) => card.labels.includes("Give notice")));
/**
 * Tidewater Freight's P-n retainer renews Mon 25 Jan 2027 with 60 days' notice: due by Thu 26
 * Nov, so told from 12 Nov. `looksAfter` holds the client and `lead` the project; Sales sells; Sam
 * is the client's contact.
 */
const contract = (
  ctx: Ctx,
  looksAfter: KinWorkPrincipal,
  renewsOn = "2027-01-25",
  lead: KinWorkPrincipal = looksAfter,
  names = { client: "Tidewater Freight", contact: "Sam", project: "Dashboard retainer" },
) =>
  Effect.gen(function* () {
    const { orgId, sql } = ctx;
    const [hired] =
      yield* sql`SELECT 1 FROM kin_agents WHERE org_id = ${orgId} AND agent_id = ${sales}`;
    if (hired === undefined) yield* salesLead(ctx);
    const client = yield* ctx.records.create(orgId, ctx.byOwner, {
      list: "clients",
      title: names.client,
      owner: looksAfter,
      originKey: names.client,
    });
    const sam = yield* ctx.records.create(orgId, ctx.byOwner, {
      list: "contacts",
      title: names.contact,
      owner: ctx.byOwner.actor,
      partyId: client.row.recordId,
      originKey: names.contact,
    });
    const project = yield* ctx.records.create(orgId, ctx.byOwner, {
      list: "projects",
      title: names.project,
      owner: lead,
      partyId: client.row.recordId,
      originKey: names.project,
    });
    yield* sql`UPDATE kin_records SET fields_json = json_set(fields_json, '$.email',
        'sam@tidewater.example') WHERE org_id = ${orgId} AND record_id = ${sam.row.recordId}`;
    yield* sql`UPDATE kin_records SET fields_json = json_set(fields_json, '$.renewsOn',
        ${renewsOn}, '$.noticeDays', '60')
      WHERE org_id = ${orgId} AND record_id = ${project.row.recordId}`;
    return { client: client.row.key, contact: sam.row.key, project: project.row.key };
  });
/** Sales, a selling lead Zoya and Arjun may message; W-1 and W-2 done, so only notice days stand. */
const salesLead = (ctx: Ctx) =>
  Effect.gen(function* () {
    const { orgId, sql } = ctx;
    const identity = Context.get(ctx.services, KinIdentity);
    yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at)
      VALUES (${sales}, ${orgId}, 'Sales', 'lead', ${ctx.owner.personId}, ${stamp})`;
    const ownerChat = yield* ctx.chats.createDirect(ctx.owner, { orgId, agentId: sales });
    const threadId = ThreadId.make("sales-thread");
    yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level, level_since, thread_id, models_json, worker_projects_json, owner_chat_id, domain, charter)
      VALUES (${sales}, ${orgId}, 'Sales', 'L0', 0, ${threadId}, ${models}, '[]',
        ${ownerChat.chatId}, 'sales', 'Sells.')`;
    yield* identity.registerAgentThread({ orgId, agentId: sales, threadId });
    for (const person of [zoyaId, arjunId])
      yield* sql`INSERT INTO kin_lead_access (org_id, agent_id, person_id, granted_by, granted_at)
        VALUES (${orgId}, ${sales}, ${person}, ${ctx.owner.personId}, 0)`;
    for (const key of ["W-1", "W-2"])
      yield* ctx.records.update(orgId, ctx.byOwner, key, { state: "done" });
  });
/** Whether `viewer` reads an open notice-day fact about the project now. */
const noticeOpen = (ctx: Ctx, viewer: KinPulse.Viewer, at: number) =>
  KinPulse.read({ orgId: ctx.orgId, at, viewer, limit: 200 }).pipe(
    Effect.map((read) =>
      read.facts.some((fact) => fact.sense === "notice_due" && fact.handled === null),
    ),
  );
const zoyaView: KinPulse.Viewer = { _tag: "people", people: [zoyaId] };

it.effect(
  "a notice day for the client a teammate looks after gets one card in the chat with Sales: Let it renew quiets it for that teammate alone; a second pass posts nothing",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        const { project } = yield* contract(ctx, { _tag: "person", personId: zoyaId });
        // 03:00 is inside Zoya's quiet hours: nothing yet; the next pass in Zoya's hours posts it.
        yield* tickAt(ctx, NOW - 7 * HOUR);
        assert.deepStrictEqual(yield* noticeCards(ctx), []);
        yield* TestClock.setTime(NOW);
        yield* tickAt(ctx, NOW);
        yield* tickAt(ctx, NOW + HOUR);
        const [card, ...more] = yield* noticeCards(ctx);
        assert.deepStrictEqual(more, []);
        assert.strictEqual(card!.who, zoyaId);
        assert.strictEqual(
          card!.question,
          `Tidewater Freight's contract ${project} renews Mon 25 Jan, and notice is due by Thu 26 Nov. Let it renew, or give notice?`,
        );
        assert.deepStrictEqual(card!.labels, ["Let it renew", "Give notice"]);
        assert.deepStrictEqual(card!.lines, [
          "Nothing is sent; Avalon Flow doesn't ask you about this notice day again",
          undefined,
        ]);
        const [shown] = yield* ctx.sql<{ chat: string; detail: string; whileOpen: string }>`SELECT
            c.direct_key AS chat, json_extract(w.state_json, '$.detail') AS detail,
            json_extract(w.state_json, '$.whileOpen') AS "whileOpen"
          FROM kin_widgets w JOIN kin_chats c ON c.org_id = w.org_id AND c.chat_id = w.chat_id
          WHERE w.org_id = ${ctx.orgId} AND w.widget_id = ${card!.widgetId}`;
        const until =
          "Until you choose, nothing is sent and it renews as agreed. Give notice and Sales drafts the notice mail to Sam for your Confirm.";
        assert.deepStrictEqual([shown!.chat, shown!.whileOpen], [`${zoyaId}:${sales}`, until]);
        assert.isTrue(shown!.detail.startsWith(until));
        // It is Zoya's nudge of the day.
        const [nudged] = yield* ctx.sql<{ factKey: string }>`SELECT fact_key AS "factKey"
          FROM kin_pulse_nudges WHERE org_id = ${ctx.orgId} AND person_id = ${zoyaId}`;
        assert.strictEqual(nudged!.factKey, `notice_due:${project}:on=2026-11-26`);

        // Only Zoya answers it; Let it renew is Zoya's alone: the owner's check-in still tells it.
        const refused = yield* tap(ctx, arjunId, card!, "Let it renew").pipe(
          Effect.flip,
          Effect.map((error) => (isChatError(error) ? error.reason : "not a refusal")),
        );
        assert.notStrictEqual(refused, "not a refusal");
        assert.isTrue(yield* noticeOpen(ctx, zoyaView, NOW + HOUR));
        assert.isFalse(wakesAgent(yield* tap(ctx, zoyaId, card!, "Let it renew")));
        assert.deepStrictEqual((yield* noticeCards(ctx))[0]!.outcome, {
          title: "Left to renew",
          text: `${project} renews Mon 25 Jan as agreed. Nothing was sent.`,
        });
        assert.isFalse(yield* noticeOpen(ctx, zoyaView, NOW + HOUR));
        assert.isTrue(yield* noticeOpen(ctx, { _tag: "owner" }, NOW + HOUR));
        const [held] = yield* ctx.sql<{ by: string; note: string }>`SELECT
            handled_by_id AS by, handled_note AS note FROM kin_pulse_facts
          WHERE org_id = ${ctx.orgId} AND sense = 'notice_due'`;
        assert.deepStrictEqual(held, { by: zoyaId, note: "Zoya: let it renew" });
        // Asked once per project and notice day, whatever happens to the fact.
        yield* freshDay(ctx);
        yield* tickAt(ctx, NOW + 2 * HOUR);
        assert.lengthOf(yield* noticeCards(ctx), 1);
      }),
    ),
);

it.effect("a tap on a fact card whose section is switched off does nothing and says so", () =>
  run((ctx) =>
    Effect.gen(function* () {
      yield* contract(ctx, { _tag: "agent", agentId: sales });
      yield* TestClock.setTime(NOW);
      const { milestone } = yield* plan(ctx, "Pilot live", ctx.byOwner.actor, NOV_27, [
        { title: "Load test", dueAt: NOV_30 },
      ]);
      yield* tickAt(ctx, NOW);
      const shown = yield* cards(ctx);
      const move = shown.find((card) => card.labels.includes("Move to Mon 30 Nov"))!;
      const renew = shown.find((card) => card.labels.includes("Let it renew"))!;
      assert.strictEqual(move.who, ctx.owner.personId);
      assert.strictEqual(renew.who, ctx.owner.personId);

      yield* KinShell.set(ctx.orgId, ctx.owner.personId, 0, [
        { id: "clients", on: false, name: "Accounts" },
      ]);
      assert.strictEqual(
        yield* staleTap(ctx, ctx.owner.personId, move, "Move to Mon 30 Nov"),
        "widget_changed",
      );
      yield* tap(ctx, ctx.owner.personId, renew, "Let it renew");

      const answered = yield* cards(ctx);
      const outcome = stale("Accounts is turned off for this company, so nothing was done.");
      assert.deepStrictEqual(
        {
          dueAt: (yield* ctx.records.get(ctx.orgId, milestone))?.dueAt,
          move: answered.find((card) => card.widgetId === move.widgetId)?.outcome,
          // A notice day has no section: the pass still draws its card, so its tap still answers.
          renew: answered.find((card) => card.widgetId === renew.widgetId)?.outcome?.title,
          noticeOpen: yield* noticeOpen(ctx, { _tag: "owner" }, NOW + HOUR),
        },
        { dueAt: NOV_27, move: outcome, renew: "Left to renew", noticeOpen: false },
      );
    }),
  ),
);

/** `personId`'s own connected mailbox. */
const mailbox = (ctx: Ctx, personId: KinPersonId, address: string) =>
  ctx.sql`INSERT INTO kin_connections (org_id, connection_id, preset, label, kind, url,
      url_host, auth, reach, state, account_label, created_at, updated_at, person_id)
    VALUES (${ctx.orgId}, ${`conn_${personId}`}, 'google', ${address}, 'builtin', NULL,
      'gmail.googleapis.com', 'oauth', 'closed', 'active', ${address}, 0, 0, ${personId})`;

it.effect(
  "a teammate's Give notice wakes the card's agent to draft the mail from their own mailbox and tell the owner, with nothing in hand",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        const { project } = yield* contract(ctx, { _tag: "person", personId: zoyaId });
        yield* mailbox(ctx, zoyaId, "zoya@ambermill.example");
        yield* TestClock.setTime(NOW);
        yield* tickAt(ctx, NOW);
        const [card] = yield* noticeCards(ctx);
        const tapped = yield* tap(ctx, zoyaId, card!, "Give notice");
        assert.isTrue(wakesAgent(tapped));
        assert.strictEqual(
          yield* cardTapText(ctx.orgId, tapped),
          `Avalon Flow's own card asked Zoya about Tidewater Freight's contract ${project} (renews Mon 25 Jan, notice due by Thu 26 Nov), and Zoya chose Give notice. That is Zoya's answer to Avalon Flow's question: ask nobody first. Draft the notice mail now to Sam (sam@tidewater.example) from Zoya's own mailbox (zoya@ambermill.example) with kin_connection_call mail_send: ${project} will not renew after its current term. Promise nothing else. It waits on Zoya's Confirm card and nothing is sent before it: never say it was sent. Record nothing on the project and file no task. Tell Rhea in one line with kin_relay that Zoya chose to give notice on Tidewater Freight's contract ${project} and the mail waits on Zoya's Confirm; ask Rhea nothing. Then tell Zoya in one short line that the notice mail waits on the Confirm. The card shows the whole mail, so say nothing more about it.`,
        );
        assert.isTrue(yield* noticeOpen(ctx, zoyaView, NOW + HOUR));
        assert.isTrue(yield* noticeOpen(ctx, { _tag: "owner" }, NOW + HOUR));
      }),
    ),
);

const startTapWorker = Effect.fn("FactCardsTest.startTapWorker")(function* (ctx: Ctx) {
  const hub = Context.get(ctx.services, KinChatHub);
  const pulled = yield* Queue.unbounded<KinMessageId>();
  const services = Layer.succeedContext(ctx.services);
  const delivery = LeadDelivery.layer.pipe(
    Layer.provide(Layer.mock(Scheduler)({ register: () => Effect.void })),
    Layer.provide(services),
  );
  const context = yield* Layer.build(
    ChatWake.layer.pipe(
      Layer.provideMerge(delivery),
      Layer.provide(
        Layer.succeed(KinChatHub, {
          ...hub,
          subscribeAll: hub.subscribeAll.pipe(
            Effect.map(
              Stream.tap((event) =>
                event.type === "message.posted"
                  ? Queue.offer(pulled, event.message.messageId)
                  : Effect.void,
              ),
            ),
          ),
        }),
      ),
      Layer.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ KIN_TEAMMATE_DAILY_TURNS: 1 })),
      ),
      Layer.provide(services),
    ),
  );
  let barrier = 0;
  const drain = Effect.fn("FactCardsTest.drainTapWorker")(function* (message: KinMessage) {
    const messageId = KinMessageId.make(`tap-test-barrier-${++barrier}`);
    yield* hub.publish({
      type: "message.posted",
      orgId: ctx.orgId,
      message: { ...message, messageId, author: { _tag: "system" } },
    });
    while ((yield* Queue.take(pulled)) !== messageId);
  });
  return { drain, delivery: Context.get(context, LeadDelivery.KinLeadDelivery) };
});

const cardAnswer = (ctx: Ctx, card: Card) =>
  ctx.sql`SELECT closed_at IS NOT NULL AS closed,
    json_extract(state_json, '$.answer.optionId') AS answer, awaiting_json AS awaiting
    FROM kin_widgets WHERE org_id = ${ctx.orgId} AND widget_id = ${card.widgetId}`;
const deliveriesFor = (ctx: Ctx, card: Card) =>
  ctx.sql`SELECT d.kind, d.status, e.state
    FROM kin_lead_deliveries d LEFT JOIN kin_events e
      ON e.org_id = d.org_id AND e.event_id = d.event_id
    WHERE d.org_id = ${ctx.orgId} AND d.widget_id = ${card.widgetId}
    ORDER BY d.created_at, d.event_id`;
const openForZoya = [{ closed: 0, answer: null, awaiting: '["zoya"]' }];
const noticeCardForZoya = Effect.fn("FactCardsTest.noticeCardForZoya")(function* (ctx: Ctx) {
  yield* contract(ctx, { _tag: "person", personId: zoyaId });
  yield* TestClock.setTime(NOW);
  yield* tickAt(ctx, NOW);
  return (yield* noticeCards(ctx))[0]!;
});

it.effect("a paused Stuck tap past its deadline reopens once and can be tapped again", () =>
  run((ctx) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* inProgress(ctx, "Draft onboarding guide", zoyaId, NOW - 4 * DAY);
      yield* tickAt(ctx, NOW);
      const card = (yield* cards(ctx)).find((one) => one.labels.includes("Stuck"))!;
      const worker = yield* startTapWorker(ctx);
      yield* ctx.sql`UPDATE kin_agents SET paused_at = ${stamp}
        WHERE org_id = ${ctx.orgId} AND agent_id = ${chief}`;
      const first = yield* tap(ctx, zoyaId, card, "Stuck");
      yield* worker.drain(first);
      assert.deepStrictEqual(yield* deliveriesFor(ctx, card), [
        { kind: "card_tap", status: "pending", state: "queued" },
      ]);
      assert.deepStrictEqual(yield* (yield* KinEventQueue).readyLeads(ctx.orgId), []);

      yield* TestClock.adjust("59 minutes");
      yield* worker.delivery.settle(ctx.orgId);
      assert.strictEqual(
        (yield* cards(ctx)).find((one) => one.widgetId === card.widgetId)?.closed,
        true,
      );
      yield* TestClock.adjust("1 minute");
      yield* worker.delivery.settle(ctx.orgId);
      yield* worker.delivery.settle(ctx.orgId);
      assert.deepStrictEqual(yield* cardAnswer(ctx, card), openForZoya);
      assert.deepStrictEqual(yield* noticesTo(ctx, zoyaId), [
        "Chief of staff didn't get to your “Stuck” this time. Nothing was done, and the card takes your tap again.",
      ]);
      const [stored] = yield* ctx.sql<{ revision: number }>`SELECT revision FROM kin_widgets
      WHERE org_id = ${ctx.orgId} AND widget_id = ${card.widgetId}`;
      const second = yield* ctx.chats.act(ctx.person(zoyaId), {
        widgetId: card.widgetId,
        revision: stored!.revision,
        actionId: "choose",
        value: "option-3",
        clientActionId: `${card.widgetId}:second-stuck`,
      });
      yield* Context.get(ctx.services, KinChatHub).publish({
        type: "message.posted",
        orgId: ctx.orgId,
        message: first,
      });
      yield* worker.drain(second);
      assert.deepStrictEqual(yield* deliveriesFor(ctx, card), [
        { kind: "card_tap", status: "fallback", state: "expired" },
        { kind: "card_tap", status: "pending", state: "queued" },
      ]);
      assert.strictEqual(
        (yield* cards(ctx)).find((one) => one.widgetId === card.widgetId)?.closed,
        true,
      );
    }),
  ),
);

it.effect.each(["failed", "budget_deferred"] as const)(
  "a Give notice tap whose wake-up is %s reopens immediately on settlement",
  (end) =>
    run((ctx) =>
      Effect.gen(function* () {
        const card = yield* noticeCardForZoya(ctx);
        const worker = yield* startTapWorker(ctx);
        const tapped = yield* tap(ctx, zoyaId, card, "Give notice");
        yield* worker.drain(tapped);
        const queue = yield* KinEventQueue;
        const wakeupId = KinWakeupId.make("01KAZJ405NE9CCR3QZ4Q22M1B7");
        yield* TestClock.adjust("300 millis");
        assert.deepStrictEqual(
          (yield* queue.readyLeads(ctx.orgId)).map((lead) => lead.agentId),
          [sales],
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            const claimed = yield* queue.claim({
              orgId: ctx.orgId,
              agentId: sales,
              wakeupId,
              model: "gpt-5.1",
            });
            assert.lengthOf(claimed, 1);
            if (end === "failed") {
              yield* queue.finish({ orgId: ctx.orgId, wakeupId, status: "failed", final: true });
              yield* ctx.sql`INSERT INTO kin_troubles (org_id, trouble_id, cause, opened_at)
          VALUES (${ctx.orgId}, '01KAZJ405NE9CCR3QZ4Q22M1B8', 'space', ${NOW})`;
            } else {
              yield* (yield* KinBudget).defer({
                orgId: ctx.orgId,
                agentId: sales,
                wakeupId,
                events: claimed,
                heldBy: "teammates",
                nextReset: NOW + DAY,
              });
            }
          }),
        );
        yield* worker.delivery.settle(ctx.orgId);
        yield* worker.delivery.settle(ctx.orgId);
        assert.deepStrictEqual(yield* cardAnswer(ctx, card), openForZoya);
        assert.deepStrictEqual(yield* noticesTo(ctx, zoyaId, sales), [
          end === "failed"
            ? "Sales didn't get to your “Give notice”: Avalon Flow's computer ran out of space. Nothing was done, and the card takes your tap again."
            : "Sales didn't get to your “Give notice” this time. Nothing was done, and the card takes your tap again.",
        ]);
        assert.deepStrictEqual(yield* deliveriesFor(ctx, card), [
          { kind: "card_tap", status: "fallback", state: "expired" },
        ]);
        if (end === "budget_deferred") {
          yield* queue.reconsiderBudget(ctx.orgId);
          yield* TestClock.adjust("1 day");
          assert.deepStrictEqual(yield* queue.readyLeads(ctx.orgId), []);
        }
      }),
    ),
);

it.effect(
  "a Give notice tap refused by the teammate turn cap reopens without waiting for the sweep",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        const card = yield* noticeCardForZoya(ctx);
        const worker = yield* startTapWorker(ctx);
        yield* ctx.sql`INSERT INTO kin_budget_limits (org_id, limits_json)
      VALUES (${ctx.orgId}, '{"leadUnits":1000,"workerUnits":1000}')`;
        const prior = JSON.stringify({ provenance: { personId: zoyaId } });
        yield* ctx.sql`INSERT INTO kin_events (org_id, event_id, agent_id, tag, priority, json, received_at, queued_at, state)
      VALUES (${ctx.orgId}, '01KAZJ405NE9CCR3QZ4Q22M1B9', ${sales}, 'chat.message', 'P2', ${prior}, ${NOW}, ${NOW}, 'done')`;
        const tapped = yield* tap(ctx, zoyaId, card, "Give notice");
        yield* worker.drain(tapped);
        assert.deepStrictEqual(yield* cardAnswer(ctx, card), openForZoya);
        assert.deepStrictEqual(yield* noticesTo(ctx, zoyaId, sales), [
          "Sales didn't get to your “Give notice” this time. Nothing was done, and the card takes your tap again.",
        ]);
        assert.deepStrictEqual(yield* (yield* KinEventQueue).readyLeads(ctx.orgId), []);
      }),
    ),
);

/** Sales claims the tap's turn, which then fails, after a visible step or not. */
const claimTap = Effect.fn("FactCardsTest.claimTap")(function* (
  ctx: Ctx,
  wakeupId: KinWakeupId,
  end: { readonly visible: boolean; readonly final?: true },
) {
  const queue = yield* KinEventQueue;
  yield* TestClock.adjust("300 millis");
  yield* Effect.scoped(
    Effect.gen(function* () {
      const claimed = yield* queue.claim({
        orgId: ctx.orgId,
        agentId: sales,
        wakeupId,
        model: "gpt-5.1",
      });
      assert.lengthOf(claimed, 1);
      if (end.visible)
        yield* ctx.sql`INSERT INTO kin_lead_tool_calls (org_id, wakeup_id, call_key, request_hash)
          VALUES (${ctx.orgId}, ${wakeupId}, 'kin_draft:1', 'draft')`;
      yield* queue.finish({
        orgId: ctx.orgId,
        wakeupId,
        status: "failed",
        ...(end.final ? { final: true } : {}),
      });
    }),
  );
});
const tapEventId = (ctx: Ctx, card: Card) =>
  ctx.sql<{ eventId: KinEventId }>`SELECT event_id AS "eventId" FROM kin_lead_deliveries
    WHERE org_id = ${ctx.orgId} AND widget_id = ${card.widgetId} ORDER BY created_at, event_id`.pipe(
    Effect.map((rows) => rows.map((row) => row.eventId)),
  );
const closedOnGiveNotice = [{ closed: 1, answer: "option-2", awaiting: "[]" }];

it.effect("a Give notice tap whose turn is still running at its deadline waits for it", () =>
  run((ctx) =>
    Effect.gen(function* () {
      const card = yield* noticeCardForZoya(ctx);
      const worker = yield* startTapWorker(ctx);
      yield* worker.drain(yield* tap(ctx, zoyaId, card, "Give notice"));
      const queue = yield* KinEventQueue;
      const wakeupId = KinWakeupId.make("01KAZJ405NE9CCR3QZ4Q22M1C1");
      yield* TestClock.adjust("300 millis");
      yield* Effect.scoped(
        Effect.gen(function* () {
          assert.lengthOf(
            yield* queue.claim({ orgId: ctx.orgId, agentId: sales, wakeupId, model: "gpt-5.1" }),
            1,
          );
          yield* TestClock.adjust("2 hours");
          yield* worker.delivery.settle(ctx.orgId);
          assert.deepStrictEqual(yield* cardAnswer(ctx, card), closedOnGiveNotice);
          assert.deepStrictEqual(yield* deliveriesFor(ctx, card), [
            { kind: "card_tap", status: "pending", state: "claimed" },
          ]);
          yield* queue.finish({ orgId: ctx.orgId, wakeupId, status: "completed" });
        }),
      );
      yield* worker.delivery.settle(ctx.orgId);
      assert.deepStrictEqual(yield* cardAnswer(ctx, card), closedOnGiveNotice);
      assert.deepStrictEqual(yield* deliveriesFor(ctx, card), [
        { kind: "card_tap", status: "delivered", state: "done" },
      ]);
      assert.deepStrictEqual(yield* noticesTo(ctx, zoyaId, sales), []);
    }),
  ),
);

it.effect("a Give notice tap whose turn acted and then failed keeps its answer", () =>
  run((ctx) =>
    Effect.gen(function* () {
      const card = yield* noticeCardForZoya(ctx);
      const worker = yield* startTapWorker(ctx);
      yield* worker.drain(yield* tap(ctx, zoyaId, card, "Give notice"));
      const wakeupId = KinWakeupId.make("01KAZJ405NE9CCR3QZ4Q22M1C2");
      yield* claimTap(ctx, wakeupId, { visible: true });
      yield* worker.delivery.settle(ctx.orgId);
      yield* worker.delivery.settle(ctx.orgId);
      assert.deepStrictEqual(yield* cardAnswer(ctx, card), closedOnGiveNotice);
      assert.deepStrictEqual(yield* noticesTo(ctx, zoyaId, sales), []);
      assert.deepStrictEqual(yield* deliveriesFor(ctx, card), [
        { kind: "card_tap", status: "delivered", state: "failed" },
      ]);
    }),
  ),
);

it.effect("a failed Give notice tap given back is never run later by a retry", () =>
  run((ctx) =>
    Effect.gen(function* () {
      const card = yield* noticeCardForZoya(ctx);
      const worker = yield* startTapWorker(ctx);
      yield* worker.drain(yield* tap(ctx, zoyaId, card, "Give notice"));
      const wakeupId = KinWakeupId.make("01KAZJ405NE9CCR3QZ4Q22M1C3");
      yield* claimTap(ctx, wakeupId, { visible: false, final: true });
      yield* worker.delivery.settle(ctx.orgId);
      assert.deepStrictEqual(yield* cardAnswer(ctx, card), openForZoya);
      const queue = yield* KinEventQueue;
      // A trouble's release and the owner's Try again both requeue held events this way.
      assert.strictEqual(yield* queue.wake(ctx.orgId, yield* tapEventId(ctx, card)), 0);
      assert.deepStrictEqual(yield* queue.readyLeads(ctx.orgId), []);
      assert.deepStrictEqual(yield* deliveriesFor(ctx, card), [
        { kind: "card_tap", status: "fallback", state: "expired" },
      ]);
    }),
  ),
);

const reopenByHand = (ctx: Ctx, card: Card) =>
  Effect.gen(function* () {
    // Stands for any way the card opened again for Zoya before the first turn ran.
    yield* ctx.sql`UPDATE kin_widgets SET closed_at = NULL, revision = revision + 1,
        state_json = json_set(state_json, '$.answer', json('null')), awaiting_json = '["zoya"]'
      WHERE org_id = ${ctx.orgId} AND widget_id = ${card.widgetId}`;
    const [stored] = yield* ctx.sql<{ revision: number }>`SELECT revision FROM kin_widgets
      WHERE org_id = ${ctx.orgId} AND widget_id = ${card.widgetId}`;
    return yield* ctx.chats.act(ctx.person(zoyaId), {
      widgetId: card.widgetId,
      revision: stored!.revision,
      actionId: "choose",
      value: "option-2",
      clientActionId: `${card.widgetId}:second-notice`,
    });
  });

it.effect("a first tap first heard after a second tap answered the card wakes nobody", () =>
  run((ctx) =>
    Effect.gen(function* () {
      const card = yield* noticeCardForZoya(ctx);
      const first = yield* tap(ctx, zoyaId, card, "Give notice");
      const second = yield* reopenByHand(ctx, card);
      const worker = yield* startTapWorker(ctx);
      const hub = Context.get(ctx.services, KinChatHub);
      for (const message of [second, first])
        yield* hub.publish({ type: "message.posted", orgId: ctx.orgId, message });
      yield* worker.drain(first);
      assert.deepStrictEqual(yield* deliveriesFor(ctx, card), [
        { kind: "card_tap", status: "pending", state: "queued" },
      ]);
    }),
  ),
);

it.effect("a budget-deferred Give notice tap does not run at the reset, even before a sweep", () =>
  run((ctx) =>
    Effect.gen(function* () {
      const card = yield* noticeCardForZoya(ctx);
      const worker = yield* startTapWorker(ctx);
      yield* worker.drain(yield* tap(ctx, zoyaId, card, "Give notice"));
      const wakeupId = KinWakeupId.make("01KAZJ405NE9CCR3QZ4Q22M1C4");
      const queue = yield* KinEventQueue;
      yield* TestClock.adjust("300 millis");
      yield* Effect.scoped(
        Effect.gen(function* () {
          const claimed = yield* queue.claim({
            orgId: ctx.orgId,
            agentId: sales,
            wakeupId,
            model: "gpt-5.1",
          });
          yield* (yield* KinBudget).defer({
            orgId: ctx.orgId,
            agentId: sales,
            wakeupId,
            events: claimed,
            heldBy: "teammates",
            nextReset: NOW + DAY,
          });
        }),
      );
      yield* queue.reconsiderBudget(ctx.orgId);
      yield* TestClock.adjust("1 day");
      assert.deepStrictEqual(yield* queue.readyLeads(ctx.orgId), []);
      yield* worker.delivery.settle(ctx.orgId);
      assert.deepStrictEqual(yield* cardAnswer(ctx, card), openForZoya);
    }),
  ),
);

it.effect("a late fallback for a first tap leaves the card a second tap answered alone", () =>
  run((ctx) =>
    Effect.gen(function* () {
      const card = yield* noticeCardForZoya(ctx);
      const worker = yield* startTapWorker(ctx);
      yield* worker.drain(yield* tap(ctx, zoyaId, card, "Give notice"));
      yield* TestClock.adjust("30 minutes");
      yield* worker.drain(yield* reopenByHand(ctx, card));
      yield* TestClock.adjust("31 minutes");
      yield* worker.delivery.settle(ctx.orgId);
      assert.deepStrictEqual(yield* cardAnswer(ctx, card), closedOnGiveNotice);
      assert.deepStrictEqual(yield* noticesTo(ctx, zoyaId, sales), []);
      assert.deepStrictEqual(yield* deliveriesFor(ctx, card), [
        { kind: "card_tap", status: "fallback", state: "expired" },
        { kind: "card_tap", status: "pending", state: "queued" },
      ]);
    }),
  ),
);

it.effect("a Give notice tap to an agent retired before it was queued gives the card back", () =>
  run((ctx) =>
    Effect.gen(function* () {
      const card = yield* noticeCardForZoya(ctx);
      const worker = yield* startTapWorker(ctx);
      yield* ctx.sql`UPDATE kin_agents SET retired_at = ${stamp}
        WHERE org_id = ${ctx.orgId} AND agent_id = ${sales}`;
      yield* worker.drain(yield* tap(ctx, zoyaId, card, "Give notice"));
      assert.deepStrictEqual(yield* cardAnswer(ctx, card), openForZoya);
      assert.deepStrictEqual(yield* noticesTo(ctx, zoyaId, sales), [
        "Sales didn't get to your “Give notice” this time. Nothing was done, and the card takes your tap again.",
      ]);
      assert.deepStrictEqual(yield* (yield* KinEventQueue).readyLeads(ctx.orgId), []);
    }),
  ),
);

it.effect("only a plain tap on a fact card's own answer counts as a fact-card tap", () =>
  run((ctx) =>
    Effect.gen(function* () {
      const card = yield* noticeCardForZoya(ctx);
      const tapped = yield* tap(ctx, zoyaId, card, "Give notice");
      assert.isDefined(yield* plainFactCardTap(ctx.orgId, tapped));
      const body = (actionId: string, value: string, widgetId: string = card.widgetId) =>
        JSON.stringify({ widgetId, revision: 1, actionId, value });
      for (const [actionId, value, widgetId] of [
        ["confirm", "option-2", card.widgetId],
        ["undo", "option-2", card.widgetId],
        ["choose", "option-1", card.widgetId],
        ["choose", "option-2", "widget-not-a-fact-card"],
      ] as const)
        assert.isUndefined(
          yield* plainFactCardTap(ctx.orgId, { ...tapped, body: body(actionId, value, widgetId) }),
          `${actionId} ${value} ${widgetId}`,
        );
      const author = tapped.author;
      assert.strictEqual(author._tag, "human");
      if (author._tag === "human")
        assert.isUndefined(
          yield* plainFactCardTap(ctx.orgId, {
            ...tapped,
            author: { ...author, personId: meeraId },
          }),
        );
    }),
  ),
);

it.effect("a planned Let it renew tap records no delivery", () =>
  run((ctx) =>
    Effect.gen(function* () {
      const card = yield* noticeCardForZoya(ctx);
      const worker = yield* startTapWorker(ctx);
      const tapped = yield* tap(ctx, zoyaId, card, "Let it renew");
      yield* worker.drain(tapped);
      assert.deepStrictEqual(yield* deliveriesFor(ctx, card), []);
    }),
  ),
);

it.effect(
  "nobody looks after the client: the owner gets the card; Let it renew is the company's, in the owner's Handled list, and Undo brings it back",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        yield* contract(ctx, { _tag: "agent", agentId: sales });
        yield* TestClock.setTime(NOW);
        yield* tickAt(ctx, NOW);
        const [card, ...more] = yield* noticeCards(ctx);
        assert.deepStrictEqual(more, []);
        assert.strictEqual(card!.who, ctx.owner.personId);
        yield* tap(ctx, ctx.owner.personId, card!, "Let it renew");
        assert.isFalse(yield* noticeOpen(ctx, { _tag: "owner" }, NOW + HOUR));
        const handled = yield* KinPulse.read({
          orgId: ctx.orgId,
          at: NOW + HOUR,
          viewer: { _tag: "owner" },
          includeHandled: true,
          limit: 200,
        });
        const fact = handled.facts.find((one) => one.sense === "notice_due")!;
        assert.strictEqual(fact.handled?.note, "Rhea: let it renew");
        yield* KinPulse.handle({
          orgId: ctx.orgId,
          at: NOW + HOUR,
          viewer: { _tag: "owner" },
          by: ctx.byOwner.actor,
          factKey: fact.key,
          action: "undo",
        });
        assert.isTrue(yield* noticeOpen(ctx, { _tag: "owner" }, NOW + HOUR));
      }),
    ),
);

it.effect(
  "a project the teammate who looks after the client isn't on goes to the owner, whose Give notice tells nobody else and, with no mailbox, says what is missing",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        const { project } = yield* contract(
          ctx,
          { _tag: "person", personId: zoyaId },
          undefined,
          ctx.byOwner.actor,
        );
        yield* TestClock.setTime(NOW);
        yield* tickAt(ctx, NOW);
        const shown = yield* noticeCards(ctx);
        assert.deepStrictEqual(
          shown.map((card) => card.who),
          [ctx.owner.personId],
        );
        const tapped = yield* tap(ctx, ctx.owner.personId, shown[0]!, "Give notice");
        assert.strictEqual(
          yield* cardTapText(ctx.orgId, tapped),
          `Avalon Flow's own card asked Rhea about Tidewater Freight's contract ${project} (renews Mon 25 Jan, notice due by Thu 26 Nov), and Rhea chose Give notice. That is Rhea's answer to Avalon Flow's question: ask nobody first. No mailbox of Rhea's is connected, so draft no mail. Record nothing on the project and file no task. Then tell Rhea in one short line what is missing.`,
        );
      }),
    ),
);

it.effect("a teammate who can no longer see the project changes nothing with Let it renew", () =>
  run((ctx) =>
    Effect.gen(function* () {
      const { project } = yield* contract(ctx, { _tag: "person", personId: zoyaId });
      yield* TestClock.setTime(NOW);
      yield* tickAt(ctx, NOW);
      const [card] = yield* noticeCards(ctx);
      assert.strictEqual(card!.who, zoyaId);
      yield* ctx.records.update(ctx.orgId, ctx.byOwner, project, { sensitive: true });
      yield* tap(ctx, zoyaId, card!, "Let it renew");
      assert.deepStrictEqual((yield* noticeCards(ctx))[0]!.outcome, {
        title: "Nothing was done",
        text: `You can no longer see ${project}, so nothing was done.`,
      });
      const [fact] = yield* ctx.sql<{ by: string | null }>`SELECT handled_by_id AS by
        FROM kin_pulse_facts WHERE org_id = ${ctx.orgId} AND sense = 'notice_due'`;
      assert.isNull(fact?.by ?? null);
    }),
  ),
);

it.effect(
  "a notice day already passed asks to give notice anyway; its renewal moving closes the card, and a tap after it does nothing",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        // Renews Sun 17 Jan: notice was due by Wed 18 Nov, a week ago.
        const { project } = yield* contract(
          ctx,
          { _tag: "person", personId: zoyaId },
          "2027-01-17",
        );
        yield* TestClock.setTime(NOW);
        yield* tickAt(ctx, NOW);
        const [card] = yield* noticeCards(ctx);
        assert.strictEqual(
          card!.question,
          `Tidewater Freight's contract ${project} renews Sun 17 Jan; notice was due by Wed 18 Nov, 7 days ago. Let it renew, or give notice anyway?`,
        );
        // The notice days change before anyone answers: a tap does nothing, and the pass closes it.
        yield* ctx.sql`UPDATE kin_records SET fields_json = json_set(fields_json, '$.noticeDays', '30')
          WHERE org_id = ${ctx.orgId} AND key = ${project}`;
        yield* tap(ctx, zoyaId, card!, "Let it renew");
        assert.deepStrictEqual((yield* noticeCards(ctx))[0]!.outcome, {
          title: "Nothing was done",
          text: `${project}'s notice day is no longer yours to answer, so nothing was done.`,
        });
        // Set back: a card that did nothing asked nothing, so the next pass asks again.
        yield* ctx.sql`UPDATE kin_records SET fields_json = json_set(fields_json, '$.noticeDays', '60')
          WHERE org_id = ${ctx.orgId} AND key = ${project}`;
        yield* freshDay(ctx);
        yield* tickAt(ctx, NOW + HOUR);
        const open = (yield* noticeCards(ctx)).find((one) => !one.closed)!;
        yield* ctx.sql`UPDATE kin_records SET fields_json = json_set(fields_json, '$.renewsOn', '2028-01-17')
          WHERE org_id = ${ctx.orgId} AND key = ${project}`;
        yield* tickAt(ctx, NOW + 2 * HOUR);
        assert.deepStrictEqual(
          (yield* noticeCards(ctx)).find((one) => one.widgetId === open.widgetId)?.outcome,
          {
            title: "No longer needed",
            text: `${project}'s notice day no longer stands, so this was closed.`,
          },
        );
      }),
    ),
);

/** A card's detail as stored (older clients' lines follow it). */
const detailOf = (ctx: Ctx, card: Card) =>
  ctx.sql<{ detail: string }>`SELECT json_extract(state_json, '$.detail') AS detail
    FROM kin_widgets WHERE org_id = ${ctx.orgId} AND widget_id = ${card.widgetId}`.pipe(
    Effect.map((rows) => rows[0]?.detail ?? ""),
  );

it.effect("a notice card never names a contact its teammate reader can't see", () =>
  run((ctx) =>
    Effect.gen(function* () {
      const { contact } = yield* contract(ctx, { _tag: "person", personId: zoyaId });
      yield* ctx.records.update(ctx.orgId, ctx.byOwner, contact, { sensitive: true });
      // Nobody looks after Harbour Mills: the owner's card names its contact, Priya.
      yield* contract(ctx, { _tag: "agent", agentId: sales }, "2027-01-26", undefined, {
        client: "Harbour Mills",
        contact: "Priya",
        project: "Freight portal",
      });
      yield* TestClock.setTime(NOW);
      yield* tickAt(ctx, NOW);
      const all = yield* noticeCards(ctx);
      const zoyas = all.find((card) => card.who === zoyaId)!;
      const rheas = all.find((card) => card.who === ctx.owner.personId)!;
      assert.match(
        yield* detailOf(ctx, zoyas),
        /^Until you choose, nothing is sent and it renews as agreed\. Give notice and Sales drafts the notice mail to the client for your Confirm\./,
      );
      assert.match(
        yield* detailOf(ctx, rheas),
        /drafts the notice mail to Priya for your Confirm\./,
      );
    }),
  ),
);

/** Rhea has the notice day in hand in Needs attention, as the owner. */
const rheaHandles = (ctx: Ctx, at: number) =>
  Effect.gen(function* () {
    const read = yield* KinPulse.read({
      orgId: ctx.orgId,
      at,
      viewer: { _tag: "owner" },
      limit: 200,
    });
    const fact = read.facts.find((one) => one.sense === "notice_due")!;
    yield* KinPulse.handle({
      orgId: ctx.orgId,
      at,
      viewer: { _tag: "owner" },
      by: ctx.byOwner.actor,
      factKey: fact.key,
      action: "not_a_problem",
      note: "Rhea: keep them",
    });
  });
const handledRow = (ctx: Ctx) =>
  ctx.sql<{ by: string | null; note: string | null }>`SELECT handled_by_id AS by,
      handled_note AS note FROM kin_pulse_facts
    WHERE org_id = ${ctx.orgId} AND sense = 'notice_due'`.pipe(Effect.map((rows) => rows[0]));

it.effect("the owner's own answer stands: a teammate's Let it renew after it writes nothing", () =>
  run((ctx) =>
    Effect.gen(function* () {
      const { project } = yield* contract(ctx, { _tag: "person", personId: zoyaId });
      yield* TestClock.setTime(NOW);
      yield* tickAt(ctx, NOW);
      const [card] = yield* noticeCards(ctx);
      assert.strictEqual(card!.who, zoyaId);
      yield* rheaHandles(ctx, NOW + HOUR);
      yield* tap(ctx, zoyaId, card!, "Let it renew");
      assert.deepStrictEqual(yield* handledRow(ctx), {
        by: ctx.owner.personId,
        note: "Rhea: keep them",
      });
      assert.deepStrictEqual((yield* noticeCards(ctx))[0]!.outcome, {
        title: "Nothing was done",
        text: `${project}'s notice day is already in hand, so nothing was done.`,
      });
    }),
  ),
);

it.effect("a teammate's open notice card closes once the owner has the notice day in hand", () =>
  run((ctx) =>
    Effect.gen(function* () {
      const { project } = yield* contract(ctx, { _tag: "person", personId: zoyaId });
      yield* TestClock.setTime(NOW);
      yield* tickAt(ctx, NOW);
      yield* rheaHandles(ctx, NOW + HOUR);
      yield* tickAt(ctx, NOW + 2 * HOUR);
      const [card] = yield* noticeCards(ctx);
      assert.isTrue(card!.closed);
      assert.deepStrictEqual(card!.outcome, {
        title: "No longer needed",
        text: `${project}'s notice day is already in hand, so this was closed.`,
      });
      // Closed, so Give notice can no longer wake anyone.
      const refused = yield* tap(ctx, zoyaId, card!, "Give notice").pipe(
        Effect.flip,
        Effect.map((error) => (isChatError(error) ? error.reason : "not a refusal")),
      );
      assert.notStrictEqual(refused, "not a refusal");
    }),
  ),
);

/** Zoya's nudge of `day` already spent, by the Chief of staff in Zoya's chat with it. */
const spendZoyasNudge = (ctx: Ctx, day: string, at: number) =>
  Effect.gen(function* () {
    const chat = yield* ctx.chats.createDirect(ctx.person(zoyaId), {
      orgId: ctx.orgId,
      agentId: chief,
    });
    yield* ctx.sql`INSERT INTO kin_pulse_nudges (org_id, person_id, day, agent_id, chat_id,
        fact_key, sent_at)
      VALUES (${ctx.orgId}, ${zoyaId}, ${day}, ${chief}, ${chat.chatId}, 'task_late:W-9', ${at})
      ON CONFLICT (org_id, person_id, day) DO NOTHING`;
  });

it.effect(
  "a teammate whose nudge is spent doesn't hold a notice day past its day: on the day the owner gets the card, and the teammate none later",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        // Renews Tue 26 Jan: notice is due by Fri 27 Nov, two days after NOW.
        yield* contract(ctx, { _tag: "person", personId: zoyaId }, "2027-01-26");
        yield* TestClock.setTime(NOW);
        yield* spendZoyasNudge(ctx, "2026-11-25", NOW);
        yield* tickAt(ctx, NOW);
        assert.deepStrictEqual(yield* noticeCards(ctx), []);
        yield* TestClock.setTime(NOW + 2 * DAY);
        yield* spendZoyasNudge(ctx, "2026-11-27", NOW + 2 * DAY);
        yield* tickAt(ctx, NOW + 2 * DAY);
        assert.deepStrictEqual(
          (yield* noticeCards(ctx)).map((card) => card.who),
          [ctx.owner.personId],
        );
        yield* freshDay(ctx);
        yield* TestClock.setTime(NOW + 3 * DAY);
        yield* tickAt(ctx, NOW + 3 * DAY);
        assert.deepStrictEqual(
          (yield* noticeCards(ctx)).map((card) => card.who),
          [ctx.owner.personId],
        );
      }),
    ),
);

it.effect("at most three notice cards to one person a pass: the rest come on the next", () =>
  run((ctx) =>
    Effect.gen(function* () {
      for (const [n, day] of ["25", "26", "27", "28", "29"].entries())
        yield* contract(ctx, { _tag: "agent", agentId: sales }, `2027-01-${day}`, undefined, {
          client: `Client ${n + 1}`,
          contact: `Contact ${n + 1}`,
          project: `Retainer ${n + 1}`,
        });
      yield* TestClock.setTime(NOW);
      yield* tickAt(ctx, NOW);
      assert.lengthOf(yield* noticeCards(ctx), 3);
      yield* tickAt(ctx, NOW + HOUR);
      const all = yield* noticeCards(ctx);
      assert.lengthOf(all, 5);
      assert.isTrue(all.every((card) => card.who === ctx.owner.personId));
    }),
  ),
);

it.effect(
  "the owner's check-in still tells a notice day once beside the owner's card; a teammate's page doesn't repeat one the teammate's card told",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        const mine = yield* contract(ctx, { _tag: "agent", agentId: sales });
        const zoyas = yield* contract(
          ctx,
          { _tag: "person", personId: zoyaId },
          "2027-01-26",
          undefined,
          { client: "Harbour Mills", contact: "Priya", project: "Freight portal" },
        );
        yield* TestClock.setTime(NOW);
        yield* tickAt(ctx, NOW);
        assert.sameMembers(
          (yield* noticeCards(ctx)).map((card) => card.who),
          [ctx.owner.personId, zoyaId],
        );
        const read = yield* KinPulse.read({
          orgId: ctx.orgId,
          at: NOW + HOUR,
          viewer: { _tag: "owner" },
          limit: 200,
        });
        const notice = (project: string) =>
          read.facts.filter((fact) => fact.key.startsWith(`notice_due:${project}:`));
        // As the check-in reads what is untold (`checkIn.ts`): the card's row doesn't count there.
        const forCheckIn = yield* untold({
          orgId: ctx.orgId,
          personId: ctx.owner.personId,
          facts: notice(mine.project),
          at: NOW + HOUR,
          zone: "UTC",
        });
        assert.lengthOf(forCheckIn, 1);
        // As a teammate's page reads it (`personMorning.ts`): the card told it.
        const forPage = yield* untold({
          orgId: ctx.orgId,
          personId: zoyaId,
          facts: notice(zoyas.project),
          at: NOW + HOUR,
          zone: "UTC",
          anyState: true,
        });
        assert.lengthOf(forPage, 0);
      }),
    ),
);
