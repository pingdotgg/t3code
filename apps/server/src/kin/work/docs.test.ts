// Loaded first: the chat and trigger modules import each other.
import "../chat/KinChatService.ts";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  KinAgentId,
  KinChatError,
  KinChatId,
  KinDocsRpcs,
  type KinDocDetail,
  KinMemoryItemId,
  KinMessageId,
  KinOrgId,
  KinPersonId,
  KinRecordKey,
  KinWidgetId,
  ProviderInstanceId,
  ThreadId,
  kinRpcAccess,
} from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { KinAttachmentStore } from "../chat/KinAttachmentStore.ts";
import { KinIdentity } from "../chat/KinIdentity.ts";
import * as KinEventQueue from "../lead/KinEventQueue.ts";
import { KinLevelGate } from "../lead/LevelGate.ts";
import { SHARED_TOOLS, sharedToolAllowed } from "../lead/SharedTools.ts";
import { KinMemoryChanges } from "../memory/MemoryChanges.ts";
import * as KinPersistence from "../persistence/KinPersistence.ts";
import * as KinShell from "../shell/KinShell.ts";
import { keyHidden } from "./codingAgent.ts";
import { KinDocMirror } from "../files/docMirror.ts";
import * as KinFiles from "../files/KinFiles.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as ServerConfig from "../../config.ts";
import { KinDocsToolkit } from "./mcp/docTools.ts";
import { sectionsOf } from "./docBody.ts";
import * as Docs from "./docs.ts";
import * as KinRecords from "./KinRecords.ts";
import * as LeadDocs from "./leadDocs.ts";
import {
  findOfferings,
  OFFERINGS_ORIGIN,
  offeringsIndex,
  offeringsPromptIndex,
} from "./offerings.ts";
import * as OwnerDocs from "./ownerDocs.ts";
import * as Work from "./ownerWork.ts";
import { playbookIndex, playbookThreshold } from "./playbooks.ts";
import { PLAYBOOK_SEEDS, seedPlaybooks } from "./playbookSeeds.ts";
import { characters, parseCharacter, seedCharacters, setCharacter } from "../lead/characters.ts";
import { defineList, presetList } from "./registers.ts";
import { search } from "./search.ts";
import { indexRecord, indexStoredSteps } from "./searchIndex.ts";
import { ensureBankList } from "./statements/bankList.ts";
import { KIN_OWNER_LEVEL, viewerOfPeople } from "./teamView.ts";

// Invented org, people and docs only; nothing here reads a real database or memory.
const orgId = KinOrgId.make("org");
const elsewhere = KinOrgId.make("elsewhere");
const ownerId = KinPersonId.make("owner");
const mateId = KinPersonId.make("mate");
const lead = KinAgentId.make("lead");
const other = KinAgentId.make("other");
const at = "2026-11-12T00:00:00.000Z";
const owner = { _tag: "person" as const, orgId, personId: ownerId };

const scopeOf = (agent: string): McpInvocationScope => ({
  environmentId: EnvironmentId.make("fixture"),
  requestNamespace: "fixture",
  issuedAt: 0,
  capabilities: new Set(),
  client: undefined,
  thread: {
    threadId: ThreadId.make(`${agent}-thread`),
    providerSessionId: "fixture",
    providerInstanceId: ProviderInstanceId.make("claude"),
  },
});
const identity = Layer.mock(KinIdentity)({
  owner,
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
const docWidget = (chatId: KinChatId, state: unknown) => ({
  orgId,
  chatId,
  state,
  widgetId: KinWidgetId.make("doc:fixture"),
  messageId: KinMessageId.make("fixture"),
  widgetClass: "native" as const,
  type: "doc",
  revision: 1,
  source: null,
  feed: null,
  awaiting: [],
  pinnedAt: null,
  closedAt: null,
  updatedAt: at,
});
const gate = Layer.mock(KinLevelGate)({
  showCard: (_, input) => Effect.succeed(docWidget(input.chatId, input.state)),
});
const layer = Layer.mergeAll(KinRecords.layer, identity, gate).pipe(
  Layer.provideMerge(KinEventQueue.layer),
  Layer.provideMerge(KinPersistence.layer),
  Layer.provideMerge(Sqlite.layerMemory),
  Layer.provideMerge(ConfigProvider.layer(ConfigProvider.fromUnknown({ KIN_ENABLED: true }))),
);

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO kin_orgs VALUES (${orgId}, 'Invented Co', ${at}), (${elsewhere}, 'Other Co', ${at})`;
  yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at)
    VALUES (${ownerId}, ${orgId}, 'owner', 'Owner', ${at}), (${mateId}, ${orgId}, 'mate', 'Mate', ${at})`;
  for (const agent of [lead, other]) {
    yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at) VALUES (${agent}, ${orgId}, ${`Lead ${agent}`}, 'lead', ${ownerId}, ${at})`;
    yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, direct_key, last_seq, created_at)
      VALUES (${`${agent}-chat`}, ${orgId}, 'direct', ${`owner:${agent}`}, 1, ${at})`;
    yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at)
      VALUES (${`${agent}-chat-owner`}, ${orgId}, ${`${agent}-chat`}, 'person', ${ownerId}, 'owner', ${at})`;
    yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, agent_id, role, joined_at)
      VALUES (${`${agent}-chat-lead`}, ${orgId}, ${`${agent}-chat`}, 'agent', ${agent}, 'member', ${at})`;
    yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, thread_id, models_json,
        worker_projects_json, owner_chat_id)
      VALUES (${agent}, ${orgId}, ${`Lead ${agent}`}, 0, ${`${agent}-thread`}, '{}', '[]', ${`${agent}-chat`})`;
  }
});

/** A running turn of `lead`, woken by the owner's (or the teammate's) message in its chat. */
const turn = Effect.fn("KinDocsTest.turn")(function* (
  from: "owner" | "mate" = "owner",
  audience: "owner_only" | "shared" = "owner_only",
) {
  const sql = yield* SqlClient.SqlClient;
  const author = from === "owner" ? ownerId : mateId;
  const member = from === "owner" ? "lead-chat-owner" : "lead-chat-mate";
  if (from === "mate")
    yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at)
      VALUES ('lead-chat-mate', ${orgId}, 'lead-chat', 'person', ${mateId}, 'member', ${at})`;
  yield* sql`INSERT INTO kin_messages (message_id, org_id, chat_id, seq, author_kind, author_person_id,
      author_member_id, author_role, kind, body, mentions_json, status, created_at)
    VALUES ('ask', ${orgId}, 'lead-chat', 1, 'human', ${author}, ${member},
      ${from === "owner" ? "owner" : "member"}, 'text', 'Write up the invented launch plan', '[]',
      'posted', ${at})`;
  yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, thread_id, model, started_at, status,
      event_ids, audience)
    VALUES ('wake', ${orgId}, ${lead}, 'lead-thread', 'test', 0, 'running', '["ask-event"]', ${audience})`;
  const event = {
    _tag: "chat.message",
    orgId,
    agentId: lead,
    eventId: "ask-event",
    receivedAt: at,
    dedupeKey: null,
    provenance: { _tag: "human", personId: author, memberId: member },
    chatId: "lead-chat",
    messageId: "ask",
  };
  yield* sql`INSERT INTO kin_events (event_id, org_id, agent_id, tag, priority, json, received_at,
      queued_at, state, wakeup_id)
    VALUES ('ask-event', ${orgId}, ${lead}, 'chat.message', 'P0', ${JSON.stringify(event)}, 0, 0,
      'claimed', 'wake')`;
});

const agentWriter = (agentId: KinAgentId): KinRecords.Writer => ({
  actor: { _tag: "agent", agentId },
  via: "lead",
  askedBy: ownerId,
});
const plan = [
  "# Invented launch plan",
  "",
  "Intro for the invented launch.",
  "",
  "## Pricing",
  "",
  "Starter costs 10 invented credits.",
  "",
  "## Timeline",
  "",
  "Launch on the 10th.",
  "",
].join("\n");
const newDoc = Effect.fn("KinDocsTest.newDoc")(function* (
  body: string = plan,
  extra: Partial<Parameters<typeof Docs.create>[3]> = {},
) {
  return yield* Docs.create(
    orgId,
    agentWriter(lead),
    {},
    {
      title: "Invented launch plan",
      body,
      owner: { _tag: "agent", agentId: lead },
      summary: "Created",
      originKey: `test:${extra.title ?? "plan"}:${body.length}`,
      ...extra,
    },
  );
});
const reasonOf = (error: object) => ("reason" in error ? error.reason : undefined);

it.effect("tells Files of each new version and each move, so a doc's file follows it", () =>
  Effect.gen(function* () {
    yield* seed;
    const told: Array<string> = [];
    const mirror = {
      written: (_: KinOrgId, recordId: string) => Effect.sync(() => void told.push(recordId)),
    };
    const created = yield* newDoc().pipe(Effect.provideService(KinDocMirror, mirror));
    const edited = yield* Docs.rewrite(
      orgId,
      agentWriter(lead),
      {},
      { key: created.row.key },
      { baseVersion: 1, body: `${plan}\nMore.`, summary: "More", originKey: "test:more" },
    ).pipe(Effect.provideService(KinDocMirror, mirror));
    yield* Docs.move(orgId, agentWriter(lead), { key: created.row.key }, { archived: true }).pipe(
      Effect.provideService(KinDocMirror, mirror),
    );
    assert.strictEqual(edited.version.version, 2);
    assert.deepStrictEqual(told, [
      created.row.recordId,
      created.row.recordId,
      created.row.recordId,
    ]);
  }).pipe(Effect.provide(layer)),
);
// Files lands dark (`KIN_FILES_ENABLED` unset): a host with it writes and reads Docs as one without.
const writeAndRead = Effect.gen(function* () {
  yield* seed;
  const created = yield* newDoc();
  const edited = yield* Docs.rewrite(
    orgId,
    agentWriter(lead),
    {},
    { key: created.row.key },
    { baseVersion: 1, body: `${plan}\nMore.`, summary: "More", originKey: "test:dark" },
  );
  const read = yield* OwnerDocs.get([owner], { orgId, key: created.row.key });
  const sql = yield* SqlClient.SqlClient;
  // Every table but the ones stamped with the wall clock when the test database was made.
  const tables = yield* sql<{ name: string }>`SELECT name FROM sqlite_master
    WHERE type = 'table' AND name NOT LIKE '%sql_migrations'
      AND name <> 'orchestration_v2_projection_metadata' ORDER BY name`;
  const rows: Record<string, unknown> = {};
  const line = (row: object) => Object.values(row).map(String).join("\u0000");
  for (const { name } of tables)
    rows[name] = (yield* sql<object>`SELECT * FROM ${sql(name)}`).toSorted((a, b) =>
      line(a).localeCompare(line(b)),
    );
  return { created, edited, read, rows };
});
it.effect(
  "a host with Files dark writes and reads Docs byte for byte as a host without Files",
  () =>
    Effect.gen(function* () {
      const base = yield* writeAndRead.pipe(Effect.provide(layer));
      const home = yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        return yield* fs.makeTempDirectory({ prefix: "kin-files-dark-" });
      }).pipe(Effect.provide(NodeServices.layer));
      const config = yield* Effect.provide(
        ServerConfig.ServerConfig,
        ServerConfig.layerTest(process.cwd(), home).pipe(Layer.provide(NodeServices.layer)),
      );
      const dark = yield* writeAndRead.pipe(
        Effect.provide(
          KinFiles.layer.pipe(
            Layer.provide(Layer.succeed(ServerConfig.ServerConfig, config)),
            Layer.provideMerge(layer),
          ),
        ),
      );
      assert.deepStrictEqual(dark, base);
      // Nothing was made on disk either.
      const made = yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        return yield* fs.exists(`${config.stateDir}/kin`);
      }).pipe(Effect.provide(NodeServices.layer));
      assert.isFalse(made);
    }),
);
const section = (body: string, id: string) => sectionsOf(body).find((part) => part.id === id)!;

it.effect(
  "two agents editing different sections both land; the same section, the second is refused with its text now",
  () =>
    Effect.gen(function* () {
      yield* seed;
      const created = yield* newDoc();
      const { key } = created.row;
      const read = created.version.body;
      const [pricing, timeline] = yield* Effect.all(
        [
          Docs.edit(
            orgId,
            agentWriter(lead),
            {},
            { key },
            {
              operations: [
                {
                  op: "replace_section",
                  section: "pricing",
                  hash: section(read, "pricing").hash,
                  text: "Starter costs 12 invented credits.",
                },
              ],
              summary: "Raised the starter price",
              originKey: "lead-pricing",
            },
          ),
          Docs.edit(
            orgId,
            agentWriter(other),
            {},
            { key },
            {
              operations: [
                {
                  op: "replace_section",
                  section: "timeline",
                  hash: section(read, "timeline").hash,
                  text: "Launch on the 14th.",
                },
              ],
              summary: "Moved the launch to the 14th",
              originKey: "other-timeline",
            },
          ),
        ],
        { concurrency: "unbounded" },
      );
      assert.deepStrictEqual(
        [pricing.version.version, timeline.version.version].toSorted(),
        [2, 3],
      );
      const latest = yield* Docs.versionOf(orgId, created.row.recordId);
      assert.include(latest!.body, "12 invented credits");
      assert.include(latest!.body, "Launch on the 14th.");
      assert.include(latest!.body, "## Pricing");

      // Both read version 3; the first lands and the second, naming the same hash, is handed it.
      const now = latest!.body;
      const edit = (agentId: KinAgentId, text: string) =>
        Docs.edit(
          orgId,
          agentWriter(agentId),
          {},
          { key },
          {
            operations: [
              {
                op: "replace_section",
                section: "pricing",
                hash: section(now, "pricing").hash,
                text,
              },
            ],
            summary: "Changed the price",
            originKey: `${agentId}:${text}`,
          },
        );
      yield* edit(lead, "Starter costs 15 invented credits.");
      const refused: KinChatError = yield* Effect.flip(edit(other, "Starter is free."));
      assert.strictEqual(refused.reason, "conflict");
      assert.include(refused.message, "15 invented credits");
      assert.include(
        refused.message,
        section((yield* Docs.versionOf(orgId, created.row.recordId))!.body, "pricing").hash,
      );
      assert.strictEqual((yield* Docs.versionOf(orgId, created.row.recordId))!.version, 4);

      // The same call again is a retry: the version it made, and nothing new.
      const again = yield* edit(lead, "Starter costs 15 invented credits.");
      assert.isFalse(again.created);
      assert.strictEqual(again.version.version, 4);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "the rewrite guard refuses a one-line change sent as a rewrite and names its section",
  () =>
    Effect.gen(function* () {
      yield* seed;
      const long = [
        "# Invented runbook",
        ...Array.from(
          { length: 30 },
          (_, index) =>
            `## Step ${index + 1}\n\nDo invented step ${index + 1} carefully and check it twice.`,
        ),
      ].join("\n\n");
      const created = yield* newDoc(long);
      const { key } = created.row;
      const rewrite = (body: string, baseVersion = created.version.version) =>
        Docs.rewrite(
          orgId,
          agentWriter(lead),
          {},
          { key },
          {
            body,
            baseVersion,
            summary: "Rewrote it",
            originKey: `rewrite:${body.length}:${baseVersion}:${body.slice(-20)}`,
          },
        );
      const refused: KinChatError = yield* Effect.flip(
        rewrite(long.replace("invented step 7 carefully", "invented step 7 slowly")),
      );
      assert.strictEqual(refused.reason, "invalid_state");
      assert.include(refused.message, "step-7");
      assert.include(refused.message, "doc_edit");
      assert.strictEqual((yield* Docs.versionOf(orgId, created.row.recordId))!.version, 1);

      // A rewrite from an old version is refused the same way an old hash is.
      const fresh = `# Invented runbook\n\n${Array.from({ length: 30 }, (_, index) => `Line ${index}`).join("\n")}`;
      assert.strictEqual((yield* rewrite(fresh)).version.version, 2);
      assert.strictEqual(reasonOf(yield* Effect.flip(rewrite(`${fresh}\nMore`, 1))), "conflict");

      // A short doc may be rewritten for one line.
      const short = yield* newDoc("Invented note.\n\nSecond line.", { title: "Invented note" });
      const changed = yield* Docs.rewrite(
        orgId,
        agentWriter(lead),
        {},
        { key: short.row.key },
        {
          body: "Invented note.\n\nSecond line, fixed.",
          baseVersion: 1,
          summary: "Fixed a line",
          originKey: "short",
        },
      );
      assert.strictEqual(changed.version.version, 2);
    }).pipe(Effect.provide(layer)),
);

const lookedDoc = Effect.gen(function* () {
  yield* seed;
  const { row } = yield* newDoc("Juniper Cold Chain packing list.");
  const { key } = row;
  const people = [owner];
  const ref = { orgId, key };
  const read = OwnerDocs.get(people, ref);
  const first = yield* read;
  const edit = Effect.fn("test.editLookedDoc")(function* (originKey: string, forReader = false) {
    yield* TestClock.adjust(1);
    return yield* Docs.edit(
      orgId,
      agentWriter(lead),
      forReader ? { answered: { messageId: "01KAK0XMVCXC4FF969979K33DC", author: owner } } : {},
      { key },
      { operations: [{ op: "append", text: originKey }], originKey, summary: originKey },
    );
  });
  const seen = yield* edit("Checked the crate labels");
  const upTo = "1970-01-01T00:00:00.001Z";
  yield* Work.looked(people, { orgId, recordId: first.recordId, upTo });
  const empty = yield* read;
  yield* TestClock.adjust(1);
  yield* OwnerDocs.restore(people, { ...ref, version: 1, latest: seen.version.version });
  yield* edit("Added the delivery address", true);
  yield* edit("Added cold storage instructions");
  return {
    first,
    empty,
    upTo,
    latest: yield* read,
    old: yield* OwnerDocs.get(people, { ...ref, version: 2 }),
    keyed: yield* OwnerDocs.get(people, ref, { keyed: true }),
  };
});

