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
const MAX_READ_ATTEMPTS = 4;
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
 * Persists a large usage cache as an immutable archive (`<file>.<uuid>`) plus a small manifest
 * at `<file>` holding only entries that changed since the archive was written. Unchanged history
 * is carried forward by hardlinking the archive under a fresh id, so steady-state writes stay
 * proportional to what changed. Small caches stay a single file.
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
  // The archive file on disk, removed once a write stops referencing it.
  let diskArchiveId: string | undefined;
  let staleArchivesPruned = false;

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

  const readManifestArchiveId = (fs: FileSystem.FileSystem) =>
    fs.readFileString(filePath).pipe(
      Effect.flatMap(decodeDocument),
      Effect.flatMap(decodeHeader),
      Effect.map((document) => document.archive?.id),
      Effect.option,
    );

  const read = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    for (let attempt = 1; ; attempt += 1) {
      const result = yield* readOnce;
      // A concurrent writer can publish a new manifest and remove our archive between our two
      // reads. Read again rather than accept the old delta as the whole cache.
      if (result.complete || result.archiveId === undefined || attempt >= MAX_READ_ATTEMPTS) {
        return result;
      }
      const latest = yield* readManifestArchiveId(fs);
      if (Option.isNone(latest) || latest.value === result.archiveId) return result;
    }
  });

  const readOnce = Effect.gen(function* () {
    archive = undefined;
    diskArchiveId = undefined;
    const current = yield* readPart(filePath);
    const header = (yield* decodeHeader(current.document)).archive;
    if (!header) return { ...current, archiveId: undefined };
    diskArchiveId = header.id;
    // A manifest this version can't read may have superseded any archived entry.
    if (!current.valid) return { ...current, archiveId: undefined };
    const base = yield* readPart(archivePath(header.id)).pipe(Effect.option);
    if (
      Option.isNone(base) ||
      base.value.entries.size === 0 ||
      (isRecord(base.value.document) && "archive" in base.value.document)
    ) {
      // Without its base, the manifest only holds recent changes: usable, but not complete.
      return { ...current, archiveId: header.id, complete: false };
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
    return { ...current, archiveId: header.id, entries, complete };
  });

  // Orphans come from a crash between writing an archive and its manifest. The age guard keeps
  // this from racing another process that has written an archive but not yet its manifest.
  const pruneStaleArchives = Effect.fn("UsageCache.pruneStaleArchives")(
    function* (activeId: string | undefined) {
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const dir = pathService.dirname(filePath);
      const prefix = `${pathService.basename(filePath)}.`;
      const staleBeforeMs = (yield* Clock.currentTimeMillis) - STALE_ARCHIVE_MS;
      for (const name of yield* fs.readDirectory(dir)) {
        if (!name.startsWith(prefix)) continue;
        const id = name.slice(prefix.length);
        if (!UUID_V4_RE.test(id) || id === activeId) continue;
        const candidatePath = pathService.join(dir, name);
        const info = yield* fs.stat(candidatePath);
        const mtimeMs = Option.getOrUndefined(info.mtime)?.getTime();
        if (info.type !== "File" || mtimeMs === undefined || mtimeMs > staleBeforeMs) continue;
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
    if (snapshot.size > 1 && totalRows >= MIN_ARCHIVE_ROWS) {
      const id = SecureRandom.uuidV4Unsafe();
      const target = archivePath(id);
      if (
        previous &&
        changedRows * 8 < totalRows &&
        previous.entries.keys().every((key) => snapshot.has(key))
      ) {
        const previousPath = archivePath(previous.id);
        const nowSeconds = (yield* Clock.currentTimeMillis) / 1000;
        // mtime is per inode: refresh it so the new link never looks stale to another pruner.
        const linked = yield* fs
          .utimes(previousPath, nowSeconds, nowSeconds)
          .pipe(Effect.andThen(fs.link(previousPath, target)), Effect.isSuccess);
        if (linked) {
          next = { id, entries: previous.entries };
          contents = changes;
        }
      } else {
        yield* writeFileStringAtomically({ filePath: target, contents: encode(snapshot, {}) });
        next = { id, entries: snapshot };
        contents = new Map();
      }
      if (next) {
        const order = [...snapshot.keys()];
        const ordered = next.entries.keys().every((key, index) => order[index] === key);
        metadata = { ...extra, archive: ordered ? { id } : { id, order } };
      }
    }

    yield* writeFileStringAtomically({ filePath, contents: encode(contents, metadata) }).pipe(
      Effect.onError(() =>
        next ? fs.remove(archivePath(next.id)).pipe(Effect.ignore) : Effect.void,
      ),
    );
    archive = next;
    diskArchiveId = next?.id;
    if (previousDiskId && previousDiskId !== next?.id) {
      yield* fs.remove(archivePath(previousDiskId)).pipe(Effect.ignore);
    }
    if (!staleArchivesPruned) {
      staleArchivesPruned = true;
      yield* pruneStaleArchives(next?.id);
    }
  }, Effect.uninterruptible);

  return { read, write };
}
