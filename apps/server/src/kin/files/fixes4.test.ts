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
  coOwner,
  DAY,
  filesTest,
  itemOf,
  kai,
  meera,
  orgId,
  owner,
  planOf,
  setup,
  shown,
} from "./files.testkit.ts";

// The first machine's narrow check, part B (FILES-FIX-4, 4b), each one a test.
const test = filesTest();

const sample = Effect.gen(function* () {
  const t = yield* setup;
  const folder = yield* t.roleOf("company");
  const a = yield* t.upload(owner, folder, "A.txt", "alpha");
  const b = yield* t.upload(owner, folder, "B.txt", "bravo");
  itemOf(yield* t.files.trash(orgId, owner, [a.id, b.id]));
  return { ...t, a, b, base: NodeFS.realpathSync(t.files.trashDir(orgId)) };
});
/** Holds every after-commit callback until `finish`: the commit is done, its tap still running. */
const holdAfterCommit = (sql: Effect.Success<typeof setup>["sql"]) => {
  const committed = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const afterCommit = sql.afterCommit.bind(sql);
  const spy = vi
    .spyOn(sql, "afterCommit")
    .mockImplementation(<R>(callback: Effect.Effect<void, never, R>) =>
      afterCommit(
        Effect.promise(() => {
          committed.resolve();
          return finish.promise;
        }).pipe(Effect.andThen(callback)),
      ),
    );
  return { committed, finish, spy };
};

