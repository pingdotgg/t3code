// @effect-diagnostics nodeBuiltinImport:off -- the probes look at the real tree Kin writes, in a fresh temp folder.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe } from "@effect/vitest";
import { KIN_CODING_AGENT_UNNAMED } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { ASK_OWNER } from "./KinFiles.ts";
import {
  agent,
  batchOf,
  confirm,
  failure,
  filesTest,
  finance,
  itemOf,
  kai,
  key,
  meera,
  member,
  orgId,
  owner,
  rhea,
  setup,
} from "./files.testkit.ts";
import { MAX_DEPTH } from "./names.ts";

// The re-check's probes, each one a test: invented company, people and files only.
const test = filesTest();

/** A chain of `depth` nested folders under `parentId`, returning the deepest. */
const nested = Effect.fn("fixes2.nested")(function* (
  files: Effect.Success<typeof setup>["files"],
  parentId: string,
  depth: number,
  prefix: string,
) {
  let at = parentId;
  for (let n = 0; n < depth; n += 1)
    at = itemOf(yield* files.makeFolder(orgId, owner, at, `${prefix}${n}`)).id;
  return at;
});

describe("Files, the re-check's fix round", () => {
  test("1. Undo refuses when work was added since, and never takes what the asker can't see to Trash", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload } = yield* setup;
      const company = yield* roleOf("company");
      const made = yield* files.makeFolder(orgId, owner, company, "Q4");
      const later = yield* upload(owner, itemOf(made).id, "Later.txt", "later");
      assert.strictEqual(
        (yield* failure(files.undo(orgId, owner, batchOf(made)))).reason,
        "invalid_state",
      );
      assert.deepStrictEqual((yield* files.chips(orgId, owner, [later.id]))[0]?._tag, "open");
      // Undoing a restore puts it back in Trash the way Trash does: a hidden file stays out.
      const shared = itemOf(yield* files.makeFolder(orgId, member, company, "Shared"));
      const secret = yield* upload(owner, shared.id, "Secret.txt", "s");
      itemOf(yield* files.label(orgId, owner, secret.id, "owners"));
      itemOf(yield* files.trash(orgId, owner, [shared.id]));
      const restored = yield* files.restore(orgId, owner, [shared.id]);
      itemOf(yield* files.undo(orgId, member, batchOf(restored)));
      const kept = yield* files.get(orgId, owner, { id: secret.id });
      assert.deepStrictEqual([kept.item.parentId, kept.item.trashed], [company, undefined]);
    }));

  test("2. a restriction is kept unless widening is authorized, whoever is on the team today", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload, sql } = yield* setup;
      const company = yield* roleOf("company");
      // Nobody below the owner level has Files today: no one would gain, and it is still widening.
      yield* sql`UPDATE kin_people SET sees_docs = 0 WHERE person_id = ${meera}`;
      const q4 = itemOf(yield* files.makeFolder(orgId, owner, company, "Q4"));
      itemOf(yield* files.setAudience(orgId, owner, q4.id, "owners"));
      const pay = yield* upload(owner, q4.id, "Pay.txt", "pay");
      assert.strictEqual(
        (yield* failure(files.move(orgId, agent, [pay.id], company))).message,
        ASK_OWNER,
      );
      assert.strictEqual(
        (yield* failure(files.copy(orgId, agent, [pay.id], company))).message,
        ASK_OWNER,
      );
      // The way back of a narrowing move is a widening too.
      const plan = yield* upload(owner, company, "Plan.txt", "plan");
      const narrowed = batchOf(yield* files.move(orgId, agent, [plan.id], q4.id));
      assert.strictEqual((yield* failure(files.undo(orgId, agent, narrowed))).message, ASK_OWNER);
      // Restore never lands wider than it was when trashed, even in the same, since-opened folder.
      itemOf(yield* files.trash(orgId, owner, [pay.id]));
      itemOf(yield* confirm((named) => files.setAudience(orgId, owner, q4.id, "team", named)));
      const back = itemOf(yield* files.restore(orgId, owner, [pay.id]));
      assert.deepStrictEqual([back.parentId, back.audience], [q4.id, "owners"]);
    }));

  test("3. a mirrored doc is read only at the version Files holds, never while the mirror is behind", () =>
    Effect.gen(function* () {
      const { files, sql } = yield* setup;
      yield* sql`INSERT INTO kin_registers (org_id, register_id, name, key_prefix, created_at)
        VALUES (${orgId}, 'docs', 'Docs', 'D', 1)`;
      yield* sql`INSERT INTO kin_records (org_id, record_id, register_id, key, title, owner_kind,
          owner_id, created_by_kind, origin_key, created_at, updated_at, state, team_shared, fields_json)
        VALUES (${orgId}, 'd1', 'docs', 'D-1', 'Plan', 'person', ${rhea}, 'person', 'seed:d1', 1, 1,
          'open', 1, '{"home":"company"}')`;
      const version = (n: number) =>
        sql`INSERT INTO kin_doc_versions (org_id, record_id, version, body_kind, body, title, kind,
            summary, operations_json, actor_kind, actor_id, via, origin_key, created_at)
          VALUES (${orgId}, 'd1', ${n}, 'markdown', ${`# v${n}`}, 'x', 'created', 'New', '[]', 'person',
            ${rhea}, 'owner', ${`seed:d1:${n}`}, 1)`;
      yield* version(1);
      yield* files.syncDocs(orgId);
      const doc = yield* files.get(orgId, member, { path: "Company/Plan.md" });
      yield* version(2);
      assert.strictEqual(
        (yield* failure(files.get(orgId, member, { id: doc.item.id }))).reason,
        "not_found",
      );
      assert.isUndefined(yield* files.bytesFor(orgId, member, doc.item.id));
      assert.isDefined(yield* files.bytesFor(orgId, owner, doc.item.id));
      yield* files.syncDoc(orgId, "d1");
      assert.strictEqual(
        (yield* files.get(orgId, member, { id: doc.item.id })).item.name,
        "Plan.md",
      );
    }));

  test("4. a Files or Trash base redirected by a link is refused, and nothing is written there", () =>
    Effect.gen(function* () {
      const { files, stateDir } = yield* setup;
      const elsewhere = NodePath.join(stateDir, "elsewhere");
      NodeFS.mkdirSync(elsewhere);
      NodeFS.mkdirSync(NodePath.join(stateDir, "kin"), { recursive: true });
      NodeFS.symlinkSync(elsewhere, NodePath.join(stateDir, "kin", "files"));
      yield* failure(files.list(orgId, owner, {}));
      assert.deepStrictEqual(NodeFS.readdirSync(elsewhere), []);
      // With the tree back, a redirected Trash refuses too.
      NodeFS.unlinkSync(NodePath.join(stateDir, "kin", "files"));
      const company = itemOf(
        yield* files.makeFolder(
          orgId,
          owner,
          (yield* files.list(orgId, owner, {})).folder!.id,
          "Board",
        ),
      );
      const trashDir = NodePath.join(stateDir, "kin", "files-trash");
      NodeFS.rmSync(trashDir, { recursive: true, force: true });
      NodeFS.symlinkSync(elsewhere, trashDir);
      yield* failure(files.trash(orgId, owner, [company.id]));
      assert.deepStrictEqual(NodeFS.readdirSync(elsewhere), []);
      assert.isUndefined((yield* files.get(orgId, owner, { id: company.id })).item.trashed);
    }));

  test("5. a move either fully happens or doesn't: nothing ends deeper than Files can read", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload } = yield* setup;
      const company = yield* roleOf("company");
      const unfiled = yield* roleOf("unfiled");
      const deep = yield* nested(files, company, MAX_DEPTH - 3, "d");
      const top = itemOf(yield* files.makeFolder(orgId, owner, unfiled, "Branch"));
      const leafFolder = yield* nested(files, top.id, 4, "b");
      const leaf = yield* upload(owner, leafFolder, "Leaf.txt", "leaf");
      const moved = yield* files.move(orgId, owner, [top.id], deep).pipe(Effect.exit);
      assert.strictEqual(moved._tag, "Failure");
      assert.strictEqual((yield* files.get(orgId, owner, { id: leaf.id })).item.name, "Leaf.txt");
      const copied = yield* files.copy(orgId, owner, [top.id], deep).pipe(Effect.exit);
      assert.strictEqual(copied._tag, "Failure");
    }));

  test("6. a role folder Kin made again doesn't stop the old one coming back, with its id and files", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload } = yield* setup;
      const unfiled = yield* roleOf("unfiled");
      const note = yield* upload(owner, unfiled, "Note.txt", "n");
      itemOf(yield* files.trash(orgId, owner, [unfiled]));
      const again = yield* files.folderFor(orgId, "unfiled");
      assert.notStrictEqual(again, unfiled);
      const back = itemOf(yield* files.restore(orgId, owner, [unfiled]));
      assert.deepStrictEqual([back.id, back.role], [unfiled, undefined]);
      assert.strictEqual((yield* files.get(orgId, owner, { id: note.id })).item.parentId, unfiled);
      assert.strictEqual(yield* files.folderFor(orgId, "unfiled"), again);
    }));

  test("7. a hidden same-name file changes nothing a teammate sees, and a hidden cursor reads as none", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload } = yield* setup;
      const company = yield* roleOf("company");
      const unfiled = yield* roleOf("unfiled");
      const pay = yield* upload(owner, company, "Pay.txt", "p");
      itemOf(yield* files.label(orgId, owner, pay.id, "owners"));
      const withHidden = itemOf(yield* files.makeFolder(orgId, member, company, "Pay.txt"));
      const without = itemOf(yield* files.makeFolder(orgId, member, unfiled, "Pay.txt"));
      assert.strictEqual(withHidden.name, without.name);
      const renamed = yield* upload(member, company, "Plan.txt", "x");
      assert.strictEqual(
        itemOf(yield* files.rename(orgId, member, renamed.id, "Pay.txt")).name,
        "Pay.txt",
      );
      // A cursor naming a line she can't see reads exactly as one that never was.
      const hidden = batchOf(yield* files.rename(orgId, owner, pay.id, "Pay 2.txt"));
      const bogus = yield* files.activity(orgId, member, { before: "fb-none/rename/F-1" });
      const secret = yield* files.activity(orgId, member, { before: `${hidden}/rename/${pay.id}` });
      assert.deepStrictEqual(secret, bogus);
    }));
});

/** A doc in Docs' own tables, at `version`, written by a person or by an agent's turn. */
const writeDoc = Effect.fn("fixes2.writeDoc")(function* (
  sql: Effect.Success<typeof setup>["sql"],
  version: number,
  by: { readonly kind: "person" | "agent"; readonly id: string; readonly turn: string | null },
) {
  if (version === 1) {
    yield* sql`INSERT INTO kin_registers (org_id, register_id, name, key_prefix, created_at)
      VALUES (${orgId}, 'docs', 'Docs', 'D', 1)`;
    yield* sql`INSERT INTO kin_records (org_id, record_id, register_id, key, title, owner_kind,
        owner_id, created_by_kind, origin_key, created_at, updated_at, state, team_shared, fields_json)
      VALUES (${orgId}, 'd1', 'docs', 'D-1', 'Plan', 'person', ${rhea}, 'person', 'seed:d1', 1, 1,
        'open', 1, '{"home":"company"}')`;
  }
  yield* sql`INSERT INTO kin_doc_versions (org_id, record_id, version, body_kind, body, title, kind,
      summary, operations_json, actor_kind, actor_id, wakeup_id, via, origin_key, created_at)
    VALUES (${orgId}, 'd1', ${version}, 'markdown', ${`# v${version}`}, 'x', 'created', 'New', '[]',
      ${by.kind}, ${by.id}, ${by.turn}, 'owner', ${`seed:d1:${version}`}, 1)`;
});
const readOutside = (sql: Effect.Success<typeof setup>["sql"], turn: string) =>
  sql`INSERT INTO kin_wakeup_outside_reads (org_id, wakeup_id, read_at, source)
    VALUES (${orgId}, ${turn}, 1, 'mail:inbox')`;

// The first adversarial pass's findings, each one a test.
describe("Files, the first adversarial pass", () => {
  test("A1. with Money in Trash, Kin files a new invoice into a live Invoices, never into Trash", () =>
    Effect.gen(function* () {
      const { files, roleOf } = yield* setup;
      itemOf(yield* files.trash(orgId, owner, [yield* roleOf("money")]));
      const month = yield* files.folderFor(orgId, "money.invoices:2026-12");
      assert.isUndefined((yield* files.get(orgId, owner, { id: month })).item.trashed);
      const live = yield* files.list(orgId, owner, { folderId: month }).pipe(Effect.exit);
      assert.strictEqual(live._tag, "Success");
    }));

  test("A2. an Undo that can't finish changes nothing", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload } = yield* setup;
      const company = yield* roleOf("company");
      // A restore kept narrow: its undo is refused at the label, and Pay stays out of Trash.
      const q4 = itemOf(yield* files.makeFolder(orgId, owner, company, "Q4"));
      itemOf(yield* files.setAudience(orgId, owner, q4.id, "owners"));
      const pay = yield* upload(owner, q4.id, "Pay.txt", "pay");
      itemOf(yield* files.trash(orgId, owner, [pay.id]));
      itemOf(yield* confirm((named) => files.setAudience(orgId, owner, q4.id, "team", named)));
      const restored = yield* files.restore(orgId, agent, [pay.id]);
      assert.strictEqual(itemOf(restored).audience, "owners");
      yield* failure(files.undo(orgId, agent, batchOf(restored)));
      assert.isUndefined((yield* files.get(orgId, owner, { id: pay.id })).item.trashed);
      // A move of two whose way back is gone for one moves neither back.
      const from1 = itemOf(yield* files.makeFolder(orgId, owner, company, "From1"));
      const from2 = itemOf(yield* files.makeFolder(orgId, owner, company, "From2"));
      const dest = itemOf(yield* files.makeFolder(orgId, owner, company, "Dest"));
      const a = yield* upload(owner, from1.id, "A.txt", "a");
      const b = yield* upload(owner, from2.id, "B.txt", "b");
      const moved = batchOf(yield* files.move(orgId, agent, [a.id, b.id], dest.id));
      itemOf(yield* files.trash(orgId, owner, [from1.id]));
      yield* failure(files.undo(orgId, owner, moved));
      assert.deepStrictEqual(
        [
          (yield* files.get(orgId, owner, { id: a.id })).item.parentId,
          (yield* files.get(orgId, owner, { id: b.id })).item.parentId,
        ],
        [dest.id, dest.id],
      );
    }));

  test("A2. a failed Undo never leaves a file wider than before", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload } = yield* setup;
      const company = yield* roleOf("company");
      const q4 = itemOf(yield* files.makeFolder(orgId, owner, company, "Q4"));
      itemOf(yield* files.setAudience(orgId, owner, q4.id, "owners"));
      const pay = yield* upload(owner, q4.id, "Pay.txt", "pay");
      const moved = batchOf(yield* files.move(orgId, agent, [pay.id], company, "keepNarrow"));
      itemOf(yield* files.trash(orgId, owner, [q4.id]));
      yield* files.undo(orgId, owner, moved).pipe(Effect.exit);
      assert.strictEqual(
        (yield* files.get(orgId, member, { id: pay.id }).pipe(Effect.exit))._tag,
        "Failure",
      );
    }));

  test("A3. what a folder's Trash moves out is the trasher's change, and its Undo puts it back", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload } = yield* setup;
      const company = yield* roleOf("company");
      const shared = itemOf(yield* files.makeFolder(orgId, member, company, "Shared"));
      const secret = yield* upload(owner, shared.id, "Secret.txt", "s");
      itemOf(yield* files.label(orgId, owner, secret.id, "owners"));
      const trashed = batchOf(yield* files.trash(orgId, member, [shared.id]));
      const moves = (yield* files.activity(orgId, owner, {})).changes.filter(
        (line) => line.item.id === secret.id && line.op === "move",
      );
      assert.deepStrictEqual(
        moves.map((line) => [line.by, line.batchId]),
        [[{ _tag: "person", personId: meera }, trashed]],
      );
      itemOf(yield* files.undo(orgId, member, trashed));
      assert.isUndefined((yield* files.get(orgId, owner, { id: shared.id })).item.trashed);
      assert.strictEqual(
        (yield* files.get(orgId, owner, { id: secret.id })).item.parentId,
        shared.id,
      );
    }));

  test("A4. the Docs mirror files and updates a doc an agent wrote after reading outside text", () =>
    Effect.gen(function* () {
      const { files, sql } = yield* setup;
      yield* readOutside(sql, "turn-9");
      yield* writeDoc(sql, 1, { kind: "agent", id: "finance", turn: "turn-9" });
      yield* files.syncDocs(orgId);
      const filed = yield* files.get(orgId, owner, { path: "Company/Plan.md" });
      assert.isTrue(filed.item.untrusted);
      assert.deepStrictEqual(filed.item.changedBy, { _tag: "agent", agentId: finance });
      // Docs' own restriction stands: shared there, so the member reads it here at the same version.
      assert.strictEqual(
        (yield* files.get(orgId, member, { id: filed.item.id })).item.name,
        "Plan.md",
      );
      yield* writeDoc(sql, 2, { kind: "agent", id: "finance", turn: "turn-9" });
      yield* files.syncDocs(orgId);
      assert.strictEqual((yield* files.get(orgId, member, { id: filed.item.id })).item.bytes, 4);
      yield* sql`UPDATE kin_records SET sensitive = 1 WHERE record_id = 'd1'`;
      assert.strictEqual(
        (yield* failure(files.get(orgId, member, { id: filed.item.id }))).reason,
        "not_found",
      );
    }));

  test("A5. a file that went to Trash owners-only stays hidden in Trash after its folder is opened", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload } = yield* setup;
      const company = yield* roleOf("company");
      const q4 = itemOf(yield* files.makeFolder(orgId, owner, company, "Q4"));
      itemOf(yield* files.setAudience(orgId, owner, q4.id, "owners"));
      const pay = yield* upload(owner, q4.id, "Termination - Ravi.txt", "pay");
      itemOf(yield* files.trash(orgId, owner, [pay.id]));
      itemOf(yield* confirm((named) => files.setAudience(orgId, owner, q4.id, "team", named)));
      const shown = (yield* files.list(orgId, member, { view: "trash" })).items.map(
        (item) => item.name,
      );
      assert.notInclude(shown, "Termination - Ravi.txt");
      assert.deepStrictEqual(yield* files.chips(orgId, member, [pay.id]), [
        { _tag: "locked", id: pay.id },
      ]);
    }));

  test("A6. a move of several items fully happens or not at all, when the disk refuses one", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload, onDisk } = yield* setup;
      const company = yield* roleOf("company");
      const unfiled = yield* roleOf("unfiled");
      const dest = itemOf(yield* files.makeFolder(orgId, owner, company, "Dest"));
      const a = yield* upload(owner, unfiled, "A.txt", "a");
      const b = yield* upload(owner, unfiled, "B.txt", "b");
      NodeFS.writeFileSync(onDisk("Company", "Dest", "B.txt"), "stray");
      yield* failure(files.move(orgId, owner, [a.id, b.id], dest.id));
      assert.deepStrictEqual(
        [
          (yield* files.get(orgId, owner, { id: a.id })).item.parentId,
          (yield* files.get(orgId, owner, { id: b.id })).item.parentId,
        ],
        [unfiled, unfiled],
      );
      assert.isTrue(NodeFS.existsSync(onDisk("Unfiled", "A.txt")));
      assert.strictEqual(NodeFS.readFileSync(onDisk("Company", "Dest", "B.txt"), "utf8"), "stray");
    }));

  test("A7. a teammate's Undo answers the same whether or not someone added what she can't see", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload } = yield* setup;
      const company = yield* roleOf("company");
      const plain = yield* files.makeFolder(orgId, member, company, "Plain");
      const drafts = yield* files.makeFolder(orgId, member, company, "Drafts");
      const secret = yield* upload(owner, itemOf(drafts).id, "Secret.txt", "s");
      itemOf(yield* files.label(orgId, owner, secret.id, "owners"));
      const answers = [
        (yield* files.undo(orgId, member, batchOf(plain)).pipe(Effect.exit))._tag,
        (yield* files.undo(orgId, member, batchOf(drafts)).pipe(Effect.exit))._tag,
      ];
      assert.deepStrictEqual(answers, ["Success", "Success"]);
      // What she couldn't see is kept, out of Trash, never sent there by her Undo.
      assert.isUndefined((yield* files.get(orgId, owner, { id: secret.id })).item.trashed);
    }));
});

type Sql = Effect.Success<typeof setup>["sql"];
const clientRecord = (sql: Sql, id: string, title: string, sensitive: number) =>
  Effect.gen(function* () {
    yield* sql`INSERT INTO kin_registers (org_id, register_id, name, key_prefix, created_at)
      VALUES (${orgId}, 'clients', 'Clients', 'C', 1) ON CONFLICT DO NOTHING`;
    yield* sql`INSERT INTO kin_records (org_id, record_id, register_id, key, title, owner_kind,
        owner_id, created_by_kind, origin_key, created_at, updated_at, sensitive)
      VALUES (${orgId}, ${id}, 'clients', ${`C-${id}`}, ${title}, 'person', ${rhea}, 'person',
        ${`seed:${id}`}, 1, 1, ${sensitive})`;
  });
const docFor = (sql: Sql, id: string, title: string, partyId: string | null) =>
  Effect.gen(function* () {
    yield* sql`INSERT INTO kin_registers (org_id, register_id, name, key_prefix, created_at)
      VALUES (${orgId}, 'docs', 'Docs', 'D', 1) ON CONFLICT DO NOTHING`;
    yield* sql`INSERT INTO kin_records (org_id, record_id, register_id, key, title, owner_kind,
        owner_id, created_by_kind, origin_key, created_at, updated_at, state, team_shared,
        party_id, fields_json)
      VALUES (${orgId}, ${id}, 'docs', ${`D-${id}`}, ${title}, 'person', ${rhea}, 'person',
        ${`seed:${id}`}, 1, 1, 'open', 1, ${partyId}, '{"home":"company"}')`;
    yield* sql`INSERT INTO kin_doc_versions (org_id, record_id, version, body_kind, body, title,
        kind, summary, operations_json, actor_kind, actor_id, via, origin_key, created_at)
      VALUES (${orgId}, ${id}, 1, 'markdown', '# Body', 'x', 'created', 'New', '[]', 'person',
        ${rhea}, 'owner', ${`seed:${id}:1`}, 1)`;
  });

// The second adversarial pass's findings, each one a test.
describe("Files, the second adversarial pass", () => {
  test("B1. Kin making a client's folder again keeps the old one's gate, in Trash and back from it", () =>
    Effect.gen(function* () {
      const { files, sql, roleOf, upload } = yield* setup;
      yield* clientRecord(sql, "c1", "Harbourline", 1);
      const harbourline = yield* files.folderFor(orgId, "client:c1");
      const brief = yield* upload(owner, harbourline, "Brief.txt", "brief");
      assert.strictEqual(
        (yield* failure(files.get(orgId, member, { id: brief.id }))).reason,
        "not_found",
      );
      const clients = yield* roleOf("clients");
      itemOf(yield* files.trash(orgId, owner, [clients]));
      const again = yield* files.folderFor(orgId, "client:c1");
      assert.notStrictEqual(again, harbourline);
      const inTrash = yield* files.get(orgId, member, { id: brief.id }).pipe(Effect.exit);
      itemOf(yield* files.restore(orgId, member, [clients]));
      const afterRestore = yield* files.get(orgId, member, { id: brief.id }).pipe(Effect.exit);
      assert.deepStrictEqual([inTrash._tag, afterRestore._tag], ["Failure", "Failure"]);
      // Back from Trash, the old folder files nothing: Harbourline's new work goes to the new one.
      assert.strictEqual(yield* files.folderFor(orgId, "client:c1"), again);
    }));

  test("B2. an agent's Undo of its own Trash of a client folder puts back the doc it moved out", () =>
    Effect.gen(function* () {
      const { files, sql } = yield* setup;
      yield* clientRecord(sql, "c2", "Pierline", 0);
      yield* docFor(sql, "d2", "Pierline brief", "c2");
      yield* files.syncDocs(orgId);
      const pierline = yield* files.folderFor(orgId, "client:c2");
      const filed = yield* files.get(orgId, owner, { path: "Clients/Pierline/Pierline brief.md" });
      const trashed = batchOf(yield* files.trash(orgId, agent, [pierline]));
      assert.strictEqual(
        (yield* files.get(orgId, owner, { id: filed.item.id })).item.audience,
        "owners",
      );
      itemOf(yield* files.undo(orgId, agent, trashed));
      const back = yield* files.get(orgId, owner, { id: filed.item.id });
      assert.deepStrictEqual(
        [back.item.parentId, back.item.audience],
        [pierline, filed.item.audience],
      );
      // An agent still can't open a narrowing a person made: only its own Trash's comes back.
      const narrowed = batchOf(yield* files.label(orgId, owner, filed.item.id, "owners"));
      assert.strictEqual((yield* failure(files.undo(orgId, agent, narrowed))).message, ASK_OWNER);
    }));

  test("B3. a doc's text is never staged through a link that leaves Kin's state folder", () =>
    Effect.gen(function* () {
      const { files, sql, stateDir } = yield* setup;
      yield* files.list(orgId, owner, {});
      const outside = NodePath.join(
        NodePath.dirname(stateDir),
        `${NodePath.basename(stateDir)}-out`,
      );
      NodeFS.mkdirSync(outside);
      NodeFS.symlinkSync(outside, NodePath.join(stateDir, "kin", "files-staging"));
      NodeFS.utimesSync(outside, 0, 0);
      yield* docFor(sql, "d3", "Board notes", null);
      assert.strictEqual(yield* files.syncDocs(orgId), 1);
      assert.strictEqual(NodeFS.statSync(outside).mtimeMs, 0);
    }));

  test("B4. a coding-agent key's change is recorded as the key's, never as the person's own hand", () =>
    Effect.gen(function* () {
      const { files, roleOf } = yield* setup;
      const company = yield* roleOf("company");
      const made = itemOf(yield* files.makeFolder(orgId, key, company, "From the key"));
      const lines = (who: "people" | "agents") =>
        files
          .activity(orgId, owner, { who })
          .pipe(Effect.map(({ changes }) => changes.filter((line) => line.item.id === made.id)));
      assert.deepStrictEqual(yield* lines("people"), []);
      const byKey = {
        _tag: "person" as const,
        personId: rhea,
        codingAgent: KIN_CODING_AGENT_UNNAMED,
      };
      assert.deepStrictEqual(
        (yield* lines("agents")).map((line) => line.by),
        [byKey],
      );
      assert.deepStrictEqual(made.changedBy, byKey);
    }));

  test("B5. a file over 100 MB, which keeps no restore copy, is opened from the tree", () =>
    Effect.gen(function* () {
      const { files, roleOf, stateDir } = yield* setup;
      const company = yield* roleOf("company");
      const id = "pending-00000000-0000-4000-8000-999999999999";
      const path = NodePath.join(stateDir, "pending", id);
      NodeFS.writeFileSync(path, "");
      NodeFS.truncateSync(path, 100 * 1024 * 1024 + 1);
      const result = yield* files.upload(
        orgId,
        owner,
        company,
        [
          {
            type: "file",
            id,
            name: "Survey.bin",
            mimeType: "application/octet-stream",
            sizeBytes: 100 * 1024 * 1024 + 1,
          },
        ],
        "session:test",
      );
      const got = yield* files.get(orgId, owner, { id: itemOf(result).id });
      assert.strictEqual(got.open?.bytes, 100 * 1024 * 1024 + 1);
      const served = yield* files.bytesFor(orgId, owner, itemOf(result).id);
      assert.strictEqual(
        served?.path,
        NodePath.join(files.rootDir(orgId), "Company", "Survey.bin"),
      );
      // A teammate who can't see it gets nothing, the same as no file.
      itemOf(yield* files.label(orgId, owner, itemOf(result).id, "owners"));
      assert.isUndefined(yield* files.bytesFor(orgId, member, itemOf(result).id));
    }));

  test("B6. a widening tap acts only for the people its confirm named", () =>
    Effect.gen(function* () {
      const { files, sql, roleOf, upload } = yield* setup;
      const company = yield* roleOf("company");
      const q4 = itemOf(yield* files.makeFolder(orgId, owner, company, "Q4"));
      itemOf(yield* files.setAudience(orgId, owner, q4.id, "owners"));
      const pay = yield* upload(owner, q4.id, "Pay.txt", "pay");
      const asked = yield* files.move(orgId, owner, [pay.id], company);
      assert.deepStrictEqual(asked, { _tag: "wider", gains: [{ personId: meera, name: "Meera" }] });
      yield* sql`UPDATE kin_people SET sees_docs = 1 WHERE person_id = ${kai}`;
      // The tap names Meera only; Kai would gain too, so nothing moves and the sheet comes back.
      const tapped = yield* files.move(orgId, owner, [pay.id], company, "widen", [meera]);
      assert.deepStrictEqual(tapped, {
        _tag: "wider",
        gains: [
          { personId: kai, name: "Kai" },
          { personId: meera, name: "Meera" },
        ],
      });
      assert.strictEqual((yield* files.get(orgId, owner, { id: pay.id })).item.parentId, q4.id);
      // A widening tap that names no one is the same: it asks.
      assert.strictEqual(
        (yield* files.move(orgId, owner, [pay.id], company, "widen"))._tag,
        "wider",
      );
      itemOf(yield* files.move(orgId, owner, [pay.id], company, "widen", [meera, kai]));
    }));
});

// The third adversarial pass's finding, as a test.
describe("Files, the third adversarial pass", () => {
  test("C1. Who can see widens only for the people its confirm named", () =>
    Effect.gen(function* () {
      const { files, sql, roleOf, upload } = yield* setup;
      const company = yield* roleOf("company");
      const q4 = itemOf(yield* files.makeFolder(orgId, owner, company, "Q4"));
      itemOf(yield* files.setAudience(orgId, owner, q4.id, "owners"));
      const pay = yield* upload(owner, q4.id, "Pay.txt", "pay");
      yield* sql`UPDATE kin_people SET sees_docs = 1 WHERE person_id = ${kai}`;
      const both = {
        _tag: "wider" as const,
        gains: [
          { personId: kai, name: "Kai" },
          { personId: meera, name: "Meera" },
        ],
      };
      // No confirm, or one naming only Meera: nothing changes and the sheet comes back.
      assert.deepStrictEqual(yield* files.setAudience(orgId, owner, q4.id, "team"), both);
      assert.deepStrictEqual(yield* files.setAudience(orgId, owner, q4.id, "team", [meera]), both);
      assert.strictEqual(
        (yield* failure(files.get(orgId, member, { id: pay.id }))).reason,
        "not_found",
      );
      itemOf(yield* files.setAudience(orgId, owner, q4.id, "team", [kai, meera]));
      assert.strictEqual((yield* files.get(orgId, member, { id: pay.id })).item.name, "Pay.txt");
      // A file's own label is the same route.
      itemOf(yield* files.label(orgId, owner, pay.id, "owners"));
      assert.deepStrictEqual(yield* files.label(orgId, owner, pay.id, null), both);
      itemOf(yield* files.label(orgId, owner, pay.id, null, [meera, kai]));
    }));

  test("C2. Undo of a narrowing widens only for the people its confirm named", () =>
    Effect.gen(function* () {
      const { files, sql, roleOf, upload } = yield* setup;
      const company = yield* roleOf("company");
      const q4 = itemOf(yield* files.makeFolder(orgId, owner, company, "Q4"));
      itemOf(yield* files.setAudience(orgId, owner, q4.id, "owners"));
      const pay = yield* upload(owner, company, "Pay.txt", "pay");
      const narrowed = batchOf(yield* files.move(orgId, owner, [pay.id], q4.id));
      yield* sql`UPDATE kin_people SET sees_docs = 1 WHERE person_id = ${kai}`;
      const asked = yield* files.undo(orgId, owner, narrowed);
      assert.deepStrictEqual(asked, {
        _tag: "wider",
        gains: [
          { personId: kai, name: "Kai" },
          { personId: meera, name: "Meera" },
        ],
      });
      assert.strictEqual((yield* files.get(orgId, owner, { id: pay.id })).item.parentId, q4.id);
      assert.strictEqual((yield* files.undo(orgId, owner, narrowed, [meera]))._tag, "wider");
      itemOf(yield* files.undo(orgId, owner, narrowed, [kai, meera]));
      assert.strictEqual((yield* files.get(orgId, owner, { id: pay.id })).item.parentId, company);
    }));
});
