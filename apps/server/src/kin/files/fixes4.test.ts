// @effect-diagnostics nodeBuiltinImport:off -- the tests look at the real tree Kin writes, in a fresh temp folder.
import * as NodeCrypto from "node:crypto";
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
  rhea,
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

// Adversarial pass 1 on fix 4b, each finding a test.
/** Every path under a folder, files and folders, relative to it. */
const tree = (dir: string): Array<string> =>
  NodeFS.readdirSync(dir, { recursive: true, encoding: "utf8" }).toSorted();

describe("Files, fix 4b's first pass", () => {
  test("4b-1 P1. a move interrupted while its disk step is in flight leaves the file where its row says", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload, onDisk } = yield* setup;
      const company = yield* roleOf("company");
      const dest = itemOf(yield* files.makeFolder(orgId, owner, company, "Dest"));
      const note = yield* upload(owner, company, "Note.txt", "note");
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const rename = NodeFS.promises.rename.bind(NodeFS.promises);
      let held = false;
      const spy = vi.spyOn(NodeFS.promises, "rename").mockImplementation(async (...args) => {
        if (!held && String(args[0]).endsWith(`${NodePath.sep}Note.txt`)) {
          held = true;
          started.resolve();
          await release.promise;
        }
        return rename(...args);
      });
      try {
        const run = yield* files.move(orgId, owner, [note.id], dest.id).pipe(Effect.forkChild);
        yield* Effect.promise(() => started.promise);
        yield* Effect.sync(() => run.interruptUnsafe());
        assert.strictEqual((yield* Fiber.await(run))._tag, "Failure");
      } finally {
        release.resolve();
        yield* diskSettled;
        spy.mockRestore();
      }
      // Not committed: the row stays in Company, so the bytes must be back in Company too.
      assert.strictEqual((yield* files.get(orgId, owner, { id: note.id })).item.parentId, company);
      assert.isFalse(
        NodeFS.existsSync(onDisk("Company", "Dest", "Note.txt")),
        "the interrupted move landed in Dest after the tap was put back",
      );
      assert.strictEqual(NodeFS.readFileSync(onDisk("Company", "Note.txt"), "utf8"), "note");
    }));

  test("4b-1 P1b. a move whose disk step times out and lands later leaves the file where its row says", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload } = yield* setup;
      const company = yield* roleOf("company");
      const dest = itemOf(yield* files.makeFolder(orgId, owner, company, "Dest"));
      const note = yield* upload(owner, company, "Note.txt", "note");
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const rename = NodeFS.promises.rename.bind(NodeFS.promises);
      let held = false;
      const spy = vi.spyOn(NodeFS.promises, "rename").mockImplementation(async (...args) => {
        if (!held && String(args[0]).endsWith(`${NodePath.sep}Note.txt`)) {
          held = true;
          started.resolve();
          await release.promise;
        }
        return rename(...args);
      });
      try {
        const run = yield* files
          .move(orgId, owner, [note.id], dest.id)
          .pipe(Effect.exit, Effect.forkChild);
        yield* Effect.promise(() => started.promise);
        yield* TestClock.adjust("31 seconds");
        assert.strictEqual((yield* Fiber.join(run))._tag, "Failure");
      } finally {
        release.resolve();
        yield* diskSettled;
        spy.mockRestore();
      }
      yield* files.purgeExpired(orgId);
      assert.strictEqual((yield* files.get(orgId, owner, { id: note.id })).item.parentId, company);
      assert.deepStrictEqual(
        (yield* files.check(orgId, owner)).problems,
        [],
        "a timed out move landed after its failure: the index and the disk disagree",
      );
    }));

  test("4b-1 P2. a copy interrupted while its disk step is in flight leaves no file without a row", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload, onDisk } = yield* setup;
      const company = yield* roleOf("company");
      const dest = itemOf(yield* files.makeFolder(orgId, owner, company, "Dest"));
      const note = yield* upload(owner, company, "Note.txt", "note");
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const link = NodeFS.promises.link.bind(NodeFS.promises);
      let held = false;
      const spy = vi.spyOn(NodeFS.promises, "link").mockImplementation(async (...args) => {
        if (!held && String(args[1]).endsWith(`Dest${NodePath.sep}Note.txt`)) {
          held = true;
          started.resolve();
          await release.promise;
        }
        return link(...args);
      });
      try {
        const run = yield* files.copy(orgId, owner, [note.id], dest.id).pipe(Effect.forkChild);
        yield* Effect.promise(() => started.promise);
        yield* Effect.sync(() => run.interruptUnsafe());
        assert.strictEqual((yield* Fiber.await(run))._tag, "Failure");
      } finally {
        release.resolve();
        yield* diskSettled;
        spy.mockRestore();
      }
      assert.isEmpty((yield* files.list(orgId, owner, { folderId: dest.id })).items);
      assert.deepStrictEqual(
        tree(onDisk("Company", "Dest")),
        [],
        "the interrupted copy left a file in Dest that no row names",
      );
    }));

  // B1, after the commit: only reclaim remains, and the sweep must do it.
  test("4b-1 P3. a Restore interrupted after its commit leaves no Trash slot that no sweep reclaims", () =>
    Effect.gen(function* () {
      const { files, sql, a, b, base, onDisk } = yield* sample;
      const hold = holdAfterCommit(sql);
      try {
        const run = yield* files.restore(orgId, owner, [a.id, b.id]).pipe(Effect.forkChild);
        yield* Effect.promise(() => hold.committed.promise);
        yield* Effect.sync(() => run.interruptUnsafe());
        hold.finish.resolve();
        yield* Fiber.await(run);
      } finally {
        hold.finish.resolve();
        hold.spy.mockRestore();
      }
      assert.strictEqual(NodeFS.readFileSync(onDisk("Company", "A.txt"), "utf8"), "alpha");
      assert.strictEqual(NodeFS.readFileSync(onDisk("Company", "B.txt"), "utf8"), "bravo");
      assert.isEmpty((yield* files.list(orgId, owner, { view: "trash" })).items);
      yield* files.purgeExpired(orgId);
      assert.deepStrictEqual(
        tree(base),
        [],
        "restored items' Trash slots stay on disk with no trashed row",
      );
    }));

  // B4: removal that is given up on (timeout) but lands later.
  test("4b-1 P4. a copy removal that times out and lands later never leaves a tracked copy with no bytes", () =>
    Effect.gen(function* () {
      const { files, sql, stateDir, roleOf, upload } = yield* sample;
      const attachmentsDir = NodePath.join(stateDir, "attachments");
      assert.deepStrictEqual(yield* files.emptyTrash(orgId, owner, 2), { removed: 2 });
      yield* TestClock.adjust(31 * DAY);
      const alpha = NodeCrypto.createHash("sha256").update("alpha").digest("hex");
      const [row] = yield* sql<{ id: string }>`SELECT attachment_id AS id FROM kin_file_copies
        WHERE org_id = ${orgId} AND sha256 = ${alpha}`;
      const slowCopy = NodeFS.readdirSync(attachmentsDir)
        .map((name) => NodePath.join(attachmentsDir, name))
        .find((path) => NodePath.basename(path).startsWith(row!.id))!;
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const rm = NodeFS.promises.rm.bind(NodeFS.promises);
      let held = false;
      const spy = vi.spyOn(NodeFS.promises, "rm").mockImplementation(async (...args) => {
        if (!held && String(args[0]) === slowCopy) {
          held = true;
          started.resolve();
          await release.promise;
        }
        return rm(...args);
      });
      try {
        const sweep = yield* files.purgeExpired(orgId).pipe(Effect.forkChild);
        yield* Effect.promise(() => started.promise);
        yield* TestClock.adjust("31 seconds");
        yield* Fiber.join(sweep);
        // Someone uploads the same bytes again before the slow removal lands.
        yield* upload(owner, yield* roleOf("company"), "Again.txt", "alpha");
      } finally {
        release.resolve();
        yield* diskSettled;
        spy.mockRestore();
      }
      const kept = yield* sql<{ id: string }>`SELECT attachment_id AS id FROM kin_file_copies
        WHERE org_id = ${orgId} AND sha256 = ${alpha}`;
      for (const copy of kept)
        assert.isTrue(
          NodeFS.readdirSync(attachmentsDir).some((name) => name.startsWith(copy.id)),
          "a tracked restore copy has no bytes behind it",
        );
      yield* files.purgeExpired(orgId);
      const again = yield* sql<{ id: string }>`SELECT attachment_id AS id FROM kin_file_copies
        WHERE org_id = ${orgId} AND sha256 = ${alpha}`;
      for (const copy of again)
        assert.isTrue(
          NodeFS.readdirSync(attachmentsDir).some((name) => name.startsWith(copy.id)),
          "the sweep keeps a tracked restore copy with no bytes",
        );
    }));
});

