import { pairSession } from "../auth/ProofKeySessions.testkit.ts";
import { assert, it } from "@effect/vitest";
import {
  AuthSessionId,
  AuthKinChatScope,
  AuthKinTasksScope,
  KinOrgId,
  AuthStandardClientScopes,
  KIN_MEMORY_CHANGES_CARD,
  KinAgentId,
  KinChatId,
  KinMemoryChangeCard,
  KinMemoryItemId,
  KinMessageId,
  KinPersonId,
  KinWidgetId,
  MemoryItemHead,
} from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../../persistence/Sqlite.ts";
import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import * as Chat from "../chat/layer.ts";
import { KinChatService } from "../chat/KinChatService.ts";
import * as Repository from "../chat/KinChatRepository.ts";
import { KinIdentity } from "../chat/KinIdentity.ts";
import { DREAM_LEFT_OUT_PREFIX } from "../dreaming/checkDream.ts";
import * as Kin from "../layer.ts";
import { dormantLeadDependencies } from "../lead/layer.testkit.ts";
import { makeKinHandlers } from "../rpcHandlers.ts";
import { KinRecords } from "../work/KinRecords.ts";
import * as OwnerDocs from "../work/ownerDocs.ts";
import { KinMemoryChanges, type KinMemoryUndo } from "./MemoryChanges.ts";
import { authorise, fingerprint, suggest } from "./sensitivity.ts";

const session = {
  sessionId: AuthSessionId.make("owner-session"),
  subject: "browser",
  method: "browser-session-cookie" as const,
  scopes: AuthStandardClientScopes,
};
const agentId = KinAgentId.make("lead");
const root = Kin.layer.pipe(
  Layer.provide(dormantLeadDependencies),
  Layer.provideMerge(Chat.layer),
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ KIN_ENABLED: true }))),
  Layer.provideMerge(Sqlite.layerMemory),
);
const decodeCard = Schema.decodeUnknownSync(KinMemoryChangeCard);
const encodeCard = Schema.encodeSync(KinMemoryChangeCard);
const decodeHead = Schema.decodeUnknownSync(MemoryItemHead);

