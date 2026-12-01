// @effect-diagnostics nodeBuiltinImport:off -- the tests look at the real tree Kin writes, in a fresh temp folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import {
  KinAgentId,
  type KinAttachment,
  type KinChatError,
  KinChatId,
  type KinFilesChangeResult,
  KinOrgId,
  KinPersonId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { KinAttachmentStore } from "../chat/KinAttachmentStore.ts";
import * as KinPersistence from "../persistence/KinPersistence.ts";
import { makeMigratedSqliteLayer } from "../persistence/migratedSqlite.testkit.ts";
import { ASK_OWNER, diskMessage, type FilesActor, make, OUTSIDE_FILES } from "./KinFiles.ts";

// Invented company, people and files only; every tree lives in a fresh temp folder.
const orgId = KinOrgId.make("tidewater");
const rhea = KinPersonId.make("rhea");
const ravi = KinPersonId.make("ravi");
const meera = KinPersonId.make("meera");
const kai = KinPersonId.make("kai");
const finance = KinAgentId.make("finance");
const owner: FilesActor = { _tag: "person", personId: rhea, ownTap: true };
const ownerByApiKey: FilesActor = { _tag: "person", personId: rhea, ownTap: false };
const coOwner: FilesActor = { _tag: "person", personId: ravi, ownTap: true };
const member: FilesActor = { _tag: "person", personId: meera, ownTap: true };
const noPlace: FilesActor = { _tag: "person", personId: kai, ownTap: true };
const agent: FilesActor = { _tag: "agent", agentId: "finance", people: [rhea], wakeupId: "turn-1" };
const teamAgent: FilesActor = {
  _tag: "agent",
  agentId: "growth",
  people: [meera],
  wakeupId: "turn-2",
};
const key: FilesActor = { _tag: "key", personId: rhea };
const system: FilesActor = { _tag: "system" };
const DAY = 24 * 60 * 60 * 1000;

const temp = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kin-files-test-"));
let stored = 0;
/** Claims a pending upload by moving it into the store under a fresh Kin id, as the real claim does. */
const fakeStore = (attachmentsDir: string, pendingDir: string) =>
  Layer.mock(KinAttachmentStore)({
    claim: (attachments) =>
      Effect.sync(() => ({
        claimed: { attachments: [], claimedPaths: [], moved: [] },
        attachments: attachments.map((attachment) => {
          stored += 1;
          const id = `kin-chat-00000000-0000-4000-8000-${String(stored).padStart(12, "0")}-txt`;
          NodeFS.mkdirSync(attachmentsDir, { recursive: true });
          NodeFS.renameSync(
            NodePath.join(pendingDir, attachment.id),
            NodePath.join(attachmentsDir, `${id}.txt`),
          );
          return { ...attachment, id };
        }),
      })),
    release: () => Effect.void,
    remove: (ids) =>
      Effect.sync(() => {
        for (const id of ids)
          NodeFS.rmSync(NodePath.join(attachmentsDir, `${id}.txt`), { force: true });
      }),
  });

const itemOf = (result: KinFilesChangeResult) => {
  if (result._tag !== "changed") throw new Error(`expected a change, got ${result._tag}`);
  return result.items[0]!;
};
const batchOf = (result: KinFilesChangeResult) => {
  if (result._tag !== "changed") throw new Error(`expected a change, got ${result._tag}`);
  return result.batchId;
};
const failure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flip(effect).pipe(Effect.map((error) => error as unknown as KinChatError));

