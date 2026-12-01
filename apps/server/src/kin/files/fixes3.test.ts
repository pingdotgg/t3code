// @effect-diagnostics nodeBuiltinImport:off -- the tests look at the real tree Kin writes, in a fresh temp folder.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { diskSettled } from "./core.ts";

import {
  agent,
  batchOf,
  coOwner,
  DAY,
  failure,
  filesTest,
  finance,
  itemOf,
  kai,
  meera,
  member,
  noPlace,
  orgId,
  owner,
  planOf,
  rhea,
  setup,
  shown,
} from "./files.testkit.ts";

// The first machine's final check and its rulings (FILES-FIX-3), each one a test.
const test = filesTest();
type Sql = Effect.Success<typeof setup>["sql"];

const docWith = Effect.fn("fixes3.docWith")(function* (
  sql: Sql,
  version: number,
  body: string,
  by: { readonly kind: "person" | "agent"; readonly id: string; readonly turn: string | null },
) {
  if (version === 1) {
    yield* sql`INSERT INTO kin_registers (org_id, register_id, name, key_prefix, created_at)
      VALUES (${orgId}, 'docs', 'Docs', 'D', 1)`;
    yield* sql`INSERT INTO kin_records (org_id, record_id, register_id, key, title, owner_kind,
        owner_id, created_by_kind, origin_key, created_at, updated_at, state, team_shared, fields_json)
      VALUES (${orgId}, 'doc', 'docs', 'D-1', 'Brief', 'person', ${rhea}, 'person', 'seed:doc', 1, 1,
        'open', 1, '{"home":"company"}')`;
  }
  yield* sql`INSERT INTO kin_doc_versions (org_id, record_id, version, body_kind, body, title, kind,
      summary, operations_json, actor_kind, actor_id, wakeup_id, via, origin_key, created_at)
    VALUES (${orgId}, 'doc', ${version}, 'markdown', ${body}, 'Brief', 'created', 'New', '[]',
      ${by.kind}, ${by.id}, ${by.turn}, 'owner', ${`seed:doc:${version}`}, ${version})`;
});
const large = 100 * 1024 * 1024 + 1;