it.effect.each([
  "owner client",
  "renewed owner phone",
  "owner desktop",
  "reusable dev token",
  "reusable dev token child",
  "migration owner device",
  "migration co-owner device",
  "unmarked co-owner device",
  "removed teammate",
  "co-owner client",
  "teammate client",
  "lead",
  "agent MCP",
  "schedule",
  "owner coding-agent key",
  "general API key",
  "revoked owner client",
  "expired owner client",
  "wrong company",
] as const)("standing rules require a paired owner or co-owner client: %s", (kind) =>
  Effect.gen(function* () {
    const services = Option.getOrThrow((yield* Kin.KinServer).services);
    const memory = Context.get(services, KinMemoryChanges);
    const { owner } = Context.get(services, KinIdentity);
    const { orgId } = owner;
    const sql = yield* SqlClient.SqlClient;
    const phone = kind === "renewed owner phone";
    const unmarked = kind === "unmarked co-owner device";
    const coOwner = kind === "co-owner client" || kind === "migration co-owner device" || unmarked;
    const dev = kind === "reusable dev token" || kind === "reusable dev token child";
    const migration = kind === "migration owner device" || kind === "migration co-owner device";
    const teammate = coOwner || kind === "teammate client" || kind === "removed teammate";
    const caller: AuthenticatedSession = {
      ...session,
      subject: kind === "owner coding-agent key" ? "kin-coding-agent" : kind,
      method: phone
        ? "dpop-access-token"
        : kind.endsWith("key") || kind === "agent MCP" || kind === "owner desktop"
          ? "bearer-access-token"
          : "browser-session-cookie",
      ...(phone ? { proofKeyThumbprint: "fixture-phone-proof" } : {}),
      scopes: teammate
        ? [AuthKinChatScope]
        : kind === "owner coding-agent key"
          ? [AuthKinTasksScope]
          : AuthStandardClientScopes,
    };
    yield* sql`INSERT INTO auth_sessions (session_id, subject, method, scopes, issued_at, expires_at, revoked_at)
      VALUES (${caller.sessionId}, ${caller.subject}, ${caller.method}, ${JSON.stringify(caller.scopes)}, '1970-01-01T00:00:00.000Z',
        ${kind === "expired owner client" ? "1969-12-31T23:59:59.000Z" : "2099-01-01T00:00:00.000Z"},
        ${kind === "revoked owner client" ? "1970-01-01T00:00:00.000Z" : null})`;
    if (teammate) {
      const person = KinPersonId.make("fixture-teammate");
      yield* sql`INSERT INTO kin_people (org_id, person_id, handle, display_name, created_at, access)
        VALUES (${orgId}, ${person}, 'fern', 'Fern Cove', '1970-01-01T00:00:00.000Z',
          ${coOwner ? "co_owner" : "member"})`;
      if (kind === "removed teammate")
        yield* sql`UPDATE kin_people SET removed_at = '1970-01-01T00:00:00.000Z' WHERE person_id = ${person}`;
      yield* sql`INSERT INTO kin_session_bindings (org_id, session_id, person_id, bound_at)
        VALUES (${orgId}, ${caller.sessionId}, ${person}, 0)`;
    }
    if (
      kind === "owner client" ||
      kind === "co-owner client" ||
      kind === "teammate client" ||
      kind.endsWith("owner client") ||
      kind === "wrong company" ||
      phone
    )
      yield* pairSession(caller.sessionId);
    if (phone) {
      yield* sql`UPDATE auth_sessions SET expires_at = '1970-01-01T00:00:00.000Z',
        proof_key_thumbprint = ${caller.proofKeyThumbprint} WHERE session_id = ${caller.sessionId}`;
      yield* sql`UPDATE auth_sessions SET expires_at = '2099-01-01T00:00:00.000Z'
        WHERE session_id = ${caller.sessionId}`;
    }
    const via = dev
      ? "reusable-dev-token"
      : migration
        ? "migration"
        : kind === "owner desktop"
          ? "desktop-bootstrap"
          : undefined;
    if (via !== undefined)
      yield* sql`INSERT INTO kin_auth_paired_sessions (session_id, via, created_at)
        VALUES (${caller.sessionId}, ${via}, 0)`;
    let writes = 0;
    const book = {
      text: "Use the silver ledger.",
      revision: null,
      changedAt: null,
      changedBy: null,
      lastSyncedAt: null,
    };
    yield* memory.attachWriter({
      readRulesBook: () => Effect.succeed(book),
      saveRulesBook: (input, authenticate) =>
        authenticate.pipe(
          Effect.map((name) => {
            writes++;
            return { ...book, text: input.text, changedBy: name };
          }),
        ),
      undo: () => Effect.die("Unused"),
      relabel: () => Effect.die("Unused"),
      retire: () => Effect.die("Unused"),
      restore: () => Effect.die("Unused"),
      recordDecision: () => Effect.die("Unused"),
      items: () => Effect.succeed([]),
    });
    if (kind === "removed teammate")
      assert.deepStrictEqual(yield* Context.get(services, KinIdentity).resolve(caller), []);
    const target = kind === "wrong company" ? KinOrgId.make("fixture-other") : orgId;
    const wire = yield* makeKinHandlers(caller);
    const read = wire["kin.memory.readRules"]({ orgId: target });
    const save = wire["kin.memory.saveRules"]({
      orgId: target,
      text: "New rules.",
      revision: null,
    });
    if (
      kind === "owner client" ||
      phone ||
      kind === "owner desktop" ||
      (coOwner && !migration && !unmarked)
    ) {
      assert.deepStrictEqual(yield* read, book);
      const saved = yield* save;
      assert.strictEqual(saved.text, "New rules.");
      if (coOwner) assert.strictEqual(saved.changedBy, "Fern Cove");
      assert.strictEqual(writes, 1);
    } else if (migration || dev || unmarked) {
      for (const error of [yield* read.pipe(Effect.flip), yield* save.pipe(Effect.flip)]) {
        if (coOwner) {
          assert.strictEqual(error._tag, "KinMemoryRulesPairAgain");
          assert.strictEqual(
            error.message,
            "This device was linked before Avalon Flow recorded how devices join, so it can't open standing rules. Link it again with a new link. The owner can send you one.",
          );
        } else if (migration) {
          assert.strictEqual(error._tag, "KinMemoryRulesPairAgain");
          assert.strictEqual(
            error.message,
            "This device was signed in before Avalon Flow recorded how devices were paired; pair it again to see or change standing rules.",
          );
        } else {
          if (error._tag !== "KinChatError") return assert.fail("Expected plain access refusal");
          assert.strictEqual(error.reason, "not_allowed");
        }
      }
      assert.strictEqual(writes, 0);
    } else {
      assert.strictEqual((yield* read.pipe(Effect.exit))._tag, "Failure");
      assert.strictEqual((yield* save.pipe(Effect.exit))._tag, "Failure");
      assert.strictEqual(writes, 0);
    }
  }).pipe(Effect.scoped, Effect.provide(root)),
);

