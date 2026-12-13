import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { makeUsageCacheShards, usageCacheShardFileName } from "./usageCacheShards.ts";

interface Entry {
  readonly value: string;
}

const Document = Schema.Struct({
  entries: Schema.Record(Schema.String, Schema.Struct({ value: Schema.String })),
});
const encodeDocument = Schema.encodeSync(Schema.fromJsonString(Document));
const decodeDocument = Schema.decodeUnknownOption(Document);

/** A server's view of the cache: what it loaded from the directory, and the store it saves with. */
const openCache = Effect.fn("openCache")(function* (directory: string, legacyPath?: string) {
  const view = { entries: new Map<string, Entry>(), shared: null as unknown, encoded: 0 };
  const store = yield* makeUsageCacheShards<Entry>({
    directory,
    legacyPaths: legacyPath === undefined ? [] : [legacyPath],
    ordered: true,
    encode: (entries) => {
      const document = encodeDocument({ entries: Object.fromEntries(entries) });
      view.encoded += document.length;
      return document;
    },
    decode: (document) => ({
      entries: Object.entries(Option.getOrUndefined(decodeDocument(document))?.entries ?? {}),
      complete: true,
    }),
  });
  const loaded = yield* store.read;
  for (const [key, entry] of loaded.entries) view.entries.set(key, entry);
  view.shared = loaded.shared;
  const save = Effect.gen(function* () {
    for (const [key, entry] of (yield* store.recover)?.entries ?? []) {
      if (!view.entries.has(key)) view.entries.set(key, entry);
    }
    yield* store.write([...view.entries], view.shared);
  });
  return Object.assign(view, { save, loaded });
});

const directorySizes = Effect.fn("directorySizes")(function* (directory: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sizes = new Map<string, number>();
  for (const name of (yield* fileSystem.readDirectory(directory)).toSorted()) {
    // The file of shared data is replaced by every save, often at the same size.
    if (name === "meta.json") continue;
    sizes.set(name, Number((yield* fileSystem.stat(path.join(directory, name))).size));
  }
  return sizes;
});
const total = (sizes: ReadonlyMap<string, number>) =>
  [...sizes.values()].reduce((sum, size) => sum + size, 0);

const history = (count: number) =>
  new Map(
    Array.from({ length: count }, (_, index) => [`/history/${index}.jsonl`, { value: `${index}` }]),
  );
/** Two keys saved in the same file. */
const [COLD, ACTIVE] = (() => {
  const keys = [...history(500).keys()];
  for (const cold of keys) {
    const active = keys.find(
      (key) => key !== cold && usageCacheShardFileName(key) === usageCacheShardFileName(cold),
    );
    if (active !== undefined) return [cold, active] as const;
  }
  throw new Error("no two keys share a file");
})();

