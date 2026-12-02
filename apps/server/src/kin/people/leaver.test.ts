import { pairSession } from "../auth/ProofKeySessions.testkit.ts";
import { kinSecretsTest } from "../lead/layer.testkit.ts";
import { assert, it } from "@effect/vitest";
import {
  AuthSessionId,
  AuthStandardClientScopes,
  KinAgentId,
  KinChatError,
  KinChatId,
  KinEventId,
  KinMessageId,
  KinMemberId,
  KIN_TEAM_ROOM_TEAM_ID,
  KinPersonId,
  KinWidgetId,
  KIN_LEFT_FIELD,
  ProviderInstanceId,
  ThreadId,
  type KinWorkPrincipal,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as Clock from "effect/Clock";
import * as TestClock from "effect/testing/TestClock";

import { SessionStore } from "../../auth/SessionStore.ts";
import { KinChatRepository } from "../chat/KinChatRepository.ts";
import { KinChatService } from "../chat/KinChatService.ts";
import { KinGroups } from "../chat/KinGroups.ts";
import { ownerSessionAudience } from "../lead/sessionAudience.ts";
import { KinEventQueue } from "../lead/KinEventQueue.ts";
import { KinWakeupId } from "@t3tools/contracts";
import { KinIdentity, type PersonIdentity } from "../chat/KinIdentity.ts";
import { KinRefreshHub } from "../chat/KinRefreshHub.ts";
import { KinHostCare } from "../host/KinHostCare.ts";
import { environment } from "../chat/TaskCard.testkit.ts";
import { authorityLayer } from "../chat/WakeupAuthority.testkit.ts";
import * as Kin from "../layer.ts";
import * as KinPulse from "../pulse/KinPulse.ts";
import * as Retirement from "../lead/Retirement.ts";
import * as KinPersistence from "../persistence/KinPersistence.ts";
import type { Services } from "../KinServer.ts";
import * as Shell from "../shell/KinShell.ts";
import * as Watches from "../watches/readRpcs.ts";
import * as Deals from "../work/deals.ts";
import { KinRecords } from "../work/KinRecords.ts";
import * as Clients from "../work/ownerClients.ts";
import { partnersOwed } from "../work/partnersOwed.ts";
import { presetList } from "../work/registers.ts";
import * as BankSenders from "../work/statements/bankSenders.ts";
import { viewerOfPeople } from "../work/teamView.ts";
import { KinAsks } from "../questions/KinAsks.ts";
import * as People from "./KinPeople.ts";

// Invented: Rhea's Ambermill. Zoya sells and leaves; Arjun sells too; Meera is a co-owner; Dev
// delivers with Clients off and holds no client.
const at = "1970-01-01T00:00:00.000Z";
const chief = KinAgentId.make("chief");
const models = JSON.stringify({
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
});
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
const devId = KinPersonId.make("dev");
const HELD = "1 open deal, 1 prospect, 1 client, 1 follow-up, 1 promise and 1 watch";

const seed = Effect.fn("LeaverTest.seed")(function* (services: Context.Context<Services>) {
  const identity = Context.get(services, KinIdentity);
  const chats = Context.get(services, KinChatService);
  const records = Context.get(services, KinRecords);
  const sql = yield* SqlClient.SqlClient;
  yield* pairSession(ownerSession.sessionId);
  const owner = (yield* identity.resolve(ownerSession))[0]!;
  const { orgId } = owner;
  yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at)
    VALUES (${chief}, ${orgId}, 'Chief of staff', 'lead', ${owner.personId}, ${at})`;
  const ownerChat = yield* chats.createDirect(owner, { orgId, agentId: chief });
  const threadId = ThreadId.make("chief-thread");
  yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level, level_since, thread_id, models_json, worker_projects_json, owner_chat_id, domain, charter)
    VALUES (${chief}, ${orgId}, 'Chief of staff', 'L0', 0, ${threadId}, ${models}, '[]',
      ${ownerChat.chatId}, 'chief-of-staff', 'Runs the company.')`;
  yield* identity.registerAgentThread({ orgId, agentId: chief, threadId });
  yield* sql`UPDATE kin_people SET display_name = 'Rhea' WHERE person_id = ${owner.personId}`;
  yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at, access,
      sees_clients) VALUES (${zoyaId}, ${orgId}, 'zoya', 'Zoya', ${at}, 'member', 1),
      (${arjunId}, ${orgId}, 'arjun', 'Arjun', ${at}, 'member', 1),
      (${meeraId}, ${orgId}, 'meera', 'Meera', ${at}, 'co_owner', 1),
      (${devId}, ${orgId}, 'dev', 'Dev', ${at}, 'member', 0)`;
  yield* sql`INSERT INTO kin_lead_access (org_id, agent_id, person_id, granted_by, granted_at, revoked_at)
    VALUES (${orgId}, ${chief}, ${arjunId}, ${owner.personId}, 0, NULL)`;
  // Kin's own sessions only: a link accepted signs a phone in, a removal signs it out.
  let issued = 0;
  const sessions = {
    issue: () =>
      Effect.sync(() => {
        issued += 1;
        return {
          sessionId: AuthSessionId.make(`phone-${issued}`),
          token: `token-${issued}`,
          expiresAt: DateTime.makeUnsafe(Date.UTC(2027, 0, 1)),
        };
      }),
    revoke: () => Effect.succeed(true),
  } as never;
  const people = yield* People.make.pipe(
    Effect.provideContext(services),
    Effect.provideService(SessionStore, sessions),
  );
  const person = (personId: KinPersonId): PersonIdentity => ({ _tag: "person", orgId, personId });
  const zoya: KinWorkPrincipal = { _tag: "person", personId: zoyaId };
  const byOwner = {
    actor: { _tag: "person" as const, personId: owner.personId },
    via: "owner" as const,
  };
  // Zoya looks after a prospect, a client and a deal, a follow-up and a promise; Dev a plain task.
  const party = (name: string, prospect: boolean) =>
    Clients.createParty([owner], {
      orgId,
      name,
      clientRequestId: name,
      ...(prospect ? { prospect: true } : {}),
    }).pipe(Effect.map((made) => made.key));
  const tallmoor = yield* party("Invented Tallmoor Logistics", true);
  const brightwater = yield* party("Invented Brightwater", false);
  for (const key of [tallmoor, brightwater])
    yield* records.update(orgId, byOwner, key, { owner: zoya });
  const deal = (yield* Deals.create([owner], {
    orgId,
    party: brightwater,
    title: "Invented stock system",
    clientRequestId: "deal",
    owner: zoya,
  })).deal.key;
  const partyId = (yield* records.get(orgId, brightwater))!.recordId;
  const task = (title: string, owner: KinWorkPrincipal, extra: object) =>
    records
      .create(orgId, byOwner, { title, owner, originKey: title, ...extra })
      .pipe(Effect.map((made) => made.row.key));
  const followUp = yield* task("Invented: call Brightwater back", zoya, { partyId });
  const promise = yield* task("Invented: send the revised quote", zoya, { category: "obligation" });
  yield* task("Invented: fix the booking page", { _tag: "person", personId: devId }, {});
  // 10:00 on everyone's own clock, whatever zone the tests run in: a notice is posted, not held.
  yield* sql`UPDATE kin_people SET time_zone = 'UTC' WHERE org_id = ${orgId}`;
  yield* TestClock.setTime(10 * 60 * 60 * 1000);
  return {
    services,
    sql,
    orgId,
    owner,
    chats,
    records,
    people,
    person,
    ownerChat: ownerChat.chatId,
    keys: [tallmoor, brightwater, deal, followUp, promise],
    deal,
  };
});
const setup = Effect.gen(function* () {
  const services = Option.getOrThrow((yield* Kin.KinServer).services);
  return yield* seed(services).pipe(Effect.provideContext(services));
});
type Ctx = Effect.Success<typeof setup>;

const run = <A, E>(test: (ctx: Ctx) => Effect.Effect<A, E, SqlClient.SqlClient | Services>) =>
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
  );

type Card = {
  readonly widgetId: KinWidgetId;
  readonly chatId: string;
  readonly closed: boolean;
  readonly question: string;
  readonly whileOpen: string | undefined;
  readonly labels: ReadonlyArray<string>;
  readonly outcome: { readonly title: string; readonly text: string } | undefined;
};
/** Kin's leaver cards, with whose chat each is in. */
const cards = (ctx: Ctx) =>
  ctx.sql<{ widgetId: string; chatId: string; closedAt: string | null; state: string }>`SELECT
      DISTINCT w.widget_id AS "widgetId", w.chat_id AS "chatId", w.closed_at AS "closedAt",
      w.state_json AS state
    FROM kin_card_plans p JOIN kin_widgets w ON w.org_id = p.org_id AND w.widget_id = p.widget_id
    WHERE p.org_id = ${ctx.orgId} AND json_extract(p.plan_json, '$.kind') = 'leaver'
    ORDER BY w.updated_at, w.widget_id`.pipe(
    Effect.map((rows) =>
      rows.map((row): Card => {
        const state = JSON.parse(row.state) as {
          question: string;
          whileOpen?: string;
          options: ReadonlyArray<{ label: string }>;
          outcome?: { title: string; text: string };
        };
        return {
          widgetId: KinWidgetId.make(row.widgetId),
          chatId: row.chatId,
          closed: row.closedAt !== null,
          question: state.question,
          whileOpen: state.whileOpen,
          labels: state.options.map((option) => option.label),
          outcome: state.outcome,
        };
      }),
    ),
  );
/** The chat each owner-level person reads it in: Rhea's with the lead, Meera's own with it. */
const chatOf = (ctx: Ctx, personId: KinPersonId) =>
  personId === ctx.owner.personId
    ? Effect.succeed(ctx.ownerChat as string)
    : ctx.sql<{ chatId: string }>`SELECT c.chat_id AS "chatId" FROM kin_chats c
        JOIN kin_chat_members m ON m.org_id = c.org_id AND m.chat_id = c.chat_id
          AND m.person_id = ${personId}
        WHERE c.org_id = ${ctx.orgId} AND c.kind = 'direct' ORDER BY c.chat_id LIMIT 1`.pipe(
        Effect.map((rows) => rows[0]?.chatId ?? "none"),
      );
const tap = (ctx: Ctx, personId: KinPersonId, card: Card, label: string) =>
  ctx.chats.act(ctx.person(personId), {
    widgetId: card.widgetId,
    revision: 1,
    actionId: "choose",
    value: `option-${card.labels.indexOf(label) + 1}`,
    clientActionId: `${card.widgetId}:${personId}:${label}`,
  });
const refusal = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => (isChatError(error) ? error.message : "not a refusal")),
  );
const holders = (ctx: Ctx) =>
  Effect.forEach(ctx.keys, (key) =>
    ctx.records.get(ctx.orgId, key).pipe(Effect.map((row) => row?.ownerId)),
  );
const seedWatches = Effect.fn("LeaverTest.seedWatches")(function* (ctx: Ctx) {
  yield* ctx.sql`INSERT INTO kin_watches (org_id, watch_id, kind, source, source_key, about,
      closes_when, for_person_id, audience, why, set_by_kind, set_by_id, latest_by, next_look_at,
      interval_ms, state, closed_at, closed_by_kind, closed_by_id, created_at, updated_at)
    VALUES (${ctx.orgId}, 'open-watch', 'task_out', 'person', 'open-watch', 'a task',
        'the task is done', ${zoyaId}, 'person', 'asked', 'person', ${zoyaId}, 72000000, 0,
        60000, 'open', NULL, NULL, NULL, 0, 0),
      (${ctx.orgId}, 'closed-watch', 'task_out', 'person', 'closed-watch', 'an old task',
        'the task is done', ${zoyaId}, 'person', 'asked', 'person', ${zoyaId}, 36000000, 0,
        60000, 'stopped', 0, 'person', ${zoyaId}, 0, 0)`;
});
const watch = (ctx: Ctx, watchId: string) =>
  ctx.sql`SELECT * FROM kin_watches WHERE org_id = ${ctx.orgId} AND watch_id = ${watchId}`.pipe(
    Effect.map((rows) => rows[0]!),
  );
const watchesFor = (ctx: Ctx, personId: KinPersonId) =>
  Watches.list(ctx.orgId, { personId, viewer: viewerOfPeople([personId]) }, {});
const bringBack = (ctx: Ctx, displayName: string, personId: KinPersonId) =>
  Effect.gen(function* () {
    const link = yield* ctx.people.createInvite(ownerSession, {
      orgId: ctx.orgId,
      displayName,
      personId,
    });
    yield* ctx.people.accept({ secret: link.secret });
  });
/** What a record's Activity carries, newest first: who, and the fields each change named. */
const activity = (ctx: Ctx, key: string) =>
  ctx.sql<{ actor: string; fields: string }>`SELECT c.actor_id AS actor, c.fields_json AS fields
    FROM kin_record_changes c JOIN kin_records r ON r.org_id = c.org_id AND r.record_id = c.record_id
    WHERE r.org_id = ${ctx.orgId} AND r.key = ${key} ORDER BY c.seq DESC`.pipe(
    Effect.map((rows) =>
      rows.map((row) => ({
        actor: row.actor,
        fields: (JSON.parse(row.fields) as ReadonlyArray<{ field: string }>).map((f) => f.field),
      })),
    ),
  );

it.effect(
  "bringing a co-owner back aborts a running private-group turn and retires its session",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        const { orgId, owner, sql } = ctx;
        const groups = yield* KinGroups;
        const identity = yield* KinIdentity;
        const { chatId } = yield* groups.create([owner], {
          orgId,
          title: "Ambermill dispatch",
          agentIds: [chief],
          personIds: [meeraId],
        });
        yield* ctx.people.removeAccess(ownerSession, { orgId, personId: meeraId });
        const scope = { orgId, agentId: chief };
        assert.isString((yield* ownerSessionAudience(scope, chatId))?.audience);
        const threadId = ThreadId.make("kin:owner-chat:ambermill");
        yield* identity.registerAgentThread({ ...scope, threadId, chatId });
        const message = yield* ctx.chats.send(owner, {
          chatId,
          body: "Invented private dispatch",
          clientMessageId: "private-dispatch",
        });
        const queue = yield* KinEventQueue;
        if (message.author._tag !== "human") throw new Error("Expected an owner's message");
        yield* queue.enqueue({
          _tag: "chat.message",
          orgId,
          agentId: chief,
          eventId: KinEventId.make("private-dispatch"),
          receivedAt: yield* DateTime.now,
          dedupeKey: null,
          chatId,
          messageId: message.messageId,
          provenance: message.author,
        });
        yield* TestClock.adjust("20 seconds");
        const wakeupId = KinWakeupId.make("ambermill-running");
        yield* Effect.scoped(queue.claim({ ...scope, wakeupId, model: "test" }));
        yield* sql`UPDATE kin_wakeups SET thread_id = ${threadId}, audience = 'owner_only'
        WHERE org_id = ${orgId} AND wakeup_id = ${wakeupId}`;
        const state = sql<{ ended_at: string | null; aborted_at: number | null }>`
        SELECT t.ended_at, w.aborted_at FROM kin_wakeups w JOIN kin_agent_threads t USING (org_id, agent_id, thread_id)
        WHERE w.org_id = ${orgId} AND w.wakeup_id = ${wakeupId}`;
        assert.deepStrictEqual(yield* state, [{ ended_at: null, aborted_at: null }]);
        yield* bringBack(ctx, "Meera", meeraId);
        const [after] = yield* state;
        assert.isString(after?.ended_at);
        assert.isNumber(after?.aborted_at);
        assert.isFalse(identity.isLeadThread(threadId));
        assert.isUndefined(yield* ownerSessionAudience(scope, chatId));
      }),
    ),
);

it.effect("promotion fences the Team room if the member's row never left", () =>
  run((ctx) =>
    Effect.gen(function* () {
      const { orgId, sql } = ctx;
      const repo = yield* KinChatRepository;
      const identity = yield* KinIdentity;
      const { chatId } = yield* repo.createChat({
        orgId,
        chatId: KinChatId.make("ambermill-team"),
        kind: "team_group",
        title: "Team",
        directKey: null,
        teamId: KIN_TEAM_ROOM_TEAM_ID,
        lastMessageAt: null,
        createdAt: at,
        archivedAt: null,
      });
      for (const [personId, role] of [
        [ctx.owner.personId, "owner"],
        [meeraId, "member"],
      ] as const)
        yield* repo.addMember({
          orgId,
          chatId,
          memberId: KinMemberId.make(`team-${personId}`),
          principal: { _tag: "person", personId },
          role,
          joinedAt: at,
          leftAt: null,
          mutedUntil: null,
        });
      yield* ctx.people.setAccess(ownerSession, { orgId, personId: meeraId, access: "member" });
      const member = { orgId, personId: meeraId };
      const [row] = yield* sql`SELECT left_at FROM kin_chat_members WHERE org_id = ${orgId}
        AND chat_id = ${chatId} AND person_id = ${meeraId}`;
      assert.deepStrictEqual(row, { left_at: null });
      const page = { chatId, beforeSeq: 1_000, limit: 100 };
      assert.strictEqual(
        (yield* ctx.chats.history(ctx.person(meeraId), page).pipe(Effect.result))._tag,
        "Failure",
      );
      const threadId = ThreadId.make("kin-shared:ambermill-team");
      yield* identity.registerAgentThread({ orgId, agentId: chief, threadId, chatId });
      yield* ctx.people.setAccess(ownerSession, { ...member, access: "co_owner" });
      assert.isFalse(identity.isLeadThread(threadId));
      assert.strictEqual(
        (yield* ctx.chats.history(ctx.person(meeraId), page).pipe(Effect.result))._tag,
        "Success",
      );
    }),
  ),
);

// Kin's own leaver card is one ask to the owner level: it waits until the owner or a co-owner
// answers it, it expires or the leaver comes back, ends once, and wakes no agent.
it.effect("leaver: its card is an ask that lives until answered, expiry or moot", () =>
  run((ctx) =>
    Effect.gen(function* () {
      yield* ctx.people.removeAccess(ownerSession, { orgId: ctx.orgId, personId: zoyaId });
      const [card] = yield* cards(ctx);
      assert.strictEqual(card!.chatId, ctx.ownerChat);
      const askOf = (widgetId: string) =>
        ctx.sql<{ askId: string; ending: string | null }>`SELECT ask_id AS "askId", ending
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
        [{ personId: ctx.owner.personId }],
      );

      // A day on, nothing has answered it.
      yield* TestClock.adjust("25 hours");
      yield* ctx.chats.sweepAsks(ctx.orgId, yield* Clock.currentTimeMillis);
      assert.deepStrictEqual(yield* askOf(card!.widgetId), [{ askId: ask!.askId, ending: null }]);

      // Meera, a co-owner, answers it as herself; a second tap of hers changes nothing.
      yield* tap(ctx, meeraId, card!, "Leave them as they are");
      yield* tap(ctx, meeraId, card!, "Leave them as they are");
      assert.deepStrictEqual(yield* askOf(card!.widgetId), [
        { askId: ask!.askId, ending: "answered" },
      ]);
      const [answered] = yield* cards(ctx);
      assert.strictEqual(answered!.outcome?.title, "Left as they are");

      // Removed again and back before anyone answers: the new card ends as no longer needed.
      yield* bringBack(ctx, "Zoya", zoyaId);
      yield* TestClock.adjust("1 hour");
      yield* ctx.people.removeAccess(ownerSession, { orgId: ctx.orgId, personId: zoyaId });
      const again = (yield* cards(ctx)).at(-1)!;
      assert.notStrictEqual(again.widgetId, card!.widgetId);
      yield* bringBack(ctx, "Zoya", zoyaId);
      assert.strictEqual((yield* askOf(again.widgetId))[0]?.ending, "moot");
      assert.deepStrictEqual((yield* cards(ctx)).at(-1)!.outcome, {
        title: "No longer needed",
        text: "No longer needed: Zoya is back on the team.",
      });
      // Kin asked it itself: no agent hears of any ending.
      assert.deepStrictEqual(
        yield* ctx.sql`SELECT dedupe_key FROM kin_events
          WHERE org_id = ${ctx.orgId} AND dedupe_key LIKE 'ask:%'`,
        [],
      );
    }),
  ),
);

