import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";

/** Changing this moves entries between files, so it needs a new directory name. */
const SHARD_COUNT = 64;
const ORDER_FILE_NAME = "order.json";
const META_FILE_NAME = "meta.json";

const Json = Schema.fromJsonString(Schema.Unknown);
const Keys = Schema.Array(Schema.String);
/** `shards` names the state of every data file that `shared` describes: its stamp and length. */
const Meta = Schema.Struct({
  shared: Schema.Unknown,
  shards: Schema.Array(Schema.NullOr(Schema.Tuple([Schema.String, Schema.Number]))),
});
const decodeJson = Schema.decodeUnknownOption(Json);
const encodeJson = Schema.encodeSync(Json);
const decodeKeys = Schema.decodeUnknownOption(Keys);
const encodeKeys = Schema.encodeSync(Schema.fromJsonString(Keys));
const decodeMeta = Schema.decodeUnknownOption(Meta);
const encodeMeta = Schema.encodeSync(Schema.fromJsonString(Meta));

export class UsageCacheUnreadError extends Schema.TaggedError<UsageCacheUnreadError>()(
  "UsageCacheUnreadError",
  {},
) {
  override get message(): string {
    return "Part of the saved usage cache could not be read, so nothing was saved over it.";
  }
}

function shardOf(key: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index += 1) {
    hash = Math.imul(hash ^ key.charCodeAt(index), 0x01000193);
  }
  return ((hash ^ (hash >>> 16)) >>> 0) % SHARD_COUNT;
}

const shardFileName = (shard: number) => `${shard.toString(16).padStart(2, "0")}.jsonl`;

/** The file, inside the cache directory, that holds the entry saved under this key. */
export const usageCacheShardFileName = (key: string) => shardFileName(shardOf(key));

/** Entries with a place in `order` first, in that order, then the rest as they came. */
export function inUsageCacheOrder<Entry>(
  entries: ReadonlyArray<readonly [string, Entry]>,
  order: ReadonlyArray<string>,
): ReadonlyArray<readonly [string, Entry]> {
  const position = new Map(order.map((key, index) => [key, index]));
  return [
    ...entries
      .filter(([key]) => position.has(key))
      .toSorted(([a], [b]) => position.get(a)! - position.get(b)!),
    ...entries.filter(([key]) => !position.has(key)),
  ];
}

/**
 * Saves a keyed cache as a fixed set of files so a save writes only the entries that changed.
 * No file names another and none is ever removed: servers sharing the directory can only
 * replace or extend each other's files.
 */