// Adversarial pass 2 on fix 4b, each finding a test.
const sha = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
/** A folder Box holding Note.txt, and an empty folder Dest, both in Company. */
const boxAndDest = Effect.gen(function* () {
  const t = yield* setup;
  const company = yield* t.roleOf("company");
  const dest = itemOf(yield* t.files.makeFolder(orgId, owner, company, "Dest"));
  const box = itemOf(yield* t.files.makeFolder(orgId, owner, company, "Box"));
  yield* t.upload(owner, box.id, "Note.txt", "note");
  return { ...t, company, dest, box };
});
/** Holds the link that places Dest/Box/Note.txt until `release`. */
const holdInnerPlace = () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const link = NodeFS.promises.link.bind(NodeFS.promises);
  let held = false;
  const spy = vi.spyOn(NodeFS.promises, "link").mockImplementation(async (...args) => {
    if (!held && String(args[1]).endsWith(NodePath.join("Dest", "Box", "Note.txt"))) {
      held = true;
      started.resolve();
      await release.promise;
    }
    return link(...args);
  });
  return { started, release, spy };
};

describe("Files, fix 4b's second pass: a step given up on, landing late", () => {
  // B1: a folder copy is a mkdir then a place inside it. The place is in flight when the run
  // gives up; the mkdir's put-back (rmdir) meets the place's temp file and fails, and when the
  // place lands and goes back by itself, the folder it was in stays, with no row.
  test("4b-2 Q1. a folder copy whose inner file times out and lands later leaves no folder without a row", () =>
    Effect.gen(function* () {
      const { files, dest, box, onDisk } = yield* boxAndDest;
      const hold = holdInnerPlace();
      try {
        const run = yield* files
          .copy(orgId, owner, [box.id], dest.id)
          .pipe(Effect.exit, Effect.forkChild);
        yield* Effect.promise(() => hold.started.promise);
        yield* TestClock.adjust("31 seconds");
        assert.strictEqual((yield* Fiber.join(run))._tag, "Failure");
      } finally {
        hold.release.resolve();
        yield* diskSettled;
        hold.spy.mockRestore();
      }
      yield* files.purgeExpired(orgId);
      assert.isEmpty((yield* files.list(orgId, owner, { folderId: dest.id })).items);
      assert.deepStrictEqual(
        tree(onDisk("Company", "Dest")),
        [],
        "the given-up folder copy left Dest/Box on disk with no row",
      );
      // The person tries again: it must work, not trip on the leftover folder.
      itemOf(yield* files.copy(orgId, owner, [box.id], dest.id));
    }));

  test("4b-2 Q1b. a folder copy interrupted while its inner file is in flight leaves no folder without a row", () =>
    Effect.gen(function* () {
      const { files, dest, box, onDisk } = yield* boxAndDest;
      const hold = holdInnerPlace();
      try {
        const run = yield* files.copy(orgId, owner, [box.id], dest.id).pipe(Effect.forkChild);
        yield* Effect.promise(() => hold.started.promise);
        yield* Effect.sync(() => run.interruptUnsafe());
        assert.strictEqual((yield* Fiber.await(run))._tag, "Failure");
      } finally {
        hold.release.resolve();
        yield* diskSettled;
        hold.spy.mockRestore();
      }
      assert.deepStrictEqual(
        tree(onDisk("Company", "Dest")),
        [],
        "the interrupted folder copy left Dest/Box on disk with no row",
      );
      itemOf(yield* files.makeFolder(orgId, owner, dest.id, "Box"));
    }));

  // Control (held): a removal that lands late leaves its row for the next sweep, but the copy
  // lookup checks the bytes are there, so a re-upload makes a fresh copy instead of adopting it.
  test("4b-2 Q2. a copy removal that times out and lands before a re-upload leaves no tracked copy without bytes", () =>
    Effect.gen(function* () {
      const { files, sql, stateDir, roleOf, upload } = yield* sample;
      const attachmentsDir = NodePath.join(stateDir, "attachments");
      assert.deepStrictEqual(yield* files.emptyTrash(orgId, owner, 2), { removed: 2 });
      yield* TestClock.adjust(31 * DAY);
      const [row] = yield* sql<{ id: string }>`SELECT attachment_id AS id FROM kin_file_copies
        WHERE org_id = ${orgId} AND sha256 = ${sha("alpha")}`;
      const slowCopy = NodeFS.readdirSync(attachmentsDir)
        .map((name) => NodePath.join(attachmentsDir, name))
        .find((path) => NodePath.basename(path).startsWith(row!.id))!;
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const rm = NodeFS.promises.rm.bind(NodeFS.promises);
      let held = false;
      const spy = vi.spyOn(NodeFS.promises, "rm").mockImplementation(async (...args) => {
        if (!held && String(args[0]) === slowCopy) {
          held = true;
          started.resolve();
          await release.promise;
        }
        return rm(...args);
      });
      try {
        const sweep = yield* files.purgeExpired(orgId).pipe(Effect.forkChild);
        yield* Effect.promise(() => started.promise);
        yield* TestClock.adjust("31 seconds");
        yield* Fiber.join(sweep);
      } finally {
        // The slow removal lands now, before anyone uploads again and before the next sweep.
        release.resolve();
        yield* diskSettled;
        spy.mockRestore();
      }
      const company = yield* roleOf("company");
      const again = yield* upload(owner, company, "Again.txt", "alpha");
      const kept = yield* sql<{ id: string }>`SELECT attachment_id AS id FROM kin_file_copies
        WHERE org_id = ${orgId} AND sha256 = ${sha("alpha")}`;
      for (const copy of kept)
        assert.isTrue(
          NodeFS.readdirSync(attachmentsDir).some((name) => name.startsWith(copy.id)),
          "the re-upload adopted a tracked restore copy whose bytes were already removed",
        );
      // What a person sees: copying the new upload works.
      itemOf(yield* files.copy(orgId, owner, [again.id], company));
    }));

  // B4: the removal was given up on, a re-upload made a fresh copy and took the row over, and
  // then the slow removal failed. The old copy's bytes stay with nothing that tracks them.
  test("4b-2 Q3. a copy removal that times out and then fails stays tracked after a re-upload took its row", () =>
    Effect.gen(function* () {
      const { files, sql, stateDir, roleOf, upload } = yield* sample;
      const attachmentsDir = NodePath.join(stateDir, "attachments");
      assert.deepStrictEqual(yield* files.emptyTrash(orgId, owner, 2), { removed: 2 });
      yield* TestClock.adjust(31 * DAY);
      const [row] = yield* sql<{ id: string }>`SELECT attachment_id AS id FROM kin_file_copies
        WHERE org_id = ${orgId} AND sha256 = ${sha("alpha")}`;
      const slowCopy = NodeFS.readdirSync(attachmentsDir)
        .map((name) => NodePath.join(attachmentsDir, name))
        .find((path) => NodePath.basename(path).startsWith(row!.id))!;
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const rm = NodeFS.promises.rm.bind(NodeFS.promises);
      let held = false;
      const spy = vi.spyOn(NodeFS.promises, "rm").mockImplementation(async (...args) => {
        if (!held && String(args[0]) === slowCopy) {
          held = true;
          started.resolve();
          await release.promise;
          throw Object.assign(new Error("fixture copy unlink failure"), { code: "EBUSY" });
        }
        return rm(...args);
      });
      try {
        const sweep = yield* files.purgeExpired(orgId).pipe(Effect.forkChild);
        yield* Effect.promise(() => started.promise);
        yield* TestClock.adjust("31 seconds");
        yield* Fiber.join(sweep);
        yield* upload(owner, yield* roleOf("company"), "Again.txt", "alpha");
      } finally {
        release.resolve();
        yield* diskSettled;
        spy.mockRestore();
      }
      yield* files.purgeExpired(orgId);
      yield* files.purgeExpired(orgId);
      const tracked = (yield* sql<{ id: string }>`SELECT attachment_id AS id FROM kin_file_copies
        WHERE org_id = ${orgId}`).map((copy) => copy.id);
      assert.deepStrictEqual(
        NodeFS.readdirSync(attachmentsDir).filter(
          (name) => !tracked.some((id) => name.startsWith(id)),
        ),
        [],
        "a restore copy whose removal failed is no longer tracked, so no sweep reclaims it",
      );
    }));
});