/** The leaver asks, oldest first. */
const leaverAsks = (ctx: Ctx) =>
  ctx.sql<{ widgetId: string; ending: string | null; expiresAt: number; askedAt: number }>`SELECT
      widget_id AS "widgetId", ending, expires_at AS "expiresAt", asked_at AS "askedAt"
    FROM kin_asks WHERE org_id = ${ctx.orgId} AND about_json LIKE '%Zoya%' ORDER BY serial`;
/**
 * Lets the last leaver ask run out. Its end is brought near first: the test clock would otherwise
 * run a month of passes for each.
 */
const runOut = (ctx: Ctx) =>
  Effect.gen(function* () {
    const last = (yield* leaverAsks(ctx)).at(-1)!;
    const now = yield* Clock.currentTimeMillis;
    yield* ctx.sql`UPDATE kin_asks SET expires_at = ${now + 60 * 60 * 1000}
      WHERE org_id = ${ctx.orgId} AND widget_id = ${last.widgetId}`;
    yield* TestClock.adjust("2 hours");
    yield* ctx.chats.sweepAsks(ctx.orgId, yield* Clock.currentTimeMillis);
    assert.strictEqual((yield* leaverAsks(ctx)).at(-1)!.ending, "expired");
  });
/** The pulse, twice, an hour apart. */
const pulse = (ctx: Ctx) =>
  Effect.gen(function* () {
    yield* KinPulse.tick(ctx.orgId, yield* Clock.currentTimeMillis);
    yield* TestClock.adjust("1 hour");
    yield* KinPulse.tick(ctx.orgId, yield* Clock.currentTimeMillis);
  });
