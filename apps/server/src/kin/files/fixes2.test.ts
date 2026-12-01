// @effect-diagnostics nodeBuiltinImport:off -- the probes look at the real tree Kin writes, in a fresh temp folder.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { ASK_OWNER } from "./KinFiles.ts";
import {
  agent,
  batchOf,
  failure,
  filesTest,
  finance,
  itemOf,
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
      itemOf(yield* files.setAudience(orgId, owner, q4.id, "team"));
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
      itemOf(yield* files.setAudience(orgId, owner, q4.id, "team"));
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
      itemOf(yield* files.setAudience(orgId, owner, q4.id, "team"));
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