describe("Files, fix 4b's second pass: a late step against the put-back and later writes", () => {
  // B1: Restore puts F back first, then X into F. X's relocate starts (it makes its target's
  // folder first) after F was put back to Trash: F is made again, empty, under no live row.
  test("4b-2 Q1c. a Restore interrupted while its second item is in flight leaves no folder without a row", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload, onDisk } = yield* setup;
      const company = yield* roleOf("company");
      const f = itemOf(yield* files.makeFolder(orgId, owner, company, "F"));
      const x = yield* upload(owner, f.id, "X.txt", "x");
      itemOf(yield* files.trash(orgId, owner, [x.id]));
      itemOf(yield* files.trash(orgId, owner, [f.id]));
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const lstat = NodeFS.promises.lstat.bind(NodeFS.promises);
      let held = false;
      const spy = vi.spyOn(NodeFS.promises, "lstat").mockImplementation(async (...args) => {
        // X's own relocate, once F is back in Company (planning looks at X too, earlier).
        if (
          !held &&
          String(args[0]).endsWith(NodePath.join(x.id, "X.txt")) &&
          NodeFS.existsSync(onDisk("Company", "F"))
        ) {
          held = true;
          started.resolve();
          await release.promise;
        }
        return lstat(...args);
      });
      try {
        const run = yield* files.restore(orgId, owner, [f.id, x.id]).pipe(Effect.forkChild);
        yield* Effect.promise(() => started.promise);
        yield* Effect.sync(() => run.interruptUnsafe());
        assert.strictEqual((yield* Fiber.await(run))._tag, "Failure");
      } finally {
        release.resolve();
        yield* diskSettled;
        spy.mockRestore();
      }
      assert.lengthOf((yield* files.list(orgId, owner, { view: "trash" })).items, 2);
      assert.deepStrictEqual(
        tree(onDisk("Company")).filter((name) => name.startsWith("F")),
        [],
        "the given-up Restore left Company/F on disk with no live row",
      );
      itemOf(yield* files.restore(orgId, owner, [f.id, x.id]));
    }));

  // B3's line for every write: a step given up on still runs after the lock is let go, so a
  // conflicting write is admitted while the item is away at a temp name, and the late step
  // can then neither land nor go back.
  test("4b-2 Q4. a Trash that times out mid-relocate, then its folder is moved, leaves the file where its row says", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload, onDisk } = yield* setup;
      const company = yield* roleOf("company");
      const dest = itemOf(yield* files.makeFolder(orgId, owner, company, "Dest"));
      const box = itemOf(yield* files.makeFolder(orgId, owner, company, "Box"));
      const x = yield* upload(owner, box.id, "X.txt", "x");
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const link = NodeFS.promises.link.bind(NodeFS.promises);
      let held = false;
      const spy = vi.spyOn(NodeFS.promises, "link").mockImplementation(async (...args) => {
        if (!held && String(args[1]).endsWith(NodePath.join(x.id, "X.txt"))) {
          held = true;
          started.resolve();
          await release.promise;
        }
        return link(...args);
      });
      try {
        const run = yield* files.trash(orgId, owner, [x.id]).pipe(Effect.exit, Effect.forkChild);
        yield* Effect.promise(() => started.promise);
        yield* TestClock.adjust("31 seconds");
        assert.strictEqual((yield* Fiber.join(run))._tag, "Failure");
        // The tap said "may not have happened"; the person moves the folder meanwhile.
        itemOf(yield* files.move(orgId, owner, [box.id], dest.id));
      } finally {
        release.resolve();
        yield* diskSettled;
        spy.mockRestore();
      }
      yield* files.purgeExpired(orgId);
      assert.strictEqual((yield* files.get(orgId, owner, { id: x.id })).item.parentId, box.id);
      assert.deepStrictEqual(
        (yield* files.check(orgId, owner)).problems,
        [],
        "the late Trash step lost the file at a temp name after a move was let in",
      );
      assert.strictEqual(
        NodeFS.readFileSync(onDisk("Company", "Dest", "Box", "X.txt"), "utf8"),
        "x",
      );
    }));
});

