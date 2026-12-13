import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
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

    it.effect("writes only changes beside the archive and compacts when keys go", () =>
      Effect.gen(function* () {
        const { fs, filePath, archives } = yield* setup;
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

        // A restarted store reuses the loaded archive: only the change goes in the manifest.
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
        assert.deepStrictEqual(yield* archives(), [first]);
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

        // Dropping an archived key writes a new archive; the old one stays for the pruner.
        yield* store.write(
          new Map([
            ["stable", stable],
            ["replacement", { rows: 15, tag: "v3" }],
          ]),
          {},
        );
        assert.strictEqual((yield* archives()).length, 2);
        const compacted = yield* makeFakeStore(filePath).read;
        assert.isTrue(compacted.complete);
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

    it.effect("a reader keeps its archive while another process compacts repeatedly", () =>
      Effect.gen(function* () {
        const { fs, path, filePath } = yield* setup;
        const writer = makeFakeStore(filePath);
        const deleted: FakeEntry = { rows: 9000, tag: "deleted-transcript" };
        yield* writer.write(
          new Map([
            ["deleted", deleted],
            ["live", { rows: 10, tag: "v0" }],
          ]),
          {},
        );

        // Between the reader's manifest read and its archive open, the other process saves four
        // times, each time writing a new archive.
        let interleaved = false;
        const racingFs: FileSystem.FileSystem = {
          ...fs,
          readFileString: (target, encoding) =>
            Effect.gen(function* () {
              if (!interleaved && target.startsWith(`${filePath}.`)) {
                interleaved = true;
                for (let save = 1; save <= 4; save += 1) {
                  yield* writer
                    .write(
                      new Map([
                        ["deleted", deleted],
                        [`live-${save}`, { rows: 2000, tag: `v${save}` }],
                      ]),
                      {},
                    )
                    .pipe(
                      Effect.provideService(FileSystem.FileSystem, fs),
                      Effect.provideService(Path.Path, path),
                    );
                }
              }
              return yield* fs.readFileString(target, encoding);
            }),
        };
        const reader = makeFakeStore(filePath);
        const loaded = yield* reader.read.pipe(
          Effect.provideService(FileSystem.FileSystem, racingFs),
        );
        assert.isTrue(interleaved);
        assert.isTrue(loaded.complete);
        assert.deepStrictEqual([...loaded.entries.keys()], ["deleted", "live"]);

        // The reader saves what it loaded; the deleted transcript's history survives.
        yield* reader.write(loaded.entries, {});
        const restarted = yield* makeFakeStore(filePath).read;
        assert.isTrue(restarted.complete);
        assert.strictEqual(restarted.entries.get("deleted")?.tag, "deleted-transcript");
      }),
    );

    it.effect("prunes archives untouched for an hour that the manifest does not name", () =>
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
