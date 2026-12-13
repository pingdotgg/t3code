import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

/** Changing this moves entries between files, so it needs a new directory name. */
const SHARD_COUNT = 64;
const ORDER_FILE_NAME = "order.json";

const OrderJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeOrder = Schema.decodeUnknownEffect(OrderJson);
const encodeOrder = Schema.encodeSync(OrderJson);
const encodeShared = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function shardOf(key: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index += 1) {
    hash = Math.imul(hash ^ key.charCodeAt(index), 0x01000193);
  }
  return ((hash ^ (hash >>> 16)) >>> 0) % SHARD_COUNT;
}

const shardFileName = (shard: number) => `${shard.toString(16).padStart(2, "0")}.json`;

/** The file, inside the cache directory, that holds the entry saved under this key. */
export const usageCacheShardFileName = (key: string) => shardFileName(shardOf(key));

/**
 * Saves a keyed cache as a fixed set of files so a save rewrites only the files whose entries
 * changed. Every file is a whole document replaced atomically and names no other file: servers
 * sharing the directory can only replace each other's files, as they would one large file, and
 * nothing is ever left over to remove.
 */
export const makeUsageCacheShards = Effect.fn("usageCacheShards.make")(function* <Entry>(options: {
  readonly directory: string;
  /** Also save the order of the keys, for a cache whose reads depend on it. */
  readonly ordered: boolean;
  /** `shared` is saved in every file; a change to it rewrites them all. */
  readonly encode: (
    entries: ReadonlyArray<readonly [string, Entry]>,
    shared: unknown,
  ) => string | Iterable<string>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const shardPaths = Array.from({ length: SHARD_COUNT }, (_, shard) =>
    path.join(options.directory, shardFileName(shard)),
  );
  const orderPath = path.join(options.directory, ORDER_FILE_NAME);
  const writeFile = (filePath: string, contents: string | Iterable<string>) =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  // What each file holds on disk, by entry identity: entries are replaced, never mutated.
  const saved: Array<
    { readonly entries: ReadonlyMap<string, Entry>; readonly shared: string } | undefined
  > = [];
  let savedOrder: string | undefined;

  /** Every file's parsed document, null where it is missing or unreadable, and the saved key order. */
  const read = Effect.gen(function* () {
    const documents = yield* Effect.forEach(
      shardPaths,
      (shardPath) =>
        fileSystem.readFileString(shardPath).pipe(
          Effect.flatMap((raw) => decodeJson(raw)),
          Effect.catchCause(() => Effect.succeed(null)),
        ),
      { concurrency: 8 },
    );
    const order = options.ordered
      ? yield* fileSystem.readFileString(orderPath).pipe(
          Effect.flatMap((raw) => decodeOrder(raw)),
          Effect.tap((keys) =>
            Effect.sync(() => {
              savedOrder = encodeOrder(keys);
            }),
          ),
          Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<string>)),
        )
      : [];
    return { documents, order };
  }).pipe(Effect.withSpan("usageCacheShards.read"));

  /** Marks a file whose document decoded whole as saved, so it is not rewritten until it changes. */
  const adopt = (shard: number, entries: Iterable<readonly [string, Entry]>, shared: unknown) => {
    saved[shard] = { entries: new Map(entries), shared: encodeShared(shared) };
  };

  const write = Effect.fn("usageCacheShards.write")(function* (
    entries: ReadonlyArray<readonly [string, Entry]>,
    shared: unknown,
  ) {
    const sharedJson = encodeShared(shared);
    const buckets = shardPaths.map((): Array<readonly [string, Entry]> => []);
    for (const entry of entries) buckets[shardOf(entry[0])]!.push(entry);
    for (const [shard, bucket] of buckets.entries()) {
      const current = saved[shard];
      if (
        current !== undefined &&
        current.shared === sharedJson &&
        current.entries.size === bucket.length &&
        bucket.every(([key, entry]) => current.entries.get(key) === entry)
      ) {
        continue;
      }
      yield* writeFile(shardPaths[shard]!, options.encode(bucket, shared));
      saved[shard] = { entries: new Map(bucket), shared: sharedJson };
    }
    if (!options.ordered) return;
    const order = encodeOrder(entries.map(([key]) => key));
    if (order === savedOrder) return;
    yield* writeFile(orderPath, order);
    savedOrder = order;
  });

  /** Changes whenever a file is replaced: the summed sizes and modification times. */
  const fingerprint = Effect.forEach(
    [...shardPaths, orderPath],
    (filePath) =>
      fileSystem.stat(filePath).pipe(
        Effect.map((info) => ({
          size: Number(info.size),
          mtimeMs: Option.getOrUndefined(info.mtime)?.getTime() ?? 0,
        })),
        Effect.catchCause(() => Effect.succeed({ size: 0, mtimeMs: 0 })),
      ),
    { concurrency: 8 },
  ).pipe(
    Effect.map((stats) => ({
      size: stats.reduce((sum, stat) => sum + stat.size, 0),
      mtimeMs: stats.reduce((sum, stat) => sum + stat.mtimeMs, 0),
    })),
  );

  return { read, adopt, write, fingerprint };
});