describe("Files, fix 3", () => {
  test("R2. the Docs mirror mirrors what Docs took from an outside-read turn, marked untrusted", () =>
    Effect.gen(function* () {
      const { files, sql, onDisk } = yield* setup;
      yield* docWith(sql, 1, "# Original", { kind: "person", id: rhea, turn: null });
      yield* files.syncDocs(orgId);
      yield* sql`INSERT INTO kin_wakeup_outside_reads (org_id, wakeup_id, read_at, source)
        VALUES (${orgId}, 'turn-1', 1, 'mail:inbox')`;
      yield* docWith(sql, 2, "# Replacement", { kind: "agent", id: finance, turn: "turn-1" });
      yield* files.syncDocs(orgId);
      // Read-only after outside text is Files' rule for its own changes; Docs' policy governs Docs.
      assert.strictEqual(
        NodeFS.readFileSync(onDisk("Company", "Brief.md"), "utf8"),
        "# Replacement",
      );
      const filed = yield* files.get(orgId, owner, { path: "Company/Brief.md" });
      assert.deepStrictEqual(
        [filed.item.untrusted, filed.item.changedBy],
        [true, { _tag: "agent", agentId: finance }],
      );
    }));

  test("R3. Restore keeps the gate it had in Trash, not the list of who was in it then", () =>
    Effect.gen(function* () {
      const { files, sql, roleOf, upload } = yield* setup;
      const company = yield* roleOf("company");
      const record = yield* upload(owner, company, "Record.txt", "before");
      assert.isUndefined(yield* files.bytesFor(orgId, noPlace, record.id));
      itemOf(yield* files.trash(orgId, owner, [record.id]));
      // Kai gets Files while it is in Trash; back in its same-gate folder, he reads it as the team does.
      yield* sql`UPDATE kin_people SET sees_docs = 1 WHERE person_id = ${kai}`;
      itemOf(yield* files.restore(orgId, agent, [record.id]));
      assert.isDefined(yield* files.bytesFor(orgId, noPlace, record.id));
      // Back under a wider gate than it had, it is judged wider and kept to the owners.
      const q4 = itemOf(yield* files.makeFolder(orgId, owner, company, "Q4"));
      itemOf(yield* files.setAudience(orgId, owner, q4.id, "owners"));
      const pay = yield* upload(owner, q4.id, "Pay.txt", "pay");
      itemOf(yield* files.trash(orgId, owner, [pay.id]));
      const opened = yield* files.setAudience(orgId, owner, q4.id, "team");
      itemOf(yield* files.setAudience(orgId, owner, q4.id, "team", planOf(opened)));
      assert.strictEqual(itemOf(yield* files.restore(orgId, agent, [pay.id])).audience, "owners");
      for (const reader of [member, noPlace])
        assert.isUndefined(yield* files.bytesFor(orgId, reader, pay.id));
    }));

  test("R4. a file over 100 MB isn't served yet: its reader is told so, anyone else not found", () =>
    Effect.gen(function* () {
      const { files, roleOf, stateDir } = yield* setup;
      const company = yield* roleOf("company");
      const id = "pending-00000000-0000-4000-8000-999999999999";
      const path = NodePath.join(stateDir, "pending", id);
      NodeFS.writeFileSync(path, "a");
      NodeFS.truncateSync(path, large);
      const survey = itemOf(
        yield* files.upload(
          orgId,
          owner,
          company,
          [
            {
              type: "file",
              id,
              name: "Survey.bin",
              mimeType: "application/octet-stream",
              sizeBytes: large,
            },
          ],
          "session:test",
        ),
      );
      assert.deepStrictEqual(yield* files.bytesFor(orgId, member, survey.id), { _tag: "tooLarge" });
      assert.isUndefined((yield* files.get(orgId, owner, { id: survey.id })).open);
      itemOf(yield* files.label(orgId, owner, survey.id, "owners"));
      assert.deepStrictEqual(yield* files.bytesFor(orgId, owner, survey.id), { _tag: "tooLarge" });
      assert.isUndefined(yield* files.bytesFor(orgId, member, survey.id));
    }));

  test("R5. hidden same-name siblings never make a visible change fail, however many there are", () =>
    Effect.gen(function* () {
      const { files, sql, roleOf } = yield* setup;
      const company = yield* roleOf("company");
      yield* sql`WITH RECURSIVE slots(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM slots WHERE n < 999)
        INSERT INTO kin_files (org_id, file_id, serial, kind, parent_id, name, name_key, disk_name,
          disk_key, audience, created_at, changed_at, changed_by_kind)
        SELECT ${orgId}, 'F-' || (100000 + n), 100000 + n, 'folder', ${company}, 'Duplicate',
          'duplicate', CASE WHEN n = 1 THEN 'Duplicate' ELSE 'Duplicate (' || n || ')' END,
          CASE WHEN n = 1 THEN 'duplicate' ELSE 'duplicate (' || n || ')' END, 'owners', 1, 1, 'system'
        FROM slots`;
      const made = itemOf(yield* files.makeFolder(orgId, member, company, "Duplicate"));
      assert.strictEqual(made.name, "Duplicate");
      // Moved in beside them too: one step, and only the disk name carries the item's own id.
      const loose = itemOf(
        yield* files.makeFolder(orgId, member, yield* roleOf("unfiled"), "Duplicate"),
      );
      itemOf(yield* files.move(orgId, member, [loose.id], company));
      const [row] = yield* sql<{ diskName: string }>`SELECT disk_name AS "diskName" FROM kin_files
        WHERE file_id = ${loose.id}`;
      assert.strictEqual(row?.diskName, `Duplicate (${loose.id})`);
    }));

  test("F1. Empty Trash and expiry are all or none: a failed history write keeps every row and file", () =>
    Effect.gen(function* () {
      const { files, sql, roleOf, stateDir, upload } = yield* setup;
      const company = yield* roleOf("company");
      const a = yield* upload(owner, company, "A.txt", "a");
      const b = yield* upload(owner, company, "B.txt", "b");
      itemOf(yield* files.trash(orgId, owner, [a.id, b.id]));
      const originals = () =>
        NodeFS.readdirSync(NodePath.join(stateDir, "kin", "files-trash"), { recursive: true })
          .map(String)
          .filter((name) => name.endsWith(".txt") && !name.includes(".kin-")).length;
      const held = files
        .list(orgId, owner, { view: "trash" })
        .pipe(Effect.map((listed) => listed.items.length));
      yield* sql`CREATE TRIGGER fail_second_purge BEFORE INSERT ON kin_file_changes
        WHEN NEW.op = 'purge' AND EXISTS (SELECT 1 FROM kin_file_changes WHERE op = 'purge')
        BEGIN SELECT RAISE(ABORT, 'invented history failure'); END`;
      yield* failure(files.emptyTrash(orgId, owner, 2));
      assert.deepStrictEqual([yield* held, originals()], [2, 2]);
      yield* TestClock.adjust(30 * DAY);
      yield* files.purgeExpired(orgId).pipe(Effect.exit);
      assert.deepStrictEqual([yield* held, originals()], [2, 2]);
      // With the fault gone it empties whole, and leaves nothing set aside.
      yield* sql`DROP TRIGGER fail_second_purge`;
      assert.deepStrictEqual(yield* files.emptyTrash(orgId, owner, 2), { removed: 2 });
      assert.deepStrictEqual(
        NodeFS.readdirSync(NodePath.join(stateDir, "kin", "files-trash"), {
          recursive: true,
        }).filter((name) => String(name).includes(".kin-")),
        [],
      );
      assert.strictEqual(yield* held, 0);
    }));

  test("F2a. a widening runs only from the plan this host made for this ask, this person, once", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload } = yield* setup;
      const company = yield* roleOf("company");
      const draft = yield* upload(owner, company, "Draft.txt", "draft");
      const payroll = yield* upload(owner, company, "Payroll.txt", "payroll");
      for (const file of [draft, payroll])
        itemOf(yield* files.label(orgId, owner, file.id, "owners"));
      // No preview: a plan id the host never made asks.
      const made = `fp-${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}`;
      assert.strictEqual((yield* files.label(orgId, owner, draft.id, null, made))._tag, "wider");
      // Another item's plan, or another owner's tap, asks again.
      const preview = yield* files.label(orgId, owner, draft.id, null);
      assert.strictEqual(
        (yield* files.label(orgId, owner, payroll.id, null, planOf(preview)))._tag,
        "wider",
      );
      assert.strictEqual(
        (yield* files.label(orgId, coOwner, draft.id, null, planOf(preview)))._tag,
        "wider",
      );
      assert.strictEqual(
        (yield* failure(files.get(orgId, member, { id: draft.id }))).reason,
        "not_found",
      );
      // The person's own tap on their own plan runs it, once.
      const fresh = yield* files.label(orgId, owner, draft.id, null);
      itemOf(yield* files.label(orgId, owner, draft.id, null, planOf(fresh)));
      assert.strictEqual(
        (yield* files.get(orgId, member, { id: draft.id })).item.name,
        "Draft.txt",
      );
      itemOf(yield* files.label(orgId, owner, draft.id, "owners"));
      assert.strictEqual(
        (yield* files.label(orgId, owner, draft.id, null, planOf(fresh)))._tag,
        "wider",
      );
    }));

  test("F2b. a plan is void once anything in it changes: a file added, a reader, or time", () =>
    Effect.gen(function* () {
      const { files, sql, roleOf, upload } = yield* setup;
      const company = yield* roleOf("company");
      const release = itemOf(yield* files.makeFolder(orgId, owner, company, "Release notes"));
      itemOf(yield* files.setAudience(orgId, owner, release.id, "owners"));
      yield* upload(owner, release.id, "Draft.txt", "draft");
      const first = yield* files.setAudience(orgId, owner, release.id, "team");
      // Another owner files payroll there: the plan shown never included it.
      const payroll = yield* upload(coOwner, release.id, "Payroll.txt", "payroll");
      const second = yield* files.setAudience(orgId, owner, release.id, "team", planOf(first));
      assert.strictEqual(second._tag, "wider");
      // A reader gains Files: void again.
      yield* sql`UPDATE kin_people SET sees_docs = 1 WHERE person_id = ${kai}`;
      const third = yield* files.setAudience(orgId, owner, release.id, "team", planOf(second));
      assert.deepStrictEqual(shown(third), {
        _tag: "wider",
        gains: [
          { personId: kai, name: "Kai" },
          { personId: meera, name: "Meera" },
        ],
      });
      // Past its time: void too.
      yield* TestClock.adjust(11 * 60 * 1000);
      const fourth = yield* files.setAudience(orgId, owner, release.id, "team", planOf(third));
      assert.strictEqual(fourth._tag, "wider");
      assert.strictEqual(
        (yield* failure(files.get(orgId, member, { id: payroll.id }))).reason,
        "not_found",
      );
      itemOf(yield* files.setAudience(orgId, owner, release.id, "team", planOf(fourth)));
      assert.strictEqual(
        (yield* files.get(orgId, member, { id: payroll.id })).item.name,
        "Payroll.txt",
      );
    }));

  test("F2c. a move, a copy and an Undo widen only through their own plan", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload } = yield* setup;
      const company = yield* roleOf("company");
      const q4 = itemOf(yield* files.makeFolder(orgId, owner, company, "Q4"));
      itemOf(yield* files.setAudience(orgId, owner, q4.id, "owners"));
      const pay = yield* upload(owner, q4.id, "Pay.txt", "pay");
      const copied = yield* files.copy(orgId, owner, [pay.id], company);
      // A copy's plan is not a move's.
      assert.strictEqual(
        (yield* files.move(orgId, owner, [pay.id], company, "widen", planOf(copied)))._tag,
        "wider",
      );
      itemOf(yield* files.copy(orgId, owner, [pay.id], company, "widen", planOf(copied)));
      const moved = yield* files.move(orgId, owner, [pay.id], company);
      const batch = batchOf(
        yield* files.move(orgId, owner, [pay.id], company, "widen", planOf(moved)),
      );
      // Undo of the move narrows: no plan needed. Its Undo (back to the team) needs its own.
      const back = batchOf(yield* files.undo(orgId, owner, batch));
      const again = yield* files.undo(orgId, owner, back);
      assert.strictEqual(again._tag, "wider");
      itemOf(yield* files.undo(orgId, owner, back, planOf(again)));
      assert.strictEqual((yield* files.get(orgId, member, { id: pay.id })).item.parentId, company);
    }));
});