it.effect("only the owner can undo an item on an earlier memory change card", () =>
  Effect.gen(function* () {
    const kin = yield* Kin.KinServer;
    const services = Option.getOrThrow(kin.services);
    const identity = Context.get(services, KinIdentity);
    const repo = yield* Repository.KinChatRepository;
    const sql = yield* SqlClient.SqlClient;
    yield* pairSession(session.sessionId);
    const [owner] = yield* identity.resolve(session);
    assert.isDefined(owner);
    const { orgId } = owner;
    yield* repo.insertAgent({
      orgId,
      agentId,
      displayName: "Lead",
      role: "lead",
      ownerPersonId: owner.personId,
      createdAt: "1970-01-01T00:00:00.000Z",
    });
    const direct = yield* Context.get(services, KinChatService).createDirect(owner, {
      orgId,
      agentId,
    });
    yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level, level_since, models_json, worker_projects_json, owner_chat_id)
      VALUES (${agentId}, ${orgId}, 'Lead', 'L0', 0, '{}', '[]', ${direct.chatId})`;

    // Cards are no longer posted; ones already in a chat keep their Undo.
    const widgetId = KinWidgetId.make("memory-changes:lead:wake-1");
    const { message } = yield* Context.get(services, KinChatService).notice({
      audience: "chat",
      orgId,
      chatId: direct.chatId,
      messageId: KinMessageId.make(widgetId),
      body: "Memory: 2 changes, including You prefer short replies",
    });
    yield* repo.insertWidget({
      audience: "chat",
      orgId,
      chatId: direct.chatId,
      widgetId,
      messageId: message.messageId,
      widgetClass: "native",
      type: KIN_MEMORY_CHANGES_CARD,
      state: encodeCard({
        agentId,
        wakeupId: "wake-1",
        branch: "kin/shadow/lead",
        base: "a".repeat(40),
        commit: "b".repeat(40),
        items: [
          {
            itemId: KinMemoryItemId.make("short"),
            path: "claims/short.md",
            title: "You prefer short replies",
            change: "created",
            undo: null,
          },
          {
            itemId: KinMemoryItemId.make("repo"),
            path: "claims/repo.md",
            title: "Main repo is GLDRoger/t3code",
            change: "updated",
            undo: null,
          },
        ],
        more: 0,
      }),
      source: null,
      feed: null,
      awaiting: [],
      pinnedAt: null,
      closedAt: null,
      updatedAt: "1970-01-01T00:00:00.000Z",
    });

    const memory = Context.get(services, KinMemoryChanges);
    const undone: Array<Parameters<KinMemoryUndo>[1]> = [];
    yield* memory.attachWriter({
      undo: (_org, input) =>
        Effect.sync(() => {
          undone.push(input);
          return input.itemId === "short"
            ? { _tag: "undone" as const, commit: "c".repeat(40) }
            : { _tag: "stale" as const };
        }),
      relabel: () => Effect.die("Unused"),
      retire: () => Effect.die("Unused"),
      restore: () => Effect.die("Unused"),
      recordDecision: () => Effect.die("Unused"),
      items: () => Effect.succeed([]),
    });
    const member = [{ _tag: "person" as const, orgId, personId: KinPersonId.make("priya") }];
    const input = { orgId, widgetId, itemId: KinMemoryItemId.make("short") };
    assert.include(yield* memory.undo(member, input).pipe(Effect.flip), {
      reason: "not_allowed",
    });
    assert.deepStrictEqual(undone, []);

    const { card } = yield* memory.undo([owner], input);
    assert.strictEqual(card.items[0]?.undo, "undone");
    assert.deepInclude(undone[0], { itemId: input.itemId, branch: "kin/shadow/lead" });
    // A second tap is answered from the card, not the writer.
    yield* memory.undo([owner], input);
    assert.strictEqual(undone.length, 1);

    const staleInput = { ...input, itemId: KinMemoryItemId.make("repo") };
    assert.include(yield* memory.undo([owner], staleInput).pipe(Effect.flip), {
      reason: "conflict",
    });
    const marked = Option.getOrThrow(yield* repo.getWidget({ orgId, widgetId }));
    assert.deepStrictEqual(
      decodeCard(marked.state).items.map(({ undo }) => undo),
      ["undone", "stale"],
    );
  }).pipe(Effect.scoped, Effect.provide(root)),
);

it.effect("only the owner sees what the leads remember and chooses who may know it", () =>
  Effect.gen(function* () {
    const kin = yield* Kin.KinServer;
    const services = Option.getOrThrow(kin.services);
    const sql = yield* SqlClient.SqlClient;
    yield* pairSession(session.sessionId);
    const [owner] = yield* Context.get(services, KinIdentity).resolve(session);
    assert.isDefined(owner);
    const { orgId } = owner;
    const head = (id: string, fields: Partial<MemoryItemHead>) =>
      decodeHead({
        id,
        orgId,
        path: `claims/${id}.md`,
        kind: "claim",
        title: `Invented ${id}`,
        status: "open",
        due: null,
        recorded_at: "2026-11-01T00:00:00.000Z",
        valid_from: "2026-11-01T00:00:00.000Z",
        invalid_at: null,
        superseded_by: null,
        review_by: null,
        source: "fixture",
        said_by: "fixture",
        trust: "owner",
        links: [],
        ...fields,
      });
    const body = "Invented body.\n";
    let items = [
      head("team", { sensitive: false }),
      head("terms", { sensitive: true }),
      head("legacy", { what: "Invented summary." }),
      head("gone", { sensitive: false, invalid_at: "1970-01-01T00:00:00.000Z" }),
      // F45: true until a day still ahead.
      head("leave", { invalid_at: "2026-12-06" }),
      head("said", {
        sensitive: false,
        trust: "member",
        shared_from: {
          person: KinPersonId.make("priya"),
          chat: KinChatId.make("invented-room"),
          name: "Invented person",
          chat_name: "Invented room",
        },
      }),
      // A lead said the team could know these, in turns no owner message started.
      head("hinted", { sensitive: false }),
      head("later", { sensitive: false }),
      // Its file says the team can know it; nothing stored says so.
      head("claimed", { sensitive: false }),
      // Suggested by an earlier version, which recorded no words.
      head("migrated", { sensitive: false }),
    ].map((item) => ({ head: item, body }));
    const relabelled: Array<{ itemId: string; sensitive: boolean; person: string }> = [];
    const retired: Array<{ itemId: string; by: string }> = [];
    const restored: Array<string> = [];
    const memory = Context.get(services, KinMemoryChanges);
    yield* memory.attachWriter({
      undo: () => Effect.die("Unused"),
      retire: (_org, input) =>
        Effect.sync(() => {
          retired.push(input);
          return { retired: true };
        }),
      restore: (_org, input) =>
        Effect.sync(() => {
          restored.push(input.itemId);
          return { restored: true };
        }),
      recordDecision: () => Effect.die("Unused"),
      items: () => Effect.succeed(items),
      relabel: (_org, input) =>
        Effect.sync(() => {
          relabelled.push(input);
          const next = { ...items.find((item) => item.head.id === input.itemId)!.head };
          items = items.map((item) =>
            item.head.id === input.itemId
              ? { head: { ...next, sensitive: input.sensitive }, body }
              : item,
          );
          return { head: { ...next, sensitive: input.sensitive } };
        }),
    });
    const words = (id: string) => fingerprint(items.find((item) => item.head.id === id)!);
    // What stored rows say: the owner let the team know `team`, a teammate said `said`.
    yield* authorise(orgId, "team", words("team"), "owner_setting");
    yield* authorise(orgId, "said", words("said"), "teammate");
    yield* suggest(orgId, "hinted", words("hinted"));
    const member = [{ _tag: "person" as const, orgId, personId: KinPersonId.make("priya") }];
    const letKnow = (id: string) => ({
      orgId,
      itemId: KinMemoryItemId.make(id),
      onlyOwner: false as const,
      version: words(id),
    });
    const flip = letKnow("terms");
    assert.include(yield* memory.list(member, { orgId }).pipe(Effect.flip), {
      reason: "not_allowed",
    });
    // Search finds what memory holds for the owner level alone; a teammate finds nothing, and
    // what is no longer true isn't found.
    const found = (people: typeof member, text: string) =>
      memory
        .search(people, { orgId, text, limit: 5 })
        .pipe(Effect.map((hits) => hits.map((hit) => hit.itemId)));
    assert.deepStrictEqual(yield* found(member, "invented terms"), []);
    assert.deepStrictEqual(yield* found([owner], "invented terms"), ["terms"]);
    assert.deepStrictEqual(yield* found([owner], "invented summary"), ["legacy"]);
    assert.deepStrictEqual(yield* found([owner], "invented gone"), []);
    // For anyone but the owner: only what the team may know, kept before the limit, and who said it.
    const teamFound = (text: string, limit: number) =>
      memory.search([owner], { orgId, text, limit, teamOnly: true });
    assert.deepStrictEqual(yield* teamFound("invented terms", 5), []);
    assert.deepStrictEqual(
      (yield* teamFound("invented", 1)).map((hit) => [hit.itemId, hit.saidBy]),
      [["said", "fixture"]],
    );
    assert.include(yield* memory.setVisibility(member, flip).pipe(Effect.flip), {
      reason: "not_allowed",
    });
    assert.include(
      yield* memory
        .confirmSuggestions(member, {
          orgId,
          itemIds: [KinMemoryItemId.make("hinted")],
          versions: { hinted: words("hinted") },
        })
        .pipe(Effect.flip),
      { reason: "not_allowed" },
    );
    const forgotten = { orgId, itemId: KinMemoryItemId.make("later") };
    assert.include(yield* memory.forget(member, forgotten).pipe(Effect.flip), {
      reason: "not_allowed",
    });
    assert.include(
      yield* memory
        .forget([owner], { orgId, itemId: KinMemoryItemId.make("never-saved") })
        .pipe(Effect.flip),
      { reason: "not_found" },
    );
    assert.deepStrictEqual(retired, []);
    assert.deepStrictEqual(yield* memory.forget([owner], forgotten), { itemId: "later" });
    assert.deepStrictEqual(retired, [{ itemId: "later", by: "owner" }]);
    assert.deepStrictEqual(relabelled, []);

    const shown = () =>
      memory
        .list([owner], { orgId })
        .pipe(
          Effect.map(({ items }) =>
            Object.fromEntries(items.map((item) => [item.itemId, item.visibility])),
          ),
        );
    // Unlabelled, or labelled only by a file, reads as the owner's alone; what is no longer true
    // isn't listed.
    assert.deepStrictEqual(yield* shown(), {
      team: "team",
      terms: "only_owner",
      legacy: "only_owner",
      said: "team",
      hinted: "suggested",
      later: "only_owner",
      claimed: "only_owner",
      migrated: "only_owner",
      leave: "only_owner",
    });
    // What the owner forgot is listed apart, with its way back; nothing current comes back.
    assert.deepStrictEqual(
      (yield* memory.list([owner], { orgId, forgotten: true })).items.map((item) => item.itemId),
      ["gone"],
    );
    const back = (id: string) => ({ orgId, itemId: KinMemoryItemId.make(id) });
    assert.include(yield* memory.restore(member, back("gone")).pipe(Effect.flip), {
      reason: "not_allowed",
    });
    assert.include(yield* memory.restore([owner], back("leave")).pipe(Effect.flip), {
      reason: "not_found",
    });
    assert.deepStrictEqual(yield* memory.restore([owner], back("gone")), { itemId: "gone" });
    assert.deepStrictEqual(restored, ["gone"]);
    const listed = (yield* memory.list([owner], { orgId })).items;
    assert.deepStrictEqual(listed.find((item) => item.itemId === "said")?.from, {
      name: "Invented person",
      chatName: "Invented room",
    });
    // Each item says what it holds in a line: its own summary, else the start of its words.
    assert.strictEqual(listed.find((item) => item.itemId === "terms")?.preview, "Invented body.");
    assert.strictEqual(
      listed.find((item) => item.itemId === "legacy")?.preview,
      "Invented summary.",
    );

    // Confirming everything the owner was shown takes nothing suggested after it.
    const waiting = (yield* memory.list([owner], { orgId })).items.filter(
      (item) => item.visibility === "suggested",
    );
    yield* suggest(orgId, "later", words("later"));
    const confirmed = yield* memory.confirmSuggestions([owner], {
      orgId,
      itemIds: waiting.map((item) => item.itemId),
      versions: Object.fromEntries(waiting.map((item) => [item.itemId, String(item.version)])),
    });
    assert.deepStrictEqual(
      confirmed.items.map((item) => [item.itemId, item.visibility]),
      [["hinted", "team"]],
    );
    assert.strictEqual((yield* shown()).later, "suggested");
    // Review of e1460657a0: a yes by id without the listed version confirmed whatever it said.
    const unseen = yield* memory.confirmSuggestions([owner], {
      orgId,
      itemIds: [KinMemoryItemId.make("later")],
      versions: {},
    });
    assert.deepStrictEqual(unseen.items, []);
    assert.strictEqual((yield* shown()).later, "suggested");
    // By id, only what is still suggested: a file's say-so is not a suggestion.
    const byId = yield* memory.confirmSuggestions([owner], {
      orgId,
      itemIds: [KinMemoryItemId.make("later"), KinMemoryItemId.make("claimed")],
      versions: { later: words("later"), claimed: words("claimed") },
    });
    assert.deepStrictEqual(
      byId.items.map((item) => item.itemId),
      ["later"],
    );
    assert.strictEqual((yield* shown()).claimed, "only_owner");

    // Review of 9de4e8d197: a suggestion with no words confirmed whatever the item said by then.
    yield* sql`INSERT INTO kin_memory_labels (org_id, item_id, suggested_at)
      VALUES (${orgId}, 'migrated', 1)`;
    const migrated = KinMemoryItemId.make("migrated");
    const confirm = (versions: Record<string, string> = {}) =>
      memory
        .confirmSuggestions([owner], { orgId, itemIds: [migrated], versions })
        .pipe(Effect.map(({ items }) => items.map((item) => item.itemId)));
    // Not confirmable unseen: it binds to the words the owner is first shown.
    assert.deepStrictEqual(yield* confirm(), []);
    const migratedRow = (yield* memory.list([owner], { orgId })).items.find(
      (item) => item.itemId === "migrated",
    );
    assert.deepStrictEqual(
      [migratedRow?.visibility, migratedRow?.version],
      ["suggested", words("migrated")],
    );
    // Reworded outside the server since: neither confirmation lets the team know the new words.
    items = items.map((item) =>
      item.head.id === "migrated" ? { ...item, body: "Invented reworded body.\n" } : item,
    );
    assert.deepStrictEqual(yield* confirm(), []);
    assert.deepStrictEqual(yield* confirm({ migrated: String(migratedRow?.version) }), []);
    assert.include(
      yield* memory
        .setVisibility([owner], {
          orgId,
          itemId: migrated,
          onlyOwner: false,
          version: String(migratedRow?.version),
        })
        .pipe(Effect.flip),
      { reason: "conflict" },
    );
    assert.strictEqual((yield* shown()).migrated, "only_owner");
    assert.lengthOf(
      yield* sql`SELECT 1 FROM kin_memory_labels WHERE org_id = ${orgId} AND item_id = 'migrated'
        AND suggested_at IS NOT NULL AND shared_content IS NULL`,
      1,
    );

    // "Only you" holds from the tap, even if the file's label lands later.
    const keep = yield* memory.setVisibility([owner], {
      orgId,
      itemId: KinMemoryItemId.make("team"),
      onlyOwner: true,
    });
    assert.strictEqual(keep.item.visibility, "only_owner");
    const held = sql`SELECT item_id FROM kin_memory_labels
      WHERE org_id = ${orgId} AND held_at IS NOT NULL`;
    assert.deepStrictEqual(yield* held, [{ item_id: "team" }]);
    const share = yield* memory.setVisibility([owner], letKnow("team"));
    assert.strictEqual(share.item.visibility, "team");
    assert.lengthOf(yield* held, 0);
    // The owner's own choice lets the team know even what no one suggested.
    const terms = yield* memory.setVisibility([owner], flip);
    assert.strictEqual(terms.item.visibility, "team");
    assert.deepStrictEqual(relabelled, [
      { itemId: "hinted", sensitive: false, person: owner.personId },
      { itemId: "later", sensitive: false, person: owner.personId },
      { itemId: "team", sensitive: true, person: owner.personId },
      { itemId: "team", sensitive: false, person: owner.personId },
      { itemId: "terms", sensitive: false, person: owner.personId },
    ]);
    assert.include(
      yield* memory
        .setVisibility([owner], { ...flip, itemId: KinMemoryItemId.make("missing") })
        .pipe(Effect.flip),
      { reason: "not_found" },
    );
  }).pipe(Effect.scoped, Effect.provide(root)),
);

it.effect("a search while memory can't be read fails as unavailable, never as nothing found", () =>
  Effect.gen(function* () {
    const kin = yield* Kin.KinServer;
    const services = Option.getOrThrow(kin.services);
    const memory = Context.get(services, KinMemoryChanges);
    const records = Context.get(services, KinRecords);
    yield* pairSession(session.sessionId);
    const [owner] = yield* Context.get(services, KinIdentity).resolve(session);
    assert.isDefined(owner);
    const { orgId } = owner;
    const teammate = { _tag: "person" as const, orgId, personId: KinPersonId.make("zoya") };
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at)
      VALUES (${teammate.personId}, ${orgId}, 'zoya', 'Zoya', '1970-01-01T00:00:00.000Z')`;
    let unreadable = true;
    yield* memory.attachWriter({
      undo: () => Effect.die("Unused"),
      retire: () => Effect.die("Unused"),
      restore: () => Effect.die("Unused"),
      recordDecision: () => Effect.die("Unused"),
      relabel: () => Effect.die("Unused"),
      items: () => (unreadable ? Effect.fail({ _tag: "MemoryRepoError" }) : Effect.succeed([])),
    });

    const input = { orgId, text: "invented terms", limit: 5 };
    const failed = yield* memory.search([owner], input).pipe(Effect.result);
    assert.strictEqual(failed._tag, "Failure");
    if (failed._tag === "Failure") assert.include(failed.failure, { reason: "unavailable" });
    assert.deepStrictEqual(yield* memory.search([teammate], input), []);
    assert.deepStrictEqual(yield* memory.search([owner], { ...input, text: "  " }), []);

    const { row } = yield* records.create(
      orgId,
      {
        actor: { _tag: "person", personId: owner.personId },
        via: "owner",
        askedBy: owner.personId,
      },
      {
        originKey: "invented-terms",
        title: "Invented terms",
        owner: { _tag: "person", personId: owner.personId },
      },
    );
    const searchInput = { ...input, everything: true as const };
    const result = yield* OwnerDocs.search([owner], searchInput).pipe(Effect.provide(services));
    assert.deepStrictEqual(
      result.hits.map((hit) => hit.recordId),
      [row.recordId],
    );
    assert.propertyVal(result, "memoryUnavailable", true);
    assert.notProperty(
      yield* OwnerDocs.search([teammate], searchInput).pipe(Effect.provide(services)),
      "memoryUnavailable",
    );
    unreadable = false;
    assert.notProperty(
      yield* OwnerDocs.search([owner], searchInput).pipe(Effect.provide(services)),
      "memoryUnavailable",
    );
  }).pipe(Effect.scoped, Effect.provide(root)),
);