describe("Files, fix 4b", () => {
  test("B1a. a tap interrupted after the commit never puts back what Empty Trash deleted", () =>
    Effect.gen(function* () {
      const { files, sql, a, b, base } = yield* sample;
      const hold = holdAfterCommit(sql);
      try {
        const run = yield* files.emptyTrash(orgId, owner, 2).pipe(Effect.forkChild);
        yield* Effect.promise(() => hold.committed.promise);
        assert.isEmpty(
          yield* sql`SELECT file_id FROM kin_files
            WHERE org_id = ${orgId} AND file_id IN (${a.id}, ${b.id})`,
        );
        yield* Effect.sync(() => run.interruptUnsafe());
        hold.finish.resolve();
        assert.strictEqual((yield* Fiber.await(run))._tag, "Failure");
      } finally {
        hold.finish.resolve();
        hold.spy.mockRestore();
      }
      // Nothing came back into a slot with no row; the next sweep reclaims what was set aside.
      assert.isEmpty(NodeFS.readdirSync(base).filter((name) => name === a.id || name === b.id));
      yield* files.purgeExpired(orgId);
      assert.deepStrictEqual(NodeFS.readdirSync(base), []);
    }));

  test("B1b. a move interrupted after its commit stays moved, on disk and in the index", () =>
    Effect.gen(function* () {
      const { files, sql, roleOf, upload, onDisk } = yield* setup;
      const company = yield* roleOf("company");
      const dest = itemOf(yield* files.makeFolder(orgId, owner, company, "Dest"));
      const note = yield* upload(owner, company, "Note.txt", "note");
      const hold = holdAfterCommit(sql);
      try {
        const run = yield* files.move(orgId, owner, [note.id], dest.id).pipe(Effect.forkChild);
        yield* Effect.promise(() => hold.committed.promise);
        yield* Effect.sync(() => run.interruptUnsafe());
        hold.finish.resolve();
        yield* Fiber.await(run);
      } finally {
        hold.finish.resolve();
        hold.spy.mockRestore();
      }
      assert.strictEqual((yield* files.get(orgId, owner, { id: note.id })).item.parentId, dest.id);
      assert.strictEqual(
        NodeFS.readFileSync(onDisk("Company", "Dest", "Note.txt"), "utf8"),
        "note",
      );
      assert.isFalse(NodeFS.existsSync(onDisk("Company", "Note.txt")));
    }));

  test("B2a. a reader gaining Files between the plan's check and its commit voids the plan", () =>
    Effect.gen(function* () {
      const { files, sql, roleOf, upload, onDisk } = yield* setup;
      const company = yield* roleOf("company");
      const q4 = itemOf(yield* files.makeFolder(orgId, owner, company, "Q4"));
      itemOf(yield* files.setAudience(orgId, owner, q4.id, "owners"));
      const pay = yield* upload(owner, q4.id, "Pay.txt", "pay");
      const asked = yield* files.move(orgId, owner, [pay.id], company);
      assert.deepStrictEqual(shown(asked), {
        _tag: "wider",
        gains: [{ personId: meera, name: "Meera" }],
      });
      // Kai gets Files the moment the tap's plan is taken: after its check, before its commit.
      yield* sql`CREATE TRIGGER kai_joins AFTER UPDATE OF used_at ON kin_file_plans
        BEGIN UPDATE kin_people SET sees_docs = 1 WHERE person_id = 'kai'; END`;
      const tapped = yield* files.move(orgId, owner, [pay.id], company, "widen", planOf(asked));
      yield* sql`DROP TRIGGER kai_joins`;
      assert.deepStrictEqual(shown(tapped), {
        _tag: "wider",
        gains: [
          { personId: kai, name: "Kai" },
          { personId: meera, name: "Meera" },
        ],
      });
      assert.strictEqual((yield* files.get(orgId, owner, { id: pay.id })).item.parentId, q4.id);
      assert.strictEqual(NodeFS.readFileSync(onDisk("Company", "Q4", "Pay.txt"), "utf8"), "pay");
      itemOf(yield* files.move(orgId, owner, [pay.id], company, "widen", planOf(tapped)));
    }));

  test("B2b. an asker who loses the owner level before the commit widens nothing", () =>
    Effect.gen(function* () {
      const { files, sql, roleOf, upload } = yield* setup;
      const company = yield* roleOf("company");
      const draft = yield* upload(owner, company, "Draft.txt", "draft");
      itemOf(yield* files.label(orgId, owner, draft.id, "owners"));
      const asked = yield* files.label(orgId, coOwner, draft.id, null);
      // Who would see it is unchanged; the asker is a co-owner no longer by the commit.
      yield* sql`CREATE TRIGGER ravi_leaves AFTER UPDATE OF used_at ON kin_file_plans
        BEGIN UPDATE kin_people SET access = 'member' WHERE person_id = 'ravi'; END`;
      const exit = yield* files
        .label(orgId, coOwner, draft.id, null, planOf(asked))
        .pipe(Effect.exit);
      assert.strictEqual(exit._tag, "Failure");
      assert.strictEqual(
        (yield* files.get(orgId, owner, { id: draft.id })).item.audience,
        "owners",
      );
    }));

  test("B2c. a reader losing Files after the preview voids the plan (the Mac's control)", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload, sql } = yield* setup;
      const file = yield* upload(owner, yield* roleOf("company"), "Review.txt", "draft");
      itemOf(yield* files.label(orgId, owner, file.id, "owners"));
      const first = yield* files.label(orgId, owner, file.id, null);
      yield* sql`UPDATE kin_people SET sees_docs = 0 WHERE org_id = ${orgId} AND person_id = ${meera}`;
      const second = yield* files.label(orgId, owner, file.id, null, planOf(first));
      assert.deepStrictEqual(shown(second), { _tag: "wider", gains: [] });
      assert.strictEqual((yield* files.get(orgId, owner, { id: file.id })).item.audience, "owners");
    }));

  test("B3. a staging timeout leaves the original restorable the moment it reports failure", () =>
    Effect.gen(function* () {
      const { files, a, b, base, onDisk } = yield* sample;
      const renamed = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const rename = NodeFS.promises.rename.bind(NodeFS.promises);
      let waited = false;
      const spy = vi.spyOn(NodeFS.promises, "rename").mockImplementation(async (...args) => {
        await rename(...args);
        if (!waited && String(args[1]).includes(".kin-purge-")) {
          waited = true;
          renamed.resolve();
          await release.promise;
        }
      });
      let restoreBeforeDiskSettled: string | undefined;
      try {
        const run = yield* files.emptyTrash(orgId, owner, 2).pipe(Effect.exit, Effect.forkChild);
        yield* Effect.promise(() => renamed.promise);
        yield* TestClock.adjust("31 seconds");
        assert.strictEqual((yield* Fiber.join(run))._tag, "Failure");
        assert.strictEqual((yield* files.list(orgId, owner, { view: "trash" })).items.length, 2);
        restoreBeforeDiskSettled = (yield* files
          .restore(orgId, owner, [a.id, b.id])
          .pipe(Effect.exit))._tag;
      } finally {
        release.resolve();
        yield* diskSettled;
        spy.mockRestore();
      }
      assert.isEmpty(NodeFS.readdirSync(base).filter((name) => name.startsWith(".kin-")));
      assert.strictEqual(restoreBeforeDiskSettled, "Success");
      assert.strictEqual(NodeFS.readFileSync(onDisk("Company", "A.txt"), "utf8"), "alpha");
      assert.strictEqual(NodeFS.readFileSync(onDisk("Company", "B.txt"), "utf8"), "bravo");
    }));

  test("B4. an expired restore copy whose removal fails stays tracked and goes on the next sweep", () =>
    Effect.gen(function* () {
      const { files, stateDir } = yield* sample;
      const attachmentsDir = NodePath.join(stateDir, "attachments");
      assert.deepStrictEqual(yield* files.emptyTrash(orgId, owner, 2), { removed: 2 });
      yield* TestClock.adjust(31 * DAY);
      const paths = NodeFS.readdirSync(attachmentsDir);
      assert.lengthOf(paths, 2);
      const blockedCopy = NodePath.join(attachmentsDir, paths[0]!);
      const rm = NodeFS.promises.rm.bind(NodeFS.promises);
      let blocked = false;
      const spy = vi.spyOn(NodeFS.promises, "rm").mockImplementation(async (...args) => {
        if (String(args[0]) === blockedCopy) {
          blocked = true;
          throw Object.assign(new Error("invented copy unlink failure"), { code: "EBUSY" });
        }
        return rm(...args);
      });
      try {
        yield* files.purgeExpired(orgId);
      } finally {
        spy.mockRestore();
      }
      assert.isTrue(blocked);
      assert.isTrue(NodeFS.existsSync(blockedCopy));
      yield* files.purgeExpired(orgId);
      assert.isFalse(
        NodeFS.existsSync(blockedCopy),
        "the copy lost its record after a failed removal",
      );
    }));
});