const openCards = (ctx: Ctx) =>
  cards(ctx).pipe(Effect.map((all) => all.filter((one) => !one.closed)));

it.effect(
  "leaver: an ask that runs out while the clients are still held comes back to the owners; not after a dismiss, a hand-over or a return",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        yield* ctx.people.removeAccess(ownerSession, { orgId: ctx.orgId, personId: zoyaId });
        const [first] = yield* cards(ctx);
        const [ask] = yield* leaverAsks(ctx);
        // It runs to the ask record's 30-day ceiling, the most it may.
        assert.strictEqual(ask!.expiresAt, ask!.askedAt + 30 * 24 * 60 * 60 * 1000);
        const before = JSON.stringify(yield* holders(ctx));
        yield* runOut(ctx);
        yield* pulse(ctx);
        assert.strictEqual(JSON.stringify(yield* holders(ctx)), before, "nothing was handed over");
        // The same card again, once, for the owner level: silent, waiting on the owners.
        const [again, ...more] = yield* openCards(ctx);
        assert.deepStrictEqual(more, []);
        assert.notStrictEqual(again!.widgetId, first!.widgetId);
        assert.deepStrictEqual(
          [again!.chatId, again!.question, again!.labels, again!.whileOpen],
          [first!.chatId, first!.question, first!.labels, first!.whileOpen],
        );
        assert.deepStrictEqual(
          yield* ctx.sql`SELECT m.silent FROM kin_widgets w JOIN kin_messages m
            ON m.org_id = w.org_id AND m.message_id = w.message_id
            WHERE w.org_id = ${ctx.orgId} AND w.widget_id = ${again!.widgetId}`,
          [{ silent: 1 }],
        );
        assert.deepStrictEqual(
          yield* ctx.sql`SELECT person_id AS "personId" FROM kin_waiting
            WHERE org_id = ${ctx.orgId} AND widget_id = ${again!.widgetId} AND resolved_at IS NULL`,
          [{ personId: ctx.owner.personId }],
        );
        // A teammate still can't answer it.
        assert.strictEqual(
          yield* refusal(tap(ctx, arjunId, again!, "Leave them as they are")),
          "Avalon Flow record not found.",
        );
        // It runs out a second time: a third card, under a key of its own.
        yield* runOut(ctx);
        yield* pulse(ctx);
        const [third, ...extra] = yield* openCards(ctx);
        assert.deepStrictEqual(extra, []);
        assert.notStrictEqual(third!.widgetId, again!.widgetId);

        // Rhea dismisses it: that is an answer, not a run-out, so nothing comes back.
        yield* ctx.chats.act(ctx.person(ctx.owner.personId), {
          widgetId: third!.widgetId,
          revision: 1,
          actionId: "dismiss",
          clientActionId: "dismiss-leaver",
        });
        yield* pulse(ctx);
        assert.deepStrictEqual(yield* openCards(ctx), []);

        // A week on (a dismissed ask holds its subject that long), back and removed again; this ask runs out once Zoya is back: nothing comes back.
        yield* TestClock.adjust("8 days");
        yield* bringBack(ctx, "Zoya", zoyaId);
        yield* ctx.people.removeAccess(ownerSession, { orgId: ctx.orgId, personId: zoyaId });
        yield* runOut(ctx);
        yield* bringBack(ctx, "Zoya", zoyaId);
        yield* pulse(ctx);
        assert.deepStrictEqual(yield* openCards(ctx), []);

        // Removed again; its ask runs out after the clients were handed on: nothing comes back.
        yield* ctx.people.removeAccess(ownerSession, { orgId: ctx.orgId, personId: zoyaId });
        yield* runOut(ctx);
        yield* Deals.handOverLeaver({
          orgId: ctx.orgId,
          by: ctx.owner.personId,
          from: zoyaId,
          to: meeraId,
        });
        assert.deepStrictEqual(
          yield* Deals.leaverHeld(ctx.orgId, zoyaId),
          { deals: 0, prospects: 0, clients: 0, followUps: 0, promises: 0, watches: 0 },
          "everything was handed on",
        );
        yield* pulse(ctx);
        assert.deepStrictEqual(yield* openCards(ctx), []);
      }),
    ),
);