// Review of 69b673e063: a dream suggested X while X was only on its branch; the owner listed Y
// alone; the branch merged, and the old listing's yes-to-all let the team know X, never shown.
it.effect(
  "the owner's list says who said each item and when, quoting only what he can still read",
  () =>
    Effect.gen(function* () {
      const kin = yield* Kin.KinServer;
      const services = Option.getOrThrow(kin.services);
      const repo = yield* Repository.KinChatRepository;
      const sql = yield* SqlClient.SqlClient;
      yield* pairSession(session.sessionId);
      const [owner] = yield* Context.get(services, KinIdentity).resolve(session);
      assert.isDefined(owner);
      const { orgId } = owner;
      yield* repo.insertAgent({
        orgId,
        agentId,
        displayName: "Lead",
        role: "lead",
        ownerPersonId: owner.personId,
        createdAt: "1970-01-01T00:00:00.000Z",
      });
      const chats = Context.get(services, KinChatService);
      const direct = yield* chats.createDirect(owner, { orgId, agentId });
      const said = yield* chats.send(owner, {
        chatId: direct.chatId,
        body: "Invented: the demo client wants every report as a PDF.",
        clientMessageId: "said",
      });
      const removed = yield* chats.send(owner, {
        chatId: direct.chatId,
        body: "Invented words the owner later deleted.",
        clientMessageId: "removed",
      });
      yield* sql`UPDATE kin_messages SET body = '', status = 'deleted'
      WHERE org_id = ${orgId} AND message_id = ${removed.messageId}`;
      // A room the owner has since left: what was said there is no longer his to open.
      yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, last_seq, created_at)
      VALUES ('left-room', ${orgId}, 'team_group', 1, '2026-11-01T00:00:00.000Z')`;
      yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at, left_at)
      VALUES ('owner-left', ${orgId}, 'left-room', 'person', ${owner.personId}, 'member',
        '2026-11-01T00:00:00.000Z', '2026-11-02T00:00:00.000Z')`;
      yield* sql`INSERT INTO kin_messages (message_id, org_id, chat_id, seq, author_kind, author_person_id,
        author_member_id, author_role, kind, body, mentions_json, status, created_at)
      VALUES ('left-message', ${orgId}, 'left-room', 1, 'human', ${owner.personId}, 'owner-left',
        'member', 'text', 'Invented words in a room he left.', '[]', 'posted', '2026-11-01T10:00:00.000Z')`;
      const chatSource = (chatId: string, messageId: string) =>
        `kin:chat:${chatId}:message:${messageId}`;
      const item = (id: string, fields: Partial<MemoryItemHead>) => ({
        head: decodeHead({
          id,
          orgId,
          path: `claims/${id}.md`,
          kind: "claim",
          title: `Invented ${id}`,
          status: "open",
          due: null,
          recorded_at: "2026-11-03T00:00:00.000Z",
          valid_from: "2026-11-03T00:00:00.000Z",
          invalid_at: null,
          superseded_by: null,
          review_by: null,
          source: chatSource(direct.chatId, said.messageId),
          said_by: "fixture-owner",
          trust: "owner",
          links: [],
          ...fields,
        }),
        body: "Invented body.\n",
      });
      const items = [
        item("quoted", { quote: "every report as a PDF" }),
        // Saved before quotes: who and when, and no words.
        item("old", {}),
        item("deleted", {
          source: chatSource(direct.chatId, removed.messageId),
          quote: "Invented words the owner later deleted",
        }),
        item("left", {
          source: chatSource("left-room", "left-message"),
          quote: "Invented words in a room he left",
        }),
        item("inferred", { source: "wakeup:invented", said_by: agentId, trust: "agent" }),
      ];
      const memory = Context.get(services, KinMemoryChanges);
      yield* memory.attachWriter({
        undo: () => Effect.die("Unused"),
        retire: () => Effect.die("Unused"),
        restore: () => Effect.die("Unused"),
        recordDecision: () => Effect.die("Unused"),
        relabel: () => Effect.die("Unused"),
        items: () => Effect.succeed(items),
      });
      const listed = Object.fromEntries(
        (yield* memory.list([owner], { orgId })).items.map((entry) => [
          entry.itemId,
          entry.provenance,
        ]),
      );
      // The message to open it at, only while he can open that message now.
      const message = { chatId: direct.chatId, messageId: said.messageId };
      const stated = {
        saidBy: "fixture-owner",
        trust: "owner" as const,
        recordedAt: "2026-11-03T00:00:00.000Z",
      };
      assert.deepStrictEqual(listed, {
        quoted: { ...stated, saidAt: said.createdAt, quote: "every report as a PDF", message },
        old: { ...stated, saidAt: said.createdAt, quote: null, message },
        // No link, and nothing that says the message or the room exists.
        deleted: { ...stated, saidAt: null, quote: null },
        left: { ...stated, saidAt: null, quote: null },
        inferred: {
          saidBy: agentId,
          trust: "agent" as const,
          recordedAt: "2026-11-03T00:00:00.000Z",
          saidAt: null,
          quote: null,
        },
      });
      // Only the owner lists memory at all, so no teammate is ever handed these words.
      const member = [{ _tag: "person" as const, orgId, personId: KinPersonId.make("priya") }];
      assert.include(yield* memory.list(member, { orgId }).pipe(Effect.flip), {
        reason: "not_allowed",
      });
    }).pipe(Effect.scoped, Effect.provide(root)),
);

