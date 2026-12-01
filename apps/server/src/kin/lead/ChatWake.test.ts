// @effect-diagnostics nodeBuiltinImport:off -- node:fs reads sources for the subscribeAll guard.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import {
  KinAgentId,
  KinChatId,
  KinEvent,
  KinMemberId,
  KinMessage,
  KinMessageId,
  KinOrgId,
  KinPersonId,
  KinWakeupId,
  KinWidgetId,
  type KinReactionEmoji,
} from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../../persistence/Sqlite.ts";
import * as Hub from "../chat/KinChatHub.ts";
import * as Repository from "../chat/KinChatRepository.ts";
import * as ChatService from "../chat/KinChatService.ts";
import { reactionAnswer } from "../chat/reactions.ts";
import * as KinPersistence from "../persistence/KinPersistence.ts";
import * as Presence from "../reply/KinPresence.ts";
import * as ChatWake from "./ChatWake.ts";
import * as KinEventQueue from "./KinEventQueue.ts";
import { retiredAgentNotice, retiredNoticeId } from "./Retirement.ts";
import { KinTeam } from "../team/KinTeam.ts";

const decodeMessage = Schema.decodeUnknownSync(KinMessage);
const decodeEventJson = Schema.decodeEffect(Schema.fromJsonString(KinEvent));
const createdAt = "1970-01-01T00:00:00.000Z";
// A limit is set: with none, the per-teammate turn cap is lifted.
const limited = JSON.stringify({ leadUnits: 1000, workerUnits: 1000 });

const database = Layer.provideMerge(KinPersistence.layer, Sqlite.layerMemory);
const services = Layer.mergeAll(KinEventQueue.layer, Presence.layer).pipe(
  Layer.provideMerge(Hub.layer),
  Layer.provideMerge(Repository.layer),
  Layer.provideMerge(database),
);

const seed = Effect.fn("test.seed")(function* (
  org: string,
  kind: "direct" | "team_group" = "direct",
) {
  const sql = yield* SqlClient.SqlClient;
  const lead = `lead-${org}`;
  yield* sql`INSERT INTO kin_orgs VALUES (${org}, 'Kin', ${createdAt})`;
  yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at)
    VALUES (${`owner-${org}`}, ${org}, ${`owner-${org}`}, 'Owner', ${createdAt})`;
  yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at)
    VALUES (${lead}, ${org}, 'Lead', 'lead', ${`owner-${org}`}, ${createdAt})`;
  yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, direct_key, last_seq, created_at)
    VALUES (${`chat-${org}`}, ${org}, ${kind}, ${kind === "direct" ? `direct-${org}` : null}, 0, ${createdAt})`;
  yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at)
    VALUES (${`owner-member-${org}`}, ${org}, ${`chat-${org}`}, 'person', ${`owner-${org}`}, 'owner', ${createdAt})`;
  yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, agent_id, role, joined_at)
    VALUES (${`lead-member-${org}`}, ${org}, ${`chat-${org}`}, 'agent', ${lead}, 'member', ${createdAt})`;
  yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id)
    VALUES (${lead}, ${org}, 'Lead', 0, '{}', '[]', ${`chat-${org}`})`;
});

const message = (
  org: string,
  messageId: string,
  options: {
    readonly seq?: number;
    readonly agent?: boolean;
    readonly tap?: string;
    readonly chat?: string;
    readonly mentions?: ReadonlyArray<string>;
  } = {},
) =>
  decodeMessage({
    orgId: org,
    chatId: options.chat ?? `chat-${org}`,
    messageId,
    seq: options.seq ?? 1,
    author:
      options.agent === true
        ? {
            _tag: "agent",
            agentId: `lead-${org}`,
            memberId: `lead-member-${org}`,
            ownerPersonId: `owner-${org}`,
            threadId: `thread-${org}`,
          }
        : { _tag: "human", personId: `owner-${org}`, memberId: `owner-member-${org}` },
    authorRole: options.agent === true ? "member" : "owner",
    kind: options.tap === undefined ? "text" : "widget_action",
    body:
      options.tap === undefined
        ? "Can you check the release?"
        : JSON.stringify({ widgetId: "widget", revision: 1, actionId: options.tap }),
    intent: options.agent === true ? "answer" : null,
    mentions: options.mentions ?? [],
    replyTo: null,
    widgetId: null,
    floorRunId: null,
    status: "posted",
    sentBy: null,
    createdAt,
    editedAt: null,
  });

const storeMessage = Effect.fn("test.storeMessage")(function* (row: KinMessage) {
  const sql = yield* SqlClient.SqlClient;
  const agent = row.author._tag === "agent" ? row.author : undefined;
  const human = row.author._tag === "human" ? row.author : undefined;
  yield* sql`INSERT INTO kin_messages (message_id, org_id, chat_id, seq, author_kind, author_person_id,
      author_agent_id, author_owner_person_id, author_thread_id, author_member_id, author_role, kind, body,
      intent, mentions_json, status, created_at)
    VALUES (${row.messageId}, ${row.orgId}, ${row.chatId}, ${row.seq}, ${row.author._tag},
      ${human?.personId ?? null}, ${agent?.agentId ?? null}, ${agent?.ownerPersonId ?? null},
      ${agent?.threadId ?? null}, ${agent?.memberId ?? human?.memberId ?? null}, ${row.authorRole},
      ${row.kind}, ${row.body}, ${row.intent}, ${JSON.stringify(row.mentions)}, ${row.status},
      ${row.createdAt})`;
});