describe("Files, fix 4b's second pass: after the commit, a reclaim that lands late", () => {
  // Restore's settle removes the emptied Trash slot. Given up on (a slow disk), it still runs;
  // the same item trashed again meanwhile goes into that same slot, and the late removal takes it.
  test("4b-2 Q5. a Restore whose slot removal is slow never deletes the item trashed again into that slot", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload, onDisk } = yield* setup;
      const company = yield* roleOf("company");
      const x = yield* upload(owner, company, "X.txt", "x");
      itemOf(yield* files.trash(orgId, owner, [x.id]));
      const slot = NodePath.join(NodeFS.realpathSync(files.trashDir(orgId)), x.id);
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      // Restore now removes its emptied slot with rmdir, which never takes what is in it.
      const rmdir = NodeFS.promises.rmdir.bind(NodeFS.promises);
      let held = false;
      const spy = vi.spyOn(NodeFS.promises, "rmdir").mockImplementation(async (...args) => {
        if (!held && String(args[0]) === slot) {
          held = true;
          started.resolve();
          await release.promise;
        }
        return rmdir(...args);
      });
      let restored: string | undefined;
      try {
        const run = yield* files.restore(orgId, owner, [x.id]).pipe(Effect.exit, Effect.forkChild);
        yield* Effect.promise(() => started.promise);
        yield* TestClock.adjust("31 seconds");
        const exit = yield* Fiber.join(run);
        restored = exit._tag;
        // The person changes their mind: back to Trash, into the same slot.
        if (exit._tag === "Success") itemOf(yield* files.trash(orgId, owner, [x.id]));
      } finally {
        release.resolve();
        yield* diskSettled;
        spy.mockRestore();
      }
      assert.strictEqual(restored, "Success");
      assert.lengthOf((yield* files.list(orgId, owner, { view: "trash" })).items, 1);
      itemOf(yield* files.restore(orgId, owner, [x.id]));
      assert.strictEqual(
        NodeFS.readFileSync(onDisk("Company", "X.txt"), "utf8"),
        "x",
        "the late slot removal deleted the item trashed again",
      );
    }));
});

