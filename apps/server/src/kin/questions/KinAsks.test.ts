import { markPrivate, privateTo } from "../connections/privateTurn.ts";
import { askQuestion, askRequest, inAskTurn } from "./askTool.ts";
import { hashedEventId } from "../lead/eventIds.ts";
import { markOutside, outsideStamp, stampEvent, storedStamp } from "../lead/OutsideContent.ts";
import { assert, it } from "@effect/vitest";
import {
  KIN_ASK_SUBMIT_ACTION,
  KIN_CHOICE_DISMISS_ACTION,
  KinChoiceCardState,
  KinAgentId,
  type KinAskId,
  type KinChatId,
  type KinMessageId,
  KinWakeupId,
  type KinWidget,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { turnAudience } from "../lead/Audience.ts";
import { wakeEvent } from "../lead/ChatWake.ts";
import { keySentClientId } from "../chat/keySent.ts";
import { DAY_MS } from "../durations.ts";
import { closeSubject } from "../open/closeSubject.ts";
import { laneFor } from "../reply/replyLane.ts";
import type { CardDraw, PaymentPlan } from "../widgets/cardPlans.ts";
import { askTurnText, inheritAskPrivacy, type KinAsks, openAskLines } from "./KinAsks.ts";

import {
  agentId,
  arjun,
  at,
  askTurn,
  groupId,
  layer,
  meera,
  orgId,
  rhea,
  seed,
  started,
  threadId,
  wakeupId,
  zoya,
} from "./KinAsks.testkit.ts";

const decode = Schema.decodeUnknownSync(KinChoiceCardState);
const tap = (widget: KinWidget, revision = widget.revision) => ({
  widgetId: widget.widgetId,
  revision,
  actionId: "choose",
  value: "option-1",
  clientActionId: `tap:${widget.widgetId}:${revision}`,
});
const draw: CardDraw = {
  agentId,
  wakeupId: "fixture-wake",
  ceiling: "owner",
  people: [rhea.personId],
  askers: [rhea.personId],
};
const payment: PaymentPlan = {
  kind: "record_payment",
  recordId: "invoice",
  key: "INV-1",
  title: "Juniper",
  number: "1",
  client: null,
  seen: "0",
  bankRecordId: "bank",
  bankKey: "BNK-1",
  rev: 1,
  amountMinor: 200,
  currency: "USD",
  day: "2026-11-27",
  withheldMinor: null,
  owedAfterMinor: 0,
  draw,
};
/** A card Kin asks for itself: made by the host, from no asking chat. */
const kinCard = (
  asks: KinAsks["Service"],
  opts: {
    readonly to?: Parameters<KinAsks["Service"]["open"]>[0]["to"];
    readonly about?: ReadonlyArray<string>;
    readonly clientId?: string;
    readonly question?: string;
  } = {},
) =>
  asks.open({
    source: "host",
    orgId,
    agentId,
    to: opts.to ?? zoya.personId,
    about: opts.about ?? ["P-9"],
    clientId: opts.clientId ?? "kin-card",
    render: () => ({
      question: opts.question ?? "Is P-9 still on track?",
      options: [{ label: "Yes" }, { label: "No" }],
    }),
  });

const writer = {
  actor: { _tag: "person", personId: rhea.personId },
  via: "owner",
  askedBy: rhea.personId,
} as const;

it.effect(
  "the ask tool directs the card, closes only its own ask and retries without opening it again",
  () =>
    Effect.gen(function* () {
      const { chat, sql, direct, queue } = yield* seed();
      const lead = yield* askTurn("Move a shipment?", direct.chatId, rhea);
      const call = (input: Parameters<typeof askQuestion>[2]) =>
        inAskTurn(lead, "kin_ask", input, (turn, chatId) => askQuestion(turn, chatId, input));
      const question = "Which shipment should we move to the next available day?";
      const answers = [{ label: "Juniper" }, { label: "Neither" }];
      const args = { to: "Zoya", question, answers };
      const withKey = { ...args, about: ["JUNIPER-1"] };
      const opened = yield* call(withKey);
      assert.deepInclude(opened, {
        to: "Zoya",
        where: "Zoya's chat with you",
        buttons: ["Juniper", "Neither"],
      });
      const card = yield* chat.readAsk([zoya], opened.askId);
      assert.notStrictEqual(card.chatId, direct.chatId);
      const foreign = yield* askQuestion(
        { ...lead, agentId: KinAgentId.make("other-agent") },
        direct.chatId,
        { close: "JUNIPER-1" },
      ).pipe(Effect.flip);
      assert.notInclude(foreign.message, opened.askId);
      assert.isNull((yield* chat.readAsk([zoya], opened.askId)).widget.closedAt);
      assert.strictEqual((yield* call({ close: "JUNIPER-1" })).askId, opened.askId);
      const retried = yield* call(withKey);
      assert.strictEqual(retried.askId, opened.askId);
      assert.match(retried.note, /^Already asked, unchanged:/);
      assert.isNotNull((yield* chat.readAsk([zoya], opened.askId)).widget.closedAt);
      const another = yield* call(args);
      assert.notStrictEqual(another.askId, opened.askId);
      assert.strictEqual((yield* call({ close: question })).askId, another.askId);
      assert.strictEqual(
        (yield* call({ ...args, action: { kind: "record_payment", target: "BNK-1" } }).pipe(
          Effect.flip,
        )).message,
        "Money goes through money_propose.",
      );
      assert.match(
        (yield* call({ ...args, default: "Juniper" }).pipe(Effect.flip)).message,
        /^There's no default:/,
      );
      const sameQuestion = {
        ...args,
        to: "Rhea",
        other: true as const,
        answers: [...answers, { label: "The first" }, { label: "The second" }],
      };
      yield* markOutside(lead, "mail:test");
      yield* markPrivate(lead, rhea.personId);
      assert.strictEqual(
        (yield* call({ ...args, question: "Another question?" }).pipe(Effect.flip)).message,
        "This turn read outside text, so it can only ask Rhea here.",
      );
      const here = yield* call(sameQuestion);
      assert.lengthOf(here.buttons, 5);
      const hereCard = yield* chat.readAsk([rhea], here.askId);
      assert.strictEqual(hereCard.chatId, direct.chatId);
      const stamp = yield* outsideStamp(lead);
      assert.isDefined(stamp);
      yield* chat.act(rhea, tap(hereCard.widget));
      const [event] = yield* sql<{
        id: string;
      }>`SELECT event_id AS id FROM kin_events WHERE dedupe_key = ${"ask:" + here.askId + ":answered"}`;
      assert.strictEqual(yield* storedStamp(orgId, event!.id), stamp);
      const next = { orgId, wakeupId: KinWakeupId.make("after-ask") };
      yield* inheritAskPrivacy(next, [event!.id]);
      assert.strictEqual(yield* privateTo(next), rhea.personId);

      const fill = yield* call({
        question: "Fill in the shipment code?",
        fill: [{ label: "Shipment code" }],
      });
      const fillCard = decode((yield* chat.readAsk([rhea], fill.askId)).widget.state);
      assert.deepInclude(fillCard.options[0], { label: "Answer in the chat" });
      const noValues = yield* chat
        .act(rhea, tap((yield* chat.readAsk([rhea], fill.askId)).widget))
        .pipe(Effect.flip);
      assert.strictEqual(noValues.message, "Fill in the fields, or reply in this chat.");
      const close = { close: fill.askId, answer: "Juniper morning" };
      // Her words answer it in a turn of hers, never in this one that read outside text.
      assert.strictEqual(
        (yield* call(close).pipe(Effect.flip)).message,
        "This turn read outside text, so it can't take an answer from words: leave the card for them to tap.",
      );
      assert.isNull((yield* chat.readAsk([rhea], fill.askId)).widget.closedAt);
      yield* queue.finish({ orgId, wakeupId: lead.wakeupId, status: "completed" });
      const herTurn = yield* askTurn(close.answer, direct.chatId, rhea);
      const closeInHers = inAskTurn(herTurn, "kin_ask", close, (turn, chatId) =>
        askQuestion(turn, chatId, close),
      );
      const say = (body: string, extra: { replyTo?: KinMessageId; clientMessageId?: string }) =>
        chat.send(rhea, { chatId: direct.chatId, body, clientMessageId: body, ...extra });
      // Her latest line replies to another card: no older line of hers stands in for it.
      yield* say("Thanks for the move.", { replyTo: hereCard.widget.messageId });
      assert.strictEqual((yield* closeInHers.pipe(Effect.flip)).reason, "not_allowed");
      // Her coding agent's send under her name is never her answer.
      yield* say(close.answer, { clientMessageId: keySentClientId("rhea-session", "r1") });
      assert.strictEqual((yield* closeInHers.pipe(Effect.flip)).reason, "not_allowed");
      assert.isNull((yield* chat.readAsk([rhea], fill.askId)).widget.closedAt);
      yield* say(close.answer, { clientMessageId: "answer-in-words" });
      assert.strictEqual((yield* closeInHers).askId, fill.askId);
    }).pipe(Effect.provide(layer)),
);

it.effect("in a task's turn, asking Rhea leaves Meera's separate ask open", () =>
  Effect.gen(function* () {
    const { chat, sql, direct, records } = yield* seed();
    const lead = yield* askTurn("Plan the Juniper move", direct.chatId, rhea);
    const { row: task } = yield* records.create(
      orgId,
      { actor: { _tag: "person", personId: rhea.personId }, via: "owner", askedBy: rhea.personId },
      {
        title: "Plan the Juniper move",
        originKey: "probe-task",
        owner: { _tag: "agent", agentId: KinAgentId.make(agentId) },
      },
    );
    // The turn touched its own task, as a task's turn does.
    yield* sql`INSERT INTO kin_events (event_id, org_id, agent_id, tag, priority, json,
        received_at, queued_at, state, wakeup_id)
      VALUES ('probe-changed', ${orgId}, ${agentId}, 'record.changed', 'P2',
        ${JSON.stringify({ recordId: task.recordId, reason: "updated" })},
        ${started}, ${started}, 'claimed', ${lead.wakeupId})`;
    const call = (input: Parameters<typeof askQuestion>[2]) =>
      inAskTurn(lead, "kin_ask", input, (turn, chatId) => askQuestion(turn, chatId, input));
    const toMeera = yield* call({
      to: "Meera",
      question: "Which day can the Juniper van load?",
      answers: [{ label: "Monday" }, { label: "Tuesday" }],
    });
    const toRhea = yield* call({
      to: "Rhea",
      question: "Is the cold room free on Monday?",
      answers: [{ label: "Yes" }, { label: "No" }],
    });
    const toZoya = yield* call({
      to: "Zoya",
      question: "When does the loading bay open?",
      answers: [{ label: "Morning" }, { label: "Afternoon" }],
    });
    assert.isNull((yield* chat.readAsk([zoya], toZoya.askId)).widget.closedAt);
    assert.deepStrictEqual(
      yield* sql`SELECT about_json AS about FROM kin_asks
        WHERE org_id = ${orgId} AND ask_id = ${toRhea.askId}`,
      [{ about: JSON.stringify([task.key]) }],
    );
    const meeraCard = decode((yield* chat.readAsk([meera], toMeera.askId)).widget.state);
    assert.isUndefined(meeraCard.outcome, JSON.stringify(meeraCard.outcome));
  }).pipe(Effect.provide(layer)),
);

it.effect("a confined ask replaces only a card in its own chat, as if no other existed", () =>
  Effect.gen(function* () {
    const { chat, direct } = yield* seed();
    const lead = yield* askTurn("Plan the Juniper move", direct.chatId, rhea);
    const call = (input: Parameters<typeof askQuestion>[2]) =>
      inAskTurn(lead, "kin_ask", input, (turn, chatId) => askQuestion(turn, chatId, input));
    const answers = [{ label: "Yes" }, { label: "No" }];
    const away = yield* call({
      to: "Meera",
      question: "Is the van ready?",
      answers,
      about: ["JUNIPER-1"],
    });
    const here = yield* call({
      question: "Is the loading bay ready?",
      answers,
      about: ["JUNIPER-2"],
    });
    yield* markOutside(lead, "connection:mail");
    // Closing it by key or by its exact question gets what an unknown ask gets, and changes nothing.
    const unknown = yield* Effect.flip(call({ close: "NOPE-9" }));
    for (const close of ["JUNIPER-1", "Is the van ready?"]) {
      const refused = yield* Effect.flip(call({ close }));
      assert.deepStrictEqual([refused.reason, refused.message], [unknown.reason, unknown.message]);
    }
    assert.isNull((yield* chat.readAsk([meera], away.askId)).widget.closedAt);
    // Meera's card about JUNIPER-1 is in a chat this turn can't read: it neither refuses the ask
    // nor is replaced. The card here about JUNIPER-2 is.
    const confirmed = yield* call({
      question: "Is the Juniper move confirmed?",
      answers,
      about: ["JUNIPER-1", "JUNIPER-2"],
    });
    assert.isNull((yield* chat.readAsk([meera], away.askId)).widget.closedAt);
    const oldCard = decode((yield* chat.readAsk([rhea], here.askId)).widget.state);
    assert.strictEqual(
      oldCard.replacedBy?.widgetId,
      (yield* chat.readAsk([rhea], confirmed.askId)).widget.widgetId,
    );
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "posts in Zoya's own chat, only references it in the asking chat and refuses other members",
  () =>
    Effect.gen(function* () {
      const { chat, asks, open, queue, sql } = yield* seed();
      const live = yield* Stream.toQueue(chat.subscribe([arjun], { chatId: groupId }), {
        capacity: "unbounded",
      });
      assert.strictEqual((yield* Queue.take(live))._tag, "backlog");
      const result = yield* open({
        options: [{ label: "Juniper" }],
        blocks: {
          v: 1,
          show: [],
          ask: [{ type: "words", id: "notes", label: "Notes", fallback: "Notes" }],
          buttons: [{ id: "submit", label: "Juniper", does: "submit" }],
        },
      });
      const { widget, chatId } = yield* chat.readAsk([zoya], result.askId);
      assert.notStrictEqual(chatId, groupId);
      const state = decode(widget.state);
      assert.deepStrictEqual(state.addressedTo, { kind: "person", personId: zoya.personId });
      assert.deepStrictEqual(result.buttons, ["Juniper", "Reply in words"]);
      assert.deepStrictEqual(
        (yield* asks.waiting(zoya)).map((one) => [one.askId, one.widgetId, one.reason]),
        [[result.askId, widget.widgetId, "question"]],
      );
      const history = yield* chat.history([arjun], { chatId: groupId, beforeSeq: 100, limit: 20 });
      assert.lengthOf(history.messages, 1);
      const [line] = history.messages;
      assert.deepStrictEqual(line?.askRef, { askId: result.askId, personId: zoya.personId });
      assert.strictEqual(
        line?.body,
        "Finance asked Zoya a question. The card is in Zoya's chat with Finance.",
      );
      assert.lengthOf(history.widgets, 0);
      const posted = yield* Queue.take(live);
      assert.strictEqual(posted._tag, "message");
      if (posted._tag !== "message") return;
      assert.deepStrictEqual(posted.message, line);
      const groupRead = yield* chat.read(
        { _tag: "agent", orgId, agentId, threadId, ownerPersonId: rhea.personId, hostPosted: true },
        { chatId: groupId },
      );
      assert.deepStrictEqual(
        groupRead.map((msg) => msg.body),
        [line?.body],
      );
      for (const viewer of [arjun, rhea])
        assert.propertyVal(
          yield* Effect.flip(chat.readAsk([viewer], result.askId)),
          "reason",
          "not_found",
        );
      assert.propertyVal(yield* Effect.flip(chat.act([arjun], tap(widget))), "reason", "not_found");
      const answer = {
        ...tap(widget),
        actionId: KIN_ASK_SUBMIT_ACTION,
        value: { button: "submit", words: "Keep the west bay free." },
      };
      // A new confined open cannot cross lanes; fixture the durable stamps to check both deliveries.
      const stamp = "connection:mail";
      yield* stampEvent(orgId, `ask-source:${result.askId}`, stamp);
      yield* stampEvent(orgId, `ask-private:${result.askId}`, zoya.personId);
      const first = yield* chat.act([zoya], answer);
      assert.propertyVal(JSON.parse(first.body), "answer", "Keep the west bay free.");
      // Zoya's card says who hears of it and keeps her words; the group's line says only that.
      const settled = decode((yield* chat.readAsk([zoya], result.askId)).widget.state);
      assert.strictEqual(settled.toldTo, "Team chat");
      assert.strictEqual(settled.answerWords, "Keep the west bay free.");
      const ended = { ending: "answered" as const, at };
      const changed = yield* Queue.take(live);
      assert.deepStrictEqual(changed._tag === "message" && changed.message.askRef, {
        askId: result.askId,
        personId: zoya.personId,
        ended,
      });
      assert.strictEqual(changed._tag === "message" && changed.message.body, line?.body);
      const outcome = yield* askTurnText({
        orgId,
        agentId,
        askId: result.askId,
        chatId,
        ending: "answered",
      });
      assert.strictEqual(
        outcome,
        `Raised from: Team chat.\nZoya answered "${state.question}": Juniper.\nKeep the west bay free.`,
      );
      const receipt = yield* askTurnText({
        orgId,
        agentId,
        askId: result.askId,
        chatId: groupId,
        ending: "answered",
      });
      assert.strictEqual(receipt, `${result.askId}: the private ask is answered.`);
      assert.isNotNull((yield* chat.readAsk([zoya], result.askId)).widget.closedAt);
      assert.deepStrictEqual(yield* chat.act([zoya], answer), first);
      assert.lengthOf(yield* sql`SELECT 1 FROM kin_messages WHERE kind = 'widget_action'`, 1);
      yield* queue.finish({ orgId, wakeupId, status: "completed" });
      const [ready] = yield* queue.readyLeads(orgId);
      assert.isDefined(ready);
      yield* TestClock.setTime(ready!.readyAt);
      const homeWake = KinWakeupId.make("private-answer");
      const claimed = yield* queue
        .claim({ orgId, agentId, wakeupId: homeWake, model: "test" })
        .pipe(Effect.scoped);
      assert.lengthOf(claimed, 1);
      assert.include(claimed[0], { agentId, chatId, dedupeKey: `ask:${result.askId}:answered` });
      assert.strictEqual(
        Option.getOrThrow(yield* laneFor({ orgId, agentId, wakeupId: homeWake })).chatId,
        chatId,
      );
      assert.isEmpty(yield* queue.readyLeads(orgId));
      const [queued] = yield* sql<{ eventId: string; chatId: KinChatId; receipt: number }>`SELECT
        event_id AS eventId, json_extract(json, '$.chatId') AS chatId,
        json_extract(json, '$.subject.receipt') AS receipt
        FROM kin_events WHERE state = 'queued' AND tag = 'deferral.due'`;
      assert.include(queued, { chatId: groupId, receipt: 1 });
      for (const [id, event] of [
        [homeWake, claimed[0]!.eventId],
        [KinWakeupId.make("after-receipt"), queued!.eventId],
      ] as const) {
        // Both the answer and its passive receipt must be accepted by MemoryWriter.session.
        assert.match(event, /^[a-zA-Z0-9_-]+$/);
        assert.strictEqual(yield* storedStamp(orgId, event), stamp);
        const turn = { orgId, wakeupId: id };
        yield* inheritAskPrivacy(turn, [event]);
        assert.strictEqual(yield* privateTo(turn), zoya.personId);
      }
      const after = yield* chat.read(
        {
          _tag: "agent",
          orgId,
          agentId,
          threadId,
          ownerPersonId: rhea.personId,
          hostPosted: true,
        },
        { chatId: groupId },
      );
      assert.deepStrictEqual(
        after.map((msg) => [msg.body, msg.askRef]),
        groupRead.map((msg) => [msg.body, msg.askRef && { ...msg.askRef, ended }]),
      );
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "retries a request in any state without making another card and caps the sixth open ask",
  () =>
    Effect.gen(function* () {
      const { open, asks, sql } = yield* seed();
      const first = yield* open();
      assert.deepStrictEqual(yield* open(), { ...first, retry: true });
      assert.strictEqual(yield* asks.withdraw({ orgId, agentId, askId: first.askId }), 1);
      assert.deepStrictEqual(yield* open(), { ...first, retry: true });
      assert.lengthOf(yield* sql`SELECT 1 FROM kin_widgets`, 1);
      assert.lengthOf(yield* sql`SELECT 1 FROM kin_asks`, 1);
      const changedQuestion = yield* open({ question: "Which invoice is open?" });
      const changedRecipient = yield* open({ to: arjun.personId });
      assert.strictEqual(
        new Set([first.askId, changedQuestion.askId, changedRecipient.askId]).size,
        3,
      );
      const pay = (amountMinor: number) =>
        open({
          clientId: "payment",
          to: { level: "owner" },
          plans: [
            { plan: { ...payment, amountMinor }, label: "Record payment", line: "Record it" },
          ],
        });
      const told = (detail: string) => open({ clientId: "detail", to: arjun.personId, detail });
      assert.notStrictEqual((yield* pay(200)).askId, (yield* pay(300)).askId);
      assert.notStrictEqual((yield* told("Juniper first")).askId, (yield* told("Neither")).askId);
      for (const clientId of ["a", "b", "c", "d"]) yield* open({ clientId });
      assert.match(
        (yield* Effect.flip(open({ clientId: "sixth" }))).message,
        /Zoya already has 5 open questions/,
      );
      assert.lengthOf(yield* asks.waiting(zoya), 5);
    }).pipe(Effect.provide(layer)),
);

it.effect("an ask to Rhea at 23:00 posts its card now, and says she is off with no time", () =>
  Effect.gen(function* () {
    const { open, asks, chat, direct, sql } = yield* seed();
    // Rhea keeps the company's clock, and her quiet hours are 21:00 to 08:00.
    yield* sql`INSERT INTO kin_trigger_settings (org_id, time_zone, morning_brief,
          evening_summary, dream, full_rebuild_weekday, owner_check_weekday, owner_check,
          quiet_hours_json)
        VALUES (${orgId}, 'Etc/UTC', '08:00', '18:00', '03:00', 0, 1, '09:00',
          '{"from":"22:00","to":"07:00"}')`;
    yield* sql`UPDATE kin_people SET quiet_hours_json = '{"from":"21:00","to":"08:00"}'
        WHERE org_id = ${orgId} AND person_id = ${rhea.personId}`;
    const night = Date.parse("2026-11-27T23:00:00.000Z");
    yield* TestClock.setTime(night);
    const result = yield* open({ to: rhea.personId });
    // Posted quiet while she is off; nothing rings for it later. No time, to anyone.
    assert.strictEqual(result.state, "posted_while_off");
    assert.notProperty(result, "toldAt");
    assert.notProperty(result, "told");
    // The card is in her chat now, open, saying nothing of when; nothing rings her for it later.
    const { widget, chatId } = yield* chat.readAsk([rhea], result.askId);
    assert.strictEqual(chatId, direct.chatId);
    assert.isNull(widget.closedAt);
    assert.notNestedProperty(widget.state, "blocks.status");
    assert.lengthOf(yield* sql`SELECT 1 FROM kin_held_posts`, 0);
    const [row] = yield* asks.waiting(rhea);
    assert.include(row, { askId: result.askId, status: "Waiting" });
    assert.notProperty(row, "toldAt");
    // A retry reads the same, marked as one; an ask in her day is simply posted and holds no ring.
    assert.deepStrictEqual(yield* open({ to: rhea.personId }), { ...result, retry: true });
    yield* TestClock.setTime(Date.parse("2026-11-28T12:00:00.000Z"));
    const day = yield* open({ to: rhea.personId, clientId: "daytime" });
    assert.strictEqual(day.state, "posted");
    // Zoya, away until the 10th: her ask's day and end count from when it was asked, as any.
    yield* sql`UPDATE kin_people SET away_until = '2026-12-10'
        WHERE org_id = ${orgId} AND person_id = ${zoya.personId}`;
    const asked = Date.parse("2026-11-28T12:00:00.000Z");
    const away = yield* open({ clientId: "away" });
    assert.strictEqual(away.state, "posted_while_off");
    const [days] = yield* sql<{ dueAt: number; expiresAt: number }>`SELECT due_at AS "dueAt",
          expires_at AS "expiresAt" FROM kin_asks WHERE ask_id = ${away.askId}`;
    assert.isBelow(days!.dueAt, asked + 4 * DAY_MS);
    assert.strictEqual(days!.expiresAt, days!.dueAt + 7 * DAY_MS);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "an answer that arrives while the asker's agent is at its turn limit is kept, and wakes it once when it can run",
  () =>
    Effect.gen(function* () {
      const { open, chat, queue, sql } = yield* seed();
      const result = yield* open();
      const { widget, chatId } = yield* chat.readAsk([zoya], result.askId);
      // Zoya answers while the asking turn still runs: Finance can't take another turn yet.
      const tapped = yield* chat.act([zoya], tap(widget));
      // The tap carries the chosen label, so the chat list's preview reads her answer.
      assert.propertyVal(JSON.parse(tapped.body), "answer", "Juniper");
      assert.notProperty(JSON.parse(tapped.body), "text");
      const outcome = sql<{ state: string; wakeupId: string | null }>`SELECT state,
          wakeup_id AS "wakeupId" FROM kin_events
        WHERE org_id = ${orgId} AND dedupe_key = ${`ask:${result.askId}:answered`}`;
      assert.deepStrictEqual(yield* outcome, [{ state: "queued", wakeupId: null }]);
      assert.isEmpty(
        yield* queue
          .steer({ orgId, agentId, wakeupId })
          .pipe(Effect.map((events) => events.filter((one) => one.dedupeKey !== null))),
      );
      // Kept, it wakes Finance once the turn ends, in the card's chat, and only once.
      yield* queue.finish({ orgId, wakeupId, status: "completed" });
      const [ready] = yield* queue.readyLeads(orgId);
      yield* TestClock.setTime(ready!.readyAt);
      const woke = KinWakeupId.make("after-the-limit");
      const claimed = yield* queue
        .claim({ orgId, agentId, wakeupId: woke, model: "test" })
        .pipe(Effect.scoped);
      assert.deepStrictEqual(
        claimed.map((one) => [one.dedupeKey, one._tag === "deferral.due" ? one.chatId : null]),
        [[`ask:${result.askId}:answered`, chatId]],
      );
      yield* queue.finish({ orgId, wakeupId: woke, status: "completed" });
      assert.deepStrictEqual(
        (yield* outcome).map((one) => one.state),
        ["done"],
      );
      assert.isEmpty(yield* queue.readyLeads(orgId));
    }).pipe(Effect.provide(layer)),
);

it.effect("refuses an agent turn after it reads outside text, even on a retry", () =>
  Effect.gen(function* () {
    const { open, sql, asks } = yield* seed();
    const request = askRequest(
      {
        orgId,
        agentId,
        wakeupId,
        ownerPersonId: rhea.personId,
        threadId,
        startedAt: started,
        _tag: "agent",
      },
      groupId,
      zoya.personId,
      "kin_ask",
      { question: "Which shipment should we move?" },
    );
    const opened = yield* open(request);
    assert.strictEqual((yield* asks.retry(request))?.askId, opened.askId);
    yield* markOutside({ orgId, wakeupId }, "connection:mail");
    assert.match((yield* Effect.flip(asks.retry(request))).message, /outside the company/);
    for (const input of [request, { question: "Outside text arrived here." }])
      assert.match((yield* Effect.flip(open(input))).message, /outside the company/);
    const missingTurn = {
      source: "agent" as const,
      orgId,
      agentId,
      askerChatId: groupId,
      to: zoya.personId,
      clientId: "no-turn",
      about: [],
      question: "Outside text arrived here.",
      options: [{ label: "Yes" }],
    };
    // @ts-expect-error An agent caller must identify the turn whose stamp is checked.
    const refused = asks.open(missingTurn);
    assert.propertyVal(yield* Effect.flip(refused), "reason", "not_allowed");
    assert.lengthOf(yield* sql`SELECT 1 FROM kin_asks`, 1);
  }).pipe(Effect.provide(layer)),
);

it.effect("clearing the asking chat preserves the private ask until the home chat is cleared", () =>
  Effect.gen(function* () {
    const { open, asks, chat, sql } = yield* seed();
    const ask = yield* open();
    const { chatId } = yield* asks.read(ask.askId, [zoya]);
    yield* chat.clear(rhea, { chatId: groupId });
    assert.isNull((yield* asks.read(ask.askId, [zoya])).widget.closedAt);
    yield* chat.clear(zoya, { chatId });
    assert.deepStrictEqual(yield* sql`SELECT ending FROM kin_asks WHERE ask_id = ${ask.askId}`, [
      { ending: "moot" },
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect("retirement moots the ask and removes all its unclaimed outcome rows", () =>
  Effect.gen(function* () {
    const { open, asks, chat, sql } = yield* seed();
    const finished = yield* open();
    const { widget } = yield* asks.read(finished.askId, [zoya]);
    yield* chat.act(zoya, tap(widget));
    const waiting = yield* open({ clientId: "waiting" });
    yield* sql`UPDATE kin_agents SET retired_at = ${at} WHERE org_id = ${orgId} AND agent_id = ${agentId}`;
    assert.strictEqual(yield* asks.moot({ orgId, reason: { kind: "agent_retired", agentId } }), 1);
    assert.isEmpty(yield* sql`SELECT 1 FROM kin_events WHERE dedupe_key LIKE 'ask:%'`);
    assert.deepStrictEqual(
      yield* sql`SELECT ending FROM kin_asks WHERE ask_id = ${waiting.askId}`,
      [{ ending: "moot" }],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "replaces an overlapping ask and records one passive outcome per replacement or withdrawal",
  () =>
    Effect.gen(function* () {
      const { open, asks, chat, events, queue, sql } = yield* seed();
      const first = yield* open({ about: ["W-4"] });
      const newer = yield* open({ about: ["W-4"], question: "Is shipment W-4 ready?" });
      const gone = yield* asks.read(first.askId, [zoya]);
      const live = yield* asks.read(newer.askId, [zoya]);
      assert.strictEqual(decode(gone.widget.state).replacedBy?.widgetId, live.widget.widgetId);
      assert.strictEqual(yield* asks.withdraw({ orgId, agentId, about: "W-4" }), 1);
      assert.lengthOf(yield* asks.waiting(zoya), 0);
      assert.deepStrictEqual(yield* events, [
        { key: `ask:${first.askId}:replaced`, agent: agentId },
        { key: `ask:${newer.askId}:withdrawn`, agent: agentId },
      ]);
      assert.deepStrictEqual(yield* queue.readyLeads(orgId), []);
      yield* queue.finish({ orgId, wakeupId, status: "completed" });
      const message = yield* chat.send(arjun, {
        chatId: groupId,
        body: "What is ready?",
        clientMessageId: "same-lane",
      });
      yield* queue.enqueue(wakeEvent(message, agentId, undefined));
      const [ready] = yield* queue.readyLeads(orgId);
      yield* TestClock.setTime(ready!.readyAt);
      const firstWake = KinWakeupId.make("before-restart");
      const claimed = yield* queue
        .claim({ orgId, agentId, wakeupId: firstWake, model: "test" })
        .pipe(Effect.scoped);
      assert.lengthOf(claimed, 3);
      assert.strictEqual(yield* queue.requeueUnfinished(orgId, firstWake), 3);
      const afterRestart = KinWakeupId.make("after-restart");
      const again = yield* queue
        .claim({ orgId, agentId, wakeupId: afterRestart, model: "test" })
        .pipe(Effect.scoped);
      assert.deepStrictEqual(
        again.map((event) => event.eventId),
        claimed.map((event) => event.eventId),
      );
      yield* queue.finish({ orgId, wakeupId: afterRestart, status: "completed" });
      assert.deepStrictEqual(
        yield* sql`SELECT DISTINCT state FROM kin_events WHERE dedupe_key LIKE 'ask:%'`,
        [{ state: "done" }],
      );
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "wakes once in the card chat at the next working day and expires once seven days later",
  () =>
    Effect.gen(function* () {
      const { open, asks, sql } = yield* seed();
      const first = yield* open();
      const { chatId } = yield* asks.read(first.askId, [zoya]);
      const [saved] = yield* sql<{
        due: number;
        expires: number;
      }>`SELECT due_at AS due, expires_at AS expires FROM kin_asks WHERE ask_id = ${first.askId}`;
      assert.strictEqual(saved?.due, Date.parse("2026-11-30T09:00:00.000Z"));
      assert.strictEqual(saved?.expires, saved!.due + 7 * DAY_MS);
      assert.strictEqual(yield* asks.due(orgId, saved!.due), 1);
      assert.strictEqual(yield* asks.due(orgId, saved!.due + 1), 0);
      assert.isNull((yield* asks.read(first.askId, [zoya])).widget.closedAt);
      const text = (lane: KinChatId, ending: "due" | "expired") =>
        askTurnText({ orgId, agentId, askId: first.askId, chatId: lane, ending });
      assert.match(
        (yield* text(chatId, "due")) ?? "",
        /^Raised from: Team chat\.\nZoya hasn't answered "Which shipment should we move\?".*Decide: wait.*ask again.*or close/,
      );
      assert.strictEqual(
        yield* text(groupId, "due"),
        `${first.askId}: the private ask is still waiting.`,
      );
      assert.strictEqual(yield* asks.expire(orgId, saved!.expires), 1);
      assert.strictEqual(yield* asks.expire(orgId, saved!.expires + 1), 0);
      assert.isNotNull((yield* asks.read(first.askId, [zoya])).widget.closedAt);
      assert.include(
        yield* text(chatId, "expired"),
        '"Which shipment should we move?" ended: expired. Decide: ask again in other words, or leave it closed.',
      );
      assert.strictEqual(
        yield* text(groupId, "expired"),
        `${first.askId}: the private ask is expired.`,
      );
      assert.deepStrictEqual(
        yield* sql`SELECT dedupe_key AS key, json_extract(json, '$.chatId') AS chatId,
        agent_id AS agent FROM kin_events WHERE org_id = ${orgId} ORDER BY rowid`,
        ["due", "expired"].flatMap((ending) => [
          { key: `ask:${first.askId}:${ending}`, chatId, agent: agentId },
          { key: `ask:${first.askId}:${ending}:receipt`, chatId: groupId, agent: agentId },
        ]),
      );
    }).pipe(Effect.provide(layer)),
);

it.effect("a record close moots its ask, but a Done tap answers its own ask atomically", () =>
  Effect.gen(function* () {
    const { open, asks, chat, records, direct, events, sql } = yield* seed();
    const task = (title: string) =>
      records.create(orgId, writer, {
        title,
        originKey: title,
        owner: { _tag: "person", personId: rhea.personId },
      });
    const { row: hand } = yield* task("Close by hand");
    const first = yield* open({ about: [hand.key] });
    yield* records.update(orgId, writer, hand.key, { state: "done" });
    assert.strictEqual(
      decode((yield* asks.read(first.askId, [zoya])).widget.state).outcome?.title,
      "No longer needed",
    );
    const { row: target } = yield* task("Close on card");
    // Host-made, so the host may revise it: a tap on the earlier revision does nothing.
    const taskCard = () => ({
      question: "Which shipment should we move?",
      options: [{ label: "Juniper" }, { label: "Neither" }],
      plans: [
        {
          plan: {
            kind: "done" as const,
            draw,
            recordId: target.recordId,
            key: target.key,
            title: target.title,
            rev: target.rev,
          },
          label: "Done",
          line: "Mark task done",
        },
      ],
    });
    const next = yield* asks.open({
      source: "host",
      orgId,
      agentId,
      askerChatId: direct.chatId,
      to: rhea.personId,
      about: [target.key],
      clientId: "task",
      render: taskCard,
    });
    const { widget: before } = yield* asks.read(next.askId, [rhea]);
    yield* asks.revise({
      orgId,
      askId: next.askId,
      expectedRevision: before.revision,
      render: () => ({ ...taskCard(), detail: "This card has been updated." }),
    });
    const { widget } = yield* asks.read(next.askId, [rhea]);
    assert.propertyVal(yield* Effect.flip(chat.act(rhea, tap(before))), "reason", "widget_changed");
    assert.deepStrictEqual(yield* events, [{ key: `ask:${first.askId}:moot`, agent: agentId }]);
    const recordsBefore = yield* sql`SELECT record_id FROM kin_records ORDER BY record_id`;
    yield* sql`CREATE TEMP TRIGGER refuse_ask_end BEFORE UPDATE OF ending ON kin_asks
      WHEN NEW.ending = 'answered' BEGIN SELECT RAISE(IGNORE); END`;
    assert.propertyVal(yield* Effect.flip(chat.act(rhea, tap(widget))), "reason", "widget_changed");
    assert.isNull((yield* asks.read(next.askId, [rhea])).widget.closedAt);
    assert.deepStrictEqual(yield* events, [{ key: `ask:${first.askId}:moot`, agent: agentId }]);
    yield* sql`DROP TRIGGER refuse_ask_end`;
    yield* chat.act(rhea, tap(widget));
    assert.deepStrictEqual(
      yield* sql`SELECT record_id FROM kin_records ORDER BY record_id`,
      recordsBefore,
    );
    assert.strictEqual(
      (yield* sql<{ state: string }>`SELECT state FROM kin_records WHERE key = ${target.key}`)[0]
        ?.state,
      "done",
    );
    assert.deepStrictEqual(yield* events, [
      { key: `ask:${first.askId}:moot`, agent: agentId },
      { key: `ask:${next.askId}:answered`, agent: agentId },
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "owner-level offers require a live owner tap; a demoted tapper and words cannot answer",
  () =>
    Effect.gen(function* () {
      const { chat, open, asks, sql } = yield* seed();
      const teammate = yield* chat.createDirect(zoya, { orgId, agentId });
      const result = yield* open({
        to: { level: "owner" },
        askerChatId: teammate.chatId,
        plans: [{ plan: payment, label: "Record payment", line: "Record this receipt" }],
      });
      const { widget } = yield* asks.read(result.askId, [meera]);
      assert.deepStrictEqual(decode(widget.state).addressedTo, { kind: "owner_level" });
      assert.propertyVal(
        yield* Effect.flip(
          chat.history([meera], { chatId: widget.chatId, beforeSeq: 99, limit: 10 }),
        ),
        "reason",
        "not_found",
      );
      assert.propertyVal(
        yield* Effect.flip(chat.readAsk([zoya], result.askId)),
        "reason",
        "not_found",
      );
      assert.propertyVal(yield* Effect.flip(chat.act([zoya], tap(widget))), "reason", "not_found");
      yield* sql`UPDATE kin_people SET access = 'member' WHERE person_id = ${meera.personId}`;
      assert.propertyVal(yield* Effect.flip(chat.act([meera], tap(widget))), "reason", "not_found");
      assert.propertyVal(
        yield* Effect.flip(
          asks.answer({
            orgId,
            agentId,
            askId: result.askId,
            personId: rhea.personId,
            button: "option-1",
            via: "words",
            wakeupId: "no-turn",
            words: "Yes",
          }),
        ),
        "reason",
        "not_allowed",
      );
      const outcomeRows = sql<{ key: string; chatId: string; agent: string }>`SELECT
        dedupe_key AS key, json_extract(json, '$.chatId') AS chatId, agent_id AS agent
        FROM kin_events WHERE org_id = ${orgId} AND dedupe_key LIKE 'ask:%' ORDER BY rowid`;
      const laneRows = (askId: string, ending: string) => [
        { key: `ask:${askId}:${ending}`, chatId: widget.chatId, agent: agentId },
        { key: `ask:${askId}:${ending}:receipt`, chatId: teammate.chatId, agent: agentId },
      ];
      assert.isEmpty(yield* outcomeRows);
      assert.deepStrictEqual(
        (yield* chat.history([zoya], {
          chatId: teammate.chatId,
          beforeSeq: 99,
          limit: 10,
        })).messages.map((message) => message.body),
        ["Finance asked the owners a question."],
      );
      yield* sql`UPDATE kin_people SET access = 'co_owner' WHERE person_id = ${meera.personId}`;
      // The underlying records are intentionally absent here. This checks the tap boundary,
      // not whether a valid payment can be recorded (covered by the card action's tests).
      assert.propertyVal(
        yield* Effect.flip(chat.act([meera], tap(widget))),
        "reason",
        "widget_changed",
      );
      assert.deepStrictEqual(yield* outcomeRows, laneRows(result.askId, "stale"));
      const second = yield* open({
        clientId: "next-payment",
        to: { level: "owner" },
        askerChatId: teammate.chatId,
        plans: [{ plan: payment, label: "Record payment", line: "Record this receipt" }],
      });
      const next = (yield* asks.read(second.askId, [meera])).widget;
      assert.include(
        (yield* asks.waiting(meera)).map((row) => row.askId),
        second.askId,
      );
      yield* chat.attachChoiceAnswers(() =>
        Effect.succeed({ title: "Payment recorded", text: "Recorded." }),
      );
      const before = yield* sql`SELECT count(*) AS total FROM kin_chats`;
      const answer = yield* chat.act([meera], tap(next));
      assert.deepStrictEqual(yield* chat.act([meera], tap(next)), answer);
      assert.deepStrictEqual(yield* sql`SELECT count(*) AS total FROM kin_chats`, before);
      assert.isEmpty(yield* sql`SELECT 1 FROM kin_messages WHERE kind = 'widget_action'`);
      assert.deepStrictEqual(
        decode((yield* asks.read(second.askId, [rhea])).widget.state).decidedBy,
        { personId: meera.personId, name: "Meera" },
      );
      assert.propertyVal(
        yield* Effect.flip(chat.act([rhea], tap(next))),
        "reason",
        "widget_changed",
      );
      const turnText = (chatId: KinChatId) =>
        askTurnText({
          orgId,
          agentId,
          askId: second.askId,
          chatId,
          ending: "answered",
        });
      assert.strictEqual(
        yield* turnText(teammate.chatId),
        `${second.askId}: the private ask is answered.`,
      );
      assert.strictEqual(
        yield* turnText(widget.chatId),
        // Raised from Zoya's own chat: the line never names one person's private chat to another.
        `Raised from: another chat.\nMeera answered "Which shipment should we move?": Record payment.\nRecorded.`,
      );
      assert.deepStrictEqual(yield* outcomeRows, [
        ...laneRows(result.askId, "stale"),
        ...laneRows(second.askId, "answered"),
      ]);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "a co-owner's answer to an owner-level ask wakes the agent in its owner's chat as the owner",
  () =>
    Effect.gen(function* () {
      const { chat, open, asks, sql, queue, direct } = yield* seed();
      const teammate = yield* chat.createDirect(zoya, { orgId, agentId });
      const asked = yield* open({
        to: { level: "owner" },
        askerChatId: teammate.chatId,
        plans: [{ plan: payment, label: "Record payment", line: "Record this receipt" }],
      });
      const { widget } = yield* asks.read(asked.askId, [meera]);
      assert.strictEqual(widget.chatId, direct.chatId);
      // Hers to answer, so it sits in her own Waiting on you, and leaves it once answered.
      const list = yield* Stream.toQueue(
        chat
          .subscribeChats([meera], { orgId, acceptWaitsFor: true })
          .pipe(
            Stream.filter(
              (event) =>
                event._tag === "snapshot" ||
                (event._tag === "waiting" && event.item.widgetId === widget.widgetId),
            ),
          ),
        { capacity: "unbounded" },
      );
      const first = yield* Queue.take(list);
      const row =
        first._tag === "snapshot"
          ? first.waiting.find((item) => item.widgetId === widget.widgetId)
          : undefined;
      assert.strictEqual(row?.askId, asked.askId);
      assert.isUndefined(row?.waitsFor);
      yield* chat.attachChoiceAnswers(() =>
        Effect.succeed({ title: "Payment recorded", text: "Recorded." }),
      );
      yield* chat.act([meera], tap(widget));
      const left = yield* Queue.take(list);
      assert.isTrue(left._tag === "waiting" && left.item.resolvedAt !== null);
      yield* sql`UPDATE kin_wakeups SET status = 'completed' WHERE wakeup_id = ${wakeupId}`;
      const [ready] = yield* queue.readyLeads(orgId);
      yield* TestClock.setTime(ready!.readyAt);
      const turn = { orgId, agentId, wakeupId: KinWakeupId.make("answered-turn") };
      const claimed = yield* Effect.scoped(queue.claim({ ...turn, model: "test" }));
      assert.deepStrictEqual(
        claimed.map((event) => ("chatId" in event ? event.chatId : undefined)),
        [direct.chatId],
      );
      assert.strictEqual(yield* turnAudience(turn), "owner_only");
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

const taskTurn = Effect.fn("test.taskTurn")(function* (id: string) {
  const { chat, sql, direct, records } = yield* seed();
  const lead = yield* askTurn(id, direct.chatId, rhea);
  const { row: task } = yield* records.create(orgId, writer, {
    title: id,
    originKey: id,
    owner: { _tag: "agent", agentId: KinAgentId.make(agentId) },
  });
  yield* sql`INSERT INTO kin_events (event_id, org_id, agent_id, tag, priority, json,
      received_at, queued_at, state, wakeup_id)
    VALUES (${id + "-changed"}, ${orgId}, ${agentId}, 'record.changed', 'P2',
      ${JSON.stringify({ recordId: task.recordId, reason: "updated" })},
      ${started}, ${started}, 'claimed', ${lead.wakeupId})`;
  const call = (input: Parameters<typeof askQuestion>[2]) =>
    inAskTurn(lead, "kin_ask", input, (turn, chatId) => askQuestion(turn, chatId, input));
  return { chat, sql, lead, task, call };
});

it.effect("a confined task turn can still ask its own person", () =>
  Effect.gen(function* () {
    const answers = [{ label: "Yes" }, { label: "No" }];
    const { chat, sql, lead, task, call } = yield* taskTurn("probe-a");
    // Rhea dismissed an ask about the van in another agent's chat with her.
    const elsewhere = yield* call({ question: "Is the van booked?", answers, about: ["VAN-2"] });
    yield* chat.act([rhea], {
      ...tap((yield* chat.readAsk([rhea], elsewhere.askId)).widget),
      actionId: KIN_CHOICE_DISMISS_ACTION,
    });
    yield* sql`UPDATE kin_asks SET agent_id = 'another-agent', chat_id = 'another-agents-chat'
      WHERE ask_id = ${elsewhere.askId}`;
    const meeras = yield* call({
      to: "Meera",
      question: "Is the van ready?",
      answers,
      about: [task.key],
    });
    yield* markOutside(lead, "connection:mail");
    const result = yield* call({ question: "Can we load today?", answers }).pipe(Effect.result);
    assert.strictEqual(
      result._tag,
      "Success",
      result._tag === "Failure" ? result.failure.message : "",
    );
    const own = result._tag === "Success" ? result.success.askId : "";
    // Confined, it learns nothing of asks in chats it can't read: Meera's open one about the task
    // neither refuses nor is replaced by its written link, and the dismissal elsewhere gives no date.
    const written = yield* call({ question: "Can we load tomorrow?", answers, about: [task.key] });
    const van = yield* call({ question: "Is the van booked yet?", answers, about: ["VAN-2"] });
    assert.isNull((yield* chat.readAsk([meera], meeras.askId)).widget.closedAt);
    // Each of Rhea's replaced the one before it here, as the task's key is on all three.
    for (const [old, next] of [
      [own, written.askId],
      [written.askId, van.askId],
    ] as const)
      assert.strictEqual(
        decode((yield* chat.readAsk([rhea], old)).widget.state).replacedBy?.widgetId,
        (yield* chat.readAsk([rhea], next)).widget.widgetId,
      );
  }).pipe(Effect.provide(layer)),
);

it.effect("dismissing is an answer, without reasking about the same thing immediately", () =>
  Effect.gen(function* () {
    const { open, asks, chat, events } = yield* seed();
    const first = yield* open({ about: ["W-4"] });
    const { widget } = yield* asks.read(first.askId, [zoya]);
    yield* chat.act([zoya], { ...tap(widget), actionId: KIN_CHOICE_DISMISS_ACTION });
    assert.strictEqual(
      decode((yield* asks.read(first.askId, [zoya])).widget.state).outcome?.text,
      "Dismissed",
    );
    assert.lengthOf(yield* asks.waiting(zoya), 0);
    assert.deepStrictEqual(yield* events, [{ agent: agentId, key: `ask:${first.askId}:answered` }]);
    assert.match(
      (yield* Effect.flip(open({ clientId: "asked-again", about: ["W-4"] }))).message,
      /dismissed/,
    );
    yield* TestClock.adjust("7 days");
    assert.notStrictEqual(
      (yield* open({ clientId: "asked-again", about: ["W-4"] })).askId,
      first.askId,
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("submit stores only fields the card actually solicits", () =>
  Effect.gen(function* () {
    const { chat, open, asks, direct } = yield* seed();
    const first = yield* open({
      askerChatId: direct.chatId,
      to: rhea.personId,
      options: [{ label: "Submit" }],
      blocks: {
        v: 1,
        show: [],
        ask: [{ type: "value", id: "date", label: "Date", fallback: "Date" }],
        buttons: [{ id: "submit", label: "Submit", does: "submit" }],
      },
    });
    const { widget } = yield* asks.read(first.askId, [rhea]);
    const submit = { ...tap(widget), actionId: KIN_ASK_SUBMIT_ACTION };
    assert.propertyVal(
      yield* Effect.flip(
        chat.act([rhea], {
          ...submit,
          value: { button: "submit", values: { injected: "unknown" } },
        }),
      ),
      "reason",
      "invalid_state",
    );
    const filled = yield* chat.act([rhea], {
      ...submit,
      value: { button: "submit", values: { date: "Monday" } },
    });
    assert.propertyVal(JSON.parse(filled.body), "answer", "Monday");
    assert.match(
      (yield* askTurnText({
        orgId,
        agentId,
        askId: first.askId,
        chatId: direct.chatId,
        ending: "answered",
      })) ?? "",
      /date: Monday/,
    );
    assert.isUndefined(
      yield* askTurnText({
        orgId,
        agentId,
        askId: first.askId,
        chatId: groupId,
        ending: "answered",
      }),
    );
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "an already sealed legacy Start closes without starting while deferrals are stopped",
  () =>
    Effect.gen(function* () {
      const { chat, direct, sql } = yield* seed();
      const itemId = "deferral-lumen";
      const dueAt = started - 60_000;
      const legacy = yield* chat.ask(
        { _tag: "agent", orgId, agentId, threadId, ownerPersonId: rhea.personId, hostPosted: true },
        {
          chatId: direct.chatId,
          clientMessageId: "legacy-start",
          question: "Start the Lumen follow-up?",
          options: [{ label: "Start" }, { label: "Wait" }],
        },
      );
      yield* sql`INSERT INTO kin_deferral_runs (org_id, item_id, state, due_at, on_due, snapshot_json, updated_at)
      VALUES (${orgId}, ${itemId}, 'heads_up', ${dueAt}, 'start', '{}', ${started})`;
      const plan = {
        kind: "start",
        itemId,
        dueAt,
        title: "Lumen follow-up",
        chat: null,
        sourceEvent: null,
        draw,
      };
      yield* sql`INSERT INTO kin_card_plans (org_id, chat_id, widget_id, option_id, plan_json, created_at)
      VALUES (${orgId}, ${direct.chatId}, ${legacy.widgetId}, 'option-1', ${JSON.stringify(plan)}, ${started})`;
      yield* chat.act(rhea, tap(legacy));
      const { widgets } = yield* chat.history([rhea], {
        chatId: direct.chatId,
        beforeSeq: 99,
        limit: 10,
      });
      const widget = widgets.find((one) => one.widgetId === legacy.widgetId)!;
      assert.isNotNull(widget.closedAt);
      assert.deepStrictEqual(decode(widget.state).outcome, {
        title: "Nothing was done",
        text: "Avalon Flow's deferred work is stopped, so nothing was done.",
      });
      assert.deepStrictEqual(
        yield* sql`SELECT state FROM kin_deferral_runs WHERE org_id = ${orgId} AND item_id = ${itemId}`,
        [{ state: "heads_up" }],
      );
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "a card Kin asks for itself wakes no agent, and no agent route finds, replaces, closes or answers it",
  () =>
    Effect.gen(function* () {
      const { asks, chat, sql } = yield* seed();
      const told = (askIds: ReadonlyArray<string>) =>
        sql<{ key: string }>`SELECT dedupe_key AS key FROM kin_events
          WHERE org_id = ${orgId} AND dedupe_key LIKE 'ask:%' ORDER BY rowid`.pipe(
          Effect.map((rows) => rows.filter(({ key }) => askIds.includes(key.split(":")[1]!))),
        );
      const card = yield* kinCard(asks);
      const { chatId, widget } = yield* asks.read(card.askId, [zoya]);

      // Finance's turn in Zoya's chat, through kin_ask: by id, key or words the card isn't its own.
      const lead = yield* askTurn("Is P-9 on track?", chatId, zoya);
      const call = (input: Parameters<typeof askQuestion>[2]) =>
        inAskTurn(lead, "kin_ask", input, (turn, here) => askQuestion(turn, here, input));
      for (const close of [card.askId, "P-9", "Is P-9 still on track?"]) {
        assert.strictEqual(
          (yield* call({ close }).pipe(Effect.flip)).message,
          "No open ask of yours matches; use an id from Waiting.",
        );
        assert.strictEqual(
          (yield* call({ close, answer: "Is P-9 on track?" }).pipe(Effect.flip)).message,
          "No open ask of yours matches; use an id from Waiting.",
        );
      }
      // Its own ask on the same key stands beside Kin's card and replaces nothing.
      const own = yield* call({
        to: "Zoya",
        question: "Which day does P-9 ship?",
        answers: [{ label: "Monday" }, { label: "Tuesday" }],
        about: ["P-9"],
      });
      assert.isNull((yield* asks.read(card.askId, [zoya])).widget.closedAt);
      const lines = yield* openAskLines({ orgId, agentId, chatId });
      assert.deepStrictEqual(
        lines.map((line) => line.split(":")[0]),
        [own.askId],
      );

      // Kin's own card waits without ringing; an agent's ask, and the host's for an agent, ring.
      const forAgent = yield* asks.open({
        source: "host",
        orgId,
        agentId,
        askerChatId: chatId,
        to: zoya.personId,
        about: [],
        clientId: "host-for-agent",
        render: () => ({
          question: "Is the P-9 brief still right?",
          options: [{ label: "Yes" }, { label: "No" }],
        }),
      });
      const silentOf = (askId: KinAskId) =>
        Effect.gen(function* () {
          const { widget: posted } = yield* asks.read(askId, [zoya]);
          const [row] = yield* sql<{ silent: number }>`SELECT silent FROM kin_messages
            WHERE org_id = ${orgId} AND message_id = ${posted.messageId}`;
          return row?.silent;
        });
      assert.deepStrictEqual(
        [yield* silentOf(card.askId), yield* silentOf(own.askId), yield* silentOf(forAgent.askId)],
        [1, 0, 0],
      );

      // Due, a tap, a record moot and an expiry: none of them wakes an agent.
      const moot = yield* kinCard(asks, { about: ["P-10"], clientId: "kin-moot" });
      const late = yield* kinCard(asks, { about: ["P-11"], clientId: "kin-late" });
      const [times] = yield* sql<{ due: number; expires: number }>`SELECT due_at AS due,
          expires_at AS expires FROM kin_asks WHERE ask_id = ${late.askId}`;
      assert.isAtLeast(yield* asks.due(orgId, times!.due), 3);
      yield* chat.act(zoya, tap(widget));
      yield* asks.moot({ orgId, reason: { kind: "record", key: "P-10", state: "done" } });
      yield* asks.expire(orgId, times!.expires);
      assert.deepStrictEqual(
        yield* sql<{ id: string; ending: string | null }>`SELECT ask_id AS id, ending
          FROM kin_asks WHERE ask_id IN (${card.askId}, ${moot.askId}, ${late.askId})
          ORDER BY serial`,
        [
          { id: card.askId, ending: "answered" },
          { id: moot.askId, ending: "moot" },
          { id: late.askId, ending: "expired" },
        ],
      );
      assert.deepStrictEqual(yield* told([card.askId, moot.askId, late.askId]), []);
      assert.isNotEmpty(yield* told([own.askId]));
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "a host-made ask may go to the owners with no money plan: Meera answers as herself, Zoya finds nothing, words never answer",
  () =>
    Effect.gen(function* () {
      const { asks, chat, sql } = yield* seed();
      const teammate = yield* chat.createDirect(zoya, { orgId, agentId });
      // Kin's own card to the owners, and one an agent asked from Zoya's chat (a draft review).
      const kin = yield* kinCard(asks, { to: { level: "owner" }, question: "Keep the P-9 quote?" });
      const review = yield* asks.open({
        source: "host",
        orgId,
        agentId,
        askerChatId: teammate.chatId,
        to: { level: "owner" },
        about: [],
        clientId: "review",
        render: () => ({
          question: "Approve Zoya's Tidewater Freight proposal?",
          options: [{ label: "Approve" }, { label: "Changes first" }],
          extras: { draft: "Two shoots, net 30." },
        }),
      });
      for (const askId of [kin.askId, review.askId]) {
        const { widget } = yield* asks.read(askId, [meera]);
        assert.deepStrictEqual(decode(widget.state).addressedTo, { kind: "owner_level" });
        assert.propertyVal(yield* Effect.flip(chat.readAsk([zoya], askId)), "reason", "not_found");
        assert.propertyVal(
          yield* Effect.flip(chat.act([zoya], tap(widget))),
          "reason",
          "not_found",
        );
        assert.propertyVal(
          yield* Effect.flip(
            asks.answer({
              orgId,
              agentId,
              askId,
              personId: rhea.personId,
              button: "words",
              via: "words",
              wakeupId: "no-turn",
              words: "Yes",
            }),
          ),
          "reason",
          "not_allowed",
        );
      }
      assert.deepStrictEqual(
        yield* sql`SELECT ask_id AS "askId", protected FROM kin_asks ORDER BY serial`,
        [
          { askId: kin.askId, protected: 1 },
          { askId: review.askId, protected: 1 },
        ],
      );
      // The asking agent's own words route doesn't find it, in Rhea's own chat with her reply.
      const lead = yield* askTurn(
        "Approve it.",
        (yield* asks.read(review.askId, [rhea])).chatId,
        rhea,
      );
      assert.strictEqual(
        (yield* inAskTurn(lead, "kin_ask", {}, (turn, here) =>
          askQuestion(turn, here, { close: review.askId, answer: "Approve it." }),
        ).pipe(Effect.flip)).message,
        "No open ask of yours matches; use an id from Waiting.",
      );
      const { widget } = yield* asks.read(review.askId, [meera]);
      yield* chat.act([meera], tap(widget));
      const settled = decode((yield* asks.read(review.askId, [rhea])).widget.state);
      assert.deepStrictEqual(settled.decidedBy, { personId: meera.personId, name: "Meera" });
      assert.strictEqual(settled.answer?.personId, meera.personId);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "a host-made card is revised in place: what it shows and what its tap does change together, and a tap on the earlier revision does nothing",
  () =>
    Effect.gen(function* () {
      const { asks, chat, open, records, direct, sql } = yield* seed();
      const task = (title: string) =>
        records.create(orgId, writer, {
          title,
          originKey: title,
          owner: { _tag: "person", personId: rhea.personId },
        });
      const { row: first } = yield* task("Book the Juniper truck");
      const { row: second } = yield* task("Book the Tidewater truck");
      const card = (row: typeof first) => () => ({
        question: `Done with ${row.title}?`,
        options: [{ label: "Done" }, { label: "Not yet" }],
        plans: [
          {
            plan: {
              kind: "done" as const,
              draw,
              recordId: row.recordId,
              key: row.key,
              title: row.title,
              rev: row.rev,
            },
            label: "Done",
            line: `Mark ${row.key} done`,
          },
        ],
      });
      const asked = yield* asks.open({
        source: "host",
        orgId,
        agentId,
        askerChatId: direct.chatId,
        to: rhea.personId,
        about: [],
        clientId: "truck",
        render: card(first),
      });
      const before = (yield* asks.read(asked.askId, [rhea])).widget;
      const revised = yield* asks.revise({
        orgId,
        askId: asked.askId,
        expectedRevision: before.revision,
        render: card(second),
      });
      const after = (yield* asks.read(asked.askId, [rhea])).widget;
      assert.strictEqual(after.widgetId, before.widgetId);
      assert.strictEqual(revised.revision, after.revision);
      assert.strictEqual(decode(after.state).question, `Done with ${second.title}?`);
      assert.strictEqual(decode(after.state).askId, asked.askId);
      assert.deepStrictEqual(
        (yield* sql<{ plan: string }>`SELECT plan_json AS plan FROM kin_card_plans
          WHERE widget_id = ${after.widgetId}`).map(({ plan }) => JSON.parse(plan).key),
        [second.key],
      );
      // A revise from the earlier revision, and a tap on it, change nothing.
      assert.propertyVal(
        yield* Effect.flip(
          asks.revise({
            orgId,
            askId: asked.askId,
            expectedRevision: before.revision,
            render: card(first),
          }),
        ),
        "message",
        "This card changed. Look again.",
      );
      const stale = yield* Effect.flip(chat.act(rhea, tap(before)));
      assert.deepInclude(stale, {
        reason: "widget_changed",
        message: "This card changed. Look again.",
      });
      const state = (key: string) =>
        sql<{ state: string }>`SELECT state FROM kin_records WHERE key = ${key}`.pipe(
          Effect.map((rows) => rows[0]!.state),
        );
      assert.notStrictEqual(yield* state(first.key), "done");
      assert.notStrictEqual(yield* state(second.key), "done");
      // Who may answer stays: a revise that would make it a draft review is refused.
      assert.propertyVal(
        yield* Effect.flip(
          asks.revise({
            orgId,
            askId: asked.askId,
            render: () => ({ ...card(second)(), extras: { draft: "Two shoots." } }),
          }),
        ),
        "reason",
        "invalid_state",
      );
      // An ask's card changes only through its ask.
      assert.propertyVal(
        yield* Effect.flip(
          chat.reviseChoice({
            orgId,
            widgetId: after.widgetId,
            expectedRevision: after.revision,
            state: {
              question: "Done with everything?",
              detail: "Changed behind the ask.",
              options: decode(after.state).options,
            },
            rebind: () => Effect.void,
          }),
        ),
        "reason",
        "invalid_state",
      );
      yield* chat.act(rhea, tap(after));
      assert.strictEqual(yield* state(second.key), "done");
      assert.notStrictEqual(yield* state(first.key), "done");
      // An ended card is not revised; an agent's ask never is.
      assert.propertyVal(
        yield* Effect.flip(asks.revise({ orgId, askId: asked.askId, render: card(first) })),
        "reason",
        "widget_changed",
      );
      const agents = yield* open({ clientId: "agents-own" });
      assert.propertyVal(
        yield* Effect.flip(asks.revise({ orgId, askId: agents.askId, render: card(first) })),
        "reason",
        "not_allowed",
      );
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "a tap's checked value reaches its card's action, and only a card with an action takes one",
  () =>
    Effect.gen(function* () {
      const { asks, chat, records, direct } = yield* seed();
      const { row } = yield* records.create(orgId, writer, {
        title: "Send the Juniper quote",
        originKey: "juniper-quote",
        owner: { _tag: "person", personId: rhea.personId },
      });
      const seen: Array<unknown> = [];
      yield* chat.attachChoiceAnswers((input) =>
        Effect.sync(() => {
          seen.push(input.checkedSent);
          return { title: "Done", text: "Marked done." };
        }),
      );
      const checkedSent = { tryId: "try-1", at: "2026-11-27T11:00:00.000Z" };
      const withAction = yield* asks.open({
        source: "host",
        orgId,
        agentId,
        askerChatId: direct.chatId,
        to: rhea.personId,
        about: [],
        clientId: "with-action",
        render: () => ({
          question: "Done with the Juniper quote?",
          options: [{ label: "Done" }, { label: "Not yet" }],
          plans: [
            {
              plan: {
                kind: "done" as const,
                draw,
                recordId: row.recordId,
                key: row.key,
                title: row.title,
                rev: row.rev,
              },
              label: "Done",
              line: `Mark ${row.key} done`,
            },
          ],
        }),
      });
      const plain = yield* kinCard(asks, { to: rhea.personId, clientId: "plain" });
      const plainCard = (yield* asks.read(plain.askId, [rhea])).widget;
      assert.propertyVal(
        yield* Effect.flip(chat.act(rhea, { ...tap(plainCard), checkedSent })),
        "reason",
        "invalid_state",
      );
      assert.isNull((yield* asks.read(plain.askId, [rhea])).widget.closedAt);
      const card = (yield* asks.read(withAction.askId, [rhea])).widget;
      yield* chat.act(rhea, { ...tap(card), checkedSent });
      assert.deepStrictEqual(seen, [checkedSent]);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "no kin_ask input reaches a host door, and a turn that read outside text replaces, closes or answers no host-made card",
  () =>
    Effect.gen(function* () {
      const { asks, sql, direct } = yield* seed();
      const hostCard = yield* asks.open({
        source: "host",
        orgId,
        agentId,
        askerChatId: direct.chatId,
        to: rhea.personId,
        about: ["P-12"],
        clientId: "host-card",
        render: () => ({
          question: "Keep the P-12 slot?",
          options: [{ label: "Keep" }, { label: "Let go" }],
        }),
      });
      const lead = yield* askTurn("Keep P-12?", direct.chatId, rhea);
      const call = (input: Parameters<typeof askQuestion>[2]) =>
        inAskTurn(lead, "kin_ask", input, (turn, here) => askQuestion(turn, here, input));
      yield* markOutside(lead, "mail:test");
      // Asking Rhea here on the same key stands beside the host's card.
      const own = yield* call({
        question: "Which day for P-12?",
        answers: [{ label: "Monday" }, { label: "Tuesday" }],
        about: ["P-12"],
      });
      assert.isNull((yield* asks.read(hostCard.askId, [rhea])).widget.closedAt);
      assert.strictEqual(
        (yield* call({ close: hostCard.askId }).pipe(Effect.flip)).message,
        "No open ask of yours matches; use an id from Waiting.",
      );
      assert.strictEqual(
        (yield* call({ close: hostCard.askId, answer: "Keep" }).pipe(Effect.flip)).reason,
        "not_allowed",
      );
      assert.isNull((yield* asks.read(hostCard.askId, [rhea])).widget.closedAt);
      // Whatever kin_ask is given, it opens an agent's ask to one person, never an owners' card
      // without a money plan, and never one with no asking chat.
      assert.deepStrictEqual(
        yield* sql`SELECT ask_id AS "askId", json_extract(request_key, '$[0]') AS source,
            recipient, asker_chat_id AS "askerChatId" FROM kin_asks WHERE ask_id = ${own.askId}`,
        [{ askId: own.askId, source: "agent", recipient: "person", askerChatId: direct.chatId }],
      );
      assert.propertyVal(
        yield* Effect.flip(
          asks.revise({
            orgId,
            askId: own.askId,
            render: () => ({ question: "?", options: [{ label: "A" }, { label: "B" }] }),
          }),
        ),
        "reason",
        "not_allowed",
      );
    }).pipe(Effect.provide(layer)),
);

it.effect("a host card's tap acts once from two windows, and does nothing once ended", () =>
  Effect.gen(function* () {
    const { asks, chat, records, direct, sql } = yield* seed();
    const ran: Array<string> = [];
    yield* chat.attachChoiceAnswers((input) =>
      Effect.sync(() => {
        ran.push(input.plan?.kind ?? "none");
        return { title: "Done", text: "Marked done." };
      }),
    );
    const task = (title: string) =>
      records.create(orgId, writer, {
        title,
        originKey: title,
        owner: { _tag: "person", personId: rhea.personId },
      });
    const doneCard = (row: Effect.Success<ReturnType<typeof task>>["row"], clientId: string) =>
      asks.open({
        source: "host",
        orgId,
        agentId,
        askerChatId: direct.chatId,
        to: rhea.personId,
        about: [],
        clientId,
        render: () => ({
          question: `Done with ${row.title}?`,
          options: [{ label: "Done" }, { label: "Not yet" }],
          plans: [
            {
              plan: {
                kind: "done" as const,
                draw,
                recordId: row.recordId,
                key: row.key,
                title: row.title,
                rev: row.rev,
              },
              label: "Done",
              line: `Mark ${row.key} done`,
            },
          ],
        }),
      });
    const { row: first } = yield* task("Call Tidewater Freight");
    const once = yield* doneCard(first, "once");
    const card = (yield* asks.read(once.askId, [rhea])).widget;
    yield* chat.act(rhea, { ...tap(card), clientActionId: "window-1" });
    assert.propertyVal(
      yield* Effect.flip(chat.act(rhea, { ...tap(card), clientActionId: "window-2" })),
      "reason",
      "widget_changed",
    );
    assert.deepStrictEqual(ran, ["done"]);
    const { row: second } = yield* task("Call Juniper");
    const late = yield* doneCard(second, "late");
    const lateCard = (yield* asks.read(late.askId, [rhea])).widget;
    const [times] = yield* sql<{ expires: number }>`SELECT expires_at AS expires FROM kin_asks
      WHERE ask_id = ${late.askId}`;
    yield* asks.expire(orgId, times!.expires);
    assert.propertyVal(
      yield* Effect.flip(chat.act(rhea, tap(lateCard))),
      "reason",
      "widget_changed",
    );
    assert.deepStrictEqual(ran, ["done"]);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "a host-made card carries any catalogue action with no draw; an agent's ask keeps today's kinds and its draw",
  () =>
    Effect.gen(function* () {
      const { asks, chat, open, sql } = yield* seed();
      // Kin's own Undo on a repayment: sealed by the host, no draw, protected, to the owners.
      const undo = {
        kind: "undo_repaid" as const,
        personId: meera.personId,
        bank: {
          recordId: "bank",
          key: "BNK-4",
          rev: 2,
          change: 1,
          state: "done" as const,
          category: null,
        },
        expenses: [],
      };
      const undoCard = () => ({
        question: "Undo the repayment to Meera?",
        options: [{ label: "Undo" }, { label: "Keep it" }],
        plans: [{ plan: undo, label: "Undo", line: "Undo BNK-4's repayment to Meera" }],
      });
      const hosted = yield* asks.open({
        source: "host",
        orgId,
        agentId,
        to: { level: "owner" },
        about: ["BNK-4"],
        clientId: "undo",
        render: undoCard,
      });
      const { widget } = yield* asks.read(hosted.askId, [meera]);
      assert.deepStrictEqual(
        decode(widget.state).options.map(({ label, action }) => ({ label, action })),
        [
          { label: "Undo", action: { line: "Undo BNK-4's repayment to Meera" } },
          { label: "Keep it", action: undefined },
        ],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT protected FROM kin_asks WHERE ask_id = ${hosted.askId}`,
        [{ protected: 1 }],
      );
      // Its default buttons state what the tap will do, as explicit ones do, on every client.
      assert.deepStrictEqual(
        (decode(widget.state).blocks as { buttons: ReadonlyArray<unknown> }).buttons,
        [
          {
            id: "option-1",
            label: "Undo",
            does: { action: "money.undo_repaid" },
            line: "Undo BNK-4's repayment to Meera",
            protected: true,
          },
          { id: "option-2", label: "Keep it", does: "answer" },
        ],
      );
      // Zoya can't tap it; Meera's tap reaches the catalogue's own Undo check, which finds no such
      // repayment: nothing is undone, and the card stays as it is.
      assert.propertyVal(yield* Effect.flip(chat.act([zoya], tap(widget))), "reason", "not_found");
      assert.propertyVal(
        yield* Effect.flip(chat.act([meera], tap(widget))),
        "message",
        "Nothing was undone. BNK-4 is no longer there.",
      );
      assert.isNull((yield* asks.read(hosted.askId, [meera])).widget.closedAt);
      // The same plan from an agent's ask: refused, as today.
      assert.propertyVal(
        yield* Effect.flip(
          open({
            clientId: "agent-undo",
            to: rhea.personId,
            question: "Undo the repayment to Meera?",
            options: [{ label: "Undo" }, { label: "Keep it" }],
            plans: [{ plan: undo, label: "Undo", line: "Undo it" }],
          }),
        ),
        "message",
        "This action can't run from an ask.",
      );
      // A host plan drawn by another agent, or a kind the catalogue doesn't hold, is refused.
      // The mail-rule card stays its own card type, so its plan is never an ask's.
      const mailRule = {
        kind: "mail_rule" as const,
        personId: rhea.personId,
        shown: {
          mailbox: { connectionId: "mail-1", label: "Tidewater Freight billing" },
          lead: { agentId, name: "Finance" },
          contentSha256: "0".repeat(64),
          monthlyCap: 20,
          expiresAt: 1,
        },
      };
      for (const plan of [{ ...payment, draw: { ...draw, agentId: "someone-else" } }, mailRule])
        assert.propertyVal(
          yield* Effect.flip(
            asks.open({
              source: "host",
              orgId,
              agentId,
              to: rhea.personId,
              about: [],
              clientId: `refused-${plan.kind}`,
              render: () => ({
                question: "Go ahead?",
                options: [{ label: "Yes" }, { label: "No" }],
                plans: [{ plan, label: "Yes", line: "Do it" }],
              }),
            }),
          ),
          "message",
          "This action can't run from an ask.",
        );
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "an ended owners' ask is only a receipt to a co-owner outside its chat: who answered and when, never the words",
  () =>
    Effect.gen(function* () {
      const { chat, open, asks } = yield* seed();
      const teammate = yield* chat.createDirect(zoya, { orgId, agentId });
      const asked = yield* open({
        to: { level: "owner" },
        askerChatId: teammate.chatId,
        options: [{ label: "Record payment" }, { label: "Send a note" }],
        plans: [{ plan: payment, label: "Record payment", line: "Record this receipt" }],
        blocks: {
          v: 1,
          show: [],
          ask: [{ type: "words", id: "words", label: "Note", fallback: "Note" }],
          buttons: [
            { id: "option-1", label: "Record payment", does: { action: "money.record_payment" } },
            { id: "option-2", label: "Send a note", does: "submit" },
          ],
        },
      });
      // Meera, a co-owner not in Rhea's chat, may see the open card.
      const { widget } = yield* asks.read(asked.askId, [meera]);
      assert.isNull(widget.closedAt);
      const note = "Hold it: Juniper owes us for March too.";
      yield* chat.act([rhea], {
        ...tap(widget),
        actionId: KIN_ASK_SUBMIT_ACTION,
        value: { button: "option-2", words: note },
      });
      assert.strictEqual(
        decode((yield* asks.read(asked.askId, [rhea])).widget.state).answerWords,
        note,
      );
      const seen = yield* asks.read(asked.askId, [meera]);
      const state = decode(seen.widget.state);
      assert.isNotNull(seen.widget.closedAt);
      assert.notInclude(JSON.stringify(seen.widget.state), "Juniper owes us");
      assert.isUndefined(state.answerWords);
      assert.isNull(state.answer);
      assert.deepStrictEqual(state.decidedBy, { personId: rhea.personId, name: "Rhea" });
      assert.deepStrictEqual(state.outcome, { title: "Answered", text: "Rhea answered it." });
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "a host card raised from a turn that read outside text carries its stamp, and reaches no one new",
  () =>
    Effect.gen(function* () {
      const { asks, chat, sql } = yield* seed();
      const stamp = "mail:tidewater";
      const raised = (to: Parameters<KinAsks["Service"]["open"]>[0]["to"], clientId: string) =>
        asks.open({
          source: "host",
          orgId,
          agentId,
          askerChatId: groupId,
          to,
          about: [],
          clientId,
          outside: stamp,
          render: () => ({
            question: "Net 30 or net 60 for Tidewater Freight?",
            options: [{ label: "Net 30" }, { label: "Net 60" }],
          }),
        });
      // Zoya is in the team chat it came from: her card carries the stamp to its answer's wake.
      const kept = yield* raised(zoya.personId, "in-chat");
      yield* chat.act(zoya, tap((yield* asks.read(kept.askId, [zoya])).widget));
      assert.strictEqual(
        yield* storedStamp(orgId, hashedEventId("ask", `${orgId}\0ask:${kept.askId}:answered`)),
        stamp,
      );
      // Someone not in that chat, or the owners, would be a new audience: refused, nothing asked.
      yield* sql`UPDATE kin_chat_members SET left_at = ${at} WHERE chat_id = ${groupId}
        AND person_id = ${arjun.personId}`;
      for (const to of [arjun.personId, { level: "owner" } as const])
        assert.propertyVal(
          yield* Effect.flip(raised(to, `refused-${typeof to === "string" ? to : "owners"}`)),
          "message",
          "This came from a turn that read outside text, so it goes only to someone already in the chat it came from. Nothing was asked.",
        );
      // Kin's own card comes from no turn and no chat: a stamp on one is refused, not unchecked.
      assert.propertyVal(
        yield* Effect.flip(
          asks.open({
            source: "host",
            orgId,
            agentId,
            to: zoya.personId,
            about: [],
            clientId: "kin-stamped",
            outside: stamp,
            render: () => ({
              question: "Net 30 or net 60 for Tidewater Freight?",
              options: [{ label: "Net 30" }, { label: "Net 60" }],
            }),
          }),
        ),
        "message",
        "This came from a turn that read outside text, so it goes only to someone already in the chat it came from. Nothing was asked.",
      );
      assert.deepStrictEqual(yield* sql`SELECT ask_id AS "askId" FROM kin_asks ORDER BY serial`, [
        { askId: kept.askId },
      ]);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "a Done on a card Kin asked tells only the agent holding the task that its record changed, nothing of the card",
  () =>
    Effect.gen(function* () {
      const { asks, chat, records, sql } = yield* seed();
      const { row } = yield* records.create(orgId, writer, {
        title: "Chase the Meridian Reefers deposit",
        originKey: "meridian-deposit",
        owner: { _tag: "agent", agentId },
      });
      const before = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM kin_events
        WHERE org_id = ${orgId}`;
      const asked = yield* asks.open({
        source: "host",
        orgId,
        agentId,
        to: rhea.personId,
        about: [row.key],
        clientId: "kin-done",
        render: () => ({
          question: "Is the private Meridian Reefers deposit chase done?",
          options: [{ label: "Done" }, { label: "Not yet" }],
          plans: [
            {
              plan: {
                kind: "done" as const,
                draw,
                recordId: row.recordId,
                key: row.key,
                title: row.title,
                rev: row.rev,
              },
              label: "Done",
              line: `Mark ${row.key} done`,
            },
          ],
        }),
      });
      yield* chat.act(rhea, tap((yield* asks.read(asked.askId, [rhea])).widget));
      const woken = yield* sql<{ tag: string; agent: string; json: string }>`SELECT tag,
          agent_id AS agent, json FROM kin_events WHERE org_id = ${orgId}
        ORDER BY rowid LIMIT -1 OFFSET ${before[0]!.n}`;
      // The one wake is the task's holder hearing its record changed: which record, by whom.
      assert.deepStrictEqual(
        woken.map(({ tag, agent }) => ({ tag, agent })),
        [{ tag: "record.changed", agent: agentId }],
      );
      const event = JSON.parse(woken[0]!.json) as Record<string, unknown>;
      assert.sameMembers(Object.keys(event), [
        "_tag",
        "orgId",
        "eventId",
        "agentId",
        "receivedAt",
        "dedupeKey",
        "provenance",
        "recordId",
        "key",
        "seq",
        "reason",
      ]);
      assert.include(event, { recordId: row.recordId, key: row.key, reason: "withdrawn" });
      assert.deepInclude(event.provenance as object, { _tag: "human", personId: rhea.personId });
      for (const card of ["Meridian Reefers deposit chase", "Done", asked.askId])
        assert.notInclude(woken[0]!.json, card);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "ask ids reveal no count, and a hidden card's dismissal answers no agent as if it existed",
  () =>
    Effect.gen(function* () {
      const { asks, chat, open, sql } = yield* seed();
      const first = yield* open({ clientId: "first" });
      const hidden = yield* kinCard(asks, { about: ["P-20"], clientId: "hidden" });
      const second = yield* open({ clientId: "second" });
      for (const { askId } of [first, hidden, second]) {
        assert.match(askId, /^ASK-[0-9A-Z]{5}$/);
        assert.notMatch(askId, /^ASK-\d+$/);
      }
      assert.strictEqual(new Set([first.askId, hidden.askId, second.askId]).size, 3);
      // Zoya dismisses Kin's own card about P-20: an agent's ask about P-20 is asked as usual.
      const { widget } = yield* asks.read(hidden.askId, [zoya]);
      yield* chat.act(zoya, { ...tap(widget), actionId: KIN_CHOICE_DISMISS_ACTION });
      assert.deepStrictEqual(
        yield* sql`SELECT ending FROM kin_asks WHERE ask_id = ${hidden.askId}`,
        [{ ending: "answered" }],
      );
      const after = yield* open({ clientId: "after", about: ["P-20"] });
      assert.notStrictEqual(after.askId, hidden.askId);
      // Existing ids keep working: an old sequential id still reads.
      yield* sql`UPDATE kin_asks SET ask_id = 'ASK-1' WHERE ask_id = ${first.askId}`;
      yield* sql`UPDATE kin_widgets SET state_json = json_set(state_json, '$.askId', 'ASK-1')
        WHERE widget_id = (SELECT widget_id FROM kin_asks WHERE ask_id = 'ASK-1')`;
      assert.strictEqual((yield* asks.read("ASK-1", [zoya])).askId, "ASK-1");
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "the host ends its own ask by id in its own words, waking no agent; an agent's ask it cannot end",
  () =>
    Effect.gen(function* () {
      const { asks, open, direct, sql } = yield* seed();
      const told = sql<{ key: string }>`SELECT dedupe_key AS key FROM kin_events
        WHERE org_id = ${orgId} AND dedupe_key LIKE 'ask:%' ORDER BY rowid`;
      const kin = yield* kinCard(asks, { clientId: "kin-close" });
      const telling = yield* asks.open({
        source: "host",
        orgId,
        agentId,
        to: zoya.personId,
        about: ["P-31"],
        clientId: "kin-told-close",
        tellOnAnswer: agentId,
        render: () => ({
          question: "Is P-31 still on track?",
          options: [{ label: "Yes" }, { label: "No" }],
        }),
      });
      // A host card an agent asked for is that agent's ask: its lines list it, so the host can't end it.
      const forAgent = yield* asks.open({
        source: "host",
        orgId,
        agentId,
        askerChatId: direct.chatId,
        to: zoya.personId,
        about: [],
        clientId: "host-close",
        render: () => ({
          question: "Does the Juniper truck still leave Monday?",
          options: [{ label: "Yes" }, { label: "No" }],
        }),
      });
      assert.isTrue(
        (yield* openAskLines({ orgId, agentId, chatId: direct.chatId })).some((line) =>
          line.startsWith(`${forAgent.askId}:`),
        ),
      );
      assert.propertyVal(
        yield* Effect.flip(asks.close({ orgId, askId: forAgent.askId, text: "Settled." })),
        "reason",
        "not_allowed",
      );
      assert.isNull((yield* asks.read(forAgent.askId, [zoya])).widget.closedAt);
      for (const { askId } of [kin, telling]) {
        yield* asks.close({ orgId, askId, text: "Juniper rebooked by phone." });
        const card = decode((yield* asks.read(askId, [zoya])).widget.state);
        assert.deepStrictEqual(card.outcome, {
          title: "Closed",
          text: "Juniper rebooked by phone.",
        });
        assert.propertyVal(
          yield* Effect.flip(asks.close({ orgId, askId, text: "Again." })),
          "reason",
          "widget_changed",
        );
      }
      assert.deepStrictEqual(yield* told, []);
      // An agent's ask is not the host's to end.
      const agents = yield* open({ clientId: "agents-own" });
      assert.propertyVal(
        yield* Effect.flip(asks.close({ orgId, askId: agents.askId, text: "Closed." })),
        "reason",
        "not_allowed",
      );
      assert.isNull((yield* asks.read(agents.askId, [zoya])).widget.closedAt);
      // Its line is short and the host's own.
      const another = yield* kinCard(asks, { clientId: "kin-long", about: ["P-30"] });
      for (const text of ["", "x".repeat(201)])
        assert.propertyVal(
          yield* Effect.flip(asks.close({ orgId, askId: another.askId, text })),
          "reason",
          "invalid_state",
        );
    }).pipe(Effect.provide(layer)),
);

it.effect("a host-made ask may state its own expiry within thirty days; an agent's may not", () =>
  Effect.gen(function* () {
    const { asks, open, sql } = yield* seed();
    const lasting = (expiresAt: number, clientId: string) =>
      asks.open({
        source: "host",
        orgId,
        agentId,
        to: zoya.personId,
        about: [],
        clientId,
        expiresAt,
        render: () => ({
          question: "Is the Juniper invoice still owed?",
          options: [{ label: "Yes" }, { label: "No" }],
        }),
      });
    const expiry = (askId: string) =>
      sql<{ expires: number }>`SELECT expires_at AS expires FROM kin_asks
          WHERE ask_id = ${askId}`.pipe(Effect.map((rows) => rows[0]!.expires));
    // Shorter than due + 7 days, and longer, both hold as stated.
    const short = yield* lasting(started + 2 * DAY_MS, "short");
    const long = yield* lasting(started + 30 * DAY_MS, "long");
    assert.strictEqual(yield* expiry(short.askId), started + 2 * DAY_MS);
    assert.strictEqual(yield* expiry(long.askId), started + 30 * DAY_MS);
    assert.strictEqual(yield* asks.expire(orgId, started + 2 * DAY_MS), 1);
    assert.isNotNull((yield* asks.read(short.askId, [zoya])).widget.closedAt);
    assert.isNull((yield* asks.read(long.askId, [zoya])).widget.closedAt);
    // Past the ceiling, or already over: refused, nothing asked.
    for (const [at, clientId] of [
      [started + 30 * DAY_MS + 1, "too-long"],
      [started, "over"],
    ] as const)
      assert.propertyVal(yield* Effect.flip(lasting(at, clientId)), "reason", "invalid_state");
    // An agent's ask keeps its own life: a stated expiry is refused.
    assert.propertyVal(
      yield* Effect.flip(open({ clientId: "agent-life", expiresAt: started + DAY_MS } as never)),
      "reason",
      "invalid_state",
    );
    assert.lengthOf(yield* sql`SELECT 1 FROM kin_asks`, 2);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "a card Kin asks may tell one agent of an answer, in its home chat only, and of nothing else",
  () =>
    Effect.gen(function* () {
      const { asks, chat, open, direct, sql } = yield* seed();
      const told = sql<{ key: string; chatId: string | null }>`SELECT dedupe_key AS key,
          json_extract(json, '$.chatId') AS "chatId" FROM kin_events
        WHERE org_id = ${orgId} AND dedupe_key LIKE 'ask:%' ORDER BY rowid`;
      const telling = (about: string, clientId: string, more: object = {}) =>
        asks.open({
          source: "host",
          orgId,
          agentId,
          to: zoya.personId,
          about: [about],
          clientId,
          tellOnAnswer: agentId,
          ...more,
          render: () => ({
            question: `Is ${about} still on track?`,
            options: [{ label: "Yes" }, { label: "No" }],
          }),
        });
      const answered = yield* telling("P-40", "answered");
      const mooted = yield* telling("P-41", "mooted");
      const lapsed = yield* telling("P-42", "lapsed");
      const closed = yield* telling("P-43", "closed");
      const { chatId: home, widget } = yield* asks.read(answered.askId, [zoya]);
      const [times] = yield* sql<{ due: number; expires: number }>`SELECT due_at AS due,
          expires_at AS expires FROM kin_asks WHERE ask_id = ${lapsed.askId}`;
      // Due, a moot, an expiry and the host's own close tell nobody.
      yield* asks.due(orgId, times!.due);
      yield* asks.moot({ orgId, reason: { kind: "record", key: "P-41", state: "done" } });
      yield* asks.close({ orgId, askId: closed.askId, text: "Settled by phone." });
      yield* asks.expire(orgId, times!.expires - 1);
      assert.deepStrictEqual(yield* told, []);
      // Her answer wakes Finance once, in her chat with it, with what an answer carries.
      yield* chat.act(zoya, tap(widget));
      assert.deepStrictEqual(yield* told, [
        { key: `ask:${answered.askId}:answered`, chatId: home },
      ]);
      assert.strictEqual(
        yield* askTurnText({
          orgId,
          agentId,
          askId: answered.askId,
          chatId: home,
          ending: "answered",
        }),
        `Zoya answered "Is P-40 still on track?": Yes.`,
      );
      yield* asks.expire(orgId, times!.expires);
      assert.lengthOf(yield* told, 1);
      // Still Kin's own: not in the agent's lines, and not found by its tools.
      assert.deepStrictEqual(yield* openAskLines({ orgId, agentId, chatId: home }), []);
      // Only the agent whose chat holds it, only on a card no agent asked, only from the host.
      for (const more of [{ tellOnAnswer: "another-agent" }, { askerChatId: direct.chatId }])
        assert.propertyVal(
          yield* Effect.flip(telling("P-44", `refused-${JSON.stringify(more)}`, more)),
          "reason",
          "invalid_state",
        );
      assert.propertyVal(
        yield* Effect.flip(open({ clientId: "agent-tells", tellOnAnswer: agentId } as never)),
        "reason",
        "invalid_state",
      );
      void mooted;
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "a tap refused because its record changed ends the ask as nothing done, never as no longer needed",
  () =>
    Effect.gen(function* () {
      const { asks, chat, records, sql } = yield* seed();
      const task = (title: string) =>
        records.create(orgId, writer, {
          title,
          originKey: title,
          owner: { _tag: "person", personId: rhea.personId },
        });
      const { row: harbor } = yield* task("Book the Harbor Ice Works pickup");
      const { row: juniper } = yield* task("Book the Juniper pickup");
      // Asked from the team chat for Rhea, so the asking chat has a line and the agent a lane.
      const card = (row: typeof harbor, about: ReadonlyArray<string>, clientId: string) =>
        asks.open({
          source: "host",
          orgId,
          agentId,
          askerChatId: groupId,
          to: rhea.personId,
          about,
          clientId,
          render: () => ({
            question: `Done with ${row.title}?`,
            options: [{ label: "Done" }, { label: "Not yet" }],
            plans: [
              {
                plan: {
                  kind: "done" as const,
                  draw,
                  recordId: row.recordId,
                  key: row.key,
                  title: row.title,
                  rev: row.rev,
                },
                label: "Done",
                line: `Mark ${row.key} done`,
              },
            ],
          }),
        });
      const stale = yield* card(harbor, [], "stale");
      const mooted = yield* card(juniper, [juniper.key], "mooted");
      yield* records.update(orgId, writer, harbor.key, {
        title: "Book the Harbor Ice Works pickup early",
      });
      const refused = yield* Effect.flip(
        chat.act(rhea, tap((yield* asks.read(stale.askId, [rhea])).widget)),
      );
      assert.propertyVal(refused, "reason", "widget_changed");
      yield* asks.moot({ orgId, reason: { kind: "record", key: juniper.key, state: "done" } });
      // The card.
      const outcome = decode((yield* asks.read(stale.askId, [rhea])).widget.state).outcome;
      assert.strictEqual(outcome?.title, "Nothing was done");
      assert.strictEqual(outcome?.refused, true);
      assert.notStrictEqual(
        (yield* sql<{ state: string }>`SELECT state FROM kin_records WHERE key = ${harbor.key}`)[0]
          ?.state,
        "done",
      );
      // The asking chat's line: a stale tap is marked as such; a moot is not.
      const ended = (askId: string) =>
        sql<{ ended: string | null }>`SELECT json_extract(ask_ref_json, '$.ended') AS ended
          FROM kin_messages WHERE chat_id = ${groupId}
            AND message_id = ${`kin-ask-ref:${orgId}:${askId}`}`.pipe(
          Effect.map((rows) => JSON.parse(rows[0]!.ended!) as Record<string, unknown>),
        );
      assert.include(yield* ended(stale.askId), { ending: "moot", stale: true });
      assert.notProperty(yield* ended(mooted.askId), "stale");
      // The asking agent: its own event, in its home lane and the asking chat's, and its own words.
      const told = yield* sql<{ key: string }>`SELECT dedupe_key AS key FROM kin_events
        WHERE org_id = ${orgId} AND dedupe_key LIKE ${`ask:${stale.askId}:%`} ORDER BY rowid`;
      assert.deepStrictEqual(
        told.map(({ key }) => key),
        [`ask:${stale.askId}:stale`, `ask:${stale.askId}:stale:receipt`],
      );
      const home = (yield* asks.read(stale.askId, [rhea])).chatId;
      const words = (askId: string, chatId: typeof home, ending: "stale" | "moot") =>
        askTurnText({ orgId, agentId, askId, chatId, ending }).pipe(
          Effect.map((text) => text?.replace(askId, "ASK-?")),
        );
      assert.notStrictEqual(
        yield* words(stale.askId, home, "stale"),
        yield* words(mooted.askId, home, "moot"),
      );
      assert.notStrictEqual(
        yield* words(stale.askId, groupId, "stale"),
        yield* words(mooted.askId, groupId, "moot"),
      );
      assert.include(
        (yield* words(stale.askId, home, "stale")) ?? "",
        "nothing was done: it changed before the tap",
      );
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "an agent's own ask with a Done on a task a person closes ends moot, and its agent is told",
  () =>
    Effect.gen(function* () {
      const { open, records, chat, sql } = yield* seed();
      yield* records.attachClosing({
        subject: (subject) =>
          closeSubject(subject, chat).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
        savedFacts: () => Effect.void,
        mootAsks: ({ key, state }) =>
          chat.mootAsks({ orgId, reason: { kind: "record", key, state } }).pipe(Effect.asVoid),
      });
      const { row } = yield* records.create(orgId, writer, {
        title: "Chase the deposit",
        originKey: "agent-done-closed",
        owner: { _tag: "person", personId: rhea.personId },
      });
      const asked = yield* open({
        to: rhea.personId,
        about: [row.key],
        question: "Is the deposit chase done?",
        options: [{ label: "Done" }, { label: "Not yet" }],
        plans: [
          {
            plan: {
              kind: "done" as const,
              draw,
              recordId: row.recordId,
              key: row.key,
              title: row.title,
              rev: row.rev,
            },
            label: "Done",
            line: `Mark ${row.key} done`,
          },
        ],
      });
      yield* records.update(orgId, writer, row.key, { state: "done" }, row.rev);
      const [ask] = yield* sql<{ ending: string | null }>`SELECT ending FROM kin_asks
      WHERE ask_id = ${asked.askId}`;
      const told = yield* sql<{ key: string }>`SELECT dedupe_key AS key FROM kin_events
      WHERE org_id = ${orgId} AND dedupe_key LIKE ${`ask:${asked.askId}:%`} ORDER BY rowid`;
      assert.deepStrictEqual(
        { ending: ask?.ending, told: told.map((one) => one.key.split(":").slice(2).join(":")) },
        { ending: "moot", told: ["moot", "moot:receipt"] },
      );
    }).pipe(Effect.provide(layer)),
);