// Records every enqueue attempt and result. `settle` publishes a post the bridge ignores and waits
// until the bridge pulls it: catch-up and every earlier hub event are handled by then.
const start = Effect.fn("test.start")(function* (discussed: ReadonlyArray<string> = []) {
  const attempts: Array<KinEvent> = [];
  const results: Array<{ readonly event: KinEvent; readonly duplicate: boolean }> = [];
  const pulled = yield* Queue.unbounded<string>();
  const queue = yield* KinEventQueue.KinEventQueue;
  const hub = yield* Hub.KinChatHub;
  yield* Layer.build(
    ChatWake.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(KinEventQueue.KinEventQueue, {
            ...queue,
            enqueue: (event) =>
              Effect.sync(() => attempts.push(event)).pipe(
                Effect.andThen(queue.enqueue(event)),
                Effect.tap((result) => Effect.sync(() => results.push(result))),
              ),
          }),
          // The messages the Team room opened a discussion for: KinTeam's to decide and test.
          Layer.mock(KinTeam)({
            personAsked: (message) => Effect.succeed(discussed.includes(message.messageId)),
          }),
          Layer.succeed(Hub.KinChatHub, {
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
      ),
    ),
  );
  let settled = 0;
  const settle = Effect.gen(function* () {
    const id = `settle-${++settled}`;
    yield* hub.publish({
      type: "message.posted",
      orgId: KinOrgId.make("a"),
      message: message("a", id, { agent: true }),
    });
    while ((yield* Queue.take(pulled)) !== id);
  });
  return { attempts, results, settle };
});

const storedEvents = Effect.fn("test.storedEvents")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ json: string; priority: string }>`
    SELECT json, priority FROM kin_events ORDER BY event_id`;
  return yield* Effect.forEach(rows, (row) =>
    decodeEventJson(row.json).pipe(Effect.map((event) => ({ event, priority: row.priority }))),
  );
});

const keys = (events: ReadonlyArray<KinEvent>) => events.map((event) => event.dedupeKey);
const post = (org: string, messageId: string, options: Parameters<typeof message>[2] = {}) =>
  Effect.gen(function* () {
    const hub = yield* Hub.KinChatHub;
    yield* hub.publish({
      type: "message.posted",
      orgId: KinOrgId.make(org),
      message: message(org, messageId, options),
    });
  });