it.effect("a yes takes only the items and words the owner was shown", () =>
  Effect.gen(function* () {
    const kin = yield* Kin.KinServer;
    const services = Option.getOrThrow(kin.services);
    yield* pairSession(session.sessionId);
    const [owner] = yield* Context.get(services, KinIdentity).resolve(session);
    assert.isDefined(owner);
    const { orgId } = owner;
    const item = (id: string) => ({
      head: decodeHead({
        id,
        orgId,
        path: `claims/${id}.md`,
        kind: "claim",
        title: `Invented ${id}`,
        status: "open",
        due: null,
        recorded_at: "2026-11-01T00:00:00.000Z",
        valid_from: "2026-11-01T00:00:00.000Z",
        invalid_at: null,
        superseded_by: null,
        review_by: null,
        source: "fixture",
        said_by: "fixture",
        trust: "owner",
        links: [],
        sensitive: false,
      }),
      body: "Invented body.\n",
    });
    // X is on the dream's review branch only; Y is on the default branch.
    let items = [item("y")];
    const memory = Context.get(services, KinMemoryChanges);
    yield* memory.attachWriter({
      undo: () => Effect.die("Unused"),
      retire: () => Effect.die("Unused"),
      restore: () => Effect.die("Unused"),
      recordDecision: () => Effect.die("Unused"),
      items: () => Effect.succeed(items),
      relabel: (_org, input) =>
        Effect.succeed({ head: items.find((each) => each.head.id === input.itemId)!.head }),
    });
    yield* suggest(orgId, "x", fingerprint(item("x")));
    yield* suggest(orgId, "y", fingerprint(item("y")));
    const listing = yield* memory.list([owner], { orgId });
    assert.deepStrictEqual(
      listing.items.map((each) => [each.itemId, each.visibility]),
      [["y", "suggested"]],
    );
    // The branch merges: X is current, and suggested as these very words.
    items = [...items, item("x")];
    const shown = listing.items.filter((each) => each.visibility === "suggested");
    const confirmed = yield* memory.confirmSuggestions([owner], {
      orgId,
      itemIds: shown.map((each) => each.itemId),
      versions: Object.fromEntries(shown.map((each) => [each.itemId, String(each.version)])),
    });
    assert.deepStrictEqual(
      confirmed.items.map((each) => each.itemId),
      ["y"],
    );
    const after = yield* memory.list([owner], { orgId });
    assert.deepStrictEqual(
      Object.fromEntries(after.items.map((each) => [each.itemId, each.visibility])),
      { y: "team", x: "suggested" },
    );
  }).pipe(Effect.scoped, Effect.provide(root)),
);