it.layer(NodeServices.layer)("usageCacheShards", (it) => {
  it.effect("saves a changed entry without encoding its file's unchanged entries again", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const first = yield* openCache(directory);
      for (const [key, entry] of history(500)) first.entries.set(key, entry);
      first.entries.set(COLD, { value: "x".repeat(1 << 20) });
      yield* first.save;
      const before = yield* directorySizes(directory);

      first.encoded = 0;
      first.entries.set(ACTIVE, { value: "grown" });
      yield* first.save;
      assert.isBelow(first.encoded, 256);
      const after = yield* directorySizes(directory);
      assert.deepStrictEqual(
        [...after].filter(([name, size]) => before.get(name) !== size).map(([name]) => name),
        [usageCacheShardFileName(ACTIVE)],
      );

      first.entries.delete("/history/7.jsonl");
      yield* first.save;
      const restarted = yield* openCache(directory);
      assert.deepStrictEqual([...restarted.entries], [...first.entries]);
      assert.isTrue(restarted.loaded.sharedCurrent);
      // What a restart loaded is already saved.
      const saved = yield* directorySizes(directory);
      yield* restarted.save;
      assert.strictEqual(restarted.encoded, 0);
      assert.deepStrictEqual(yield* directorySizes(directory), saved);
    }),
  );

  it.effect("saves a change to the shared data alone without touching the entries", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const cache = yield* openCache(directory);
      for (const [key, entry] of history(500)) cache.entries.set(key, entry);
      cache.shared = { coveredSince: 7 };
      yield* cache.save;
      const before = yield* directorySizes(directory);

      cache.encoded = 0;
      cache.shared = { coveredSince: 30 };
      yield* cache.save;
      assert.strictEqual(cache.encoded, 0);
      const after = yield* directorySizes(directory);
      assert.deepStrictEqual(after, before);
      const restarted = yield* openCache(directory);
      assert.deepStrictEqual(restarted.shared, { coveredSince: 30 });
      assert.isTrue(restarted.loaded.sharedCurrent);
    }),
  );

  it.effect("keeps history through interleaved saves from two servers sharing the directory", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const seed = yield* openCache(directory);
      for (const [key, entry] of history(500)) seed.entries.set(key, entry);
      yield* seed.save;

      const left = yield* openCache(directory);
      const right = yield* openCache(directory);
      for (let round = 0; round < 5; round += 1) {
        left.entries.set("/live/left.jsonl", { value: `left ${round}` });
        yield* left.save;
        right.entries.set("/live/right.jsonl", { value: `right ${round}` });
        yield* right.save;
      }

      const restarted = yield* openCache(directory);
      for (const [key, entry] of history(500)) {
        assert.deepStrictEqual(restarted.entries.get(key), entry);
      }
      assert.deepStrictEqual(restarted.entries.get("/live/right.jsonl"), { value: "right 4" });
      // The shared data was saved by a server that had not seen the other's files.
      assert.isFalse(restarted.loaded.sharedCurrent);
    }),
  );

  it.effect("loads another server's finished upgrade when the older file goes away mid-load", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped();
      const directory = path.join(root, "cache");
      const legacyPath = path.join(root, "cache.json");
      yield* fileSystem.writeFileString(
        legacyPath,
        encodeDocument({ entries: Object.fromEntries(history(500)) }),
      );
      const upgrading = yield* openCache(directory, legacyPath);
      // The other server saves and removes the older file after this one found no files.
      let upgraded = false;
      const late = yield* openCache(directory, legacyPath).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          readFileString: (filePath, encoding) =>
            filePath !== legacyPath || upgraded
              ? fileSystem.readFileString(filePath, encoding)
              : Effect.gen(function* () {
                  upgraded = true;
                  yield* upgrading.save.pipe(Effect.orDie);
                  yield* fileSystem.remove(legacyPath).pipe(Effect.orDie);
                  return yield* fileSystem.readFileString(filePath, encoding);
                }),
        }),
      );
      assert.isTrue(upgraded);
      late.entries.set("/live/late.jsonl", { value: "late" });
      yield* late.save;

      const restarted = yield* openCache(directory, legacyPath);
      assert.deepStrictEqual(
        [...restarted.entries],
        [...history(500), ["/live/late.jsonl", { value: "late" }]],
      );
    }),
  );

  it.effect("saves nothing, the order included, while a saved file cannot be read", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const first = yield* openCache(directory);
      for (const [key, entry] of history(500)) first.entries.set(key, entry);
      yield* first.save;
      const before = yield* directorySizes(directory);

      const unreadable = path.join(directory, usageCacheShardFileName(COLD));
      const failing = yield* openCache(directory).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          readFileString: (filePath, encoding) =>
            filePath === unreadable
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "Unknown",
                    module: "FileSystem",
                    method: "readFileString",
                    description: "EIO",
                  }),
                )
              : fileSystem.readFileString(filePath, encoding),
        }),
      );
      assert.isFalse(failing.entries.has(COLD));
      failing.entries.set("/live/new.jsonl", { value: "new" });
      const error = yield* Effect.flip(failing.save);
      assert.strictEqual(error._tag, "UsageCacheUnreadError");
      assert.deepStrictEqual(yield* directorySizes(directory), before);

      const restarted = yield* openCache(directory);
      assert.deepStrictEqual([...restarted.entries], [...first.entries]);
    }),
  );

  it.effect("stays within a few copies on disk however often a large entry is saved", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const cache = yield* openCache(directory);
      for (const [key, entry] of history(500)) cache.entries.set(key, entry);
      // A quarter of the cache in one entry that changes on every save.
      const large = "x".repeat(4096);
      cache.entries.set("/live/large.jsonl", { value: large });
      yield* cache.save;
      const first = yield* directorySizes(directory);

      for (let save = 0; save < 60; save += 1) {
        cache.entries.set("/live/large.jsonl", { value: `${large}${save % 10}` });
        yield* cache.save;
      }
      const last = yield* directorySizes(directory);
      assert.deepStrictEqual([...last.keys()], [...first.keys()]);
      assert.isBelow(total(last), total(first) + 3 * large.length);
      const restarted = yield* openCache(directory);
      assert.deepStrictEqual([...restarted.entries], [...cache.entries]);
    }),
  );
});