describe("ChatWake", () => {
  it.effect("does not wake the chat's lead from a one-ask tap", () =>
    Effect.gen(function* () {
      yield* seed("a");
      const anchor = message("a", "ask-anchor", { agent: true });
      yield* storeMessage(anchor);
      const repo = yield* Repository.KinChatRepository;
      const widget = {
        orgId: anchor.orgId,
        chatId: anchor.chatId,
        widgetId: KinWidgetId.make("widget"),
        messageId: anchor.messageId,
        widgetClass: "native" as const,
        type: "choice",
        revision: 1,
        state: { askId: "ASK-1" },
        source: null,
        feed: null,
        awaiting: [],
        pinnedAt: null,
        closedAt: createdAt,
        updatedAt: createdAt,
      };
      yield* repo.insertWidget({ ...widget, audience: "chat" });
      const { attempts, settle } = yield* start();
      const tap = {
        ...message("a", "ask-tap", { tap: "choose", seq: 2 }),
        widgetId: widget.widgetId,
      };
      yield* (yield* Hub.KinChatHub).publish({
        type: "message.posted",
        orgId: tap.orgId,
        message: tap,
      });
      yield* settle;
      assert.deepStrictEqual(attempts, []);
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "wakes the lead once for each owner message, widget tap and soft reaction in its chat",
    () =>
      Effect.gen(function* () {
        yield* seed("a");
        yield* storeMessage(message("a", "lead-latest", { seq: 3, agent: true }));
        const { results, settle } = yield* start();
        const hub = yield* Hub.KinChatHub;
        const reaction = (emoji: "👍" | "❤️", woke: boolean, removedAt: string | null = null) =>
          hub.publish({
            type: "reaction.updated",
            orgId: KinOrgId.make("a"),
            chatId: KinChatId.make("chat-a"),
            reaction: {
              orgId: KinOrgId.make("a"),
              chatId: KinChatId.make("chat-a"),
              messageId: KinMessageId.make("lead-latest"),
              memberId: KinMemberId.make("owner-member-a"),
              emoji,
              createdAt,
              removedAt,
            },
            woke,
            by: message("a", "m1").author,
          });
        yield* post("a", "m1");
        yield* post("a", "m1");
        yield* post("a", "tap", { seq: 2, tap: "approve" });
        // Only the chat service decides a reaction is a soft reply; the rest are context.
        yield* reaction("❤️", false);
        yield* reaction("👍", true);
        yield* settle;
        assert.deepStrictEqual(
          results.map((result) => result.duplicate),
          [false, true, false, false],
        );
        // The working line shows as soon as the message is queued, before any wake-up claims it.
        const presence = yield* Presence.KinPresence;
        assert.deepStrictEqual(
          presence
            .lines(KinOrgId.make("a"), KinChatId.make("chat-a"))
            .map((line) => [line.agentId, line.state, line.label, line.wakeupId]),
          [["lead-a", "starting", "Catching up", null]],
        );
        const stored = yield* storedEvents();
        assert.deepStrictEqual(
          stored.map(({ event, priority }) => [event._tag, event.dedupeKey, priority]),
          [
            ["chat.message", "chat-message:m1:lead-a", "P0"],
            ["chat.reaction", `chat-reaction:lead-latest:owner-member-a:👍:${createdAt}`, "P0"],
            ["widget.action", "widget-action:tap:lead-a", "P0"],
          ],
        );
        // Withdrawn before a wake-up claims it: the wake-up is cancelled.
        yield* reaction("👍", false, createdAt);
        yield* settle;
        const sql = yield* SqlClient.SqlClient;
        assert.deepStrictEqual(
          yield* sql`SELECT tag, state FROM kin_events WHERE org_id = 'a' ORDER BY event_id`,
          [
            { tag: "chat.message", state: "queued" },
            { tag: "chat.reaction", state: "expired" },
            { tag: "widget.action", state: "queued" },
          ],
        );
        const event = stored[0]!.event;
        assert.strictEqual(event.agentId, "lead-a");
        assert.match(event.eventId, /^chat-message-[a-f0-9]{32}$/);
        assert.deepStrictEqual(event.provenance, message("a", "m1").author);
        assert.strictEqual(
          stored[2]!.event._tag === "widget.action" && stored[2]!.event.actionId,
          "approve",
        );
      }).pipe(Effect.provide(services)),
  );

  it.effect(
    "shows Queued for a waking reaction behind a running wake-up, gone once withdrawn",
    () =>
      Effect.gen(function* () {
        yield* seed("a");
        yield* storeMessage(message("a", "lead-latest", { seq: 1, agent: true }));
        const { settle } = yield* start();
        const hub = yield* Hub.KinChatHub;
        const presence = yield* Presence.KinPresence;
        const lines = () =>
          presence
            .lines(KinOrgId.make("a"), KinChatId.make("chat-a"))
            .map((line) => [line.state, line.label]);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, model, started_at, status, event_ids)
        VALUES ('running', 'a', 'lead-a', 'fixture', 0, 'running', '[]')`;
        const reaction = (removedAt: string | null) =>
          hub.publish({
            type: "reaction.updated",
            orgId: KinOrgId.make("a"),
            chatId: KinChatId.make("chat-a"),
            reaction: {
              orgId: KinOrgId.make("a"),
              chatId: KinChatId.make("chat-a"),
              messageId: KinMessageId.make("lead-latest"),
              memberId: KinMemberId.make("owner-member-a"),
              emoji: "👎",
              createdAt,
              removedAt,
            },
            woke: removedAt === null,
            by: message("a", "m1").author,
          });
        yield* reaction(null);
        yield* settle;
        assert.deepStrictEqual(lines(), [["starting", "Finishing something else"]]);
        yield* reaction(createdAt);
        yield* settle;
        assert.deepStrictEqual(lines(), []);
      }).pipe(Effect.provide(services)),
  );

  it.effect(
    "wakes the lead on a withdrawn yes it already took up, and only cancels one still queued",
    () =>
      Effect.gen(function* () {
        yield* seed("a");
        yield* storeMessage(message("a", "lead-latest", { seq: 1, agent: true }));
        const { settle } = yield* start();
        const hub = yield* Hub.KinChatHub;
        const sql = yield* SqlClient.SqlClient;
        const later = "1970-01-01T00:00:05.000Z";
        const reaction = (at: string, removedAt: string | null) =>
          hub.publish({
            type: "reaction.updated",
            orgId: KinOrgId.make("a"),
            chatId: KinChatId.make("chat-a"),
            reaction: {
              orgId: KinOrgId.make("a"),
              chatId: KinChatId.make("chat-a"),
              messageId: KinMessageId.make("lead-latest"),
              memberId: KinMemberId.make("owner-member-a"),
              emoji: "👍",
              createdAt: at,
              removedAt,
            },
            woke: true,
            by: message("a", "m1").author,
          });
        const rows = () =>
          sql<{ state: string; withdrawn: number | null }>`SELECT state,
              json_extract(json, '$.withdrawn') AS withdrawn
            FROM kin_events WHERE org_id = 'a' ORDER BY received_at, event_id`;
        // Still queued: withdrawing it only cancels it.
        yield* reaction(createdAt, null);
        yield* reaction(createdAt, later);
        yield* settle;
        assert.deepStrictEqual(yield* rows(), [{ state: "expired", withdrawn: null }]);
        // Already taken up: the lead hears it was withdrawn.
        yield* reaction(later, null);
        yield* sql`UPDATE kin_events SET state = 'claimed' WHERE org_id = 'a' AND state = 'queued'`;
        yield* reaction(later, "1970-01-01T00:00:09.000Z");
        yield* settle;
        assert.deepStrictEqual(yield* rows(), [
          { state: "expired", withdrawn: null },
          { state: "claimed", withdrawn: null },
          { state: "queued", withdrawn: 1 },
        ]);
      }).pipe(Effect.provide(services)),
  );

  // On a plain reply that asks nothing, 👍 and ✅ only stay as the reaction the agent reads next
  // time; 👎 still wakes it.
  it.effect.each([
    { swap: "✅", followup: undefined, answer: null, states: [], kept: ["✅"] },
    { swap: "👎", followup: undefined, answer: "no", states: ["done"], kept: ["👎"] },
    { swap: "✅", followup: "👎", answer: "no", states: ["done"], kept: ["👎"] },
    { swap: "✅", followup: "remove", answer: null, states: [], kept: [] },
    { swap: "remove", followup: undefined, answer: null, states: [], kept: [] },
  ] as const)(
    "on a plain reply, 👍 then $swap (follow-up: $followup) wakes the lead only for a 👎, and keeps the current reaction",
    ({ swap, followup, answer, states, kept }) =>
      Effect.gen(function* () {
        yield* seed("a");
        const target = message("a", "lead-latest", { agent: true });
        yield* storeMessage(target);
        const { settle } = yield* start();
        const chat = yield* ChatService.KinChatService;
        const queue = yield* KinEventQueue.KinEventQueue;
        const react = (emoji: KinReactionEmoji, on = true) =>
          chat.react(
            { _tag: "person", orgId: target.orgId, personId: KinPersonId.make("owner-a") },
            { messageId: target.messageId, emoji, on },
          );
        yield* react("👍");
        yield* settle;
        yield* TestClock.adjust("1 second");
        yield* swap === "remove" ? react("👍", false) : react(swap);
        if (followup !== undefined) {
          yield* TestClock.adjust("1 second");
          yield* followup === "remove" ? react("✅", false) : react(followup);
        }
        yield* settle;
        yield* TestClock.adjust("20 seconds");
        const ready = yield* queue.readyLeads(target.orgId);
        assert.lengthOf(ready, answer === null ? 0 : 1);
        if (answer !== null) {
          const claim = {
            orgId: target.orgId,
            agentId: KinAgentId.make("lead-a"),
            wakeupId: KinWakeupId.make("reaction-wake"),
            model: "fixture",
          };
          const events = yield* Effect.scoped(queue.claim(claim));
          assert.deepStrictEqual(
            events.map((event) =>
              event._tag === "chat.reaction" && !event.withdrawn
                ? reactionAnswer(event.emoji)
                : null,
            ),
            [answer],
          );
          yield* queue.finish({ ...claim, status: "completed" });
        }
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ state: string }>`SELECT state FROM kin_events
          WHERE org_id = ${target.orgId} ORDER BY state, event_id`;
        assert.deepStrictEqual(
          rows.map((row) => row.state),
          [...states],
        );
        const current = yield* sql<{ emoji: string }>`SELECT emoji FROM kin_reactions
          WHERE org_id = ${target.orgId} AND message_id = ${target.messageId} AND removed_at IS NULL
          ORDER BY emoji`;
        assert.deepStrictEqual(
          current.map((row) => row.emoji),
          [...kept],
        );
      }).pipe(Effect.provide(ChatService.layer.pipe(Layer.provideMerge(services)))),
  );

  it.effect(
    "a restricted member's direct chat wakes the lead while they are a co-owner, and stops once demoted",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seed("a");
        // A member restricted from this lead: only promotion lets their direct chat wake it.
        yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at, access)
          VALUES ('mate-a', 'a', 'mate', 'Mate', ${createdAt}, 'member')`;
        yield* sql`INSERT INTO kin_reach_limits (limit_id, org_id, one_kind, one_id, other_kind,
            other_id, set_by_person_id, set_at)
          VALUES ('limit-mate-a', 'a', 'agent', 'lead-a', 'person', 'mate-a', 'owner-a', 0)`;
        yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, direct_key, last_seq, created_at)
          VALUES ('mate-chat-a', 'a', 'direct', 'direct-mate-a', 0, ${createdAt})`;
        yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at)
          VALUES ('mate-member-a', 'a', 'mate-chat-a', 'person', 'mate-a', 'member', ${createdAt})`;
        yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, agent_id, role, joined_at)
          VALUES ('lead-mate-member-a', 'a', 'mate-chat-a', 'agent', 'lead-a', 'member', ${createdAt})`;
        const { results, settle } = yield* start();
        const hub = yield* Hub.KinChatHub;
        const fromMate = (messageId: string, seq: number) =>
          hub.publish({
            type: "message.posted",
            orgId: KinOrgId.make("a"),
            message: decodeMessage({
              ...message("a", messageId, { chat: "mate-chat-a", seq }),
              author: { _tag: "human", personId: "mate-a", memberId: "mate-member-a" },
              authorRole: "member",
            }),
          });
        const woke = () => results.map((result) => result.event.dedupeKey);
        yield* fromMate("before", 1);
        yield* settle;
        assert.deepStrictEqual(woke(), []);
        yield* sql`UPDATE kin_people SET access = 'co_owner' WHERE person_id = 'mate-a'`;
        yield* fromMate("promoted", 2);
        yield* settle;
        assert.deepStrictEqual(woke(), ["chat-message:promoted:lead-a"]);
        yield* sql`UPDATE kin_people SET access = 'member' WHERE person_id = 'mate-a'`;
        yield* fromMate("demoted", 3);
        yield* settle;
        assert.deepStrictEqual(woke(), ["chat-message:promoted:lead-a"]);
      }).pipe(Effect.provide(services)),
  );

  it.effect("never wakes a lead for its own posts or after retirement, live or on catch-up", () =>
    Effect.gen(function* () {
      yield* seed("a");
      yield* seed("b");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE kin_agents SET retired_at = ${createdAt} WHERE agent_id = 'lead-b'`;
      yield* storeMessage(message("b", "missed-by-retired"));
      // Messages stored here pick their own seq; Kin's notices take the chat's next.
      yield* sql`UPDATE kin_chats SET last_seq = 10 WHERE chat_id = 'chat-b'`;
      const { attempts, settle } = yield* start();
      yield* post("a", "reply", { agent: true });
      // The bridge itself skips retired leads; the queue's own refusal is a second line.
      yield* post("b", "to-retired", { seq: 2 });
      yield* post("a", "wake", { seq: 2 });
      yield* settle;
      assert.deepStrictEqual(keys(attempts), ["chat-message:wake:lead-a"]);
      assert.deepStrictEqual(keys((yield* storedEvents()).map(({ event }) => event)), [
        "chat-message:wake:lead-a",
      ]);
      // Writing to it got Kin's fixed line, once per message, and no turn.
      yield* storeMessage(message("b", "while-retired", { seq: 3 }));
      yield* post("b", "while-retired", { seq: 3 });
      yield* post("b", "while-retired", { seq: 3 });
      yield* settle;
      const notices = sql`SELECT message_id, chat_id, kind, body FROM kin_messages
        WHERE org_id = 'b' AND author_kind = 'system' ORDER BY message_id`;
      const line = { chat_id: "chat-b", kind: "system", body: retiredAgentNotice("Lead") };
      assert.deepStrictEqual(yield* notices, [
        { message_id: retiredNoticeId(KinMessageId.make("to-retired")), ...line },
        { message_id: retiredNoticeId(KinMessageId.make("while-retired")), ...line },
      ]);
      assert.deepStrictEqual(keys(attempts), ["chat-message:wake:lead-a"]);
      // Restored, catch-up takes up what it missed while down, never what Kin already answered.
      yield* sql`UPDATE kin_agents SET retired_at = NULL WHERE agent_id = 'lead-b'`;
      const restarted = yield* start();
      yield* restarted.settle;
      assert.deepStrictEqual(keys(restarted.attempts), ["chat-message:missed-by-retired:lead-b"]);
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "in a group, wakes the leads a message names, else the group's lead, live and on catch-up",
    () =>
      Effect.gen(function* () {
        yield* seed("a");
        yield* seed("g", "team_group");
        const sql = yield* SqlClient.SqlClient;
        // A second lead in the group, and one who left it.
        for (const [id, leftAt] of [
          ["growth", null],
          ["gone", createdAt],
        ] as const) {
          yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at)
            VALUES (${id}, 'g', ${id}, 'lead', 'owner-g', ${createdAt})`;
          yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, agent_id, role, joined_at, left_at)
            VALUES (${`${id}-member`}, 'g', 'chat-g', 'agent', ${id}, 'member', ${createdAt}, ${leftAt})`;
          yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id)
            VALUES (${id}, 'g', ${id}, 0, '{}', '[]', 'chat-g')`;
        }
        yield* storeMessage(message("g", "missed", { mentions: ["growth-member"] }));
        const { attempts, settle } = yield* start(["talked-over"]);
        yield* post("g", "unnamed", { seq: 2 });
        yield* post("g", "named", { seq: 3, mentions: ["growth-member"] });
        yield* post("g", "both", { seq: 4, mentions: ["lead-member-g", "growth-member"] });
        // A discussion of the agents it names answers it, so neither gets a plain reply turn.
        yield* post("g", "talked-over", { seq: 4, mentions: ["lead-member-g", "growth-member"] });
        // A lead's own post names another lead and wakes nobody; nor does naming one who left.
        yield* post("g", "from-lead", { seq: 5, agent: true, mentions: ["growth-member"] });
        yield* post("g", "left", { seq: 6, mentions: ["gone-member"] });
        yield* settle;
        yield* sql`UPDATE kin_chats SET lead_agent_id = 'growth' WHERE chat_id = 'chat-g'`;
        yield* post("g", "new-lead", { seq: 7 });
        yield* settle;
        assert.deepStrictEqual(keys(attempts), [
          "chat-message:missed:growth",
          "chat-message:unnamed:lead-g",
          "chat-message:named:growth",
          "chat-message:both:lead-g",
          "chat-message:both:growth",
          // Nobody it names is here, so the group's lead takes it.
          "chat-message:left:lead-g",
          "chat-message:new-lead:growth",
        ]);
      }).pipe(Effect.provide(services)),
  );

  it.effect("with no memory repository, each chat with an agent hears why once, in one line", () =>
    Effect.gen(function* () {
      yield* seed("a");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE kin_chats SET last_seq = 10 WHERE chat_id = 'chat-a'`;
      const hub = yield* Hub.KinChatHub;
      const pulled = yield* Queue.unbounded<string>();
      yield* Layer.build(
        ChatWake.unconfiguredLayer.pipe(
          Layer.provide(
            Layer.succeed(Hub.KinChatHub, {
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
        ),
      );
      for (const id of ["first", "second"]) {
        yield* post("a", id, { seq: id === "first" ? 2 : 3 });
        while ((yield* Queue.take(pulled)) !== id);
      }
      const settle = "settle-no-memory";
      yield* post("a", settle, { agent: true });
      while ((yield* Queue.take(pulled)) !== settle);
      const notices = yield* sql<{ body: string }>`SELECT body FROM kin_messages
        WHERE org_id = 'a' AND author_kind = 'system' ORDER BY message_id`;
      assert.lengthOf(notices, 1);
      assert.match(notices[0]!.body, /^Lead can't answer: this server has no memory repository/);
    }).pipe(Effect.provide(services)),
  );

  it.effect("catches up on owner messages the lead has not answered since its last post", () =>
    Effect.gen(function* () {
      yield* seed("a");
      yield* storeMessage(message("a", "answered", { seq: 1 }));
      yield* storeMessage(message("a", "lead-reply", { seq: 2, agent: true }));
      yield* storeMessage(message("a", "unanswered", { seq: 3 }));
      const { results, settle } = yield* start();
      yield* post("a", "live", { seq: 4 });
      yield* settle;
      assert.deepStrictEqual(keys(results.map((result) => result.event)), [
        "chat-message:unanswered:lead-a",
        "chat-message:live:lead-a",
      ]);
      assert.deepStrictEqual(keys((yield* storedEvents()).map(({ event }) => event)).toSorted(), [
        "chat-message:live:lead-a",
        "chat-message:unanswered:lead-a",
      ]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("stores one event when catch-up and live delivery see the same message", () =>
    Effect.gen(function* () {
      yield* seed("a");
      // Committed before catch-up reads, and published to the already subscribed bridge.
      yield* storeMessage(message("a", "both"));
      const { results, settle } = yield* start();
      yield* post("a", "both");
      yield* settle;
      assert.deepStrictEqual(
        results.map((result) => [result.event.dedupeKey, result.duplicate]),
        [
          ["chat-message:both:lead-a", false],
          ["chat-message:both:lead-a", true],
        ],
      );
      assert.lengthOf(yield* storedEvents(), 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("counts only posts a lead could answer toward the catch-up limit", () =>
    Effect.gen(function* () {
      yield* seed("a");
      const sql = yield* SqlClient.SqlClient;
      // A group where every post names another lead, and a retired lead's direct chat, each
      // busier than the limit.
      yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, last_seq, created_at)
        VALUES ('group-a', 'a', 'team_group', 0, ${createdAt})`;
      yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, agent_id, role, joined_at)
        VALUES ('lead-group-member', 'a', 'group-a', 'agent', 'lead-a', 'member', ${createdAt})`;
      yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at)
        VALUES ('other-a', 'a', 'Other', 'lead', 'owner-a', ${createdAt})`;
      yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, agent_id, role, joined_at)
        VALUES ('other-group-member', 'a', 'group-a', 'agent', 'other-a', 'member', ${createdAt})`;
      yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at, retired_at)
        VALUES ('old-a', 'a', 'Old', 'lead', 'owner-a', ${createdAt}, ${createdAt})`;
      yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, direct_key, last_seq, created_at)
        VALUES ('old-chat', 'a', 'direct', 'direct-old', 0, ${createdAt})`;
      yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, agent_id, role, joined_at)
        VALUES ('old-member', 'a', 'old-chat', 'agent', 'old-a', 'member', ${createdAt})`;
      yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id)
        VALUES ('old-a', 'a', 'Old', 0, '{}', '[]', 'old-chat')`;
      // Their ids sort above the direct post, so either one counted would push it out.
      for (let seq = 1; seq <= 200; seq++) {
        const n = String(seq).padStart(3, "0");
        yield* storeMessage(
          message("a", `z-group-${n}`, { seq, chat: "group-a", mentions: ["other-group-member"] }),
        );
        yield* storeMessage(message("a", `y-retired-${n}`, { seq, chat: "old-chat" }));
      }
      yield* storeMessage(message("a", "a-direct"));
      const { attempts, settle } = yield* start();
      yield* settle;
      assert.deepStrictEqual(keys(attempts), ["chat-message:a-direct:lead-a"]);
      // Nor is any of them a skipped message: no lead would have answered them.
      assert.deepStrictEqual(yield* sql`SELECT ref FROM kin_offline_skips ORDER BY ref`, []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("limits catch-up per organization, so a busy one cannot starve another", () =>
    Effect.gen(function* () {
      yield* seed("a");
      yield* seed("b");
      for (let seq = 1; seq <= 201; seq++)
        yield* storeMessage(message("a", `m${String(seq).padStart(3, "0")}`, { seq }));
      // Sorts below org a's ids, so a single global limit would drop it.
      yield* storeMessage(message("b", "b-quiet"));
      // A day and a half old is skipped; two months old is past what is kept at all.
      const dayAndHalf = -36 * 60 * 60_000;
      for (const [id, at, seq] of [
        ["old", dayAndHalf, 300],
        ["ancient", -60 * 24 * 60 * 60_000, 301],
      ] as const)
        yield* storeMessage({
          ...message("a", id, { seq }),
          createdAt: DateTime.formatIso(DateTime.makeUnsafe(at)),
        });
      const { results, settle } = yield* start();
      yield* settle;
      const woken = results.map((result) => result.event);
      assert.strictEqual(woken.filter((event) => event.orgId === "a").length, 200);
      assert.deepStrictEqual(keys(woken.filter((event) => event.orgId === "b")), [
        "chat-message:b-quiet:lead-b",
      ]);
      const sql = yield* SqlClient.SqlClient;
      assert.deepStrictEqual(
        yield* sql`SELECT org_id AS "orgId", kind, ref, reason, at FROM kin_offline_skips
          ORDER BY at`,
        [
          { orgId: "a", kind: "message", ref: "old", reason: "older_than_a_day", at: dayAndHalf },
          { orgId: "a", kind: "message", ref: "m001", reason: "over_the_count", at: 0 },
        ],
      );
    }).pipe(Effect.provide(services)),
  );

  it("keeps the every-organization chat stream away from tools and transports", () => {
    // KinChatHub sits in KinServer.services, which the MCP toolkits receive.
    const root = NodePath.resolve(import.meta.dirname, "../..");
    const readers = (NodeFS.readdirSync(root, { recursive: true }) as Array<string>)
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
      .map((file) => file.split(NodePath.sep).join("/"))
      .filter((file) =>
        /\bsubscribeAll\b/.test(NodeFS.readFileSync(NodePath.join(root, file), "utf8")),
      )
      .toSorted();
    assert.deepStrictEqual(readers, [
      "kin/chat/KinChatHub.ts",
      "kin/lead/ChatWake.ts",
      "kin/lead/layer.ts",
      "kin/push/KinPushDispatch.ts",
      // Its own week cards only, to render a preview or post what is due; nothing leaves it.
      "kin/social/SocialService.ts",
    ]);
  });
  it.effect(
    "wakes a lead for another person's direct message unless the pair is restricted, a bounded number of times a day",
    () =>
      Effect.gen(function* () {
        yield* seed("a");
        const sql = yield* SqlClient.SqlClient;
        const hub = yield* Hub.KinChatHub;
        yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at)
          VALUES ('mate', 'a', 'mate', 'Mate', ${createdAt})`;
        yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, direct_key, last_seq, created_at)
          VALUES ('mate-chat', 'a', 'direct', 'mate:lead-a', 0, ${createdAt})`;
        yield* sql`INSERT INTO kin_budget_limits (org_id, limits_json) VALUES ('a', ${limited})`;
        yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at)
          VALUES ('mate-member', 'a', 'mate-chat', 'person', 'mate', 'member', ${createdAt})`;
        yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, agent_id, role, joined_at)
          VALUES ('lead-in-mate-chat', 'a', 'mate-chat', 'agent', 'lead-a', 'member', ${createdAt})`;
        const { attempts, settle } = yield* start();
        const say = (messageId: string, seq: number) =>
          hub.publish({
            type: "message.posted",
            orgId: KinOrgId.make("a"),
            message: decodeMessage({
              ...message("a", messageId, { chat: "mate-chat", seq }),
              author: { _tag: "human", personId: "mate", memberId: "mate-member" },
              authorRole: "member",
            }),
          });
        const notices = sql<{ body: string }>`SELECT body FROM kin_messages
          WHERE org_id = 'a' AND chat_id = 'mate-chat' AND author_kind = 'system' ORDER BY seq`;

        const restrict = (limitId: string) =>
          sql`INSERT INTO kin_reach_limits (limit_id, org_id, one_kind, one_id, other_kind,
              other_id, set_by_person_id, set_at)
            VALUES (${limitId}, 'a', 'agent', 'lead-a', 'person', 'mate', 'owner-a', 0)`;
        // Being in the chat is not enough while the pair is restricted, whatever grant is stored.
        yield* restrict("limit-1");
        yield* sql`INSERT INTO kin_lead_access (org_id, agent_id, person_id, granted_by, granted_at)
          VALUES ('a', 'lead-a', 'mate', 'owner-a', 0)`;
        yield* say("uninvited", 1);
        yield* settle;
        assert.deepStrictEqual(keys(attempts), []);

        yield* sql`UPDATE kin_reach_limits SET lifted_at = 1, lifted_by_person_id = 'owner-a'`;
        for (const [index, id] of ["first", "second", "third", "fourth"].entries())
          yield* say(id, index + 2);
        // The owner's own chat is never counted.
        yield* post("a", "owners", { seq: 2 });
        yield* settle;
        assert.deepStrictEqual(keys(attempts), [
          "chat-message:first:lead-a",
          "chat-message:second:lead-a",
          "chat-message:owners:lead-a",
        ]);
        // Told once, however many more arrive that hour.
        const capped = {
          body: "Lead has answered as much as it can for you today and didn't see your last message. Send it again later.",
        };
        assert.deepStrictEqual(yield* notices, [capped]);
        // An hour on and still capped, the next one hears it again rather than silence.
        yield* TestClock.adjust("61 minutes");
        yield* say("an-hour-on", 6);
        yield* say("and-another", 7);
        yield* settle;
        assert.deepStrictEqual(yield* notices, [capped, capped]);

        // With no limit for teammates' turns the cap is lifted; a limit again restores it.
        const setLimits = (json: string) =>
          sql`UPDATE kin_budget_limits SET limits_json = ${json} WHERE org_id = 'a'`;
        yield* setLimits('{"leadUnits":null,"workerUnits":null}');
        yield* say("no-limit", 8);
        yield* settle;
        assert.include(keys(attempts), "chat-message:no-limit:lead-a");
        yield* setLimits(limited);
        yield* say("limited-again", 9);
        yield* settle;
        assert.notInclude(keys(attempts), "chat-message:limited-again:lead-a");
        assert.deepStrictEqual(yield* notices, [capped, capped]);

        // The turns age out a day after they were asked for.
        yield* TestClock.adjust("25 hours");
        yield* say("next-day", 10);
        yield* settle;
        assert.include(keys(attempts), "chat-message:next-day:lead-a");

        yield* restrict("limit-2");
        yield* say("after", 11);
        yield* settle;
        assert.notInclude(keys(attempts), "chat-message:after:lead-a");
        assert.lengthOf(yield* notices, 2);
      }).pipe(
        Effect.provide(
          Layer.merge(
            services,
            ConfigProvider.layer(ConfigProvider.fromUnknown({ KIN_TEAMMATE_DAILY_TURNS: 2 })),
          ),
        ),
      ),
  );
  it.effect("counts a teammate's group messages and taps toward the same daily cap", () =>
    Effect.gen(function* () {
      yield* seed("a");
      const sql = yield* SqlClient.SqlClient;
      const hub = yield* Hub.KinChatHub;
      yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at)
        VALUES ('mate', 'a', 'mate', 'Mate', ${createdAt})`;
      yield* sql`INSERT INTO kin_lead_access (org_id, agent_id, person_id, granted_by, granted_at)
        VALUES ('a', 'lead-a', 'mate', 'owner-a', 0)`;
      yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, direct_key, last_seq, created_at)
        VALUES ('mate-chat', 'a', 'direct', 'mate:lead-a', 0, ${createdAt}),
          ('group', 'a', 'team_group', NULL, 0, ${createdAt})`;
      yield* sql`INSERT INTO kin_budget_limits (org_id, limits_json) VALUES ('a', ${limited})`;
      yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, agent_id, role, joined_at)
        VALUES ('mate-member', 'a', 'mate-chat', 'person', 'mate', NULL, 'member', ${createdAt}),
          ('lead-in-mate-chat', 'a', 'mate-chat', 'agent', NULL, 'lead-a', 'member', ${createdAt}),
          ('mate-in-group', 'a', 'group', 'person', 'mate', NULL, 'member', ${createdAt}),
          ('owner-in-group', 'a', 'group', 'person', 'owner-a', NULL, 'owner', ${createdAt}),
          ('lead-in-group', 'a', 'group', 'agent', NULL, 'lead-a', 'member', ${createdAt})`;
      const { attempts, settle } = yield* start();
      const say = (messageId: string, seq: number, chat: string, tap?: string) =>
        hub.publish({
          type: "message.posted",
          orgId: KinOrgId.make("a"),
          message: decodeMessage({
            ...message("a", messageId, { chat, seq, ...(tap === undefined ? {} : { tap }) }),
            author: {
              _tag: "human",
              personId: "mate",
              memberId: chat === "group" ? "mate-in-group" : "mate-member",
            },
            authorRole: "member",
          }),
        });
      const notices = sql<{ chat: string; body: string }>`SELECT chat_id AS chat, body
        FROM kin_messages WHERE org_id = 'a' AND author_kind = 'system' ORDER BY chat_id`;

      // Restricted from the lead, the group is no way to wake it, and the room hears nothing.
      yield* sql`INSERT INTO kin_reach_limits (limit_id, org_id, one_kind, one_id, other_kind,
          other_id, set_by_person_id, set_at)
        VALUES ('limit-group', 'a', 'agent', 'lead-a', 'person', 'mate', 'owner-a', 0)`;
      yield* say("group-restricted", 1, "group");
      yield* settle;
      assert.deepStrictEqual(keys(attempts), []);
      yield* sql`UPDATE kin_reach_limits SET lifted_at = 1, lifted_by_person_id = 'owner-a'`;
      yield* say("group-first", 2, "group");
      yield* say("group-tap", 3, "group", "approve");
      // The day's turns are used up in the group, so the direct chat and the group both stop.
      yield* say("direct-after", 1, "mate-chat");
      yield* say("group-after", 4, "group");
      yield* hub.publish({
        type: "message.posted",
        orgId: KinOrgId.make("a"),
        message: decodeMessage({
          ...message("a", "owner-in-group", { chat: "group", seq: 5 }),
          author: { _tag: "human", personId: "owner-a", memberId: "owner-in-group" },
        }),
      });
      yield* settle;
      assert.deepStrictEqual(keys(attempts), [
        "chat-message:group-first:lead-a",
        "widget-action:group-tap:lead-a",
        "chat-message:owner-in-group:lead-a",
      ]);
      assert.deepStrictEqual(yield* notices, [
        {
          chat: "group",
          body: "Lead has answered as much as it can for Mate today and didn't see their last message. Mate can send it again later.",
        },
        {
          chat: "mate-chat",
          body: "Lead has answered as much as it can for you today and didn't see your last message. Send it again later.",
        },
      ]);
    }).pipe(
      Effect.provide(
        Layer.merge(
          services,
          ConfigProvider.layer(ConfigProvider.fromUnknown({ KIN_TEAMMATE_DAILY_TURNS: 2 })),
        ),
      ),
    ),
  );
});
