import { assert, it } from "@effect/vitest";
import {
  KinAgentId,
  KinChatId,
  KinEventId,
  KinMemoryItemId,
  KinMessageId,
  KinPersonId,
  KinWakeupId,
  KinWidgetId,
  kinReminderWidgetId,
  ThreadId,
  type KinMemberId,
  type KinMessage,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { OrchestratorV2 } from "../../orchestration-v2/Orchestrator.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ChatSharing from "../lead/ChatSharing.ts";
import * as ChatWake from "../lead/ChatWake.ts";
import * as KinEventQueue from "../lead/KinEventQueue.ts";
import * as KinLevels from "../lead/KinLevels.ts";
import * as Reach from "../lead/Reach.ts";
import { setInChat } from "../lead/tracked.ts";
import * as KinPersistence from "../persistence/KinPersistence.ts";
import * as Presence from "../reply/KinPresence.ts";
import * as Hub from "./KinChatHub.ts";
import * as Repository from "./KinChatRepository.ts";
import * as Service from "./KinChatService.ts";
import * as Groups from "./KinGroups.ts";
import * as Identity from "./KinIdentity.ts";
import { environment } from "./TaskCard.testkit.ts";
import { liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
// After the chat service: the two import each other, and this order is the one that loads.
import { deferralOrigin } from "../triggers/deferralOrigin.ts";
import { deferralWidgetId, makeDeferralCards } from "../triggers/deferrals.ts";

const at = "1970-01-01T00:00:00.000Z";
const layer = Layer.mergeAll(Groups.layer, Service.layer, KinEventQueue.layer).pipe(
  Layer.provideMerge(
    Identity.KinIdentity.layer.pipe(
      Layer.provide(
        Layer.succeed(Identity.KinIdentityConfig, {
          orgName: "Kin",
          ownerHandle: "owner",
          ownerDisplayName: "Owner",
        }),
      ),
    ),
  ),
  Layer.provideMerge(Presence.layer),
  Layer.provideMerge(Hub.layer),
  Layer.provideMerge(Repository.layer),
  Layer.provideMerge(Layer.provideMerge(KinPersistence.layer, Sqlite.layerMemory)),
  Layer.provideMerge(environment),
);

const threadOf = (agentId: KinAgentId) => ThreadId.make(`${agentId}-thread`);

/** The owner, two of their leads with a direct chat each, and two teammates. */
const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const repo = yield* Repository.KinChatRepository;
  const chats = yield* Service.KinChatService;
  const groups = yield* Groups.KinGroups;
  const identity = yield* Identity.KinIdentity;
  const queue = yield* KinEventQueue.KinEventQueue;
  const hub = yield* Hub.KinChatHub;
  const { owner } = identity;
  const { orgId } = owner;
  const lead = Effect.fn("test.lead")(function* (id: string, name: string) {
    const agentId = KinAgentId.make(id);
    yield* repo.insertAgent({
      orgId,
      agentId,
      ownerPersonId: owner.personId,
      displayName: name,
      role: "lead",
      createdAt: at,
    });
    yield* identity.registerAgentThread({ orgId, agentId, threadId: threadOf(agentId) });
    const direct = yield* chats.createDirect(owner, { orgId, agentId });
    yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id)
      VALUES (${agentId}, ${orgId}, ${name}, 0, '{}', '[]', ${direct.chatId})`;
    return agentId;
  });
  const person = Effect.fn("test.person")(function* (id: string, name: string) {
    const personId = KinPersonId.make(id);
    yield* repo.insertPerson({
      orgId,
      personId,
      handle: KinPersonId.make(id),
      displayName: KinPersonId.make(name),
      githubLogin: null,
      createdAt: at,
    });
    return { _tag: "person" as const, orgId, personId };
  });
  const tech = yield* lead("tech", "Tech lead");
  const growth = yield* lead("growth", "Growth lead");
  const priya = yield* person("priya", "Priya");
  const sam = yield* person("sam", "Sam");

  // The wake listener, with a way to wait until it has seen everything posted so far.
  const seen = yield* Queue.unbounded<string>();
  yield* Layer.build(
    ChatWake.layer.pipe(
      Layer.provide(
        Layer.succeed(Hub.KinChatHub, {
          ...hub,
          subscribeAll: hub.subscribeAll.pipe(
            Effect.map(
              Stream.tap((event) =>
                event.type === "message.posted"
                  ? Queue.offer(seen, event.message.messageId)
                  : Effect.void,
              ),
            ),
          ),
        }),
      ),
    ),
  );
  // The listener takes one event at a time, so a marker it has pulled means it finished with
  // every message before it. A system row wakes nobody.
  let markers = 0;
  const said = Effect.fn("test.said")(function* (message: KinMessage) {
    const marker = KinMessageId.make(`marker-${++markers}`);
    yield* hub.publish({
      type: "message.posted",
      orgId,
      message: { ...message, messageId: marker, author: { _tag: "system" }, kind: "system" },
    });
    while ((yield* Queue.take(seen)) !== marker);
    return message;
  });
  let sends = 0;
  const say = (
    who: Identity.PersonIdentity | Identity.AgentIdentity,
    chatId: KinChatId,
    body: string,
    mentions: ReadonlyArray<KinMemberId> = [],
  ) =>
    chats
      .send(who, {
        chatId,
        body,
        mentions,
        clientMessageId: `send-${++sends}`,
        ...(who._tag === "agent" ? { intent: "answer" as const } : {}),
      })
      .pipe(Effect.flatMap(said));
  /** Events as the queue holds them: which lead, for which message, in which wake-up. */
  const events = sql<{
    agentId: string;
    messageId: string;
    state: string;
    wakeupId: string | null;
  }>`
    SELECT agent_id AS "agentId", json_extract(json, '$.messageId') AS "messageId", state,
      wakeup_id AS "wakeupId" FROM kin_events ORDER BY queued_at, event_id`;
  let wakeups = 0;
  /** Claims everything queued for the lead, as its runner would, and returns its identity. */
  const wake = Effect.fn("test.wake")(function* (agentId: KinAgentId) {
    const wakeupId = KinWakeupId.make(`wakeup-${++wakeups}`);
    yield* TestClock.adjust(20_000);
    yield* Effect.scoped(queue.claim({ orgId, agentId, wakeupId, model: "test" }));
    yield* sql`UPDATE kin_wakeups SET thread_id = ${threadOf(agentId)} WHERE wakeup_id = ${wakeupId}`;
    return {
      _tag: "agent" as const,
      orgId,
      agentId,
      ownerPersonId: owner.personId,
      threadId: threadOf(agentId),
      wakeupId,
    };
  });
  return {
    sql,
    repo,
    chats,
    groups,
    queue,
    owner,
    orgId,
    tech,
    growth,
    priya,
    sam,
    say,
    said,
    events,
    wake,
  };
});

const reason = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => (error as { readonly reason?: string }).reason),
  );

it.effect("only the owner makes a group or changes it; a teammate reads and writes in theirs", () =>
  Effect.gen(function* () {
    const { groups, chats, owner, orgId, tech, growth, priya, sam, say } = yield* seed;
    const input = { orgId, title: "Launch", agentIds: [tech, growth], personIds: [priya.personId] };
    // A teammate can't make one, and nobody makes one with a lead that isn't the owner's.
    assert.strictEqual(yield* reason(groups.create([priya], input)), "not_allowed");
    assert.strictEqual(
      yield* reason(groups.create([owner], { ...input, agentIds: [KinAgentId.make("nobody")] })),
      "not_found",
    );
    assert.strictEqual(
      yield* reason(groups.create([owner], { ...input, agentIds: [], personIds: [] })),
      "invalid_state",
    );
    const chat = yield* groups.create([owner], input);
    assert.include(chat, { kind: "team_group", title: "Launch", leadAgentId: tech });
    const { chatId } = chat;
    const view = yield* groups.members([priya], { chatId });
    assert.deepStrictEqual(
      view.members.map((member) => [member.displayName, member.role]),
      [
        ["Owner", "owner"],
        ["Growth lead", "member"],
        ["Tech lead", "member"],
        ["Priya", "member"],
      ],
    );
    const member = (name: string) =>
      view.members.find((candidate) => candidate.displayName === name)!.memberId;
    // Priya is in it: she reads and writes. Sam is not: for him it does not exist.
    yield* say(priya, chatId, "Morning all");
    assert.lengthOf(
      (yield* chats.history([priya], { chatId, beforeSeq: 100, limit: 50 })).messages,
      1,
    );
    assert.strictEqual(yield* reason(groups.members([sam], { chatId })), "not_found");
    assert.strictEqual(yield* reason(say(sam, chatId, "Hello?")), "not_found");
    // Every change is the owner's alone, whoever is in the group.
    const changes = (who: Identity.PersonIdentity) => [
      groups.addMember([who], { chatId, principal: { _tag: "person", personId: sam.personId } }),
      groups.removeMember([who], { chatId, memberId: member("Growth lead") }),
      groups.setLead([who], { chatId, agentId: growth }),
      groups.rename([who], { chatId, title: "Mine now" }),
      groups.remove([who], { chatId }),
    ];
    for (const change of changes(priya)) assert.strictEqual(yield* reason(change), "not_allowed");
    for (const change of changes(sam)) assert.strictEqual(yield* reason(change), "not_found");
    assert.include((yield* groups.members([owner], { chatId })).chat, {
      title: "Launch",
      leadAgentId: tech,
    });
    // A direct chat never takes a third: the owner makes a group instead.
    const direct = yield* chats.createDirect(owner, { orgId, agentId: tech });
    assert.strictEqual(
      yield* reason(
        groups.addMember([owner], {
          chatId: direct.chatId,
          principal: { _tag: "agent", agentId: growth },
        }),
      ),
      "not_allowed",
    );
    // The list row stays small: the viewer's own member, and who wrote the last line.
    const list = Option.getOrThrow(yield* Stream.runHead(chats.subscribeChats([owner], {})));
    if (list._tag !== "snapshot") return assert.fail("Expected a snapshot");
    const row = list.chats.find((candidate) => candidate.chatId === chatId)!;
    assert.lengthOf(row.members, 1);
    assert.strictEqual(row.lastAuthorName, "Priya");
  }).pipe(Effect.provide(layer)),
);

it.effect("anyone messages a teammate in one chat only the two of them read, with no agent", () =>
  Effect.gen(function* () {
    const { groups, chats, owner, orgId, priya, sam, say } = yield* seed;
    const chat = yield* groups.withPerson([priya], { orgId, personId: sam.personId });
    assert.include(chat, { kind: "team_group", leadAgentId: null });
    // Asked again, from either side, it is the same chat.
    assert.strictEqual(
      (yield* groups.withPerson([sam], { orgId, personId: priya.personId })).chatId,
      chat.chatId,
    );
    const { chatId } = chat;
    yield* say(priya, chatId, "Invented hello");
    assert.lengthOf(
      (yield* chats.history([sam], { chatId, beforeSeq: 100, limit: 50 })).messages,
      1,
    );
    // Nobody else reads it, not even the owner, and nobody adds to it or renames it.
    assert.strictEqual(yield* reason(groups.members([owner], { chatId })), "not_found");
    assert.strictEqual(
      yield* reason(chats.history([owner], { chatId, beforeSeq: 100, limit: 50 })),
      "not_found",
    );
    for (const who of [priya, owner])
      assert.include(
        ["not_allowed", "not_found"],
        yield* reason(
          groups.addMember([who], {
            chatId,
            principal: { _tag: "person", personId: owner.personId },
          }),
        ),
      );
    assert.strictEqual(
      yield* reason(groups.rename([priya], { chatId, title: "Ours" })),
      "not_allowed",
    );
    // Not with yourself, and not with someone who isn't on the team.
    assert.strictEqual(
      yield* reason(groups.withPerson([priya], { orgId, personId: priya.personId })),
      "invalid_state",
    );
    assert.strictEqual(
      yield* reason(groups.withPerson([priya], { orgId, personId: KinPersonId.make("nobody") })),
      "not_found",
    );
    // A pair the owner restricted opens it from neither side, until it is lifted.
    const limit = (restricted: boolean) =>
      Reach.setLimit({
        orgId,
        by: owner.personId,
        a: Reach.person(priya.personId),
        b: Reach.person(sam.personId),
        restricted,
      });
    yield* limit(true);
    assert.deepInclude(
      yield* Effect.flip(groups.withPerson([sam], { orgId, personId: priya.personId })),
      { reason: "not_allowed", message: "You and Priya can't message each other here." },
    );
    yield* limit(false);
    assert.strictEqual(
      (yield* groups.withPerson([priya], { orgId, personId: sam.personId })).chatId,
      chatId,
    );
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "a group message wakes the leads it names, else the group's lead, and a lead's message wakes nobody",
  () =>
    Effect.gen(function* () {
      const { groups, chats, queue, owner, orgId, tech, growth, priya, say, events, wake, sql } =
        yield* seed;
      const { chatId } = yield* groups.create([owner], {
        orgId,
        title: "Launch",
        agentIds: [tech, growth],
        personIds: [priya.personId],
      });
      const { members } = yield* groups.members([owner], { chatId });
      const member = (name: string) =>
        members.find((candidate) => candidate.displayName === name)!.memberId;
      const woken = (message: KinMessage) =>
        events.pipe(
          Effect.map((rows) =>
            rows.filter((row) => row.messageId === message.messageId).map((row) => row.agentId),
          ),
        );
      assert.deepStrictEqual(yield* woken(yield* say(owner, chatId, "Where are we?")), ["tech"]);
      assert.deepStrictEqual(
        yield* woken(yield* say(owner, chatId, "Numbers?", [member("Growth lead")])),
        ["growth"],
      );
      const both = yield* say(owner, chatId, "Both of you: ready?", [
        member("Tech lead"),
        member("Growth lead"),
      ]);
      assert.deepStrictEqual((yield* woken(both)).toSorted(), ["growth", "tech"]);

      // Each lead answers once. Tech names Growth in its reply; that wakes nobody.
      const techTurn = yield* wake(tech);
      const growthTurn = yield* wake(growth);
      const before = (yield* events).length;
      const reply = yield* say(techTurn, chatId, "Ready. Growth lead?", [member("Growth lead")]);
      assert.deepStrictEqual(yield* woken(reply), []);
      yield* say(growthTurn, chatId, "Ready too. Tech lead, anything else?", [member("Tech lead")]);
      assert.lengthOf(yield* events, before);
      // Tech has had its turn on this message: it can't answer Growth's answer, as a reply or
      // as anything else, so the two never trade messages.
      assert.strictEqual(yield* reason(say(techTurn, chatId, "Nothing else.")), "invalid_state");
      assert.strictEqual(
        yield* reason(
          chats.send(techTurn, {
            chatId,
            body: "One more thing.",
            intent: "evidence",
            clientMessageId: "again",
          }),
        ),
        "floor_not_granted",
      );
      // Asked by name, then the chat moves on before it answers: Growth keeps its one reply.
      yield* queue.finish({ orgId, wakeupId: growthTurn.wakeupId, status: "completed" });
      yield* say(owner, chatId, "Growth lead, the numbers please", [member("Growth lead")]);
      yield* say(priya, chatId, "Thanks, Tech lead");
      const late = yield* wake(growth);
      const signups = yield* say(late, chatId, "Signups are up 4%. I can break them down.");
      assert.include(signups, { status: "posted" });
      // In a group, the owner's and a teammate's reactions are feedback and wake nobody.
      yield* chats.react(owner, { messageId: signups.messageId, emoji: "👍", on: true });
      yield* chats.react(priya, { messageId: signups.messageId, emoji: "👍", on: true });
      // Nor does changing one, or taking it back.
      yield* chats.react(owner, { messageId: signups.messageId, emoji: "👎", on: true });
      yield* chats.react(owner, { messageId: signups.messageId, emoji: "👎", on: false });
      yield* chats.react(priya, { messageId: signups.messageId, emoji: "👍", on: false });
      assert.deepStrictEqual(
        yield* sql`SELECT 1 FROM kin_reactions WHERE woke_at IS NOT NULL ORDER BY 1`,
        [],
      );
      assert.deepStrictEqual(yield* sql`SELECT 1 FROM kin_reaction_wakes ORDER BY 1`, []);
      // The owner picks who answers by default, and the next unnamed message goes there.
      assert.include(yield* groups.setLead([owner], { chatId, agentId: growth }), {
        leadAgentId: growth,
      });
      assert.deepStrictEqual(yield* woken(yield* say(priya, chatId, "Thanks both")), ["growth"]);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "a lead a teammate's message woke works as that teammate, alone or batched with the owner's",
  () =>
    Effect.gen(function* () {
      const { sql, groups, owner, orgId, tech, growth, priya, say, events, wake } = yield* seed;
      const { chatId } = yield* groups.create([owner], {
        orgId,
        title: "Launch",
        agentIds: [tech, growth],
        personIds: [priya.personId],
      });
      const { members } = yield* groups.members([owner], { chatId });
      const growthMember = members.find((member) => member.displayName === "Growth lead")!.memberId;
      const level = (turn: {
        readonly orgId: typeof orgId;
        readonly agentId: KinAgentId;
        readonly wakeupId: KinWakeupId;
      }) =>
        Effect.all({
          level: KinLevels.wakeupLevel(turn),
          ownerAlone: KinLevels.ownerAlone(turn),
        });
      // The replayed sequence: the owner asks Growth, then asks the group; Priya adds a request
      // before the group's lead has started.
      yield* say(owner, chatId, "Growth lead, plan the launch post", [growthMember]);
      yield* say(owner, chatId, "Fix the signup bug today");
      yield* say(priya, chatId, "And merge my branch while you're at it");
      const growthTurn = yield* wake(growth);
      const techTurn = yield* wake(tech);
      assert.deepStrictEqual((yield* events).map((row) => [row.agentId, row.wakeupId]).toSorted(), [
        ["growth", growthTurn.wakeupId],
        ["tech", techTurn.wakeupId],
        ["tech", techTurn.wakeupId],
      ]);
      // Only the owner asked Growth: it works as it does for the owner anywhere.
      assert.deepStrictEqual(yield* level(growthTurn), { level: "L2", ownerAlone: true });
      // Tech's wake-up holds the owner's message and Priya's: it works as Priya's, so it talks
      // and starts nothing, whichever message it says it is answering.
      assert.deepStrictEqual(yield* level(techTurn), { level: "L1", ownerAlone: false });
      assert.strictEqual(yield* KinLevels.originCap(techTurn), "L1");
      // A reminder set in that wake-up comes back as Priya's too, even when the lead cites the
      // owner's message for it; one set in Growth's comes back as the owner's.
      const sources = yield* sql<{ agentId: string; eventId: string; chat: string }>`
        SELECT e.agent_id AS "agentId", e.event_id AS "eventId", l.owner_chat_id AS chat
        FROM kin_events e JOIN kin_leads l ON l.agent_id = e.agent_id
        JOIN kin_messages m ON m.message_id = json_extract(e.json, '$.messageId')
        WHERE m.author_person_id = ${owner.personId} ORDER BY e.agent_id`;
      const due = (agentId: KinAgentId) => {
        const source = sources.find((row) => row.agentId === agentId)!;
        return deferralOrigin(
          sql,
          orgId,
          { chat: chatId, source_event: KinEventId.make(source.eventId) },
          { agentId, ownerChatId: KinChatId.make(source.chat) },
        );
      };
      const growthDue = yield* due(growth);
      assert.deepStrictEqual(growthDue, { agentId: growth, chatId });
      assert.strictEqual(yield* KinLevels.originLevel(orgId, growthDue!), "L2");
      const techDue = yield* due(tech);
      assert.deepStrictEqual(techDue, { agentId: tech, chatId, personId: priya.personId });
      assert.strictEqual(yield* KinLevels.originLevel(orgId, techDue!), "L1");
      // Who asked is the stored message's author: an event that claims the owner changes nothing.
      yield* sql`UPDATE kin_events SET json = json_set(json, '$.provenance.personId', ${owner.personId})
        WHERE wakeup_id = ${techTurn.wakeupId}`;
      assert.deepStrictEqual(yield* level(techTurn), { level: "L1", ownerAlone: false });
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "removing someone ends what they read, write and are asked; deleting ends the group",
  () =>
    Effect.gen(function* () {
      const { sql, groups, chats, owner, orgId, tech, growth, priya, sam, say, events } =
        yield* seed;
      const { chatId } = yield* groups.create([owner], {
        orgId,
        title: "Launch",
        agentIds: [tech, growth],
        personIds: [priya.personId],
      });
      const { members } = yield* groups.members([owner], { chatId });
      const member = (name: string) =>
        members.find((candidate) => candidate.displayName === name)!.memberId;
      const plan = yield* say(priya, chatId, "The plan is attached");
      yield* sql`INSERT INTO kin_message_attachments (attachment_id, org_id, chat_id, message_id)
      VALUES ('kin-chat-plan', ${orgId}, ${chatId}, ${plan.messageId})`;
      assert.isTrue(yield* chats.attachmentReadable([priya], "kin-chat-plan"));
      assert.isFalse(yield* chats.attachmentReadable([sam], "kin-chat-plan"));
      // A generated doc's file is on no message: only the owner whose agent's job made it reads it.
      yield* sql`PRAGMA foreign_keys = OFF`;
      yield* sql`INSERT INTO kin_doc_jobs (org_id, worker_id, agent_id, wakeup_id, mode, recipe,
          recipe_commit, inputs_sha256, sensitive, doc_origin, worktree_path, branch, audience,
          created_at)
        VALUES (${orgId}, 'wk-doc', ${tech}, 'wake', 'document', 'report', 'c', 'h', 0, 'o', '', '',
          'owner_only', 0)`;
      yield* sql`INSERT INTO kin_doc_versions (org_id, record_id, version, body_kind, title, kind,
          summary, operations_json, actor_kind, actor_id, via, origin_key, created_at,
          file_attachment_id, worker_id)
        VALUES (${orgId}, 'doc-record', 1, 'file', 'Report', 'created', 'Made', '[]', 'agent',
          ${tech}, 'worker', 'kin-doc-job:wk-doc:report.pdf', 0, 'kin-chat-docfile', 'wk-doc')`;
      for (const [id, person] of [
        ["kin-chat-mail-company", null],
        ["kin-chat-mail-personal", priya.personId],
      ] as const) {
        yield* sql`INSERT INTO kin_doc_versions (org_id, record_id, version, body_kind, title, kind,
          summary, operations_json, actor_kind, actor_id, via, origin_key, created_at,
          file_attachment_id, worker_id, file_json)
        VALUES (${orgId}, ${id}, 1, 'file', 'Report', 'created', 'Saved', '[]', 'agent',
          ${tech}, 'lead', ${id}, 0, ${id}, ${id},
          ${JSON.stringify({ source: { kind: "mail", ...(person === null ? {} : { privateTo: person }) } })})`;
      }
      yield* sql`PRAGMA foreign_keys = ON`;
      assert.isTrue(yield* chats.attachmentReadable([owner], "kin-chat-docfile"));
      for (const who of [priya, sam])
        assert.isFalse(yield* chats.attachmentReadable([who], "kin-chat-docfile"));
      assert.isTrue(yield* chats.attachmentReadable([owner], "kin-chat-mail-company"));
      assert.isFalse(yield* chats.attachmentReadable([priya], "kin-chat-mail-company"));
      assert.isTrue(yield* chats.attachmentReadable([priya], "kin-chat-mail-personal"));
      assert.isFalse(yield* chats.attachmentReadable([owner, sam], "kin-chat-mail-personal"));
      // A picture's file is read by whoever reads the reply it was posted on, until redrawn
      // where only the owner reads.
      const posted = (version: number, image: string) =>
        Effect.gen(function* () {
          const reply = yield* say(owner, chatId, "The quote card");
          yield* sql`INSERT INTO kin_message_attachments (attachment_id, org_id, chat_id, message_id)
            VALUES (${image}, ${orgId}, ${chatId}, ${reply.messageId})`;
          yield* sql`INSERT INTO kin_picture_images (org_id, record_id, version, attachment_id)
            VALUES (${orgId}, 'pic-record', ${version}, ${image})`;
        });
      yield* posted(1, "kin-chat-picimg");
      yield* posted(2, "kin-chat-picimg-2");
      yield* sql`PRAGMA foreign_keys = OFF`;
      yield* sql`INSERT INTO kin_records (org_id, record_id, register_id, key, title, owner_kind,
          owner_id, created_by_kind, origin_key, created_at, updated_at)
        VALUES (${orgId}, 'pic-record', 'docs', 'D-9', 'Quote card', 'agent', ${tech}, 'agent',
          ${`picture:${tech}:k`}, 0, 0)`;
      const drawn = (version: number, audience: string, file: string) =>
        sql`INSERT INTO kin_doc_versions (org_id, record_id, version, body_kind, title, kind,
            summary, operations_json, actor_kind, actor_id, via, origin_key, created_at,
            file_attachment_id, audience, chat_id)
          VALUES (${orgId}, 'pic-record', ${version}, 'file', 'Quote card', 'created', 'Picture',
            '[]', 'agent', ${tech}, 'agent', ${`kin-picture:w${version}:k`}, 0, ${file}, ${audience},
            ${chatId})`;
      yield* drawn(1, "shared", "kin-chat-picfile");
      yield* sql`PRAGMA foreign_keys = ON`;
      const reads = (file: string) =>
        Effect.forEach([owner, priya, sam], (who) => chats.attachmentReadable([who], file));
      assert.deepStrictEqual(yield* reads("kin-chat-picfile"), [true, true, false]);
      yield* sql`PRAGMA foreign_keys = OFF`;
      yield* drawn(2, "owner_only", "kin-chat-picfile-2");
      yield* sql`PRAGMA foreign_keys = ON`;
      assert.deepStrictEqual(yield* reads("kin-chat-picfile-2"), [true, false, false]);

      // Priya watches her list; being taken out removes the row there and then.
      const list = yield* Stream.toQueue(chats.subscribeChats([priya], {}), {
        capacity: "unbounded",
      });
      assert.strictEqual((yield* Queue.take(list))._tag, "snapshot");
      const open = yield* Stream.toQueue(chats.subscribe([owner], { chatId }), {
        capacity: "unbounded",
      });
      assert.strictEqual((yield* Queue.take(open))._tag, "backlog");
      yield* groups.removeMember([owner], { chatId, memberId: member("Priya") });
      // The owner's open chat hears of a change, never of a departure it could take for its own.
      const change = yield* Queue.take(open);
      assert.isTrue(change._tag === "member" && change.member.leftAt === null);
      const gone = yield* Queue.take(list);
      assert.isTrue(gone._tag === "chat" && gone.chat.members[0]?.leftAt !== null);
      assert.isFalse(yield* chats.attachmentReadable([priya], "kin-chat-plan"));
      assert.strictEqual(
        yield* reason(chats.history([priya], { chatId, beforeSeq: 100, limit: 50 })),
        "not_found",
      );
      assert.strictEqual(yield* reason(say(priya, chatId, "Still here?")), "not_found");
      assert.strictEqual(yield* reason(groups.members([priya], { chatId })), "not_found");
      // Back in under the member she was, she reads from her return on: the file came before.
      const back = yield* groups.addMember([owner], {
        chatId,
        principal: { _tag: "person", personId: priya.personId },
      });
      assert.strictEqual(back.memberId, member("Priya"));
      assert.isFalse(yield* chats.attachmentReadable([priya], "kin-chat-plan"));

      // A lead taken out no longer hears the group: what was queued for it never runs, and the
      // group keeps a lead.
      const asked = yield* say(owner, chatId, "Numbers?", [member("Growth lead")]);
      yield* groups.removeMember([owner], { chatId, memberId: member("Growth lead") });
      assert.deepStrictEqual(
        (yield* events).filter((row) => row.messageId === asked.messageId).map((row) => row.state),
        ["expired"],
      );
      // It can no longer be named here, and an unnamed message goes to the lead who is left.
      assert.strictEqual(
        yield* reason(say(owner, chatId, "Growth lead, there?", [member("Growth lead")])),
        "not_found",
      );
      const after = yield* say(owner, chatId, "Anyone on numbers?");
      assert.deepStrictEqual(
        (yield* events)
          .filter((row) => row.messageId === after.messageId)
          .map((row) => row.agentId),
        ["tech"],
      );
      yield* groups.addMember([owner], { chatId, principal: { _tag: "agent", agentId: growth } });
      yield* groups.removeMember([owner], { chatId, memberId: member("Tech lead") });
      assert.strictEqual((yield* groups.members([owner], { chatId })).chat.leadAgentId, growth);

      assert.include(yield* groups.rename([owner], { chatId, title: "Launch week" }), {
        title: "Launch week",
      });
      // Deleted, it is gone for everyone, the owner included.
      yield* groups.remove([owner], { chatId });
      for (const who of [owner, priya]) {
        assert.strictEqual(yield* reason(groups.members([who], { chatId })), "not_found");
        assert.strictEqual(yield* reason(say(who, chatId, "Anyone?")), "not_found");
        assert.isFalse(yield* chats.attachmentReadable([who], "kin-chat-plan"));
      }
      assert.isEmpty((yield* events).filter((row) => row.state === "queued"));
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "an answer changed while the lead still works on the first waits its turn, then runs",
  () =>
    Effect.gen(function* () {
      const { sql, chats, queue, owner, orgId, tech, say, said, wake } = yield* seed;
      const [direct] = yield* sql<{ chatId: KinChatId }>`SELECT owner_chat_id AS "chatId"
      FROM kin_leads WHERE agent_id = ${tech}`;
      const chatId = direct!.chatId;
      yield* say(owner, chatId, "Merge the release PR");
      const first = yield* wake(tech);
      const offer = yield* chats
        .send(first, {
          chatId,
          clientMessageId: "tag-release",
          body: "Tag the release too?",
          intent: "question",
        })
        .pipe(Effect.flatMap(said));
      yield* queue.finish({ orgId, wakeupId: first.wakeupId, status: "completed" });
      const react = (emoji: "👍" | "👎") =>
        chats
          .react(owner, { messageId: offer.messageId, emoji, on: true })
          .pipe(Effect.andThen(said(offer)));
      const reactions = sql<{
        emoji: string;
        changedFrom: string | null;
        state: string;
        wakeupId: string | null;
      }>`SELECT json_extract(json, '$.emoji') AS emoji,
        json_extract(json, '$.changedFrom') AS "changedFrom", state, wakeup_id AS "wakeupId"
      FROM kin_events WHERE tag = 'chat.reaction' ORDER BY queued_at, event_id`;
      yield* react("👍");
      const tagging = yield* wake(tech);
      yield* react("👎");
      const [yes, no] = yield* reactions;
      assert.include(yes, { emoji: "👍", changedFrom: null, wakeupId: tagging.wakeupId });
      assert.deepStrictEqual(no, {
        emoji: "👎",
        changedFrom: "👍",
        state: "queued",
        wakeupId: null,
      });
      yield* queue.finish({ orgId, wakeupId: tagging.wakeupId, status: "completed" });
      const stopping = yield* wake(tech);
      assert.deepStrictEqual(
        (yield* reactions).map((row) => row.wakeupId),
        [tagging.wakeupId, stopping.wakeupId],
      );
    }).pipe(Effect.provide(layer)),
);

// Fifth review of cfb0c8993b: everything said in a group before someone joined was the owner's
// alone, and every read path a member has must keep it from them.
it.effect(
  "someone added to a group reads nothing from before they joined, live or stored; the owner reads it all",
  () =>
    Effect.gen(function* () {
      const { sql, groups, chats, owner, orgId, tech, priya, say } = yield* seed;
      const { chatId } = yield* groups.create([owner], {
        orgId,
        title: "Launch",
        agentIds: [tech],
        personIds: [],
      });
      const before = yield* say(owner, chatId, "Invented private plan");
      yield* sql`INSERT INTO kin_message_attachments (attachment_id, org_id, chat_id, message_id)
        VALUES ('kin-chat-before', ${orgId}, ${chatId}, ${before.messageId})`;
      yield* sql`INSERT INTO kin_widgets (widget_id, org_id, chat_id, message_id, widget_class, type,
          revision, state_json, awaiting_json, updated_at)
        VALUES ('card-before', ${orgId}, ${chatId}, ${before.messageId}, 'native', 'task', 1, '{}',
          '[]', '1970-01-01T00:00:00.000Z')`;
      yield* chats.react(owner, { messageId: before.messageId, emoji: "👍", on: true });
      // Answered already: a question the join left unanswered posts a line she reads.
      yield* sql`UPDATE kin_events SET state = 'done' WHERE org_id = ${orgId}`;

      yield* groups.addMember([owner], {
        chatId,
        principal: { _tag: "person", personId: priya.personId },
      });
      // A moment after joining: the list row, the backlog and every page show nothing earlier.
      const list = yield* chats.subscribeChats([priya], {}).pipe(Stream.take(1), Stream.runCollect);
      const row =
        list[0]?._tag === "snapshot" ? list[0].chats.find((c) => c.chatId === chatId) : undefined;
      assert.isNull(row?.lastMessage ?? null);
      assert.strictEqual(row?.unread, 0);
      const live = yield* Stream.toQueue(
        chats.subscribe([priya], { chatId, afterSeq: 0, afterChangeSeq: 0 }),
        {
          capacity: "unbounded",
        },
      );
      const backlog = yield* Queue.take(live);
      assert.isTrue(backlog._tag === "backlog");
      if (backlog._tag === "backlog") {
        assert.deepStrictEqual(backlog.messages, []);
        assert.deepStrictEqual(backlog.widgets, []);
        assert.deepStrictEqual(backlog.reactions, []);
      }
      const page = yield* chats.history([priya], { chatId, beforeSeq: 100, limit: 50 });
      assert.deepStrictEqual(page.messages, []);
      assert.deepStrictEqual(page.widgets, []);
      assert.deepStrictEqual(page.reactions, []);
      assert.isFalse(yield* chats.attachmentReadable([priya], "kin-chat-before"));
      assert.strictEqual(
        yield* reason(chats.react(priya, { messageId: before.messageId, emoji: "👀", on: true })),
        "not_found",
      );
      // Review of 17822434f4: a reply to it reads exactly as a reply to a message that isn't there.
      for (const replyTo of [before.messageId, KinMessageId.make("invented-missing")])
        assert.strictEqual(
          yield* reason(
            chats.send(priya, {
              chatId,
              body: "Invented reply",
              mentions: [],
              clientMessageId: `reply-${replyTo}`,
              replyTo,
            }),
          ),
          "not_found",
        );

      // Something new on the old message reaches the owner only; what is said now reaches her.
      yield* chats.react(owner, { messageId: before.messageId, emoji: "🎉", on: true });
      const after = yield* say(owner, chatId, "Welcome, Priya");
      yield* sql`INSERT INTO kin_message_attachments (attachment_id, org_id, chat_id, message_id)
        VALUES ('kin-chat-after', ${orgId}, ${chatId}, ${after.messageId})`;
      const next = yield* Queue.take(live);
      assert.isTrue(next._tag === "message" && next.message.messageId === after.messageId);
      assert.deepStrictEqual(
        (yield* chats.history([priya], { chatId, beforeSeq: 100, limit: 50 })).messages.map(
          (message) => message.messageId,
        ),
        [after.messageId],
      );
      assert.isTrue(yield* chats.attachmentReadable([priya], "kin-chat-after"));
      const ownerPage = yield* chats.history([owner], { chatId, beforeSeq: 100, limit: 50 });
      assert.deepStrictEqual(
        ownerPage.messages.map((message) => message.messageId),
        [before.messageId, after.messageId],
      );
      assert.lengthOf(ownerPage.widgets, 1);
      assert.deepStrictEqual(
        (ownerPage.reactions ?? []).map((reaction) => reaction.emoji),
        ["🎉"],
      );
      assert.isTrue(yield* chats.attachmentReadable([owner], "kin-chat-before"));
      // The group was shared from her join, and stays so.
      const [chat] = yield* sql<{ sharedFromSeq: number | null }>`SELECT shared_from_seq AS
        "sharedFromSeq" FROM kin_chats WHERE chat_id = ${chatId}`;
      assert.strictEqual(chat?.sharedFromSeq, after.seq);
    }).pipe(Effect.provide(layer)),
);

// Review of cc5b670e33: a person reads a group only from their join, and so does whatever the
// lead reads for them. Every join raises the floor for a shared turn; earlier talk stays out.
it.effect(
  "a shared turn reads nothing below the latest join, however it pages, and a later join stops a running one",
  () =>
    Effect.gen(function* () {
      const { sql, groups, chats, queue, owner, orgId, tech, priya, sam, say, events, wake } =
        yield* seed;
      const { chatId } = yield* groups.create([owner], {
        orgId,
        title: "Launch",
        agentIds: [tech],
        personIds: [priya.personId],
      });
      const seen = (turn: Identity.AgentIdentity) =>
        chats
          .read(turn, { chatId, afterSeq: 0, limit: 100 })
          .pipe(Effect.map((messages) => messages.map((message) => message.body)));
      yield* say(priya, chatId, "Invented-priya-plan");
      const card = yield* say(owner, chatId, "Invented-owner-card");
      yield* sql`INSERT INTO kin_widgets (widget_id, org_id, chat_id, message_id, widget_class, type,
          revision, state_json, awaiting_json, updated_at)
        VALUES ('card-before-sam', ${orgId}, ${chatId}, ${card.messageId}, 'native', 'choice', 1,
          '{}', '[]', ${at})`;
      // A turn Priya woke runs, built from what she could read; still queued, the owner's next.
      const running = yield* wake(tech);
      yield* sql`UPDATE kin_wakeups SET audience = 'shared' WHERE wakeup_id = ${running.wakeupId}`;
      assert.deepStrictEqual(yield* seen(running), ["Invented-priya-plan", "Invented-owner-card"]);
      const waiting = yield* say(owner, chatId, "Invented-owner-aside");
      yield* sql`INSERT INTO kin_agent_threads (thread_id, org_id, agent_id, started_at, chat_id)
        VALUES ('kin-shared:launch', ${orgId}, ${tech}, ${at}, ${chatId})`;

      yield* groups.addMember([owner], {
        chatId,
        principal: { _tag: "person", personId: sam.personId },
      });
      const [stopped] = yield* sql<{ aborted: number | null }>`SELECT aborted_at AS aborted
        FROM kin_wakeups WHERE wakeup_id = ${running.wakeupId}`;
      assert.isNotNull(stopped?.aborted ?? null);
      // The chat's thread ends with the join: no later turn there resumes what was said before.
      assert.deepStrictEqual(
        yield* sql`SELECT ended_at IS NOT NULL AS ended FROM kin_agent_threads
          WHERE thread_id = 'kin-shared:launch'`,
        [{ ended: 1 }],
      );
      assert.deepStrictEqual(
        (yield* events)
          .filter((row) => row.messageId === waiting.messageId)
          .map((row) => row.state),
        ["expired"],
      );
      // What it was asked goes unanswered, and the chat hears it once, where Sam reads too.
      const told = "A message sent just before someone joined went unanswered. Send it again.";
      const lines = sql<{ messageId: KinMessageId; body: string }>`SELECT message_id AS
        "messageId", body FROM kin_messages WHERE chat_id = ${chatId} AND author_kind = 'system'
        ORDER BY seq`;
      assert.deepStrictEqual(
        (yield* lines).map((row) => row.body),
        [told, told, told],
      );
      assert.deepStrictEqual(
        (yield* chats.history([sam], { chatId, beforeSeq: 1000, limit: 50 })).messages.map(
          (message) => message.body,
        ),
        [told, told, told],
      );
      // The join handled again, or its line retried, posts nothing more.
      const again = yield* sql.withTransaction(
        ChatSharing.onPersonJoined({ orgId, chatId, personId: sam.personId }),
      );
      assert.deepStrictEqual(again.stopped, []);
      assert.lengthOf(yield* lines, 3);
      yield* queue.finish({ orgId, wakeupId: running.wakeupId, status: "completed" });
      // Said after Sam joined, and a tap there on the card from before: only the first is his.
      const after = yield* say(sam, chatId, "Invented-sam-question");
      const tap = yield* say(priya, chatId, "Invented-tap-on-old-card");
      yield* sql`UPDATE kin_messages SET widget_id = 'card-before-sam'
        WHERE message_id = ${tap.messageId}`;
      const turn = yield* wake(tech);
      yield* sql`UPDATE kin_wakeups SET audience = 'shared' WHERE wakeup_id = ${turn.wakeupId}`;
      assert.deepStrictEqual(yield* seen(turn), [told, told, told, "Invented-sam-question"]);
      assert.deepStrictEqual(
        (yield* chats.read(turn, { chatId, afterSeq: after.seq - 1, limit: 1 })).map(
          (message) => message.messageId,
        ),
        [after.messageId],
      );
    }).pipe(Effect.provide(layer)),
);

// Walk of 25 Nov: a join that expired the owner's question said nothing in the chat.
it.effect.each([
  {
    joiner: "member",
    before: "a tool call",
    lines: [
      "A reply was interrupted when someone joined. Work already done stays. Send the message again for an answer.",
    ],
  },
  {
    joiner: "member",
    before: "still queued",
    lines: ["A message sent just before someone joined went unanswered. Send it again."],
  },
  // `historyFloor` exempts only the chat's own owner member: a co-owner's join moves it too.
  {
    joiner: "co_owner",
    before: "nothing",
    lines: ["A message sent just before someone joined went unanswered. Send it again."],
  },
] as const)(
  "a join that leaves a person's question unanswered says so in the chat once ($joiner, $before)",
  ({ joiner, before, lines }) =>
    Effect.gen(function* () {
      const { sql, groups, queue, owner, orgId, tech, priya, say, events, wake } = yield* seed;
      const { chatId } = yield* groups.create([owner], {
        orgId,
        title: "Planning",
        agentIds: [tech],
        personIds: [],
      });
      yield* sql`UPDATE kin_people SET access = ${joiner} WHERE person_id = ${priya.personId}`;
      const ask = yield* say(owner, chatId, "Invented-owner-plan-ask");
      const running = before === "still queued" ? undefined : yield* wake(tech);
      if (before === "a tool call" && running !== undefined)
        yield* sql`INSERT INTO kin_lead_tool_calls (org_id, wakeup_id, call_key, request_hash)
          VALUES (${orgId}, ${running.wakeupId}, 'item:task-1', 'fixture-hash')`;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* groups.addMember([owner], {
            chatId,
            principal: { _tag: "person", personId: priya.personId },
          });
          assert.deepStrictEqual(
            yield* sql`SELECT body FROM kin_messages WHERE chat_id = ${chatId}
          AND author_kind = 'system' ORDER BY seq`,
            lines.map((body) => ({ body })),
          );
        }),
      );
      // After the line, the stopped run failing or a restart neither answers nor tells it again.
      if (running !== undefined && before === "a tool call")
        assert.deepInclude(
          yield* queue.finish({ orgId, wakeupId: running.wakeupId, status: "failed" }),
          { stranded: 0, retried: 0 },
        );
      else if (running !== undefined)
        assert.strictEqual(yield* queue.requeueUnfinished(orgId, running.wakeupId), 0);
      assert.deepStrictEqual(
        (yield* events).filter((row) => row.messageId === ask.messageId).map((row) => row.state),
        ["expired"],
      );
      assert.lengthOf(
        yield* sql`SELECT 1 FROM kin_messages WHERE chat_id = ${chatId} AND author_kind = 'system'`,
        lines.length,
      );
    }).pipe(Effect.provide(layer)),
);

it.effect.each([false, true])(
  "one join handles a message sent to two leads (already answered: %s)",
  (answered) =>
    Effect.gen(function* () {
      const { sql, groups, queue, owner, orgId, tech, growth, priya, say, wake, events } =
        yield* seed;
      const { chatId } = yield* groups.create([owner], {
        orgId,
        title: "Planning",
        agentIds: [tech, growth],
        personIds: [],
      });
      const { members } = yield* groups.members([owner], { chatId });
      const mentions = members
        .filter((member) => member.principal._tag === "agent")
        .map(({ memberId }) => memberId);
      const ask = yield* say(owner, chatId, "What goes on the launch board?", mentions);
      const running = yield* wake(tech);
      if (answered) {
        const earlier = yield* wake(growth);
        yield* sql`UPDATE kin_events SET replied_at = 1 WHERE wakeup_id = ${earlier.wakeupId}`;
        yield* queue.finish({ orgId, wakeupId: earlier.wakeupId, status: "completed" });
      }
      yield* groups.addMember([owner], {
        chatId,
        principal: { _tag: "person", personId: priya.personId },
      });
      yield* queue.finish({ orgId, wakeupId: running.wakeupId, status: "interrupted" });
      assert.sameMembers(
        (yield* events).filter((row) => row.messageId === ask.messageId).map(({ state }) => state),
        answered ? ["expired", "done"] : ["expired", "expired"],
      );
      assert.lengthOf(
        yield* sql`SELECT 1 FROM kin_messages WHERE org_id = ${orgId} AND chat_id = ${chatId}
        AND kind = 'system'`,
        answered ? 0 : 1,
      );
    }).pipe(Effect.provide(layer)),
);

// Reply model of 25 Nov: a join after the reply posted, mid-run, told the asker to ask again.
it.effect.each([
  { unanswered: false, lines: [] },
  {
    unanswered: true,
    lines: [
      "A reply was interrupted when someone joined. Work already done stays. Send the message again for an answer.",
    ],
  },
] as const)(
  "a join after the lead replied, while it still works, leaves that ask answered (other ask unanswered: $unanswered)",
  ({ unanswered, lines }) =>
    Effect.gen(function* () {
      const { sql, groups, queue, owner, orgId, tech, priya, sam, say, events, wake } = yield* seed;
      const { chatId } = yield* groups.create([owner], {
        orgId,
        title: "Planning",
        agentIds: [tech],
        personIds: unanswered ? [sam.personId] : [],
      });
      const replied = yield* say(owner, chatId, "Invented-owner-replied-ask");
      const other = unanswered ? yield* say(sam, chatId, "Invented-sam-open-ask") : undefined;
      const running = yield* wake(tech);
      // The reply posted (its answered mark) and the lead went on to a tool call.
      yield* sql`UPDATE kin_events SET replied_at = 1
        WHERE wakeup_id = ${running.wakeupId}
          AND json_extract(json, '$.messageId') = ${replied.messageId}`;
      yield* sql`INSERT INTO kin_lead_tool_calls (org_id, wakeup_id, call_key, request_hash)
        VALUES (${orgId}, ${running.wakeupId}, 'item:task-1', 'fixture-hash')`;
      yield* groups.addMember([owner], {
        chatId,
        principal: { _tag: "person", personId: priya.personId },
      });
      assert.deepStrictEqual(
        yield* sql`SELECT body FROM kin_messages WHERE chat_id = ${chatId}
          AND author_kind = 'system' ORDER BY seq`,
        lines.map((body) => ({ body })),
      );
      // The stopped run ending requeues nothing: no later turn answers the replied ask again.
      yield* queue.finish({ orgId, wakeupId: running.wakeupId, status: "failed" });
      const stateOf = (messageId: string) =>
        events.pipe(
          Effect.map((rows) =>
            rows.filter((row) => row.messageId === messageId).map((row) => row.state),
          ),
        );
      assert.deepStrictEqual(yield* stateOf(replied.messageId), ["done"]);
      if (other !== undefined) assert.deepStrictEqual(yield* stateOf(other.messageId), ["expired"]);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "someone removed from the company after the lead replied to them, while it still works, leaves that ask answered",
  () =>
    Effect.gen(function* () {
      const { sql, groups, queue, owner, orgId, tech, priya, say, events, wake } = yield* seed;
      const { chatId } = yield* groups.create([owner], {
        orgId,
        title: "Tidewater Freight",
        agentIds: [tech],
        personIds: [priya.personId],
      });
      const replied = yield* say(priya, chatId, "When can the Tidewater Freight pilot start?");
      const unanswered = yield* say(priya, chatId, "Can the pilot include dispatch?");
      const running = yield* wake(tech);
      yield* sql`UPDATE kin_events SET replied_at = 1
        WHERE wakeup_id = ${running.wakeupId}
          AND json_extract(json, '$.messageId') = ${replied.messageId}`;
      yield* sql`INSERT INTO kin_lead_tool_calls (org_id, wakeup_id, call_key, request_hash)
        VALUES (${orgId}, ${running.wakeupId}, 'item:task-1', 'fixture-hash')`;
      const { expired } = yield* sql.withTransaction(
        ChatSharing.onPersonRemoved({ orgId, personId: priya.personId }),
      );
      const [stopped] = yield* sql<{ aborted: number | null }>`SELECT aborted_at AS aborted
        FROM kin_wakeups WHERE wakeup_id = ${running.wakeupId}`;
      assert.isNotNull(stopped?.aborted ?? null);
      yield* queue.finish({ orgId, wakeupId: running.wakeupId, status: "failed" });
      const settled = yield* events;
      assert.deepStrictEqual(
        settled.filter((row) => row.messageId === replied.messageId).map((row) => row.state),
        ["done"],
      );
      assert.deepStrictEqual(
        settled.filter((row) => row.messageId === unanswered.messageId).map((row) => row.state),
        ["expired"],
      );
      assert.lengthOf(expired, 1);
      assert.deepStrictEqual(
        yield* sql`SELECT body FROM kin_messages WHERE chat_id = ${chatId}
          AND author_kind = 'system'`,
        [],
      );
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "someone removed and added back is a new join: the lead reads them nothing from before it",
  () =>
    Effect.gen(function* () {
      const { sql, groups, chats, queue, owner, orgId, tech, priya, sam, say, wake } = yield* seed;
      const { chatId } = yield* groups.create([owner], {
        orgId,
        title: "Launch",
        agentIds: [tech],
        personIds: [priya.personId, sam.personId],
      });
      yield* say(priya, chatId, "Invented-before-leaving");
      const { members } = yield* groups.members([owner], { chatId });
      const priyaMember = members.find((member) => member.displayName === "Priya")!.memberId;
      yield* groups.removeMember([owner], { chatId, memberId: priyaMember });
      yield* say(sam, chatId, "Invented-while-priya-was-out");
      yield* groups.addMember([owner], {
        chatId,
        principal: { _tag: "person", personId: priya.personId },
      });
      yield* say(priya, chatId, "Invented-priya-is-back");
      const turn = yield* wake(tech);
      yield* sql`UPDATE kin_wakeups SET audience = 'shared' WHERE wakeup_id = ${turn.wakeupId}`;
      assert.deepStrictEqual(
        (yield* chats.read(turn, { chatId, afterSeq: 0, limit: 100 })).map(
          (message) => message.body,
        ),
        [
          "A message sent just before someone joined went unanswered. Send it again.",
          "A message sent just before someone joined went unanswered. Send it again.",
          "Invented-priya-is-back",
        ],
      );
      yield* queue.finish({ orgId, wakeupId: turn.wakeupId, status: "completed" });
      // An owner-only turn's read is unchanged: in the owner's direct chat it reads from the start.
      const [direct] = yield* sql<{ chatId: KinChatId }>`SELECT owner_chat_id AS "chatId"
        FROM kin_leads WHERE agent_id = ${tech}`;
      yield* say(owner, direct!.chatId, "Invented-owner-note");
      const own = yield* wake(tech);
      yield* sql`UPDATE kin_wakeups SET audience = 'owner_only' WHERE wakeup_id = ${own.wakeupId}`;
      assert.deepStrictEqual(
        (yield* chats.read(own, { chatId: direct!.chatId, afterSeq: 0, limit: 100 })).map(
          (message) => message.body,
        ),
        ["Invented-owner-note"],
      );
    }).pipe(Effect.provide(layer)),
);

// Review of 422a82327b: a tool's result is a read too, so what came back from before a join leaked.
it.effect(
  "a shared turn gets nothing back from below the latest join: its card there, a reaction, a retried post",
  () =>
    Effect.gen(function* () {
      const { sql, groups, chats, owner, orgId, tech, priya, sam, say, wake } = yield* seed;
      const { chatId } = yield* groups.create([owner], {
        orgId,
        title: "Launch",
        agentIds: [tech],
        personIds: [priya.personId],
      });
      const said = yield* say(priya, chatId, "Invented-priya-before-sam");
      const card = yield* chats
        .createTaskCard({
          audience: "chat",
          orgId,
          chatId,
          authorAgentId: tech,
          threadId: ThreadId.make("task-before-sam"),
          title: "Invented work",
          model: "invented-model",
        })
        .pipe(
          Effect.provide(
            Layer.mock(OrchestratorV2)({
              getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
            }),
          ),
        );
      // Server-held fields the card picked up before Sam joined, and a reply the lead posted then.
      yield* sql`UPDATE kin_widgets SET state_json = json_set(state_json,
          '$.lastError', 'Invented-pre-join-error',
          '$.pullRequests', json('[{"url":"https://example.com/pr/1","number":1,"state":"open"}]'))
        WHERE widget_id = ${card.widgetId}`;
      yield* sql`INSERT INTO kin_messages (message_id, org_id, chat_id, seq, author_kind,
          author_agent_id, author_owner_person_id, author_thread_id, author_member_id, author_role,
          kind, body, intent, mentions_json, status, client_message_id, created_at)
        SELECT 'reply-before-sam', org_id, chat_id, seq + 1, author_kind, author_agent_id,
          author_owner_person_id, author_thread_id, author_member_id, author_role, 'text',
          'Invented-pre-join-reply', 'answer', '[]', 'posted', 'send:reply-key', created_at
        FROM kin_messages WHERE message_id = ${card.messageId}`;
      yield* sql`UPDATE kin_chats SET last_seq = (SELECT MAX(seq) FROM kin_messages
        WHERE chat_id = ${chatId}) WHERE chat_id = ${chatId}`;
      yield* groups.addMember([owner], {
        chatId,
        principal: { _tag: "person", personId: sam.personId },
      });
      yield* say(sam, chatId, "Invented-sam-hello");
      const turn = yield* wake(tech);
      yield* sql`UPDATE kin_wakeups SET audience = 'shared' WHERE wakeup_id = ${turn.wakeupId}`;
      const [stored] = yield* sql<{ revision: number; state: string }>`SELECT revision,
        state_json AS state FROM kin_widgets WHERE widget_id = ${card.widgetId}`;
      for (const closed of [undefined, true])
        assert.strictEqual(
          yield* reason(
            chats.upsertWidget(turn, {
              chatId,
              widgetId: card.widgetId,
              revision: stored!.revision,
              type: "task",
              state: card.state,
              ...(closed === undefined ? {} : { closed }),
            }),
          ),
          "not_found",
        );
      assert.strictEqual(
        yield* reason(
          chats.react(turn, { chatId, messageId: said.messageId, emoji: "👍", on: true }),
        ),
        "not_found",
      );
      assert.strictEqual(
        yield* reason(
          chats.send(turn, {
            chatId,
            body: "Invented-pre-join-reply",
            mentions: [],
            clientMessageId: "reply-key",
            intent: "answer",
          }),
        ),
        "not_found",
      );
      // Review of 17822434f4: nor can it tell a message from before the join from a missing one.
      for (const replyTo of [said.messageId, KinMessageId.make("invented-missing")])
        assert.strictEqual(
          yield* reason(
            chats.send(turn, {
              chatId,
              body: "Invented-reply",
              mentions: [],
              clientMessageId: `reply-${replyTo}`,
              intent: "answer",
              replyTo,
            }),
          ),
          "not_found",
        );
      const [after] = yield* sql<{ revision: number; state: string }>`SELECT revision,
        state_json AS state FROM kin_widgets WHERE widget_id = ${card.widgetId}`;
      assert.deepStrictEqual(after, stored);
      // Its card from after the join it still updates.
      const fresh = yield* chats
        .createTaskCard({
          audience: "chat",
          orgId,
          chatId,
          authorAgentId: tech,
          threadId: ThreadId.make("task-after-sam"),
          title: "Invented later work",
          model: "invented-model",
        })
        .pipe(
          Effect.provide(
            Layer.mock(OrchestratorV2)({
              getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
            }),
          ),
        );
      const updated = yield* chats.upsertWidget(turn, {
        chatId,
        widgetId: fresh.widgetId,
        revision: fresh.revision,
        type: "task",
        state: { ...(fresh.state as object), title: "Invented later work, renamed" },
      });
      assert.strictEqual(updated.revision, fresh.revision + 1);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "the company chat holds everyone on the team and the owner's agents, takes joiners, and turns off keeping its history",
  () =>
    Effect.gen(function* () {
      const { sql, groups, owner, orgId, tech, growth, priya, sam, say } = yield* seed;
      const onTeam = (personId: string) =>
        sql`INSERT INTO kin_session_bindings (session_id, org_id, person_id, bound_at)
          VALUES (${`session-${personId}`}, ${orgId}, ${personId}, 0)`;
      yield* onTeam(priya.personId);
      const names = (chatId: KinChatId) =>
        groups
          .members([owner], { chatId })
          .pipe(
            Effect.map((view) =>
              view.members
                .filter((member) => member.leftAt === null)
                .map((member) => member.displayName),
            ),
          );
      assert.strictEqual(
        yield* reason(groups.setCompany([priya], { orgId, leadAgentId: tech })),
        "not_allowed",
      );
      const on = (yield* groups.setCompany([owner], { orgId, leadAgentId: growth })).chat!;
      assert.include(on, { title: "Company chat", teamId: "company", leadAgentId: growth });
      assert.sameMembers(yield* names(on.chatId), ["Owner", "Tech lead", "Growth lead", "Priya"]);
      // Sam joins the team later and is in it from then on.
      yield* onTeam(sam.personId);
      yield* groups.joinCompany(orgId, sam.personId);
      assert.include(yield* names(on.chatId), "Sam");
      yield* say(sam, on.chatId, "Hello all");
      // Off: nobody answers there, the people stay and read what was said.
      const off = (yield* groups.setCompany([owner], { orgId, leadAgentId: null })).chat!;
      assert.include(off, { chatId: on.chatId, teamId: "company:off", leadAgentId: null });
      assert.sameMembers(yield* names(on.chatId), ["Owner", "Priya", "Sam"]);
      yield* groups.joinCompany(orgId, KinPersonId.make("nobody"));
      // On again: the same chat, its agents back, another answering.
      const again = (yield* groups.setCompany([owner], { orgId, leadAgentId: tech })).chat!;
      assert.include(again, { chatId: on.chatId, teamId: "company", leadAgentId: tech });
      assert.sameMembers(yield* names(on.chatId), [
        "Owner",
        "Tech lead",
        "Growth lead",
        "Priya",
        "Sam",
      ]);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "a chat's hand-offs show while queued or running, linked for those in the other chat",
  () =>
    Effect.gen(function* () {
      const { groups, sql, owner, orgId, tech, growth, priya, sam, say } = yield* seed;
      const { chatId } = yield* groups.create([owner], {
        orgId,
        title: "Launch",
        agentIds: [tech, growth],
        personIds: [priya.personId],
      });
      assert.deepStrictEqual(yield* groups.working([priya], { chatId }), { handoffs: [] });
      const asked = yield* say(priya, chatId, "Please   chase the Ambermill invoice\nby Friday");
      const [growthChat] = yield* sql<{ chatId: string }>`SELECT owner_chat_id AS "chatId"
      FROM kin_leads WHERE agent_id = ${growth}`;
      yield* sql`INSERT INTO kin_handoffs (org_id, message_id, from_agent_id, to_agent_id, event_id,
        created_at, to_chat_id, wants_answer)
      VALUES (${orgId}, ${asked.messageId}, ${tech}, ${growth}, 'handoff-test', 1000,
        ${growthChat!.chatId}, 0)`;
      yield* sql`INSERT INTO kin_events (event_id, org_id, agent_id, tag, priority, json, received_at,
        queued_at, state)
      VALUES ('handoff-test', ${orgId}, ${growth}, 'chat.message', 'P0', '{}', 1000, 2000, 'queued')`;
      assert.deepStrictEqual((yield* groups.working([owner], { chatId })).handoffs, [
        {
          agentId: growth,
          chatId: KinChatId.make(growthChat!.chatId),
          wakeupId: null,
          state: "queued",
          asked: "Please chase the Ambermill invoice by Friday",
          since: "1970-01-01T00:00:02.000Z",
        },
      ]);
      // Priya isn't in the owner's chat with Growth lead: she sees the work, not the way in.
      assert.strictEqual((yield* groups.working([priya], { chatId })).handoffs[0]?.chatId, null);
      assert.strictEqual(yield* reason(groups.working([sam], { chatId })), "not_found");
      // Growth lead's own chat doesn't list the hand-off it is working on.
      assert.deepStrictEqual(
        yield* groups.working([owner], { chatId: KinChatId.make(growthChat!.chatId) }),
        { handoffs: [] },
      );
      yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, model, started_at, status,
        event_ids)
      VALUES ('wakeup-growth', ${orgId}, ${growth}, 'test', 3000, 'running', '["handoff-test"]')`;
      yield* sql`UPDATE kin_events SET state = 'claimed', wakeup_id = 'wakeup-growth'
      WHERE event_id = 'handoff-test'`;
      assert.deepStrictEqual(
        (yield* groups.working([owner], { chatId })).handoffs.map((handoff) => [
          handoff.state,
          handoff.wakeupId,
          handoff.since,
        ]),
        [["running", "wakeup-growth", "1970-01-01T00:00:03.000Z"]],
      );
      yield* sql`UPDATE kin_wakeups SET status = 'completed', ended_at = 4000
      WHERE wakeup_id = 'wakeup-growth'`;
      yield* sql`UPDATE kin_events SET state = 'done' WHERE event_id = 'handoff-test'`;
      assert.deepStrictEqual(yield* groups.working([owner], { chatId }), { handoffs: [] });
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "a join re-anchors a room's own reminder and routine as bare standing facts, once per join",
  () =>
    Effect.gen(function* () {
      const { groups, chats, repo, owner, orgId, tech, priya, sam, sql } = yield* seed;
      const { chatId } = yield* groups.create([owner], {
        orgId,
        title: "Plans",
        agentIds: [tech],
        personIds: [priya.personId],
      });
      const askedBy = { personId: priya.personId, name: "Priya" };
      const card = Effect.fn("test.card")(function* (
        widgetId: string,
        type: string,
        state: Record<string, unknown>,
      ) {
        const message = yield* repo.insertMessage({
          orgId,
          chatId,
          audience: "chat",
          messageId: KinMessageId.make(widgetId),
          author: { _tag: "system" },
          kind: "system",
          body: "Invented: the words Priya used, for the room as it was",
          intent: null,
          mentions: [],
          replyTo: null,
          widgetId: null,
          floorRunId: null,
          status: "posted",
          sentBy: null,
          clientMessageId: null,
          createdAt: at,
          editedAt: null,
        });
        yield* repo.insertWidget({
          orgId,
          chatId,
          messageId: message.messageId,
          widgetId: KinWidgetId.make(widgetId),
          widgetClass: "native",
          type,
          state: { ...state, askedBy },
          source: null,
          feed: null,
          awaiting: [],
          pinnedAt: null,
          closedAt: null,
          updatedAt: at,
          audience: "chat",
        });
      });
      yield* card("set-room", "deferral", {
        itemId: "def-room",
        title: "Invented: chase the bank about the overdraft",
        dueAt: "1970-01-03T10:00:00.000Z",
        onDue: "remind",
        text: "Set for Saturday.",
      });
      yield* card("routine-room", "scheduled_task", {
        itemId: "sch-room",
        title: "Invented: post the client's margin",
        every: { at: "09:00", days: [1] },
        timeZone: "UTC",
        status: "active",
        nextRunAt: null,
        lastRun: { at, status: "posted", note: "Invented: margin is 41%" },
      });
      yield* card("fired-room", "reminder", {
        itemId: "def-old",
        title: "Invented: what was due",
        dueAt: at,
        status: "due",
      });
      for (const reader of [owner, priya]) {
        const page = yield* chats.history([reader], { chatId, beforeSeq: 100, limit: 50 });
        assert.deepInclude(page.widgets.find((widget) => widget.widgetId === "set-room")?.state, {
          askedBy,
        });
      }
      const join = (personId: KinPersonId) =>
        groups.addMember([owner], { chatId, principal: { _tag: "person", personId } });
      const anchored = sql<{
        widgetId: string;
        body: string;
        state: string;
        closed: string | null;
      }>`
        SELECT w.widget_id AS "widgetId", m.body, w.state_json AS state, w.closed_at AS closed
        FROM kin_widgets w JOIN kin_messages m ON m.org_id = w.org_id AND m.message_id = w.message_id
        WHERE w.org_id = ${orgId} AND w.chat_id = ${chatId} ORDER BY w.widget_id`;
      yield* join(sam.personId);
      const first = yield* anchored;
      const byId = (rows: typeof first, id: string) => rows.find((row) => row.widgetId === id)!;
      // Standing facts only: who asked and when; no words, title or earlier result.
      assert.strictEqual(byId(first, "set-room").body, "A reminder Priya asked for is set.");
      assert.strictEqual(byId(first, "routine-room").body, "A routine Priya set runs here.");
      for (const id of ["set-room", "routine-room"])
        assert.notInclude(byId(first, id).body + byId(first, id).state, "Invented:");
      assert.isNull(JSON.parse(byId(first, "routine-room").state).lastRun);
      assert.isNotNull(byId(first, "fired-room").closed);
      // A second join re-anchors them again, on fresh lines.
      yield* repo.insertPerson({
        orgId,
        personId: KinPersonId.make("ines"),
        handle: KinPersonId.make("ines"),
        displayName: KinPersonId.make("Ines"),
        githubLogin: null,
        createdAt: at,
      });
      yield* join(KinPersonId.make("ines"));
      const lines = yield* sql<{ messageId: string }>`SELECT message_id AS "messageId"
        FROM kin_messages WHERE org_id = ${orgId} AND chat_id = ${chatId}
          AND message_id LIKE 'set-room:moved:%' ORDER BY seq`;
      assert.lengthOf(lines, 2);
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["done", "undone"] as const)(
  "a join keeps Rhea's original reminder and gives Zoya a bare line that follows it (%s)",
  (closed) =>
    Effect.gen(function* () {
      const { groups, chats, owner, orgId, tech, sql, repo } = yield* seed;
      yield* sql`UPDATE kin_people SET display_name = 'Rhea Kapoor'
        WHERE org_id = ${orgId} AND person_id = ${owner.personId}`;
      const zoya = { _tag: "person" as const, orgId, personId: KinPersonId.make("zoya") };
      yield* sql`INSERT INTO kin_people (org_id, person_id, handle, display_name, created_at)
        VALUES (${orgId}, ${zoya.personId}, 'zoya', 'Zoya Sheikh', ${at})`;
      const { chatId } = yield* groups.create([owner], {
        orgId,
        title: "Dock planning",
        agentIds: [tech],
        personIds: [],
      });
      const cards = yield* makeDeferralCards;
      const itemId = KinMemoryItemId.make("def-dock");
      const title = "Confirm the Tidewater Freight dock crane booking";
      const dueAt = "1970-01-03T10:00:00.000Z";
      const widgetId = KinWidgetId.make(deferralWidgetId(orgId, itemId));
      yield* cards.write({
        orgId,
        itemId,
        chatId,
        now: 0,
        saidBy: owner.personId,
        sharedReminder: true,
        state: {
          itemId,
          title,
          dueAt,
          onDue: "remind",
          text: "Set for Saturday.",
          actions: ["undo"],
          askedBy: { personId: owner.personId, name: "Rhea Kapoor" },
        },
      });
      const forViewer = (viewer: typeof owner) =>
        chats.history([viewer], { chatId, beforeSeq: 100, limit: 50 });
      const ownBefore = yield* forViewer(owner);
      assert.deepInclude(ownBefore.widgets[0]?.state, {
        title,
        askedBy: { personId: owner.personId, name: "Rhea Kapoor" },
      });
      yield* groups.addMember([owner], { chatId, principal: zoya });
      const own = yield* forViewer(owner);
      const mate = yield* forViewer(zoya);
      {
        assert.lengthOf(
          own.messages.filter((line) => line.widgetId === widgetId),
          1,
        );
        assert.deepInclude(own.widgets.find((widget) => widget.widgetId === widgetId)?.state, {
          title,
        });
      }
      assert.deepStrictEqual(
        mate.messages.map((line) => [line.body, line.widgetId]),
        [["A reminder Rhea Kapoor asked for is set.", null]],
      );
      assert.deepStrictEqual(mate.widgets, []);
      yield* sql`INSERT INTO kin_deferral_runs (org_id, item_id, state, due_at, on_due,
        snapshot_json, updated_at)
        VALUES (${orgId}, ${itemId}, ${closed === "done" ? "reminded" : "armed"},
          ${Date.parse(dueAt)}, 'remind', '{}', 0)`;
      if (closed === "undone") {
        yield* sql`INSERT INTO kin_triggers (trigger_id, org_id, subject_json, schedule_json,
          time_zone, enabled, next_run_at, created_at, updated_at)
          VALUES ('deferral:def-dock:due', ${orgId}, '{}', '{}', 'UTC', 1, ${Date.parse(dueAt)}, 0, 0)`;
        const listed = yield* setInChat(orgId, chatId);
        assert.deepInclude(listed[0], { itemId, title: "" });
        yield* chats.act(owner, {
          widgetId,
          revision: own.widgets[0]!.revision,
          actionId: "undo",
          value: itemId,
          clientActionId: "undo-dock",
        });
      } else {
        const reminderId = KinWidgetId.make(kinReminderWidgetId(orgId, itemId, Date.parse(dueAt)));
        const privateChat = yield* chats.createDirect(owner, { orgId, agentId: tech });
        const posted = yield* chats.notice({
          orgId,
          chatId: privateChat.chatId,
          audience: "owner",
          messageId: KinMessageId.make(reminderId),
          body: `Reminder: ${title}.`,
        });
        yield* repo.insertWidget({
          orgId,
          chatId: privateChat.chatId,
          messageId: posted.message.messageId,
          widgetId: reminderId,
          widgetClass: "native",
          type: "reminder",
          state: { itemId, title, dueAt, status: "due" },
          source: null,
          feed: null,
          awaiting: [],
          pinnedAt: null,
          closedAt: null,
          updatedAt: at,
          audience: "owner",
        });
        yield* chats.act(owner, {
          widgetId: reminderId,
          revision: 1,
          actionId: "done",
          value: itemId,
          clientActionId: "done-dock",
        });
        const fired = Option.getOrThrow(yield* repo.getWidget({ orgId, widgetId: reminderId }));
        assert.deepInclude(fired.state, { title, status: "done" });
      }
      const finalMate = yield* forViewer(zoya);
      const finalOwner = yield* forViewer(owner);
      const line =
        closed === "done"
          ? "A reminder Rhea Kapoor asked for is done."
          : "A reminder Rhea Kapoor asked for was undone.";
      assert.deepStrictEqual(
        finalMate.messages.map((message) => message.body),
        [line],
      );
      assert.notInclude(JSON.stringify(finalMate), title);
      assert.deepInclude(finalOwner.widgets.find((widget) => widget.widgetId === widgetId)?.state, {
        title,
        ...(closed === "undone" ? { closed } : {}),
      });
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "a join moves the owner's own start-it-later card out of a group it was never shared in",
  () =>
    Effect.gen(function* () {
      const { groups, owner, orgId, tech, sam, sql } = yield* seed;
      const { chatId } = yield* groups.create([owner], {
        orgId,
        title: "Ops",
        agentIds: [tech],
        personIds: [],
      });
      const cards = yield* makeDeferralCards;
      const itemId = KinMemoryItemId.make("def-ops");
      yield* cards.write({
        orgId,
        itemId,
        chatId,
        now: 0,
        saidBy: "owner",
        state: {
          itemId,
          title: "Invented: start the Tidewater Freight invoice run",
          dueAt: "1970-01-03T10:00:00.000Z",
          onDue: "start",
          text: "Set for Saturday.",
          actions: ["undo"],
        },
      });
      const widgetId = KinWidgetId.make(deferralWidgetId(orgId, itemId));
      const cardRow = sql<{ chatId: string; state: string }>`SELECT chat_id AS "chatId",
          state_json AS state FROM kin_widgets WHERE org_id = ${orgId} AND widget_id = ${widgetId}`;
      // Only the owner reads this group yet: the card is the owner's own, so it names no asker.
      assert.notProperty(JSON.parse((yield* cardRow)[0]!.state), "askedBy");
      yield* groups.addMember([owner], {
        chatId,
        principal: { _tag: "person", personId: sam.personId },
      });
      const [lead] = yield* sql<{ ownerChatId: string }>`SELECT owner_chat_id AS "ownerChatId"
        FROM kin_leads WHERE org_id = ${orgId} AND agent_id = ${tech}`;
      // The join moves it to the owner's chat with the lead, as before; it never stays for Sam.
      assert.strictEqual((yield* cardRow)[0]!.chatId, lead!.ownerChatId);
    }).pipe(Effect.provide(layer)),
);