// The one review pass on fix 3 (pass 4), each finding a test.
/** Holds the staging of the second Trash slot an Empty Trash touches until it is released. */
const holdSecondSlot = (trashBase: string) => {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const lstat = NodeFS.promises.lstat.bind(NodeFS.promises);
  let first: string | undefined;
  let held = false;
  const spy = vi
    .spyOn(NodeFS.promises, "lstat")
    .mockImplementation(async (...args: Parameters<typeof lstat>) => {
      const path = String(args[0]);
      if (NodePath.dirname(path) === trashBase && !NodePath.basename(path).startsWith(".kin-")) {
        first ??= path;
        if (path !== first && !held) {
          held = true;
          reached.resolve();
          await release.promise;
        }
      }
      return lstat(...args);
    });
  return { reached, release, spy };
};
const trashedTwo = Effect.gen(function* () {
  const { files, roleOf, upload, onDisk } = yield* setup;
  const company = yield* roleOf("company");
  const a = yield* upload(owner, company, "A.txt", "alpha");
  const b = yield* upload(owner, company, "B.txt", "bravo");
  itemOf(yield* files.trash(orgId, owner, [a.id, b.id]));
  const base = NodeFS.realpathSync(files.trashDir(orgId));
  return { files, a, b, base, onDisk };
});
/** After a failed Empty Trash: nothing set aside (P4-F1c), both in Trash, both come back whole. */
const bothComeBack = Effect.fn("fixes3.bothComeBack")(function* (
  t: Effect.Success<typeof trashedTwo>,
) {
  const { files, a, b, base, onDisk } = t;
  assert.deepStrictEqual(
    NodeFS.readdirSync(base).filter((name) => name.startsWith(".kin-")),
    [],
  );
  assert.strictEqual((yield* files.list(orgId, owner, { view: "trash" })).items.length, 2);
  itemOf(yield* files.restore(orgId, owner, [a.id, b.id]));
  assert.deepStrictEqual(
    ["A.txt", "B.txt"].map((name) => NodeFS.readFileSync(onDisk("Company", name), "utf8")),
    ["alpha", "bravo"],
  );
});