describe("Files, fix 4b's second pass: Empty Trash given up on, then the sweep", () => {
  // Empty Trash times out while staging A; its late step lands after the decision and goes
  // back by itself, but the lock was let go, so the sweep runs meanwhile. The sweep finds A's
  // slot away (mid put-back), takes "no slot" for nothing to stage, and deletes A's row; the
  // put-back then lands A's bytes in a slot no row names, which no sweep reclaims.
  test("4b-2 Q6. a late Empty Trash staging step racing the sweep leaves no Trash slot without a row", () =>
    Effect.gen(function* () {
      const t = yield* setup;
      const { files } = t;
      const company = yield* t.roleOf("company");
      const a = yield* t.upload(owner, company, "A.txt", "alpha");
      itemOf(yield* files.trash(orgId, owner, [a.id]));
      const base = NodeFS.realpathSync(files.trashDir(orgId));
      const slot = NodePath.join(base, a.id);
      const gateA = Promise.withResolvers<void>();
      const reachedA = Promise.withResolvers<void>();
      const gateB = Promise.withResolvers<void>();
      const reachedB = Promise.withResolvers<void>();
      const mkdir = NodeFS.promises.mkdir.bind(NodeFS.promises);
      const rename = NodeFS.promises.rename.bind(NodeFS.promises);
      const lstat = NodeFS.promises.lstat.bind(NodeFS.promises);
      let heldA = false;
      let heldB = false;
      let armed = false;
      let sweepLooked = false;
      const spies = [
        vi.spyOn(NodeFS.promises, "mkdir").mockImplementation(async (...args) => {
          if (!heldA && String(args[0]).includes(".kin-purge-")) {
            heldA = true;
            reachedA.resolve();
            await gateA.promise;
          }
          return mkdir(...args);
        }),
        vi.spyOn(NodeFS.promises, "rename").mockImplementation(async (...args) => {
          if (!heldB && String(args[0]).includes(".kin-purge-") && String(args[1]) === slot) {
            heldB = true;
            reachedB.resolve();
            await gateB.promise;
          }
          return rename(...args);
        }),
        vi.spyOn(NodeFS.promises, "lstat").mockImplementation(async (...args) => {
          if (armed && !sweepLooked && String(args[0]) === slot) {
            sweepLooked = true;
            gateA.resolve();
            await reachedB.promise;
          }
          return lstat(...args);
        }),
      ];
      let swept: number | undefined;
      try {
        const tap = yield* files.emptyTrash(orgId, owner, 1).pipe(Effect.exit, Effect.forkChild);
        yield* Effect.promise(() => reachedA.promise);
        // Past the disk timeout, and past A's 30 days in Trash.
        yield* TestClock.adjust(31 * DAY);
        assert.strictEqual((yield* Fiber.join(tap))._tag, "Failure");
        armed = true;
        swept = yield* files.purgeExpired(orgId);
      } finally {
        gateA.resolve();
        gateB.resolve();
        yield* diskSettled;
        for (const spy of spies) spy.mockRestore();
      }
      assert.isTrue(sweepLooked);
      assert.strictEqual(swept, 1);
      yield* files.purgeExpired(orgId);
      assert.deepStrictEqual(
        tree(base),
        [],
        "A's bytes are back in a Trash slot whose row the sweep deleted; no sweep reclaims it",
      );
    }));
});