it.effect(
  "a leaver's card: once per removal for the owner level, none for someone who held nothing; a co-owner gives it all from it; the receiver is told once and keeps it when they come back",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        // Dev holds only a plain task: removing Dev asks nothing, as before.
        yield* ctx.people.removeAccess(ownerSession, { orgId: ctx.orgId, personId: devId });
        assert.deepStrictEqual(yield* cards(ctx), []);

        yield* seedWatches(ctx);
        const openBefore = yield* watch(ctx, "open-watch");
        const closedBefore = yield* watch(ctx, "closed-watch");
        const zoyasChat = yield* ctx.chats.createDirect(ctx.person(zoyaId), {
          orgId: ctx.orgId,
          agentId: chief,
        });
        const care = yield* KinHostCare;
        yield* ctx.sql`INSERT INTO kin_events
            (event_id, org_id, agent_id, tag, priority, json, received_at, queued_at, state, not_before)
          VALUES ('zoya-held', ${ctx.orgId}, ${chief}, 'chat.message', 'P1',
            ${JSON.stringify({ chatId: zoyasChat.chatId })}, 0, 0, 'queued', 72000000),
            ('zoya-spent', ${ctx.orgId}, ${chief}, 'chat.message', 'P1',
              ${JSON.stringify({ chatId: zoyasChat.chatId })}, 0, 0, 'failed', 72000000),
            ('zoya-finished-before-hold', ${ctx.orgId}, ${chief}, 'chat.message', 'P1',
              ${JSON.stringify({ chatId: zoyasChat.chatId })}, 0, 0, 'failed', 72000000)`;
        yield* care.failed({
          orgId: ctx.orgId,
          agentId: chief,
          cause: "signin",
          eventIds: [KinEventId.make("zoya-held"), KinEventId.make("zoya-spent")],
        });
        yield* ctx.people.removeAccess(ownerSession, { orgId: ctx.orgId, personId: zoyaId });
        yield* care.failed({
          orgId: ctx.orgId,
          agentId: chief,
          cause: "signin",
          eventIds: [KinEventId.make("zoya-finished-before-hold")],
        });
        assert.deepStrictEqual(yield* care.retry(ctx.orgId), { requeued: 0 });
        const departingEvents = ctx.sql`SELECT state, not_before FROM kin_events
          WHERE org_id = ${ctx.orgId} AND event_id IN ('zoya-held', 'zoya-spent', 'zoya-finished-before-hold') ORDER BY event_id`;
        assert.deepStrictEqual(yield* departingEvents, [
          { state: "expired", not_before: 72000000 },
          { state: "expired", not_before: 72000000 },
          { state: "expired", not_before: 72000000 },
        ]);
        assert.deepStrictEqual(yield* care.retry(ctx.orgId), { requeued: 0 });
        const { held, troubles } = (yield* care.status(ctx.orgId)).agents;
        assert.strictEqual(held, 0);
        assert.deepStrictEqual(
          yield* ctx.sql`SELECT json_extract(state_json, '$.count') AS count,
              json_extract(state_json, '$.stopped') AS stopped
            FROM kin_widgets WHERE org_id = ${ctx.orgId} AND widget_id = ${troubles[0]!.widgetId}`,
          [{ count: 0, stopped: null }],
        );
        yield* care.succeeded(ctx.orgId, chief);
        assert.deepStrictEqual(yield* departingEvents, [
          { state: "expired", not_before: 72000000 },
          { state: "expired", not_before: 72000000 },
          { state: "expired", not_before: 72000000 },
        ]);
        // A retried removal asks nothing more.
        yield* ctx.people.removeAccess(ownerSession, { orgId: ctx.orgId, personId: zoyaId });
        const asked = yield* cards(ctx);
        // One card, for the owner or any co-owner, in Rhea's chat with the Chief of staff.
        assert.deepStrictEqual(
          asked.map((card) => card.chatId),
          [yield* chatOf(ctx, ctx.owner.personId)],
        );
        for (const card of asked) {
          // Shown only while nobody has chosen.
          assert.strictEqual(
            card.whileOpen,
            "Until someone chooses, they stay in Zoya's name and can still be found.",
          );
          // Dev has Clients off: never offered.
          assert.deepStrictEqual(card.labels, [
            "Give them to Arjun",
            "Give them to Meera",
            "Give them to Rhea",
            "Leave them as they are",
          ]);
        }
        const owners = asked[0]!;
        // Arjun can't answer it: it is the owner level's.
        assert.isTrue(
          (yield* tap(ctx, arjunId, owners, "Give them to Arjun").pipe(Effect.result))._tag ===
            "Failure",
        );

        const followUp = (yield* ctx.records.get(ctx.orgId, ctx.keys[3]!))!;
        const { row: proposal } = yield* ctx.records.create(
          ctx.orgId,
          { actor: { _tag: "agent", agentId: chief }, via: "lead" },
          {
            title: "Invented: prepare a Brightwater checklist",
            originKey: "proposed-follow-up",
            owner: { _tag: "person", personId: zoyaId },
            partyId: followUp.partyId!,
          },
        );
        yield* ctx.sql`UPDATE kin_records SET confirmed = 0 WHERE org_id = ${ctx.orgId}
          AND record_id = ${proposal.recordId}`;
        const allMoved = HELD.replace("1 follow-up", "2 follow-ups");
        const refresh = (yield* KinRefreshHub).changes(ctx.orgId).pipe(Stream.runHead);
        const before = Option.getOrThrow(yield* refresh);
        yield* tap(ctx, meeraId, owners, "Give them to Arjun");
        assert.strictEqual(Option.getOrThrow(yield* refresh).watches, before.watches + 1);
        assert.include(yield* ctx.records.get(ctx.orgId, proposal.key), {
          ownerId: arjunId,
          confirmed: 0,
        });
        assert.deepInclude(yield* watch(ctx, "open-watch"), {
          for_person_id: arjunId,
          set_by_id: openBefore.set_by_id,
          latest_by: openBefore.latest_by,
        });
        assert.deepStrictEqual(yield* watch(ctx, "closed-watch"), closedBefore);
        assert.deepStrictEqual(
          (yield* watchesFor(ctx, arjunId)).watches.map((one) => one.watchId),
          ["open-watch"],
        );
        assert.deepStrictEqual(
          yield* ctx.sql`SELECT message_id FROM kin_messages WHERE org_id = ${ctx.orgId}
            AND chat_id = ${zoyasChat.chatId} ORDER BY seq`,
          [],
        );
        assert.deepStrictEqual(
          yield* holders(ctx),
          ctx.keys.map(() => arjunId),
        );
        for (const card of asked)
          assert.strictEqual(
            card.question,
            `Zoya left the team and looked after ${HELD}. Who takes them?`,
          );
        const after = "To move a record on, change who looks after it on its page.";
        const [settled] = yield* cards(ctx);
        assert.isTrue(settled!.closed);
        assert.deepStrictEqual(settled!.outcome, {
          title: "Given to Arjun",
          text: `Arjun now looks after ${allMoved} that Zoya looked after, and was told. ${after}`,
        });
        // Answered once for all: Rhea's tap on it does nothing.
        assert.isTrue(
          (yield* tap(ctx, ctx.owner.personId, owners, "Leave them as they are").pipe(
            Effect.result,
          ))._tag === "Failure",
        );
        assert.deepStrictEqual(
          yield* holders(ctx),
          ctx.keys.map(() => arjunId),
        );
        const told = yield* ctx.sql<{ body: string }>`SELECT m.body FROM kin_messages m
          JOIN kin_chat_members cm ON cm.org_id = m.org_id AND cm.chat_id = m.chat_id
            AND cm.person_id = ${arjunId}
          WHERE m.org_id = ${ctx.orgId} AND m.message_id LIKE 'kin-holder-%' ORDER BY m.seq`;
        assert.deepStrictEqual(
          told.map((row) => row.body),
          [`Meera gave you what Zoya looked after: ${HELD}. Each record's Activity says so.`],
        );
        const given = (yield* activity(ctx, ctx.deal))[0]!;
        assert.strictEqual(given.actor, meeraId);
        assert.includeMembers([...given.fields], ["owner", KIN_LEFT_FIELD]);

        // Zoya comes back with a new link: what was given stays with Arjun.
        yield* bringBack(ctx, "Zoya", zoyaId);
        assert.deepStrictEqual(
          yield* holders(ctx),
          ctx.keys.map(() => arjunId),
        );
        assert.deepStrictEqual((yield* activity(ctx, ctx.deal))[0], given);
        assert.deepStrictEqual(
          (yield* watchesFor(ctx, zoyaId)).watches.map((one) => one.watchId),
          ["closed-watch"],
        );
      }),
    ),
);

