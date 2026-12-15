import { assert, describe, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as ArtifactStore from "./ArtifactStore.ts";
import { keepContent, layerStoreMemory, writeFile } from "./artifacts.testkit.ts";

/** Every kept file on the disk, by its content's name. */
const keptFiles = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const names = yield* fileSystem.readDirectory(path.join(stateDir, "moorage", "artifacts"), {
    recursive: true,
  });
  return names.map((name) => path.basename(name)).filter((name) => /^[0-9a-f]{64}$/.test(name));
});

const THREAD = ThreadId.make("thread-1");

const numbersOf = (result: { readonly artifacts: ReadonlyArray<{ readonly number: number }> }) =>
  result.artifacts.map(({ number }) => number);

describe("ArtifactStore", () => {
  it.effect("stores the same bytes once and the same source once", () =>
    Effect.gen(function* () {
      const store = yield* ArtifactStore.ArtifactStore;
      const first = yield* keepContent("one", "same");
      const other = yield* keepContent("two", "same", { name: "other.png" });
      assert.strictEqual(yield* keepContent("one", "same"), first);
      // Shown again in the same thread, under the same name.
      assert.strictEqual(yield* keepContent("again", "same", { name: "one.png" }), first);
      assert.notStrictEqual(other, first);
      assert.lengthOf(yield* keptFiles, 1);
      assert.deepStrictEqual(numbersOf(yield* store.list({})), [other, first]);
    }).pipe(Effect.provide(layerStoreMemory)),
  );

  it.effect("empties the bin without taking shared bytes or giving a number again", () =>
    Effect.gen(function* () {
      const store = yield* ArtifactStore.ArtifactStore;
      const fileSystem = yield* FileSystem.FileSystem;
      const shared = yield* keepContent("shared", "shared");
      const user = yield* keepContent("user", "shared", { name: "user.png" });
      const alone = yield* keepContent("alone", "alone");

      assert.strictEqual((yield* store.remove([shared, alone])).count, 2);
      assert.deepStrictEqual(numbersOf(yield* store.list({})), [user]);
      assert.deepStrictEqual(numbersOf(yield* store.list({ inBin: true })), [alone, shared]);
      assert.strictEqual(yield* store.bringBack([alone]), 1);
      assert.strictEqual((yield* store.remove([alone])).count, 1);

      assert.strictEqual(yield* store.emptyBin, 2);
      assert.lengthOf(yield* keptFiles, 1);
      const left = yield* store.fileOf(user);
      assert.strictEqual(yield* fileSystem.readFileString(left!.path), "shared");
      assert.isNull(yield* store.fileOf(alone));
      assert.strictEqual(
        (yield* store.get(alone).pipe(Effect.flip))._tag,
        "MoorageArtifactNotFoundError",
      );

      // What the bin was emptied of stays known, so nothing brings it back.
      assert.strictEqual(yield* keepContent("alone", "alone"), alone);
      assert.lengthOf(yield* keptFiles, 1);
      assert.isAbove(yield* keepContent("later", "later"), alone);
    }).pipe(Effect.provide(layerStoreMemory)),
  );

  it.effect("refuses a change of a note that was made from an older version", () =>
    Effect.gen(function* () {
      const store = yield* ArtifactStore.ArtifactStore;
      const noteOf = (text: string) => ({
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text }] }],
      });
      const number = yield* store.addNote(
        {
          kind: "note",
          title: "Ideas",
          madeBy: { type: "person" },
          madeAt: 0,
          thread: null,
          runId: null,
          messageId: null,
          attachmentId: null,
          projectId: null,
          repositoryKey: null,
        },
        noteOf("first words"),
      );
      const { revision } = yield* store.get(number);
      yield* store.update(number, revision, { note: noteOf("from this tab") });
      const refused = yield* store
        .update(number, revision, { note: noteOf("from the other tab") })
        .pipe(Effect.flip);
      assert.strictEqual(refused._tag, "MoorageArtifactChangedError");
      const read = yield* store.get(number);
      assert.deepStrictEqual(read.note, noteOf("from this tab"));
      assert.strictEqual(read.noteWordCount, 3);

      // A picture in a note goes with the note, not before.
      const key = yield* Effect.scoped(
        Effect.gen(function* () {
          const staged = yield* store.stage(yield* writeFile("drop.png", "dropped"));
          return yield* store.addNotePicture(number, {
            name: "drop.png",
            mimeType: "image/png",
            staged,
          });
        }),
      );
      assert.isNotNull(yield* store.fileOf(number, key));
      assert.isNull(yield* store.fileOf(number));
      yield* store.remove([number]);
      yield* store.emptyBin;
      assert.isNull(yield* store.fileOf(number, key));
      assert.lengthOf(yield* keptFiles, 0);
    }).pipe(Effect.provide(layerStoreMemory)),
  );

  it.effect("marks a Snap fixed and opens it again, and lists the open ones", () =>
    Effect.gen(function* () {
      const store = yield* ArtifactStore.ArtifactStore;
      const snap = yield* keepContent("snap", "s", { draft: { kind: "snap" } });
      const picture = yield* keepContent("picture", "p");
      const open = (fixed: boolean) => Effect.map(store.list({ fixed }), numbersOf);
      assert.deepStrictEqual([yield* open(false), yield* open(true)], [[snap], []]);

      yield* store.update(snap, 1, { fixed: { what: " Commit abc123 " } });
      const fixed = yield* store.get(snap);
      assert.strictEqual(fixed.fixed?.what, "Commit abc123");
      assert.deepStrictEqual([yield* open(false), yield* open(true)], [[], [snap]]);

      yield* store.update(snap, fixed.revision, { fixed: null });
      assert.isNull((yield* store.get(snap)).fixed);
      assert.deepStrictEqual(yield* open(false), [snap]);
      const refused = yield* store.update(picture, 1, { fixed: { what: "" } }).pipe(Effect.flip);
      assert.deepInclude(refused, { _tag: "MoorageArtifactRejectedError", reason: "not-a-snap" });
    }).pipe(Effect.provide(layerStoreMemory)),
  );

  it.effect("narrows by place, thread, kind and words, with counts of the other choices", () =>
    Effect.gen(function* () {
      const store = yield* ArtifactStore.ArtifactStore;
      const elsewhere = {
        projectId: ProjectId.make("project-2"),
        repositoryKey: "github.com/acme/site",
        thread: { id: ThreadId.make("thread-2"), title: "Überarbeitung", exists: true },
      };
      const login = yield* keepContent("login", "1", { draft: { title: "Login page" } });
      const menu = yield* keepContent("menu", "2", { draft: { title: "Menu", kind: "page" } });
      const site = yield* keepContent("site", "3", {
        draft: { ...elsewhere, title: "Login site", kind: "page" },
      });
      const alone = yield* keepContent("alone", "4", {
        draft: { title: "Login alone", thread: null, projectId: null, repositoryKey: null },
      });
      const listed = (input: Parameters<typeof store.list>[0]) =>
        Effect.map(store.list(input), (result) => ({
          numbers: numbersOf(result),
          counts: Object.fromEntries(result.counts.map(({ kind, count }) => [kind, count])),
        }));

      assert.deepStrictEqual(yield* listed({ words: "login" }), {
        numbers: [alone, site, login],
        counts: { picture: 2, page: 1 },
      });
      assert.deepStrictEqual(yield* listed({ words: "login", kind: "page" }), {
        numbers: [site],
        counts: { picture: 2, page: 1 },
      });
      assert.deepStrictEqual((yield* listed({ words: "über site" })).numbers, [site]);
      assert.deepStrictEqual((yield* listed({ words: `#${menu}` })).numbers, [menu]);
      assert.deepStrictEqual((yield* listed({ words: "100%" })).numbers, []);
      assert.deepStrictEqual((yield* listed({ threadId: ThreadId.make("thread-1") })).numbers, [
        menu,
        login,
      ]);
      // Either place counts, as for a Product of one repository and one folder without one.
      assert.deepStrictEqual(
        (yield* listed({
          projectIds: [ProjectId.make("project-2")],
          repositoryKeys: ["GitHub.com/Acme/App"],
        })).numbers,
        [site, menu, login],
      );
      assert.deepStrictEqual((yield* listed({ projectIds: [], repositoryKeys: [] })).numbers, []);

      const first = yield* store.list({ limit: 3 });
      assert.deepStrictEqual(numbersOf(first), [alone, site, menu]);
      const second = yield* store.list({ limit: 3, before: first.next! });
      assert.deepStrictEqual([numbersOf(second), second.next], [[login], null]);
    }).pipe(Effect.provide(layerStoreMemory)),
  );

  it.effect("keeps what an agent makes again under its name as the next version", () =>
    Effect.gen(function* () {
      const store = yield* ArtifactStore.ArtifactStore;
      const drawn = { name: "drawing.png" };
      const first = yield* keepContent("first", "one", drawn);
      const second = yield* keepContent("second", "two", drawn);
      const third = yield* keepContent("third", "three", drawn);
      // A person's file of the same name is not a version: pasted pictures share one name.
      const person = yield* keepContent("person", "four", {
        ...drawn,
        draft: { madeBy: { type: "person" } },
      });
      const elsewhere = yield* keepContent("elsewhere", "five", {
        ...drawn,
        draft: { thread: { id: ThreadId.make("thread-2"), title: null, exists: true } },
      });

      const versions = (yield* store.versionsOf(first)).map(({ number, version }) => [
        number,
        version,
      ]);
      assert.deepStrictEqual(versions, [
        [first, 1],
        [second, 2],
        [third, 3],
      ]);
      assert.deepStrictEqual(yield* store.versionsOf(person), []);
      assert.deepStrictEqual(numbersOf(yield* store.list({ newest: true })), [
        elsewhere,
        person,
        third,
      ]);
      assert.lengthOf((yield* store.list({})).artifacts, 5);
      assert.strictEqual((yield* store.get(first)).title, "Picture");

      const versionNumbers = (number: number) =>
        Effect.map(store.versionsOf(number), (all) => all.map((version) => version.number));

      // Back to what the first version was: a new newest version, not the first one again.
      const again = yield* keepContent("again", "one", drawn);
      assert.deepStrictEqual(yield* versionNumbers(first), [first, second, third, again]);

      // Any version takes the whole artifact into the bin, and back.
      assert.strictEqual((yield* store.remove([second])).count, 4);
      assert.deepStrictEqual(numbersOf(yield* store.list({ newest: true, threadId: THREAD })), [
        person,
      ]);
      assert.deepStrictEqual(numbersOf(yield* store.list({ newest: true, inBin: true })), [again]);
      assert.strictEqual(yield* store.bringBack([first]), 4);
      assert.deepStrictEqual(numbersOf(yield* store.list({ newest: true, threadId: THREAD })), [
        again,
        person,
      ]);

      // Made again while every version is in the bin, it still follows them.
      yield* store.remove([again]);
      const fifth = yield* keepContent("fifth", "six", drawn);
      assert.deepStrictEqual(yield* versionNumbers(fifth), [first, second, third, again, fifth]);

      // Undoing a Remove brings back only what it binned; the older versions stay in the bin.
      yield* TestClock.adjust("1 second");
      const { removedAt } = yield* store.remove([fifth]);
      assert.strictEqual(yield* store.bringBack([fifth], removedAt!), 1);
      assert.deepStrictEqual(numbersOf(yield* store.list({ newest: true, inBin: true })), [again]);

      // Kept after a later one, a file goes where it was made.
      const late = yield* keepContent("late", "seven", { ...drawn, draft: { madeAt: -1 } });
      assert.deepStrictEqual(
        (yield* store.versionsOf(fifth)).map(({ number, version }) => [number, version]),
        [
          [late, 1],
          [first, 2],
          [second, 3],
          [third, 4],
          [again, 5],
          [fifth, 6],
        ],
      );
    }).pipe(Effect.provide(layerStoreMemory)),
  );
});