// Adversarial pass 3 on fix 4b, each finding a test.
/** Holds the first call of a `NodeFS.promises` method whose arguments match, until `release`. */
const holdFirst = <K extends "rename" | "rmdir" | "link" | "lstat">(
  method: K,
  matches: (args: ReadonlyArray<unknown>) => boolean,
) => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const real = (NodeFS.promises[method] as (...args: Array<unknown>) => Promise<unknown>).bind(
    NodeFS.promises,
  );
  let held = false;
  const spy = vi.spyOn(NodeFS.promises, method).mockImplementation((async (
    ...args: Array<unknown>
  ) => {
    if (!held && matches(args)) {
      held = true;
      started.resolve();
      await release.promise;
    }
    return real(...args);
  }) as any);
  return { started, release, spy };
};

/** A doc `d1` titled Plan, filed by the mirror at v1. */
const mirroredDoc = Effect.gen(function* () {
  const t = yield* setup;
  const { sql, files } = t;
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
  assert.strictEqual(NodeFS.readFileSync(t.onDisk("Company", "Plan.md"), "utf8"), "# v1");
  return { ...t, version };
});

describe("Files, fix 4b's third pass: the runner's own put-back and a step still in flight", () => {
  // Restore [F, X], X back into F. X's relocate has linked X into Company/F and not yet taken
  // its Trash name away when the tap stops. The put-back returns F to Trash at once, X's link
  // inside it; X's late step then drops its Trash name and can't reach Company/F to go back.
  // No other write and no crash: X's bytes end in F's slot while X's row names its own slot.
  test("4b-3 R1. a Restore interrupted mid-relocate of an item going into a restored folder leaves it where its row says", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload } = yield* setup;
      const company = yield* roleOf("company");
      const f = itemOf(yield* files.makeFolder(orgId, owner, company, "F"));
      const x = yield* upload(owner, f.id, "X.txt", "x");
      itemOf(yield* files.trash(orgId, owner, [x.id]));
      itemOf(yield* files.trash(orgId, owner, [f.id]));
      const base = NodeFS.realpathSync(files.trashDir(orgId));
      const xSlot = NodePath.join(base, x.id, "X.txt");
      // X's relocate: linked at Company/F/X.txt, its Trash name about to go into staging.
      const hold = holdFirst("rename", (args) => String(args[0]) === xSlot);
      try {
        const run = yield* files.restore(orgId, owner, [f.id, x.id]).pipe(Effect.forkChild);
        yield* Effect.promise(() => hold.started.promise);
        yield* Effect.sync(() => run.interruptUnsafe());
        assert.strictEqual((yield* Fiber.await(run))._tag, "Failure");
      } finally {
        hold.release.resolve();
        yield* diskSettled;
        hold.spy.mockRestore();
      }
      assert.lengthOf((yield* files.list(orgId, owner, { view: "trash" })).items, 2);
      assert.deepStrictEqual(
        [NodeFS.existsSync(xSlot), NodeFS.existsSync(NodePath.join(base, f.id, "F", "X.txt"))],
        [true, false],
        "X's bytes went back to Trash inside F's slot, not X's own: [X's slot, F's slot]",
      );
      itemOf(yield* files.restore(orgId, owner, [f.id, x.id]));
    }));

  test("4b-3 R1b. a Restore that times out mid-relocate of an item going into a restored folder leaves it where its row says", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload } = yield* setup;
      const company = yield* roleOf("company");
      const f = itemOf(yield* files.makeFolder(orgId, owner, company, "F"));
      const x = yield* upload(owner, f.id, "X.txt", "x");
      itemOf(yield* files.trash(orgId, owner, [x.id]));
      itemOf(yield* files.trash(orgId, owner, [f.id]));
      const base = NodeFS.realpathSync(files.trashDir(orgId));
      const xSlot = NodePath.join(base, x.id, "X.txt");
      const hold = holdFirst("rename", (args) => String(args[0]) === xSlot);
      try {
        const run = yield* files
          .restore(orgId, owner, [f.id, x.id])
          .pipe(Effect.exit, Effect.forkChild);
        yield* Effect.promise(() => hold.started.promise);
        yield* TestClock.adjust("31 seconds");
        assert.strictEqual((yield* Fiber.join(run))._tag, "Failure");
      } finally {
        hold.release.resolve();
        yield* diskSettled;
        hold.spy.mockRestore();
      }
      // The person tries again: both come back, X with its text.
      itemOf(yield* files.restore(orgId, owner, [f.id, x.id]));
      const { onDisk } = {
        onDisk: (...parts: Array<string>) => NodePath.join(files.rootDir(orgId), ...parts),
      };
      assert.strictEqual(NodeFS.readFileSync(onDisk("Company", "F", "X.txt"), "utf8"), "x");
    }));
});