it.effect("the Memory page's read says how many items the last landed night left out", () =>
  Effect.gen(function* () {
    const kin = yield* Kin.KinServer;
    const services = Option.getOrThrow(kin.services);
    const sql = yield* SqlClient.SqlClient;
    yield* pairSession(session.sessionId);
    const [owner] = yield* Context.get(services, KinIdentity).resolve(session);
    assert.isDefined(owner);
    const { orgId } = owner;
    const memory = Context.get(services, KinMemoryChanges);
    yield* memory.attachWriter({
      undo: () => Effect.die("Unused"),
      retire: () => Effect.die("Unused"),
      restore: () => Effect.die("Unused"),
      recordDecision: () => Effect.die("Unused"),
      relabel: () => Effect.die("Unused"),
      items: () => Effect.succeed([]),
    });
    const insertRun = (ownerDate: string, status: "succeeded" | "failed", failure: string | null) =>
      sql`INSERT INTO kin_dream_runs (org_id, owner_date, dream_id, full, status, branch, head,
          material_from, material_until, failure, started_at, ended_at)
        VALUES (${orgId}, ${ownerDate}, ${`dream_${ownerDate}`}, 0, ${status}, ${`dream/${ownerDate}`},
          ${status === "succeeded" ? "abc" : null}, 0, 1, ${failure}, 1, 2)`;
    const list = () => memory.list([owner], { orgId });

    assert.notProperty(yield* list(), "nightlyLeftOut");
    yield* insertRun(
      "2026-11-23",
      "succeeded",
      ["claims/rate.md", "claims/delivery.md"]
        .map(
          (path) =>
            `${DREAM_LEFT_OUT_PREFIX}${path}: an item from an edit quotes only what the person typed in it`,
        )
        .join("\n"),
    );
    const nightlyLeftOut = { ownerDate: "2026-11-23", count: 2 };
    assert.deepInclude(yield* list(), { nightlyLeftOut });
    assert.deepInclude(yield* memory.list([owner], { orgId, forgotten: true }), { nightlyLeftOut });

    yield* insertRun("2026-11-24", "failed", "Memory update failed.");
    assert.deepInclude(yield* list(), { nightlyLeftOut });

    yield* insertRun("2026-11-25", "succeeded", null);
    assert.notProperty(yield* list(), "nightlyLeftOut");

    const personId = KinPersonId.make("zoya");
    yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at)
      VALUES (${personId}, ${orgId}, 'zoya', 'Zoya', '2026-11-23T00:00:00.000Z')`;
    const member = { _tag: "person" as const, orgId, personId };
    assert.include(yield* memory.list([member], { orgId }).pipe(Effect.flip), {
      reason: "not_allowed",
    });
  }).pipe(Effect.scoped, Effect.provide(root)),
);
