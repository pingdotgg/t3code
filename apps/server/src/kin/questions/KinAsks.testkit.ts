import * as Clock from "effect/Clock";
import { recordAudience, turnAudience } from "../lead/Audience.ts";
import { wakeEvent } from "../lead/ChatWake.ts";
import {
  KinAgentId,
  KinEventId,
  KinWakeupId,
  KinChatId,
  KinMemberId,
  KinOrgId,
  KinPersonId,
  ThreadId,
  type KinPersonAccess,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as Chat from "../chat/layer.ts";
import { KinChatRepository } from "../chat/KinChatRepository.ts";
import { KinChatService } from "../chat/KinChatService.ts";
import { KinBudget } from "../lead/KinBudget.ts";
import { KinConnections } from "../connections/ConnectionsService.ts";
import { KinIdentity } from "../chat/KinIdentity.ts";
import { environment } from "../chat/TaskCard.testkit.ts";
import { withFixtureClock } from "../fixtureClock.testkit.ts";
import { KinEventQueue } from "../lead/KinEventQueue.ts";
import * as KinPersistence from "../persistence/KinPersistence.ts";
import { run } from "../widgets/cardActions.ts";
import { KinRecords } from "../work/KinRecords.ts";
import { KinAsks } from "./KinAsks.ts";

export const started = Date.parse("2026-11-27T12:00:00.000Z");
export const layer = Chat.layerWithWork.pipe(
  Layer.provideMerge(KinPersistence.layer.pipe(Layer.provideMerge(Sqlite.layerMemory))),
  Layer.provideMerge(environment),
  withFixtureClock(started),
);
export const orgId = KinOrgId.make("tidewater");
export const agentId = KinAgentId.make("finance");
export const threadId = ThreadId.make("finance-thread");
export const groupId = KinChatId.make("team-chat");
export const wakeupId = KinWakeupId.make("open-turn");
export const at = DateTime.formatIso(DateTime.makeUnsafe(started));
const person = (name: string) =>
  ({ _tag: "person", orgId, personId: KinPersonId.make(name.toLowerCase()) }) as const;
export const rhea = person("Rhea");
export const meera = person("Meera");
export const zoya = person("Zoya");
export const arjun = person("Arjun");

export const seed = Effect.fn("test.seedAsks")(function* () {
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
  const open = Effect.fn("test.openAsk")(function* (
    opts: Partial<Extract<Parameters<typeof asks.open>[0], { source: "agent" }>> = {},
  ) {
    yield* sql`INSERT INTO kin_wakeups (org_id, agent_id, wakeup_id, model, started_at, status, event_ids)
      VALUES (${orgId}, ${agentId}, ${wakeupId}, 'test', ${started}, 'running', '[]')
      ON CONFLICT (org_id, wakeup_id) DO NOTHING`;
    return yield* asks.open({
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
  });
  const events = sql<{ key: string; agent: string }>`SELECT dedupe_key AS key, agent_id AS agent
    FROM kin_events WHERE org_id = ${orgId} AND dedupe_key LIKE 'ask:%'
      AND dedupe_key NOT LIKE '%:receipt' ORDER BY rowid`;
  return { sql, repo, chat, asks, open, events, queue, direct, records };
});

export const askTurn = Effect.fn("test.askTurn")(function* (
  id: string,
  chatId: KinChatId,
  who?: typeof rhea,
) {
  const chat = yield* KinChatService;
  const queue = yield* KinEventQueue;
  const now = yield* Clock.currentTimeMillis;
  const wakeupId = KinWakeupId.make(id);
  if (who === undefined) {
    yield* queue.enqueue({
      _tag: "routine",
      routine: "morning_brief",
      orgId,
      agentId,
      dedupeKey: null,
      eventId: KinEventId.make(id),
      receivedAt: DateTime.makeUnsafe(now),
      provenance: { _tag: "system" },
    });
  } else {
    const message = yield* chat.send(who, { chatId, body: id, clientMessageId: id });
    yield* queue.enqueue(wakeEvent(message, agentId, undefined));
  }
  const [ready] = yield* queue.readyLeads(orgId);
  yield* TestClock.setTime(ready!.readyAt);
  const claimed = yield* Effect.scoped(queue.claim({ orgId, agentId, wakeupId, model: "test" }));
  if (claimed.length === 0) return yield* Effect.die("No test turn");
  const lead = {
    _tag: "agent" as const,
    orgId,
    agentId,
    threadId,
    ownerPersonId: rhea.personId,
    wakeupId,
    startedAt: now,
  };
  yield* recordAudience(lead, yield* turnAudience(lead));
  return lead;
});