it.effect(
  "leaving them as they are moves nothing and comes back with the leaver; a teammate and someone with Clients off are refused; coming back closes an unanswered card",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        yield* seedWatches(ctx);
        const openBefore = yield* watch(ctx, "open-watch");
        const closedBefore = yield* watch(ctx, "closed-watch");
        yield* ctx.sql`INSERT INTO kin_company_shell (org_id, rev, shell_json, set_by, set_at)
          VALUES (${ctx.orgId}, 1, '[{"id":"docs","on":false}]', ${zoyaId}, 0)`;
        const shellRow = ctx.sql`SELECT * FROM kin_company_shell WHERE org_id = ${ctx.orgId}`;
        const shellBefore = yield* shellRow;
        yield* ctx.people.removeAccess(ownerSession, { orgId: ctx.orgId, personId: zoyaId });
        assert.deepStrictEqual(yield* shellRow, shellBefore);
        assert.isFalse(Shell.sectionOn(yield* Shell.get(ctx.orgId), "docs"));
        const [owners] = yield* cards(ctx);
        // Arjun's Clients went off after the card was drawn: Rhea's tap is refused, nothing moves.
        yield* ctx.people.setPlaces(ownerSession, {
          orgId: ctx.orgId,
          personId: arjunId,
          clients: false,
        });
        assert.strictEqual(
          yield* refusal(tap(ctx, ctx.owner.personId, owners!, "Give them to Arjun")),
          "Arjun can't take them: Clients is off for Arjun. Give them to the owner, a co-owner or someone with Clients on.",
        );
        // Meera is a member now, still let message the Chief of staff: the owner level's card is no
        // longer hers to find.
        yield* ctx.sql`INSERT INTO kin_lead_access (org_id, agent_id, person_id, granted_by,
            granted_at, revoked_at)
          VALUES (${ctx.orgId}, ${chief}, ${meeraId}, ${ctx.owner.personId}, 0, NULL)`;
        yield* ctx.people.setAccess(ownerSession, {
          orgId: ctx.orgId,
          personId: meeraId,
          access: "member",
        });
        assert.strictEqual(
          yield* refusal(tap(ctx, meeraId, owners!, "Give them to Meera")),
          "Avalon Flow record not found.",
        );
        assert.deepStrictEqual(
          yield* holders(ctx),
          ctx.keys.map(() => zoyaId),
        );

        yield* tap(ctx, ctx.owner.personId, owners!, "Leave them as they are");
        assert.deepStrictEqual(yield* watch(ctx, "open-watch"), openBefore);
        const text = `${HELD} stay in Zoya's name. If Zoya comes back with a new link, they are Zoya's again.`;
        const [settled] = yield* cards(ctx);
        assert.deepStrictEqual(
          [settled!.closed, settled!.outcome],
          [true, { title: "Left as they are", text }],
        );
        assert.deepStrictEqual(
          yield* holders(ctx),
          ctx.keys.map(() => zoyaId),
        );

        // Back with a new link, they are hers again; each says she left and came back.
        yield* bringBack(ctx, "Zoya", zoyaId);
        assert.deepStrictEqual(
          yield* holders(ctx),
          ctx.keys.map(() => zoyaId),
        );
        assert.deepStrictEqual(
          (yield* watchesFor(ctx, zoyaId)).watches.map((one) => one.watchId),
          ["open-watch", "closed-watch"],
        );
        assert.deepStrictEqual(yield* watch(ctx, "closed-watch"), closedBefore);
        assert.deepStrictEqual(yield* shellRow, shellBefore);
        for (const key of ctx.keys) {
          const [back, gone] = yield* activity(ctx, key);
          assert.deepStrictEqual(
            [back, gone],
            [
              { actor: zoyaId, fields: ["accessBack"] },
              { actor: ctx.owner.personId, fields: ["accessRemoved"] },
            ],
          );
        }

        // Removed again, a new card; back before anyone answers, it is no longer needed.
        yield* TestClock.adjust("1 hour");
        yield* ctx.people.removeAccess(ownerSession, { orgId: ctx.orgId, personId: zoyaId });
        const again = (yield* cards(ctx)).slice(1);
        assert.deepStrictEqual(
          again.map((card) => [card.chatId, card.closed]),
          [[ctx.ownerChat, false]],
        );
        yield* bringBack(ctx, "Zoya", zoyaId);
        assert.deepStrictEqual((yield* cards(ctx)).slice(1)[0]?.outcome, {
          title: "No longer needed",
          text: "No longer needed: Zoya is back on the team.",
        });
      }),
    ),
);

