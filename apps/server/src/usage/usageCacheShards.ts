import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

/** Changing this moves entries between files, so it needs a new directory name. */
const SHARD_COUNT = 64;
const ORDER_FILE_NAME = "order.json";

const Order = Schema.Array(Schema.String);
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeOrder = Schema.decodeUnknownOption(Order);
const encodeOrder = Schema.encodeSync(Schema.fromJsonString(Order));
const encodeShared = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export class UsageCacheUnreadError extends Schema.TaggedError<UsageCacheUnreadError>()(
  "UsageCacheUnreadError",
  {},
) {
  override get message(): string {
    return "Part of the saved usage cache could not be read, so it was not replaced.";
  }
}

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
  /** The single files older versions saved, newest first. The caller removes them after a save. */
  readonly legacyPaths: ReadonlyArray<string>;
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
  // A file that is missing or is not JSON holds nothing to keep (null). One that exists but could
  // not be read may hold the only copy of its entries, so it is never replaced until it is read.
  const readFile = (filePath: string) =>
    fileSystem.readFileString(filePath).pipe(
      Effect.flatMap((raw) => decodeJson(raw).pipe(Effect.orElseSucceed(() => null))),
      Effect.map((document) => ({ read: true, document })),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed({ read: true, document: null }),
      ),
      Effect.catchCause(() => Effect.succeed({ read: false, document: null })),
    );
  const readLegacy = Effect.gen(function* () {
    for (const legacyPath of options.legacyPaths) {
      const file = yield* readFile(legacyPath);
      if (!file.read || file.document !== null) return file;
    }
    return { read: true, document: null };
  });
  const readShards = Effect.forEach(shardPaths, readFile, { concurrency: 8 });
  const readOrder = options.ordered
    ? readFile(orderPath).pipe(
        Effect.map((file) => ({
          read: file.read,
          order: Option.getOrNull(decodeOrder(file.document)),
        })),
      )
    : Effect.succeed({ read: true, order: [] as ReadonlyArray<string> | null });

  // What each file holds on disk, by entry identity: entries are replaced, never mutated.
  const saved: Array<
    { readonly entries: ReadonlyMap<string, Entry>; readonly shared: string } | undefined
  > = [];
  let savedOrder: string | undefined;
  const unreadShards = new Set<number>();
  let orderUnread = false;
  let legacyUnread = false;
  const hasUnread = () => unreadShards.size > 0 || orderUnread || legacyUnread;

  /**
   * Every file's parsed document (null where it holds nothing), the saved key order, and the
   * older single file's document when the files do not yet replace it.
   */
  const read = Effect.gen(function* () {
    let shards = yield* readShards;
    let order = yield* readOrder;
    let legacy: unknown = null;
    if (shards.some((file) => file.document === null) || order.order === null) {
      const old = yield* readLegacy;
      legacy = old.document;
      legacyUnread = !old.read;
      // The older file is removed once the files replace it, so finding none means it never
      // existed or another server finished that save after the files were read: read them again.
      if (old.read && old.document === null) {
        shards = yield* readShards;
        order = yield* readOrder;
      }
    }
    for (const [shard, file] of shards.entries()) {
      // Until the older file is read, a file that holds nothing may be one its entries belong in.
      if (!file.read || (legacyUnread && file.document === null)) unreadShards.add(shard);
    }
    orderUnread = !order.read;
    if (order.order !== null) savedOrder = encodeOrder(order.order);
    return {
      documents: shards.map((file) => file.document),
      order: order.order ?? [],
      legacy,
      unread: hasUnread(),
    };
  }).pipe(Effect.withSpan("usageCacheShards.read"));

  /**
   * Reads again what an earlier read could not, for the caller to merge before it saves.
   * Undefined when nothing was unread.
   */
  const recover = Effect.gen(function* () {
    if (!hasUnread()) return undefined;
    let legacy: unknown = null;
    if (legacyUnread) {
      const old = yield* readLegacy;
      legacy = old.document;
      legacyUnread = !old.read;
    }
    const documents: Array<readonly [number, unknown]> = [];
    for (const shard of legacyUnread ? [] : [...unreadShards]) {
      const file = yield* readFile(shardPaths[shard]!);
      if (!file.read) continue;
      unreadShards.delete(shard);
      if (file.document !== null) documents.push([shard, file.document]);
    }
    let order: ReadonlyArray<string> | null = null;
    if (orderUnread) {
      const file = yield* readOrder;
      orderUnread = !file.read;
      order = file.order;
      if (order !== null) savedOrder = encodeOrder(order);
    }
    return { documents, order, legacy };
  }).pipe(Effect.withSpan("usageCacheShards.recover"));

  /** Marks a file whose document decoded whole as saved, so it is not rewritten until it changes. */
  const adopt = (shard: number, entries: Iterable<readonly [string, Entry]>, shared: unknown) => {
    saved[shard] = { entries: new Map(entries), shared: encodeShared(shared) };
  };

  /** Fails, after saving what it may, while something saved earlier is still unread. */
  const write = Effect.fn("usageCacheShards.write")(function* (
    entries: ReadonlyArray<readonly [string, Entry]>,
    shared: unknown,
  ) {
    // The order goes first so it is never older than the files it orders.
    const order = encodeOrder(entries.map(([key]) => key));
    if (options.ordered && !orderUnread && order !== savedOrder) {
      yield* writeFile(orderPath, order);
      savedOrder = order;
    }
    const sharedJson = encodeShared(shared);
    const buckets = shardPaths.map((): Array<readonly [string, Entry]> => []);
    for (const entry of entries) buckets[shardOf(entry[0])]!.push(entry);
    for (const [shard, bucket] of buckets.entries()) {
      const current = saved[shard];
      if (
        unreadShards.has(shard) ||
        (current !== undefined &&
          current.shared === sharedJson &&
          current.entries.size === bucket.length &&
          bucket.every(([key, entry]) => current.entries.get(key) === entry))
      ) {
        continue;
      }
      yield* writeFile(shardPaths[shard]!, options.encode(bucket, shared));
      saved[shard] = { entries: new Map(bucket), shared: sharedJson };
    }
    if (hasUnread()) return yield* new UsageCacheUnreadError();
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

  return { read, recover, adopt, write, fingerprint };
});
