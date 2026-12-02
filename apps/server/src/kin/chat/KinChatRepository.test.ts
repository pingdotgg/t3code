import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as DateTime from "effect/DateTime";
import { EventId } from "@t3tools/contracts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import { CommandId, MessageId } from "@t3tools/contracts";
import { startWakeupRun, authorityLayer } from "./WakeupAuthority.testkit.ts";
import type { McpThreadCaller } from "../../mcp/McpInvocationContext.ts";
import { assert, describe, it } from "@effect/vitest";
import {
  KIN_TEAM_ROOM_TEAM_ID,
  KinOrgId,
  KinPersonId,
  KinAgentId,
  KinChatId,
  KinMemberId,
  KinMessageId,
  KinWidgetId,
  KinWakeupId,
  KinWaitingId,
  KinChat,
  KinChatMember,
  KinMessage,
  KinWidget,
  ThreadId,
  TurnItemId,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Tracer from "effect/Tracer";
import * as Repository from "./KinChatRepository.ts";

const decodeMessage = Schema.decodeSync(KinMessage);
const encodeMessage = Schema.encodeSync(KinMessage);
const decodeMessageId = Schema.decodeSync(KinMessageId);
const decodeMemberId = Schema.decodeSync(KinMemberId);
const decodePersonId = Schema.decodeSync(KinPersonId);
const decodeChatId = Schema.decodeSync(KinChatId);
const decodeThreadId = Schema.decodeSync(ThreadId);
const decodeWidgetId = Schema.decodeSync(KinWidgetId);
const decodeAgentId = Schema.decodeSync(KinAgentId);
const decodeWaitingId = Schema.decodeSync(KinWaitingId);
const decodeOrgId = Schema.decodeSync(KinOrgId);
const decodeTurnItemId = Schema.decodeSync(TurnItemId);

const timestamp = "2026-11-07T00:00:00.000Z";
const later = "2026-11-07T01:00:00.000Z";
const orgId = decodeOrgId("org-b");
const personId = decodePersonId("owner");
const agentId = decodeAgentId("lead");
const threadId = decodeThreadId("lead-thread");
const chatId = decodeChatId("chat");
const memberId = decodeMemberId("owner-member");
const agentMemberId = decodeMemberId("lead-member");
const widgetId = decodeWidgetId("widget");
const waitingId = decodeWaitingId("waiting");
const scope = { orgId, chatId, memberId };
const chat: KinChat = {
  orgId,
  chatId,
  kind: "direct",
  title: null,
  teamId: null,
  lastSeq: 0,
  lastMessageAt: null,
  createdAt: timestamp,
  archivedAt: null,
  leadAgentId: null,
};
const owner: KinChatMember = {
  orgId,
  chatId,
  memberId,
  principal: { _tag: "person", personId },
  role: "owner",
  joinedAt: timestamp,
  leftAt: null,
  mutedUntil: null,
};
const agentMember: KinChatMember = {
  ...owner,
  memberId: agentMemberId,
  principal: { _tag: "agent", agentId },
  role: "member",
};
const caller: McpThreadCaller = {
  threadId,
  providerSessionId: "provider-session",
  providerInstanceId: ProviderInstanceId.make("codex"),
};
const message = (id: string, overrides: Partial<Omit<KinMessage, "seq">> = {}) =>
  ({
    caller,
    orgId,
    chatId,
    audience: "chat",
    messageId: decodeMessageId(id),
    author: { _tag: "human", personId, memberId },
    authorRole: "owner",
    kind: "text",
    body: id,
    intent: null,
    mentions: [agentMemberId],
    replyTo: null,
    widgetId: null,
    floorRunId: null,
    status: "posted",
    sentBy: null,
    createdAt: timestamp,
    editedAt: null,
    ...overrides,
    clientMessageId: { kind: "send", id },
  }) satisfies Omit<KinMessage, "seq" | "clientMessageId"> & {
    audience: "chat";
    caller: McpThreadCaller;
    clientMessageId: { kind: "send" | "act"; id: string };
  };
const widget: KinWidget = {
  orgId,
  chatId,
  widgetId,
  messageId: decodeMessageId("first"),
  widgetClass: "native",
  type: "task",
  revision: 1,
  state: { title: "Work", items: [1, true, null] },
  source: { threadId, itemId: decodeTurnItemId("item") },
  feed: { kind: "thread", key: "lead-thread" },
  awaiting: [personId],
  pinnedAt: timestamp,
  closedAt: null,
  updatedAt: timestamp,
};
const database = authorityLayer;
const layer = Layer.provideMerge(Repository.layer, database);
const seed = Effect.gen(function* () {
  const repo = yield* Repository.KinChatRepository;
  yield* repo.insertOrg({ orgId, name: "Kin", createdAt: timestamp });
  yield* repo.insertPerson({
    orgId,
    personId,
    handle: "owner",
    displayName: "Owner",
    githubLogin: null,
    createdAt: timestamp,
  });
  yield* repo.insertAgent({
    orgId,
    agentId,
    displayName: "Lead",
    role: "lead" as const,
    ownerPersonId: personId,
    createdAt: timestamp,
  });
  yield* repo.registerAgentThread({
    orgId,
    agentId,
    threadId,
    startedAt: timestamp,
    endedAt: null,
  });
  yield* repo.createChat({ ...chat, directKey: "owner:lead" });
  yield* repo.addMember(owner);
  yield* repo.addMember(agentMember);
  return repo;
});

describe("KinChatRepository", () => {
  it.effect.each(["current", "foreign"] as const)(
    "places only the turn's own figures (%s), named first and the rest at its end",
    (lane) =>
      Effect.gen(function* () {
        const repo = yield* seed;
        const sql = yield* SqlClient.SqlClient;
        const wakeupId = KinWakeupId.make("page-turn");
        yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id)
          VALUES (${agentId}, ${orgId}, 'Lead', 0, '{}', '[]', ${chatId})`;
        yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, thread_id, model, started_at, status, event_ids)
        VALUES (${wakeupId}, ${orgId}, ${agentId}, ${threadId}, 'test', 0, 'running', '[]')`;
        const figures = [
          {
            _tag: "visual" as const,
            title: "First",
            attachmentId: "kin-chat-first-html",
            height: 90,
          },
          {
            _tag: "visual" as const,
            title: "Second",
            attachmentId: "kin-chat-second-html",
            height: 90,
          },
        ];
        for (const [index, embed] of figures.entries())
          yield* sql`INSERT INTO kin_turn_figures
          (org_id, figure_id, wakeup_id, agent_id, chat_id, kind, embed_json, attachment_id, created_at)
          VALUES (${orgId}, ${`f_example00${index}`}, ${lane === "current" ? wakeupId : index === 0 ? "other-turn" : wakeupId}, ${agentId},
            ${lane === "foreign" && index === 1 ? "other-chat" : chatId}, 'visual',
            ${JSON.stringify(embed)}, ${embed.attachmentId}, ${index})`;
        const body = "Takeaway.\n\n![Second](kin-figure:f_example001)\n\n## Tasks\nOne due.";
        const posted = yield* repo.insertMessage({
          ...message("page", {
            body,
            author: {
              _tag: "agent",
              agentId,
              memberId: agentMemberId,
              ownerPersonId: personId,
              threadId,
            },
          }),
          wakeupId,
          placeReplyFigures: true,
        });
        assert.strictEqual(posted.sourceWakeupId, wakeupId);
        const page = yield* repo.history({ orgId, chatId, beforeSeq: posted.seq + 1, limit: 10 });
        assert.strictEqual(page.messages[0]?.sourceWakeupId, wakeupId);
        assert.notInclude(posted.body, "kin-figure:");
        if (lane === "current") {
          assert.deepStrictEqual(posted.embeds, [...figures].reverse());
          assert.isBelow(posted.body.indexOf("f_example001"), posted.body.indexOf("## Tasks"));
          assert.isAbove(posted.body.indexOf("f_example000"), posted.body.indexOf("## Tasks"));
          assert.strictEqual(
            Option.getOrThrow(yield* repo.attachmentChat("kin-chat-first-html")).messageId,
            posted.messageId,
          );
        } else {
          assert.isUndefined(posted.embeds);
          assert.include(posted.body, "\nSecond\n");
          assert.isTrue(Option.isNone(yield* repo.attachmentChat("kin-chat-first-html")));
        }
      }).pipe(Effect.provide(layer)),
  );

  it.effect("only an ordinary same-lane ask carries its wait flag to the reader", () =>
    Effect.gen(function* () {
      const repo = yield* seed;
      const sql = yield* SqlClient.SqlClient;
      const wakeupId = KinWakeupId.make("tidewater-turn");
      yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id)
        VALUES (${agentId}, ${orgId}, 'Lead', 0, '{}', '[]', ${chatId})`;
      yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, thread_id, model, started_at, status, event_ids)
        VALUES (${wakeupId}, ${orgId}, ${agentId}, ${threadId}, 'test', 0, 'running', '[]')`;
      const key = `kin-ask:${wakeupId}:12345678901234567890123456789012`;
      const author = {
        _tag: "agent",
        agentId,
        memberId: agentMemberId,
        ownerPersonId: personId,
        threadId,
      } as const;
      const cases = [
        { id: "ordinary", clientId: key, widget: "choice:ordinary", wait: true },
        { id: "mail", clientId: "kin-connection-ask:mail", widget: "choice:mail" },
        { id: "money", clientId: null, widget: "choice:card-kin-receipt:money" },
        {
          id: "money-ask",
          clientId: `kin-ask:${wakeupId}:abcdef0123456789abcdef0123456789`,
          widget: "choice:money-ask",
          action: true,
        },
        { id: "approval", clientId: null, widget: "kin-approval:approval" },
        {
          id: "control",
          clientId: `kin-quiet-run:${wakeupId}:1`,
          widget: "choice:control",
          host: true,
        },
        { id: "chart", clientId: "kin-chart:chart", widget: "chart:chart" },
        { id: "out-of-lane", clientId: "kin-ask-for:out-of-lane", widget: "choice:out-of-lane" },
        {
          id: "other-wake",
          clientId: key.replace(wakeupId, "another-turn"),
          widget: "choice:other-wake",
        },
        { id: "human", clientId: key, widget: "choice:human", human: true },
      ] as const;
      for (const card of cases) {
        const human = "human" in card;
        const host = "host" in card;
        const anchor = yield* repo.insertMessage({
          ...message(card.id, human ? { body: "" } : { body: "", author, intent: "question" }),
          ...(human || host ? {} : { wakeupId }),
          ...(host ? { serverPosted: true } : {}),
          clientMessageId: card.clientId === null ? null : { kind: "send", id: card.clientId },
        });
        yield* repo.insertWidget({
          ...widget,
          messageId: anchor.messageId,
          widgetId: KinWidgetId.make(card.widget),
          type: card.widget.startsWith("choice:") ? "choice" : card.id,
          state: {
            question: "Record the Tidewater Freight payment?",
            detail: null,
            options: [
              {
                optionId: "option-1",
                label: "Record the payment",
                ...("action" in card ? { action: { line: "Record payment on INV-1" } } : {}),
              },
              { optionId: "option-2", label: "Leave it open" },
            ],
            answer: null,
          },
          audience: "chat",
        });
        const waiting = {
          orgId,
          chatId,
          personId,
          waitingId: KinWaitingId.make(`waiting:${card.id}`),
          messageId: anchor.messageId,
          widgetId: KinWidgetId.make(card.widget),
          createdAt: timestamp,
          resolvedAt: null,
          resolution: null,
        } as const;
        if (card.id === "approval")
          assert.isTrue(yield* repo.addApprovalWaiting({ ...waiting, reason: "approval" }));
        else assert.isTrue(yield* repo.addWaiting({ ...waiting, reason: "question" }));
      }
      const result = yield* repo.resume({ ...scope, afterSeq: 0 });
      const decoded = result.messages.map((row) => decodeMessage(encodeMessage(row)));
      assert.deepStrictEqual(
        decoded.map((row) => [row.messageId, row.ordinaryTurnAsk, row.clientMessageId]),
        cases.map((card) => [
          card.id,
          "wait" in card ? card.wait : undefined,
          "human" in card ? key : undefined,
        ]),
      );
      const waiting = yield* repo.listOpenWaiting({ orgId, personId });
      assert.deepStrictEqual(
        waiting.map((row) => [row.waitingId, row.ordinaryTurnAsk]),
        cases
          .map((card) => [`waiting:${card.id}`, "wait" in card ? { agentId, wakeupId } : undefined])
          .sort(([a], [b]) => String(a).localeCompare(String(b))),
      );
      const ordinary = yield* repo.getWaiting({
        orgId,
        waitingId: KinWaitingId.make("waiting:ordinary"),
      });
      assert.deepStrictEqual(Option.getOrThrow(ordinary).ordinaryTurnAsk, { agentId, wakeupId });
      yield* sql`UPDATE kin_chats SET team_id = ${KIN_TEAM_ROOM_TEAM_ID} WHERE org_id = ${orgId} AND chat_id = ${chatId}`;
      const team = yield* repo.resume({ ...scope, afterSeq: 0 });
      assert.isUndefined(
        team.messages.find((row) => row.messageId === "ordinary")?.ordinaryTurnAsk,
      );
      assert.isUndefined(
        (yield* repo.listOpenWaiting({ orgId, personId })).find(
          (row) => row.waitingId === "waiting:ordinary",
        )?.ordinaryTurnAsk,
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "round-trips records, deduplicates direct chats and sends, and separates action ids",
    () =>
      Effect.gen(function* () {
        const repo = yield* seed;
        const org = { orgId, name: "Kin", createdAt: timestamp };
        assert.deepStrictEqual(Option.getOrThrow(yield* repo.getOrg({ orgId })), org);
        assert.deepStrictEqual(yield* repo.listAllOrgs(), [org]);
        const person = {
          orgId,
          personId,
          handle: "owner",
          displayName: "Owner",
          githubLogin: null,
          access: "member" as const,
        };
        assert.deepStrictEqual(
          Option.getOrThrow(yield* repo.getPerson({ orgId, personId })),
          person,
        );
        assert.deepStrictEqual(yield* repo.listPeople({ orgId }), [person]);
        const agent = {
          orgId,
          agentId,
          displayName: "Lead",
          role: "lead" as const,
          ownerPersonId: personId,
        };
        assert.deepStrictEqual(Option.getOrThrow(yield* repo.getAgent({ orgId, agentId })), {
          ...agent,
          retiredAt: null,
          pausedAt: null,
        });
        assert.deepStrictEqual(yield* repo.listAgents({ orgId }), [{ ...agent, retiredAt: null }]);
        assert.deepStrictEqual(
          yield* repo.createChat({
            ...chat,
            chatId: decodeChatId("duplicate"),
            directKey: "owner:lead",
          }),
          chat,
        );
        assert.deepStrictEqual(yield* repo.listChats({ orgId }), [chat]);
        assert.deepStrictEqual(yield* repo.listMembers(scope), [agentMember, owner]);
        assert.deepStrictEqual(yield* repo.listMembersByPerson({ orgId, personId }), [owner]);
        assert.deepStrictEqual(yield* repo.listMembersByAgent({ orgId, agentId }), [agentMember]);
        assert.deepStrictEqual(Option.getOrThrow(yield* repo.getMember(scope)), owner);
        const indexSql = yield* SqlClient.SqlClient;
        for (const [principal, column] of [
          [owner.principal, "person_id"],
          [agentMember.principal, "agent_id"],
        ] as const) {
          assert.isTrue(Option.isSome(yield* repo.activeMember({ ...scope, principal })));
          const plan = yield* indexSql<{
            detail: string;
          }>`EXPLAIN QUERY PLAN ${Repository.activeMemberStatement(indexSql, { ...scope, principal })}`;
          assert.isTrue(plan.some((row) => row.detail.includes(`(chat_id=? AND ${column}=?)`)));
        }

        for (const retry of [owner, agentMember]) {
          assert.deepStrictEqual(yield* repo.addMember(retry), retry);
        }
        assert.deepStrictEqual(
          yield* repo.registerAgentThread({
            orgId,
            agentId,
            threadId,
            startedAt: later,
            endedAt: null,
          }),
          { orgId, agentId, threadId, startedAt: timestamp, endedAt: null },
        );
        const secondPerson = decodePersonId("second-person");
        yield* repo.insertPerson({
          orgId,
          personId: secondPerson,
          handle: "second",
          displayName: "Second",
          githubLogin: null,
          createdAt: timestamp,
        });
        for (const retry of [
          {
            ...owner,
            memberId: decodeMemberId("second-owner"),
            principal: { _tag: "person", personId: secondPerson },
          },
          { ...owner, principal: { _tag: "person", personId: secondPerson } },
          { ...owner, memberId: decodeMemberId("retry-member") },
          { ...agentMember, memberId: decodeMemberId("retry-agent-member") },
          { ...agentMember, memberId },
        ] as const) {
          const failure = yield* Effect.flip(repo.addMember(retry));
          assert.strictEqual(failure._tag, "KinChatError");
          if (failure._tag === "KinChatError") assert.strictEqual(failure.reason, "not_allowed");
        }
        yield* repo.insertAgent({
          orgId,
          agentId: decodeAgentId("second"),
          ownerPersonId: personId,
          displayName: "Second",
          role: "lead",
          createdAt: timestamp,
        });
        const conflict = yield* Effect.flip(
          repo.registerAgentThread({
            orgId,
            threadId,
            agentId: decodeAgentId("second"),
            startedAt: timestamp,
            endedAt: null,
          }),
        );
        assert.strictEqual(conflict._tag, "KinChatError");
        if (conflict._tag === "KinChatError") assert.strictEqual(conflict.reason, "not_allowed");
        for (const input of [
          { ...chat, kind: "direct", directKey: null },
          { ...chat, kind: "team_group", directKey: "invalid" },
        ] as const) {
          const failure = yield* Effect.flip(repo.createChat(input));
          assert.strictEqual(failure._tag, "KinChatError");
          if (failure._tag === "KinChatError") assert.strictEqual(failure.reason, "invalid_state");
        }
        for (const write of [
          repo
            .addMember({
              ...owner,
              memberId: decodeMemberId("already-left"),
              principal: { _tag: "person", personId: secondPerson },
              leftAt: later,
            })
            .pipe(Effect.asVoid),
          repo
            .registerAgentThread({
              orgId,
              agentId,
              threadId: decodeThreadId("already-ended"),
              startedAt: timestamp,
              endedAt: later,
            })
            .pipe(Effect.asVoid),
        ]) {
          const failure = yield* Effect.flip(write);
          assert.strictEqual(failure._tag, "KinChatError");
          if (failure._tag === "KinChatError") assert.strictEqual(failure.reason, "invalid_state");
        }
        const initialChat = { ...chat, lastSeq: 99 };
        const team = yield* repo.createChat({
          ...initialChat,
          chatId: decodeChatId("team"),
          kind: "team_group",
          directKey: null,
        });
        assert.strictEqual(team.lastSeq, 0);
        assert.deepStrictEqual(
          yield* repo.createChat({ ...chat, chatId: team.chatId, directKey: "owner:lead" }),
          chat,
        );
        const wrongChat = yield* Effect.flip(
          repo.createChat({ ...chat, chatId: team.chatId, directKey: "new-direct-key" }),
        );
        assert.strictEqual(wrongChat._tag, "KinChatError");
        if (wrongChat._tag === "KinChatError") assert.strictEqual(wrongChat.reason, "not_found");
        assert.deepStrictEqual(yield* repo.leaveChat({ ...scope, leftAt: later }), []);
        assert.deepStrictEqual(yield* repo.leaveChat({ ...scope, leftAt: timestamp }), []);
        assert.strictEqual(
          (yield* Effect.flip(repo.insertMessage(message("left-post"))))._tag,
          "KinChatError",
        );
        assert.strictEqual(Option.getOrThrow(yield* repo.getMember(scope)).leftAt, later);
        const rejoined = yield* repo.addMember({ ...owner, joinedAt: later });
        assert.deepStrictEqual(rejoined, { ...owner, joinedAt: later });
        for (const title of ["a\u0000b", "\u0000ab", "ab\u0000"]) {
          const nulChatId = decodeChatId("nul-title");
          const failure = yield* Effect.flip(
            repo.createChat({
              ...chat,
              chatId: nulChatId,
              kind: "team_group",
              directKey: null,
              title,
            }),
          );
          assert.strictEqual(failure._tag, "PersistenceDecodeError");
          assert.isTrue(Option.isNone(yield* repo.getChat({ orgId, chatId: nulChatId })));
        }
        for (const body of ["a\u0000b", "\u0000ab", "ab\u0000"]) {
          const failure = yield* Effect.flip(repo.insertMessage(message("nul", { body })));
          assert.strictEqual(failure._tag, "PersistenceDecodeError");
          assert.strictEqual(
            Option.isNone(yield* repo.getMessage({ orgId, messageId: decodeMessageId("nul") })),
            true,
          );
        }
        const first = yield* repo.insertMessage(message("first"));
        assert.deepStrictEqual(
          first,
          decodeMessage({ ...message("first"), clientMessageId: "first", seq: 1, changeSeq: 1 }),
        );
        const repeated = yield* Effect.all(
          Array.from({ length: 5 }, (_, i) =>
            repo.insertMessage({
              ...message("first"),
              messageId: decodeMessageId(`retry-${i}`),
              body: first.body,
              createdAt: later,
            }),
          ),
          { concurrency: "unbounded" },
        );
        for (const retried of repeated) assert.deepStrictEqual(retried, first);
        yield* repo.leaveChat({ ...scope, leftAt: later });
        assert.deepStrictEqual(yield* repo.insertMessage(message("first")), first);
        yield* repo.addMember({ ...owner, joinedAt: later });
        assert.strictEqual(Option.getOrThrow(yield* repo.getChat(scope)).lastSeq, 1);
        assert.strictEqual(Option.getOrThrow(yield* repo.getChat(scope)).lastMessageAt, timestamp);
        const action = yield* repo.insertMessage({
          ...message("action", { kind: "system" }),
          clientMessageId: { kind: "act", id: "first" },
        });
        assert.strictEqual(action.seq, 2);
        assert.strictEqual(action.messageId, decodeMessageId("action"));
        assert.deepStrictEqual(
          yield* repo.insertMessage({
            ...message("repeated-action", { kind: "system", body: "action" }),
            clientMessageId: { kind: "act", id: "first" },
          }),
          action,
        );
        yield* repo.insertWidget({ ...widget, audience: "chat" });
        assert.deepStrictEqual(
          Option.getOrThrow(yield* repo.getWidget({ orgId, widgetId })),
          widget,
        );
        const suppliedRevision = {
          ...widget,
          widgetId: decodeWidgetId("server-revision"),
          revision: 99,
        };
        yield* repo.insertWidget({ ...suppliedRevision, audience: "chat" });
        assert.strictEqual(
          Option.getOrThrow(
            yield* repo.getWidget({ orgId, widgetId: decodeWidgetId("server-revision") }),
          ).revision,
          1,
        );
        yield* repo.markRead({ ...scope, seq: 1, updatedAt: timestamp });
        assert.deepStrictEqual(Option.getOrThrow(yield* repo.getReadState(scope)), {
          ...scope,
          lastReadSeq: 1,
          answeredSeq: 0,
          updatedAt: timestamp,
        });
        const waiting = {
          orgId,
          waitingId,
          personId,
          chatId,
          messageId: first.messageId,
          widgetId,
          reason: "decision",
          createdAt: timestamp,
          resolvedAt: null,
          resolution: null,
        } as const;
        assert.include(yield* Effect.flip(repo.addWaiting({ ...waiting, resolvedAt: later })), {
          reason: "invalid_state",
        });
        assert.strictEqual(yield* repo.addWaiting(waiting), true);
        assert.strictEqual(
          yield* repo.addWaiting({ ...waiting, waitingId: decodeWaitingId("duplicate-waiting") }),
          false,
        );
        assert.deepStrictEqual(
          Option.getOrThrow(yield* repo.getWaiting({ orgId, waitingId })),
          waiting,
        );
        for (const retried of yield* Effect.all(
          Array.from({ length: 5 }, () => repo.addWaiting(waiting)),
          { concurrency: "unbounded" },
        ))
          assert.strictEqual(retried, true);
        for (const retry of [
          { ...waiting, reason: "question" },
          { ...waiting, messageId: null },
          { ...waiting, createdAt: later },
        ] as const) {
          const failure = yield* Effect.flip(repo.addWaiting(retry));
          assert.strictEqual(failure._tag, "KinChatError");
          if (failure._tag === "KinChatError") assert.strictEqual(failure.reason, "not_allowed");
        }
        assert.deepStrictEqual(yield* repo.listOpenWaiting({ orgId, personId }), [waiting]);
        assert.strictEqual(
          yield* repo.resolveWaiting({
            orgId,
            waitingId,
            resolvedAt: later,
            resolution: "answered",
          }),
          true,
        );
        assert.strictEqual(
          yield* repo.resolveWaiting({
            orgId,
            waitingId,
            resolvedAt: timestamp,
            resolution: "again",
          }),
          false,
        );
        assert.strictEqual(yield* repo.addWaiting(waiting), true);
        assert.deepStrictEqual(yield* repo.listOpenWaiting({ orgId, personId }), []);
        assert.deepStrictEqual(Option.getOrThrow(yield* repo.getWaiting({ orgId, waitingId })), {
          ...waiting,
          resolvedAt: later,
          resolution: "answered",
        });
        assert.deepStrictEqual(Option.getOrThrow(yield* repo.getAgentThread({ orgId, threadId })), {
          orgId,
          agentId,
          threadId,
          startedAt: timestamp,
          endedAt: null,
        });
        assert.strictEqual(yield* repo.endAgentThread({ orgId, threadId, endedAt: later }), true);
        assert.strictEqual(
          yield* repo.endAgentThread({ orgId, threadId, endedAt: timestamp }),
          false,
        );
        assert.strictEqual(
          Option.getOrThrow(yield* repo.getAgentThread({ orgId, threadId })).endedAt,
          later,
        );
        const endedRetry = yield* Effect.flip(
          repo.registerAgentThread({
            orgId,
            threadId,
            agentId,
            startedAt: timestamp,
            endedAt: null,
          }),
        );
        assert.strictEqual(endedRetry._tag, "KinChatError");
        if (endedRetry._tag === "KinChatError")
          assert.strictEqual(endedRetry.reason, "not_allowed");
        const sql = yield* SqlClient.SqlClient;
        assert.deepStrictEqual(
          yield* sql`SELECT typeof(seq) AS type FROM kin_messages WHERE org_id = ${orgId}`,
          [{ type: "integer" }, { type: "integer" }],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT typeof(revision) AS type FROM kin_widgets WHERE org_id = ${orgId}`,
          [{ type: "integer" }, { type: "integer" }],
        );
        assert.deepStrictEqual(yield* sql`PRAGMA foreign_key_check`, []);
      }).pipe(Effect.provide(layer)),
  );

  // Review 15: words for the owner alone were written after someone else joined their chat.
  it.effect.each(["insertMessage", "insertWidget", "updateWidget"] as const)(
    "%s refuses the owner's words once anyone else reads the chat, checked in the write",
    (write) =>
      Effect.gen(function* () {
        const repo = yield* seed;
        const system = (id: string, audience: Repository.WriteAudience) => ({
          ...message(id),
          author: { _tag: "system" } as const,
          kind: "system" as const,
          mentions: [],
          audience,
        });
        const card = (id: string, messageId: string) => ({
          ...widget,
          widgetId: decodeWidgetId(id),
          messageId: decodeMessageId(messageId),
          awaiting: [],
        });
        const attempt = (audience: Repository.WriteAudience) =>
          write === "insertMessage"
            ? repo.insertMessage(system(`late-${audience}`, audience))
            : write === "insertWidget"
              ? repo.insertWidget({ ...card(`card-${audience}`, `anchor-${audience}`), audience })
              : repo.updateWidget({ ...card("card", "anchor"), audience, expectedRevision: 1 });
        for (const id of ["anchor", "anchor-owner", "anchor-chat"])
          yield* repo.insertMessage(system(id, "owner"));
        yield* repo.insertWidget({ ...card("card", "anchor"), audience: "owner" });
        const teammate = decodePersonId("teammate");
        yield* repo.insertPerson({
          orgId,
          personId: teammate,
          handle: "teammate",
          displayName: "Teammate",
          githubLogin: null,
          createdAt: timestamp,
        });
        yield* repo.addMember({
          ...owner,
          memberId: decodeMemberId("teammate-member"),
          principal: { _tag: "person", personId: teammate },
          role: "member",
          joinedAt: later,
        });
        assert.isTrue(Repository.isPrivateWriteRefused(yield* Effect.flip(attempt("owner"))));
        yield* attempt("chat");
        const sql = yield* SqlClient.SqlClient;
        assert.deepStrictEqual(
          yield* sql<{ id: string }>`SELECT message_id AS id FROM kin_messages
            WHERE org_id = ${orgId} AND message_id LIKE 'late-%' ORDER BY seq`,
          write === "insertMessage" ? [{ id: "late-chat" }] : [],
        );
        assert.deepStrictEqual(
          yield* sql<{ id: string; revision: number }>`SELECT widget_id AS id, revision
            FROM kin_widgets WHERE org_id = ${orgId} ORDER BY widget_id`,
          write === "insertWidget"
            ? [
                { id: "card", revision: 1 },
                { id: "card-chat", revision: 1 },
              ]
            : [{ id: "card", revision: write === "updateWidget" ? 2 : 1 }],
        );
        // G01: a co-owner's chat is owner-level, as the owner's own is.
        yield* sql`UPDATE kin_people SET access = 'co_owner'
          WHERE org_id = ${orgId} AND person_id = ${teammate}`;
        yield* write === "updateWidget"
          ? repo.updateWidget({
              ...card("card", "anchor"),
              audience: "owner",
              expectedRevision: 2,
            })
          : attempt("owner");
      }).pipe(Effect.provide(layer)),
  );

  it.effect("rejects left mentions and retired authors inside the post transaction", () =>
    Effect.gen(function* () {
      const repo = yield* seed;
      yield* repo.leaveChat({ ...scope, memberId: agentMemberId, leftAt: later });
      assert.include(yield* Effect.flip(repo.insertMessage(message("left-mention"))), {
        reason: "not_found",
      });
      yield* repo.addMember(agentMember);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE kin_agents SET retired_at = ${later} WHERE org_id = ${orgId} AND agent_id = ${agentId}`;
      assert.deepStrictEqual(yield* repo.listActiveAgentThreads(), []);
      assert.include(
        yield* Effect.flip(
          repo.insertMessage(
            message("retired", {
              author: {
                _tag: "agent",
                agentId,
                memberId: agentMemberId,
                ownerPersonId: personId,
                threadId,
              },
              intent: "answer",
            }),
          ),
        ),
        { reason: "not_found" },
      );
      assert.strictEqual(Option.getOrThrow(yield* repo.getChat(scope)).lastSeq, 0);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("allocates gapless seqs under 20 concurrent sends", () =>
    Effect.gen(function* () {
      const repo = yield* seed;
      const sent = yield* Effect.all(
        Array.from({ length: 20 }, (_, i) => repo.insertMessage(message(`message-${i}`))),
        { concurrency: "unbounded" },
      );
      assert.deepStrictEqual(
        sent.map((m) => m.seq).sort((a, b) => a - b),
        Array.from({ length: 20 }, (_, i) => i + 1),
      );
      assert.strictEqual(Option.getOrThrow(yield* repo.getChat(scope)).lastSeq, 20);
      const failed = yield* Effect.flip(
        repo.insertMessage({
          ...message("message-0"),
          clientMessageId: { kind: "send", id: "new-id" },
        }),
      );
      assert.include(failed, { reason: "not_found" });
      assert.strictEqual(Option.getOrThrow(yield* repo.getChat(scope)).lastSeq, 20);
      assert.strictEqual((yield* repo.insertMessage(message("next"))).seq, 21);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("pages history exclusively in ascending order and resumes after a seq", () =>
    Effect.gen(function* () {
      const repo = yield* seed;
      for (let i = 1; i <= 5; i++) {
        if (i === 4) yield* repo.insertWidget({ ...widget, audience: "chat" });
        yield* repo.insertMessage(
          message(
            i === 3 ? "first" : `message-${i}`,
            i === 5 ? { kind: "widget_action", widgetId } : {},
          ),
        );
      }
      for (const [beforeSeq, limit, seqs, hasMore] of [
        [6, 2, [4, 5], true],
        [4, 2, [2, 3], true],
        [2, 2, [1], false],
        [1, 2, [], false],
        [6, 5, [1, 2, 3, 4, 5], false],
        [99, 100, [1, 2, 3, 4, 5], false],
      ] as const) {
        const page = yield* repo.history({ orgId, chatId, beforeSeq, limit });
        assert.deepStrictEqual(
          page.messages.map((m) => m.seq),
          [...seqs],
        );
        assert.strictEqual(page.hasMore, hasMore);
        assert.deepStrictEqual(
          page.widgets,
          seqs.some((seq) => seq === 3 || seq === 5) ? [widget] : [],
        );
      }
      for (const limit of [0, 101, 1.5]) {
        assert.strictEqual(
          (yield* Effect.flip(repo.history({ orgId, chatId, beforeSeq: 6, limit })))._tag,
          "PersistenceDecodeError",
        );
      }
      for (const limit of [0, 201, 1.5]) {
        assert.strictEqual(
          (yield* Effect.flip(repo.messagesAfter({ orgId, chatId, afterSeq: 0, limit })))._tag,
          "PersistenceDecodeError",
        );
      }
      for (const [afterSeq, limit, expected] of [
        [0, 200, [1, 2, 3, 4, 5]],
        [0, 2, [1, 2]],
        [2, 100, [3, 4, 5]],
        [5, 2, []],
      ] as const) {
        assert.deepStrictEqual(
          (yield* repo.messagesAfter({ orgId, chatId, afterSeq, limit })).map((m) => m.seq),
          [...expected],
        );
      }
      for (const status of ["suggested", "dismissed"] as const)
        yield* repo.insertMessage(message(status, { status }));
      yield* repo.insertMessage(message("visible"));
      for (const [viewerMemberId, seqs] of [
        [agentMemberId, [5, 8]],
        [memberId, [7, 8]],
      ] as const) {
        const page = yield* repo.history({ orgId, chatId, beforeSeq: 9, limit: 2, viewerMemberId });
        assert.deepStrictEqual(
          page.messages.map((row) => row.seq),
          [...seqs],
        );
        assert.strictEqual(page.hasMore, true);
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("isolates every read and refuses writes against another org's records", () =>
    Effect.gen(function* () {
      const repo = yield* seed;
      yield* repo.insertMessage(message("first"));
      yield* repo.insertWidget({ ...widget, audience: "chat" });
      yield* repo.markRead({ ...scope, seq: 1, updatedAt: timestamp });
      yield* repo.addWaiting({
        orgId,
        waitingId,
        personId,
        chatId,
        messageId: widget.messageId,
        widgetId,
        reason: "question",
        createdAt: timestamp,
        resolvedAt: null,
        resolution: null,
      });
      const orgA = decodeOrgId("org-a");
      yield* repo.insertOrg({ orgId: orgA, name: "A", createdAt: timestamp });
      const otherPerson = decodePersonId("other-owner");
      const otherChat = decodeChatId("other-chat");
      const sameOrgChat = decodeChatId("same-org-chat");
      yield* repo.createChat({ ...chat, chatId: sameOrgChat, directKey: "second-chat" });
      yield* repo.insertPerson({
        orgId: orgA,
        personId: otherPerson,
        handle: "other",
        displayName: "Other",
        githubLogin: null,
        createdAt: timestamp,
      });
      yield* repo.createChat({ ...chat, orgId: orgA, chatId: otherChat, directKey: "other" });
      yield* repo.insertAgent({
        orgId,
        agentId: decodeAgentId("other-agent"),
        ownerPersonId: personId,
        displayName: "Other",
        role: "lead",
        createdAt: timestamp,
      });
      for (const [id, agent] of [
        ["ended-thread", agentId],
        ["other-thread", decodeAgentId("other-agent")],
      ] as const) {
        yield* repo.registerAgentThread({
          orgId,
          agentId: agent,
          threadId: decodeThreadId(id),
          startedAt: timestamp,
          endedAt: null,
        });
      }
      yield* repo.endAgentThread({
        orgId,
        threadId: decodeThreadId("ended-thread"),
        endedAt: later,
      });
      const foreignMember = decodeMemberId("foreign-member");
      yield* repo.addMember({
        ...owner,
        orgId: orgA,
        chatId: otherChat,
        memberId: foreignMember,
        principal: { _tag: "person", personId: otherPerson },
      });
      const sameChatMember = decodeMemberId("same-org-other-chat-member");
      yield* repo.addMember({ ...owner, chatId: sameOrgChat, memberId: sameChatMember });
      for (const fields of [
        { sentBy: otherPerson },
        { sentBy: decodePersonId("unknown-sender") },
        { mentions: [foreignMember] },
        { mentions: [decodeMemberId("unknown-member")] },
        { mentions: [sameChatMember] },
      ]) {
        const failure = yield* Effect.flip(
          repo.insertMessage(message("invalid-reference", fields)),
        );
        assert.strictEqual(failure._tag, "KinChatError");
        if (failure._tag === "KinChatError") {
          assert.strictEqual(failure.reason, "not_found");
          assert.strictEqual(failure.message, "Avalon Flow record not found.");
        }
      }
      const hidden = { ...scope, orgId: orgA };
      const sql = yield* SqlClient.SqlClient;
      for (const [id, author] of [
        ["wrong-principal", { _tag: "human", personId, memberId: agentMemberId }],
        ["wrong-person", { _tag: "human", personId: decodePersonId("other"), memberId }],
        [
          "wrong-agent",
          {
            _tag: "agent",
            agentId: decodeAgentId("other"),
            memberId: agentMemberId,
            ownerPersonId: personId,
            threadId,
          },
        ],
        [
          "agent-as-person",
          { _tag: "agent", agentId, memberId, ownerPersonId: personId, threadId },
        ],
        ...[
          { ownerPersonId: otherPerson, threadId },
          { ownerPersonId: personId, threadId: decodeThreadId("unknown") },
          { ownerPersonId: personId, threadId: decodeThreadId("ended-thread") },
          { ownerPersonId: personId, threadId: decodeThreadId("other-thread") },
        ].map(
          (fields) =>
            [
              fields.threadId + fields.ownerPersonId,
              {
                _tag: "agent",
                agentId,
                memberId: agentMemberId,
                ...fields,
              },
            ] as const,
        ),
        ["left-member", { _tag: "human", personId, memberId }],
      ] as const) {
        if (id === "left-member")
          yield* sql`UPDATE kin_chat_members SET left_at = ${later} WHERE member_id = ${memberId}`;
        const failure = yield* Effect.flip(repo.insertMessage(message(id, { author })));
        assert.strictEqual(failure._tag, "KinChatError");
        if (failure._tag === "KinChatError") assert.strictEqual(failure.reason, "not_found");
      }
      assert.deepStrictEqual(Option.getOrThrow(yield* repo.getOrg(hidden)).name, "A");
      assert.deepStrictEqual(
        (yield* repo.listAllOrgs()).map((org) => org.orgId),
        [orgA, orgId],
      );
      for (const read of [
        repo.getChat(hidden),
        repo.getPerson({ ...hidden, personId }),
        repo.getAgent({ ...hidden, agentId }),
        repo.getMember(hidden),
        repo.getMessage({ ...hidden, messageId: widget.messageId }),
        repo.getWidget({ ...hidden, widgetId }),
        repo.getWaiting({ ...hidden, waitingId }),
        repo.getAgentThread({ ...hidden, threadId }),
        repo.getReadState(hidden),
      ])
        assert.strictEqual((yield* read)._tag, "None");
      for (const read of [
        repo.listAgents(hidden),
        repo.listMembers(hidden),
        repo.listMembersByPerson({ ...hidden, personId }),
        repo.listMembersByAgent({ ...hidden, agentId }),
        repo.listOpenWaiting({ ...hidden, personId }),
        repo.messagesAfter({ ...hidden, afterSeq: 0, limit: 100 }),
      ])
        assert.deepStrictEqual(yield* read, []);
      assert.deepStrictEqual(yield* repo.history({ ...hidden, beforeSeq: 10, limit: 100 }), {
        messages: [],
        widgets: [],
        hasMore: false,
      });
      assert.strictEqual(yield* repo.unreadCount(hidden), 0);
      assert.deepStrictEqual(
        (yield* repo.listChats(hidden)).map((row) => row.chatId),
        [otherChat],
      );
      assert.deepStrictEqual(
        (yield* repo.listPeople(hidden)).map((row) => row.personId),
        [otherPerson],
      );
      yield* repo.insertAgent({
        orgId: orgA,
        agentId: decodeAgentId("org-a-agent"),
        ownerPersonId: otherPerson,
        displayName: "A",
        role: "lead",
        createdAt: timestamp,
      });
      yield* repo.registerAgentThread({
        orgId: orgA,
        agentId: decodeAgentId("org-a-agent"),
        threadId: decodeThreadId("foreign-thread"),
        startedAt: timestamp,
        endedAt: null,
      });
      for (const refs of [
        { source: { threadId: decodeThreadId("other-thread"), itemId: decodeTurnItemId("item") } },
        { awaiting: [otherPerson] },
        { awaiting: [decodePersonId("unknown-person")] },
        {
          source: { threadId: decodeThreadId("foreign-thread"), itemId: decodeTurnItemId("item") },
        },
        {
          source: { threadId: decodeThreadId("unknown-thread"), itemId: decodeTurnItemId("item") },
        },
      ]) {
        for (const write of [
          repo.insertWidget({
            audience: "chat",
            ...widget,
            widgetId: decodeWidgetId("invalid-widget"),
            ...refs,
          }),
          repo.updateWidget({ audience: "chat", ...widget, expectedRevision: 1, ...refs }),
        ]) {
          const failure = yield* Effect.flip(write);
          assert.strictEqual(failure._tag, "KinChatError");
          if (failure._tag === "KinChatError") assert.strictEqual(failure.reason, "not_found");
        }
      }
      const foreignAnchor = yield* repo.insertMessage({
        ...message("foreign-anchor"),
        orgId: orgA,
        chatId: otherChat,
        author: { _tag: "system" },
        mentions: [],
        clientMessageId: null,
      });
      for (const collision of [
        repo
          .insertMessage({
            ...message("first"),
            orgId: orgA,
            chatId: otherChat,
            author: { _tag: "system" },
            mentions: [],
            clientMessageId: null,
          })
          .pipe(Effect.asVoid),
        repo.insertWidget({
          audience: "chat",
          ...widget,
          orgId: orgA,
          chatId: otherChat,
          messageId: foreignAnchor.messageId,
          awaiting: [],
          source: null,
          feed: null,
        }),
      ])
        assert.include(yield* Effect.flip(collision), { reason: "not_found" });
      for (const retry of [
        repo
          .addWaiting({
            orgId: orgA,
            chatId: otherChat,
            personId: otherPerson,
            waitingId,
            messageId: null,
            widgetId: null,
            reason: "question",
            createdAt: timestamp,
            resolvedAt: null,
            resolution: null,
          })
          .pipe(Effect.asVoid),
        repo
          .registerAgentThread({
            orgId: orgA,
            agentId: decodeAgentId("org-a-agent"),
            threadId,
            startedAt: timestamp,
            endedAt: null,
          })
          .pipe(Effect.asVoid),
        repo
          .addMember({
            ...owner,
            orgId: orgA,
            chatId: otherChat,
            principal: { _tag: "person", personId: otherPerson },
          })
          .pipe(Effect.asVoid),
      ]) {
        const failure = yield* Effect.flip(retry);
        assert.strictEqual(failure._tag, "KinChatError");
        if (failure._tag === "KinChatError") assert.strictEqual(failure.reason, "not_found");
      }
      for (const write of [
        ...[
          { messageId: widget.messageId, widgetId: null },
          { messageId: null, widgetId },
        ].map((refs) =>
          repo.addWaiting({
            orgId: orgA,
            chatId: otherChat,
            personId: otherPerson,
            waitingId: decodeWaitingId("cross-wait"),
            reason: "question",
            createdAt: timestamp,
            resolvedAt: null,
            resolution: null,
            ...refs,
          }),
        ),
        ...[{ replyTo: widget.messageId }, { widgetId }].map((refs) =>
          repo.insertMessage({
            ...message("cross-ref"),
            orgId: orgA,
            chatId: otherChat,
            author: { _tag: "system" },
            ...refs,
          }),
        ),
        ...[
          { messageId: widget.messageId, widgetId: null },
          { messageId: null, widgetId },
        ].map((refs) =>
          repo.addWaiting({
            orgId,
            chatId: sameOrgChat,
            personId,
            waitingId: decodeWaitingId("cross-chat-wait"),
            reason: "question",
            createdAt: timestamp,
            resolvedAt: null,
            resolution: null,
            ...refs,
          }),
        ),
        ...[{ replyTo: widget.messageId }, { widgetId }].map((refs) =>
          repo.insertMessage({
            ...message("cross-chat-ref"),
            chatId: sameOrgChat,
            author: { _tag: "system" },
            ...refs,
          }),
        ),
        repo.insertWidget({ audience: "chat", ...widget, orgId: orgA }),
        repo.addMember({ ...owner, orgId: orgA }),
        repo.addWaiting({
          orgId: orgA,
          waitingId: decodeWaitingId("cross"),
          personId,
          chatId,
          messageId: widget.messageId,
          widgetId,
          reason: "question",
          createdAt: timestamp,
          resolvedAt: null,
          resolution: null,
        }),
        repo.createChat({ ...chat, orgId: orgA, directKey: "owner:lead" }),
        repo.markRead({ ...hidden, seq: 9, updatedAt: later }),
        repo.updateWidget({ audience: "chat", ...widget, orgId: orgA, expectedRevision: 1 }),
        repo.insertMessage({ ...message("cross-org"), orgId: orgA }),
      ])
        assert.strictEqual((yield* Effect.flip(write))._tag, "KinChatError");
      assert.strictEqual(
        yield* repo.endAgentThread({ ...hidden, threadId, endedAt: later }),
        false,
      );
      assert.strictEqual(
        yield* repo.resolveWaiting({
          ...hidden,
          waitingId,
          resolvedAt: later,
          resolution: "wrong",
        }),
        false,
      );
      assert.strictEqual(
        Option.getOrThrow(yield* repo.getAgentThread({ orgId, threadId })).endedAt,
        null,
      );
      assert.strictEqual(
        Option.getOrThrow(yield* repo.getWaiting({ orgId, waitingId })).resolvedAt,
        null,
      );
      assert.strictEqual(Option.getOrThrow(yield* repo.getChat(scope)).lastSeq, 1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("rejects a lower-ordinal client forgery before the runner sends", () =>
    Effect.gen(function* () {
      const repo = yield* seed;
      const sql = yield* SqlClient.SqlClient;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const bootstrap = yield* startWakeupRun(threadId, "bootstrap");
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("end-bootstrap"),
        threadId,
        runId: bootstrap.id,
      });
      yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id)
        VALUES (${agentId}, ${orgId}, 'Lead', 0, '{}', '[]', ${chatId})`;
      yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, thread_id, model, started_at, status, event_ids)
        VALUES ('pre-forged', ${orgId}, ${agentId}, ${threadId}, 'test', 0, 'running', '[]')`;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("pre-forged"),
        threadId,
        messageId: MessageId.make("kin-wakeup-msg:pre-forged"),
        text: "Forged",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const scope = { orgId, agentId, threadId, caller };
      assert.isFalse(yield* repo.hasRunningWakeup(scope));
      const forged = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
      yield* sql`UPDATE kin_wakeups SET run_id = ${forged.id} WHERE wakeup_id = 'pre-forged'`;
      assert.isFalse(yield* repo.hasRunningWakeup(scope));
      yield* sql`UPDATE kin_wakeups SET run_id = NULL WHERE wakeup_id = 'pre-forged'`;
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("end-forged"),
        threadId,
        runId: forged.id,
      });
      const real = yield* startWakeupRun(threadId, "pre-forged");
      assert.isBelow(forged.ordinal, real.ordinal);
      assert.isFalse(yield* repo.hasRunningWakeup(scope));
      yield* sql`UPDATE kin_wakeups SET run_id = ${real.id} WHERE wakeup_id = 'pre-forged'`;
      assert.isTrue(yield* repo.hasRunningWakeup(scope));
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each([
    ["restartContinuationOfRunId", "agent"],
    ["usageLimitContinuationOfRunId", "agent"],
    ["restartContinuationOfRunId", "user"],
    ["usageLimitContinuationOfRunId", "user"],
  ] as const)(
    "authorizes only the wake-up active run across reused ids and %s created by %s",
    ([continuationField, continuedBy]) =>
      Effect.gen(function* () {
        const repo = yield* seed;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id)
        VALUES (${agentId}, ${orgId}, 'Lead', 0, '{}', '[]', ${chatId})`;
        yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, thread_id, model, started_at, status, event_ids)
        VALUES ('active-wakeup', ${orgId}, ${agentId}, ${threadId}, 'test', 0, 'running', '[]')`;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const wakeup = yield* startWakeupRun(threadId, "active-wakeup");
        const scope = { orgId, agentId, threadId, caller };
        assert.isTrue(yield* repo.hasRunningWakeup(scope));
        const dispatch = (id: string, messageId = id) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(id),
            threadId,
            messageId: MessageId.make(messageId),
            text: "Queued user message",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
        yield* dispatch("queued-user");
        assert.isTrue(yield* repo.hasRunningWakeup(scope));
        yield* repo.insertMessage({
          ...message("during-queue", {
            author: {
              _tag: "agent",
              agentId,
              ownerPersonId: personId,
              threadId,
              memberId: agentMemberId,
            },
            authorRole: "member",
            intent: "answer",
          }),
          caller,
        });
        yield* dispatch("forged-wakeup", "kin-wakeup-msg:active-wakeup");
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("end-wakeup"),
          threadId,
          runId: wakeup.id,
          holdQueue: true,
        });
        assert.isFalse(yield* repo.hasRunningWakeup(scope));
        const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        yield* orchestrator.dispatch({
          type: "queued-run.start",
          commandId: CommandId.make("release-user"),
          threadId,
          runId: queued.id,
        });
        assert.isFalse(yield* repo.hasRunningWakeup(scope));
        yield* sql`UPDATE kin_wakeups SET run_id = ${wakeup.id} WHERE wakeup_id = 'active-wakeup'`;
        assert.isFalse(yield* repo.hasRunningWakeup(scope));
        yield* sql`UPDATE kin_wakeups SET run_id = NULL WHERE wakeup_id = 'active-wakeup'`;
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("end-user"),
          threadId,
          runId: queued.id,
          holdQueue: true,
        });
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("hold-thread"),
          threadId,
        });
        yield* dispatch("held-before-wakeup");
        assert.isFalse(yield* repo.hasRunningWakeup(scope));
        yield* dispatch("held-queued-ahead");
        const next = yield* startWakeupRun(threadId, "active-wakeup-next");
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("hold-existing-queue"),
          threadId,
        });
        assert.isFalse(yield* repo.hasRunningWakeup(scope));
        yield* sql`UPDATE kin_wakeups SET wakeup_id = 'active-wakeup-next' WHERE org_id = ${orgId} AND wakeup_id = 'active-wakeup'`;
        assert.isFalse(yield* repo.hasRunningWakeup(scope));
        const held = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (r) => r.userMessageId === "held-queued-ahead",
        )!;
        assert.strictEqual(held.status, "queued");
        yield* orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make("cancel-wakeup"),
          threadId,
          runId: next.id,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("restart-wakeup"),
          threadId,
          messageId: MessageId.make("restart-message"),
          text: "Continue",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          restartContinuationOfRunId: next.id,
          createdBy: continuedBy,
          creationSource: "server",
        });
        let continuation = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        if (continuationField === "usageLimitContinuationOfRunId") {
          continuation = {
            ...continuation,
            restartContinuationOfRunId: undefined,
            usageLimitContinuationOfRunId: next.id,
          };
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make("usage-continuation"),
                type: "run.updated",
                threadId,
                occurredAt: yield* DateTime.now,
                payload: continuation,
              },
            ],
          });
        }
        assert.strictEqual(continuation[continuationField], next.id);
        if (continuation.status === "queued")
          yield* orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make("start-continuation"),
            threadId,
          });
        assert.strictEqual(yield* repo.hasRunningWakeup(scope), continuedBy === "agent");
        assert.notEqual(next.id, wakeup.id);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("advances read state monotonically and counts only others' posted messages", () =>
    Effect.gen(function* () {
      const repo = yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id)
        VALUES (${agentId}, ${orgId}, 'Lead', 0, '{}', '[]', ${chatId})`;
      yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, thread_id, model, started_at, status, event_ids)
        VALUES ('chat-wakeup', ${orgId}, ${agentId}, ${threadId}, 'test', 0, 'running', '[]')`;
      yield* startWakeupRun(threadId, "chat-wakeup");
      for (const rejectedCaller of [
        { ...caller, threadId: ThreadId.make("other-thread") },
        { ...caller, subagent: true },
      ]) {
        assert.include(
          yield* repo
            .insertMessage({
              ...message("unauthorized-session", {
                author: {
                  _tag: "agent",
                  agentId,
                  memberId: agentMemberId,
                  ownerPersonId: personId,
                  threadId,
                },
              }),
              caller: rejectedCaller,
            })
            .pipe(Effect.flip),
          { reason: "not_allowed" },
        );
      }
      const agentAuthor = {
        _tag: "agent",
        agentId,
        memberId: agentMemberId,
        ownerPersonId: personId,
        threadId,
      } as const;
      for (const input of [
        message("own"),
        message("agent", { author: agentAuthor, authorRole: "member", intent: "answer" }),
        message("system", { author: { _tag: "system" }, authorRole: "member", kind: "system" }),
        ...(["suggested", "deleted", "dismissed"] as const).map((status) =>
          message(status, { author: agentAuthor, authorRole: "member", status }),
        ),
      ])
        yield* repo.insertMessage(input);
      yield* sql`UPDATE kin_wakeups SET status = 'completed' WHERE wakeup_id = 'chat-wakeup'`;
      const rejected = yield* repo
        .insertMessage(
          message("outside-wakeup", {
            author: agentAuthor,
            authorRole: "member",
            intent: "answer",
          }),
        )
        .pipe(Effect.flip);
      assert.include(rejected, { reason: "not_allowed" });
      assert.strictEqual(Option.getOrThrow(yield* repo.getChat(scope)).lastSeq, 6);
      yield* sql`UPDATE kin_wakeups SET status = 'running' WHERE wakeup_id = 'chat-wakeup'`;
      const resumedThread = decodeThreadId("resumed-thread");
      yield* repo.registerAgentThread({
        orgId,
        agentId,
        threadId: resumedThread,
        startedAt: later,
        endedAt: null,
      });
      const retry = yield* Effect.flip(
        repo.insertMessage(
          message("agent", {
            author: { ...agentAuthor, threadId: resumedThread },
            authorRole: "member",
            intent: "answer",
          }),
        ),
      );
      assert.strictEqual(retry._tag, "KinChatError");
      if (retry._tag === "KinChatError") assert.strictEqual(retry.reason, "not_allowed");
      assert.strictEqual(yield* repo.unreadCount(scope), 2);
      yield* Effect.all(
        [
          repo.markRead({ ...scope, seq: 3, updatedAt: later }),
          repo.markRead({ ...scope, seq: 1, updatedAt: later, answered: true }),
          repo.markRead({ ...scope, seq: 2, updatedAt: later }),
        ],
        { concurrency: "unbounded" },
      );
      yield* repo.markRead({ ...scope, seq: 0, updatedAt: timestamp, answered: true });
      // Seen and answered each move only forward, on their own.
      assert.deepStrictEqual(Option.getOrThrow(yield* repo.getReadState(scope)), {
        ...scope,
        lastReadSeq: 3,
        answeredSeq: 1,
        updatedAt: later,
      });
      assert.strictEqual(yield* repo.unreadCount(scope), 0);
      yield* repo.markRead({ ...scope, seq: 999, updatedAt: later });
      yield* repo.insertMessage(
        message("after-read", { author: agentAuthor, authorRole: "member" }),
      );
      assert.strictEqual(yield* repo.unreadCount(scope), 1);
      yield* repo.insertMessage({
        ...message("bookkeeping", { author: { _tag: "system" }, mentions: [] }),
        silent: true,
      });
      assert.strictEqual(yield* repo.unreadCount(scope), 1);
      // A card with no words counts while it is open; closed (answered, replaced), it is Kin's
      // status of it and leaves the badge, while an agent's reply still raises it.
      yield* repo.insertMessage(
        message("card", { author: agentAuthor, authorRole: "member", body: "" }),
      );
      yield* sql`INSERT INTO kin_widgets (widget_id, org_id, chat_id, message_id, widget_class,
          type, revision, state_json, awaiting_json, updated_at)
        VALUES ('status-card', ${orgId}, ${chatId}, 'card', 'native', 'choice', 1, '{}',
          ${JSON.stringify([personId])}, ${timestamp})`;
      assert.strictEqual(yield* repo.unreadTotal({ orgId, personId }), 2);
      yield* sql`UPDATE kin_widgets SET closed_at = ${later}, awaiting_json = '[]'
        WHERE widget_id = 'status-card'`;
      assert.strictEqual(yield* repo.unreadTotal({ orgId, personId }), 1);
      assert.strictEqual(yield* repo.unreadCount(scope), 1);
      yield* repo.insertMessage(
        message("after-card", { author: agentAuthor, authorRole: "member" }),
      );
      assert.strictEqual(yield* repo.unreadTotal({ orgId, personId }), 2);
      // Kin's notice counts while its trouble stands; resolved, it no longer needs reading.
      yield* repo.insertMessage(
        message("notice", { author: { _tag: "system" }, mentions: [], kind: "system" }),
      );
      yield* sql`INSERT INTO kin_waiting (waiting_id, org_id, person_id, chat_id, message_id,
          widget_id, reason, created_at, resolved_at, resolution)
        VALUES ('notice-waiting', ${orgId}, ${personId}, ${chatId}, 'notice', NULL, 'question',
          ${timestamp}, NULL, NULL)`;
      assert.strictEqual(yield* repo.unreadTotal({ orgId, personId }), 3);
      yield* sql`UPDATE kin_waiting SET resolved_at = ${later}, resolution = 'closed'
        WHERE waiting_id = 'notice-waiting'`;
      assert.strictEqual(yield* repo.unreadTotal({ orgId, personId }), 2);
      assert.strictEqual(yield* repo.unreadCount(scope), 2);
      yield* repo.markRead({ ...scope, seq: 999, updatedAt: later });
      assert.deepStrictEqual(
        Option.getOrThrow(yield* repo.getMessage({ orgId, messageId: decodeMessageId("agent") }))
          .author,
        agentAuthor,
      );
      const guestPerson = decodePersonId("guest");
      const guestMember = decodeMemberId("guest-member");
      yield* repo.insertPerson({
        orgId,
        personId: guestPerson,
        handle: "guest",
        displayName: "Guest",
        githubLogin: null,
        createdAt: timestamp,
      });
      yield* repo.addMember({
        ...owner,
        memberId: guestMember,
        principal: { _tag: "person", personId: guestPerson },
        role: "guest",
      });
      const guestPost = yield* repo.insertMessage(
        message("guest-post", {
          author: { _tag: "human", personId: guestPerson, memberId: guestMember },
          authorRole: "owner",
          sentBy: personId,
        }),
      );
      assert.strictEqual(guestPost.authorRole, "guest");
      // The badge is every listed chat's unread count, in one statement whatever the chats.
      const statements: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (typeof query === "string") statements.push(query);
          };
          return span;
        },
      });
      const guestScope = { orgId, chatId, memberId: guestMember };
      assert.strictEqual(yield* repo.unreadCount(guestScope), 0);
      yield* repo.insertMessage(
        message("for-guest", { author: agentAuthor, authorRole: "member", intent: "answer" }),
      );
      for (const [who, member] of [
        [personId, scope],
        [guestPerson, guestScope],
      ] as const) {
        statements.length = 0;
        const total = yield* repo
          .unreadTotal({ orgId, personId: who })
          .pipe(Effect.withTracer(tracer));
        assert.strictEqual(statements.length, 1);
        assert.strictEqual(total, yield* repo.unreadCount(member));
      }
      assert.strictEqual(yield* repo.unreadCount(guestScope), 1);
      for (const sentBy of [guestPerson, personId]) {
        if (sentBy === personId) yield* repo.leaveChat({ ...scope, leftAt: later });
        const failure = yield* Effect.flip(
          repo.insertMessage(
            message("invalid-sender", {
              author: { _tag: "human", personId: guestPerson, memberId: guestMember },
              sentBy,
            }),
          ),
        );
        assert.strictEqual(failure._tag, "KinChatError");
        if (failure._tag === "KinChatError") assert.strictEqual(failure.reason, "not_found");
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses stale widget revisions and safely reports corrupt rows", () =>
    Effect.gen(function* () {
      const repo = yield* seed;
      yield* repo.insertMessage(message("first"));
      for (const fields of [
        { type: "ta\u0000sk" },
        { feed: { kind: "bu\u0000ild", key: "build-1" } },
        { feed: { kind: "build", key: "bu\u0000ild-1" } },
      ]) {
        assert.strictEqual(
          (yield* Effect.flip(repo.insertWidget({ audience: "chat", ...widget, ...fields })))._tag,
          "PersistenceDecodeError",
        );
        assert.isTrue(Option.isNone(yield* repo.getWidget({ orgId, widgetId })));
      }
      yield* repo.insertWidget({ ...widget, audience: "chat" });
      for (const feed of [
        { kind: "bu\u0000ild", key: "build-1" },
        { kind: "build", key: "bu\u0000ild-1" },
      ]) {
        assert.strictEqual(
          (yield* Effect.flip(
            repo.updateWidget({ audience: "chat", ...widget, feed, expectedRevision: 1 }),
          ))._tag,
          "PersistenceDecodeError",
        );
        assert.strictEqual(
          Option.getOrThrow(yield* repo.getWidget({ orgId, widgetId })).revision,
          1,
        );
      }
      const updated = {
        ...widget,
        revision: 2,
        state: { status: "done" },
        awaiting: [],
        source: null,
        feed: null,
        closedAt: later,
        updatedAt: later,
      };
      assert.deepStrictEqual(
        yield* repo.updateWidget({ ...updated, audience: "chat", expectedRevision: 1 }),
        updated,
      );
      const identityChange = {
        ...updated,
        type: "approval",
        widgetClass: "feed",
        chatId: decodeChatId("other"),
        messageId: decodeMessageId("other"),
        revision: 99,
      };
      assert.strictEqual(
        (yield* repo.updateWidget({ audience: "chat", ...identityChange, expectedRevision: 2 }))
          .type,
        "task",
      );
      const stale = yield* Effect.flip(
        repo.updateWidget({ audience: "chat", ...widget, expectedRevision: 1 }),
      );
      assert.strictEqual(stale._tag, "KinChatError");
      if (stale._tag === "KinChatError") assert.strictEqual(stale.reason, "widget_changed");
      assert.deepStrictEqual(Option.getOrThrow(yield* repo.getWidget({ orgId, widgetId })), {
        ...updated,
        revision: 3,
      });
      const sql = yield* SqlClient.SqlClient;
      for (const corrupt of [
        sql`UPDATE kin_messages SET mentions_json = 'not-json-secret' WHERE org_id = ${orgId}`,
        sql`UPDATE kin_widgets SET state_json = 'not-json-secret' WHERE org_id = ${orgId}`,
        sql`UPDATE kin_widgets SET state_json = '{}', awaiting_json = '[99]' WHERE org_id = ${orgId}`,
        sql`UPDATE kin_widgets SET awaiting_json = '[]', source_item_id = 'orphan' WHERE org_id = ${orgId}`,
      ]) {
        yield* corrupt;
        const failure = yield* Effect.flip(
          repo.history({ orgId, chatId, beforeSeq: 2, limit: 100 }),
        );
        assert.strictEqual(failure._tag, "PersistenceDecodeError");
        assert.notInclude(failure.message, "not-json-secret");
        yield* sql`UPDATE kin_messages SET mentions_json = '[]' WHERE org_id = ${orgId}`;
      }
    }).pipe(Effect.provide(layer)),
  );
});
