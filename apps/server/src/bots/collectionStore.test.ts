import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { type CollectionStore, makeCollectionStore } from "./collectionStore.ts";

const Entry = Schema.Struct({
  id: Schema.String,
  note: Schema.String,
});
type Entry = typeof Entry.Type;

const decodeEntry = Schema.decodeUnknownEffect(Entry);
const decodeId = (value: string): string | undefined => (value.length > 0 ? value : undefined);

const entry = (id: string, note = id): Entry => ({ id, note });

const withStore = <A, E>(
  body: (
    store: CollectionStore<string, Entry>,
    ctx: {
      readonly fs: FileSystem.FileSystem;
      readonly path: Path.Path;
      readonly directory: string;
      readonly baseDir: string;
    },
  ) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "simplycode-collection-" });
    const directory = path.join(baseDir, "entries");
    const store = yield* makeCollectionStore<string, Entry>({
      directory,
      kind: "entry",
      decode: decodeEntry,
      decodeId,
    });
    return yield* body(store, { fs, path, directory, baseDir });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("concurrent allocateId calls never hand out the same id", () =>
  withStore((store) =>
    Effect.gen(function* () {
      const allocated = yield* Effect.all(
        Array.from({ length: 20 }, () => store.allocateId("report")),
        { concurrency: "unbounded" },
      );
      expect(new Set(allocated).size).toBe(20);
      expect(allocated).toContain("report");
      // Every allocated id must be writable exactly where the caller expects.
      yield* Effect.forEach(allocated, (id) => store.write(entry(id)), {
        concurrency: "unbounded",
      });
      const items = yield* store.items();
      expect(items).toHaveLength(20);
    }),
  ),
);

it.effect("a failed write releases the reservation so the id can be allocated again", () =>
  withStore((store, { fs, directory }) =>
    Effect.gen(function* () {
      const first = yield* store.allocateId("report");
      expect(first).toBe("report");

      // Sabotage the collection directory so the write fails.
      yield* fs.remove(directory, { recursive: true }).pipe(Effect.ignore);
      yield* fs.writeFileString(directory, "not a directory");
      const writeResult = yield* store.write(entry(first)).pipe(Effect.result);
      expect(writeResult._tag).toBe("Failure");

      // Restore the directory: the id must be free again.
      yield* fs.remove(directory).pipe(Effect.ignore);
      const second = yield* store.allocateId("report");
      expect(second).toBe("report");
    }),
  ),
);

it.effect("a successful write releases the reservation against the stored item", () =>
  withStore((store) =>
    Effect.gen(function* () {
      const first = yield* store.allocateId("report");
      yield* store.write(entry(first));
      // The item exists now, so the next allocation must move past it regardless
      // of reservation state.
      const second = yield* store.allocateId("report");
      expect(second).toBe("report-2");
    }),
  ),
);

it.effect("concurrent writes to the same entity all complete with one coherent final file", () =>
  withStore((store, { fs, path, directory }) =>
    Effect.gen(function* () {
      const notes = Array.from({ length: 10 }, (_, index) => `note-${index}`);
      yield* Effect.forEach(notes, (note) => store.write(entry("shared", note)), {
        concurrency: "unbounded",
      });
      const raw = yield* fs.readFileString(path.join(directory, "shared.json"));
      const parsed = yield* decodeEntry(JSON.parse(raw)).pipe(Effect.result);
      expect(parsed._tag).toBe("Success");
      if (parsed._tag === "Success") {
        expect(notes).toContain(parsed.success.note);
      }
      const found = yield* store.find("shared");
      expect(found).toBeDefined();
      // No temp files may be left behind.
      const leftovers = (yield* fs.readDirectory(directory)).filter((name) =>
        name.includes(".tmp-"),
      );
      expect(leftovers).toEqual([]);
    }),
  ),
);

it.effect("in-memory state matches the file system after concurrent mutations settle", () =>
  withStore((store, { fs, path, directory }) =>
    Effect.gen(function* () {
      yield* Effect.all(
        [
          store.write(entry("lived", "two")),
          store.write(entry("lived", "three")),
          store.write(entry("other", "other")),
        ],
        { concurrency: "unbounded" },
      );
      // Writes are serialized with their reloads, so once everything settles the
      // in-memory item must be exactly what the file on disk says — never an
      // older read overwritten on top of a newer write.
      const raw = yield* fs.readFileString(path.join(directory, "lived.json"));
      const onDisk = JSON.parse(raw) as Entry;
      const inMemory = yield* store.find("lived");
      expect(inMemory?.note).toBe(onDisk.note);
      expect(yield* store.find("other")).toBeDefined();
    }),
  ),
);

it.effect("a removed entity stays removed after concurrent mutations settle", () =>
  withStore((store, { fs, directory }) =>
    Effect.gen(function* () {
      yield* store.write(entry("doomed"));
      yield* Effect.all([store.remove("doomed"), store.write(entry("survivor"))], {
        concurrency: "unbounded",
      });
      expect(yield* store.find("doomed")).toBeUndefined();
      const names = yield* fs.readDirectory(directory);
      expect(names).not.toContain("doomed.json");
      expect(names).toContain("survivor.json");
    }),
  ),
);

it.effect("update applies the function to the current record inside the lock", () =>
  withStore((store) =>
    Effect.gen(function* () {
      yield* store.write(entry("target", "before"));
      const applied = yield* store.update("target", (current) => ({
        ...current,
        note: "after",
      }));
      expect(applied).toBe(true);
      expect((yield* store.find("target"))?.note).toBe("after");
    }),
  ),
);

it.effect("update returns false and writes nothing when the record is gone", () =>
  withStore((store, { fs, directory }) =>
    Effect.gen(function* () {
      yield* store.write(entry("doomed"));
      yield* store.remove("doomed");
      const applied = yield* store.update("doomed", (current) => current);
      expect(applied).toBe(false);
      expect(yield* store.find("doomed")).toBeUndefined();
      const names = yield* fs.readDirectory(directory);
      expect(names).not.toContain("doomed.json");
    }),
  ),
);

it.effect("returning undefined from the update function skips the write", () =>
  withStore((store) =>
    Effect.gen(function* () {
      yield* store.write(entry("stable", "original"));
      const applied = yield* store.update("stable", () => undefined);
      expect(applied).toBe(false);
      expect((yield* store.find("stable"))?.note).toBe("original");
    }),
  ),
);

it.effect("a remove racing an update never leaves the record behind", () =>
  withStore((store, { fs, directory }) =>
    Effect.gen(function* () {
      yield* store.write(entry("contended"));
      // Either ordering is consistent: update-then-remove deletes the fresh
      // write, remove-then-update finds nothing and skips.
      yield* Effect.all(
        [
          store.remove("contended"),
          store.update("contended", (current) => ({ ...current, note: "raced" })),
        ],
        { concurrency: "unbounded" },
      );
      expect(yield* store.find("contended")).toBeUndefined();
      const names = yield* fs.readDirectory(directory);
      expect(names).not.toContain("contended.json");
    }),
  ),
);