it.effect("what the company owes a partner who leaves stays owed to them, by name", () =>
  run((ctx) =>
    Effect.gen(function* () {
      yield* presetList(ctx.orgId, "expenses", 0);
      yield* ctx.records.create(
        ctx.orgId,
        { actor: { _tag: "person", personId: ctx.owner.personId }, via: "owner" },
        {
          list: "expenses",
          originKey: "invented-domain",
          title: "Invented domain renewal",
          owner: { _tag: "person", personId: ctx.owner.personId },
          state: "done",
          amount: { minor: 420_000, currency: "INR" },
          dateAt: 0,
          fields: { fundedBy: `person:${arjunId}` },
        },
      );
      const owed = Effect.map(partnersOwed(ctx.orgId, "INR"), (partners) =>
        partners.map((one) => [one.personId, one.name, one.owed]),
      );
      const before = yield* owed;
      yield* ctx.people.removeAccess(ownerSession, { orgId: ctx.orgId, personId: arjunId });
      assert.deepStrictEqual(before, [[arjunId, "Arjun", [{ minor: 420_000, currency: "INR" }]]]);
      assert.deepStrictEqual(yield* owed, before);
    }),
  ),
);

it.effect(
  "a leaver's reminders in a shared chat stay, saying they left; their routines there pause and the owner is told once",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        const repo = Context.get(ctx.services, KinChatRepository);
        const { sql, orgId } = ctx;
        yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, title, last_seq, created_at)
          VALUES ('plans-room', ${orgId}, 'team_group', 'Plans', 0, ${at})`;
        yield* sql`INSERT INTO kin_events (event_id, org_id, agent_id, tag, priority, json,
            received_at, queued_at, state, wakeup_id)
          VALUES ('asked-in-room', ${orgId}, ${chief}, 'chat.message', 'P0',
            ${JSON.stringify({ chatId: "plans-room" })}, 0, 0, 'done', NULL)`;
        // Arjun asked the room for a reminder and a Monday routine.
        const reminder = KinWidgetId.make(`deferral:${orgId}:def-room`);
        const message = yield* repo.insertMessage({
          orgId,
          chatId: KinChatId.make("plans-room"),
          audience: "chat",
          messageId: KinMessageId.make(reminder),
          author: { _tag: "system" },
          kind: "system",
          body: "Set for Friday.",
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
          chatId: KinChatId.make("plans-room"),
          messageId: message.messageId,
          widgetId: reminder,
          widgetClass: "native",
          type: "deferral",
          state: {
            itemId: "def-room",
            title: "Invented: send the report",
            dueAt: "1970-01-03T10:00:00.000Z",
            onDue: "remind",
            text: "Set for Friday.",
            askedBy: { personId: arjunId, name: "Arjun" },
          },
          source: null,
          feed: null,
          awaiting: [],
          pinnedAt: null,
          closedAt: null,
          updatedAt: at,
          audience: "chat",
        });
        yield* sql`INSERT INTO scheduled_tasks (task_id, title, prompt, enabled, schedule_json,
            project_id, workspace_strategy_json, model_selection_json, runtime_mode,
            interaction_mode, created_by, creation_source, created_at, updated_at,
            last_run_status, run_count)
          VALUES ('task-room', 'Invented: open tasks', 'Post what is open here.', 1, '{}', 'p',
            '{}', '{}', 'approval-required', 'plan', 'system', 'server', ${at}, ${at}, 'never', 0)`;
        yield* sql`INSERT INTO kin_schedules (task_id, org_id, schedule_id, agent_id, chat_id,
            source_event, said_by, audience, content_sha256, inbox_thread_id, created_at, updated_at)
          VALUES ('task-room', ${orgId}, 'sch-room', ${chief}, 'plans-room', 'asked-in-room',
            ${arjunId}, 'shared', 'hash', 'inbox', 0, 0)`;

        yield* ctx.people.removeAccess(ownerSession, { orgId, personId: arjunId });
        const card = Option.getOrThrow(yield* repo.getWidget({ orgId, widgetId: reminder }));
        assert.isNull(card.closedAt);
        assert.deepInclude(card.state, {
          askedBy: { personId: arjunId, name: "Arjun", left: true },
        });
        const [routine] = yield* sql<{ pending: number | null }>`SELECT pending_enabled AS pending
          FROM kin_schedules WHERE task_id = 'task-room'`;
        assert.equal(routine?.pending, 0);
        const told = yield* sql<{ chatId: string; body: string }>`SELECT chat_id AS "chatId", body
          FROM kin_messages WHERE org_id = ${orgId} AND body LIKE 'Arjun left%' ORDER BY seq`;
        assert.deepStrictEqual(told, [
          {
            chatId: ctx.ownerChat,
            body: 'Arjun left, so 1 routine they set up is paused: "Invented: open tasks" in Plans. Resume or delete each from its card.',
          },
        ]);
      }),
    ),
);

it.effect("a departing co-owner's mail rules pause and the owner hears once", () =>
  run((ctx) =>
    Effect.gen(function* () {
      const { sql, orgId } = ctx;
      yield* sql`INSERT INTO kin_connections (org_id, connection_id, preset, label, kind,
        url_host, auth, reach, state, created_at, updated_at)
        VALUES (${orgId}, 'mail', 'google', 'Juniper bills', 'builtin', 'gmail.googleapis.com',
          'oauth', 'closed', 'active', 1, 1)`;
      yield* sql`INSERT INTO kin_mail_rules (org_id, rule_id, connection_id, match_json, what, agent_id,
        chat_id, said_by, source_event, content_sha256, state, monthly_cap, created_at, updated_at)
        VALUES (${orgId}, 'meera-a', 'mail', '{}', 'File the bill.', ${chief}, 'meera-chief',
          ${meeraId}, 'tap-a', 'hash', 'on', 30, 1, 1),
          (${orgId}, 'meera-b', 'mail', '{}', 'Check the bill.', ${chief}, 'meera-chief',
          ${meeraId}, 'tap-b', 'hash', 'on', 30, 1, 1)`;
      yield* ctx.people.removeAccess(ownerSession, { orgId, personId: meeraId });
      yield* ctx.people.removeAccess(ownerSession, { orgId, personId: meeraId });
      assert.deepStrictEqual(
        yield* sql`SELECT state, paused_why FROM kin_mail_rules ORDER BY rule_id`,
        [
          { state: "paused", paused_why: "left" },
          { state: "paused", paused_why: "left" },
        ],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT chat_id, body FROM kin_messages
        WHERE org_id = ${orgId} AND body LIKE '%mail rules%'`,
        [
          {
            chat_id: ctx.ownerChat,
            body: "Meera left, so 2 mail rules Meera set up on Juniper bills are paused. Resume or remove each from its mailbox in Settings → Connections.",
          },
        ],
      );
    }),
  ),
);