export const makeUsageCacheShards = Effect.fn("usageCacheShards.make")(function* <Entry>(options: {
  readonly directory: string;
  /** The single files older versions saved, newest first. The caller removes them after a save. */
  readonly legacyPaths: ReadonlyArray<string>;
  /** Also save the order of the keys, for a cache whose reads depend on it. */
  readonly ordered: boolean;
  readonly encode: (entries: ReadonlyArray<readonly [string, Entry]>) => string | Iterable<string>;
  /** `complete` is false when the document holds an entry that could not be decoded. */
  readonly decode: (document: unknown) => {
    readonly entries: Iterable<readonly [string, Entry]>;
    readonly complete: boolean;
  };
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const shardPaths = Array.from({ length: SHARD_COUNT }, (_, shard) =>
    path.join(options.directory, shardFileName(shard)),
  );
  const orderPath = path.join(options.directory, ORDER_FILE_NAME);
  const metaPath = path.join(options.directory, META_FILE_NAME);
  const encoder = new TextEncoder();
  const writeFile = (filePath: string, contents: string | Iterable<string>) =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  const appendFile = Effect.fn("usageCacheShards.appendFile")(function* (
    filePath: string,
    contents: string,
  ) {
    const file = yield* fileSystem.open(filePath, { flag: "a" });
    yield* file.writeAll(encoder.encode(contents));
    yield* file.sync;
  }, Effect.scoped);
  // A missing file holds nothing to keep (null). One that exists but could not be read may hold
  // the only copy of its entries, so nothing is saved until it has been read.
  const readFile = (filePath: string) =>
    fileSystem.readFileString(filePath).pipe(
      Effect.map((raw): { readonly read: boolean; readonly raw: string | null } => ({
        read: true,
        raw,
      })),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed({ read: true, raw: null }),
      ),
      Effect.catchCause(() => Effect.succeed({ read: false, raw: null })),
    );
  const readJson = (filePath: string) =>
    readFile(filePath).pipe(
      Effect.map((file) => ({
        read: file.read,
        document: file.raw === null ? null : Option.getOrNull(decodeJson(file.raw)),
      })),
    );
  const readLegacy = Effect.gen(function* () {
    for (const legacyPath of options.legacyPaths) {
      const file = yield* readJson(legacyPath);
      if (!file.read || file.document !== null) return file;
    }
    return { read: true, document: null };
  });

  interface ShardState {
    readonly entries: ReadonlyMap<string, Entry>;
    readonly stamp: string;
    /** Characters in the file, and in the stamp and first document that begin it. */
    readonly length: number;
    readonly base: number;
  }
  // A data file is lines of JSON: a stamp naming the save that wrote it whole, a document of
  // entries, then what later saves appended, each a document of changed entries or an array of
  // removed keys. Later lines win. Appended lines that outgrow the first document get the file
  // written whole again, so it stays within about twice its entries' size.
  const parseShard = (raw: string) => {
    const lines = raw.split("\n");
    const entries = new Map<string, Entry>();
    const stamp = Option.getOrNull(decodeJson(lines[0]!));
    let whole = typeof stamp === "string";
    for (const line of lines.slice(1)) {
      if (line === "") continue;
      const parsed = decodeJson(line);
      // A line cut short by a crash, or written through by two servers at once.
      if (Option.isNone(parsed)) {
        whole = false;
        continue;
      }
      const removed = decodeKeys(parsed.value);
      if (Option.isSome(removed)) {
        for (const key of removed.value) entries.delete(key);
        continue;
      }
      const decoded = options.decode(parsed.value);
      whole &&= decoded.complete;
      for (const [key, entry] of decoded.entries) entries.set(key, entry);
    }
    const state: ShardState = {
      entries,
      stamp: typeof stamp === "string" ? stamp : "",
      length: raw.length,
      base: (lines[0]?.length ?? 0) + 1 + (lines[1]?.length ?? 0),
    };
    return { state, whole };
  };
  const readShard = (shard: number) =>
    readFile(shardPaths[shard]!).pipe(
      Effect.map((file) => ({
        read: file.read,
        ...(file.raw === null ? { state: null, whole: true } : parseShard(file.raw)),
      })),
    );
  const readShards = Effect.forEach(shardPaths, (_, shard) => readShard(shard), { concurrency: 8 });
  const readOrder = options.ordered
    ? readJson(orderPath).pipe(
        Effect.map((file) => ({
          read: file.read,
          order: Option.getOrNull(decodeKeys(file.document)),
        })),
      )
    : Effect.succeed({ read: true, order: [] as ReadonlyArray<string> | null });
  const readMeta = readJson(metaPath).pipe(
    Effect.map((file) => ({ read: file.read, meta: Option.getOrNull(decodeMeta(file.document)) })),
  );
  const readFiles = Effect.all({ shards: readShards, order: readOrder, meta: readMeta });

  // What each data file holds on disk, by entry identity: entries are replaced, never mutated.
  // Undefined for a file to write whole: not there yet, damaged, or left unknown by a failed save.
  const saved: Array<ShardState | undefined> = [];
  const metaOf = (shared: unknown) =>
    encodeMeta({
      shared,
      shards: shardPaths.map((_, shard) => {
        const state = saved[shard];
        return state === undefined ? null : ([state.stamp, state.length] as const);
      }),
    });
  let savedOrder: ReadonlyArray<string> = [];
  let savedOrderJson: string | undefined;
  let savedMeta: string | undefined;
  const unreadShards = new Set<number>();
  let orderUnread = false;
  let metaUnread = false;
  let legacyUnread = false;
  const hasUnread = () => unreadShards.size > 0 || orderUnread || metaUnread || legacyUnread;
  const rememberOrder = (order: ReadonlyArray<string> | null) => {
    if (order === null) return;
    savedOrder = order;
    savedOrderJson = encodeKeys(order);
  };
  const decodeLegacy = (legacy: unknown) =>
    legacy === null ? [] : [...options.decode(legacy).entries];

  /**
   * The saved entries in their saved order, and `shared` as last saved. `sharedCurrent` is false
   * when a data file has changed since: another server's save, or one of ours cut short.
   * `legacy` is the older single file's document while the files do not yet replace it; its
   * entries are included.
   */
  const read = Effect.gen(function* () {
    let files = yield* readFiles;
    let legacy: unknown = null;
    if (
      files.shards.some((file) => file.state === null) ||
      files.order.order === null ||
      files.meta.meta === null
    ) {
      const old = yield* readLegacy;
      legacy = old.document;
      legacyUnread = !old.read;
      // The older file is removed once the files replace it, so finding none means it never
      // existed or another server finished that save after the files were read: read them again.
      if (old.read && old.document === null) files = yield* readFiles;
    }
    for (const [shard, file] of files.shards.entries()) {
      // Until the older file is read, a missing file may be one its entries belong in.
      if (!file.read || (legacyUnread && file.state === null)) unreadShards.add(shard);
      saved[shard] = file.whole ? (file.state ?? undefined) : undefined;
    }
    orderUnread = !files.order.read;
    metaUnread = !files.meta.read;
    rememberOrder(files.order.order);
    const meta = files.meta.meta;
    const sharedCurrent =
      meta !== null &&
      files.shards.every((file, shard) => {
        const named = meta.shards[shard] ?? null;
        return file.state === null
          ? named === null
          : named?.[0] === file.state.stamp && named[1] === file.state.length;
      });
    if (meta !== null && sharedCurrent) savedMeta = encodeMeta(meta);
    const entries = new Map(decodeLegacy(legacy));
    for (const file of files.shards) {
      for (const [key, entry] of file.state?.entries ?? []) entries.set(key, entry);
    }
    return {
      entries: inUsageCacheOrder([...entries], savedOrder),
      saved: files.shards.some((file) => file.state !== null),
      complete: files.shards.every((file) => file.whole),
      shared: meta?.shared ?? null,
      sharedCurrent,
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
    const entries = new Map(decodeLegacy(legacy));
    for (const shard of legacyUnread ? [] : [...unreadShards]) {
      const file = yield* readShard(shard);
      if (!file.read) continue;
      unreadShards.delete(shard);
      saved[shard] = file.whole ? (file.state ?? undefined) : undefined;
      for (const [key, entry] of file.state?.entries ?? []) entries.set(key, entry);
    }
    if (orderUnread) {
      const file = yield* readOrder;
      orderUnread = !file.read;
      rememberOrder(file.order);
    }
    let shared: unknown = null;
    if (metaUnread) {
      const file = yield* readMeta;
      metaUnread = !file.read;
      shared = file.meta?.shared ?? null;
    }
    return { entries: [...entries], order: savedOrder, shared, legacy };
  }).pipe(Effect.withSpan("usageCacheShards.recover"));

  const encodeLine = (entries: ReadonlyArray<readonly [string, Entry]>) => {
    const encoded = options.encode(entries);
    return typeof encoded === "string" ? encoded : [...encoded].join("");
  };
  const stamp = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const random = yield* Random.nextIntBetween(0, 0x7fffffff);
    return `${now.toString(36)}-${random.toString(36)}`;
  });

  const writeShard = Effect.fnUntraced(function* (
    shard: number,
    bucket: ReadonlyArray<readonly [string, Entry]>,
  ) {
    const state = saved[shard];
    const changed =
      state === undefined
        ? bucket
        : bucket.filter(([key, entry]) => state.entries.get(key) !== entry);
    const kept = new Set(bucket.map(([key]) => key));
    const removed = [...(state?.entries.keys() ?? [])].filter((key) => !kept.has(key));
    if (state !== undefined && changed.length === 0 && removed.length === 0) return;
    // Unknown until the write lands: a failed one leaves the file to be written whole.
    saved[shard] = undefined;
    const entries = new Map(bucket);
    if (state === undefined || state.length - state.base > state.base) {
      const written = yield* stamp;
      let length = 0;
      const counted = function* () {
        for (const chunk of [`${encodeJson(written)}\n`, options.encode(bucket)]) {
          for (const part of typeof chunk === "string" ? [chunk] : chunk) {
            length += part.length;
            yield part;
          }
        }
      };
      yield* writeFile(shardPaths[shard]!, counted());
      saved[shard] = { entries, stamp: written, length, base: length };
      return;
    }
    // Each line starts on a new one, so a line an earlier crash cut short spoils only itself.
    const lines = [
      ...(removed.length === 0 ? [] : [encodeKeys(removed)]),
      ...(changed.length === 0 ? [] : [encodeLine(changed)]),
    ]
      .map((line) => `\n${line}`)
      .join("");
    yield* appendFile(shardPaths[shard]!, lines);
    saved[shard] = { ...state, entries, length: state.length + lines.length };
  });

  /** Fails without saving anything while something saved earlier is still unread. */
  const write = Effect.fn("usageCacheShards.write")(function* (
    entries: ReadonlyArray<readonly [string, Entry]>,
    shared: unknown,
  ) {
    if (hasUnread()) return yield* new UsageCacheUnreadError();
    // The order goes first so it is never older than the files it orders.
    const order = entries.map(([key]) => key);
    const orderJson = encodeKeys(order);
    if (options.ordered && orderJson !== savedOrderJson) {
      yield* writeFile(orderPath, orderJson);
      rememberOrder(order);
    }
    const buckets = shardPaths.map((): Array<readonly [string, Entry]> => []);
    for (const entry of entries) buckets[shardOf(entry[0])]!.push(entry);
    for (const [shard, bucket] of buckets.entries()) yield* writeShard(shard, bucket);
    // Last, naming the data files as they now are: a save cut short leaves it naming older ones.
    const meta = metaOf(shared);
    if (meta !== savedMeta) {
      yield* writeFile(metaPath, meta);
      savedMeta = meta;
    }
  });

  /** Changes whenever a file is replaced or extended: the summed sizes and modification times. */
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

  return { read, recover, write, fingerprint };
});
