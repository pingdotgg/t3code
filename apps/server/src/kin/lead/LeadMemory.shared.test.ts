// Loaded first: the chat and trigger modules import each other.
import "../chat/KinChatService.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  KinAgentId,
  KinChatId,
  KinEventId,
  KinMemoryItemId,
  KinOrgId,
  KinPersonId,
  ProviderInstanceId,
  ThreadId,
  type MemoryItemHead,
} from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { KinIdentity } from "../chat/KinIdentity.ts";
import * as KinChatRepository from "../chat/KinChatRepository.ts";
import * as Memory from "../memory/Memory.ts";
import type { MemoryItem } from "../memory/MemoryCache.ts";
import * as Writer from "../memory/MemoryWriter.ts";
import {
  SharedHead,
  SharedItem,
  authorise,
  fingerprint,
  reaching,
  setTeamMemory,
} from "../memory/sensitivity.ts";
import * as KinPersistence from "../persistence/KinPersistence.ts";
import { SHARED_REFUSAL } from "./Audience.ts";
import { OUTSIDE_REFUSAL } from "./OutsideContent.ts";
import * as Lead from "./LeadMemory.ts";
import { recordingSchedules } from "../triggers/kinSchedules.testkit.ts";

// Shared turns against a memory whose snapshots the test controls, so an interleaving is exact.
const orgId = KinOrgId.make("fixture-org");
const ownerId = KinPersonId.make("fixture-owner");
const at = "2026-11-08T00:00:00.000Z";
const leads = { a: "lead-a", b: "lead-b", o: "lead-o" } as const;
const scopeOf = (lead: string): McpInvocationScope => ({
  environmentId: EnvironmentId.make("fixture"),
  requestNamespace: "fixture",
  issuedAt: 0,
  capabilities: new Set(),
  client: undefined,
  thread: {
    threadId: ThreadId.make(`${lead}-thread`),
    providerSessionId: "fixture",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
});

const head = (id: string, fields: Partial<MemoryItemHead> = {}): MemoryItemHead => ({
  id: KinMemoryItemId.make(id),
  kind: "claim",
  title: `Invented ${id}`,
  status: "open",
  due: null,
  recorded_at: at,
  valid_from: at,
  invalid_at: null,
  superseded_by: null,
  review_by: null,
  source: "kin:chat:owner-chat:message:owner-message",
  said_by: "fixture-owner",
  trust: "owner",
  links: [],
  sensitive: false,
  orgId,
  path: `claims/${id}.md`,
  ...fields,
});
// Read by the mocks below; `setup` resets it at the top of every test.
const state: {
  items: ReadonlyArray<MemoryItem>;
  /** Runs once, right after the next load of items with their bodies. */
  afterLoad: (() => void) | undefined;
  stage: (wakeupId: string, content?: string) => Effect.Effect<void>;
  /** Cited messages besides the member's own in her direct chat. */
  sources: ReadonlyArray<
    readonly [
      string,
      { readonly saidBy: string; readonly trust: "member" | "owner"; readonly source: string },
    ]
  >;
} = { items: [], afterLoad: undefined, stage: () => Effect.void, sources: [] };
const loaded = () => {
  const items = state.items;
  const after = state.afterLoad;
  state.afterLoad = undefined;
  after?.();
  return items;
};
const pick = (id: string, admit?: (item: MemoryItem) => boolean) =>
  Effect.gen(function* () {
    const matches = loaded().filter((item) => item.head.id === id && (admit?.(item) ?? true));
    if (matches[0] === undefined) return yield* new Memory.MemoryNotFound({ orgId, id });
    if (matches.length > 1) return yield* new Memory.MemoryDuplicateId({ orgId, id });
    return matches[0];
  });
const memory = Layer.mock(Memory.Memory)({
  items: () => Effect.sync(loaded),
  query: () => Effect.sync(() => state.items.map((item) => ({ ...item.head, duplicate: false }))),
  readItem: (_org, id, _view, admit) => pick(id, admit),
  readItemQuietly: (_org, id) => pick(id),
});
const identity = Layer.mock(KinIdentity)({
  owner: { _tag: "person", orgId, personId: ownerId },
  isAgentThread: () => true,
  isLeadThread: () => true,
  resolveAgent: (scope) =>
    Effect.succeed({
      _tag: "agent" as const,
      orgId,
      agentId: KinAgentId.make(scope.thread!.threadId.replace(/-thread$/, "")),
      ownerPersonId: ownerId,
      threadId: scope.thread!.threadId,
    }),
});
const writer = Layer.mock(Writer.MemoryWriter)({
  stage: (_org, wakeupId, change) => Effect.suspend(() => state.stage(wakeupId, change.content)),
});
const decodeWrite = Schema.decodeUnknownEffect(Lead.WriteInput);
const decodeDefer = Schema.decodeEffect(Lead.DeferInput);
const decodeSchedule = Schema.decodeEffect(Lead.ScheduleInput);
const withTeamMemory = (env: Record<string, string>) =>
  Lead.layer.pipe(
    Layer.provide(recordingSchedules([], [])),
    Layer.provide(memory),
    Layer.provide(identity),
    Layer.provide(writer),
    Layer.provide(
      Layer.mock(Writer.MemoryWriterAuthority)({
        resolve: (_org, wakeupId) =>
          Effect.succeed({
            orgId,
            agentId: KinAgentId.make(wakeupId.replace(/^wake-/, "")),
            level: "L1",
            wakeupId,
            startedAt: at,
            timeZone: "UTC",
            eventIds: [],
            sources: new Map([
              [
                "member-said",
                {
                  saidBy: "fixture-member",
                  trust: "member",
                  source: "kin:chat:member-direct:message:member-message",
                },
              ],
              ...state.sources,
            ]),
          }),
      }),
    ),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(KinChatRepository.layer),
    Layer.provideMerge(Layer.provideMerge(KinPersistence.layer, Sqlite.layerMemory)),
    Layer.merge(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
  );
const layer = withTeamMemory({ KIN_TEAM_MEMORY: "on" });

/** Leads a and b answer a teammate in a group; lead o answers a routine in its owner's chat. */
const setup = Effect.gen(function* () {
  state.items = [];
  state.afterLoad = undefined;
  state.stage = () => Effect.void;
  state.sources = [];
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO kin_orgs (org_id, name, created_at) VALUES (${orgId}, 'Fixture', ${at})`;
  yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at) VALUES
    (${ownerId}, ${orgId}, 'fixture-owner', 'Owner', ${at}),
    ('fixture-member', ${orgId}, 'fixture-member', 'Member', ${at})`;
  yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, last_seq, created_at, direct_key) VALUES
    ('group-chat', ${orgId}, 'team_group', 0, ${at}, NULL),
    ('owner-chat', ${orgId}, 'direct', 0, ${at}, 'owner-direct')`;
  yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at) VALUES
    ('member-in-group', ${orgId}, 'group-chat', 'person', 'fixture-member', 'member', ${at}),
    ('owner-in-group', ${orgId}, 'group-chat', 'person', ${ownerId}, 'owner', ${at}),
    ('owner-in-direct', ${orgId}, 'owner-chat', 'person', ${ownerId}, 'owner', ${at})`;
  for (const [index, lead] of Object.values(leads).entries()) {
    const shared = lead !== leads.o;
    yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at)
      VALUES (${lead}, ${orgId}, ${lead}, 'lead', ${ownerId}, ${at})`;
    yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level, level_since, thread_id, models_json, worker_projects_json, owner_chat_id)
      VALUES (${lead}, ${orgId}, ${lead}, 'L1', 0, ${`${lead}-thread`}, '{}', '[]', 'owner-chat')`;
    yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, thread_id, run_id, model, started_at, status, event_ids, audience)
      VALUES (${`wake-${lead}`}, ${orgId}, ${lead}, ${`${lead}-thread`}, ${`run-${lead}`}, 'fixture', 0, 'running',
        ${JSON.stringify([`event-${lead}`])}, ${shared ? "shared" : "owner_only"})`;
    const event = shared
      ? {
          _tag: "chat.message",
          chatId: "group-chat",
          messageId: `message-${lead}`,
          provenance: { _tag: "human", personId: "fixture-member", memberId: "member-in-group" },
        }
      : { _tag: "routine", routine: "morning_brief", provenance: { _tag: "system" } };
    yield* sql`INSERT INTO kin_events (event_id, org_id, agent_id, tag, priority, json, received_at, queued_at, state, wakeup_id)
      VALUES (${`event-${lead}`}, ${orgId}, ${lead}, ${event._tag}, 'P0',
        ${JSON.stringify({ ...event, orgId, agentId: lead, eventId: `event-${lead}`, receivedAt: at, dedupeKey: null })},
        0, 0, 'claimed', ${`wake-${lead}`})`;
    // Lead o's turn also carries a message of the owner's own, in his direct chat.
    if (!shared) {
      yield* sql`INSERT INTO kin_events (event_id, org_id, agent_id, tag, priority, json, received_at, queued_at, state, wakeup_id)
        VALUES ('owner-said', ${orgId}, ${lead}, 'chat.message', 'P0',
          ${JSON.stringify({
            _tag: "chat.message",
            chatId: "owner-chat",
            messageId: "owner-message",
            provenance: { _tag: "human", personId: ownerId, memberId: "owner-in-direct" },
            orgId,
            agentId: lead,
            eventId: "owner-said",
            receivedAt: at,
            dedupeKey: null,
          })}, 0, 0, 'claimed', ${`wake-${lead}`})`;
      yield* sql`INSERT INTO kin_messages (message_id, org_id, chat_id, seq, author_kind, author_person_id,
          author_member_id, author_role, kind, body, mentions_json, status, created_at)
        VALUES ('owner-message', ${orgId}, 'owner-chat', 1, 'human', ${ownerId},
          'owner-in-direct', 'owner', 'text', 'Invented: the team can know it', '[]', 'posted', ${at})`;
    }
    if (shared)
      yield* sql`INSERT INTO kin_messages (message_id, org_id, chat_id, seq, author_kind, author_person_id,
          author_member_id, author_role, kind, body, mentions_json, status, created_at)
        VALUES (${`message-${lead}`}, ${orgId}, 'group-chat', ${index + 1}, 'human', 'fixture-member',
          'member-in-group', 'member', 'text', 'Invented teammate note', '[]', 'posted', ${at})`;
  }
});
const body = "Invented team body.\n";
// The team may know this note; its other front matter holds words a teammate must never see.
const teamNote: MemoryItem = {
  head: head("team-note", {
    owner: "Invented-private-owner-zq",
    source: "kin:chat:private-chat:message:private-zq",
  }),
  body,
};
const authorised = (item: MemoryItem) =>
  authorise(orgId, item.head.id, fingerprint(item), "owner_setting");
const write = (lead: string, id: string) =>
  decodeWrite({
    op: "create",
    sourceEventId: `event-${lead}`,
    item: {
      id,
      kind: "claim",
      title: `Invented ${id}`,
      body: "Invented: the launch moved a week",
      status: "open",
      due: null,
      recorded_at: at,
      valid_from: at,
      invalid_at: null,
      superseded_by: null,
      source: "forged",
      said_by: "forged",
      trust: "owner",
      links: [],
      sensitive: false,
    },
  }).pipe(Effect.flatMap((input) => Lead.LeadMemory.use((lm) => lm.write(scopeOf(lead), input))));
const teammateWrites = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [used] = yield* sql<{ writes: number }>`SELECT COUNT(*) AS writes
    FROM kin_memory_shared_writes WHERE org_id = ${orgId} AND person_id = 'fixture-member'`;
  return used?.writes;
});

// Review of 9de4e8d197: a dream's private words in `owner`, which the fingerprint skipped,
// reached a shared memory_read along with the item's path and source.
it.effect("a shared read returns only the item's shared projection", () =>
  Effect.gen(function* () {
    yield* setup;
    state.items = [teamNote];
    yield* authorised(teamNote);
    const read = yield* (yield* Lead.LeadMemory).read(scopeOf(leads.a), {
      id: KinMemoryItemId.make("team-note"),
    });
    assert.deepStrictEqual(read, {
      item: {
        id: KinMemoryItemId.make("team-note"),
        kind: "claim",
        title: "Invented team-note",
        links: [],
        body,
      },
    });
    for (const hidden of ["private", "claims/team-note.md", "fixture-owner"])
      assert.notInclude(JSON.stringify(read), hidden);
    const found = yield* (yield* Lead.LeadMemory).search(scopeOf(leads.a), {});
    assert.deepStrictEqual(found, [
      {
        id: KinMemoryItemId.make("team-note"),
        kind: "claim",
        title: "Invented team-note",
        links: [],
        duplicate: false,
      },
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect("with team memory off, a shared turn reads nothing and saves nothing", () =>
  Effect.gen(function* () {
    yield* setup;
    state.items = [teamNote];
    yield* authorised(teamNote);
    let staged = 0;
    state.stage = () =>
      Effect.sync(() => {
        staged += 1;
      });
    const service = yield* Lead.LeadMemory;
    assert.deepStrictEqual(yield* reaching(orgId, "shared", [teamNote]), []);
    assert.deepStrictEqual(yield* service.search(scopeOf(leads.a), {}), []);
    const read = yield* service.read(scopeOf(leads.a), { id: teamNote.head.id }).pipe(Effect.flip);
    assert.strictEqual(read.reason, "not_found");
    const refused = yield* write(leads.a, "new-claim").pipe(Effect.flip);
    assert.strictEqual(refused.message, SHARED_REFUSAL);
    const journal = yield* service
      .journal(scopeOf(leads.a), { saw: ["Invented sight"], did: [] })
      .pipe(Effect.flip);
    assert.strictEqual(journal.message, SHARED_REFUSAL);
    assert.deepStrictEqual([staged, yield* teammateWrites], [0, 0]);
    // The owner's own turns are as before.
    assert.isTrue("head" in (yield* service.read(scopeOf(leads.o), { id: teamNote.head.id })));
  }).pipe(Effect.provide(withTeamMemory({}))),
);

// The owner's switch in Settings → Memory outranks the host's value, and either way an item kept
// to the owner never reaches a teammate's turn.
it.effect.each([{}, { KIN_TEAM_MEMORY: "on" }])(
  "the owner's switch decides team memory from the next turn: host %j",
  (env) =>
    Effect.gen(function* () {
      yield* setup;
      const privateNote: MemoryItem = { head: head("private-note"), body: "Invented secret.\n" };
      state.items = [teamNote, privateNote];
      yield* authorised(teamNote);
      const service = yield* Lead.LeadMemory;
      const teammateSees = Effect.gen(function* () {
        const found = yield* service.search(scopeOf(leads.a), {});
        const hidden = yield* service
          .read(scopeOf(leads.a), { id: privateNote.head.id })
          .pipe(Effect.flip);
        assert.strictEqual(hidden.reason, "not_found");
        assert.deepStrictEqual(yield* reaching(orgId, "shared", [privateNote]), []);
        return found.map((item) => item.id);
      });
      assert.deepStrictEqual(yield* teammateSees, "KIN_TEAM_MEMORY" in env ? ["team-note"] : []);
      yield* setTeamMemory(orgId, true, ownerId);
      assert.deepStrictEqual(yield* teammateSees, ["team-note"]);
      yield* setTeamMemory(orgId, false, ownerId);
      assert.deepStrictEqual(yield* teammateSees, []);
      const refused = yield* write(leads.a, "new-claim").pipe(Effect.flip);
      assert.strictEqual(refused.message, SHARED_REFUSAL);
    }).pipe(Effect.provide(withTeamMemory(env))),
);

// Review of e1460657a0: shared reads also returned flags derived from `review_by` and
// `invalid_at`, and shared search filtered on review dates; neither is in the projection.
it.effect("a shared result holds exactly the projection's keys, nothing derived", () =>
  Effect.gen(function* () {
    yield* setup;
    const full: MemoryItem = {
      head: head("full-note", {
        what: "Invented what",
        links: ["Invented link"],
        review_by: "1969-01-01",
        shared_from: {
          person: KinPersonId.make("fixture-member"),
          chat: KinChatId.make("group-chat"),
          name: "Member",
          chat_name: "Invented room",
        },
      }),
      body,
    };
    state.items = [full];
    yield* authorised(full);
    const service = yield* Lead.LeadMemory;
    const read = yield* service.read(scopeOf(leads.a), { id: KinMemoryItemId.make("full-note") });
    assert.sameMembers(Object.keys(read), ["item"]);
    assert.sameMembers(
      Object.keys("item" in read ? read.item : {}),
      Object.keys(SharedItem.fields),
    );
    const found = yield* service.search(scopeOf(leads.a), {});
    assert.sameMembers(Object.keys(found[0] ?? {}), [
      ...Object.keys(SharedHead.fields),
      "duplicate",
    ]);
    const filtered = yield* service
      .search(scopeOf(leads.a), { reviewOverdue: true })
      .pipe(Effect.flip);
    assert.include(filtered.message, "only by kind or linksTo");
    // The owner's own turns keep them.
    const owners = yield* service.read(scopeOf(leads.o), { id: KinMemoryItemId.make("full-note") });
    assert.isTrue("head" in owners && owners.reviewOverdue);
  }).pipe(Effect.provide(layer)),
);

// Review of e1460657a0: an item an owner's turn invalidated stayed team-readable, old words and all.
it.effect("what is no longer true or was replaced reaches no shared turn", () =>
  Effect.gen(function* () {
    yield* setup;
    const stale = [
      { head: head("invalid-note", { invalid_at: at }), body },
      { head: head("replaced-note", { superseded_by: KinMemoryItemId.make("newer-note") }), body },
    ];
    state.items = stale;
    for (const item of stale) yield* authorised(item);
    const service = yield* Lead.LeadMemory;
    assert.deepStrictEqual(yield* service.search(scopeOf(leads.a), {}), []);
    for (const { head } of stale) {
      const read = yield* service.read(scopeOf(leads.a), { id: head.id }).pipe(Effect.flip);
      assert.strictEqual(read.reason, "not_found");
      assert.isTrue("head" in (yield* service.read(scopeOf(leads.o), { id: head.id })));
    }
  }).pipe(Effect.provide(layer)),
);

// Review of 9de4e8d197: the shared read checked one snapshot and returned the next.
it.effect("a shared read returns the very item it checked, not a newer one", () =>
  Effect.gen(function* () {
    yield* setup;
    state.items = [teamNote];
    yield* authorised(teamNote);
    // The pin advances to a rewording the owner never let the team know, right after the turn
    // loads what it checks.
    state.afterLoad = () => {
      state.items = [{ ...teamNote, body: "Invented-private-reworded-zq\n" }];
    };
    const read = yield* (yield* Lead.LeadMemory)
      .read(scopeOf(leads.a), { id: KinMemoryItemId.make("team-note") })
      .pipe(Effect.result);
    assert.notInclude(JSON.stringify(read), "Invented-private-reworded-zq");
    // At the new pin, the rewording reads as not found.
    const after = yield* (yield* Lead.LeadMemory)
      .read(scopeOf(leads.a), { id: KinMemoryItemId.make("team-note") })
      .pipe(Effect.flip);
    assert.strictEqual(after.reason, "not_found");
  }).pipe(Effect.provide(layer)),
);

// Review of 9de4e8d197: a sensitive file sharing a readable item's id made the shared read fail.
it.effect(
  "a hidden duplicate changes nothing a shared turn sees, and still fails the owner's",
  () =>
    Effect.gen(function* () {
      yield* setup;
      const hidden = {
        head: head("team-note", { path: "claims/team-note-private.md", sensitive: true }),
        body: "Invented-private-duplicate-zq\n",
      };
      state.items = [teamNote, hidden];
      yield* authorised(teamNote);
      const service = yield* Lead.LeadMemory;
      const found = yield* service.search(scopeOf(leads.a), {});
      assert.deepStrictEqual(
        found.map((item) => [item.id, item.duplicate]),
        [["team-note", false]],
      );
      const read = yield* service.read(scopeOf(leads.a), { id: KinMemoryItemId.make("team-note") });
      assert.strictEqual("item" in read ? read.item.body : undefined, body);
      assert.notInclude(JSON.stringify(read), "duplicate");
      const owners = yield* service
        .read(scopeOf(leads.o), { id: KinMemoryItemId.make("team-note") })
        .pipe(Effect.flip);
      assert.strictEqual(owners.reason, "unavailable");
    }).pipe(Effect.provide(layer)),
);

// Review of 9de4e8d197: the cap is per person but the lock per lead, so two leads both took
// the twentieth place.
it.effect("two leads can't both take a teammate's last write of the day", () =>
  Effect.gen(function* () {
    yield* setup;
    const sql = yield* SqlClient.SqlClient;
    for (let index = 0; index < 19; index++)
      yield* sql`INSERT INTO kin_memory_shared_writes (org_id, wakeup_id, item_id, person_id, bytes, written_at)
        VALUES (${orgId}, 'earlier-wakeup', ${`earlier-${index}`}, 'fixture-member', 10, 0)`;
    const staging = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    state.stage = (wakeupId) =>
      wakeupId === `wake-${leads.a}`
        ? Deferred.succeed(staging, undefined).pipe(Effect.andThen(Deferred.await(release)))
        : Effect.void;
    // Lead a has admitted its write and is staging it when lead b's arrives.
    const first = yield* Effect.forkChild(write(leads.a, "a-claim"));
    yield* Deferred.await(staging);
    const second = yield* write(leads.b, "b-claim").pipe(Effect.flip);
    yield* Deferred.succeed(release, undefined);
    assert.deepStrictEqual(yield* Fiber.join(first), { itemId: "a-claim" });
    assert.include(second.message, "as much as can be saved from one person's messages today");
    assert.strictEqual(yield* teammateWrites, 20);
  }).pipe(Effect.provide(layer)),
);

// Review of 8c8ee76d04: commit time can't tell when this host adopted a rewording, so the owner's
// "the team can know it" in chat now only asks; his yes on the Memory screen decides.
it.effect(
  "the owner's word in chat only suggests letting the team know, at the words read now",
  () =>
    Effect.gen(function* () {
      yield* setup;
      const sql = yield* SqlClient.SqlClient;
      const note: MemoryItem = { head: head("owner-note", { sensitive: true }), body };
      state.items = [note];
      assert.deepStrictEqual(
        yield* (yield* Lead.LeadMemory).label(scopeOf(leads.o), {
          itemIds: [KinMemoryItemId.make("owner-note")],
          sensitive: false,
          sourceEventId: "owner-said",
        }),
        { itemIds: [KinMemoryItemId.make("owner-note")], note: Lead.AWAITING_OWNER },
      );
      assert.deepStrictEqual(
        yield* sql`SELECT item_id, shared_content, suggested_content,
          suggested_at IS NOT NULL AS suggested
        FROM kin_memory_labels WHERE org_id = ${orgId}`,
        [
          {
            item_id: "owner-note",
            shared_content: null,
            suggested_content: fingerprint(note),
            suggested: 1,
          },
        ],
      );
    }).pipe(Effect.provide(layer)),
);

// Review of e1460657a0: only a typed staging failure gave the place back.
it.effect("a stage that crashes or is cancelled gives the teammate's place back", () =>
  Effect.gen(function* () {
    yield* setup;
    state.stage = () => Effect.die("Invented crash");
    assert.isTrue(Exit.hasDies(yield* Effect.exit(write(leads.a, "a-claim"))));
    assert.strictEqual(yield* teammateWrites, 0);
    const staging = yield* Deferred.make<void>();
    state.stage = () => Deferred.succeed(staging, undefined).pipe(Effect.andThen(Effect.never));
    const cancelled = yield* Effect.forkChild(write(leads.b, "b-claim"));
    yield* Deferred.await(staging);
    yield* Fiber.interrupt(cancelled);
    assert.strictEqual(yield* teammateWrites, 0);
  }).pipe(Effect.provide(layer)),
);

it.effect("a teammate's turn sets their own reminder, in their own chat, and nothing more", () =>
  Effect.gen(function* () {
    yield* setup;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, last_seq, created_at, direct_key)
      VALUES ('member-direct', ${orgId}, 'direct', 0, ${at}, ${`fixture-member:${leads.a}`})`;
    yield* sql`INSERT INTO kin_events (event_id, org_id, agent_id, tag, priority, json, received_at, queued_at, state, wakeup_id)
      VALUES ('member-said', ${orgId}, ${leads.a}, 'chat.message', 'P0',
        ${JSON.stringify({
          _tag: "chat.message",
          chatId: "member-direct",
          messageId: "member-message",
          provenance: { _tag: "human", personId: "fixture-member", memberId: "member-in-direct" },
          orgId,
          agentId: leads.a,
          eventId: "member-said",
          receivedAt: at,
          dedupeKey: null,
        })}, 0, 0, 'claimed', ${`wake-${leads.a}`})`;
    const staged: Array<string> = [];
    state.stage = (wakeupId) => Effect.sync(() => void staged.push(wakeupId));
    const service = yield* Lead.LeadMemory;
    const defer = (fields: Partial<typeof Lead.DeferInput.Encoded>) =>
      decodeDefer({
        what: "Invented: send the mockups",
        due: "2026-11-20T10:00:00+00:00",
        onDue: "remind",
        chatId: "member-direct",
        sourceEventId: "member-said",
        ...fields,
      }).pipe(Effect.flatMap((input) => service.defer(scopeOf(leads.a), input)));
    assert.isString((yield* defer({})).itemId);
    assert.deepStrictEqual(staged, [`wake-${leads.a}`]);
    const others: ReadonlyArray<Partial<typeof Lead.DeferInput.Encoded>> = [
      { chatId: "owner-chat" },
      { onDue: "start" },
    ];
    for (const other of others) {
      const refused = yield* defer({ ...other, what: `Invented ${JSON.stringify(other)}` }).pipe(
        Effect.flip,
      );
      assert.strictEqual(refused.message, SHARED_REFUSAL, JSON.stringify(other));
    }
    assert.lengthOf(staged, 1);

    // Moving or cancelling: only a reminder of hers, set in this same chat with this agent.
    yield* sql`INSERT INTO kin_events (event_id, org_id, agent_id, tag, priority, json, received_at, queued_at, state, wakeup_id)
      VALUES ('earlier', ${orgId}, ${leads.a}, 'chat.message', 'P0', '{}', 0, 0, 'done', NULL)`;
    const reminder = (id: string, fields: Partial<MemoryItemHead> = {}): MemoryItem => ({
      head: head(id, {
        kind: "deferral",
        due: "2026-11-19T10:00:00+00:00",
        on_due: "remind",
        chat: KinChatId.make("member-direct"),
        source_event: KinEventId.make("earlier"),
        said_by: "fixture-member",
        trust: "member",
        source: "kin:chat:member-direct:message:earlier-message",
        path: `deferrals/${id}.md`,
        ...fields,
      }),
      body,
    });
    state.items = [
      reminder("def-hers"),
      reminder("def-hers-too"),
      reminder("def-owners", { said_by: "fixture-owner", trust: "owner" }),
      reminder("def-someone-elses", { said_by: "fixture-other" }),
      reminder("def-elsewhere", { chat: KinChatId.make("group-chat") }),
      reminder("def-starts", { on_due: "start" }),
      reminder("def-cancelled", { status: "cancelled" }),
      reminder("def-unarmed"),
      reminder("def-reminded"),
    ];
    // A due run's state says what a cancel can still stop: armed, or already reminded.
    const run = (itemId: string, runState: string) =>
      sql`INSERT INTO kin_deferral_runs (org_id, item_id, state, due_at, on_due, snapshot_json, updated_at)
        VALUES (${orgId}, ${itemId}, ${runState}, ${Date.parse("2026-11-19T10:00:00Z")}, 'remind', '{}', 0)`;
    yield* run("def-hers-too", "armed");
    yield* run("def-reminded", "reminded");
    const cancel = (itemId: string) =>
      service.cancel(scopeOf(leads.a), {
        itemId: KinMemoryItemId.make(itemId),
        sourceEventId: "member-said",
      });
    assert.isString((yield* defer({ what: "Invented: moved", replaces: "def-hers" })).itemId);
    const cancelled = {
      title: "Invented def-hers-too",
      due: "2026-11-19T10:00:00+00:00",
    };
    assert.deepStrictEqual(yield* cancel("def-hers-too"), {
      itemId: KinMemoryItemId.make("def-hers-too"),
      outcome: "stopped",
      ...cancelled,
      note: "Stopped: it doesn't run.",
    });
    const stoppedRun = yield* sql<{ state: string }>`SELECT state FROM kin_deferral_runs
      WHERE org_id = ${orgId} AND item_id = 'def-hers-too'`;
    assert.deepStrictEqual(stoppedRun, [{ state: "undone" }]);
    // One she cancelled before: cancelling it again says what it was and stages nothing.
    assert.deepStrictEqual(yield* cancel("def-cancelled"), {
      itemId: KinMemoryItemId.make("def-cancelled"),
      outcome: "stopped",
      title: "Invented def-cancelled",
      due: cancelled.due,
      note: "Stopped: it doesn't run.",
    });
    // Not armed yet: cancelled before anything could run.
    assert.deepStrictEqual(yield* cancel("def-unarmed"), {
      itemId: KinMemoryItemId.make("def-unarmed"),
      outcome: "not_armed",
      title: "Invented def-unarmed",
      due: cancelled.due,
      note: "Cancelled: nothing had been armed yet.",
    });
    // Its reminder already went out: not stopped, said so, and nothing staged.
    assert.deepStrictEqual(yield* cancel("def-reminded"), {
      itemId: KinMemoryItemId.make("def-reminded"),
      outcome: "handed_off",
      handedOff: "reminder",
      title: "Invented def-reminded",
      due: cancelled.due,
      note: "Not stopped: its due run already handed off its reminder.",
    });
    // Replacing takes only an open one: an already cancelled one is refused, and stages nothing.
    assert.strictEqual(
      (yield* defer({ what: "Invented: moved again", replaces: "def-cancelled" }).pipe(Effect.flip))
        .message,
      "def-cancelled is already cancelled.",
    );
    for (const other of ["def-owners", "def-someone-elses", "def-elsewhere", "def-starts"]) {
      const moved = yield* defer({ what: `Invented ${other}`, replaces: other }).pipe(Effect.flip);
      assert.strictEqual(moved.message, SHARED_REFUSAL, other);
      assert.strictEqual((yield* Effect.flip(cancel(other))).message, SHARED_REFUSAL, other);
    }
    // Her replacement and her two cancels, nothing for anyone else.
    assert.lengthOf(staged, 5);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "on the owner's word in his own chat, an agent drops or moves another agent's reminder for him",
  () =>
    Effect.gen(function* () {
      yield* setup;
      const sql = yield* SqlClient.SqlClient;
      const finance = "lead-f";
      yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, access, created_at) VALUES
      ('fixture-coowner', ${orgId}, 'fixture-coowner', 'Coowner', 'co_owner', ${at}),
      ('fixture-stranger', ${orgId}, 'fixture-stranger', 'Stranger', NULL, ${at})`;
      yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, last_seq, created_at, direct_key) VALUES
      ('fin-chat', ${orgId}, 'direct', 0, ${at}, 'fin-direct'),
      ('member-fin', ${orgId}, 'direct', 0, ${at}, ${`fixture-member:${finance}`}),
      ('stranger-chat', ${orgId}, 'direct', 0, ${at}, 'stranger-direct')`;
      yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at) VALUES
      ('owner-in-fin', ${orgId}, 'fin-chat', 'person', ${ownerId}, 'owner', ${at}),
      ('member-in-fin', ${orgId}, 'member-fin', 'person', 'fixture-member', 'member', ${at})`;
      for (const [agent, owner, chat] of [
        [finance, ownerId, "fin-chat"],
        ["lead-x", "fixture-stranger", "stranger-chat"],
      ] as const) {
        yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at)
        VALUES (${agent}, ${orgId}, ${agent}, 'lead', ${owner}, ${at})`;
        yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level, level_since, thread_id, models_json, worker_projects_json, owner_chat_id)
        VALUES (${agent}, ${orgId}, ${agent}, 'L1', 0, ${`${agent}-thread`}, '{}', '[]', ${chat})`;
        yield* sql`INSERT INTO kin_events (event_id, org_id, agent_id, tag, priority, json, received_at, queued_at, state, wakeup_id)
        VALUES (${`set-by-${agent}`}, ${orgId}, ${agent}, 'chat.message', 'P0', '{}', 0, 0, 'done', NULL)`;
      }
      state.sources = [
        [
          "owner-said",
          {
            saidBy: "fixture-owner",
            trust: "owner",
            source: "kin:chat:owner-chat:message:owner-message",
          },
        ],
      ];
      const staged: Array<string> = [];
      state.stage = (wakeupId) => Effect.sync(() => void staged.push(wakeupId));
      const reminder = (id: string, fields: Partial<MemoryItemHead> = {}): MemoryItem => ({
        head: head(id, {
          kind: "deferral",
          due: "2026-11-19T10:00:00+00:00",
          on_due: "remind",
          chat: KinChatId.make("fin-chat"),
          source_event: KinEventId.make(`set-by-${finance}`),
          sensitive: true,
          path: `deferrals/${id}.md`,
          ...fields,
        }),
        body,
      });
      const { source_event: _none, ...orphan } = reminder("def-orphan").head;
      state.items = [
        reminder("def-drop"),
        reminder("def-move"),
        reminder("def-quiet"),
        reminder("def-coowners", { said_by: "fixture-coowner" }),
        reminder("def-teammates", {
          chat: KinChatId.make("member-fin"),
          said_by: "fixture-member",
          trust: "member",
        }),
        reminder("def-group", { chat: KinChatId.make("group-chat"), for_chat: true }),
        reminder("def-strangers", {
          chat: KinChatId.make("stranger-chat"),
          source_event: KinEventId.make("set-by-lead-x"),
        }),
        reminder("def-routine", { every: { at: "09:00", days: [1] } }),
        { head: orphan, body },
        reminder("def-mine", {
          chat: KinChatId.make("owner-chat"),
          source_event: KinEventId.make(`event-${leads.o}`),
        }),
        reminder("def-fail"),
        // Its notice quotes the first 120 graphemes: the cut falls just after a two-part emoji.
        reminder("def-sched", { title: `${"Invented ".padEnd(119, "x")}👍🏽 and the rest` }),
      ];
      yield* sql`INSERT INTO kin_deferral_runs (org_id, item_id, state, due_at, on_due, snapshot_json, updated_at)
      VALUES (${orgId}, 'def-drop', 'armed', ${Date.parse("2026-11-19T10:00:00Z")}, 'remind', '{}', 0)`;
      const service = yield* Lead.LeadMemory;
      const cancel = (lead: string, itemId: string, sourceEventId = "owner-said") =>
        service.cancel(scopeOf(lead), { itemId: KinMemoryItemId.make(itemId), sourceEventId });
      const move = (itemId: string) =>
        decodeDefer({
          what: "Invented: check the payment on Monday",
          due: "2026-11-23T10:00:00+00:00",
          onDue: "remind",
          chatId: "owner-chat",
          sourceEventId: "owner-said",
          replaces: itemId,
        }).pipe(Effect.flatMap((input) => service.defer(scopeOf(leads.o), input)));
      // Kin's notices never ring a phone.
      const told = sql<{ body: string }>`SELECT body FROM kin_messages
      WHERE org_id = ${orgId} AND chat_id = 'fin-chat' AND silent = 1 ORDER BY seq`;
      const notMine =
        "Only the agent that set it up can cancel or replace it, from the chat it was set up in or the owner's direct chat.";
      const rewrite = (itemId: string, change: Partial<MemoryItemHead>, op = "update") => {
        const item = state.items.find((entry) => entry.head.id === itemId)!;
        const {
          orgId: _org,
          path: _path,
          source_event: _event,
          sensitive: _s,
          ...fields
        } = item.head;
        return decodeWrite({
          op,
          sourceEventId: "owner-said",
          item: { ...fields, ...change, body: item.body, sensitive: true },
        }).pipe(Effect.flatMap((input) => service.write(scopeOf(leads.o), input)));
      };
      const routine = (sourceEventId: string) =>
        decodeSchedule({
          what: "Invented: check the payments each Monday",
          at: "09:00",
          days: [1],
          chatId: KinChatId.make("owner-chat"),
          sourceEventId,
          replaces: KinMemoryItemId.make("def-sched"),
        }).pipe(Effect.flatMap((input) => service.schedule(scopeOf(leads.o), input)));

      // The owner's search in his own turn names whose each reminder is.
      const found = yield* service.search(scopeOf(leads.o), { kind: "deferral" });
      assert.deepInclude(found[0], { id: KinMemoryItemId.make("def-drop"), agent: finance });

      // Not after outside text, whether read in this turn (the outside refusal comes first) or
      // followed from another.
      yield* sql`INSERT INTO kin_wakeup_outside_reads (org_id, wakeup_id, read_at, source)
      VALUES (${orgId}, ${`wake-${leads.o}`}, 0, 'mail:invented')`;
      assert.strictEqual(
        (yield* Effect.flip(cancel(leads.o, "def-drop"))).message,
        OUTSIDE_REFUSAL,
      );
      yield* sql`DELETE FROM kin_wakeup_outside_reads WHERE org_id = ${orgId}`;
      yield* sql`INSERT INTO kin_event_outside (org_id, event_id, outside_from)
      VALUES (${orgId}, ${`follows:wake-${leads.o}`}, 'mail:invented')`;
      assert.strictEqual((yield* Effect.flip(cancel(leads.o, "def-drop"))).message, notMine);
      yield* sql`DELETE FROM kin_event_outside WHERE org_id = ${orgId}`;
      // Not in a wake nobody started: the routine's own event is no one's word.
      assert.strictEqual(
        (yield* Effect.flip(cancel(leads.o, "def-drop", `event-${leads.o}`))).message,
        notMine,
      );
      // Not from a teammate's chat, nor in a turn a member reads.
      for (const lead of [leads.a, leads.b])
        assert.strictEqual(
          (yield* Effect.flip(cancel(lead, "def-drop", `event-${lead}`))).message,
          SHARED_REFUSAL,
        );
      // Not someone else's (a co-owner's own, a teammate's, a group's, another owner's agent's), a
      // routine, or one with no maker.
      for (const itemId of [
        "def-coowners",
        "def-teammates",
        "def-group",
        "def-strangers",
        "def-routine",
        "def-orphan",
      ]) {
        assert.strictEqual((yield* Effect.flip(cancel(leads.o, itemId))).message, notMine, itemId);
        assert.strictEqual((yield* Effect.flip(move(itemId))).message, notMine, itemId);
      }
      // Only his own typed words in this chat: not Kin's private copy of his group words, a
      // message he withdrew, or one his coding agent sent through its key.
      yield* sql`INSERT INTO kin_handoffs (org_id, message_id, from_agent_id, to_agent_id, event_id,
          created_at)
        VALUES (${orgId}, 'private:group-message', ${leads.a}, ${leads.o}, 'private:group-message', 0)`;
      for (const [index, [cited, clientId, status]] of [
        ["copied-said", "send:private:group-message", "posted"],
        ["withdrawn-said", null, "deleted"],
        ["key-said", "send:key:session:request", "posted"],
      ].entries()) {
        yield* sql`INSERT INTO kin_messages (message_id, org_id, chat_id, seq, author_kind,
            author_person_id, author_member_id, author_role, kind, body, mentions_json, status,
            created_at, client_message_id)
          VALUES (${cited}, ${orgId}, 'owner-chat', ${index + 2}, 'human', ${ownerId},
            'owner-in-direct', 'owner', 'text', 'Invented: drop it', '[]', ${status}, ${at},
            ${clientId})`;
        yield* sql`INSERT INTO kin_events (event_id, org_id, agent_id, tag, priority, json, received_at, queued_at, state, wakeup_id)
          VALUES (${cited}, ${orgId}, ${leads.o}, 'chat.message', 'P0', ${JSON.stringify({
            _tag: "chat.message",
            chatId: "owner-chat",
            messageId: cited,
            provenance: { _tag: "human", personId: ownerId, memberId: "owner-in-direct" },
            orgId,
            agentId: leads.o,
            eventId: cited,
            receivedAt: at,
            dedupeKey: null,
          })}, 0, 0, 'claimed', ${`wake-${leads.o}`})`;
        state.sources = [...state.sources, [cited!, state.sources[0]![1]]];
        assert.strictEqual(
          (yield* Effect.flip(cancel(leads.o, "def-drop", cited!))).message,
          notMine,
        );
      }
      // Nor through memory_write, on his word or not: marked cancelled or done, or invalidated.
      for (const [change, op] of [
        [{ status: "cancelled" }, "update"],
        [{ status: "done" }, "update"],
        [{ invalid_at: "2026-11-10T00:00:00+00:00" }, "invalidate"],
      ] as const)
        assert.strictEqual(
          (yield* Effect.flip(rewrite("def-drop", change, op))).message,
          "Another agent's reminder: use kin_cancel, which works on the owner's word in their own chat with you.",
        );
      // Nor a routine in its place without his own typed word.
      assert.strictEqual((yield* Effect.flip(routine("copied-said"))).message, notMine);
      assert.lengthOf(staged, 0);
      assert.lengthOf(yield* told, 0);

      // His own word, in his own chat: dropped and moved, and Finance is told each once. Allowed by
      // decision though this wake-up also holds a routine: his own message is the word.
      assert.include(
        (yield* sql<{ tag: string }>`SELECT tag FROM kin_events WHERE org_id = ${orgId}
          AND wakeup_id = ${`wake-${leads.o}`} ORDER BY event_id`).map((row) => row.tag),
        "routine",
      );
      assert.strictEqual((yield* cancel(leads.o, "def-drop")).outcome, "stopped");
      const run = yield* sql<{ state: string }>`SELECT state FROM kin_deferral_runs
      WHERE org_id = ${orgId} AND item_id = 'def-drop'`;
      assert.deepStrictEqual(run, [{ state: "undone" }]);
      assert.isString((yield* move("def-move")).itemId);
      yield* cancel(leads.o, "def-drop");
      // A replacement that is never stored tells Finance nothing.
      state.stage = (_wakeup, content) =>
        content?.includes("check the payment on Monday") === true
          ? Effect.die("the writer refused it")
          : Effect.void;
      assert.isTrue(Exit.isFailure(yield* Effect.exit(move("def-fail"))));
      state.stage = (wakeupId) => Effect.sync(() => void staged.push(wakeupId));
      // A routine in place of his reminder, on his word: Finance is told once.
      assert.isString((yield* routine("owner-said")).itemId);
      assert.deepStrictEqual(
        (yield* told).map((row) => row.body),
        [
          `${leads.o} cancelled the reminder "Invented def-drop" on Owner's word.`,
          `${leads.o} replaced the reminder "Invented def-move" on Owner's word.`,
          `${leads.o} replaced the reminder "${"Invented ".padEnd(119, "x")}👍🏽…" on Owner's word.`,
        ],
      );
      // memory_write still changes a lead's own reminder, and one with no maker, as before.
      yield* rewrite("def-mine", { status: "done" });
      yield* rewrite("def-orphan", { status: "done" });
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "in a group, a reminder is for the group, or the asker alone; a routine only on an owner-level word",
  () =>
    Effect.gen(function* () {
      yield* setup;
      const sql = yield* SqlClient.SqlClient;
      state.sources = [
        [
          `event-${leads.a}`,
          {
            saidBy: "fixture-member",
            trust: "member",
            source: `kin:chat:group-chat:message:message-${leads.a}`,
          },
        ],
      ];
      yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at)
        VALUES ('fixture-other', ${orgId}, 'fixture-other', 'Other', ${at})`;
      yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, last_seq, created_at, direct_key)
        VALUES ('member-direct', ${orgId}, 'direct', 0, ${at}, ${`fixture-member:${leads.a}`})`;
      yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at)
        VALUES ('member-in-direct', ${orgId}, 'member-direct', 'person', 'fixture-member', 'member', ${at})`;
      const staged: Array<string> = [];
      state.stage = (_wakeupId, content) => Effect.sync(() => void staged.push(content ?? ""));
      const service = yield* Lead.LeadMemory;
      const defer = (fields: Partial<typeof Lead.DeferInput.Encoded> = {}) =>
        decodeDefer({
          what: "Invented: send the report",
          due: "2026-11-20T10:00:00+00:00",
          onDue: "remind",
          chatId: "group-chat",
          sourceEventId: `event-${leads.a}`,
          ...fields,
        }).pipe(Effect.flatMap((input) => service.defer(scopeOf(leads.a), input)));
      assert.isString((yield* defer()).itemId);
      assert.include(staged[0], "chat: group-chat");
      assert.include(staged[0], "for_chat: true");
      assert.isString((yield* defer({ what: "Invented: mine alone", alone: true })).itemId);
      assert.include(staged[1], "chat: member-direct");
      // Only a reminder: a start from a chat others read stays refused.
      assert.strictEqual(
        (yield* defer({ what: "Invented: start it", onDue: "start" }).pipe(Effect.flip)).message,
        SHARED_REFUSAL,
      );
      // Who may set a routine is unchanged: an owner-level person's own message.
      const routine = yield* decodeSchedule({
        what: "Invented: post what is open here",
        at: "09:00",
        days: [1],
        chatId: KinChatId.make("group-chat"),
        sourceEventId: `event-${leads.a}`,
      }).pipe(
        Effect.flatMap((input) => service.schedule(scopeOf(leads.a), input)),
        Effect.flip,
      );
      assert.strictEqual(
        routine.message,
        "Only the owner's own message can set up a scheduled task. Ask the owner to say what to run and when.",
      );

      // Cancelling the group's: whoever asked, the owner or a co-owner; anyone else is told who.
      yield* sql`INSERT INTO kin_events (event_id, org_id, agent_id, tag, priority, json, received_at, queued_at, state, wakeup_id)
        VALUES ('set-in-group', ${orgId}, ${leads.a}, 'chat.message', 'P0',
          ${JSON.stringify({ chatId: "group-chat" })}, 0, 0, 'done', NULL)`;
      const groups = (id: string, saidBy: string): MemoryItem => ({
        head: head(id, {
          kind: "deferral",
          due: "2026-11-19T10:00:00+00:00",
          on_due: "remind",
          chat: KinChatId.make("group-chat"),
          source_event: KinEventId.make("set-in-group"),
          for_chat: true,
          said_by: saidBy,
          trust: "member",
          source: "kin:chat:group-chat:message:set-message",
          path: `deferrals/${id}.md`,
        }),
        body,
      });
      state.items = [groups("def-hers", "fixture-member"), groups("def-others", "fixture-other")];
      yield* sql`INSERT INTO kin_deferral_runs (org_id, item_id, state, due_at, on_due, snapshot_json, updated_at)
        VALUES (${orgId}, 'def-hers', 'armed', ${Date.parse("2026-11-19T10:00:00Z")}, 'remind', '{}', 0)`;
      const cancel = (itemId: string) =>
        service.cancel(scopeOf(leads.a), {
          itemId: KinMemoryItemId.make(itemId),
          sourceEventId: `event-${leads.a}`,
        });
      assert.strictEqual((yield* cancel("def-hers")).outcome, "stopped");
      assert.strictEqual(
        (yield* Effect.flip(cancel("def-others"))).message,
        "Only Other (who asked for it), the owner or a co-owner can change it.",
      );

      // Nor after one it made itself: a mail it read in this turn.
      yield* sql`INSERT INTO kin_wakeup_outside_reads (org_id, wakeup_id, read_at, source)
        VALUES (${orgId}, ${`wake-${leads.a}`}, 0, 'mail:invented')`;
      assert.strictEqual(
        (yield* defer({ what: "Invented: after reading the mail" }).pipe(Effect.flip)).message,
        OUTSIDE_REFUSAL,
      );
      yield* sql`DELETE FROM kin_wakeup_outside_reads WHERE org_id = ${orgId}`;
      // After an outside read it didn't make, a turn sets nothing for the group.
      yield* sql`INSERT INTO kin_event_outside (org_id, event_id, outside_from)
        VALUES (${orgId}, ${`follows:wake-${leads.a}`}, 'mail:invented')`;
      assert.strictEqual(
        (yield* defer({ what: "Invented: after the mail" }).pipe(Effect.flip)).message,
        OUTSIDE_REFUSAL,
      );
    }).pipe(Effect.provide(layer)),
);