it.effect(
  "picture counts and settings keep the leaver's and the retired agent's names: they are the company's billing and audit history",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        const { sql, orgId } = ctx;
        yield* sql`INSERT INTO kin_picture_settings (org_id, monthly_limit, updated_at, updated_by)
          VALUES (${orgId}, 50, 1, ${zoyaId})`;
        yield* sql`INSERT INTO kin_picture_counts (org_id, count_id, month, agent_id, person_id,
            count, state, at)
          VALUES (${orgId}, 'pic-zoya', '1970-01', ${chief}, ${zoyaId}, 2, 'made', 1)`;
        const kept = Effect.all([
          sql`SELECT agent_id, person_id, count FROM kin_picture_counts WHERE org_id = ${orgId}`,
          sql`SELECT updated_by FROM kin_picture_settings WHERE org_id = ${orgId}`,
        ]);
        const before = yield* kept;
        yield* ctx.people.removeAccess(ownerSession, { orgId, personId: zoyaId });
        yield* sql`UPDATE kin_agents SET retired_at = ${at} WHERE org_id = ${orgId} AND agent_id = ${chief}`;
        yield* Retirement.retire({ orgId, agentId: chief, retiredAt: at, now: 1 }, ctx.chats);
        assert.deepStrictEqual(yield* kept, before);
        assert.deepStrictEqual(before, [
          [{ agent_id: chief, person_id: zoyaId, count: 2 }],
          [{ updated_by: zoyaId }],
        ]);
      }),
    ),
);

it.effect(
  "a bill keeps who added it after they leave; its retired reader's queued read ends, the bill stays to be read",
  () =>
    run((ctx) =>
      Effect.gen(function* () {
        const { sql, orgId } = ctx;
        yield* sql`INSERT INTO kin_events (event_id, org_id, agent_id, tag, priority, json,
            received_at, queued_at, state, wakeup_id)
          VALUES ('bills-zoya', ${orgId}, ${chief}, 'bills.read', 'P3',
            ${JSON.stringify({ chatId: "zoya-chief", batchId: "b-1", bills: ["a".repeat(64)] })},
            0, 0, 'queued', NULL)`;
        yield* sql`INSERT INTO kin_bill_reads (org_id, sha256, attachment_id, chat_id, message_id,
            name, file_type, mime_type, size_bytes, batch_id, position, agent_id, card_chat_id,
            widget_id, added_by_person_id, added_at, state, event_id, reads)
          VALUES (${orgId}, ${"a".repeat(64)}, 'kin-chat-bill', 'zoya-chief', 'bills:b-1',
            'IMG_0001.png', 'image', 'image/png', 8, 'b-1', 0, ${chief}, 'zoya-chief', 'bills:b-1',
            ${zoyaId}, 0, 'reading', 'bills-zoya', 1)`;
        yield* sql`INSERT INTO kin_bill_requests (org_id, person_id, kind, request_id, input_hash,
            result_json, created_at) VALUES (${orgId}, ${zoyaId}, 'add', 'add-1', 'h', '{}', 0)`;
        yield* sql`INSERT INTO kin_connections (org_id, connection_id, preset, label, kind,
          url_host, auth, reach, state, created_at, updated_at)
          VALUES (${orgId}, 'mail', 'google', 'Juniper bills', 'builtin', 'gmail.googleapis.com',
            'oauth', 'closed', 'active', 1, 1)`;
        yield* sql`INSERT INTO kin_mail_rules (org_id, rule_id, connection_id, match_json, what,
          agent_id, chat_id, said_by, source_event, content_sha256, state, monthly_cap, created_at,
          updated_at) VALUES (${orgId}, 'rule', 'mail', '{}', 'File the bill.', ${chief},
            ${ctx.ownerChat}, 'rhea', 'tap', 'hash', 'on', 30, 1, 1)`;
        yield* ctx.people.removeAccess(ownerSession, { orgId, personId: zoyaId });
        yield* sql`UPDATE kin_agents SET retired_at = ${at} WHERE org_id = ${orgId} AND agent_id = ${chief}`;
        yield* Retirement.retire({ orgId, agentId: chief, retiredAt: at, now: 1 }, ctx.chats);
        assert.deepStrictEqual(yield* sql`SELECT state, paused_why FROM kin_mail_rules`, [
          { state: "paused", paused_why: "agent" },
        ]);
        // Who added it is the bill's history; its read waits for the sweep to give it to the
        // company's reader now (`bills.ts` `queueWaiting`, tested in `bills.test.ts`).
        assert.deepStrictEqual(
          yield* sql`SELECT b.added_by_person_id AS "addedBy", b.agent_id AS "agentId", b.state,
              e.state AS "eventState", q.person_id AS asked
            FROM kin_bill_reads b JOIN kin_events e ON e.event_id = b.event_id
              JOIN kin_bill_requests q ON q.org_id = b.org_id WHERE b.org_id = ${orgId}`,
          [
            {
              addedBy: zoyaId,
              agentId: chief,
              state: "reading",
              eventState: "expired",
              asked: zoyaId,
            },
          ],
        );
      }),
    ),
);

it.effect("a leaver's pins stay in their chats and their own looks stay theirs", () =>
  run((ctx) =>
    Effect.gen(function* () {
      const { orgId, sql } = ctx;
      yield* sql`INSERT INTO kin_chat_pins (org_id, chat_id, record_id, pinned_by_person_id, pinned_at, pin_id)
        VALUES (${orgId}, ${ctx.ownerChat}, 'record-tallmoor', ${meeraId}, 1, 'pin-meera')`;
      yield* sql`INSERT INTO kin_looks (org_id, person_id, record_id, looked_at)
        VALUES (${orgId}, ${meeraId}, 'record-tallmoor', 1)`;
      const held = sql`SELECT p.pin_id AS pin, person.display_name AS "pinnedBy", l.looked_at AS looked
        FROM kin_chat_pins p JOIN kin_people person ON person.org_id = p.org_id
          AND person.person_id = p.pinned_by_person_id
        JOIN kin_looks l ON l.org_id = p.org_id AND l.person_id = p.pinned_by_person_id
        WHERE p.org_id = ${orgId}`;
      const before = yield* held;
      assert.lengthOf(before, 1);
      yield* ctx.people.removeAccess(ownerSession, { orgId, personId: meeraId });
      assert.deepStrictEqual(yield* held, before);
    }),
  ),
);

it.effect("a co-owner's bank sender decision stays company history after access is removed", () =>
  run((ctx) =>
    Effect.gen(function* () {
      const { orgId } = ctx;
      const sender = {
        address: "notices@harborbank.example",
        bankName: "Harbor Bank",
        accounts: ["4821"],
      };
      yield* BankSenders.add(orgId, meeraId, sender);
      yield* ctx.people.removeAccess(ownerSession, { orgId, personId: meeraId });
      const [row] = yield* BankSenders.list(orgId);
      assert.include(row, {
        address: sender.address,
        state: "approved",
        decidedByPersonId: meeraId,
      });
      assert.include(yield* Effect.flip(BankSenders.remove(orgId, meeraId, sender.address)), {
        reason: "not_allowed",
      });
    }),
  ),
);

it.effect("removal moots only the leaver's personal asks", () =>
  run((ctx) =>
    Effect.gen(function* () {
      const { orgId } = ctx.owner;
      const asks = yield* KinAsks;
      const open = (personId: KinPersonId) =>
        asks.open({
          source: "host",
          orgId,
          agentId: chief,
          askerChatId: ctx.ownerChat,
          to: personId,
          clientId: personId,
          render: () => ({
            question: "Is this ready?",
            options: [{ label: "Yes" }, { label: "No" }],
          }),
          about: [],
        });
      const personal = yield* open(zoyaId);
      const other = yield* open(arjunId);
      yield* ctx.people.removeAccess(ownerSession, { orgId, personId: zoyaId });
      assert.propertyVal(
        yield* Effect.flip(asks.read(personal.askId, [ctx.person(zoyaId)])),
        "reason",
        "not_found",
      );
      assert.isNull((yield* asks.read(other.askId, [ctx.person(arjunId)])).widget.closedAt);
      const rows = yield* ctx.sql<{
        ending: string;
      }>`SELECT ending FROM kin_asks WHERE ask_id = ${personal.askId}`;
      assert.deepStrictEqual(rows, [{ ending: "moot" }]);
      assert.lengthOf(
        yield* ctx.sql`SELECT 1 FROM kin_events WHERE org_id = ${orgId}
        AND dedupe_key = ${`ask:${personal.askId}:moot`}`,
        1,
      );
    }),
  ),
);