const setup = Effect.gen(function* () {
  const stateDir = temp();
  const attachmentsDir = NodePath.join(stateDir, "attachments");
  const pendingDir = NodePath.join(stateDir, "pending");
  NodeFS.mkdirSync(pendingDir, { recursive: true });
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO kin_orgs (org_id, name, created_at) VALUES (${orgId}, 'Tidewater Freight', 1)`;
  yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at, access,
      sees_docs)
    VALUES (${rhea}, ${orgId}, 'rhea', 'Rhea', '2026-11-01T00:00:00Z', 'owner', 0),
      (${ravi}, ${orgId}, 'ravi', 'Ravi', '2026-11-01T00:00:00Z', 'co_owner', 0),
      (${meera}, ${orgId}, 'meera', 'Meera', '2026-11-01T00:00:00Z', 'member', 1),
      (${kai}, ${orgId}, 'kai', 'Kai', '2026-11-01T00:00:00Z', 'member', 0)`;
  const files = yield* make({ stateDir, attachmentsDir }).pipe(
    Effect.provide(fakeStore(attachmentsDir, pendingDir)),
  );
  let n = 0;
  const pending = (name: string, text: string): KinAttachment => {
    n += 1;
    const id = `pending-00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    NodeFS.writeFileSync(NodePath.join(pendingDir, id), text);
    return { type: "file", id, name, mimeType: "text/plain", sizeBytes: Math.max(1, text.length) };
  };
  const upload = (actor: FilesActor, parentId: string, name: string, text: string) =>
    files
      .upload(orgId, actor, parentId, [pending(name, text)], "session:test")
      .pipe(Effect.map(itemOf));
  const roleOf = Effect.fn("test.roleOf")(function* (role: string) {
    yield* files.list(orgId, owner, {});
    const [row] = yield* sql<{ id: string }>`SELECT file_id AS id FROM kin_files
      WHERE org_id = ${orgId} AND role = ${role} AND trashed_at IS NULL`;
    return row!.id;
  });
  const onDisk = (...parts: Array<string>) => NodePath.join(files.rootDir(orgId), ...parts);
  return { sql, files, stateDir, upload, roleOf, onDisk };
});

const fresh = KinPersistence.layer.pipe(Layer.provideMerge(makeMigratedSqliteLayer()));
const test = <E>(name: string, body: () => Effect.Effect<void, E, SqlClient.SqlClient>) =>
  it.effect(name, () => body().pipe(Effect.provide(fresh)));

describe("KinFiles", () => {
  test("a file opens for its folder's whole team or the owners, never for a named list", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload } = yield* setup;
      const top = yield* files.list(orgId, owner, {});
      assert.deepStrictEqual(
        top.items.map((item) => [item.name, item.audience]),
        [
          ["Clients", "team"],
          ["Company", "team"],
          ["From mail", "owners"],
          ["Money", "owners"],
          ["Unfiled", "team"],
        ],
      );
      // A teammate with Files sees the team's folders; without the place, nothing at all.
      const mine = yield* files.list(orgId, member, {});
      assert.deepStrictEqual(
        mine.items.map((item) => item.name),
        ["Clients", "Company", "Unfiled"],
      );
      assert.strictEqual((yield* failure(files.list(orgId, noPlace, {}))).reason, "not_found");
      assert.deepStrictEqual(
        (yield* files.list(orgId, coOwner, {})).items.map((item) => item.name),
        top.items.map((item) => item.name),
      );
      // A file's own label keeps it to the owners; clearing it opens it to the folder's team again.
      const company = yield* roleOf("company");
      const bands = yield* upload(owner, company, "Pay bands.txt", "bands");
      assert.strictEqual(bands.audience, "team");
      const labelled = itemOf(yield* files.label(orgId, owner, bands.id, "owners"));
      assert.deepStrictEqual([labelled.audience, labelled.narrower], ["owners", true]);
      assert.strictEqual(
        (yield* failure(files.get(orgId, member, { id: bands.id }))).reason,
        "not_found",
      );
      itemOf(yield* files.label(orgId, owner, bands.id, null));
      assert.strictEqual(
        (yield* files.get(orgId, member, { id: bands.id })).item.name,
        "Pay bands.txt",
      );
      // A shared turn opens only what every person behind it may.
      const both: FilesActor = {
        _tag: "agent",
        agentId: "lead",
        people: [rhea, kai],
        wakeupId: "t",
      };
      assert.strictEqual(
        (yield* failure(files.get(orgId, both, { id: bands.id }))).reason,
        "not_found",
      );
    }));

  test("Money is the owners': a teammate can't list it, open in it, name in it, or tell a file is there", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload, sql } = yield* setup;
      const money = yield* roleOf("money");
      const company = yield* roleOf("company");
      const invoices = yield* roleOf("money.invoices");
      const invoice = yield* upload(owner, invoices, "INV-7 Harbourline.txt", "120.00");
      const missing = "F-99999";
      const reasons = [
        yield* failure(files.list(orgId, member, { folderId: money })),
        yield* failure(files.get(orgId, member, { id: invoice.id })),
        yield* failure(files.get(orgId, member, { id: missing })),
        yield* failure(files.get(orgId, member, { path: "Money/Invoices/INV-7 Harbourline.txt" })),
        yield* failure(files.get(orgId, member, { path: "Money/Nothing here.txt" })),
        yield* failure(files.trash(orgId, member, [invoice.id])),
        yield* failure(files.rename(orgId, member, invoice.id, "x.txt")),
        yield* failure(files.move(orgId, member, [invoice.id], company)),
        yield* failure(files.move(orgId, member, [company], money)),
        yield* failure(files.makeFolder(orgId, member, money, "Mine")),
        yield* failure(files.activity(orgId, member, { folderId: money })),
      ];
      // Every one reads the same as a file that doesn't exist: never "not allowed".
      assert.deepStrictEqual(
        reasons.map((error) => [error.reason, error.message]),
        reasons.map(() => ["not_found", "Kin couldn't find that file."]),
      );
      assert.deepStrictEqual((yield* files.search(orgId, member, "Harbourline")).hits, []);
      assert.lengthOf((yield* files.search(orgId, owner, "harbourline")).hits, 1);
      // A mention or a link of a Money file and of no file at all look the same to a teammate.
      assert.deepStrictEqual(yield* files.chips(orgId, member, [invoice.id, missing]), [
        { _tag: "locked", id: invoice.id },
        { _tag: "locked", id: missing },
      ]);
      assert.deepStrictEqual((yield* files.list(orgId, member, { view: "recent" })).items, []);
      const activity = yield* files.activity(orgId, member, {});
      assert.isFalse(activity.changes.some((change) => change.item.id === invoice.id));
      // Its bytes don't open for them through the asset route either.
      const [copy] = yield* sql<{ id: string }>`SELECT attachment_id AS id FROM kin_file_copies`;
      assert.isFalse(yield* files.copyReadable(orgId, meera, copy!.id));
      assert.isTrue(yield* files.copyReadable(orgId, ravi, copy!.id));
    }));

  test("Trash keeps a file 30 days; only time or an owner's own tap deletes it", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload, sql, stateDir } = yield* setup;
      const company = yield* roleOf("company");
      const plan = yield* upload(owner, company, "Plan.txt", "v1");
      itemOf(yield* files.trash(orgId, agent, [plan.id]));
      const trash = yield* files.list(orgId, owner, { view: "trash" });
      assert.deepStrictEqual(
        trash.items.map((item) => [item.name, item.trashed?.daysLeft, item.trashed?.by]),
        [["Plan.txt", 30, { _tag: "agent", agentId: finance }]],
      );
      // Moved into Kin's Trash folder, never deleted.
      const slot = NodePath.join(stateDir, "kin", "files-trash");
      assert.isTrue(
        NodeFS.readdirSync(slot, { recursive: true, encoding: "utf8" }).some((entry) =>
          entry.endsWith("Plan.txt"),
        ),
      );
      // Nobody but an owner's own tap empties it: no agent, key, API key, scheduled path or teammate.
      for (const actor of [agent, key, system, ownerByApiKey, member, teamAgent])
        assert.strictEqual(
          (yield* failure(files.emptyTrash(orgId, actor, 1))).message,
          "Only the owner or a co-owner can do that, from their own Kin app.",
        );
      // The confirm names the count; a different count changes nothing.
      assert.strictEqual(
        (yield* failure(files.emptyTrash(orgId, coOwner, 2))).reason,
        "invalid_state",
      );
      yield* TestClock.adjust(29 * DAY);
      assert.strictEqual(yield* files.purgeExpired(orgId), 0);
      assert.lengthOf(yield* sql`SELECT 1 FROM kin_files WHERE file_id = ${plan.id}`, 1);
      yield* TestClock.adjust(DAY);
      assert.strictEqual(yield* files.purgeExpired(orgId), 1);
      assert.lengthOf(yield* sql`SELECT 1 FROM kin_files WHERE file_id = ${plan.id}`, 0);
      // The restore copy outlives its file by the Undo window, then goes with time alone.
      assert.lengthOf(yield* sql`SELECT 1 FROM kin_file_copies`, 1);
      yield* TestClock.adjust(31 * DAY);
      yield* files.purgeExpired(orgId);
      assert.lengthOf(yield* sql`SELECT 1 FROM kin_file_copies`, 0);
      // A co-owner's own tap, for the count the confirm named, and it is recorded as theirs.
      const notes = yield* upload(owner, company, "Notes.txt", "n");
      itemOf(yield* files.trash(orgId, member, [notes.id]));
      assert.deepStrictEqual(yield* files.emptyTrash(orgId, coOwner, 1), { removed: 1 });
      assert.lengthOf(
        yield* sql`SELECT 1 FROM kin_file_changes WHERE op = 'purge' AND actor_kind = 'person'
          AND actor_id = ${ravi}`,
        1,
      );
    }));

  test("widening is a person's own tap: an agent, a key, an API key and Kin itself are told to ask the owner", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload } = yield* setup;
      const quotes = yield* roleOf("money.quotes");
      const company = yield* roleOf("company");
      const quote = yield* upload(owner, quotes, "Q-3.txt", "quote");
      for (const actor of [agent, key, ownerByApiKey, system]) {
        // Marking a folder the team's opens it, even inside an owners' folder.
        for (const folder of [quotes, yield* roleOf("money")])
          assert.strictEqual(
            (yield* failure(files.setAudience(orgId, actor, folder, "team"))).message,
            ASK_OWNER,
          );
        assert.strictEqual(
          (yield* failure(files.move(orgId, actor, [quote.id], company))).message,
          ASK_OWNER,
        );
        assert.strictEqual(
          (yield* failure(files.move(orgId, actor, [quote.id], company, "widen"))).message,
          ASK_OWNER,
        );
        assert.strictEqual(
          (yield* failure(files.copy(orgId, actor, [quote.id], company))).message,
          ASK_OWNER,
        );
      }
      // The person is asked first, with who would gain sight; nothing moves until they choose.
      const asked = yield* files.move(orgId, owner, [quote.id], company);
      assert.deepStrictEqual(asked, { _tag: "wider", gains: [{ personId: meera, name: "Meera" }] });
      assert.strictEqual((yield* files.get(orgId, owner, { id: quote.id })).item.parentId, quotes);
      // An agent may move it while keeping it to the owners: that widens nothing.
      const kept = itemOf(yield* files.move(orgId, agent, [quote.id], company, "keepNarrow"));
      assert.deepStrictEqual(
        [kept.parentId, kept.audience, kept.narrower],
        [company, "owners", true],
      );
      assert.strictEqual(
        (yield* failure(files.get(orgId, member, { id: quote.id }))).reason,
        "not_found",
      );
      // Clearing that label is widening again; narrowing is free.
      assert.strictEqual(
        (yield* failure(files.label(orgId, agent, quote.id, null))).message,
        ASK_OWNER,
      );
      itemOf(yield* files.label(orgId, owner, quote.id, null));
      assert.strictEqual((yield* files.get(orgId, member, { id: quote.id })).item.audience, "team");
      itemOf(yield* files.label(orgId, agent, quote.id, "owners"));
      // The owner's own tap, as the person they are: the move goes through when they choose to widen.
      itemOf(yield* files.label(orgId, owner, quote.id, null));
      const back = itemOf(yield* files.move(orgId, owner, [quote.id], quotes));
      assert.strictEqual(back.audience, "owners");
      const widened = itemOf(yield* files.move(orgId, coOwner, [quote.id], company, "widen"));
      assert.strictEqual(widened.audience, "team");
    }));

  test("a turn that read outside text may read files and change none", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload, sql } = yield* setup;
      const company = yield* roleOf("company");
      const unfiled = yield* roleOf("unfiled");
      const plan = yield* upload(owner, company, "Plan.txt", "v1");
      const gone = yield* upload(owner, company, "Old.txt", "old");
      itemOf(yield* files.trash(orgId, owner, [gone.id]));
      const moved = batchOf(yield* files.move(orgId, owner, [plan.id], unfiled));
      yield* sql`INSERT INTO kin_wakeup_outside_reads (org_id, wakeup_id, read_at, source)
        VALUES (${orgId}, 'turn-1', 1, 'mail:inbox')`;
      assert.strictEqual((yield* files.get(orgId, agent, { id: plan.id })).item.name, "Plan.txt");
      assert.lengthOf((yield* files.list(orgId, agent, { folderId: unfiled })).items, 1);
      const refusals = [
        yield* failure(files.move(orgId, agent, [plan.id], company)),
        yield* failure(files.copy(orgId, agent, [plan.id], company)),
        yield* failure(files.rename(orgId, agent, plan.id, "New.txt")),
        yield* failure(files.trash(orgId, agent, [plan.id])),
        yield* failure(files.restore(orgId, agent, [gone.id])),
        yield* failure(files.makeFolder(orgId, agent, company, "Inbox")),
        yield* failure(files.undo(orgId, agent, moved)),
        yield* failure(files.label(orgId, agent, plan.id, "owners")),
      ];
      assert.deepStrictEqual(
        refusals.map((error) => error.message),
        refusals.map(() => OUTSIDE_FILES),
      );
      // Another turn of the same agent is not held back.
      const later: FilesActor = { ...agent, wakeupId: "turn-9" } as FilesActor;
      itemOf(yield* files.rename(orgId, later, plan.id, "New.txt"));
    }));

  test("a mention is the id alone, drawn per reader; the sender learns first who can't open it", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload, sql } = yield* setup;
      const company = yield* roleOf("company");
      const quotes = yield* roleOf("money.quotes");
      const open = yield* upload(owner, company, "Brief.txt", "brief");
      const secret = yield* upload(owner, quotes, "Termination - Ravi.txt", "x");
      const binned = yield* upload(owner, company, "Draft.txt", "d");
      itemOf(yield* files.trash(orgId, owner, [binned.id]));
      assert.deepStrictEqual(yield* files.chips(orgId, member, [open.id, secret.id, binned.id]), [
        { _tag: "open", id: open.id, name: "Brief.txt", path: "Company", kind: "file" },
        { _tag: "locked", id: secret.id },
        { _tag: "trashed", id: binned.id, name: "Draft.txt", daysLeft: 30, restorable: true },
      ]);
      // A move shows live: the chip follows the file, never its old path.
      itemOf(yield* files.move(orgId, owner, [open.id], yield* roleOf("unfiled")));
      assert.deepStrictEqual((yield* files.chips(orgId, member, [open.id]))[0], {
        _tag: "open",
        id: open.id,
        name: "Brief.txt",
        path: "Unfiled",
        kind: "file",
      });
      // Deleted for good reads as gone to an owner; to a teammate, as any file they can't open.
      itemOf(yield* files.trash(orgId, owner, [secret.id]));
      yield* files.emptyTrash(orgId, owner, 2);
      assert.deepStrictEqual(yield* files.chips(orgId, owner, [secret.id]), [
        { _tag: "gone", id: secret.id },
      ]);
      assert.deepStrictEqual(yield* files.chips(orgId, member, [secret.id]), [
        { _tag: "locked", id: secret.id },
      ]);
      // Before sending: who in the chat can't open it.
      const chatId = KinChatId.make("team");
      yield* sql`INSERT INTO kin_chats (org_id, chat_id, kind, last_seq, created_at)
        VALUES (${orgId}, ${chatId}, 'team_group', 0, '2026-11-01T00:00:00Z')`;
      yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id,
          role, joined_at)
        VALUES ('m1', ${orgId}, ${chatId}, 'person', ${rhea}, 'owner', '2026-11-01T00:00:00Z'),
          ('m2', ${orgId}, ${chatId}, 'person', ${meera}, 'member', '2026-11-01T00:00:00Z'),
          ('m3', ${orgId}, ${chatId}, 'person', ${kai}, 'member', '2026-11-01T00:00:00Z')`;
      const pay = yield* upload(owner, quotes, "Pay.txt", "p");
      assert.deepStrictEqual(yield* files.reach(orgId, owner, chatId, [open.id, pay.id]), {
        files: [
          { id: open.id, cannotOpen: [{ personId: kai, name: "Kai" }] },
          {
            id: pay.id,
            cannotOpen: [
              { personId: kai, name: "Kai" },
              { personId: meera, name: "Meera" },
            ],
          },
        ],
      });
      // A teammate can't ask about a file they can't open: it reads as missing.
      assert.strictEqual(
        (yield* failure(files.reach(orgId, member, chatId, [pay.id]))).reason,
        "not_found",
      );
    }));

  test("every change says who made it, and Undo puts back exactly what was there", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload, onDisk } = yield* setup;
      const company = yield* roleOf("company");
      const unfiled = yield* roleOf("unfiled");
      const plan = yield* upload(member, company, "Plan.txt", "v1");
      const moved = batchOf(yield* files.move(orgId, agent, [plan.id], unfiled));
      const renamed = batchOf(yield* files.rename(orgId, owner, plan.id, "Launch plan.txt"));
      assert.isTrue(NodeFS.existsSync(onDisk("Unfiled", "Launch plan.txt")));
      const lines = (yield* files.activity(orgId, owner, {})).changes.filter(
        (change) => change.item.id === plan.id,
      );
      assert.deepStrictEqual(
        lines.map((change) => [change.op, change.by, change.from?.name, change.to?.name]),
        [
          ["rename", { _tag: "person", personId: rhea }, undefined, "Unfiled"],
          ["move", { _tag: "agent", agentId: finance, for: rhea }, "Company", "Unfiled"],
          ["make", { _tag: "person", personId: meera }, undefined, "Company"],
        ],
      );
      assert.deepStrictEqual(
        (yield* files.activity(orgId, owner, { who: "agents" })).changes.map((change) => change.op),
        ["move"],
      );
      // The rename since stops the move's undo: it can't be put back as it was.
      assert.strictEqual((yield* failure(files.undo(orgId, owner, moved))).reason, "invalid_state");
      itemOf(yield* files.undo(orgId, member, renamed));
      const unmove = yield* files.undo(orgId, owner, moved);
      const back = itemOf(unmove);
      assert.deepStrictEqual([back.parentId, back.name], [company, "Plan.txt"]);
      assert.strictEqual(NodeFS.readFileSync(onDisk("Company", "Plan.txt"), "utf8"), "v1");
      assert.isFalse(NodeFS.existsSync(onDisk("Unfiled", "Launch plan.txt")));
      // Undone once only; an undo is itself a change, and undoing it is Redo.
      assert.strictEqual((yield* failure(files.undo(orgId, owner, moved))).reason, "invalid_state");
      // Redo: undoing the undo puts the agent's move back.
      const redone = itemOf(yield* files.undo(orgId, owner, batchOf(unmove)));
      assert.deepStrictEqual([redone.parentId, redone.name], [unfiled, "Plan.txt"]);
      assert.isTrue(NodeFS.existsSync(onDisk("Unfiled", "Plan.txt")));
      // Trash undone comes back where it was; a made folder undone goes to Trash, never away.
      const binned = batchOf(yield* files.trash(orgId, teamAgent, [plan.id]));
      const restored = itemOf(yield* files.undo(orgId, member, binned));
      assert.deepStrictEqual([restored.parentId, restored.trashed], [unfiled, undefined]);
      const made = batchOf(yield* files.makeFolder(orgId, owner, company, "Q4"));
      assert.strictEqual(itemOf(yield* files.undo(orgId, owner, made)).trashed?.daysLeft, 30);
    }));

  test("restore goes back where it was, or to the nearest folder still there, and says which", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload } = yield* setup;
      const company = yield* roleOf("company");
      const q4 = itemOf(yield* files.makeFolder(orgId, owner, company, "Q4"));
      const memo = yield* upload(owner, q4.id, "Memo.txt", "m");
      itemOf(yield* files.trash(orgId, owner, [memo.id]));
      itemOf(yield* files.trash(orgId, owner, [q4.id]));
      const result = yield* files.restore(orgId, owner, [memo.id]);
      assert.deepStrictEqual(result._tag === "changed" ? result.placed : undefined, [
        { id: memo.id, folder: { id: company, name: "Company" }, elsewhere: true },
      ]);
      const twin = yield* upload(owner, company, "Notes.txt", "one");
      itemOf(yield* files.trash(orgId, owner, [twin.id]));
      yield* upload(owner, company, "Notes.txt", "two");
      const named = yield* files.restore(orgId, owner, [twin.id]);
      assert.strictEqual(
        named._tag === "changed" ? named.placed?.[0]?.renamed : undefined,
        "Notes (2).txt",
      );
    }));

  test("no call reaches outside the files root: no .., no absolute path, no link out, no name that folds into another", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload, onDisk, stateDir } = yield* setup;
      const company = yield* roleOf("company");
      yield* upload(owner, company, "Brief.txt", "b");
      for (const path of [
        "../attachments",
        "Company/../Money",
        "/etc/passwd",
        "C:/Windows",
        "\\\\host\\share",
        "Company/./Brief.txt",
        "Company//Brief.txt",
      ])
        assert.strictEqual(
          (yield* failure(files.get(orgId, owner, { path }))).reason,
          "not_found",
          path,
        );
      assert.strictEqual(
        (yield* files.get(orgId, owner, { path: "Company/Brief.txt" })).item.name,
        "Brief.txt",
      );
      for (const name of [
        "..",
        ".",
        "a/b",
        "a\\b",
        "tab\there",
        ".kin-temp",
        " lead",
        "x".repeat(256),
      ])
        assert.strictEqual(
          (yield* failure(files.makeFolder(orgId, owner, company, name))).reason,
          "invalid_state",
          name,
        );
      // One folder can't hold two names that differ only in case or in how a letter is composed.
      itemOf(yield* files.makeFolder(orgId, owner, company, "Café"));
      for (const name of ["café", "CAFÉ", "Cafe\u0301"])
        assert.strictEqual(
          (yield* failure(files.makeFolder(orgId, owner, company, name))).reason,
          "invalid_state",
          name,
        );
      const other = yield* upload(owner, company, "a.txt", "a");
      assert.strictEqual(
        (yield* failure(files.rename(orgId, owner, other.id, "BRIEF.txt"))).reason,
        "invalid_state",
      );
      // A folder on disk that points outside the root is never followed, and the check says so.
      const outside = NodePath.join(stateDir, "elsewhere");
      NodeFS.mkdirSync(outside);
      const linked = itemOf(yield* files.makeFolder(orgId, owner, company, "Linked"));
      NodeFS.rmdirSync(onDisk("Company", "Linked"));
      NodeFS.symlinkSync(outside, onDisk("Company", "Linked"));
      const refused = yield* failure(files.makeFolder(orgId, owner, linked.id, "Inside"));
      assert.match(refused.message, /points outside Files/);
      assert.deepStrictEqual(NodeFS.readdirSync(outside), []);
      const check = yield* files.check(orgId, owner);
      assert.deepStrictEqual(
        check.problems
          .filter((problem) => problem.problem === "link")
          .map((problem) => problem.path),
        ["Company › Linked"],
      );
    }));

  test("a failing disk says what failed and changes nothing; the check finds what disagrees", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload, onDisk, sql } = yield* setup;
      const company = yield* roleOf("company");
      // Something already on disk where the folder would go: refused, and no row is written.
      NodeFS.writeFileSync(onDisk("Company", "Board"), "not a folder");
      const refused = yield* failure(files.makeFolder(orgId, owner, company, "Board"));
      assert.match(refused.message, /already on Kin's computer there, so nothing was changed/);
      assert.lengthOf(yield* sql`SELECT 1 FROM kin_files WHERE name = 'Board'`, 0);
      // Each disk failure is said plainly.
      assert.deepStrictEqual(
        ["ENOSPC", "EACCES", "TIMEOUT"].map((code) => diskMessage({ _tag: "DiskFailure", code })),
        [
          "Kin's computer is out of space, so nothing was changed. Free some space and try again.",
          "Kin can't write in that folder on its computer, so nothing was changed.",
          "Kin's computer didn't finish in time, so this may not have happened. Files checks again and will say.",
        ],
      );
      // Behind Kin's back: a file gone, one changed, one Kin never made.
      yield* upload(owner, company, "Gone.txt", "g");
      const edited = yield* upload(owner, company, "Edited.txt", "e");
      NodeFS.rmSync(onDisk("Company", "Gone.txt"));
      NodeFS.writeFileSync(onDisk("Company", "Edited.txt"), "edited behind Kin's back");
      const check = yield* files.check(orgId, owner);
      assert.deepStrictEqual(
        check.problems.map((problem) => [problem.path, problem.problem]).toSorted(),
        [
          ["Company › Board", "unknown"],
          ["Company › Edited.txt", "changed"],
          ["Company › Gone.txt", "missing"],
        ],
      );
      // Only the owner level reads the check.
      assert.strictEqual((yield* failure(files.check(orgId, member))).reason, "not_allowed");
      // A mention never waits on the disk: the tree can be gone and chips still answer.
      NodeFS.rmSync(files.rootDir(orgId), { recursive: true, force: true });
      assert.strictEqual((yield* files.chips(orgId, member, [edited.id]))[0]!._tag, "open");
    }));

  test("copies a file or a folder as new files, and Undo of a copy puts it in Trash", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload, onDisk } = yield* setup;
      const company = yield* roleOf("company");
      const unfiled = yield* roleOf("unfiled");
      const q4 = itemOf(yield* files.makeFolder(orgId, owner, company, "Q4"));
      yield* upload(owner, q4.id, "Memo.txt", "memo");
      const copied = yield* files.copy(orgId, member, [q4.id], unfiled);
      if (copied._tag !== "changed") throw new Error("copy");
      assert.strictEqual(NodeFS.readFileSync(onDisk("Unfiled", "Q4", "Memo.txt"), "utf8"), "memo");
      const inside = yield* files.list(orgId, member, { folderId: copied.items[0]!.id });
      assert.deepStrictEqual(
        inside.items.map((item) => item.name),
        ["Memo.txt"],
      );
      itemOf(yield* files.undo(orgId, member, copied.batchId));
      assert.isFalse(NodeFS.existsSync(onDisk("Unfiled", "Q4")));
      assert.strictEqual(NodeFS.readFileSync(onDisk("Company", "Q4", "Memo.txt"), "utf8"), "memo");
    }));

  test("mirrors each doc as a file in its home, follows its versions, title and Trash, and never refiles a deleted one", () =>
    Effect.gen(function* () {
      const { files, sql, onDisk, stateDir } = yield* setup;
      yield* sql`INSERT INTO kin_registers (org_id, register_id, name, key_prefix, created_at)
        VALUES (${orgId}, 'docs', 'Docs', 'D', 1), (${orgId}, 'clients', 'Clients', 'C', 1)`;
      const record = (
        id: string,
        key: string,
        title: string,
        extra: Record<string, unknown> = {},
      ) =>
        sql`INSERT INTO kin_records (org_id, record_id, register_id, key, title, owner_kind, owner_id,
            created_by_kind, origin_key, created_at, updated_at, state, team_shared, party_id,
            fields_json)
          VALUES (${orgId}, ${id}, ${extra["register"] ?? "docs"}, ${key}, ${title}, 'person', ${rhea},
            'person', ${extra["origin"] ?? `seed:${id}`}, 1, 1, ${extra["state"] ?? "open"},
            ${extra["shared"] ?? 0}, ${extra["party"] ?? null}, ${extra["fields"] ?? "{}"})`;
      const version = (id: string, n: number, body: string, file: unknown = null) =>
        sql`INSERT INTO kin_doc_versions (org_id, record_id, version, body_kind, body, title, kind,
            summary, operations_json, actor_kind, actor_id, via, wakeup_id, origin_key, created_at,
            file_json)
          VALUES (${orgId}, ${id}, ${n}, ${file === null ? "markdown" : "file"}, ${body}, 'x',
            ${n === 1 ? "created" : "edited"}, 'Wrote it', '[]', 'agent', 'finance', 'lead', 'w-1',
            ${`seed:${id}:${n}`}, ${Date.UTC(2026, 10, 20)}, ${file === null ? null : JSON.stringify(file)})`;
      yield* record("c1", "C-1", "Harbourline", { register: "clients" });
      yield* record("d1", "D-1", "Launch plan", { fields: '{"home":"company"}', shared: 1 });
      yield* version("d1", 1, "# Launch");
      yield* record("d2", "D-2", "Pricing", { party: "c1" });
      yield* version("d2", 1, "# Prices");
      yield* record("d3", "D-3", "Old notes", { state: "dropped" });
      yield* version("d3", 1, "# Old");
      yield* record("d4", "D-4", "Finance", { origin: "kin-character:finance" });
      yield* version("d4", 1, "# Who Finance is");
      // A mail attachment saved as a doc: already in the store, so its copy is a link, not a copy.
      const attachments = NodePath.join(stateDir, "attachments");
      NodeFS.mkdirSync(attachments, { recursive: true });
      const pdf = "kin-chat-11111111-1111-4111-8111-111111111111-pdf";
      NodeFS.writeFileSync(NodePath.join(attachments, `${pdf}.pdf`), "%PDF-1.4 invented");
      yield* record("d5", "D-5", "Statement", {});
      yield* version("d5", 1, "", {
        source: { kind: "mail", from: "bank@example.com", date: null, untrusted: true },
        attachmentId: pdf,
        name: "Statement Nov.pdf",
        mimeType: "application/pdf",
        bytes: 17,
        sha256: "a".repeat(64),
        pages: null,
        recipe: null,
        inputsHash: "b".repeat(64),
        workerId: "w",
        number: null,
        draft: false,
      });
      // A bill Kin read becomes a file under Money, by the month it came in.
      const photo = "kin-chat-22222222-2222-4222-8222-222222222222-jpg";
      NodeFS.writeFileSync(NodePath.join(attachments, `${photo}.jpg`), "invented jpeg");
      yield* sql`INSERT INTO kin_bill_reads (org_id, sha256, attachment_id, chat_id, message_id, name,
          file_type, mime_type, size_bytes, batch_id, position, agent_id, card_chat_id, widget_id,
          added_by_person_id, added_at, state)
        VALUES (${orgId}, ${"c".repeat(64)}, ${photo}, 'chat', 'm', 'Harbor Cafe.jpg', 'image',
          'image/jpeg', 13, 'b', 0, 'finance', 'chat', 'w', ${meera}, ${Date.UTC(2026, 9, 3)}, 'read')`;
      assert.strictEqual(yield* files.syncDocs(orgId), 0);
      assert.strictEqual(
        NodeFS.readFileSync(onDisk("Company", "Launch plan.md"), "utf8"),
        "# Launch",
      );
      assert.strictEqual(
        NodeFS.readFileSync(onDisk("Clients", "Harbourline", "Pricing.md"), "utf8"),
        "# Prices",
      );
      assert.strictEqual(
        NodeFS.readFileSync(onDisk("From mail", "Statement Nov.pdf"), "utf8"),
        "%PDF-1.4 invented",
      );
      assert.isTrue(
        NodeFS.existsSync(onDisk("Money", "Bills and receipts", "2026-10", "Harbor Cafe.jpg")),
      );
      assert.isFalse(NodeFS.existsSync(onDisk("Unfiled", "Finance.md")), "characters stay out");
      const shared = yield* files.get(orgId, member, { path: "Company/Launch plan.md" });
      assert.deepStrictEqual(shared.item.doc, { key: "D-1" });
      assert.deepStrictEqual(shared.item.changedBy, { _tag: "agent", agentId: finance });
      // Not shared with the team in Docs: the owners' alone in Files too.
      assert.strictEqual(
        (yield* failure(files.get(orgId, member, { path: "Clients/Harbourline/Pricing.md" })))
          .reason,
        "not_found",
      );
      const mail = yield* files.get(orgId, owner, { path: "From mail/Statement Nov.pdf" });
      assert.isTrue(mail.item.untrusted);
      const deleted = (yield* files.list(orgId, owner, { view: "trash" })).items;
      assert.deepStrictEqual(
        deleted.map((item) => [item.name, item.trashed?.daysLeft]),
        [["Old notes.md", 30]],
      );
      // Run again: nothing more is filed or changed.
      const before = yield* sql`SELECT COUNT(*) AS n FROM kin_file_changes`;
      yield* files.syncDocs(orgId);
      assert.deepStrictEqual(yield* sql`SELECT COUNT(*) AS n FROM kin_file_changes`, before);
      // A new version and a new title: the file is rewritten and renamed, by who wrote it.
      yield* sql`UPDATE kin_records SET title = 'Go-live plan' WHERE record_id = 'd1'`;
      yield* version("d1", 2, "# Go live");
      yield* files.syncDoc(orgId, "d1");
      assert.isFalse(NodeFS.existsSync(onDisk("Company", "Launch plan.md")));
      assert.strictEqual(
        NodeFS.readFileSync(onDisk("Company", "Go-live plan.md"), "utf8"),
        "# Go live",
      );
      const lines = (yield* files.activity(orgId, owner, {})).changes.slice(0, 2);
      assert.deepStrictEqual(
        lines.map((line) => [line.op, line.by]),
        [
          ["rename", { _tag: "agent", agentId: finance }],
          ["write", { _tag: "agent", agentId: finance }],
        ],
      );
      // A Kin document is renamed and deleted in Docs for now, never by its file.
      const id = shared.item.id;
      for (const refused of [
        yield* failure(files.rename(orgId, owner, id, "Other.md")),
        yield* failure(files.trash(orgId, owner, [id])),
        yield* failure(files.trash(orgId, owner, [shared.item.parentId!])),
      ])
        assert.match(refused.message, /in Docs/);
      // Deleted in Docs: into Trash, then gone after 30 days, and not filed again while deleted.
      yield* sql`UPDATE kin_records SET state = 'dropped' WHERE record_id = 'd1'`;
      yield* files.syncDocs(orgId);
      assert.isFalse(NodeFS.existsSync(onDisk("Company", "Go-live plan.md")));
      yield* TestClock.adjust(31 * DAY);
      assert.strictEqual(yield* files.purgeExpired(orgId), 2);
      yield* files.syncDocs(orgId);
      assert.lengthOf(yield* sql`SELECT 1 FROM kin_files WHERE record_id = 'd1'`, 0);
      // Brought back in Docs: filed again, as it is now.
      yield* sql`UPDATE kin_records SET state = 'open' WHERE record_id = 'd1'`;
      yield* files.syncDocs(orgId);
      assert.strictEqual(
        NodeFS.readFileSync(onDisk("Company", "Go-live plan.md"), "utf8"),
        "# Go live",
      );
    }));
});
