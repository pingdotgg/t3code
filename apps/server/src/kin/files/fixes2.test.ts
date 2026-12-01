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