// Every column that holds a person or an agent, as last reviewed. A new one fails here until
// someone decides what removing the person (`KinPeople.removeAccess`) and retiring the agent
// (`lead/Retirement.ts`) do to it, tests that, and lists it.
const HOLDS_SOMEONE: Record<string, string> = {
  kin_agent_threads: "agent_id",
  kin_agents: "agent_id owner_person_id retired_by_person_id",
  kin_arrivals: "agent_id",
  // Removal moots personal asks; an owner-level ask still belongs to the current owner level.
  kin_asks: "agent_id person_id",
  // Past decisions stay company history; they are not ongoing authority for the decider.
  kin_bank_senders: "decided_by_person_id",
  kin_bank_statements: "agent_id applied_by",
  // Who asked for a mail's read stays its record; the drain adds as the first live owner-level person.
  kin_bill_mail: "asked_by_person_id",
  // Who added a bill stays its record; a retired reader's bills go to the next reader (`bills.ts`).
  kin_bill_reads: "added_by_person_id agent_id",
  kin_bill_requests: "person_id",
  // Past decisions stay company history; they are not ongoing authority for the decider.
  kin_bill_senders: "decided_by_person_id",
  // Cache history grants nothing; paused or retired agents cannot send an upkeep request.
  kin_cache_parts: "agent_id",
  kin_session_seen: "agent_id",
  kin_chat_levels: "agent_id",
  kin_chat_members: "agent_id member_id person_id",
  // Who pinned a card, shown like a message's author; any writable member unpins, readers' access decides.
  kin_chat_pins: "pinned_by_person_id",
  kin_chats: "lead_agent_id",
  // Who a phone in the owner's builds list belongs to; a leaver's revoked phone ages out of it in 30 days.
  kin_client_builds: "person_id",
  kin_client_touches: "logged_by_id person_id",
  kin_company_profile: "updated_by_id",
  kin_company_shell: "set_by",
  kin_connection_asks: "agent_id decided_by",
  kin_connection_calls: "agent_id",
  // A person's own mailbox: removing them removes it and stales its asks (`KinPeople.test.ts`).
  kin_connections: "person_id",
  kin_discussions: "ask_agent_id decider_agent_id opened_by_agent_id",
  kin_doc_jobs: "agent_id answered_author_id asked_by_person_id",
  kin_doc_versions: "actor_id answered_author_id",
  kin_events: "agent_id held_by",
  // Who made a change to a file stays its record, so Activity and Undo stay true after they leave.
  kin_file_changes: "actor_id for_person_id",
  // A widening plan is its asker's alone and lasts minutes: once they leave, none can be tapped.
  kin_file_plans: "person_id",
  kin_files: "changed_by_id trashed_by_id",
  kin_floor_grants: "agent_id",
  kin_floor_notices: "agent_id",
  kin_floor_runs: "opened_by",
  kin_github_handled: "agent_id",
  kin_handoffs: "from_agent_id to_agent_id",
  kin_held_posts: "agent_id person_id",
  kin_holds: "for_person_id lifted_by_id set_by_id",
  kin_import_runs: "person_id",
  kin_issued_numbers: "issued_by_id",
  kin_lead_access: "agent_id granted_by person_id",
  kin_lead_deliveries: "agent_id",
  kin_leads: "agent_id created_by_person_id",
  kin_mail_rules: "agent_id said_by",
  kin_list_proposals: "agent_id",
  // A person's own last-looked marks, read only for that person; kept like kin_read_state for a rejoin.
  kin_looks: "person_id",
  kin_memory_shared_writes: "person_id",
  kin_messages: "author_agent_id author_member_id author_owner_person_id author_person_id sent_by",
  kin_money_budgets: "set_by_id",
  kin_org_state: "paused_by",
  kin_pending_actions: "requested_by_agent_id",
  kin_people: "person_id",
  kin_people_invites: "made_by_person_id person_id sees_by_person_id",
  // Kept in the leaver's and the retired agent's names: billing and audit history.
  kin_number_values: "agent_id person_id",
  kin_picture_counts: "agent_id person_id",
  kin_picture_settings: "updated_by",
  kin_ping_deliveries: "person",
  kin_ping_items: "person",
  kin_ping_ledger: "person",
  kin_pr_review_posts: "agent_id",
  // Whose own mailbox a turn read: a mark that keeps that turn's writes in their chat.
  kin_private_turns: "person_id",
  kin_profile_changes: "agent_id",
  kin_pull_requests: "author",
  kin_pulse_facts: "handled_by_id",
  kin_pulse_nudges: "agent_id person_id",
  kin_pulse_told: "person_id",
  kin_push_devices: "person_id",
  kin_push_rings: "person_id",
  // Their devices go with their access, so nothing is withdrawn to them; the rows age out in 7 days.
  kin_push_sent: "person_id",
  kin_questions: "agent_id for_person_id person_id",
  kin_reach_limits: "lifted_by_person_id one_id other_id set_by_person_id",
  kin_reactions: "member_id",
  kin_read_state: "member_id",
  kin_receipt_proposals: "agent_id",
  kin_recipe_defaults: "set_by_person_id",
  kin_recipe_labels: "cleared_by_person_id",
  kin_recommendations: "decided_by",
  kin_record_changes: "actor_id asked_by_person_id",
  kin_record_comments: "asked_by_person_id author_id removed_by_id",
  kin_record_cursors: "agent_id",
  kin_record_payments: "created_by_id",
  kin_records:
    "asked_by_person_id assigned_by_agent_id assigned_by_person_id created_by_id handed_back_id marked_by_person_id notes_by owner_id title_by waiting_on_id",
  kin_retirement_holds: "agent_id",
  kin_schedules: "agent_id said_by",
  kin_session_bindings: "person_id",
  kin_shadow_entries: "agent_id",
  kin_social_posts: "agent_id confirmed_by",
  kin_tasks_keys: "person_id",
  kin_team_agents: "agent_id set_by",
  kin_team_memory: "set_by",
  kin_team_seqs: "person_id",
  kin_trouble_agents: "agent_id",
  kin_turn_figures: "agent_id",
  kin_visual_hosts: "added_by",
  kin_waiting: "person_id",
  kin_wakeups: "agent_id",
  kin_watches: "agent_id closed_by_id for_person_id latest_by set_by_id",
  kin_worker_attempts: "agent_id approved_by declined_by",
  kin_worker_network: "changed_by",
  kin_workers: "agent_id",
};
const holdsSomeone = (column: string, columns: ReadonlyArray<string>) =>
  /(?:^|_)(?:person|agent|member|author|actor|holder|asker|decider|principal)(?:_id)?$|_by(?:_person_id|_agent_id|_id)?$/.test(
    column,
  ) ||
  (column.endsWith("_id") && columns.includes(column.replace(/_id$/, "_kind")));

it.effect("lists every column that holds a person or an agent, so leaving covers new ones", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const tables = yield* sql<{ name: string }>`SELECT name FROM sqlite_master
      WHERE type = 'table' AND substr(name, 1, 4) = 'kin_' ORDER BY name`;
    const found: Record<string, string> = {};
    for (const { name } of tables) {
      const columns = (yield* sql<{ name: string }>`SELECT name FROM pragma_table_info(${name})
        ORDER BY name`).map((one) => one.name);
      const held = columns.filter((column) => holdsSomeone(column, columns));
      if (held.length > 0) found[name] = held.join(" ");
    }
    assert.deepStrictEqual(found, HOLDS_SOMEONE);
  }).pipe(
    Effect.provide(
      KinPersistence.layer.pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
  ),
);