describe("Files, fix 3's review pass", () => {
  test("P4-F1a. an Empty Trash whose staging times out leaves every item whole and restorable", () =>
    Effect.gen(function* () {
      const t = yield* trashedTwo;
      const hold = holdSecondSlot(t.base);
      try {
        const run = yield* t.files.emptyTrash(orgId, owner, 2).pipe(Effect.exit, Effect.forkChild);
        yield* Effect.promise(() => hold.reached.promise);
        yield* TestClock.adjust("31 seconds");
        assert.strictEqual((yield* Fiber.join(run))._tag, "Failure");
      } finally {
        hold.release.resolve();
      }
      yield* diskSettled;
      hold.spy.mockRestore();
      yield* bothComeBack(t);
    }));

  test("P4-F1b. an Empty Trash interrupted while staging (the tap's socket drops) leaves every item whole", () =>
    Effect.gen(function* () {
      const t = yield* trashedTwo;
      const hold = holdSecondSlot(t.base);
      try {
        const run = yield* t.files.emptyTrash(orgId, owner, 2).pipe(Effect.forkChild);
        yield* Effect.promise(() => hold.reached.promise);
        yield* Fiber.interrupt(run);
      } finally {
        hold.release.resolve();
      }
      yield* diskSettled;
      hold.spy.mockRestore();
      yield* bothComeBack(t);
    }));

  test("P4-F1d. bytes an Empty Trash failed to reclaim are reclaimed by the next purge or sweep", () =>
    Effect.gen(function* () {
      const t = yield* trashedTwo;
      const rm = NodeFS.promises.rm.bind(NodeFS.promises);
      let failed = false;
      const spy = vi
        .spyOn(NodeFS.promises, "rm")
        .mockImplementation(async (...args: Parameters<typeof rm>) => {
          if (!failed && NodePath.basename(String(args[0])).startsWith(".kin-purge-")) {
            failed = true;
            throw Object.assign(new Error("invented busy disk"), { code: "EBUSY" });
          }
          return rm(...args);
        });
      assert.deepStrictEqual(yield* t.files.emptyTrash(orgId, owner, 2), { removed: 2 });
      spy.mockRestore();
      assert.notDeepEqual(NodeFS.readdirSync(t.base), []);
      // The sweep's expiry pass reclaims it; so would the next Empty Trash.
      yield* t.files.purgeExpired(orgId);
      assert.deepStrictEqual(NodeFS.readdirSync(t.base, { recursive: true }).map(String), []);
    }));
});