describe("Files, fix 4b's third pass: a replace given up on, landing after the lock is let go", () => {
  // The Docs mirror's replace times out at its rename; the tap fails and the lock is let go.
  // The mirror files v2 again and commits it. The late step then lands, and since its run gave
  // up, goes "back" by copying v1 over the file by path: over the committed v2.
  test("4b-3 R2. a mirror write that times out and lands after the next write never leaves older bytes under the newer row", () =>
    Effect.gen(function* () {
      const { files, onDisk, version, sql } = yield* mirroredDoc;
      yield* version(2);
      const target = NodeFS.realpathSync(onDisk("Company", "Plan.md"));
      const hold = holdFirst(
        "rename",
        (args) =>
          String(args[1]) === target && NodePath.basename(String(args[0])).startsWith(".kin-"),
      );
      try {
        const first = yield* files.syncDoc(orgId, "d1").pipe(Effect.exit, Effect.forkChild);
        yield* Effect.promise(() => hold.started.promise);
        yield* TestClock.adjust("31 seconds");
        assert.strictEqual((yield* Fiber.join(first))._tag, "Failure");
        // The mirror's next pass files v2 again, and it commits.
        yield* files.syncDoc(orgId, "d1");
      } finally {
        hold.release.resolve();
        yield* diskSettled;
        hold.spy.mockRestore();
      }
      const [row] = yield* sql<{ v: number }>`SELECT doc_version AS v FROM kin_files
        WHERE org_id = ${orgId} AND record_id = 'd1'`;
      assert.strictEqual(row!.v, 2);
      assert.strictEqual(
        NodeFS.readFileSync(target, "utf8"),
        "# v2",
        "the given-up write's way back copied v1 over the committed v2",
      );
    }));

  // The same late way back, when the file was renamed meanwhile (its title changed): it writes
  // the old name back into the tree with no row, and the next doc of that name can't be filed.
  test("4b-3 R3. a mirror write that times out and lands after a rename leaves no file without a row", () =>
    Effect.gen(function* () {
      const { files, onDisk, version, sql } = yield* mirroredDoc;
      yield* version(2);
      const target = NodeFS.realpathSync(onDisk("Company", "Plan.md"));
      const hold = holdFirst(
        "rename",
        (args) =>
          String(args[1]) === target && NodePath.basename(String(args[0])).startsWith(".kin-"),
      );
      try {
        const first = yield* files.syncDoc(orgId, "d1").pipe(Effect.exit, Effect.forkChild);
        yield* Effect.promise(() => hold.started.promise);
        yield* TestClock.adjust("31 seconds");
        assert.strictEqual((yield* Fiber.join(first))._tag, "Failure");
        // The doc is retitled; the mirror files v2 and renames the file.
        yield* sql`UPDATE kin_records SET title = 'Roadmap' WHERE org_id = ${orgId} AND record_id = 'd1'`;
        yield* files.syncDoc(orgId, "d1");
      } finally {
        hold.release.resolve();
        yield* diskSettled;
        hold.spy.mockRestore();
      }
      const names = NodeFS.readdirSync(NodePath.dirname(target)).filter((name) =>
        name.endsWith(".md"),
      );
      const rows = yield* sql<{ name: string }>`SELECT disk_name AS name FROM kin_files
        WHERE org_id = ${orgId} AND parent_id IS NOT NULL AND trashed_at IS NULL
          AND disk_name LIKE '%.md'`;
      assert.deepStrictEqual(
        names.toSorted(),
        rows.map((row) => row.name).toSorted(),
        "the given-up write landed at the old name, a file no row names",
      );
    }));
});
