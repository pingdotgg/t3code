import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { makeUsageCacheShards, usageCacheShardFileName } from "./usageCacheShards.ts";

interface Entry {
  readonly value: string;
}

const Document = Schema.fromJsonString(
  Schema.Struct({ entries: Schema.Record(Schema.String, Schema.Struct({ value: Schema.String })) }),
);
const encodeDocument = Schema.encodeSync(Document);
const decodeDocument = Schema.decodeUnknownSync(Schema.toType(Document));

/** A server's view of the cache: what it loaded from the directory, and the store it saves with. */
const openCache = Effect.fn("openCache")(function* (directory: string) {
  const store = yield* makeUsageCacheShards<Entry>({
    directory,
    ordered: true,
    encode: (entries) => encodeDocument({ entries: Object.fromEntries(entries) }),
  });
  const { documents, order } = yield* store.read;
  const loaded = new Map<string, Entry>();
  for (const [shard, document] of documents.entries()) {
    if (document === null) continue;
    const entries = Object.entries(decodeDocument(document).entries);
    for (const [key, entry] of entries) loaded.set(key, entry);
    store.adopt(
      shard,
      entries.map(([key]) => [key, loaded.get(key)!] as const),
      null,
    );
  }
  const entries = new Map(
    order.flatMap((key) => (loaded.has(key) ? [[key, loaded.get(key)!]] : [])),
  );
  for (const [key, entry] of loaded) if (!entries.has(key)) entries.set(key, entry);
  return { entries, save: Effect.suspend(() => store.write([...entries], null)), store };
});

const directoryState = Effect.fn("directoryState")(function* (directory: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = new Map<string, string>();
  let bytes = 0;
  for (const name of yield* fileSystem.readDirectory(directory)) {
    const info = yield* fileSystem.stat(path.join(directory, name));
    files.set(name, `${Option.getOrUndefined(info.ino)}`);
    bytes += Number(info.size);
  }
  return { files, bytes };
});

const history = (count: number) =>
  new Map(
    Array.from({ length: count }, (_, index) => [`/history/${index}.jsonl`, { value: `${index}` }]),
  );

it.layer(NodeServices.layer)("usageCacheShards", (it) => {
  it.effect("replaces only the changed entry's file and restores every entry in order", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const first = yield* openCache(directory);
      for (const [key, entry] of history(500)) first.entries.set(key, entry);
      yield* first.save;
      const before = yield* directoryState(directory);
      const fingerprint = yield* first.store.fingerprint;

      first.entries.set("/history/7.jsonl", { value: "grown" });
      yield* first.save;
      const after = yield* directoryState(directory);
      assert.deepStrictEqual(
        [...after.files]
          .filter(([name, id]) => before.files.get(name) !== id)
          .map(([name]) => name),
        [usageCacheShardFileName("/history/7.jsonl")],
      );
      assert.notDeepEqual(yield* first.store.fingerprint, fingerprint);

      const restarted = yield* openCache(directory);
      assert.deepStrictEqual([...restarted.entries], [...first.entries]);
      // What a restart loaded is already saved.
      yield* restarted.save;
      assert.deepStrictEqual(yield* directoryState(directory), after);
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
    }),
  );

  it.effect("holds one copy on disk however often a large entry is saved", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const cache = yield* openCache(directory);
      for (const [key, entry] of history(500)) cache.entries.set(key, entry);
      // A quarter of the cache in one entry that changes on every save.
      const large = "x".repeat(4096);
      cache.entries.set("/live/large.jsonl", { value: large });
      yield* cache.save;
      const first = yield* directoryState(directory);

      for (let save = 0; save < 60; save += 1) {
        cache.entries.set("/live/large.jsonl", { value: `${large}${save % 10}` });
        yield* cache.save;
      }
      const last = yield* directoryState(directory);
      assert.deepStrictEqual([...last.files.keys()].toSorted(), [...first.files.keys()].toSorted());
      assert.isAtMost(last.bytes, first.bytes + 1);
    }),
  );
});