it.effect("a doc returns a mark only for a person's current read", () =>
  Effect.gen(function* () {
    const { first, empty, old, keyed, upTo } = yield* lookedDoc;
    assert.isNull(first.lookedAt);
    assert.strictEqual(empty.lookedAt, upTo);
    assert.notProperty(empty, "sinceLooked");
    for (const detail of [old, keyed]) {
      assert.notProperty(detail, "lookedAt");
      assert.notProperty(detail, "sinceLooked");
    }
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  {
    name: "the last version at the mark",
    check: (summary: NonNullable<KinDocDetail["sinceLooked"]>) =>
      assert.strictEqual(summary.from, 2),
  },
  {
    name: "visible changes by others, including an agent for the reader",
    check: (summary: NonNullable<KinDocDetail["sinceLooked"]>) => {
      assert.strictEqual(summary.total, 2);
      assert.deepStrictEqual(
        summary.versions.map((version) => version.version),
        [5, 4],
      );
      assert.strictEqual(summary.versions[1]?.askedBy, ownerId);
    },
  },
] as const)("a doc summary gives $name", ({ check }) =>
  Effect.gen(function* () {
    const { latest } = yield* lookedDoc;
    assert.isDefined(latest.sinceLooked);
    check(latest.sinceLooked!);
  }).pipe(Effect.provide(layer)),
);

it.effect("a restore is a new version that brings the old text back, and is undoable", () =>
  Effect.gen(function* () {
    yield* seed;
    const created = yield* newDoc();
    const { key, recordId } = created.row;
    yield* Docs.edit(
      orgId,
      agentWriter(lead),
      {},
      { key },
      {
        operations: [
          { op: "replace_phrase", find: "Launch on the 10th.", replace: "Launch on the 20th." },
          { op: "retitle", title: "Invented launch plan v2" },
        ],
        summary: "Moved the launch",
        originKey: "move",
      },
    );
    const people = [owner];
    const restored = yield* OwnerDocs.restore(people, { orgId, key, version: 1, latest: 2 });
    assert.strictEqual(restored.body, plan);
    assert.strictEqual(restored.title, "Invented launch plan");
    assert.include(restored.version, { version: 3, kind: "restored", restoredFrom: 1 });
    assert.deepStrictEqual(restored.version.provenance.by, { _tag: "person", personId: ownerId });
    // Undo the undo: version 2 comes back as 4, and history keeps all four.
    const redone = yield* OwnerDocs.restore(people, { orgId, key, version: 2, latest: 3 });
    assert.include(redone.body, "Launch on the 20th.");
    assert.strictEqual(redone.title, "Invented launch plan v2");
    // A restore from a stale view is refused; the same restore again returns what it made.
    assert.strictEqual(
      reasonOf(
        yield* Effect.flip(OwnerDocs.restore(people, { orgId, key, version: 1, latest: 3 })),
      ),
      "conflict",
    );
    assert.strictEqual(
      (yield* OwnerDocs.restore(people, { orgId, key, version: 2, latest: 3 })).version.version,
      4,
    );
    const history = yield* OwnerDocs.history(people, { orgId, key });
    assert.deepStrictEqual(
      history.versions.map((version) => [version.version, version.kind]),
      [
        [4, "restored"],
        [3, "restored"],
        [2, "edited"],
        [1, "created"],
      ],
    );
    const diff = yield* OwnerDocs.diff(people, { orgId, key, from: 1, to: 2 });
    assert.isTrue(
      diff.patch.startsWith(
        `diff --git a/${key}.md b/${key}.md\n--- a/${key}.md\n+++ b/${key}.md\n@@ `,
      ),
    );
    assert.include(diff.patch, "-Launch on the 10th.\n+Launch on the 20th.");
    assert.deepStrictEqual(
      [diff.additions, diff.deletions, diff.changedSections],
      [1, 1, ["timeline"]],
    );
    // Only the owner reads or restores.
    assert.strictEqual(
      reasonOf(
        yield* Effect.flip(
          OwnerDocs.get([{ _tag: "person", orgId, personId: mateId }], { orgId, key }),
        ),
      ),
      "not_allowed",
    );
    assert.strictEqual((yield* Docs.versionOf(orgId, recordId))!.version, 4);
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  { lane: "reply", shows: true },
  { lane: "check-in", shows: true },
  { lane: "background", shows: false },
] as const)(
  "a doc the turn wrote shows as a card in the reply chat unless told not to ($lane)",
  ({ lane, shows }) =>
    Effect.gen(function* () {
      yield* seed;
      yield* turn();
      const sql = yield* SqlClient.SqlClient;
      if (lane !== "reply") {
        const event =
          lane === "check-in"
            ? {
                type: "pulse",
                checkIn: {
                  scheduleId: "checkin-morning",
                  title: "Morning",
                  what: "Review.",
                  slot: "now",
                },
              }
            : { type: "routine" };
        yield* sql`UPDATE kin_events SET tag = ${event.type}, json = ${JSON.stringify(event)} WHERE event_id = 'ask-event'`;
      }
      const cards: Array<{ chatId: KinChatId; state: unknown }> = [];
      const service = yield* KinLevelGate;
      const create = (title: string, card?: false) =>
        LeadDocs.create(scopeOf(lead), {
          title,
          body: plan,
          sourceEventId: "ask-event",
          ...(card === undefined ? {} : { card }),
        }).pipe(
          Effect.provideService(KinLevelGate, {
            ...service,
            showCard: (agent, input) =>
              Effect.sync(() => {
                cards.push({ chatId: input.chatId, state: input.state });
              }).pipe(Effect.andThen(service.showCard(agent, input))),
          }),
        );
      const made = yield* create("Lumen kickoff brief");
      yield* create("Lumen private notes", false);
      assert.lengthOf(cards, shows ? 1 : 0);
      if (shows) {
        assert.strictEqual(cards[0]?.chatId, "lead-chat");
        assert.deepInclude(cards[0]?.state as object, {
          key: made.key,
          title: made.title,
          version: 1,
        });
      }
    }).pipe(Effect.provide(layer)),
);

it.effect("a version's provenance comes from stored rows, never from what the agent sent", () =>
  Effect.gen(function* () {
    yield* seed;
    yield* turn();
    const forged = {
      sourceEventId: "ask-event",
      title: "Invented launch plan",
      body: plan,
      summary: "Wrote the plan",
      // None of these is a tool parameter; a model sending them changes nothing.
      provenance: { by: { _tag: "person", personId: mateId }, audience: "shared" },
      by: { _tag: "person", personId: mateId },
      wakeupId: "forged-wake",
      chatId: "other-chat",
      answered: { messageId: "forged", author: { _tag: "person", personId: mateId } },
      audience: "shared",
    } as typeof LeadDocs.CreateInput.Type;
    const made = yield* LeadDocs.create(scopeOf(lead), forged);
    const row = yield* Docs.docRow(orgId, { key: made.key }, KIN_OWNER_LEVEL);
    const version = Docs.toVersion((yield* Docs.versionOf(orgId, row.recordId))!);
    assert.deepStrictEqual(version.provenance, {
      by: { _tag: "agent", agentId: lead },
      via: "lead",
      wakeupId: "wake",
      chatId: KinChatId.make("lead-chat"),
      answered: {
        messageId: KinMessageId.make("ask"),
        author: { _tag: "person", personId: ownerId },
      },
      audience: "owner_only",
    });
    assert.strictEqual(version.summary, "Wrote the plan");
    // The event must be this turn's own.
    assert.strictEqual(
      reasonOf(
        yield* Effect.flip(
          LeadDocs.create(scopeOf(lead), { ...forged, sourceEventId: "elsewhere" }),
        ),
      ),
      "invalid_state",
    );
    // Its outline, with the hashes an edit names, comes back with it.
    assert.deepStrictEqual(
      made.outline.map((entry) => entry.id),
      ["invented-launch-plan", "pricing", "timeline"],
    );
    const read = yield* LeadDocs.read(scopeOf(lead), { key: made.key, sections: ["pricing"] });
    assert.deepStrictEqual(
      read.sections?.map((part) => part.text),
      ["## Pricing\n\nStarter costs 10 invented credits.\n"],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("a turn others read reaches only docs they all see, and restores none", () =>
  Effect.gen(function* () {
    yield* seed;
    const created = yield* newDoc();
    yield* turn("mate", "shared");
    const shared = { orgId, agentId: lead, wakeupId: "wake" };
    const tools = Object.keys(KinDocsToolkit.tools);
    assert.lengthOf(tools, 9);
    for (const tool of tools) {
      const restore = tool === "doc_restore";
      assert.strictEqual(
        SHARED_TOOLS[tool as keyof typeof SHARED_TOOLS],
        restore ? "refused" : "view",
        tool,
      );
      assert.strictEqual(yield* sharedToolAllowed(shared, tool, {}), !restore, tool);
    }
    // A doc a teammate may not see is no doc at all to read, and a write to it writes nothing.
    assert.strictEqual(
      reasonOf(yield* Effect.flip(LeadDocs.read(scopeOf(lead), { key: created.row.key }))),
      "not_found",
    );
    const edited = yield* Effect.flip(
      LeadDocs.edit(scopeOf(lead), {
        key: created.row.key,
        sourceEventId: "ask-event",
        summary: "Changed it",
        operations: [{ op: "append", text: "More." }],
      }),
    );
    assert.strictEqual(reasonOf(edited), "not_found");
    assert.include(String(edited), `No doc ${created.row.key}`);
    assert.strictEqual((yield* Docs.versionOf(orgId, created.row.recordId))!.version, 1);
    // A member reaches the doc reads, where the service shows them only their docs.
    const reads = ["kin.docs.list", "kin.docs.get", "kin.docs.history", "kin.docs.diff"];
    // The service decides hand edits, deletes, reader changes and Send to on a draft card.
    const decided = [
      "kin.docs.editSection",
      "kin.docs.delete",
      "kin.docs.readers",
      "kin.docs.sendUp",
    ];
    for (const rpc of KinDocsRpcs)
      assert.strictEqual(
        kinRpcAccess(rpc._tag) === "person",
        [...reads, "kin.docs.subscribe", "kin.search", ...decided].includes(rpc._tag),
        rpc._tag,
      );
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "an agent restores a doc in any turn only the owner reads, never in one others read",
  () =>
    Effect.gen(function* () {
      yield* seed;
      yield* turn();
      const made = yield* LeadDocs.create(scopeOf(lead), {
        sourceEventId: "ask-event",
        title: "Invented launch plan",
        body: plan,
      });
      yield* LeadDocs.edit(scopeOf(lead), {
        key: made.key,
        sourceEventId: "ask-event",
        summary: "Moved the launch",
        operations: [{ op: "replace_phrase", find: "the 10th", replace: "the 12th" }],
      });
      const restore = (version: number, latest: number) =>
        LeadDocs.restore(scopeOf(lead), {
          key: made.key,
          sourceEventId: "ask-event",
          version,
          latest,
        });
      assert.strictEqual((yield* restore(1, 2)).version, 3);
      // A restore is a new version, as undoable as a rewrite, so no human need have asked for it.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE kin_events SET json = json_set(json, '$.provenance', json('{"_tag":"system"}')),
      tag = 'routine' WHERE event_id = 'ask-event'`;
      assert.strictEqual((yield* restore(2, 3)).version, 4);
      yield* sql`UPDATE kin_wakeups SET audience = 'shared' WHERE wakeup_id = 'wake'`;
      assert.strictEqual(reasonOf(yield* Effect.flip(restore(1, 4))), "not_allowed");
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "a refused edit of a sensitive doc hands back its text and marks the turn as a read",
  () =>
    Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      const made = yield* newDoc(plan, { sensitive: true });
      const open = yield* newDoc(plan, { title: "Invented open plan" });
      yield* turn();
      const marked = sql`SELECT 1 FROM kin_wakeup_sensitive_reads WHERE org_id = ${orgId}
      AND wakeup_id = 'wake'`;
      const edit = (key: string, operation: (typeof LeadDocs.EditInput.Type.operations)[number]) =>
        Effect.flip(
          LeadDocs.edit(scopeOf(lead), {
            key,
            sourceEventId: "ask-event",
            summary: "Changed pricing",
            operations: [operation],
          }),
        );
      // A doc no one labelled: its refusal is no sensitive read.
      yield* edit(open.row.key, {
        op: "replace_section",
        section: "pricing",
        hash: "x",
        text: "New",
      });
      assert.lengthOf(yield* marked, 0);
      // Its text now, to redo the edit against, and the read it is, rolled-back edit or not.
      const conflict = yield* edit(made.row.key, {
        op: "replace_section",
        section: "pricing",
        hash: "wrong",
        text: "New pricing",
      });
      assert.include(conflict.message, "Starter costs 10 invented credits.");
      assert.lengthOf(yield* marked, 1);
      yield* sql`DELETE FROM kin_wakeup_sensitive_reads`;
      // Section names and phrase counts are the doc's too.
      const missing = yield* edit(made.row.key, { op: "insert_after", section: "nope", text: "x" });
      assert.include(missing.message, "pricing");
      assert.lengthOf(yield* marked, 1);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "a doc is private by its own label or a money kind, never by what the turn read; the project's people read the rest",
  () =>
    Effect.gen(function* () {
      yield* seed;
      yield* turn();
      const sql = yield* SqlClient.SqlClient;
      const label = (key: string) =>
        Docs.docRow(orgId, { key }, KIN_OWNER_LEVEL).pipe(Effect.map((row) => row.sensitive));
      // The turn has read a price: the PRD it writes and edits stays readable by the team (H04).
      yield* sql`INSERT INTO kin_wakeup_sensitive_reads (org_id, wakeup_id, read_at)
        VALUES (${orgId}, 'wake', 0)`;
      const prd = yield* LeadDocs.create(scopeOf(lead), {
        sourceEventId: "ask-event",
        title: "Invented PRD",
        kind: "prd",
        body: plan,
      });
      yield* LeadDocs.edit(scopeOf(lead), {
        key: prd.key,
        sourceEventId: "ask-event",
        summary: "Moved the launch",
        operations: [{ op: "replace_phrase", find: "the 10th", replace: "the 12th" }],
      });
      yield* LeadDocs.rewrite(scopeOf(lead), {
        key: prd.key,
        sourceEventId: "ask-event",
        baseVersion: 2,
        body: plan.replace("Intro for the invented launch.", "A new invented intro."),
        summary: "Rewrote the intro",
      });
      assert.isUndefined(prd.sensitive);
      assert.strictEqual(yield* label(prd.key), 0);
      // A quote or proposal is private by its kind; anything the agent labels, by its label.
      const quote = yield* LeadDocs.create(scopeOf(lead), {
        sourceEventId: "ask-event",
        title: "Invented quote",
        kind: "quote",
        body: "Invented: 10 credits",
      });
      const made = yield* LeadDocs.create(scopeOf(lead), {
        sourceEventId: "ask-event",
        title: "Invented private note",
        body: "Invented confidential detail",
        sensitive: true,
      });
      assert.deepStrictEqual([yield* label(quote.key), yield* label(made.key)], [1, 1]);

      // Filed under a project, the PRD is read by whoever holds work in it, without the Docs
      // place; the private note filed there too is not.
      const records = yield* KinRecords.KinRecords;
      const project = yield* records.create(orgId, agentWriter(lead), {
        list: "projects",
        title: "Invented app",
        owner: { _tag: "agent", agentId: lead },
        originKey: "test:project",
      });
      const task = yield* records.create(orgId, agentWriter(lead), {
        title: "Invented login",
        owner: { _tag: "person", personId: mateId },
        projectId: project.row.recordId,
        originKey: "test:task",
      });
      yield* sql`UPDATE kin_records SET project_id = ${project.row.recordId}
        WHERE key IN (${prd.key}, ${made.key})`;
      const seen = (key: string) =>
        Docs.docRow(orgId, { key }, viewerOfPeople([mateId])).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
      assert.deepStrictEqual(
        [yield* seen(prd.key), yield* seen(made.key), yield* seen(quote.key)],
        [true, false, false],
      );
      // A proposal filed under the project: lowered, its people read it; raised again, they don't.
      const proposal = yield* LeadDocs.create(scopeOf(lead), {
        sourceEventId: "ask-event",
        title: "Invented proposal",
        kind: "proposal",
        body: "Invented: 20 credits",
      });
      yield* sql`UPDATE kin_records SET project_id = ${project.row.recordId}
        WHERE key = ${proposal.key}`;
      assert.isFalse(yield* seen(proposal.key));
      const lowered = yield* OwnerDocs.label([owner], {
        orgId,
        key: proposal.key,
        sensitive: false,
      });
      assert.isFalse(lowered.sensitive);
      assert.isTrue(yield* seen(proposal.key));
      yield* OwnerDocs.label([owner], { orgId, key: proposal.key, sensitive: true });
      assert.isFalse(yield* seen(proposal.key));
      yield* sql`UPDATE kin_records SET project_id = NULL WHERE key = ${proposal.key}`;
      // A doc written for the project, by its name or for its tasks, is filed under it; one that
      // names no project stays unfiled.
      const forIt = (title: string, links?: ReadonlyArray<string>) =>
        LeadDocs.create(scopeOf(lead), {
          sourceEventId: "ask-event",
          title,
          body: "Invented scope.",
          ...(links === undefined ? {} : { links }),
        });
      const filed = [
        yield* forIt("Invented app: brief"),
        yield* forIt("Invented login notes", [task.row.key]),
        yield* forIt("Invented ideas"),
      ];
      assert.deepStrictEqual(
        filed.map((doc) => doc.unfiled === undefined),
        [true, true, false],
      );
      assert.deepStrictEqual(
        yield* sql<{ key: string }>`SELECT key FROM kin_records
          WHERE project_id = ${project.row.recordId} AND register_id = 'docs' ORDER BY key`,
        [prd.key, made.key, filed[0]!.key, filed[1]!.key].toSorted().map((key) => ({ key })),
      );
      yield* sql`UPDATE kin_records SET owner_kind = 'agent', owner_id = ${lead}
        WHERE key = ${task.row.key}`;
      assert.isFalse(yield* seen(prd.key));

      // The owner lowers a label, and a later agent write leaves his call.
      assert.isFalse(
        (yield* OwnerDocs.label([owner], { orgId, key: quote.key, sensitive: false })).sensitive,
      );
      yield* LeadDocs.edit(scopeOf(lead), {
        key: quote.key,
        sourceEventId: "ask-event",
        summary: "Added a note",
        operations: [{ op: "append", text: "Invented detail." }],
      });
      assert.strictEqual(yield* label(quote.key), 0);
      // Only the owner: anyone else is refused, and the label stays.
      assert.strictEqual(
        reasonOf(
          yield* Effect.flip(
            OwnerDocs.label([{ _tag: "person", orgId, personId: mateId }], {
              orgId,
              key: made.key,
              sensitive: false,
            }),
          ),
        ),
        "not_allowed",
      );
      assert.strictEqual(yield* label(made.key), 1);
    }).pipe(Effect.provide(layer)),
);

/**
 * D3's people: Rhea owns the org, Meera is a co-owner, Dev leads Invented app (and holds a task in
 * Invented site, which Zoya leads), Arjun only holds a task in Invented app. One doc per project and
 * one of the company's, all reached by the people above.
 */
const handSeed = Effect.fn("KinDocsTest.handSeed")(function* () {
  yield* seed;
  const sql = yield* SqlClient.SqlClient;
  const ids = {
    meera: KinPersonId.make("meera"),
    dev: mateId,
    zoya: KinPersonId.make("zoya"),
    arjun: KinPersonId.make("arjun"),
  };
  yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, access, created_at)
    VALUES (${ids.meera}, ${orgId}, 'meera', 'Meera', 'co_owner', ${at}),
      (${ids.zoya}, ${orgId}, 'zoya', 'Zoya', NULL, ${at}),
      (${ids.arjun}, ${orgId}, 'arjun', 'Arjun', NULL, ${at})`;
  yield* sql`UPDATE kin_people SET sees_docs = 1 WHERE person_id = ${ids.dev}`;
  for (const person of [ids.meera, ids.dev, ids.zoya, ids.arjun])
    yield* sql`INSERT INTO kin_session_bindings (session_id, org_id, person_id, bound_at)
      VALUES (${`s-${person}`}, ${orgId}, ${person}, 0)`;
  const records = yield* KinRecords.KinRecords;
  const project = (title: string, personId: KinPersonId) =>
    records.create(orgId, agentWriter(lead), {
      list: "projects",
      title,
      owner: { _tag: "person", personId },
      originKey: `test:project:${title}`,
    });
  const app = yield* project("Invented app", ids.dev);
  const site = yield* project("Invented site", ids.zoya);
  for (const [personId, projectId] of [
    [ids.arjun, app.row.recordId],
    [ids.dev, site.row.recordId],
  ] as const)
    yield* records.create(orgId, agentWriter(lead), {
      title: `Invented task for ${personId}`,
      owner: { _tag: "person", personId },
      projectId,
      originKey: `test:task:${personId}`,
    });
  const appDoc = yield* newDoc(plan, { title: "Invented app plan", projectId: app.row.recordId });
  const siteDoc = yield* newDoc(plan, {
    title: "Invented site plan",
    projectId: site.row.recordId,
  });
  const companyDoc = yield* newDoc(plan, { title: "Invented company plan", company: true });
  const as = (personId: KinPersonId) => [{ _tag: "person" as const, orgId, personId }];
  const pricing = section(plan, "pricing");
  const edit = (personId: KinPersonId, key: string, text: string, hash = pricing.hash) =>
    OwnerDocs.editSection(as(personId), {
      orgId,
      key: KinRecordKey.make(key),
      section: "pricing",
      hash,
      text,
      clientRequestId: `test:${personId}:${text.length}`,
    });
  return { ids, as, edit, appDoc: appDoc.row, siteDoc: siteDoc.row, companyDoc: companyDoc.row };
});

it.effect(
  "a project's lead changes a section of its doc by hand: a new version, kept beside the old, restorable and read by agents as any",
  () =>
    Effect.gen(function* () {
      const { ids, as, edit, appDoc } = yield* handSeed();
      const { key, recordId } = appDoc;
      assert.isTrue((yield* OwnerDocs.get(as(ids.dev), { orgId, key })).editable);
      const edited = yield* edit(ids.dev, key, "Starter costs 12 invented credits.");
      assert.include(edited.body, "## Pricing\n\nStarter costs 12 invented credits.\n");
      assert.include(edited.body, "Launch on the 10th.");
      assert.include(edited.version, { version: 2, kind: "edited", baseVersion: 1 });
      assert.strictEqual(edited.version.summary, 'Changed "Pricing" by hand');
      assert.deepStrictEqual(edited.version.provenance.by, { _tag: "person", personId: ids.dev });
      // The same request again returns what it made.
      assert.strictEqual(
        (yield* edit(ids.dev, key, "Starter costs 12 invented credits.")).version.version,
        2,
      );
      // History keeps both, and the previous one comes back the way any version does.
      assert.deepStrictEqual(
        (yield* OwnerDocs.history([owner], { orgId, key })).versions.map((one) => [
          one.version,
          one.kind,
        ]),
        [
          [2, "edited"],
          [1, "created"],
        ],
      );
      assert.strictEqual((yield* Docs.versionOf(orgId, recordId, 1))!.body, plan);
      // An agent reads the hand-made version as the latest, like any other.
      yield* turn();
      const read = yield* LeadDocs.read(scopeOf(lead), { key });
      assert.strictEqual(read.version, 2);
      assert.include(read.body, "Starter costs 12 invented credits.");
      const restored = yield* OwnerDocs.restore([owner], { orgId, key, version: 1, latest: 2 });
      assert.strictEqual(restored.body, plan);
      assert.include(restored.version, { version: 3, kind: "restored", restoredFrom: 1 });
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "a hand edit is refused for a member who isn't the lead, a lead on another project's doc, a doc with no project, and an agent's character; another org's doc looks unknown",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { ids, as, edit, appDoc, siteDoc, companyDoc } = yield* handSeed();
      const refusal = <A, R>(effect: Effect.Effect<A, KinChatError, R>) =>
        Effect.flip(effect).pipe(Effect.map((error) => [error.reason, error.message] as const));
      const notAllowed = [
        "not_allowed",
        "Only the owner, a co-owner or the project's lead can change this doc by hand. Suggest a change instead; nothing was changed.",
      ] as const;
      // Each reads the doc, and none may change it.
      for (const [personId, key] of [
        [ids.arjun, appDoc.key],
        [ids.dev, siteDoc.key],
        [ids.dev, companyDoc.key],
      ] as const) {
        assert.isUndefined((yield* OwnerDocs.get(as(personId), { orgId, key })).editable);
        assert.deepStrictEqual(yield* refusal(edit(personId, key, "Starter is free.")), notAllowed);
      }
      // A doc they can't read is no doc at all.
      assert.strictEqual(
        (yield* refusal(edit(ids.arjun, siteDoc.key, "Starter is free.")))[0],
        "not_found",
      );
      // An agent's character is changed on its page, by anyone.
      yield* seedCharacters(orgId);
      const [seeded] = yield* characters(orgId);
      yield* setCharacter(orgId, seeded!.agentId as KinAgentId, "## Ours\n\nInvented words.");
      const [character] = yield* characters(orgId);
      const top = sectionsOf(character!.body).find((one) => one.id !== "top")!;
      assert.isUndefined(
        (yield* OwnerDocs.get([owner], { orgId, key: KinRecordKey.make(character!.key) })).editable,
      );
      assert.strictEqual(
        (yield* refusal(
          OwnerDocs.editSection([owner], {
            orgId,
            key: KinRecordKey.make(character!.key),
            section: top.id,
            hash: top.hash,
            text: "Invented voice.",
            clientRequestId: "test:character",
          }),
        ))[0],
        "invalid_state",
      );
      // Another org's co-owner, asking in their own org, finds no such doc.
      yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, access, sees_docs,
          created_at) VALUES ('outsider', ${elsewhere}, 'outsider', 'Outsider', 'co_owner', 1, ${at})`;
      yield* sql`INSERT INTO kin_session_bindings (session_id, org_id, person_id, bound_at)
        VALUES ('s-outsider', ${elsewhere}, 'outsider', 0)`;
      assert.strictEqual(
        (yield* refusal(
          OwnerDocs.editSection(
            [{ _tag: "person", orgId: elsewhere, personId: KinPersonId.make("outsider") }],
            {
              orgId: elsewhere,
              key: appDoc.key,
              section: "pricing",
              hash: section(plan, "pricing").hash,
              text: "Leaked?",
              clientRequestId: "test:outsider",
            },
          ),
        ))[0],
        "not_found",
      );
      // The owner of this org naming another org in the request finds no such doc either.
      assert.strictEqual(
        (yield* refusal(
          OwnerDocs.editSection([owner], {
            orgId: elsewhere,
            key: appDoc.key,
            section: "pricing",
            hash: section(plan, "pricing").hash,
            text: "Leaked?",
            clientRequestId: "test:wrong-org",
          }),
        ))[0],
        "not_found",
      );
      for (const row of [appDoc, siteDoc, companyDoc])
        assert.strictEqual((yield* Docs.versionOf(orgId, row.recordId))!.version, 1);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "the owner level changes any doc's section by hand; a stale edit is refused in plain words and loses nothing",
  () =>
    Effect.gen(function* () {
      const { ids, as, edit, siteDoc, companyDoc } = yield* handSeed();
      assert.isTrue((yield* OwnerDocs.get(as(ids.meera), { orgId, key: siteDoc.key })).editable);
      assert.strictEqual(
        (yield* edit(ids.meera, siteDoc.key, "Starter costs 11 invented credits.")).version.version,
        2,
      );
      assert.strictEqual(
        (yield* edit(ownerId, companyDoc.key, "Starter costs 9 invented credits.")).version.version,
        2,
      );
      // Rhea read the site doc before Meera's change: her edit names the old section.
      const stale: KinChatError = yield* Effect.flip(
        edit(ownerId, siteDoc.key, "Starter costs 13 invented credits."),
      );
      assert.deepInclude(stale, {
        reason: "conflict",
        message:
          "This section changed since you opened it, so your change wasn't saved. Copy what you wrote, then open the doc again.",
      });
      const latest = (yield* Docs.versionOf(orgId, siteDoc.recordId))!;
      assert.strictEqual(latest.version, 2);
      assert.include(latest.body, "Starter costs 11 invented credits.");
      // Against the section as it is now, it goes through.
      const now = section(latest.body, "pricing");
      assert.strictEqual(
        (yield* edit(ownerId, siteDoc.key, "Starter costs 13 invented credits.", now.hash)).version
          .version,
        3,
      );
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "a playbook or What we sell is the owner level's to change by hand, even filed under a lead's project",
  () =>
    Effect.gen(function* () {
      const { ids, as, edit, appDoc } = yield* handSeed();
      assert.strictEqual(Docs.OFFERINGS_ORIGIN, OFFERINGS_ORIGIN);
      const under = { projectId: appDoc.projectId };
      const playbook = yield* newDoc(plan, {
        title: "Invented app playbook",
        kind: "playbook",
        ...under,
      });
      const offerings = yield* newDoc(plan, {
        title: "What we sell",
        originKey: OFFERINGS_ORIGIN,
        ...under,
      });
      for (const { row } of [playbook, offerings]) {
        const { key, recordId } = row;
        // Dev leads the project and reads the doc, and keeps Suggest a change.
        assert.isUndefined((yield* OwnerDocs.get(as(ids.dev), { orgId, key })).editable);
        const refused: KinChatError = yield* Effect.flip(edit(ids.dev, key, "Starter is free."));
        assert.deepInclude(refused, {
          reason: "not_allowed",
          message:
            "Only the owner, a co-owner or the project's lead can change this doc by hand. Suggest a change instead; nothing was changed.",
        });
        assert.strictEqual((yield* Docs.versionOf(orgId, recordId))!.version, 1);
        // The owner and a co-owner change it.
        for (const [personId, version] of [
          [ownerId, 2],
          [ids.meera, 3],
        ] as const) {
          assert.isTrue((yield* OwnerDocs.get(as(personId), { orgId, key })).editable);
          const body = (yield* Docs.versionOf(orgId, recordId))!.body;
          const changed = yield* edit(
            personId,
            key,
            `Starter costs ${version} invented credits.`,
            section(body, "pricing").hash,
          );
          assert.strictEqual(changed.version.version, version);
        }
      }
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "a doc is deleted and brought back by whoever may change it by hand, exactly as it was; others are refused",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { ids, as, appDoc, siteDoc, companyDoc } = yield* handSeed();
      const remove = (personId: KinPersonId, key: string, deleted = true) =>
        OwnerDocs.remove(as(personId), { orgId, key: KinRecordKey.make(key), deleted });
      const refusal = <A, R>(effect: Effect.Effect<A, KinChatError, R>) =>
        Effect.flip(effect).pipe(Effect.map((error) => [error.reason, error.message] as const));
      const notAllowed = [
        "not_allowed",
        "Only the owner, a co-owner or the project's lead can delete this doc or bring it back. Nothing was changed.",
      ] as const;
      const listed = (personId: KinPersonId, archived: boolean) =>
        OwnerDocs.list(as(personId), { orgId, archived }).pipe(
          Effect.map((page) => page.docs.map((doc) => doc.key)),
        );
      // Arjun reads the app doc, Dev the site doc and the company's: none of them may delete it.
      const kept = yield* newDoc(plan, {
        title: "Invented notes Arjun keeps",
        projectId: appDoc.projectId,
        owner: { _tag: "person", personId: ids.arjun },
      });
      for (const [personId, key] of [
        [ids.arjun, appDoc.key],
        [ids.arjun, kept.row.key],
        [ids.dev, siteDoc.key],
        [ids.dev, companyDoc.key],
      ] as const) {
        assert.isUndefined((yield* OwnerDocs.get(as(personId), { orgId, key })).deletable);
        assert.deepStrictEqual(yield* refusal(remove(personId, key)), notAllowed);
      }
      // The owner deletes it: gone from Docs and its search, kept in Deleted with who and when.
      const before = yield* OwnerDocs.get([owner], { orgId, key: appDoc.key });
      assert.isTrue(before.deletable);
      const deleted = yield* remove(ownerId, appDoc.key);
      assert.isTrue(deleted.archived);
      assert.deepStrictEqual(deleted.deleted?.by, { _tag: "person", personId: ownerId });
      assert.notInclude(yield* listed(ownerId, false), appDoc.key);
      assert.include(yield* listed(ownerId, true), appDoc.key);
      const [shelved] = (yield* OwnerDocs.list([owner], { orgId, archived: true })).docs;
      assert.deepInclude(shelved!, {
        key: appDoc.key,
        deletable: true,
        deleted: deleted.deleted!,
      });
      const hits = (yield* search(orgId, {
        text: "Invented app plan",
        kinds: ["docs"],
        limit: 20,
        viewer: "owner",
        scope: KIN_OWNER_LEVEL,
      })).hits.map((hit) => hit.key);
      assert.notInclude(hits, appDoc.key);
      // Its project's lead sees it there and may bring it back; Arjun, who reads it, may not.
      assert.include(yield* listed(ids.dev, true), appDoc.key);
      assert.deepStrictEqual(yield* refusal(remove(ids.arjun, appDoc.key, false)), notAllowed);
      // Deleting it again changes nothing.
      const [rev] = yield* sql<{
        rev: number;
      }>`SELECT rev FROM kin_records WHERE key = ${appDoc.key}`;
      assert.strictEqual((yield* remove(ownerId, appDoc.key)).rev, rev!.rev);
      const back = yield* remove(ids.dev, appDoc.key, false);
      assert.isFalse(back.archived);
      assert.isUndefined(back.deleted);
      for (const field of ["title", "body", "project", "kind", "sensitive"] as const)
        assert.deepStrictEqual(back[field], before[field], field);
      assert.strictEqual(back.latest.version, before.latest.version);
      assert.include(yield* listed(ownerId, false), appDoc.key);
      // A co-owner deletes any doc; the project's lead deletes its doc.
      assert.isTrue((yield* remove(ids.meera, siteDoc.key)).archived);
      assert.isTrue((yield* remove(ids.dev, appDoc.key)).archived);
      assert.deepStrictEqual(
        (yield* OwnerDocs.get([owner], { orgId, key: appDoc.key })).deleted?.by,
        { _tag: "person", personId: ids.dev },
      );
      // A coding agent's key deletes no doc, and an agent's character and What we sell aren't deleted.
      assert.strictEqual(
        reasonOf(
          yield* Effect.flip(
            Docs.move(
              orgId,
              {
                actor: { _tag: "person", personId: ownerId },
                via: "owner",
                codingAgentKey: "key-1",
              },
              { key: companyDoc.key },
              { archived: true },
            ),
          ),
        ),
        "not_allowed",
      );
      const offerings = yield* newDoc(plan, { title: "What we sell", originKey: OFFERINGS_ORIGIN });
      yield* seedCharacters(orgId);
      const [character] = yield* characters(orgId);
      for (const key of [offerings.row.key, character!.key]) {
        assert.isUndefined(
          (yield* OwnerDocs.get([owner], { orgId, key: KinRecordKey.make(key) })).deletable,
        );
        assert.strictEqual((yield* refusal(remove(ownerId, key)))[0], "invalid_state");
      }
      // Another org's owner finds no such doc.
      assert.strictEqual(
        (yield* refusal(
          OwnerDocs.remove([owner], { orgId: elsewhere, key: companyDoc.key, deleted: true }),
        ))[0],
        "not_found",
      );
      assert.isFalse((yield* OwnerDocs.get([owner], { orgId, key: companyDoc.key })).archived);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "an agent deletes a doc a person wrote part of only when that person or the owner level asked in this turn",
  () =>
    Effect.gen(function* () {
      const { ids, edit, appDoc } = yield* handSeed();
      // Meera, a co-owner, wrote a section; Dev's message is what the agent answers.
      yield* edit(ids.meera, appDoc.key, "Starter costs 11 invented credits.");
      yield* turn("mate");
      const refused = yield* Effect.flip(
        LeadDocs.move(scopeOf(lead), {
          key: appDoc.key,
          sourceEventId: "ask-event",
          archived: true,
        }),
      );
      assert.deepInclude(refused, {
        reason: "not_allowed",
        message: `A person wrote part of ${appDoc.key}, so it is deleted only when they or the owner ask for it in this turn. Nothing was deleted.`,
      });
      assert.isFalse((yield* OwnerDocs.get([owner], { orgId, key: appDoc.key })).archived);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "the owner's message lets an agent delete a doc a teammate wrote part of, into the same Deleted",
  () =>
    Effect.gen(function* () {
      const { ids, edit, appDoc } = yield* handSeed();
      yield* edit(ids.dev, appDoc.key, "Starter costs 12 invented credits.");
      yield* turn("owner");
      const move = (archived: boolean) =>
        LeadDocs.move(scopeOf(lead), { key: appDoc.key, sourceEventId: "ask-event", archived });
      assert.isTrue((yield* move(true)).archived);
      const shelved = yield* OwnerDocs.get([owner], { orgId, key: appDoc.key });
      assert.deepStrictEqual(shelved.deleted?.by, { _tag: "agent", agentId: lead });
      assert.isFalse((yield* move(false)).archived);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "a hand edit changes only its section: an open code block, a new heading or another section's heading is refused, and nothing is written",
  () =>
    Effect.gen(function* () {
      const { edit, appDoc } = yield* handSeed();
      const { key, recordId } = appDoc;
      const timeline = section(plan, "timeline").text;
      for (const [text, message] of [
        [
          "Starter costs 10 invented credits.\n\n```\nprice = 10",
          "That would change other sections of this doc: close the code block you opened with ``` or ~~~.",
        ],
        [
          "Starter costs 10 invented credits.\n\n## Discounts\n\nTen percent off.",
          "A new heading would split this section in two: take the # off that line, or ask an agent to add the section.",
        ],
        [
          "Starter costs 10 invented credits.\n\n## Timeline\n\nA second timeline.",
          "A new heading would split this section in two: take the # off that line, or ask an agent to add the section.",
        ],
        [
          "## Timeline\n\nStarter costs 10 invented credits.",
          "Keep this section's heading as it was: change only the text under it.",
        ],
      ] as const) {
        const refused: KinChatError = yield* Effect.flip(edit(ownerId, key, text));
        assert.deepInclude(refused, { reason: "invalid_state", message }, text);
        const latest = (yield* Docs.versionOf(orgId, recordId))!;
        assert.strictEqual(latest.version, 1, text);
        assert.strictEqual(section(latest.body, "timeline").text, timeline, text);
      }
      // A closed code block, even one holding a heading-like line, is the section's own.
      const fenced = yield* edit(
        ownerId,
        key,
        "Starter costs 12 invented credits.\n\n```\n## Not a heading\n```",
      );
      assert.strictEqual(fenced.version.version, 2);
      assert.deepStrictEqual(
        sectionsOf(fenced.body).map((one) => one.id),
        sectionsOf(plan).map((one) => one.id),
      );
      assert.strictEqual(section(fenced.body, "timeline").text, timeline);
      assert.strictEqual(section(fenced.body, "top").text, section(plan, "top").text);
      assert.include(section(fenced.body, "pricing").text, "## Not a heading\n```");
    }).pipe(Effect.provide(layer)),
);

it.effect("a hand edit's replay answers with the version it wrote, even after someone else's", () =>
  Effect.gen(function* () {
    const { ids, edit, appDoc } = yield* handSeed();
    const { key, recordId } = appDoc;
    const first = () => edit(ids.dev, key, "Starter costs 12 invented credits.");
    assert.strictEqual((yield* first()).version.version, 2);
    const body = (yield* Docs.versionOf(orgId, recordId))!.body;
    const theirs = yield* edit(
      ids.meera,
      key,
      "Starter costs 14 invented credits.",
      section(body, "pricing").hash,
    );
    assert.strictEqual(theirs.version.version, 3);
    // Dev's reply was lost and his app sends the same request again.
    const replay = yield* first();
    assert.strictEqual(replay.version.version, 2);
    assert.include(replay.body, "Starter costs 12 invented credits.");
    assert.strictEqual(replay.latest.version, 3);
    assert.strictEqual((yield* Docs.versionOf(orgId, recordId))!.version, 3);
    assert.isUndefined(yield* Docs.versionOf(orgId, recordId, 4));
  }).pipe(Effect.provide(layer)),
);

it.effect("another org's doc, by key or id, looks like no doc at all", () =>
  Effect.gen(function* () {
    yield* seed;
    const created = yield* newDoc();
    const { key, recordId } = created.row;
    for (const ref of [{ key }, { recordId }])
      assert.strictEqual(
        reasonOf(yield* Effect.flip(Docs.docRow(elsewhere, ref, KIN_OWNER_LEVEL))),
        "not_found",
      );
    const edit: KinChatError = yield* Effect.flip(
      Docs.edit(
        elsewhere,
        agentWriter(lead),
        {},
        { key },
        {
          operations: [{ op: "append", text: "Leaked?" }],
          summary: "Tried",
          originKey: "cross-org",
        },
      ),
    );
    assert.strictEqual(edit.reason, "not_found");
    assert.isUndefined(yield* Docs.versionOf(elsewhere, recordId));
    assert.lengthOf(
      (yield* search(elsewhere, {
        text: "pricing",
        limit: 10,
        viewer: "owner",
        scope: KIN_OWNER_LEVEL,
      })).hits,
      0,
    );
    // A Work entry is not a doc either.
    const records = yield* KinRecords.KinRecords;
    const entry = yield* records.create(orgId, agentWriter(lead), {
      originKey: "entry",
      title: "Invented entry",
      owner: { _tag: "agent", agentId: lead },
    });
    assert.strictEqual(
      reasonOf(yield* Effect.flip(Docs.docRow(orgId, { key: entry.row.key }, KIN_OWNER_LEVEL))),
      "not_found",
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("one search finds entries and docs, and the team view hides what labels hide", () =>
  Effect.gen(function* () {
    yield* seed;
    const records = yield* KinRecords.KinRecords;
    const writer = agentWriter(lead);
    const me = { _tag: "agent" as const, agentId: lead };
    yield* newDoc();
    yield* newDoc("Invented pricing bands for each role.", {
      title: "Invented pay bands",
      sensitive: true,
    });
    const client = yield* records.create(orgId, writer, {
      list: "clients",
      originKey: "client",
      title: "Invented Acme",
      owner: me,
      category: "client",
      fields: { terms: "Invented pricing: net 30" },
    });
    const secret = yield* records.create(orgId, writer, {
      list: "clients",
      originKey: "secret-client",
      title: "Invented Hush",
      owner: me,
      category: "client",
      sensitive: true,
    });
    // A task is private by its own label, never its client's.
    yield* records.create(orgId, writer, {
      originKey: "hush-work",
      title: "Invented pricing review",
      owner: me,
      partyId: secret.row.recordId,
      sensitive: true,
    });
    const checklist = yield* records.create(orgId, writer, {
      originKey: "checklist-work",
      title: "Invented release task",
      owner: me,
      steps: [{ title: "Verify cobalt packaging", done: false }],
    });
    assert.deepStrictEqual(
      (yield* search(orgId, {
        text: "cobalt packaging",
        limit: 20,
        viewer: "team",
        scope: KIN_OWNER_LEVEL,
      })).hits.map((hit) => hit.recordId),
      [checklist.row.recordId],
    );
    const sql = yield* SqlClient.SqlClient;
    const indexedBody = sql<{ body: string }>`SELECT s.body FROM kin_search s
      JOIN kin_search_rows m ON m.id = s.rowid
      WHERE m.org_id = ${orgId} AND m.record_id = ${checklist.row.recordId} AND m.part = 'public'`;
    yield* sql`UPDATE kin_search SET body = 'Legacy body without steps' WHERE rowid IN (
      SELECT id FROM kin_search_rows WHERE org_id = ${orgId}
        AND record_id = ${checklist.row.recordId} AND part = 'public')`;
    yield* indexStoredSteps(orgId);
    yield* indexStoredSteps(orgId);
    assert.deepStrictEqual(yield* indexedBody, [
      { body: "Legacy body without steps Verify cobalt packaging" },
    ]);
    const found = (viewer: "owner" | "team") =>
      search(orgId, { text: "pricing", limit: 20, viewer, scope: KIN_OWNER_LEVEL }).pipe(
        Effect.map(({ hits, indexed }) => ({
          indexed,
          hits: hits.map((hit) => [hit.title, hit.kind, hit.sensitive, hit.section?.id ?? null]),
        })),
      );
    const all = yield* found("owner");
    assert.isTrue(all.indexed);
    assert.sameDeepMembers(all.hits, [
      ["Invented launch plan", "docs", false, "pricing"],
      ["Invented pay bands", "docs", true, null],
      ["Invented Acme", "clients", true, null],
      ["Invented pricing review", "work", true, null],
    ]);
    assert.deepStrictEqual((yield* found("team")).hits, [
      ["Invented launch plan", "docs", false, "pricing"],
    ]);
    // Who is on a project is ids, not words: no search finds them or shows them in a snippet.
    yield* records.create(orgId, writer, {
      list: "projects",
      originKey: "booking-project",
      title: "Invented booking project",
      owner: me,
      fields: { members: ["person:invented-member-id"] },
    });
    const onIt = yield* search(orgId, {
      text: "booking project",
      limit: 5,
      viewer: "owner",
      scope: KIN_OWNER_LEVEL,
    });
    assert.notInclude(JSON.stringify(onIt.hits), "invented-member-id");
    assert.lengthOf(
      (yield* search(orgId, { text: "member", limit: 5, viewer: "owner", scope: KIN_OWNER_LEVEL }))
        .hits,
      0,
    );
    // Whom a draft is for is an id too.
    const drafted = yield* newDoc("Invented cargo notes.", { title: "Invented cargo draft" });
    yield* sql`UPDATE kin_records SET fields_json = json_set(fields_json, '$.draftFor', 'invented-drafter-id')
      WHERE org_id = ${orgId} AND record_id = ${drafted.row.recordId}`;
    yield* indexRecord(orgId, drafted.row.recordId);
    const draftHits = (text: string) =>
      search(orgId, { text, limit: 5, viewer: "owner", scope: KIN_OWNER_LEVEL }).pipe(
        Effect.map(({ hits }) => hits),
      );
    assert.lengthOf(yield* draftHits("cargo"), 1);
    assert.notInclude(JSON.stringify(yield* draftHits("cargo")), "invented-drafter-id");
    assert.lengthOf(yield* draftHits("drafter"), 0);
    // K064: when no entry has every word, a widened search finds those with some, and says so.
    const widened = (widen?: true) =>
      search(orgId, {
        text: "booking zebra",
        limit: 5,
        viewer: "owner",
        scope: KIN_OWNER_LEVEL,
        ...(widen === undefined ? {} : { widen }),
      }).pipe(Effect.map(({ hits, widened }) => [widened, hits.map((hit) => hit.title)]));
    assert.deepStrictEqual(yield* widened(), [false, []]);
    assert.deepStrictEqual(yield* widened(true), [true, ["Invented booking project"]]);
    // A label set later hides at once: labels are read at query time, not indexed.
    yield* records.update(
      orgId,
      { actor: { _tag: "person", personId: ownerId }, via: "owner" },
      client.row.key,
      {
        notes: "Invented pricing call on Monday",
      },
    );
    assert.deepStrictEqual((yield* found("team")).hits.map(([title]) => title).toSorted(), [
      "Invented Acme",
      "Invented launch plan",
    ]);
    // Without FTS5 the scan keeps the same rules.
    yield* sql`DROP TABLE kin_search`;
    const scanned = yield* found("team");
    assert.isFalse(scanned.indexed);
    assert.deepStrictEqual(scanned.hits.map(([title]) => title).toSorted(), [
      "Invented Acme",
      "Invented launch plan",
    ]);
    assert.lengthOf((yield* found("owner")).hits, 4);
    assert.deepStrictEqual(yield* widened(true), [true, ["Invented booking project"]]);
  }).pipe(Effect.provide(layer)),
);

const keySearchRows = [
  ["expenses", "EXP", "EXP-25", "Reefer inspection", "done"],
  ["invoices", "INV", "INV-31", "Freight billing", "dropped"],
  ["subscriptions", "SUB", "SUB-4", "Dispatch software", "open"],
  ["clients", "C", "C-6", "Juniper Cold Chain", "open"],
  ["contacts", "CT", "CT-7", "Arjun", "open"],
  ["projects", "P", "P-8", "Cold storage", "open"],
  ["docs", "D", "D-18", "Handling guide", "dropped"],
  ["work", "W", "W-3", "Rhea's loading plan", "open"],
  ["dates", "DT", "DT-9", "Permit renewal", "open"],
  ["quotes", "QT", "QT-11", "Packaging estimate", "open"],
  ["receipts", "RCT", "RCT-12", "Deposit", "open"],
  ["truck_checks", "TC2", "TC2-21", "Brake inspection", "open"],
  ["deals", "DL", "DL-20", "Warehouse extension", "open"],
] as const;

const seedKeySearch = Effect.fn("KinDocsTest.seedKeySearch")(function* () {
  yield* seed;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE kin_orgs SET name = 'Tidewater Freight' WHERE org_id = ${orgId}`;
  yield* sql`UPDATE kin_people SET display_name = CASE person_id WHEN ${ownerId} THEN 'Rhea'
      ELSE 'Zoya' END, sees_money = 0 WHERE org_id = ${orgId}`;
  const bank = yield* ensureBankList(orgId, 0);
  for (const [list, prefix, key, title, state] of [
    ...keySearchRows,
    [bank.id, bank.prefix, "BNK-16", "Fuel transfer", "open"],
    ["work", "W", "W-10", "Top 10 routes", "open"],
    ["work", "W", "W-11", "INV 2026 notes", "open"],
    ["work", "W", "W-12", "EXP 25 discussion", "open"],
    ["work", "W", "W-13", "EXP 25 summary", "done"],
  ] as const) {
    yield* sql`INSERT INTO kin_registers (org_id, register_id, name, key_prefix, created_at)
      VALUES (${orgId}, ${list}, ${list}, ${prefix}, 0) ON CONFLICT DO NOTHING`;
    yield* sql`INSERT INTO kin_records (org_id, record_id, register_id, key, title, state,
        owner_kind, owner_id, created_by_kind, created_by_id, origin_key, created_at, updated_at,
        sensitive, marked_by_person_id)
      VALUES (${orgId}, ${key}, ${list}, ${key}, ${title}, ${state}, 'person', ${ownerId},
        'person', ${ownerId}, ${key}, 0, 0, ${key === "W-3" || list === bank.id ? 1 : 0},
        ${key === "W-3" ? ownerId : null})`;
    yield* indexRecord(orgId, key);
  }
  yield* sql`UPDATE kin_registers SET archived_at = 1 WHERE org_id = ${orgId}
    AND register_id IN ('truck_checks', ${bank.id})`;
});

it.effect(
  "exact record identifiers lead Work search across lists without widening closed results",
  () =>
    Effect.gen(function* () {
      yield* seedKeySearch();
      const find = (text: string) =>
        OwnerDocs.search([owner], { orgId, everything: true, text }).pipe(
          Effect.map(({ hits }) => hits),
        );
      for (const text of ["EXP-25", "exp-25", "exp 25", "exp25", "#EXP-25", "  #eXp-25  "]) {
        const hits = yield* find(text);
        expect.soft(hits[0], text).toMatchObject({ key: "EXP-25", kind: "expenses", closed: true });
        expect
          .soft(
            hits.map((hit) => hit.key),
            text,
          )
          .not.toContain("W-13");
      }
      for (const [list, , key, , state] of keySearchRows) {
        expect.soft((yield* find(key))[0], list).toMatchObject({
          key,
          closed: state !== "open" || list === "truck_checks",
        });
      }
      expect.soft((yield* find("tc221"))[0]).toMatchObject({ key: "TC2-21" });
      expect.soft((yield* find("BNK-16"))[0]).toMatchObject({
        key: "BNK-16",
        bankTransaction: true,
        closed: true,
      });
      const archived = yield* OwnerDocs.search([owner], {
        orgId,
        everything: true,
        text: "fuel transfer",
        closed: true,
      });
      expect.soft(archived.hits[0]).toMatchObject({ key: "BNK-16", closed: true });
      expect.soft((yield* find("EXP-2")).map((hit) => hit.key)).not.toContain("EXP-25");
      for (const text of [
        "reefer inspection",
        "freight billing",
        "handling guide",
        "fuel transfer",
      ]) {
        expect.soft(yield* find(text), text).toEqual([]);
      }
      const scoped = yield* OwnerDocs.search([owner], { orgId, kinds: ["docs"], text: "EXP-25" });
      expect.soft(scoped.hits).toEqual([]);
    }).pipe(Effect.provide(layer)),
);

it.effect("word search shows a bill suggestion until the expense is kept or dropped", () =>
  Effect.gen(function* () {
    yield* seed;
    yield* turn("owner");
    yield* presetList(orgId, "expenses", 0);
    const records = yield* KinRecords.KinRecords;
    const bill = (originKey: string) =>
      records
        .create(
          orgId,
          { actor: { _tag: "system" }, via: "owner" },
          {
            list: "expenses",
            originKey: `bill:${originKey}`,
            title: "Inkspot Cloud",
            owner: { _tag: "person", personId: ownerId },
            state: "done",
            confirmed: false,
            sensitive: true,
            fields: { vendor: "Inkspot Cloud" },
          },
        )
        .pipe(Effect.map(({ row }) => row));
    const find = (text: string, closed = false) =>
      OwnerDocs.search([owner], { orgId, kinds: ["expenses"], text, closed }).pipe(
        Effect.map(({ hits }) => hits),
      );
    const suggestion = yield* bill("inkspot");
    expect.soft((yield* find(suggestion.key))[0]).toMatchObject({
      key: suggestion.key,
      closed: false,
    });
    expect.soft((yield* find("Inkspot Cloud"))[0]).toMatchObject({
      key: suggestion.key,
      closed: false,
    });
    const agent = (closed = false) =>
      LeadDocs.searchTool(scopeOf(lead), { text: "Inkspot Cloud", kinds: ["expenses"], closed });
    expect.soft((yield* agent()).hits[0]).toMatchObject({ key: suggestion.key });
    expect.soft((yield* agent(true)).hits[0]).not.toHaveProperty("closed");
    yield* Work.confirm([owner], { orgId, key: suggestion.key, rev: suggestion.rev });
    expect.soft(yield* find("Inkspot Cloud")).toEqual([]);
    expect.soft((yield* find("Inkspot Cloud", true))[0]).toMatchObject({
      key: suggestion.key,
      closed: true,
    });
    expect.soft((yield* agent(true)).hits[0]).toMatchObject({ key: suggestion.key, closed: true });

    const dropped = yield* bill("inkspot-dropped");
    yield* Work.decline([owner], { orgId, key: dropped.key, rev: dropped.rev });
    expect.soft(yield* find("Inkspot Cloud")).toEqual([]);
    expect
      .soft((yield* find("Inkspot Cloud", true)).find((hit) => hit.key === dropped.key))
      .toMatchObject({ closed: true });
  }).pipe(Effect.provide(layer)),
);

it.effect("an exact identifier takes the last slot over a memory word hit", () =>
  Effect.gen(function* () {
    yield* seedKeySearch();
    const itemId = KinMemoryItemId.make("search-memory");
    const read = (text: string) =>
      OwnerDocs.search([owner], { orgId, everything: true, text, limit: 1 });
    expect((yield* read("EXP-25")).hits.map((hit) => hit.key)).toEqual(["EXP-25"]);
    expect((yield* read("top 10")).hits.map((hit) => hit.key)).toEqual([itemId]);
  }).pipe(
    Effect.provide(
      Layer.merge(
        layer,
        Layer.mock(KinMemoryChanges)({
          search: () =>
            Effect.succeed([
              {
                itemId: KinMemoryItemId.make("search-memory"),
                title: "Cold chain notes",
                snippet: "Dispatch notes",
                sensitive: false,
                recordedAt: 0,
                saidBy: "Rhea",
                trust: "owner",
                from: null,
              },
            ]),
        }),
      ),
    ),
  ),
);

it.effect("an unreadable identifier is indistinguishable from a missing one", () =>
  Effect.gen(function* () {
    yield* seedKeySearch();
    const zoya = { _tag: "person" as const, orgId, personId: mateId };
    const find = (text: string, who = zoya) =>
      OwnerDocs.search([who], { orgId, everything: true, text });
    for (const key of ["EXP-25", "BNK-16", "W-3", "D-18"]) {
      const missing = yield* find(key.replace(/\d+$/, "999"));
      const denied = yield* find(key);
      expect.soft((yield* find(key, owner)).hits[0], key).toMatchObject({ key });
      expect.soft(denied.hits, key).toEqual([]);
      expect.soft(JSON.stringify(denied), key).toBe(JSON.stringify(missing));
    }
  }).pipe(Effect.provide(layer)),
);

it.effect("identifier-shaped words without a matching key still return ordinary hits", () =>
  Effect.gen(function* () {
    yield* seedKeySearch();
    const results = yield* Effect.forEach(["INV 2026", "top 10"], (text) =>
      OwnerDocs.search([owner], { orgId, everything: true, text }),
    );
    expect(results).toMatchInlineSnapshot(`
      [
        {
          "asOf": "1970-01-01T00:00:00.000Z",
          "hits": [
            {
              "closed": false,
              "key": "W-11",
              "kind": "work",
              "recordId": "W-11",
              "sensitive": false,
              "snippet": "INV 2026 notes",
              "title": "INV 2026 notes",
              "updatedAt": "1970-01-01T00:00:00.000Z",
            },
          ],
          "indexed": true,
        },
        {
          "asOf": "1970-01-01T00:00:00.000Z",
          "hits": [
            {
              "closed": false,
              "key": "W-10",
              "kind": "work",
              "recordId": "W-10",
              "sensitive": false,
              "snippet": "Top 10 routes",
              "title": "Top 10 routes",
              "updatedAt": "1970-01-01T00:00:00.000Z",
            },
          ],
          "indexed": true,
        },
      ]
    `);
  }).pipe(Effect.provide(layer)),
);

const arjunId = KinPersonId.make("person-5c1e9a7d");
const meeraId = KinPersonId.make("person-9b04f2e6");
const zoya = { _tag: "person" as const, orgId, personId: mateId };
const arjun = { _tag: "person" as const, orgId, personId: arjunId };
const meera = { _tag: "person" as const, orgId, personId: meeraId };

/** `seedKeySearch` plus team lists, private rows, people's own entries and a second company. */
const seedWhoSees = Effect.fn("KinDocsTest.seedWhoSees")(function* () {
  yield* seedKeySearch();
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at, access,
      sees_money, sees_clients, sees_docs)
    VALUES (${arjunId}, ${orgId}, 'arjun', 'Arjun', ${at}, 'member', 1, 1, 1),
      (${meeraId}, ${orgId}, 'meera', 'Meera', ${at}, 'co_owner', 0, 0, 0)`;
  yield* sql`UPDATE kin_people SET access = 'member', sees_clients = 1, sees_docs = 0,
      sees_money = 0 WHERE person_id = ${mateId}`;
  const team = JSON.stringify({ team: true, sensitive: false, teamSince: 0 });
  for (const [list, prefix, definition, archived] of [
    ["yard_moves", "YM", team, null],
    ["old_routes", "OR", team, 1],
    ["salary_bands", "SB", "{}", null],
    [
      "loans",
      "LN",
      JSON.stringify({ team: true, sensitive: false, teamSince: 0, payments: true }),
      null,
    ],
    ["exp_two", "EXP2", team, null],
    ["milestones", "M", "{}", null],
    ["goals", "G", "{}", null],
  ] as const)
    yield* sql`INSERT INTO kin_registers (org_id, register_id, name, key_prefix, definition_json,
        created_at, archived_at)
      VALUES (${orgId}, ${list}, ${list}, ${prefix}, ${definition}, 0, ${archived})
      ON CONFLICT DO NOTHING`;
  const row = (
    list: string,
    key: string,
    title: string,
    more: {
      readonly owner?: KinPersonId;
      readonly sensitive?: 1;
      readonly shared?: 1;
      readonly fields?: object;
      readonly notes?: string;
      readonly state?: string;
    } = {},
  ) =>
    sql`INSERT INTO kin_records (org_id, record_id, register_id, key, title, state, owner_kind,
        owner_id, created_by_kind, created_by_id, origin_key, created_at, updated_at, sensitive,
        marked_by_person_id, team_shared, fields_json, notes)
      VALUES (${orgId}, ${key}, ${list}, ${key}, ${title}, ${more.state ?? "open"}, 'person',
        ${more.owner ?? ownerId}, 'person', ${more.owner ?? ownerId}, ${key}, 0, 0,
        ${more.sensitive ?? 0}, ${more.sensitive === 1 ? ownerId : null}, ${more.shared ?? 0},
        ${JSON.stringify(more.fields ?? {})}, ${more.notes ?? ""})`.pipe(
      Effect.andThen(indexRecord(orgId, key)),
    );
  yield* row("yard_moves", "YM-1", "Gate 4 shuttle");
  yield* row("yard_moves", "YM-2", "Night shift pay", { sensitive: 1 });
  yield* row("old_routes", "OR-1", "Harbour loop");
  yield* row("salary_bands", "SB-1", "Driver bands");
  yield* row("salary_bands", "SB-2", "Shared band notes", { shared: 1 });
  yield* row("loans", "LN-1", "Truck loan");
  yield* row("exp_two", "EXP2-5", "Second expense list row");
  yield* row("milestones", "M-5", "Dock handover", { shared: 1 });
  yield* row("goals", "G-3", "On-time departures", { shared: 1 });
  yield* row("goals", "G-4", "Margin target");
  yield* row("expenses", "EXP-26", "Diesel paid by Zoya", {
    fields: { paidBy: "person:mate", owedTo: "person:mate" },
  });
  yield* row("expenses", "EXP-27", "Shared tyre expense", { shared: 1 });
  yield* row("clients", "C-5", "Private client", { sensitive: 1 });
  yield* row("projects", "P-9", "Harbour expansion", {
    fields: { members: ["person:mate"] },
    notes: "Price 9000 credits, net 30 terms",
  });
  yield* row("docs", "D-19", "Rhea's own memo");
  yield* row("docs", "D-21", "Shared yard rules", { shared: 1 });
  for (const key of ["D-18", "D-19", "D-21"])
    yield* sql`INSERT INTO kin_doc_versions (org_id, record_id, version, body, title, kind,
        summary, operations_json, actor_kind, actor_id, via, origin_key, created_at)
      SELECT org_id, record_id, 1, 'Yard notes.', title, 'created', '', '[]', 'person',
        ${ownerId}, 'owner', ${`v1:${key}`}, 0 FROM kin_records
      WHERE org_id = ${orgId} AND key = ${key}`;
  const listOf = (more: object) =>
    JSON.stringify({
      noun: "entry",
      states: ["open", "done", "dropped"],
      stateLabels: {},
      defaultState: "open",
      categories: [],
      fields: [],
      sensitive: false,
      amount: false,
      currency: "USD",
      ...more,
    });
  for (const [list, more] of [
    ["expenses", { sensitive: true, amount: true }],
    ["salary_bands", {}],
    ["yard_moves", { team: true, teamSince: 0 }],
  ] as const)
    yield* sql`UPDATE kin_registers SET definition_json = ${listOf(more)}
      WHERE org_id = ${orgId} AND register_id = ${list}`;
  // A page of Zoya's own tasks whose titles have every word of "EXP 25".
  for (let n = 1; n <= 25; n++)
    yield* row("work", `W-${100 + n}`, `EXP 25 load ${n}`, { owner: mateId });
  yield* sql`INSERT INTO kin_registers (org_id, register_id, name, key_prefix, created_at)
    VALUES (${elsewhere}, 'expenses', 'expenses', 'EXP', 0)`;
  for (const key of ["EXP-25", "EXP-77"])
    yield* sql`INSERT INTO kin_records (org_id, record_id, register_id, key, title, owner_kind,
        owner_id, created_by_kind, created_by_id, origin_key, created_at, updated_at)
      VALUES (${elsewhere}, ${`other-${key}`}, 'expenses', ${key}, 'Other Co ledger line',
        'person', ${ownerId}, 'person', ${ownerId}, ${`other-${key}`}, 0, 0)`;
});

/** Whether this person opens the record by going to it: Docs for a doc, else Work. */
const opens = (who: typeof owner, key: string, docs: boolean) => {
  const ref = { orgId, key: KinRecordKey.make(key) };
  const title = docs
    ? OwnerDocs.get([who], ref).pipe(Effect.map((read) => String(read.title)))
    : Work.get([who], ref).pipe(Effect.map((read) => String(read.title)));
  return Effect.orElseSucceed(title, () => undefined);
};

it.effect("an identifier finds a record only for the people who open it by going to it", () =>
  Effect.gen(function* () {
    yield* seedWhoSees();
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ key: string; registerId: string }>`SELECT key,
        register_id AS "registerId" FROM kin_records WHERE org_id = ${orgId}
        AND key NOT LIKE 'W-1__' ORDER BY key`;
    const shownMore: Array<string> = [];
    const notFound: Array<string> = [];
    const found: Record<string, Array<string>> = {};
    for (const [name, who] of [
      ["Rhea", owner],
      ["Meera", meera],
      ["Arjun", arjun],
      ["Zoya", zoya],
    ] as const) {
      for (const { key, registerId } of rows) {
        const reply = yield* OwnerDocs.search([who], { orgId, everything: true, text: key });
        const hit = reply.hits.find((one) => one.key === key);
        const open = yield* opens(who, key, registerId === "docs");
        if (hit !== undefined) (found[name] ??= []).push(key);
        if (hit !== undefined && open === undefined) shownMore.push(`${name} ${key}`);
        if (hit === undefined && open !== undefined) notFound.push(`${name} ${key}`);
        if (hit !== undefined) {
          expect.soft(reply.hits[0]?.key, `${name} ${key} leads`).toBe(key);
          expect.soft(hit.title, `${name} ${key} title`).toBe(open);
          expect.soft(hit.snippet, `${name} ${key} snippet`).toBe(hit.title);
          expect.soft(Object.hasOwn(hit, "section"), `${name} ${key} section`).toBe(false);
        }
        if (open === undefined) {
          // The same reply with the record's key gone: its presence must tell nothing.
          yield* sql`UPDATE kin_records SET key = 'ZQ-99999' WHERE org_id = ${orgId}
            AND key = ${key}`;
          const gone = yield* OwnerDocs.search([who], { orgId, everything: true, text: key });
          yield* sql`UPDATE kin_records SET key = ${key} WHERE org_id = ${orgId}
            AND key = 'ZQ-99999'`;
          expect.soft(JSON.stringify(reply), `${name} ${key} tells`).toBe(JSON.stringify(gone));
        }
      }
    }
    expect.soft(shownMore).toEqual([]);
    expect.soft(notFound).toEqual([]);
    expect.soft(found).toMatchInlineSnapshot(`
      {
        "Arjun": [
          "C-6",
          "CT-7",
          "D-21",
          "DL-20",
          "EXP-27",
          "EXP2-5",
          "G-3",
          "LN-1",
          "M-5",
          "OR-1",
          "SB-2",
          "YM-1",
        ],
        "Meera": [
          "BNK-16",
          "C-5",
          "C-6",
          "CT-7",
          "D-18",
          "D-19",
          "D-21",
          "DL-20",
          "DT-9",
          "EXP-25",
          "EXP-26",
          "EXP-27",
          "EXP2-5",
          "G-3",
          "G-4",
          "INV-31",
          "LN-1",
          "M-5",
          "OR-1",
          "P-8",
          "P-9",
          "QT-11",
          "RCT-12",
          "SB-1",
          "SB-2",
          "SUB-4",
          "TC2-21",
          "W-10",
          "W-11",
          "W-12",
          "W-13",
          "W-3",
          "YM-1",
          "YM-2",
        ],
        "Rhea": [
          "BNK-16",
          "C-5",
          "C-6",
          "CT-7",
          "D-18",
          "D-19",
          "D-21",
          "DL-20",
          "DT-9",
          "EXP-25",
          "EXP-26",
          "EXP-27",
          "EXP2-5",
          "G-3",
          "G-4",
          "INV-31",
          "LN-1",
          "M-5",
          "OR-1",
          "P-8",
          "P-9",
          "QT-11",
          "RCT-12",
          "SB-1",
          "SB-2",
          "SUB-4",
          "TC2-21",
          "W-10",
          "W-11",
          "W-12",
          "W-13",
          "W-3",
          "YM-1",
          "YM-2",
        ],
        "Zoya": [
          "C-6",
          "CT-7",
          "DL-20",
          "EXP2-5",
          "LN-1",
          "M-5",
          "OR-1",
          "P-9",
          "YM-1",
        ],
      }
    `);
    const zoyaPage = yield* OwnerDocs.search([zoya], { orgId, everything: true, text: "EXP-25" });
    expect.soft(zoyaPage.hits).toHaveLength(20);
    const rheaPage = yield* OwnerDocs.search([owner], { orgId, everything: true, text: "EXP-25" });
    expect.soft(rheaPage.hits[0]?.key).toBe("EXP-25");
    expect.soft(rheaPage.hits).toHaveLength(20);
    const zoyaProject = yield* OwnerDocs.search([zoya], { orgId, everything: true, text: "p9" });
    expect.soft(JSON.stringify(zoyaProject.hits)).not.toContain("9000");
    expect.soft(zoyaProject.hits[0]).toMatchObject({ key: "P-9", snippet: "Harbour expansion" });
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "an identifier of another company, or of a list in a section turned off, finds nothing",
  () =>
    Effect.gen(function* () {
      yield* seedWhoSees();
      const sql = yield* SqlClient.SqlClient;
      const keys = (who: typeof owner, text: string) =>
        OwnerDocs.search([who], { orgId, everything: true, text }).pipe(
          Effect.map(({ hits }) => hits.map((hit) => hit.key)),
        );
      expect.soft(yield* keys(owner, "EXP-77")).toEqual([]);
      expect
        .soft(
          (yield* OwnerDocs.search([owner], {
            orgId,
            everything: true,
            text: "EXP-25",
          })).hits.filter((hit) => hit.title === "Other Co ledger line"),
        )
        .toEqual([]);
      const off = (id: string) =>
        sql`INSERT INTO kin_company_shell (org_id, shell_json, rev, set_by, set_at)
        VALUES (${orgId}, ${JSON.stringify([{ id, on: false }])}, 1, ${ownerId}, 0)
        ON CONFLICT (org_id) DO UPDATE SET shell_json = excluded.shell_json, rev = rev + 1`.pipe(
          Effect.andThen(KinShell.invalidate(orgId)),
        );
      const behind = {
        money: ["EXP-25", "EXP-27", "SUB-4", "DT-9", "BNK-16", "LN-1", "RCT-12", "INV-31", "QT-11"],
        clients: ["C-6", "CT-7", "P-8", "P-9", "M-5", "DL-20"],
        deals: ["DL-20"],
        invoices: ["INV-31", "QT-11"],
      } as const;
      for (const [section, listed] of Object.entries(behind)) {
        yield* off(section);
        for (const [name, who] of [
          ["Rhea", owner],
          ["Arjun", arjun],
          ["Zoya", zoya],
        ] as const)
          for (const key of listed)
            expect.soft(yield* keys(who, key), `${section} off: ${name} ${key}`).not.toContain(key);
      }
      yield* sql`DELETE FROM kin_company_shell WHERE org_id = ${orgId}`;
      yield* KinShell.invalidate(orgId);
      expect.soft(yield* keys(owner, "LN-1")).toEqual(["LN-1"]);
      // Zoya's own task that Rhea labelled: Zoya opens it, and a teammate's search never shows it.
      yield* sql`INSERT INTO kin_records (org_id, record_id, register_id, key, title, owner_kind,
        owner_id, created_by_kind, created_by_id, origin_key, created_at, updated_at, sensitive,
        marked_by_person_id)
      VALUES (${orgId}, 'W-200', 'work', 'W-200', 'Payroll prep', 'person', ${mateId}, 'person',
        ${ownerId}, 'W-200', 0, 0, 1, ${ownerId})`;
      expect
        .soft((yield* Work.get([zoya], { orgId, key: KinRecordKey.make("W-200") })).key)
        .toBe("W-200");
      expect.soft(yield* keys(zoya, "W-200")).toEqual([]);
      expect.soft(yield* keys(owner, "W-200")).toEqual(["W-200"]);
      // With Clients off for Zoya alone, nothing behind it, and the reply as if it did not exist.
      yield* sql`UPDATE kin_people SET sees_clients = 0 WHERE person_id = ${mateId}`;
      for (const key of ["C-6", "CT-7", "DL-20"]) {
        const reply = yield* OwnerDocs.search([zoya], { orgId, everything: true, text: key });
        yield* sql`UPDATE kin_records SET key = 'ZQ-99999' WHERE org_id = ${orgId} AND key = ${key}`;
        const gone = yield* OwnerDocs.search([zoya], { orgId, everything: true, text: key });
        yield* sql`UPDATE kin_records SET key = ${key} WHERE org_id = ${orgId} AND key = 'ZQ-99999'`;
        expect.soft(reply.hits, key).toEqual([]);
        expect.soft(JSON.stringify(reply), key).toBe(JSON.stringify(gone));
      }
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "identifier spellings stay exact: digits in a prefix, wildcards, quotes, long input",
  () =>
    Effect.gen(function* () {
      yield* seedWhoSees();
      const keys = (text: string) =>
        OwnerDocs.search([owner], { orgId, everything: true, text }).pipe(
          Effect.map(({ hits }) => hits.map((hit) => hit.key)),
        );
      expect.soft((yield* keys("exp25")).slice(0, 2)).toEqual(["EXP-25", "EXP2-5"]);
      expect.soft((yield* keys("exp2 5"))[0]).toBe("EXP2-5");
      expect.soft(yield* keys("exp-25")).not.toContain("EXP2-5");
      for (const text of [
        "EXP-25' OR '1'='1",
        "' OR 1=1 --",
        "EXP-2%",
        "EXP-2_",
        "%",
        "_",
        '"EXP-25"',
        "EXP-25;",
        "# EXP-25",
        "EXP--25",
        `EXP-${"9".repeat(196)}`,
        `a${"1".repeat(199)}`,
      ])
        expect.soft(yield* keys(text), text).not.toContain("EXP-25");
      for (const text of ["%", "_", "' OR '1'='1"])
        expect
          .soft((yield* Work.list([owner], { orgId, list: "expenses", text })).records, text)
          .toEqual([]);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "Work's and Docs' own boxes match an identifier inside their state and access filters",
  () =>
    Effect.gen(function* () {
      yield* seedWhoSees();
      const workKeys = (who: typeof owner, input: Omit<Parameters<typeof Work.list>[1], "orgId">) =>
        Work.list([who], { orgId, ...input }).pipe(
          Effect.map(({ records }) => records.map((record) => record.key)),
          Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
        );
      expect.soft(yield* workKeys(owner, { list: "expenses", text: "exp 25" })).toEqual(["EXP-25"]);
      expect
        .soft(yield* workKeys(owner, { list: "expenses", text: "exp 25", open: true }))
        .toEqual([]);
      expect.soft(yield* workKeys(zoya, { list: "expenses", text: "EXP-25" })).toEqual([]);
      expect.soft(yield* workKeys(zoya, { list: "expenses", text: "EXP-26" })).toEqual([]);
      expect.soft(yield* workKeys(zoya, { text: "w3" })).toEqual([]);
      expect.soft(yield* workKeys(arjun, { list: "salary_bands", text: "sb1" })).toEqual([]);
      expect.soft(yield* workKeys(arjun, { list: "salary_bands", text: "sb2" })).toEqual(["SB-2"]);
      expect.soft(yield* workKeys(arjun, { list: "yard_moves", text: "ym2" })).toEqual([]);
      const docKeys = (
        who: typeof owner,
        input: Omit<Parameters<typeof OwnerDocs.list>[1], "orgId">,
      ) =>
        OwnerDocs.list([who], { orgId, ...input }).pipe(
          Effect.map(({ docs }) => docs.map((doc) => doc.key)),
          Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
        );
      expect.soft(yield* docKeys(owner, { text: "d18" })).toEqual([]);
      expect.soft(yield* docKeys(owner, { text: "d18", archived: true })).toEqual(["D-18"]);
      expect.soft(yield* docKeys(zoya, { text: "D-19" })).toEqual([]);
      expect.soft(yield* docKeys(arjun, { text: "D-19" })).toEqual([]);
      expect.soft(yield* docKeys(arjun, { text: "#d 21" })).toEqual(["D-21"]);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "an agent finds by identifier only what its seat reads, and never Bank transactions",
  () =>
    Effect.gen(function* () {
      yield* seedWhoSees();
      const sql = yield* SqlClient.SqlClient;
      // Only named like the bank: Kin's own list is the marked one, so this is an ordinary list.
      yield* sql`INSERT INTO kin_registers (org_id, register_id, name, key_prefix, created_at)
      VALUES (${orgId}, 'statement_book', 'Bank transactions', 'BKS', 0)`;
      yield* sql`INSERT INTO kin_records (org_id, record_id, register_id, key, title, owner_kind,
        owner_id, created_by_kind, created_by_id, origin_key, created_at, updated_at, sensitive)
      VALUES (${orgId}, 'BKS-1', 'statement_book', 'BKS-1', 'Card settlement', 'person',
        ${ownerId}, 'person', ${ownerId}, 'BKS-1', 0, 0, 1)`;
      const agentKeys = (text: string) =>
        LeadDocs.searchTool(scopeOf(lead), { text }).pipe(
          Effect.map(({ hits }) => hits.map((hit) => hit.key)),
        );
      yield* turn("owner");
      expect.soft(yield* agentKeys("BNK-16"), "owner's agent").not.toContain("BNK-16");
      expect.soft((yield* agentKeys("BKS-1"))[0], "same name, not the bank").toBe("BKS-1");
      // Kin's own list keeps its id when the owner renames it.
      yield* sql`UPDATE kin_registers SET name = 'Statement lines', archived_at = NULL
      WHERE org_id = ${orgId} AND register_id = 'bank_transactions'`;
      yield* sql`UPDATE kin_records SET sensitive = 0, marked_by_person_id = NULL
      WHERE org_id = ${orgId} AND key = 'BNK-16'`;
      expect.soft(yield* agentKeys("BNK-16"), "renamed bank list").not.toContain("BNK-16");
      expect.soft((yield* agentKeys("SUB-4"))[0]).toBe("SUB-4");
      expect.soft((yield* agentKeys("W-3"))[0]).toBe("W-3");
      yield* sql`UPDATE kin_wakeups SET status = 'completed' WHERE wakeup_id = 'wake'`;
      yield* sql`DELETE FROM kin_events WHERE event_id = 'ask-event'`;
      yield* sql`DELETE FROM kin_wakeups WHERE wakeup_id = 'wake'`;
      yield* sql`DELETE FROM kin_messages WHERE message_id = 'ask'`;
      yield* turn("mate", "shared");
      const zoyaSees = yield* Effect.forEach(
        [
          "EXP-25",
          "EXP-26",
          "BNK-16",
          "BKS-1",
          "W-3",
          "D-19",
          "D-21",
          "P-8",
          "SB-1",
          "SB-2",
          "YM-2",
        ],
        (key) => agentKeys(key).pipe(Effect.map((found) => [key, found.includes(key)] as const)),
      );
      expect.soft(zoyaSees.filter(([, found]) => found)).toEqual([]);
      expect.soft((yield* agentKeys("YM-1"))[0]).toBe("YM-1");
      expect.soft((yield* agentKeys("P-9"))[0]).toBe("P-9");
      // An identifier that matches no word still widens to any word, as a missing one does.
      const widened = (text: string) =>
        LeadDocs.searchTool(scopeOf(lead), { text }).pipe(Effect.map(({ widened }) => widened));
      expect.soft(yield* widened("ym 1")).toBeUndefined();
      expect.soft(yield* widened("ym 999")).toBe(yield* widened("ym 1"));
    }).pipe(Effect.provide(layer)),
);

it.effect.each([
  ["Kin-created", false],
  ["adopted", true],
] as const)("Work search finds the %s bank entry only for readers of the list", ([, adopted]) =>
  Effect.gen(function* () {
    yield* seed;
    if (adopted)
      yield* defineList(
        orgId,
        {
          _tag: "new",
          id: "bank_ledger",
          name: "Bank Transactions",
          prefix: "BT",
          definition: {
            noun: "transaction",
            states: ["open", "done", "dropped"],
            stateLabels: {},
            defaultState: "open",
            categories: [],
            fields: [],
            sensitive: true,
            amount: true,
            currency: "USD",
          },
        },
        0,
      );
    const bank = yield* ensureBankList(orgId, 0);
    const list = bank.id;
    const records = yield* KinRecords.KinRecords;
    const { row } = yield* records.create(
      orgId,
      { actor: { _tag: "system" }, via: "import" },
      {
        list,
        originKey: "bank:687e47da73494428b040c719cccf531b",
        title: "Juniper Cold Chain",
        owner: { _tag: "person", personId: ownerId },
        amount: { minor: 23700, currency: "USD" },
        sensitive: true,
      },
    );
    const member = { _tag: "person" as const, orgId, personId: mateId };
    const text = "Juniper Cold";
    const input = { orgId, text, everything: true } as const;
    assert.lengthOf((yield* Work.list([member], { orgId, list })).records, 0);
    assert.lengthOf((yield* OwnerDocs.search([member], input)).hits, 0);
    assert.lengthOf((yield* OwnerDocs.search([owner], { orgId, text, kinds: ["docs"] })).hits, 0);
    assert.lengthOf((yield* Work.list([owner], { orgId, list })).records, 1);
    const identifier = `#${row.key.toLowerCase().replace("-", " ")}`;
    expect
      .soft(
        (yield* Work.list([owner], { orgId, list, text: identifier })).records.map(
          (record) => record.key,
        ),
      )
      .toEqual([row.key]);
    assert.lengthOf((yield* Work.list([member], { orgId, list, text: identifier })).records, 0);
    const findBankTitle = () =>
      OwnerDocs.search([owner], input).pipe(
        Effect.map(({ hits }) =>
          hits.map((hit) => ({
            key: hit.key,
            bankTransaction: hit.kind === "memory" ? undefined : hit.bankTransaction,
          })),
        ),
      );
    const expected = [{ key: row.key, bankTransaction: true as const }];
    assert.deepStrictEqual(yield* findBankTitle(), expected);
    assert.strictEqual((yield* Work.get([owner], { orgId, key: row.key })).key, row.key);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DROP TABLE IF EXISTS kin_search`;
    assert.deepStrictEqual(yield* findBankTitle(), expected);
    assert.lengthOf((yield* OwnerDocs.search([member], input)).hits, 0);
  }).pipe(Effect.provide(layer)),
);

it.effect("a search for a doc's kind finds every doc of that kind, singular or plural", () =>
  Effect.gen(function* () {
    yield* seed;
    assert.strictEqual(yield* seedPlaybooks(orgId, ownerId), PLAYBOOK_SEEDS.length);
    yield* newDoc("Invented notes with no kind word.", { title: "Invented notes" });
    const every = PLAYBOOK_SEEDS.map((one) => one.title).toSorted();
    const searched = (text: string) =>
      search(orgId, { text, limit: 10, viewer: "owner", scope: KIN_OWNER_LEVEL }).pipe(
        Effect.map(({ hits }) => hits.map((hit) => hit.title).toSorted()),
      );
    const listed = (text: string) =>
      OwnerDocs.list([owner], { orgId, text }).pipe(
        Effect.map(({ docs }) => docs.map((doc) => doc.title).toSorted()),
      );
    for (const text of ["playbook", "Playbooks"]) {
      assert.deepStrictEqual(yield* searched(text), every);
      assert.deepStrictEqual(yield* listed(text), every);
    }
    // The one that says "playbook" in its text ranks above those that are only of the kind.
    const [first] = (yield* search(orgId, {
      text: "playbook",
      limit: 10,
      viewer: "owner",
      scope: KIN_OWNER_LEVEL,
    })).hits;
    assert.strictEqual(first?.title, "Reviewing and merging code");
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DROP TABLE kin_search`;
    assert.deepStrictEqual(yield* searched("playbooks"), every);
  }).pipe(Effect.provide(layer)),
);

it.effect("the Docs list filters by words in a title or the latest text, on the host", () =>
  Effect.gen(function* () {
    yield* seed;
    const made = yield* newDoc();
    yield* newDoc("Invented hiring notes for the spring.", { title: "Invented hiring plan" });
    const titles = (text: string) =>
      OwnerDocs.list([owner], { orgId, text, limit: 1 }).pipe(
        Effect.map((page) => [page.docs.map((doc) => doc.title), page.total] as const),
      );
    // Both match and only one fits the page: the count is of every match, not of loaded rows.
    assert.deepStrictEqual(yield* titles("INVENTED"), [["Invented launch plan"], 2]);
    assert.deepStrictEqual(yield* titles("spring"), [["Invented hiring plan"], 1]);
    assert.deepStrictEqual(yield* titles("  starter costs "), [["Invented launch plan"], 1]);
    // Words only an older version had no longer find it.
    yield* Docs.edit(
      orgId,
      agentWriter(lead),
      {},
      { key: made.row.key },
      {
        operations: [
          {
            op: "replace_section",
            section: "pricing",
            hash: section(plan, "pricing").hash,
            text: "Nothing decided.",
          },
        ],
        summary: "Cleared the price",
        originKey: "clear-pricing",
      },
    );
    assert.deepStrictEqual(yield* titles("starter costs"), [[], 0]);
    assert.deepStrictEqual(yield* titles("100%_"), [[], 0]);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "a doc has a kind and one home, filed by its agent or the owner, and the list filters by both",
  () =>
    Effect.gen(function* () {
      yield* seed;
      const records = yield* KinRecords.KinRecords;
      const client = yield* records.create(orgId, agentWriter(lead), {
        list: "clients",
        originKey: "client",
        title: "Invented Acme",
        owner: { _tag: "agent", agentId: lead },
        category: "client",
      });
      const playbook = yield* newDoc("How we chase invented invoices.", {
        title: "Invented chasing playbook",
        kind: "playbook",
        company: true,
      });
      const loose = yield* newDoc("Loose invented notes.", { title: "Invented loose notes" });
      yield* newDoc("An invented quarter.", { title: "Invented report", kind: "report" });
      const listed = (input: Partial<Parameters<typeof OwnerDocs.list>[1]>) =>
        OwnerDocs.list([owner], { orgId, ...input }).pipe(
          Effect.map((page) => page.docs.map((doc) => [doc.title, doc.kind, doc.company ?? false])),
        );
      assert.deepStrictEqual(yield* listed({ home: "company" }), [
        ["Invented chasing playbook", "playbook", true],
      ]);
      assert.deepStrictEqual(yield* listed({ kind: "other" }), [
        ["Invented loose notes", "other", false],
      ]);
      assert.deepStrictEqual(
        (yield* listed({ home: "unfiled" })).map(([title]) => title).toSorted(),
        ["Invented loose notes", "Invented report"],
      );
      // The owner files it under a client: it leaves Unfiled, keeps no company mark, takes a kind.
      const filed = yield* OwnerDocs.file([owner], {
        orgId,
        key: loose.row.key,
        rev: loose.row.rev,
        kind: "notes",
        party: client.row.key,
      });
      assert.deepStrictEqual(
        [filed.kind, filed.party?.key, filed.company],
        ["notes", client.row.key, undefined],
      );
      // A stale revision is refused; the company home clears the client.
      const stale = yield* OwnerDocs.file([owner], {
        orgId,
        key: loose.row.key,
        rev: loose.row.rev,
        company: true,
      }).pipe(Effect.flip);
      assert.strictEqual(reasonOf(stale), "conflict");
      const moved = yield* OwnerDocs.file([owner], {
        orgId,
        key: loose.row.key,
        rev: filed.rev,
        company: true,
      });
      assert.deepStrictEqual([moved.party, moved.company], [undefined, true]);
      // An agent's move to a client takes the company mark off the playbook.
      yield* Docs.move(
        orgId,
        agentWriter(lead),
        { key: playbook.row.key },
        { partyId: client.row.recordId },
      );
      assert.deepStrictEqual(
        (yield* listed({ home: "company" })).map(([title]) => title),
        ["Invented loose notes"],
      );
      // Only the owner files docs.
      const mate = { _tag: "person" as const, orgId, personId: mateId };
      const refused = yield* OwnerDocs.file([mate], {
        orgId,
        key: loose.row.key,
        rev: moved.rev,
        kind: "spec",
      }).pipe(Effect.flip);
      assert.notStrictEqual(reasonOf(refused), undefined);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "a doc keeps the images, charts and visuals its markdown shows, only from where its writer could see them",
  () => {
    const pages: Array<string> = [];
    const store = Layer.mock(KinAttachmentStore)({
      storePage: (html) =>
        Effect.sync(() => {
          pages.push(html);
          return `kin-chat-page-${pages.length}-html`;
        }),
    });
    return Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO kin_messages (message_id, org_id, chat_id, seq, author_kind, author_person_id,
        author_member_id, author_role, kind, body, mentions_json, status, created_at, attachments_json)
      VALUES ('photo', ${orgId}, 'lead-chat', 2, 'human', ${ownerId}, 'lead-chat-owner', 'owner', 'text',
        'Our invented logo', '[]', 'posted', ${at},
        '[{"id":"kin-chat-logo-png","type":"image","name":"logo.png","mimeType":"image/png","sizeBytes":10}]')`;
      yield* sql`INSERT INTO kin_message_attachments (attachment_id, org_id, chat_id, message_id)
      VALUES ('kin-chat-logo-png', ${orgId}, 'lead-chat', 'photo')`;
      const inChat = { ...agentWriter(lead), chatId: KinChatId.make("lead-chat") };
      const chart = JSON.stringify({
        chart: "bar",
        title: "Invented signups",
        unit: { kind: "count" },
        labels: ["W1", "W2"],
        series: [{ name: "Signups", values: [3, 5] }],
      });
      const page = '<h1>Invented funnel</h1><img src="kin-file:kin-chat-logo-png">';
      const body = [
        "# Invented report",
        "",
        "![Our logo](kin-file:kin-chat-logo-png)",
        "",
        "```kin_chart",
        chart,
        "```",
        "",
        "```kin_visual Invented funnel",
        page,
        "```",
        "",
      ].join("\n");
      const create = (text: string, writer: KinRecords.Writer, origin: string) =>
        Docs.create(
          orgId,
          writer,
          {},
          {
            title: "Invented report",
            body: text,
            owner: { _tag: "agent", agentId: lead },
            summary: "Created",
            originKey: origin,
          },
        );
      for (const [text, writer, says] of [
        [body, agentWriter(lead), "kin-file:kin-chat-logo-png is not a file in this chat"],
        [body.replace('"bar"', '"pie_ish"'), inChat, "A kin_chart block must hold"],
        [
          body.replace("kin_visual Invented funnel", "kin_visual"),
          inChat,
          "A kin_visual block: A visual needs a title",
        ],
      ] as const) {
        const refused = yield* Effect.flip(create(text, writer, `refused:${says}`));
        assert.strictEqual(reasonOf(refused), "invalid_state");
        assert.include(refused.message, says);
      }
      assert.deepStrictEqual(pages, []);
      assert.deepStrictEqual(yield* sql`SELECT * FROM kin_doc_files`, []);

      const created = yield* create(body, inChat, "made");
      const { key } = created.row;
      const detail = yield* OwnerDocs.get([owner], { orgId, key });
      assert.deepStrictEqual(
        detail.embeds?.map((embed) => embed._tag),
        ["chart", "visual"],
      );
      assert.deepInclude(detail.embeds![0]!, { _tag: "chart" });
      assert.deepStrictEqual(detail.embeds![1], {
        _tag: "visual",
        title: "Invented funnel",
        attachmentId: "kin-chat-page-1-html",
        height: 360,
      });
      assert.deepStrictEqual(pages, [page]);
      const files = sql`SELECT attachment_id AS id, mime_type AS mime, page_sha256 IS NOT NULL AS page
      FROM kin_doc_files WHERE record_id = ${created.row.recordId} ORDER BY attachment_id`;
      assert.deepStrictEqual(yield* files, [
        { id: "kin-chat-logo-png", mime: "image/png", page: 0 },
        { id: "kin-chat-page-1-html", mime: "text/html", page: 1 },
      ]);
      // A later version, even from a turn with no chat, keeps the doc's own files and its page once.
      yield* Docs.edit(
        orgId,
        agentWriter(lead),
        {},
        { key },
        {
          operations: [{ op: "append", text: "More invented notes." }],
          summary: "Added notes",
          originKey: "append",
        },
      );
      assert.deepStrictEqual(pages, [page]);
      assert.lengthOf(yield* files, 2);
      // Another doc may show that file, but only for a writer who can read the doc it is from.
      yield* sql`INSERT INTO kin_doc_files (org_id, record_id, attachment_id, mime_type, page_sha256, created_at)
        VALUES (${orgId}, 'not-a-doc', 'kin-chat-stray-png', 'image/png', NULL, ${at})`;
      const reuse = (writer: KinRecords.Writer, id: string, origin: string) =>
        create(`# Invented reuse\n\n![Logo](kin-file:${id})`, writer, origin);
      const mate: KinRecords.Writer = { actor: { _tag: "person", personId: mateId }, via: "owner" };
      for (const [writer, id] of [
        [mate, "kin-chat-logo-png"],
        [agentWriter(lead), "kin-chat-stray-png"],
      ] as const) {
        const refused = yield* Effect.flip(reuse(writer, id, `reuse:${id}:${writer.actor._tag}`));
        assert.include(
          refused.message,
          `kin-file:${id} is not a file in this chat or in another doc`,
        );
      }
      yield* reuse(agentWriter(lead), "kin-chat-logo-png", "reuse:lead");
    }).pipe(Effect.provide(Layer.merge(store, layer)));
  },
);

it.effect(
  "a playbook's kin block is checked on every write, read by the threshold, and seeded once",
  () =>
    Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      const writer = agentWriter(lead);
      const block = (lines: string) =>
        `# Invented chasing\n\nChase politely.\n\n\`\`\`kin\n${lines}\n\`\`\`\n`;
      const refusal = <A, R>(effect: Effect.Effect<A, KinChatError, R>) =>
        Effect.flip(effect).pipe(Effect.map((error) => error.message));
      const chase = () =>
        playbookThreshold(orgId, "chase_invoice_after_days").pipe(
          Effect.map(({ value, from }) => [value, from._tag === "playbook" ? from.key : "default"]),
        );

      assert.deepStrictEqual(yield* chase(), [10, "default"]);
      assert.include(
        yield* refusal(
          newDoc(block("chase_invoice_after_days: 500"), { title: "Too long", kind: "playbook" }),
        ),
        "chase invoice after days must be 1 to 120 days; nothing was changed",
      );
      assert.include(
        yield* refusal(newDoc(block("chase_after: 5"), { title: "Unknown", kind: "playbook" })),
        "chase_after isn't a playbook setting",
      );
      const docs = yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM kin_records
        WHERE org_id = ${orgId} AND register_id = 'docs'`;
      assert.strictEqual(docs[0]?.count, 0);

      const money = yield* newDoc(block("chase_invoice_after_days: 10"), {
        title: "Invented chasing money",
        kind: "playbook",
        company: true,
      });
      const key = money.row.key;
      const edit = (find: string, replace: string, originKey: string) =>
        Docs.edit(
          orgId,
          writer,
          {},
          { key },
          {
            operations: [{ op: "replace_phrase", find, replace }],
            summary: "Chase sooner",
            originKey,
          },
        );
      yield* edit("after_days: 10", "after_days: 7", "seven");
      assert.deepStrictEqual(yield* chase(), [7, key]);
      assert.include(
        yield* refusal(edit("after_days: 7", "after_days: 0", "zero")),
        "must be 1 to 120 days",
      );
      assert.strictEqual((yield* Docs.versionOf(orgId, money.row.recordId))!.version, 2);
      assert.deepStrictEqual(yield* chase(), [7, key]);

      // A second playbook can't set the same key; a client's own playbook may, for that client.
      assert.include(
        yield* refusal(
          newDoc(block("chase_invoice_after_days: 3"), { title: "Dup", kind: "playbook" }),
        ),
        `already set in ${key}`,
      );
      const records = yield* KinRecords.KinRecords;
      const client = yield* records.create(orgId, writer, {
        list: "clients",
        originKey: "client",
        title: "Invented Lumen",
        owner: { _tag: "agent", agentId: lead },
        category: "client",
      });
      yield* newDoc(block("chase_invoice_after_days: 20"), {
        title: "Invented Lumen pays late",
        kind: "playbook",
        partyId: client.row.recordId,
      });
      assert.strictEqual(
        (yield* playbookThreshold(orgId, "chase_invoice_after_days", client.row.recordId)).value,
        20,
      );
      assert.include(
        yield* refusal(
          newDoc(block("overloaded_load: 3"), {
            title: "Lumen load",
            kind: "playbook",
            partyId: client.row.recordId,
          }),
        ),
        "belongs in a company playbook",
      );

      // Restoring, or filing a doc as a playbook, checks it the same way.
      const notes = yield* newDoc(block("chase_invoice_after_days: 4"), { title: "Old notes" });
      assert.include(
        yield* refusal(Docs.move(orgId, writer, { key: notes.row.key }, { kind: "playbook" })),
        `already set in ${key}`,
      );
      yield* edit("chase_invoice_after_days: 7", "", "drop");
      yield* newDoc(block("chase_invoice_after_days: 12"), {
        title: "Takes over",
        kind: "playbook",
      });
      assert.include(
        yield* refusal(
          Docs.restore(orgId, writer, {}, { key }, { version: 2, latest: 3, originKey: "back" }),
        ),
        "already set in",
      );
      assert.strictEqual((yield* chase())[0], 12);

      // The default set lands once, and an archived seed stays archived.
      const boss = KinPersonId.make("boss");
      yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at)
        VALUES (${boss}, ${elsewhere}, 'boss', 'Boss', ${at})`;
      assert.strictEqual(yield* seedPlaybooks(elsewhere, boss), PLAYBOOK_SEEDS.length);
      const index = yield* playbookIndex(elsewhere);
      assert.strictEqual(index.length, PLAYBOOK_SEEDS.length);
      assert.match(index[0]!, /^D-\d+ Taking on a client: Someone new wants work from us/);
      yield* sql`UPDATE kin_records SET state = 'dropped' WHERE org_id = ${elsewhere}
        AND title = 'Chasing money'`;
      assert.strictEqual(yield* seedPlaybooks(elsewhere, boss), 0);
      assert.strictEqual((yield* playbookIndex(elsewhere)).length, PLAYBOOK_SEEDS.length - 1);
      assert.strictEqual(
        (yield* playbookThreshold(elsewhere, "chase_invoice_after_days")).from._tag,
        "default",
      );
      assert.strictEqual((yield* playbookThreshold(elsewhere, "overloaded_load")).value, 8);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "every live agent gets a character only owner-level people read, and a host set keeps its history",
  () =>
    Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE kin_leads SET domain = 'finance' WHERE agent_id = ${lead}`;
      yield* sql`UPDATE kin_leads SET domain = 'invented-seat' WHERE agent_id = ${other}`;
      assert.strictEqual(yield* seedCharacters(orgId), 2);
      assert.strictEqual(yield* seedCharacters(orgId), 0);
      const [mine, theirs] = yield* characters(orgId);
      // The finance seat reads Kin's finance part, its own empty; a starter, from its charter, for the other.
      assert.strictEqual(mine!.body.trim(), "");
      assert.include(mine!.kin, "Money is real when it is in the bank");
      assert.include(theirs!.body, "This is a starter character.");
      assert.isUndefined(theirs!.kin);
      assert.strictEqual(
        parseCharacter(mine!.kin ?? "").colleagues?.startsWith("Cynical and exact"),
        true,
      );
      assert.notInclude(parseCharacter(mine!.kin ?? "").voice, "## Examples");
      // A teammate can't find it, by key or by search; the owner's level can.
      const hidden = yield* Effect.flip(
        Docs.docRow(orgId, { key: mine!.key }, viewerOfPeople([mateId])),
      );
      assert.strictEqual(hidden.reason, "not_found");
      assert.strictEqual(
        (yield* Docs.docRow(orgId, { key: mine!.key }, KIN_OWNER_LEVEL)).key,
        mine!.key,
      );
      // Docs marks it by its origin, so the phone's Docs can leave it out; other docs are unmarked.
      yield* newDoc();
      const listed = (yield* OwnerDocs.list([owner], { orgId })).docs;
      assert.deepStrictEqual(listed.map((doc) => [doc.title, doc.character === true]).toSorted(), [
        ["Invented launch plan", false],
        ["Lead lead's character", true],
        ["Lead other's character", true],
      ]);
      assert.isTrue((yield* OwnerDocs.get([owner], { orgId, key: mine!.key })).character);
      // The owner's own text from the host is a new version; the old one stays in its history.
      const own = "# Finance\n\nTo colleagues: Invented line.\n\nInvented voice.\n";
      assert.strictEqual((yield* setCharacter(orgId, lead, own)).outcome, "set");
      assert.strictEqual((yield* setCharacter(orgId, lead, own)).outcome, "unchanged");
      const record = yield* Docs.docRow(orgId, { key: mine!.key }, KIN_OWNER_LEVEL);
      assert.deepStrictEqual(
        (yield* Docs.history(orgId, record.recordId, { limit: 5 })).map((one) => one.version),
        [2, 1],
      );
      assert.include((yield* characters(orgId))[0]!.body, "Invented voice.");
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "a doc's chat of origin opens for those in it; owner, co-owner or member outside it reads only its agent",
  () =>
    Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      const coOwnerId = KinPersonId.make("co-owner");
      yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, access, created_at)
        VALUES (${coOwnerId}, ${orgId}, 'co', 'Co', 'co_owner', ${at})`;
      yield* sql`UPDATE kin_people SET sees_docs = 1 WHERE person_id = ${mateId}`;
      const chatId = KinChatId.make("lead-chat");
      const { row } = yield* newDoc(plan, {
        source: { chatId, messageId: KinMessageId.make("ask") },
      });
      // Shared with the team, as the play-test's brief was.
      yield* sql`UPDATE kin_records SET team_shared = 1 WHERE record_id = ${row.recordId}`;
      const origin = (personId: KinPersonId) =>
        OwnerDocs.get([{ _tag: "person", orgId, personId }], { orgId, key: row.key }).pipe(
          Effect.map(({ links }) => links.filter((link) => link.kind === "message")),
        );
      const opens = { chatId, label: null, target: "ask" };
      const closed = { chatId: null, label: null, closedChat: { agent: "Lead lead" } };
      assert.deepInclude((yield* origin(ownerId))[0]!, opens);
      assert.notProperty((yield* origin(ownerId))[0]!, "closedChat");
      assert.deepInclude((yield* origin(coOwnerId))[0]!, closed);
      assert.deepInclude((yield* origin(mateId))[0]!, closed);
      // Once in the chat, the member follows the link as the owner does.
      yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at)
        VALUES ('lead-chat-mate', ${orgId}, ${chatId}, 'person', ${mateId}, 'member', ${at})`;
      assert.deepInclude((yield* origin(mateId))[0]!, opens);
      // The owner who left it reads it closed too.
      yield* sql`UPDATE kin_chat_members SET left_at = ${at} WHERE member_id = 'lead-chat-owner'`;
      assert.deepInclude((yield* origin(ownerId))[0]!, closed);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "playbooks are the team's to read, until the owner marks one private: then it is hidden from them",
  () =>
    Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE kin_people SET sees_docs = 1 WHERE person_id = ${mateId}`;
      assert.strictEqual(yield* seedPlaybooks(orgId, ownerId), PLAYBOOK_SEEDS.length);
      const mate = { _tag: "person" as const, orgId, personId: mateId };
      const listed = (yield* OwnerDocs.list([mate], { orgId })).docs;
      assert.lengthOf(listed, PLAYBOOK_SEEDS.length);
      const chasing = listed.find((doc) => doc.title === "Chasing money")!;
      const other = listed.find((doc) => doc.key !== chasing.key)!;
      const found = (text: string) =>
        OwnerDocs.search([mate], { orgId, text }).pipe(
          Effect.map(({ hits }) => hits.map((hit) => hit.key)),
        );
      assert.include(yield* found("chasing"), chasing.key);

      yield* OwnerDocs.label([owner], { orgId, key: chasing.key, sensitive: true });
      assert.notInclude(
        (yield* OwnerDocs.list([mate], { orgId })).docs.map((doc) => doc.key),
        chasing.key,
      );
      assert.strictEqual(
        reasonOf(yield* Effect.flip(OwnerDocs.get([mate], { orgId, key: chasing.key }))),
        "not_found",
      );
      assert.notInclude(yield* found("chasing"), chasing.key);
      // An agent working for them reads the rest and never the private one.
      yield* turn("mate", "shared");
      assert.strictEqual(
        reasonOf(yield* Effect.flip(LeadDocs.read(scopeOf(lead), { key: chasing.key }))),
        "not_found",
      );
      assert.strictEqual((yield* LeadDocs.read(scopeOf(lead), { key: other.key })).key, other.key);
      assert.strictEqual(
        (yield* OwnerDocs.get([owner], { orgId, key: chasing.key })).key,
        chasing.key,
      );
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "What we sell is found by its origin key and made once, kept by the sales agent; archived, it leaves the pinned read until started again",
  () =>
    Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE kin_leads SET domain = 'chief-of-staff' WHERE agent_id = ${lead}`;
      yield* sql`UPDATE kin_leads SET domain = 'sales' WHERE agent_id = ${other}`;
      const mate = { _tag: "person" as const, orgId, personId: mateId };
      const pinned = () => OwnerDocs.list([owner], { orgId, whatWeSell: true });
      assert.isUndefined(yield* findOfferings(orgId));
      assert.lengthOf((yield* pinned()).docs, 0);

      // A new company's answer to the set-up question opens it, one line, never a heading.
      const start = OwnerDocs.startWhatWeSell([owner], {
        orgId,
        sells: "# A mobile puzzle game,\npaid in-app and by subscription",
      });
      const [first, second] = yield* Effect.all([start, start], { concurrency: 2 });
      assert.isTrue(
        first.body.startsWith(
          "# What we sell\n\nA mobile puzzle game, paid in-app and by subscription\n\n## Who is a good customer for us\n",
        ),
      );
      assert.strictEqual(first.latest.summary, "Started from the set-up question");
      assert.strictEqual(first.key, second.key);
      const [made] = yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM kin_records
        WHERE org_id = ${orgId} AND origin_key = ${OFFERINGS_ORIGIN}`;
      assert.strictEqual(made!.count, 1);
      assert.strictEqual(first.latest.version, 1);
      assert.deepStrictEqual(first.owner, { _tag: "agent", agentId: other });
      assert.strictEqual(first.company, true);
      assert.strictEqual(first.kind, "other");
      assert.isFalse(first.sensitive);
      assert.deepStrictEqual(offeringsIndex(first.body), [
        "Who is a good customer for us",
        "Our first offering",
      ]);
      assert.strictEqual(first.whatWeSell, true);
      assert.deepStrictEqual(
        (yield* pinned()).docs.map((doc) => [doc.key, doc.whatWeSell]),
        [[first.key, true]],
      );
      // Only the owner level starts it.
      assert.strictEqual(
        reasonOf(yield* Effect.flip(OwnerDocs.startWhatWeSell([mate], { orgId }))),
        "not_allowed",
      );

      // Archived, it is no longer pinned; started again, the same doc comes back as it was left.
      yield* Docs.move(orgId, agentWriter(other), { key: first.key }, { archived: true });
      assert.lengthOf((yield* pinned()).docs, 0);
      const again = yield* OwnerDocs.startWhatWeSell([owner], { orgId, sells: "Invented candles" });
      assert.strictEqual(again.key, first.key);
      assert.strictEqual(again.body, first.body);
      assert.isFalse(again.archived);
      assert.strictEqual(again.latest.version, 1);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "an agent's doc_create with whatWeSell starts the one What we sell, then gives its key; a teammate's turn can't",
  () =>
    Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* turn();
      // An ordinary doc titled like it is left as it is; the flagged call makes the real one.
      const plain = yield* LeadDocs.create(scopeOf(lead), {
        sourceEventId: "ask-event",
        title: "What we sell",
        body: "## Old list\nLedgerline.",
        company: true,
      });
      const body =
        "# What we sell\n\n## Who is a good customer for us\nInvented warehouses.\n\n## Ledgerline stock counts\nCounts stock for 380 a warehouse.\n";
      const start = (text: string) =>
        LeadDocs.create(scopeOf(lead), {
          sourceEventId: "ask-event",
          title: "Our offerings",
          body: text,
          sensitive: true,
          whatWeSell: true,
        });
      const made = yield* start(body);
      assert.notStrictEqual(made.key, plain.key);
      assert.deepInclude(made, {
        title: "What we sell",
        version: 1,
        changed: true,
        kind: "other",
        company: true,
      });
      assert.isUndefined(made.sensitive);
      assert.notProperty(made, "note");
      assert.strictEqual((yield* findOfferings(orgId))?.key, made.key);
      const pinned = () => OwnerDocs.list([owner], { orgId, whatWeSell: true });
      assert.deepStrictEqual(
        (yield* pinned()).docs.map((doc) => [doc.key, doc.whatWeSell]),
        [[made.key, true]],
      );
      const index = yield* offeringsPromptIndex(orgId, KIN_OWNER_LEVEL);
      assert.deepStrictEqual(index._tag === "index" ? index.index.sections : index._tag, [
        "Who is a good customer for us",
        "Ledgerline stock counts",
      ]);
      assert.strictEqual(
        (yield* Docs.docRow(orgId, { key: plain.key }, KIN_OWNER_LEVEL)).title,
        "What we sell",
      );

      // Called again, it writes nothing and names the one there is.
      const again = yield* start("## Something else");
      assert.deepInclude(again, { key: made.key, version: 1, changed: false });
      assert.include("note" in again ? again.note : "", made.key);
      const [versions] = yield* sql<{ count: number }>`SELECT COUNT(*) AS count
        FROM kin_doc_versions v JOIN kin_records r ON r.org_id = v.org_id AND r.record_id = v.record_id
        WHERE r.org_id = ${orgId} AND r.origin_key = ${OFFERINGS_ORIGIN}`;
      assert.strictEqual(versions!.count, 1);

      // Archived, it comes back as the card's start brings it back.
      yield* Docs.move(orgId, agentWriter(lead), { key: made.key }, { archived: true });
      const back = yield* start(body);
      assert.deepInclude(back, { key: made.key, version: 1 });
      assert.notStrictEqual((yield* findOfferings(orgId))?.state, "dropped");
      assert.lengthOf((yield* pinned()).docs, 1);
    }).pipe(Effect.provide(layer)),
);

it.effect("a teammate's shared turn can't start What we sell, and nothing is written", () =>
  Effect.gen(function* () {
    yield* seed;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE kin_people SET sees_docs = 1 WHERE person_id = ${mateId}`;
    yield* turn("mate", "shared");
    const refused = yield* Effect.flip(
      LeadDocs.create(scopeOf(lead), {
        sourceEventId: "ask-event",
        title: "What we sell",
        body: "## Ledgerline\nInvented.",
        whatWeSell: true,
      }),
    );
    assert.strictEqual(reasonOf(refused), "not_allowed");
    assert.strictEqual(
      "message" in refused ? refused.message : "",
      "Only the owner or a co-owner starts What we sell, in a chat only they are in. Nothing was written.",
    );
    assert.isUndefined(yield* findOfferings(orgId));
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "a proposal refused for a teammate in their own chat says to draft it for the owner; in a group it doesn't",
  () =>
    Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO kin_session_bindings (session_id, org_id, person_id, bound_at)
        VALUES ('s-mate', ${orgId}, ${mateId}, 0)`;
      yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, direct_key, last_seq, created_at)
        VALUES ('mate-chat', ${orgId}, 'direct', ${`${mateId}:${lead}`}, 1, ${at})`;
      yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at)
        VALUES ('mate-chat-mate', ${orgId}, 'mate-chat', 'person', ${mateId}, 'owner', ${at})`;
      yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, agent_id, role, joined_at)
        VALUES ('mate-chat-lead', ${orgId}, 'mate-chat', 'agent', ${lead}, 'member', ${at})`;
      yield* sql`INSERT INTO kin_messages (message_id, org_id, chat_id, seq, author_kind, author_person_id,
          author_member_id, author_role, kind, body, mentions_json, status, created_at)
        VALUES ('ask', ${orgId}, 'mate-chat', 1, 'human', ${mateId}, 'mate-chat-mate', 'owner', 'text',
          'Draft the invented proposal for Acme', '[]', 'posted', ${at})`;
      yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, thread_id, model, started_at, status,
          event_ids, audience)
        VALUES ('wake', ${orgId}, ${lead}, 'lead-thread', 'test', 0, 'running', '["ask-event"]', 'shared')`;
      const event = {
        _tag: "chat.message",
        orgId,
        agentId: lead,
        eventId: "ask-event",
        receivedAt: at,
        dedupeKey: null,
        provenance: { _tag: "human", personId: mateId, memberId: "mate-chat-mate" },
        chatId: "mate-chat",
        messageId: "ask",
      };
      yield* sql`INSERT INTO kin_events (event_id, org_id, agent_id, tag, priority, json, received_at,
          queued_at, state, wakeup_id)
        VALUES ('ask-event', ${orgId}, ${lead}, 'chat.message', 'P0', ${JSON.stringify(event)}, 0, 0,
          'claimed', 'wake')`;
      const propose = Effect.flip(
        LeadDocs.create(scopeOf(lead), {
          sourceEventId: "ask-event",
          title: "Invented proposal for Acme",
          kind: "proposal",
          body: "## Scope\n\nInvented scope.\n\n## Price\n\nLeft for the owner.",
        }),
      );
      const refused = yield* propose;
      assert.strictEqual(reasonOf(refused), "not_allowed");
      assert.strictEqual(
        "message" in refused ? refused.message : "",
        "Only the owner or a co-owner changes that. Nothing was written. Draft it for Owner instead: send it up with kin_ask to Owner, the draft as its detail and draft naming its kind and the client or deal key, keeping a price or term Mate gave, named as theirs, and leaving blank any other only Owner decides; Avalon Flow adds the buttons Approve and Changes first. Then tell Mate in one line that it is with Owner to approve.",
      );
      const docs = sql`SELECT 1 FROM kin_records WHERE org_id = ${orgId} AND register_id = 'docs'`;
      assert.lengthOf(yield* docs, 0);
      // A draft with no price files in their own chat, and with Docs on they read it there.
      yield* sql`UPDATE kin_people SET sees_docs = 1 WHERE person_id = ${mateId}`;
      const posted = yield* LeadDocs.create(scopeOf(lead), {
        sourceEventId: "ask-event",
        title: "Invented launch teaser",
        body: "Doors open on the 10th.",
      });
      assert.deepInclude(posted, { changed: true, kind: "other" });
      const mate = { _tag: "person" as const, orgId, personId: mateId };
      assert.strictEqual(
        (yield* OwnerDocs.get([mate], { orgId, key: posted.key })).key,
        posted.key,
      );
      assert.lengthOf(yield* docs, 1);
      // Their turn may revise the draft's text; its kind, its home and its title stay the owner's.
      const edited = yield* LeadDocs.edit(scopeOf(lead), {
        key: posted.key,
        sourceEventId: "ask-event",
        summary: "Moved the date",
        operations: [{ op: "replace_phrase", find: "the 10th", replace: "the 12th" }],
      });
      assert.strictEqual(edited.version, 2);
      for (const change of [
        { kind: "playbook" },
        { kind: "policy" },
        { company: true },
        { client: null, project: null, company: true },
      ] as const) {
        const moved = yield* Effect.flip(
          LeadDocs.move(scopeOf(lead), { key: posted.key, sourceEventId: "ask-event", ...change }),
        );
        assert.strictEqual(reasonOf(moved), "not_allowed", JSON.stringify(change));
      }
      const retitled = yield* Effect.flip(
        LeadDocs.edit(scopeOf(lead), {
          key: posted.key,
          sourceEventId: "ask-event",
          summary: "Renamed",
          operations: [{ op: "retitle", title: "Invented company rules" }],
        }),
      );
      assert.strictEqual(reasonOf(retitled), "not_allowed");
      const [kept] = yield* sql<{ category: string | null; fields: string }>`SELECT category,
          fields_json AS fields FROM kin_records WHERE org_id = ${orgId} AND key = ${posted.key}`;
      assert.isNull(kept!.category);
      assert.notInclude(kept!.fields, "company");
      // A doc they read but did not ask for is no draft of theirs: their turn changes none of it.
      const theirs = yield* newDoc(plan, {
        title: "Invented shared plan",
        company: true,
        originKey: "test:company-plan",
      });
      yield* sql`UPDATE kin_records SET asked_by_person_id = ${mateId},
          assigned_by_person_id = ${mateId}
        WHERE org_id = ${orgId} AND record_id = ${theirs.row.recordId}`;
      const notTheirs = yield* Effect.flip(
        LeadDocs.edit(scopeOf(lead), {
          key: theirs.row.key,
          sourceEventId: "ask-event",
          summary: "Moved the date",
          operations: [{ op: "replace_phrase", find: "the 10th", replace: "the 12th" }],
        }),
      );
      assert.strictEqual(reasonOf(notTheirs), "not_allowed");
      // Nor does an older doc merely attributed to their ask show to them: only one filed as theirs.
      const attributed = yield* newDoc(plan, {
        title: "Invented owner notes",
        originKey: "test:owner-notes",
      });
      yield* sql`UPDATE kin_records SET asked_by_person_id = ${mateId}
        WHERE org_id = ${orgId} AND record_id = ${attributed.row.recordId}`;
      const unseen = yield* Effect.flip(OwnerDocs.get([mate], { orgId, key: attributed.row.key }));
      assert.strictEqual(reasonOf(unseen), "not_found");
      // Filed under a project of theirs whose client they can't see: no client, and none shown.
      for (const [list, name, prefix] of [
        ["clients", "Clients", "C"],
        ["projects", "Projects", "P"],
      ] as const)
        yield* sql`INSERT INTO kin_registers (org_id, register_id, name, key_prefix, built_in,
            created_at) VALUES (${orgId}, ${list}, ${name}, ${prefix}, 1, 0) ON CONFLICT DO NOTHING`;
      yield* sql`INSERT INTO kin_records (org_id, record_id, register_id, key, title, owner_kind,
          owner_id, created_by_kind, origin_key, created_at, updated_at)
        VALUES (${orgId}, 'rec-acme', 'clients', 'C-9', 'Invented Acme', 'person', ${ownerId},
          'person', 'acme', 0, 0)`;
      yield* sql`INSERT INTO kin_records (org_id, record_id, register_id, key, title, state,
          owner_kind, owner_id, created_by_kind, origin_key, party_id, fields_json, created_at,
          updated_at)
        VALUES (${orgId}, 'rec-fitout', 'projects', 'P-9', 'Invented fit-out', 'open', 'person',
          ${ownerId}, 'person', 'fitout', 'rec-acme', ${JSON.stringify({ members: [`person:${mateId}`] })},
          0, 0)`;
      const onProject = yield* LeadDocs.create(scopeOf(lead), {
        sourceEventId: "ask-event",
        title: "Invented fit-out checklist",
        body: "Measure twice.",
        project: "P-9",
      });
      const [filedOn] = yield* sql<{ party: string | null; project: string | null }>`SELECT
          party_id AS party, project_id AS project FROM kin_records
        WHERE org_id = ${orgId} AND key = ${onProject.key}`;
      assert.deepStrictEqual(filedOn, { party: null, project: "rec-fitout" });
      assert.notProperty(onProject, "client");
      // The owner's own doc on that project names its client to them, never to her.
      const ownersOnProject = yield* newDoc(plan, {
        title: "Invented fit-out budget",
        projectId: "rec-fitout",
        originKey: "test:fitout-budget",
      });
      assert.strictEqual(ownersOnProject.row.partyId, "rec-acme");
      const asShown = yield* OwnerDocs.get([mate], { orgId, key: ownersOnProject.row.key });
      assert.notProperty(asShown, "party");
      assert.notInclude(
        JSON.stringify((yield* OwnerDocs.list([mate], { orgId })).docs),
        "Invented Acme",
      );
      const companyDraft = {
        sourceEventId: "ask-event",
        title: "Invented company teaser",
        body: "Doors open on the 10th.",
        draft: { kind: "mail" as const },
      };
      const companyRefusal = yield* Effect.flip(
        LeadDocs.create(scopeOf(lead), { ...companyDraft, company: true }),
      );
      assert.strictEqual(
        "message" in companyRefusal ? companyRefusal.message : "",
        "Nothing was written: a company doc is the owner's. Make it the client's or deal's doc instead (leave out company), with draft; its card has Send to Owner for the person in this chat to tap.",
      );
      const retried = yield* LeadDocs.create(scopeOf(lead), { ...companyDraft, project: "P-9" });
      assert.deepInclude(retried, { changed: true });

      // Their proposal as a draft to send up keeps its kind's label, and is theirs alone to read; a
      // label they ask for on anything else is still not theirs to give.
      const ownLabel = yield* Effect.flip(
        LeadDocs.create(scopeOf(lead), {
          sourceEventId: "ask-event",
          title: "Invented private teaser",
          body: "Doors open soon.",
          sensitive: true,
          draft: { kind: "mail" },
        }),
      );
      assert.strictEqual(reasonOf(ownLabel), "not_allowed");
      const pricedDraft = yield* LeadDocs.create(scopeOf(lead), {
        sourceEventId: "ask-event",
        title: "Invented priced proposal for Acme",
        kind: "proposal",
        body: "## Scope\n\nInvented scope.\n\n## Price\n\nLeft for the owner.",
        draft: { kind: "proposal" },
      });
      assert.deepInclude(pricedDraft, { kind: "proposal", sensitive: true, changed: true });
      const [labelled] = yield* sql<{ sensitive: number; marked: string | null; for: string }>`
        SELECT sensitive, marked_by_person_id AS marked,
          json_extract(fields_json, '$.draftFor') AS "for"
        FROM kin_records WHERE org_id = ${orgId} AND key = ${pricedDraft.key}`;
      assert.deepStrictEqual(labelled, { sensitive: 1, marked: null, for: mateId });
      assert.strictEqual(
        (yield* OwnerDocs.get([mate], { orgId, key: pricedDraft.key })).key,
        pricedDraft.key,
      );
      // A playbook sets how Kin works for everyone, so it stays the owner level's to file.
      const playbook = yield* Effect.flip(
        LeadDocs.create(scopeOf(lead), {
          sourceEventId: "ask-event",
          title: "Invented chasing rules",
          kind: "playbook",
          body: "Chase after two days.",
        }),
      );
      assert.strictEqual(reasonOf(playbook), "not_allowed");
      assert.lengthOf(yield* docs, 7);
      // A chat others share asks nobody outside it, so its refusal names no card.
      yield* sql`UPDATE kin_chats SET kind = 'team_group', direct_key = NULL WHERE chat_id = 'mate-chat'`;
      const inGroup = yield* propose;
      assert.strictEqual(
        "message" in inGroup ? inGroup.message : "",
        "Only the owner or a co-owner changes that.",
      );
      // A teammate's draft is filed only from their own chat, at their own word there.
      const fileIt = Effect.flip(
        LeadDocs.create(scopeOf(lead), {
          sourceEventId: "ask-event",
          title: "Invented launch reminder",
          body: "Doors open soon.",
        }),
      );
      const ownChatOnly =
        "A teammate's doc is filed only at their own word in their own chat with you. Nothing was written.";
      const grouped = yield* fileIt;
      assert.strictEqual("message" in grouped ? grouped.message : "", ownChatOnly);
      yield* sql`UPDATE kin_chats SET kind = 'direct', direct_key = ${`${mateId}:${lead}`}
        WHERE chat_id = 'mate-chat'`;
      yield* sql`UPDATE kin_messages SET origin_json = ${JSON.stringify({ messageId: "elsewhere" })}
        WHERE message_id = 'ask'`;
      const carried = yield* fileIt;
      assert.strictEqual("message" in carried ? carried.message : "", ownChatOnly);
      assert.lengthOf(yield* docs, 7);
    }).pipe(Effect.provide(layer)),
);

// A priced draft filed at a teammate's own word is hers alone to read below the owner level, and
// only while every version of it is hers; an owner's version, or an owner's label, ends it.
it.effect("a teammate's priced draft is hers to read until a version or a label is not hers", () =>
  Effect.gen(function* () {
    yield* seed;
    const sql = yield* SqlClient.SqlClient;
    const otherMate = KinPersonId.make("other-mate");
    const coOwner = KinPersonId.make("co-owner");
    yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at, access)
      VALUES (${otherMate}, ${orgId}, 'other-mate', 'Other Mate', ${at}, 'member'),
        (${coOwner}, ${orgId}, 'co-owner', 'Co Owner', ${at}, 'co_owner')`;
    yield* sql`UPDATE kin_people SET sees_docs = 1, sees_clients = 1, sees_money = 1
      WHERE person_id IN (${mateId}, ${otherMate})`;
    yield* sql`INSERT INTO kin_session_bindings (session_id, org_id, person_id, bound_at)
      VALUES ('s-mate', ${orgId}, ${mateId}, 0)`;
    /** A running turn of `agent` in `chat`, woken by `from`'s own message there. */
    const wake = Effect.fn("test.wake")(function* (
      id: string,
      agent: KinAgentId,
      chat: string,
      from: KinPersonId,
      audience: "owner_only" | "shared",
    ) {
      yield* sql`UPDATE kin_wakeups SET status = 'completed'
        WHERE agent_id = ${agent} AND status = 'running'`;
      yield* sql`INSERT INTO kin_messages (message_id, org_id, chat_id, seq, author_kind,
          author_person_id, author_member_id, author_role, kind, body, mentions_json, status,
          created_at)
        VALUES (${`${id}-ask`}, ${orgId}, ${chat}, (SELECT COALESCE(MAX(seq), 0) + 1
            FROM kin_messages WHERE org_id = ${orgId} AND chat_id = ${chat}), 'human', ${from},
          ${`${chat}-${from}`},
          'owner', 'text', 'Draft the invented proposal for Acme', '[]', 'posted', ${at})`;
      yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, thread_id, model,
          started_at, status, event_ids, audience)
        VALUES (${id}, ${orgId}, ${agent}, ${`${agent}-thread`}, 'test', 0, 'running',
          ${JSON.stringify([`${id}-event`])}, ${audience})`;
      const event = {
        _tag: "chat.message",
        orgId,
        agentId: agent,
        eventId: `${id}-event`,
        receivedAt: at,
        dedupeKey: null,
        provenance: { _tag: "human", personId: from, memberId: `${chat}-${from}` },
        chatId: chat,
        messageId: `${id}-ask`,
      };
      yield* sql`INSERT INTO kin_events (event_id, org_id, agent_id, tag, priority, json,
          received_at, queued_at, state, wakeup_id)
        VALUES (${`${id}-event`}, ${orgId}, ${agent}, 'chat.message', 'P0',
          ${JSON.stringify(event)}, 0, 0, 'claimed', ${id})`;
      return `${id}-event`;
    });
    const chatWith = Effect.fn("test.chatWith")(function* (
      chat: string,
      person: KinPersonId,
      agent: KinAgentId,
    ) {
      yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, direct_key, last_seq, created_at)
        VALUES (${chat}, ${orgId}, 'direct', ${`${person}:${agent}`}, 1, ${at})`;
      yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind,
          person_id, role, joined_at)
        VALUES (${`${chat}-${person}`}, ${orgId}, ${chat}, 'person', ${person}, 'owner', ${at})`;
      yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind,
          agent_id, role, joined_at)
        VALUES (${`${chat}-${agent}`}, ${orgId}, ${chat}, 'agent', ${agent}, 'member', ${at})`;
    });
    yield* chatWith("mate-chat", mateId, lead);
    yield* chatWith("co-chat", coOwner, other);
    yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id,
        role, joined_at)
      VALUES (${`other-chat-${ownerId}`}, ${orgId}, 'other-chat', 'person', ${ownerId}, 'owner', ${at})
      ON CONFLICT DO NOTHING`;
    const asked = yield* wake("mate-wake", lead, "mate-chat", mateId, "shared");
    const draft = (title: string) =>
      LeadDocs.create(scopeOf(lead), {
        sourceEventId: asked,
        title,
        kind: "proposal",
        body: `## Scope\n\nInvented scope for ${title}.\n\n## Price\n\nLeft for the owner.`,
        draft: { kind: "proposal" },
      });
    const mate = { _tag: "person" as const, orgId, personId: mateId };
    const others = [{ _tag: "person" as const, orgId, personId: otherMate }] as const;
    const reads = (who: typeof mate, key: KinRecordKey) =>
      Effect.isSuccess(OwnerDocs.get([who], { orgId, key }));
    const nobodyElse = Effect.fn("test.nobodyElse")(function* (key: KinRecordKey) {
      for (const who of others) {
        assert.isFalse(yield* reads(who, key), `${who.personId} reads ${key}`);
        assert.notInclude(
          (yield* OwnerDocs.search([who], {
            orgId,
            text: "invented scope",
            everything: true,
          })).hits.map((hit) => hit.key),
          key,
        );
      }
    });

    const first = yield* draft("Acme refit");
    assert.deepInclude(first, { kind: "proposal", sensitive: true, changed: true });
    assert.isTrue(yield* reads(mate, first.key));
    yield* nobodyElse(first.key);
    // She finds it by search, in the app and through her agent in her own turn.
    assert.include(
      (yield* OwnerDocs.search([mate], {
        orgId,
        text: "invented scope",
        everything: true,
      })).hits.map((hit) => hit.key),
      first.key,
    );
    assert.include(
      (yield* LeadDocs.searchTool(scopeOf(lead), { text: "invented scope" })).hits.map(
        (hit) => hit.key,
      ),
      first.key,
    );
    const identifier = `#${first.key.toLowerCase().replace("-", " ")}`;
    expect
      .soft((yield* OwnerDocs.list([mate], { orgId, text: identifier })).docs.map((doc) => doc.key))
      .toEqual([first.key]);
    expect
      .soft((yield* LeadDocs.searchTool(scopeOf(lead), { text: identifier })).hits[0]?.key)
      .toBe(first.key);
    // The page says who reads it: the owner is told it is hers too; she, that only she and owners.
    assert.deepStrictEqual((yield* OwnerDocs.get([owner], { orgId, key: first.key })).kindLabel, {
      reader: { name: "Mate" },
    });
    assert.deepStrictEqual((yield* OwnerDocs.get([mate], { orgId, key: first.key })).kindLabel, {
      reader: { name: "Mate", you: true },
    });
    // Whose draft it is reaches the owner's menu only.
    assert.deepStrictEqual((yield* OwnerDocs.get([owner], { orgId, key: first.key })).draftOf, {
      name: "Mate",
    });
    assert.notProperty(yield* OwnerDocs.get([mate], { orgId, key: first.key }), "draftOf");
    // The same call again in the same wake-up finds the doc it made, and says nothing is unwritten.
    const again = yield* draft("Acme refit");
    assert.strictEqual(again.key, first.key);
    assert.notInclude(again.note ?? "", "Nothing was written");
    const docs = sql<{ key: string }>`SELECT key FROM kin_records
      WHERE org_id = ${orgId} AND register_id = 'docs' ORDER BY key`;
    assert.lengthOf(yield* docs, 1);
    // Her own agent's edit in her own turn keeps her read.
    yield* LeadDocs.edit(scopeOf(lead), {
      key: first.key,
      sourceEventId: asked,
      summary: "Scope",
      operations: [
        { op: "replace_phrase", find: "Invented scope", replace: "Invented full scope" },
      ],
    });
    assert.isTrue(yield* reads(mate, first.key));
    // Her turn may not lift the label, raise it as hers, or change its kind; nor may her app.
    for (const change of [{ sensitive: true }, { kind: "quote" }, { kind: "other" }] as const) {
      const moved = yield* Effect.flip(
        LeadDocs.move(scopeOf(lead), { key: first.key, sourceEventId: asked, ...change }),
      );
      assert.strictEqual(reasonOf(moved), "not_allowed", JSON.stringify(change));
    }
    assert.isTrue(
      Exit.isFailure(
        yield* Effect.exit(OwnerDocs.label([mate], { orgId, key: first.key, sensitive: false })),
      ),
    );
    const [kept] = yield* sql<{ category: string; sensitive: number; marked: string | null }>`
      SELECT category, sensitive, marked_by_person_id AS marked FROM kin_records
      WHERE org_id = ${orgId} AND key = ${first.key}`;
    assert.deepStrictEqual(kept, { category: "proposal", sensitive: 1, marked: null });
    // A coding agent's key acting as her never carries it (`Docs.docRow` refuses what `keyHidden` names).
    const [firstRow] = yield* sql<{ id: string }>`SELECT record_id AS id FROM kin_records
      WHERE org_id = ${orgId} AND key = ${first.key}`;
    assert.isTrue((yield* keyHidden(orgId, [firstRow!.id])).has(firstRow!.id));

    // The owner's edit by hand ends her read.
    const handEdited = yield* draft("Acme hand edit");
    const page = yield* OwnerDocs.get([owner], { orgId, key: handEdited.key });
    const top = sectionsOf(page.body).find((one) => one.id !== "top")!;
    yield* OwnerDocs.editSection([owner], {
      orgId,
      key: handEdited.key,
      section: top.id,
      hash: top.hash,
      text: "## Scope\n\nInvented scope, and the real cost.",
      clientRequestId: "hand:acme",
    });
    assert.isFalse(yield* reads(mate, handEdited.key));
    assert.deepStrictEqual(
      (yield* OwnerDocs.get([owner], { orgId, key: handEdited.key })).kindLabel,
      {},
    );
    // So does the owner's agent's, in her own chat.
    const byAgent = yield* draft("Acme agent edit");
    const ownerAsked = yield* wake("owner-wake", other, "other-chat", ownerId, "owner_only");
    yield* LeadDocs.edit(scopeOf(other), {
      key: byAgent.key,
      sourceEventId: ownerAsked,
      summary: "Cost",
      operations: [{ op: "replace_phrase", find: "Left for the owner.", replace: "Our cost." }],
    });
    assert.isFalse(yield* reads(mate, byAgent.key));
    // Her search finds neither now.
    assert.notIncludeMembers(
      (yield* OwnerDocs.search([mate], {
        orgId,
        text: "invented scope",
        everything: true,
      })).hits.map((hit) => hit.key),
      [handEdited.key, byAgent.key],
    );
    // Mark as private on a label only its kind gave records the owner, and ends it at once.
    const marked = yield* draft("Acme marked");
    const labelled = yield* OwnerDocs.label([owner], { orgId, key: marked.key, sensitive: true });
    assert.notProperty(labelled, "kindLabel");
    assert.isFalse(yield* reads(mate, marked.key));
    // Kept to owners, then given back, the owner's page still names whose draft it is.
    assert.deepStrictEqual(labelled.draftOf, { name: "Mate" });
    const given = yield* OwnerDocs.label([owner], { orgId, key: marked.key, sensitive: false });
    assert.deepInclude(given, { sensitive: false, draftOf: { name: "Mate" } });
    assert.isTrue(yield* reads(mate, marked.key));
    yield* OwnerDocs.label([owner], { orgId, key: marked.key, sensitive: true });
    assert.isFalse(yield* reads(mate, marked.key));
    // The draft's person knew it existed, so they alone hear it went private, and by whom; through
    // a key, to another teammate, or for a doc the owner only edited, it is no doc at all.
    const refusal = (who: typeof mate, key: KinRecordKey, keyed?: true) =>
      Effect.flip(OwnerDocs.get([who], { orgId, key }, keyed === undefined ? {} : { keyed }));
    const privateLine = `${marked.key} is private now: Owner kept it to owners only.`;
    assert.deepInclude(yield* refusal(mate, marked.key), {
      reason: "not_found",
      privateNow: { by: "Owner" },
      message: privateLine,
    });
    for (const [who, key, keyed] of [
      [others[0], marked.key, undefined],
      [mate, marked.key, true],
      [mate, handEdited.key, undefined],
    ] as const) {
      const plain = yield* refusal(who, key, keyed);
      assert.deepInclude(plain, { reason: "not_found", message: `No doc ${key}.` });
      assert.notProperty(plain, "privateNow");
    }
    // An agent's label in a co-owner's turn, with no one asking by name, is the owner's too.
    const raised = yield* draft("Acme raised");
    const coAsked = yield* wake("co-wake", other, "co-chat", coOwner, "owner_only");
    yield* LeadDocs.move(scopeOf(other), {
      key: raised.key,
      sourceEventId: coAsked,
      sensitive: true,
    });
    const [raisedBy] = yield* sql<{ marked: string | null }>`SELECT marked_by_person_id AS marked
      FROM kin_records WHERE org_id = ${orgId} AND key = ${raised.key}`;
    assert.strictEqual(raisedBy?.marked, ownerId);
    assert.isFalse(yield* reads(mate, raised.key));
    // Her own turn's agent reads it; a group turn with another teammate reads none of it.
    yield* wake("own-wake", lead, "mate-chat", mateId, "shared");
    assert.strictEqual((yield* LeadDocs.read(scopeOf(lead), { key: first.key })).key, first.key);
    assert.deepInclude(yield* Effect.flip(LeadDocs.read(scopeOf(lead), { key: marked.key })), {
      privateNow: { by: "Owner" },
      message: privateLine,
    });
    yield* sql`UPDATE kin_chats SET kind = 'team_group', direct_key = NULL WHERE chat_id = 'mate-chat'`;
    yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id,
        role, joined_at)
      VALUES ('mate-chat-other', ${orgId}, 'mate-chat', 'person', ${otherMate}, 'member', ${at})`;
    yield* wake("group-wake", lead, "mate-chat", mateId, "shared");
    assert.isTrue(
      Exit.isFailure(yield* Effect.exit(LeadDocs.read(scopeOf(lead), { key: first.key }))),
    );
    const inGroup = yield* Effect.flip(LeadDocs.read(scopeOf(lead), { key: marked.key }));
    assert.deepInclude(inGroup, { message: `No doc ${marked.key}.` });
    assert.notProperty(inGroup, "privateNow");
    for (const key of [first.key, handEdited.key, byAgent.key, marked.key, raised.key])
      yield* nobodyElse(key);

    // Every list that shows an owner her own priced draft shows it to her, quote or proposal,
    // without the Money switch; never another teammate's, nor one the owner marked private.
    yield* sql`DELETE FROM kin_chat_members WHERE member_id = 'mate-chat-other'`;
    yield* sql`UPDATE kin_chats SET kind = 'direct', direct_key = ${`${mateId}:${lead}`}
      WHERE chat_id = 'mate-chat'`;
    yield* sql`UPDATE kin_people SET sees_money = 0 WHERE person_id IN (${mateId}, ${otherMate})`;
    const listing = yield* wake("list-wake", lead, "mate-chat", mateId, "shared");
    const priced = (title: string, kind: "quote" | "proposal") =>
      LeadDocs.create(scopeOf(lead), {
        sourceEventId: listing,
        title,
        kind,
        body: `## Scope\n\nInvented listed scope for ${title}.`,
        draft: { kind },
      });
    const quote = yield* priced("Listed quote", "quote");
    const proposal = yield* priced("Listed proposal", "proposal");
    const theirs = yield* priced("Listed for another", "proposal");
    const privated = yield* priced("Listed then private", "quote");
    yield* sql`UPDATE kin_records SET fields_json = json_set(fields_json, '$.draftFor', ${otherMate})
      WHERE org_id = ${orgId} AND key = ${theirs.key}`;
    yield* OwnerDocs.label([owner], { orgId, key: privated.key, sensitive: true });
    const records = yield* KinRecords.KinRecords;
    const home = (list: "clients" | "projects") =>
      records.create(orgId, agentWriter(lead), {
        list,
        originKey: `listed-${list}`,
        title: `Invented listed ${list}`,
        owner: { _tag: "agent", agentId: lead },
      });
    const client = yield* home("clients");
    const project = yield* home("projects");
    const all = [quote.key, proposal.key, theirs.key, privated.key];
    for (const name of ["docs", "client", "project", "search"] as const) {
      yield* sql`UPDATE kin_records SET
          party_id = ${name === "client" ? client.row.recordId : null},
          project_id = ${name === "project" ? project.row.recordId : null}
        WHERE org_id = ${orgId} AND key IN ${sql.in(all)}`;
      for (const [who, wanted] of [
        [mate, [quote.key, proposal.key]],
        [owner, all],
      ] as const) {
        const keys =
          name === "search"
            ? (yield* OwnerDocs.search([who], {
                orgId,
                text: "invented listed scope",
                everything: true,
              })).hits.map((hit) => hit.key)
            : (yield* OwnerDocs.list([who], {
                orgId,
                ...(name === "client" ? { party: client.row.key } : {}),
                ...(name === "project" ? { project: project.row.key } : {}),
              })).docs.map((doc) => doc.key);
        assert.sameMembers(
          keys.filter((key) => all.includes(key)),
          [...wanted],
          `${name} for ${who.personId}`,
        );
      }
    }

    const zoya = mate;
    const rhea = owner;
    const arjun = others[0];
    const meera = { _tag: "person" as const, orgId, personId: coOwner };
    const outcome = { onFailure: reasonOf, onSuccess: () => "allowed" };
    const readAsZoya = (key: KinRecordKey) => OwnerDocs.get([zoya], { orgId, key });
    const setAsZoya = (key: KinRecordKey, to: "draft" | "owners" | "team") =>
      OwnerDocs.setReaders([zoya], { orgId, key, to });

    const pricedPage = yield* readAsZoya(quote.key);
    expect.soft(pricedPage).not.toHaveProperty("readers");
    expect.soft(pricedPage).not.toHaveProperty("readersCan");
    for (const to of ["draft", "owners", "team"] as const) {
      expect
        .soft(yield* setAsZoya(quote.key, to).pipe(Effect.match(outcome)), to)
        .toBe("not_allowed");
      const [label] = yield* sql<{ sensitive: number; marked: string | null }>`SELECT
        sensitive, marked_by_person_id AS marked FROM kin_records
        WHERE org_id = ${orgId} AND key = ${quote.key}`;
      expect.soft(label, to).toEqual({ sensitive: 1, marked: null });
    }

    const freshAsk = yield* wake("readers-fresh-wake", lead, "mate-chat", zoya.personId, "shared");
    const fresh = yield* LeadDocs.create(scopeOf(lead), {
      sourceEventId: freshAsk,
      title: "Invented launch checklist",
      body: "## Scope\n\nCheck the launch notes.",
    });
    assert.strictEqual((yield* readAsZoya(fresh.key)).readers, "owners");
    assert.isFalse(yield* reads(arjun, fresh.key));
    assert.strictEqual((yield* setAsZoya(fresh.key, "draft")).readers, "draft");
    assert.isFalse(yield* reads(arjun, fresh.key));

    yield* LeadDocs.edit(scopeOf(lead), {
      key: fresh.key,
      sourceEventId: freshAsk,
      summary: "Revise the launch notes",
      operations: [
        {
          op: "replace_phrase",
          find: "Check the launch notes.",
          replace: "Check the revised launch notes.",
        },
      ],
    });
    assert.include((yield* readAsZoya(fresh.key)).body, "Check the revised launch notes.");
    for (const patch of [{ title: "Unwanted title" }, { state: "dropped" }] as const) {
      expect
        .soft(
          yield* Work.update([zoya], { orgId, key: fresh.key, ...patch }).pipe(
            Effect.match(outcome),
          ),
          JSON.stringify(patch),
        )
        .toBe("not_allowed");
    }

    assert.strictEqual((yield* setAsZoya(fresh.key, "team")).readers, "team");
    assert.isTrue(yield* reads(arjun, fresh.key));
    const freshOwners = yield* setAsZoya(fresh.key, "owners");
    assert.strictEqual(freshOwners.readers, "owners");
    assert.isFalse(yield* reads(arjun, fresh.key));

    yield* OwnerDocs.file([rhea], { orgId, key: fresh.key, rev: freshOwners.rev, company: true });
    const companyPage = yield* readAsZoya(fresh.key);
    assert.isTrue(companyPage.company);
    assert.isTrue(yield* reads(arjun, fresh.key));
    expect.soft(companyPage).not.toHaveProperty("readers");
    expect.soft(companyPage).not.toHaveProperty("readersCan");
    expect
      .soft(yield* setAsZoya(fresh.key, "draft").pipe(Effect.match(outcome)))
      .toBe("not_allowed");

    const projectMembers = (members: ReadonlyArray<string>) =>
      sql`UPDATE kin_records SET fields_json = json_set(fields_json, '$.members',
          json(${JSON.stringify(members)}))
        WHERE org_id = ${orgId} AND record_id = ${project.row.recordId}`;
    yield* projectMembers([`person:${arjun.personId}`]);
    const { row: planRow } = yield* newDoc(plan, {
      title: "Invented project draft",
      projectId: project.row.recordId,
    });
    const { key } = planRow;
    yield* sql`UPDATE kin_records SET fields_json = json_set(fields_json, '$.draftFor', ${zoya.personId}),
        sensitive = 1, marked_by_person_id = ${zoya.personId}
      WHERE org_id = ${orgId} AND key = ${key}`;
    assert.isTrue(yield* reads(zoya, key), "Zoya reads the project draft Zoya marked");
    assert.isTrue(yield* reads(rhea, key));
    assert.isTrue(yield* reads(meera, key));
    assert.isFalse(yield* reads(arjun, key));
    const set = (who: typeof mate, to: "draft" | "owners" | "team", rev?: number) =>
      OwnerDocs.setReaders([who], { orgId, key, to, rev });
    assert.deepInclude(yield* Effect.flip(set(arjun, "owners")), {
      reason: "not_found",
      message: `No doc ${key}.`,
    });
    assert.deepInclude(yield* Effect.flip(set(rhea, "draft")), {
      reason: "not_allowed",
      message: "Only the person writing this doc can make it a draft again.",
    });
    assert.deepInclude(yield* OwnerDocs.get([rhea], { orgId, key }), {
      readers: "draft",
      readersCan: ["owners", "team"],
      draftOf: { name: "Mate" },
    });
    // Docs' list marks a teammate's draft as theirs to the owners, as its page does.
    const listed = (who: typeof mate) =>
      OwnerDocs.list([who], { orgId }).pipe(
        Effect.map((read) => read.docs.find((doc) => doc.key === key)),
      );
    assert.deepInclude(yield* listed(rhea), { draftOf: { name: "Mate" } });
    assert.notProperty(yield* listed(zoya), "draftOf");
    assert.deepInclude(yield* set(zoya, "owners"), {
      readers: "owners",
      readersCan: ["draft", "owners", "team"],
    });
    assert.notProperty(yield* listed(rhea), "draftOf");
    const arjunRead = yield* OwnerDocs.get([arjun], { orgId, key });
    assert.notProperty(arjunRead, "readers");
    assert.notProperty(arjunRead, "readersCan");
    assert.deepInclude(yield* Effect.flip(set(arjun, "team")), {
      reason: "not_allowed",
      message: "Only the person writing this doc, or an owner, can change who reads it.",
    });
    yield* projectMembers([]);
    assert.isFalse(yield* reads(arjun, key));
    const team = yield* set(zoya, "team", arjunRead.rev);
    assert.strictEqual(team.readers, "team");
    assert.isTrue(yield* reads(arjun, key));
    assert.deepStrictEqual(yield* set(zoya, "team", arjunRead.rev), team);
    assert.strictEqual(
      reasonOf(yield* Effect.flip(set(zoya, "owners", arjunRead.rev))),
      "conflict",
    );
    assert.isTrue(yield* reads(arjun, key));
    assert.strictEqual((yield* set(zoya, "draft", team.rev)).readers, "draft");
    const [mark] = yield* sql<{ by: string; shared: number }>`SELECT
        marked_by_person_id AS "by", team_shared AS shared FROM kin_records
      WHERE org_id = ${orgId} AND key = ${key}`;
    assert.deepStrictEqual(mark, { by: zoya.personId, shared: 0 });
    assert.isTrue(yield* reads(zoya, key));
    assert.isFalse(yield* reads(arjun, key));

    yield* wake("readers-draft-wake", lead, "mate-chat", zoya.personId, "shared");
    assert.strictEqual((yield* LeadDocs.read(scopeOf(lead), { key })).key, key);
    yield* sql`UPDATE kin_records SET sensitive = 1
      WHERE org_id = ${orgId} AND record_id = ${project.row.recordId}`;
    assert.isFalse(yield* reads(zoya, key));
    yield* sql`UPDATE kin_records SET sensitive = 0
      WHERE org_id = ${orgId} AND record_id = ${project.row.recordId}`;

    assert.strictEqual((yield* set(rhea, "team")).readers, "team");
    assert.strictEqual(reasonOf(yield* Effect.flip(set(zoya, "draft", team.rev))), "conflict");
    assert.isTrue(yield* reads(arjun, key));
    assert.strictEqual((yield* set(meera, "owners")).readers, "owners");
    assert.isFalse(yield* reads(arjun, key));
    const keptToOwners = yield* OwnerDocs.label([rhea], { orgId, key, sensitive: true });
    assert.notProperty(keptToOwners, "readers");
    assert.notProperty(keptToOwners, "readersCan");
    assert.deepInclude(yield* Effect.flip(set(zoya, "team")), {
      reason: "not_found",
      message: `No doc ${key}.`,
    });
    assert.isFalse(yield* reads(zoya, key));
  }).pipe(Effect.provide(layer)),
);

// A teammate's due task with no client wakes an agent to make its first piece: that one doc, theirs
// to open, linked to the task with its card in their chat. Nothing else in the turn is their ask.
it.effect("a teammate's doc head start files one doc they open, linked to the task", () => {
  const cards: Array<string> = [];
  const shown = Layer.mock(KinLevelGate)({
    showCard: (_, input) =>
      Effect.sync(() => cards.push(input.chatId)).pipe(
        Effect.as(docWidget(input.chatId, input.state)),
      ),
  });
  return Effect.gen(function* () {
    yield* seed;
    const sql = yield* SqlClient.SqlClient;
    yield* TestClock.setTime(Date.parse("2026-11-12T10:00:00.000Z"));
    yield* sql`UPDATE kin_people SET sees_docs = 1 WHERE person_id = ${mateId}`;
    yield* sql`INSERT INTO kin_session_bindings (session_id, org_id, person_id, bound_at)
      VALUES ('s-mate', ${orgId}, ${mateId}, 0)`;
    yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, direct_key, last_seq, created_at)
      VALUES ('mate-chat', ${orgId}, 'direct', ${`${mateId}:${lead}`}, 1, ${at})`;
    yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at)
      VALUES ('mate-chat-mate', ${orgId}, 'mate-chat', 'person', ${mateId}, 'owner', ${at})`;
    yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, agent_id, role, joined_at)
      VALUES ('mate-chat-lead', ${orgId}, 'mate-chat', 'agent', ${lead}, 'member', ${at})`;
    yield* sql`INSERT INTO kin_registers (org_id, register_id, name, key_prefix, built_in,
        created_at) VALUES (${orgId}, 'work', 'Work', 'W', 1, 0) ON CONFLICT DO NOTHING`;
    yield* sql`INSERT INTO kin_records (org_id, record_id, register_id, key, title, state,
        owner_kind, owner_id, created_by_kind, origin_key, due_at, created_at, updated_at)
      VALUES (${orgId}, 'rec-w1', 'work', 'W-1', 'Invented onboarding checklist', 'open',
        'person', ${mateId}, 'person', 'w1', ${Date.parse("2026-11-11T12:00:00.000Z")}, 0, 0)`;
    const wake = Effect.fn("test.wake")(function* (id: string, dedupeKey: string | null) {
      yield* sql`UPDATE kin_wakeups SET status = 'completed' WHERE status = 'running'`;
      yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, thread_id, model, started_at,
          status, event_ids, audience)
        VALUES (${id}, ${orgId}, ${lead}, 'lead-thread', 'test', 0, 'running',
          ${JSON.stringify([`${id}-event`])}, 'shared')`;
      const event = {
        _tag: "pulse",
        orgId,
        agentId: lead,
        eventId: `${id}-event`,
        receivedAt: at,
        dedupeKey,
        provenance: { _tag: "system" },
        factKeys: ["task_late:W-1:due=1"],
        chatId: "mate-chat",
        origin: { agentId: lead, chatId: "mate-chat", personId: mateId },
      };
      yield* sql`INSERT INTO kin_events (event_id, org_id, agent_id, tag, priority, json,
          received_at, queued_at, state, wakeup_id, dedupe_key)
        VALUES (${`${id}-event`}, ${orgId}, ${lead}, 'pulse', 'P2', ${JSON.stringify(event)}, 0, 0,
          'claimed', ${id}, ${dedupeKey})`;
      return `${id}-event`;
    });
    const draft = (sourceEventId: string, title: string) =>
      LeadDocs.create(scopeOf(lead), {
        sourceEventId,
        title,
        body: "## Before day one\n\n- Laptops ordered",
      });
    const docs = sql<{ key: string }>`SELECT key FROM kin_records
      WHERE org_id = ${orgId} AND register_id = 'docs' ORDER BY key`;

    // Any other wake of theirs files nothing, as before.
    const other = yield* wake("other", null);
    const refused = yield* Effect.flip(draft(other, "Invented onboarding checklist"));
    assert.strictEqual(reasonOf(refused), "not_allowed");
    assert.lengthOf(yield* docs, 0);

    const woke = yield* wake("head", "draft:mate:task:rec-w1:2026-11-12");
    const made = yield* draft(woke, "Invented onboarding checklist");
    const mate = { _tag: "person" as const, orgId, personId: mateId };
    assert.strictEqual((yield* OwnerDocs.get([mate], { orgId, key: made.key })).key, made.key);
    const linked = yield* sql<{ target: string }>`SELECT l.target FROM kin_record_links l
      JOIN kin_records d ON d.org_id = l.org_id AND d.record_id = l.record_id
      WHERE l.org_id = ${orgId} AND d.key = ${made.key} AND l.kind = 'record'`;
    assert.deepStrictEqual(linked, [{ target: "rec-w1" }]);
    assert.deepStrictEqual(cards, ["mate-chat"]);
    // One piece: a second doc in the same wake is refused, and the first stands alone.
    const second = yield* Effect.flip(draft(woke, "Invented first-week plan"));
    assert.strictEqual(reasonOf(second), "not_allowed");
    assert.deepStrictEqual(yield* docs, [{ key: made.key }]);
    // A head start reads only what its holder does, so its priced draft is theirs to read too.
    yield* sql`INSERT INTO kin_records (org_id, record_id, register_id, key, title, state,
        owner_kind, owner_id, created_by_kind, origin_key, due_at, created_at, updated_at)
      VALUES (${orgId}, 'rec-w2', 'work', 'W-2', 'Invented onboarding quote', 'open',
        'person', ${mateId}, 'person', 'w2', ${Date.parse("2026-11-11T12:00:00.000Z")}, 0, 0)`;
    const next = yield* wake("head-priced", "draft:mate:task:rec-w2:2026-11-12");
    const priced = yield* LeadDocs.create(scopeOf(lead), {
      sourceEventId: next,
      title: "Invented onboarding quote",
      kind: "quote",
      body: "## Price\n\nLeft for the owner.",
      draft: { kind: "quote" },
    });
    assert.deepInclude(priced, { kind: "quote", sensitive: true });
    assert.deepInclude((yield* OwnerDocs.get([mate], { orgId, key: priced.key })).kindLabel, {
      reader: { name: "Mate", you: true },
    });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(KinRecords.layer, identity, shown).pipe(
        Layer.provideMerge(KinEventQueue.layer),
        Layer.provideMerge(KinPersistence.layer),
        Layer.provideMerge(Sqlite.layerMemory),
        Layer.provideMerge(ConfigProvider.layer(ConfigProvider.fromUnknown({ KIN_ENABLED: true }))),
      ),
    ),
  );
});

// A draft is filed whatever its card meets; the agent then hears where it is, with no card.
it.effect("a draft whose card can't be shown is filed, and the agent is told so", () =>
  Effect.gen(function* () {
    yield* seed;
    yield* turn();
    const filed = yield* LeadDocs.create(scopeOf(lead), {
      sourceEventId: "ask-event",
      title: "Invented teaser",
      body: "Soon.",
      draft: { kind: "mail" },
    });
    assert.strictEqual(
      filed.note,
      `Filed as ${filed.key}, but its card couldn't be shown here: give the draft in your reply.`,
    );
    const sql = yield* SqlClient.SqlClient;
    assert.lengthOf(
      yield* sql`SELECT 1 FROM kin_records WHERE org_id = ${orgId} AND key = ${filed.key}`,
      1,
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        KinRecords.layer,
        identity,
        Layer.mock(KinLevelGate)({
          showCard: () =>
            Effect.fail(new KinChatError({ reason: "not_allowed", message: "Not here." })),
        }),
      ).pipe(
        Layer.provideMerge(KinEventQueue.layer),
        Layer.provideMerge(KinPersistence.layer),
        Layer.provideMerge(Sqlite.layerMemory),
        Layer.provideMerge(ConfigProvider.layer(ConfigProvider.fromUnknown({ KIN_ENABLED: true }))),
      ),
    ),
  ),
);

it.effect("a teammate with Docs reads What we sell, and their turn's agent can't change it", () =>
  Effect.gen(function* () {
    yield* seed;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE kin_people SET sees_docs = 1 WHERE person_id = ${mateId}`;
    const doc = yield* OwnerDocs.startWhatWeSell([owner], { orgId });
    const mate = { _tag: "person" as const, orgId, personId: mateId };
    assert.deepStrictEqual(
      (yield* OwnerDocs.list([mate], { orgId, whatWeSell: true })).docs.map((row) => row.key),
      [doc.key],
    );
    yield* turn("mate", "shared");
    assert.strictEqual((yield* LeadDocs.read(scopeOf(lead), { key: doc.key })).key, doc.key);
    const edited = yield* Effect.flip(
      LeadDocs.edit(scopeOf(lead), {
        key: doc.key,
        sourceEventId: "ask-event",
        summary: "Added a worry",
        operations: [{ op: "append", text: "They worry about invented downtime." }],
      }),
    );
    assert.strictEqual(reasonOf(edited), "not_allowed");
    assert.strictEqual((yield* Docs.versionOf(orgId, doc.recordId))!.version, 1);
  }).pipe(Effect.provide(layer)),
);
