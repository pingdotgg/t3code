import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const MIN_ARCHIVE_ROWS = 8192;
const STALE_ARCHIVE_MS = 60 * 60 * 1000;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const decodeDocument = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeHeader = Schema.decodeUnknownEffect(
  Schema.Struct({
    archive: Schema.optional(
      Schema.Struct({
        id: Schema.String.check(Schema.isUUID(4)),
        order: Schema.optional(Schema.Array(Schema.String)),
      }),
    ),
  }),
);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Saves a large cache as an immutable archive (`<file>.<uuid>`) plus a manifest of what changed.
 * An archive no manifest names is touched and left for the pruner, never removed at once, so a
 * concurrent reader always finds the archive its manifest names.
 */
export function makeUsageCacheStore<Entry>(options: {
  readonly filePath: string;
  readonly collection: "files" | "databases";
  readonly rows: (entry: Entry) => number;
  readonly encode: (
    entries: Map<string, Entry>,
    extra: Readonly<Record<string, unknown>>,
  ) => string | Iterable<string>;
  readonly decode: (document: unknown) => Map<string, Entry>;
  readonly validateDocument: (document: unknown) => boolean;
}) {
  const { filePath, collection, encode, decode } = options;
  const archivePath = (id: string) => `${filePath}.${id}`;
  // The archive the next write may reuse; only set when it loaded completely.
  let archive: { id: string; entries: Map<string, Entry> } | undefined;
  // The archive file on disk, retired once a write stops referencing it.
  let diskArchiveId: string | undefined;

  const readPart = Effect.fn("UsageCache.readPart")(function* (path: string) {
    const fs = yield* FileSystem.FileSystem;
    const document = yield* decodeDocument(yield* fs.readFileString(path));
    const saved = isRecord(document) ? document[collection] : undefined;
    if (!isRecord(saved) || !options.validateDocument(document)) {
      const keys: string[] = [];
      return { document, entries: new Map<string, Entry>(), keys, valid: false, complete: false };
    }
    const keys = Object.keys(saved);
    const entries = decode(document);
    return { document, entries, keys, valid: true, complete: keys.length === entries.size };
  });

  const read = Effect.gen(function* () {
    archive = undefined;
    diskArchiveId = undefined;
    const current = yield* readPart(filePath);
    const header = (yield* decodeHeader(current.document)).archive;
    if (!header) return current;
    diskArchiveId = header.id;
    // A manifest this version can't read may have superseded any archived entry.
    if (!current.valid) return current;
    const base = yield* readPart(archivePath(header.id)).pipe(Effect.option);
    if (
      Option.isNone(base) ||
      base.value.entries.size === 0 ||
      (isRecord(base.value.document) && "archive" in base.value.document)
    ) {
      // Without its base, the manifest only holds recent changes: usable, but not complete.
      return { ...current, complete: false };
    }
    const entries = new Map(base.value.entries);
    // A delta key that no longer decodes supersedes its archived entry; don't resurrect it.
    for (const key of current.keys) {
      if (!current.entries.has(key)) entries.delete(key);
    }
    for (const [key, entry] of current.entries) entries.set(key, entry);
    // Key order is significant (duplicate attribution keeps the first copy).
    for (const key of header.order ?? []) {
      const entry = entries.get(key);
      if (entry === undefined) continue;
      entries.delete(key);
      entries.set(key, entry);
    }
    const complete = current.complete && base.value.complete;
    if (complete) archive = { id: header.id, entries: base.value.entries };
    return { ...current, entries, complete };
  });

  const readManifestArchiveId = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const document = yield* decodeDocument(yield* fs.readFileString(filePath));
    return (yield* decodeHeader(document)).archive?.id;
  });

  // Removes archives untouched for an hour: retired ones, and orphans from a crash between
  // writing an archive and its manifest. Another process's live archive is touched on each of its
  // saves and named by the manifest if it saved last.
  const pruneStaleArchives = Effect.fn("UsageCache.pruneStaleArchives")(
    function* (activeId: string | undefined) {
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const dir = pathService.dirname(filePath);
      const prefix = `${pathService.basename(filePath)}.`;
      const staleBeforeMs = (yield* Clock.currentTimeMillis) - STALE_ARCHIVE_MS;
      let manifestId: Option.Option<string | undefined> | undefined;
      for (const name of yield* fs.readDirectory(dir)) {
        if (!name.startsWith(prefix)) continue;
        const id = name.slice(prefix.length);
        if (!UUID_V4_RE.test(id) || id === activeId) continue;
        const candidatePath = pathService.join(dir, name);
        const info = yield* fs.stat(candidatePath);
        const mtimeMs = Option.getOrUndefined(info.mtime)?.getTime();
        if (info.type !== "File" || mtimeMs === undefined || mtimeMs > staleBeforeMs) continue;
        manifestId ??= yield* Effect.option(readManifestArchiveId);
        // An unreadable manifest might name this one: keep everything until it reads again.
        if (Option.isNone(manifestId) || manifestId.value === id) continue;
        yield* fs.remove(candidatePath);
      }
    },
    (effect) => Effect.ignore(effect),
  );

  const write = Effect.fn("UsageCache.write")(function* (
    snapshot: Map<string, Entry>,
    extra: Readonly<Record<string, unknown>>,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const previous = archive;
    const previousDiskId = diskArchiveId;
    const changes = new Map<string, Entry>();
    let totalRows = 0;
    let changedRows = 0;
    for (const [key, entry] of snapshot) {
      const rows = 1 + options.rows(entry);
      totalRows += rows;
      if (previous?.entries.get(key) !== entry) {
        changes.set(key, entry);
        changedRows += rows;
      }
    }

    let next: typeof archive;
    let contents = snapshot;
    let metadata: Readonly<Record<string, unknown>> = extra;
    let created: string | undefined;
    const nowSeconds = (yield* Clock.currentTimeMillis) / 1000;
    const touch = (id: string) => fs.utimes(archivePath(id), nowSeconds, nowSeconds);
    if (snapshot.size > 1 && totalRows >= MIN_ARCHIVE_ROWS) {
      const reuse =
        previous !== undefined &&
        changedRows * 8 < totalRows &&
        previous.entries.keys().every((key) => snapshot.has(key)) &&
        (yield* touch(previous.id).pipe(Effect.isSuccess));
      if (reuse) {
        next = previous;
        contents = changes;
      } else {
        created = SecureRandom.uuidV4Unsafe();
        yield* writeFileStringAtomically({
          filePath: archivePath(created),
          contents: encode(snapshot, {}),
        });
        next = { id: created, entries: snapshot };
        contents = new Map();
      }
      if (next) {
        const order = [...snapshot.keys()];
        const ordered = next.entries.keys().every((key, index) => order[index] === key);
        metadata = { ...extra, archive: ordered ? { id: next.id } : { id: next.id, order } };
      }
    }

    yield* writeFileStringAtomically({ filePath, contents: encode(contents, metadata) }).pipe(
      Effect.onError(() =>
        created ? fs.remove(archivePath(created)).pipe(Effect.ignore) : Effect.void,
      ),
    );
    archive = next;
    diskArchiveId = next?.id;
    if (previousDiskId && previousDiskId !== next?.id) {
      // Readers holding the old manifest may still open it; retire it for the pruner instead.
      yield* touch(previousDiskId).pipe(Effect.ignore);
    }
    yield* pruneStaleArchives(next?.id);
  }, Effect.uninterruptible);

  return { read, write };
}
