import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { makeUsageCacheStore } from "./usageCacheStore.ts";

interface FakeEntry {
  readonly rows: number;
  readonly tag: string;
}

const makeFakeStore = (filePath: string) =>
  makeUsageCacheStore<FakeEntry>({
    filePath,
    collection: "files",
    rows: (entry) => entry.rows,
    encode: (entries, extra) => JSON.stringify({ ...extra, files: Object.fromEntries(entries) }),
    decode: (document) =>
      new Map(Object.entries((document as { files: Record<string, FakeEntry> }).files)),
    validateDocument: () => true,
  });

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-usage-cache-store-" });
  const filePath = path.join(dir, "cache.json");
  const archives = () =>
    fs
      .readDirectory(dir)
      .pipe(Effect.map((names) => names.filter((name) => name !== "cache.json").toSorted()));
  return { fs, path, dir, filePath, archives };
});

describe("makeUsageCacheStore", () => {
  it.layer(NodeServices.layer)((it) => {
    it.effect("keeps small caches in a single file", () =>
      Effect.gen(function* () {
        const { filePath, archives } = yield* setup;
        const entries = new Map<string, FakeEntry>([
          ["a", { rows: 10, tag: "v1" }],
          ["b", { rows: 20, tag: "v1" }],
        ]);
        yield* makeFakeStore(filePath).write(entries, {});
        assert.deepStrictEqual(yield* archives(), []);
        const loaded = yield* makeFakeStore(filePath).read;
        assert.isTrue(loaded.complete);
        assert.deepStrictEqual([...loaded.entries], [...entries]);
      }),
    );

    it.effect("writes only changes beside a linked archive and compacts when keys go", () =>
      Effect.gen(function* () {
        const { fs, path, dir, filePath, archives } = yield* setup;
        const stable: FakeEntry = { rows: 9000, tag: "stable" };
        yield* makeFakeStore(filePath).write(
          new Map([
            ["stable", stable],
            ["active", { rows: 10, tag: "v1" }],
          ]),
          { meta: 1 },
        );
        const [first] = yield* archives();
        assert.isDefined(first);
        const firstInode = (yield* fs.stat(path.join(dir, first!))).ino;

        // A restarted store reuses the loaded archive: same inode, only the change in the manifest.
        const store = makeFakeStore(filePath);
        const loaded = yield* store.read;
        assert.isTrue(loaded.complete);
        yield* store.write(
          new Map([
            ["active", { rows: 12, tag: "v2" }],
            ["stable", loaded.entries.get("stable")!],
          ]),
          { meta: 2 },
        );
        const [second, ...rest] = yield* archives();
        assert.deepStrictEqual(rest, []);
        assert.notStrictEqual(second, first);
        assert.deepStrictEqual((yield* fs.stat(path.join(dir, second!))).ino, firstInode);
        const manifest = JSON.parse(yield* fs.readFileString(filePath)) as {
          files: Record<string, unknown>;
          meta: number;
        };
        assert.deepStrictEqual(Object.keys(manifest.files), ["active"]);
        assert.strictEqual(manifest.meta, 2);

        const reloaded = yield* makeFakeStore(filePath).read;
        assert.isTrue(reloaded.complete);
        assert.deepStrictEqual([...reloaded.entries.keys()], ["active", "stable"]);
        assert.strictEqual(reloaded.entries.get("active")?.tag, "v2");

        // Dropping an archived key rewrites the archive and removes the old one.
        yield* store.write(
          new Map([
            ["stable", stable],
            ["replacement", { rows: 15, tag: "v3" }],
          ]),
          {},
        );
        const [third, ...others] = yield* archives();
        assert.deepStrictEqual(others, []);
        assert.notStrictEqual(
          Option.getOrUndefined((yield* fs.stat(path.join(dir, third!))).ino),
          Option.getOrUndefined(firstInode),
        );
        const compacted = yield* makeFakeStore(filePath).read;
        assert.deepStrictEqual([...compacted.entries.keys()], ["stable", "replacement"]);
      }),
    );

    it.effect("loads the manifest's own entries as incomplete when its archive is gone", () =>
      Effect.gen(function* () {
        const { fs, path, dir, filePath, archives } = yield* setup;
        const store = makeFakeStore(filePath);
        const stable: FakeEntry = { rows: 9000, tag: "stable" };
        yield* store.write(
          new Map([
            ["stable", stable],
            ["active", { rows: 10, tag: "v1" }],
          ]),
          {},
        );
        yield* store.write(
          new Map([
            ["stable", stable],
            ["active", { rows: 11, tag: "v2" }],
          ]),
          {},
        );
        const [archive] = yield* archives();
        yield* fs.remove(path.join(dir, archive!));

        const loaded = yield* makeFakeStore(filePath).read;
        assert.isFalse(loaded.complete);
        assert.deepStrictEqual([...loaded.entries.keys()], ["active"]);
      }),
    );

    it.effect("rereads when another writer rotates the archive between manifest and base", () =>
      Effect.gen(function* () {
        const { fs, path, filePath } = yield* setup;
        const writer = makeFakeStore(filePath);
        const stable: FakeEntry = { rows: 9000, tag: "stable" };
        const snapshot = (tag: string) =>
          new Map<string, FakeEntry>([
            ["stable", stable],
            ["active", { rows: 10, tag }],
          ]);
        yield* writer.write(snapshot("v1"), {});
        yield* writer.write(snapshot("v2"), {});

        // The writer saves again (new archive link, old one removed) right after the reader has
        // read the manifest and before it opens the archive that manifest names.
        let interleaved = false;
        const racingFs: FileSystem.FileSystem = {
          ...fs,
          readFileString: (target, encoding) =>
            Effect.gen(function* () {
              if (!interleaved && target.startsWith(`${filePath}.`)) {
                interleaved = true;
                yield* writer
                  .write(snapshot("v3"), {})
                  .pipe(
                    Effect.provideService(FileSystem.FileSystem, fs),
                    Effect.provideService(Path.Path, path),
                  );
              }
              return yield* fs.readFileString(target, encoding);
            }),
        };
        const loaded = yield* makeFakeStore(filePath).read.pipe(
          Effect.provideService(FileSystem.FileSystem, racingFs),
        );
        assert.isTrue(interleaved);
        assert.isTrue(loaded.complete);
        assert.deepStrictEqual([...loaded.entries.keys()], ["stable", "active"]);
        assert.strictEqual(loaded.entries.get("active")?.tag, "v3");
      }),
    );

    it.effect("prunes orphaned archives older than an hour on the first write", () =>
      Effect.gen(function* () {
        const { fs, path, dir, filePath, archives } = yield* setup;
        const stale = path.join(dir, "cache.json.11111111-1111-4111-8111-111111111111");
        const recent = path.join(dir, "cache.json.22222222-2222-4222-8222-222222222222");
        const unrelated = path.join(dir, "cache.json.not-an-archive");
        for (const file of [stale, recent, unrelated]) yield* fs.writeFileString(file, "{}");
        // Fixed past epoch: the files written just now count as recent against it.
        const now = Date.UTC(2026, 0, 1);
        yield* TestClock.setTime(now);
        const twoHoursAgo = (now - 2 * 60 * 60 * 1000) / 1000;
        yield* fs.utimes(stale, twoHoursAgo, twoHoursAgo);
        yield* fs.utimes(unrelated, twoHoursAgo, twoHoursAgo);

        yield* makeFakeStore(filePath).write(new Map([["a", { rows: 1, tag: "v1" }]]), {});
        assert.deepStrictEqual(yield* archives(), [
          "cache.json.22222222-2222-4222-8222-222222222222",
          "cache.json.not-an-archive",
        ]);
      }),
    );
  });
});
