import { assert, it } from "@effect/vitest";
import {
  KIN_ASK_SUBMIT_ACTION,
  KIN_CHOICE_DISMISS_ACTION,
  KinAgentId,
  KinChatId,
  KinChoiceCardState,
  KinMemberId,
  KinOrgId,
  KinPersonId,
  KinWakeupId,
  ThreadId,
  type KinPersonAccess,
  type KinWidget,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../../persistence/Sqlite.ts";
import * as Chat from "../chat/layer.ts";
import { KinChatRepository } from "../chat/KinChatRepository.ts";
import { KinChatService } from "../chat/KinChatService.ts";
import { KinBudget } from "../lead/KinBudget.ts";
import { KinConnections } from "../connections/ConnectionsService.ts";
import { KinIdentity } from "../chat/KinIdentity.ts";
import { wakeEvent } from "../lead/ChatWake.ts";
import { environment } from "../chat/TaskCard.testkit.ts";
import { DAY_MS } from "../durations.ts";
import { KinEventQueue } from "../lead/KinEventQueue.ts";
import { markOutside } from "../lead/OutsideContent.ts";
import * as KinPersistence from "../persistence/KinPersistence.ts";
import { laneFor } from "../reply/replyLane.ts";
import { run } from "../widgets/cardActions.ts";
import type { CardDraw, PaymentPlan } from "../widgets/cardPlans.ts";
import { KinRecords } from "../work/KinRecords.ts";
import { askTurnText, KinAsks } from "./KinAsks.ts";

const layer = Chat.layerWithWork.pipe(
  Layer.provideMerge(KinPersistence.layer.pipe(Layer.provideMerge(Sqlite.layerMemory))),
  Layer.provideMerge(environment),
);
const orgId = KinOrgId.make("tidewater");
const agentId = KinAgentId.make("finance");
const threadId = ThreadId.make("finance-thread");
const groupId = KinChatId.make("team-chat");
const wakeupId = KinWakeupId.make("open-turn");
const started = Date.parse("2026-11-27T12:00:00.000Z");
const at = DateTime.formatIso(DateTime.makeUnsafe(started));
const decode = Schema.decodeUnknownSync(KinChoiceCardState);
const person = (name: string) =>
  ({ _tag: "person", orgId, personId: KinPersonId.make(name.toLowerCase()) }) as const;
const rhea = person("Rhea");
const meera = person("Meera");
const zoya = person("Zoya");
const arjun = person("Arjun");

const seed = Effect.fn("test.seedAsks")(function* () {
  yield* TestClock.setTime(started);
  const sql = yield* SqlClient.SqlClient;
  const repo = yield* KinChatRepository;
  const chat = yield* KinChatService;
  const asks = yield* KinAsks;
  const queue = yield* KinEventQueue;
  const records = yield* KinRecords;
  yield* repo.insertOrg({ orgId, name: "Tidewater Freight", createdAt: at });
  for (const [name, access] of [
    ["Rhea", "owner"],
    ["Meera", "co_owner"],
    ["Zoya", "member"],
    ["Arjun", "member"],
  ] satisfies ReadonlyArray<readonly [string, KinPersonAccess]>) {
    yield* repo.insertPerson({
      ...person(name),
      handle: name.toLowerCase(),
      displayName: name,
      githubLogin: null,
      createdAt: at,
    });
    yield* sql`UPDATE kin_people SET access = ${access}, time_zone = 'Etc/UTC'
      WHERE org_id = ${orgId} AND person_id = ${person(name).personId}`;
  }
  yield* repo.insertAgent({
    orgId,
    agentId,
    ownerPersonId: rhea.personId,
    displayName: "Finance",
    role: "lead",
    createdAt: at,
  });
  yield* repo.registerAgentThread({
    orgId,
    agentId,
    threadId,
    startedAt: at,
    endedAt: null,
  });
  const direct = yield* chat.createDirect(rhea, { orgId, agentId });
  yield* sql`INSERT INTO kin_leads (org_id, agent_id, name, level_since, thread_id,
    models_json, worker_projects_json, owner_chat_id)
    VALUES (${orgId}, ${agentId}, 'Finance', 0, ${threadId}, '{}', '[]', ${direct.chatId})`;
  yield* repo.createChat({
    orgId,
    chatId: groupId,
    kind: "team_group",
    title: "Team chat",
    teamId: null,
    directKey: null,
    lastMessageAt: null,
    createdAt: at,
    archivedAt: null,
  });
  for (const principal of [rhea, zoya, arjun, meera, { _tag: "agent", agentId } as const]) {
    const id = principal._tag === "person" ? principal.personId : principal.agentId;
    yield* repo.addMember({
      orgId,
      chatId: groupId,
      memberId: KinMemberId.make(`group:${id}`),
      principal,
      role: id === "rhea" ? "owner" : "member",
      joinedAt: at,
      leftAt: null,
      mutedUntil: null,
    });
  }
  const services = yield* Effect.context<
    | KinBudget
    | KinChatRepository
    | KinChatService
    | KinEventQueue
    | KinIdentity
    | KinRecords
    | SqlClient.SqlClient
  >();
  yield* chat.attachChoiceAnswers((input) =>
    input.plan === undefined
      ? Effect.undefined
      : run(input, input.plan, { records, chat }).pipe(
          Effect.provide(Layer.mock(KinConnections)({})),
          Effect.provide(services),
        ),
  );
  yield* records.attachClosing({
    subject: () => Effect.void,
    savedFacts: () => Effect.void,
    mootAsks: ({ key, state }) =>
      chat.mootAsks({ orgId, reason: { kind: "record", key, state } }).pipe(Effect.asVoid),
  });
  yield* sql`INSERT INTO kin_wakeups (org_id, agent_id, wakeup_id, model, started_at, status, event_ids)
    VALUES (${orgId}, ${agentId}, ${wakeupId}, 'test', ${started}, 'running', '[]')`;
  const open = (
    opts: Partial<Extract<Parameters<typeof asks.open>[0], { source: "agent" }>> = {},
  ) =>
    asks.open({
      source: "agent",
      wakeupId,
      orgId,
      agentId,
      askerChatId: groupId,
      to: zoya.personId,
      clientId: "request-1",
      question: "Which shipment should we move?",
      options: [{ label: "Juniper" }, { label: "Neither" }],
      about: [],
      ...opts,
    });
  const events = sql<{ key: string; agent: string }>`SELECT dedupe_key AS key, agent_id AS agent
    FROM kin_events WHERE org_id = ${orgId} AND dedupe_key LIKE 'ask:%' AND dedupe_key NOT LIKE '%:receipt' ORDER BY rowid`;
  return { sql, chat, asks, open, events, queue, direct, records };
});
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
const writer = {
  actor: { _tag: "person", personId: rhea.personId },
  via: "owner",
  askedBy: rhea.personId,
} as const;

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
      const first = yield* chat.act([zoya], answer);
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
      const [queued] = yield* sql`SELECT json_extract(json, '$.chatId') AS chatId
        FROM kin_events WHERE state = 'queued' AND tag = 'deferral.due'`;
      assert.deepStrictEqual(queued, { chatId: groupId });
      assert.deepStrictEqual(
        yield* chat.read(
          {
            _tag: "agent",
            orgId,
            agentId,
            threadId,
            ownerPersonId: rhea.personId,
            hostPosted: true,
          },
          { chatId: groupId },
        ),
        groupRead,
      );
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "retries a request in any state without making another card and caps the sixth open ask",
  () =>
    Effect.gen(function* () {
      const { open, asks, sql } = yield* seed();
      const first = yield* open();
      assert.deepStrictEqual(yield* open(), first);
      assert.strictEqual(yield* asks.withdraw({ orgId, agentId, askId: first.askId }), 1);
      assert.deepStrictEqual(yield* open(), first);
      assert.lengthOf(yield* sql`SELECT 1 FROM kin_widgets`, 1);
      assert.lengthOf(yield* sql`SELECT 1 FROM kin_asks`, 1);
      const changedQuestion = yield* open({ question: "Which invoice is open?" });
      const changedRecipient = yield* open({ to: arjun.personId });
      assert.strictEqual(
        new Set([first.askId, changedQuestion.askId, changedRecipient.askId]).size,
        3,
      );
      for (const clientId of ["a", "b", "c", "d"]) yield* open({ clientId });
      assert.match(
        (yield* Effect.flip(open({ clientId: "sixth" }))).message,
        /Zoya already has 5 open questions/,
      );
      assert.lengthOf(yield* asks.waiting(zoya), 5);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "an ask to Rhea at 23:00 posts its card now and holds one ring for 08:00, saying no time",
  () =>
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
      // Posted while she is off: her phone rings when she is back. No time, to anyone.
      assert.strictEqual(result.state, "posted_while_off");
      assert.notProperty(result, "toldAt");
      assert.notProperty(result, "told");
      // The card is in her chat now, open, saying nothing of when, and enrolled at once in her
      // chat's held banner for the end of her night.
      const { widget, chatId } = yield* chat.readAsk([rhea], result.askId);
      assert.strictEqual(chatId, direct.chatId);
      assert.isNull(widget.closedAt);
      assert.notNestedProperty(widget.state, "blocks.status");
      assert.deepStrictEqual(
        yield* sql`SELECT person_id AS "personId", chat_id AS "chatId", kind,
            deliver_at AS "deliverAt" FROM kin_held_posts WHERE org_id = ${orgId}`,
        [
          {
            personId: rhea.personId,
            chatId: direct.chatId,
            kind: `kin-dm-news:${widget.messageId}`,
            deliverAt: Date.parse("2026-11-28T08:00:00.000Z"),
          },
        ],
      );
      const [row] = yield* asks.waiting(rhea);
      assert.include(row, { askId: result.askId, status: "Waiting" });
      assert.notProperty(row, "toldAt");
      // A retry reads the same; an ask in her day is simply posted and holds no ring.
      assert.deepStrictEqual(yield* open({ to: rhea.personId }), result);
      yield* TestClock.setTime(Date.parse("2026-11-28T12:00:00.000Z"));
      const day = yield* open({ to: rhea.personId, clientId: "daytime" });
      assert.strictEqual(day.state, "posted");
      assert.lengthOf(yield* sql`SELECT 1 FROM kin_held_posts`, 1);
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
      yield* chat.act([zoya], tap(widget));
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
    yield* open();
    yield* markOutside({ orgId, wakeupId }, "connection:mail");
    for (const input of [{}, { question: "Outside text arrived here." }])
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
    const next = yield* open({
      clientId: "task",
      to: rhea.personId,
      askerChatId: direct.chatId,
      about: [target.key],
      plans: [
        {
          plan: {
            kind: "done",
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
    const { widget: before } = yield* asks.read(next.askId, [rhea]);
    const state = decode(before.state);
    const widget = yield* chat.reviseChoice({
      orgId,
      widgetId: before.widgetId,
      expectedRevision: before.revision,
      state: {
        question: state.question,
        options: state.options,
        detail: "This card has been updated.",
      },
      rebind: () => Effect.void,
    });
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
      assert.deepStrictEqual(yield* outcomeRows, laneRows(result.askId, "moot"));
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
        ...laneRows(result.askId, "moot"),
        ...laneRows(second.askId, "answered"),
      ]);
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
    yield* chat.act([rhea], { ...submit, value: { button: "submit", values: { date: "Monday" } } });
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
        text: "Kin's deferred work is stopped, so nothing was done.",
      });
      assert.deepStrictEqual(
        yield* sql`SELECT state FROM kin_deferral_runs WHERE org_id = ${orgId} AND item_id = ${itemId}`,
        [{ state: "heads_up" }],
      );
    }).pipe(Effect.provide(layer)),
);
