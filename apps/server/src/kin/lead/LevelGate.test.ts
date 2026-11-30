import { assert, it } from "@effect/vitest";
import {
  KinAgentId,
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
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../../persistence/Sqlite.ts";
import * as Chat from "../chat/layer.ts";
import { KinChatRepository } from "../chat/KinChatRepository.ts";
import { KinChatService } from "../chat/KinChatService.ts";
import { environment } from "../chat/TaskCard.testkit.ts";
import * as KinPersistence from "../persistence/KinPersistence.ts";
import { KinLevelGate } from "./LevelGate.ts";
import { markOutside } from "./OutsideContent.ts";

const layer = Chat.layerWithWork.pipe(
  Layer.provideMerge(KinPersistence.layer.pipe(Layer.provideMerge(Sqlite.layerMemory))),
  Layer.provideMerge(environment),
);
const orgId = KinOrgId.make("tidewater");
const agentId = KinAgentId.make("finance");
const threadId = ThreadId.make("finance-thread");
const wakeupId = KinWakeupId.make("asking-turn");
const started = Date.parse("2026-11-27T12:00:00.000Z");
const at = DateTime.formatIso(DateTime.makeUnsafe(started));
const person = (name: string) =>
  ({ _tag: "person", orgId, personId: KinPersonId.make(name.toLowerCase()) }) as const;
const rhea = person("Rhea");
const zoya = person("Zoya");

/** Rhea owns Finance; its turn runs for her in her own chat, and Zoya has hers with it. */
const team = Effect.gen(function* () {
  yield* TestClock.setTime(started);
  const sql = yield* SqlClient.SqlClient;
  const repo = yield* KinChatRepository;
  const chat = yield* KinChatService;
  const gate = yield* KinLevelGate;
  yield* repo.insertOrg({ orgId, name: "Tidewater Freight", createdAt: at });
  for (const [name, access] of [
    ["Rhea", "owner"],
    ["Zoya", "member"],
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
  yield* repo.registerAgentThread({ orgId, agentId, threadId, startedAt: at, endedAt: null });
  const owner = yield* chat.createDirect(rhea, { orgId, agentId });
  yield* sql`INSERT INTO kin_leads (org_id, agent_id, name, level, level_since, thread_id,
        models_json, worker_projects_json, owner_chat_id)
      VALUES (${orgId}, ${agentId}, 'Finance', 'L3', 0, ${threadId}, '{}', '[]', ${owner.chatId})`;
  yield* sql`INSERT INTO kin_wakeups (org_id, agent_id, wakeup_id, model, started_at, status,
        event_ids, audience)
      VALUES (${orgId}, ${agentId}, ${wakeupId}, 'test', ${started}, 'running', '[]', 'owner_only')`;
  const theirs = yield* chat.createDirect(zoya, { orgId, agentId });
  return { sql, gate, theirs };
});

it.effect("a held ask to Zoya while she's away still posts its card; nothing reports waiting", () =>
  Effect.gen(function* () {
    const { sql, gate, theirs } = yield* team;
    // Zoya is away this week: back on Thursday 3 December, on her own clock.
    yield* sql`UPDATE kin_people SET away_until = '2026-12-03'
      WHERE org_id = ${orgId} AND person_id = ${zoya.personId}`;
    const bound: Array<KinWidget | null> = [];
    const posted = yield* gate.askTo(
      { _tag: "agent", orgId, agentId, threadId, ownerPersonId: rhea.personId, wakeupId },
      zoya.personId,
      {
        chatId: theirs.chatId,
        clientMessageId: "ask-zoya-away",
        question: "Is the Juniper shipment still on for Monday?",
        options: [{ label: "Yes" }, { label: "No" }],
        untilAnswered: true,
      },
      (widget) => Effect.sync(() => bound.push(widget)),
    );
    // Posted, not held: the card is in her chat now, and the caller binds it.
    assert.notProperty(posted, "_tag");
    const widget = posted as KinWidget;
    assert.strictEqual(widget.chatId, theirs.chatId);
    assert.isNull(widget.closedAt);
    assert.deepStrictEqual(bound, [widget]);
    // Posted, it is enrolled in her chat's held banner at once: the morning she is back.
    assert.deepStrictEqual(
      yield* sql`SELECT person_id AS "personId", chat_id AS "chatId", kind,
          deliver_at AS "deliverAt" FROM kin_held_posts WHERE org_id = ${orgId}`,
      [
        {
          personId: zoya.personId,
          chatId: theirs.chatId,
          kind: `kin-dm-news:${widget.messageId}`,
          deliverAt: Date.parse("2026-12-03T07:00:00.000Z"),
        },
      ],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("after reading outside text, a turn asks nobody in another chat; nothing is posted", () =>
  Effect.gen(function* () {
    const { sql, gate, theirs } = yield* team;
    yield* markOutside({ orgId, wakeupId }, "web:example.org");
    const bound: Array<KinWidget | null> = [];
    const refused = yield* Effect.flip(
      gate.askTo(
        { _tag: "agent", orgId, agentId, threadId, ownerPersonId: rhea.personId, wakeupId },
        zoya.personId,
        {
          chatId: theirs.chatId,
          clientMessageId: "ask-zoya-after-reading",
          question: "Is the Juniper shipment still on for Monday?",
          options: [{ label: "Yes" }, { label: "No" }],
          untilAnswered: true,
        },
        (widget) => Effect.sync(() => bound.push(widget)),
      ),
    );
    assert.deepInclude(refused, {
      reason: "invalid_state",
      message: "An ask can't carry information from outside the company.",
    });
    assert.deepStrictEqual(bound, []);
    assert.lengthOf(yield* sql`SELECT 1 FROM kin_widgets WHERE chat_id = ${theirs.chatId}`, 0);
    assert.lengthOf(yield* sql`SELECT 1 FROM kin_held_posts`, 0);
  }).pipe(Effect.provide(layer)),
);
